pub mod key;
mod protocol;
mod schema;

use crate::{
    admin, aws,
    aws::{dynamo, item, row},
    query,
    s3::start_ingest,
    tags,
    utils::{
        bearer_token, env, error_response, max_image_upload_bytes, max_upload_bytes,
        read_mcp_permissions, sha256_hex, text,
    },
};
use anyhow::Result;
use aws_lc_rs::digest::{SHA256, digest};
use base64::{
    Engine,
    alphabet::STANDARD,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use cheapkb_logic::{Row, js, parse_folder};
use key::DEFAULT_MCP_PERMISSIONS;
use protocol::{
    error_result, invalid_params, method_not_found, read_request, result, server_details,
};
use schema::{Issue, describe, validate};
use serde_json::{Value, json};
use std::{sync::LazyLock, time::Duration};

// Agents send base64 of either alphabet, with or without padding.
const LENIENT_BASE64: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);
// The tools as tools/list shows them. Their arguments are checked against the same schemas.
static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let tools = js::parse(include_str!("tools.json")).expect("tools.json is valid JSON");
    tools.as_array().cloned().unwrap_or_default()
});

/// The user, folder ("" for all) and permissions of the MCP key a request carries.
struct Caller {
    folder: String,
    permissions: Vec<&'static str>,
    user_id: String,
}

/// What an API handler reads from a request besides its caller.
#[derive(Default)]
struct Input<'a> {
    body: Option<Value>,
    method: &'a str,
    path: Value,
    query: Value,
}

/// ANY /mcp: stateless MCP 2026-07-28, authenticated by the caller's MCP key.
/// Tools run the matching API handler, so every limit, ownership check and charge still applies.
pub async fn handler(event: Value) -> Result<Value> {
    let Some(caller) = verify_mcp_key(js::trim(bearer_token(&event))).await? else {
        let mut response = error_response(401, "Invalid or missing MCP key");
        response["headers"]["WWW-Authenticate"] = "Bearer error=\"invalid_token\"".into();
        return Ok(response);
    };
    let headers = &event["headers"];
    // A listen stream never ends, and a buffered Lambda would hold it until timeout.
    if headers["mcp-method"] == "subscriptions/listen" {
        return Ok(listen_refused());
    }

    let body = event["body"].as_str().unwrap_or("");
    let body = if event["isBase64Encoded"] == true {
        decode_base64(body)
    } else {
        body.as_bytes().to_vec()
    };
    let http_method = event["requestContext"]["http"]["method"]
        .as_str()
        .unwrap_or("");
    let request = match read_request(http_method, headers, &body) {
        Ok(request) => request,
        Err(response) => return Ok(response),
    };

    let id = &request.id;
    match request.method.as_str() {
        "server/discover" => Ok(server_details(id)),
        "subscriptions/listen" => Ok(listen_refused()),
        "tools/call" => Ok(call_tool(&caller, id, &request.params).await),
        "tools/list" => {
            let schema =
                json!({ "type": "object", "properties": { "cursor": { "type": "string" } } });
            let issues = validate(&schema, &request.params);
            if !issues.is_empty() {
                let message = format!("Invalid params for tools/list: {}", list_issues(&issues));
                return Ok(invalid_params(id, &message));
            }
            let tools: Vec<&Value> = TOOLS
                .iter()
                .filter(|tool| is_allowed(&caller, tool))
                .collect();
            Ok(result(id, json!({ "tools": tools })))
        }
        _ => Ok(method_not_found(id)),
    }
}

/// Checks the bytes, then creates the document through the upload handler, so caps, rate limit
/// and usage apply, posts them to its S3 form and starts indexing.
async fn add_document(caller: &Caller, mut args: Row) -> Result<Value> {
    let content = args.remove("content").unwrap_or_default();
    let content = content.as_str().unwrap_or("");
    let mime_type = text(&args, "mimeType").to_owned();
    let is_text = mime_type.starts_with("text/");
    let bytes = if is_text {
        content.as_bytes().to_vec()
    } else {
        decode_base64(content)
    };
    let max_bytes = if mime_type.starts_with("image/") {
        max_image_upload_bytes()
    } else {
        max_upload_bytes()
    };
    // Checked before the upload handler reserves the name, which a rejected file would block.
    if bytes.is_empty() || (!is_text && !is_base64(content)) {
        let message = if is_text {
            "content is empty"
        } else {
            "content must be base64"
        };
        return Ok(error_response(400, message));
    }
    if bytes.len() as i64 > max_bytes {
        return Ok(error_response(
            413,
            &format!("File is over the {max_bytes} byte limit"),
        ));
    }
    // The hash lets the upload handler refuse bytes the user already stored.
    let content_sha256 = hex::encode(digest(&SHA256, &bytes));
    args.insert("contentSha256".to_owned(), content_sha256.into());
    let created = create_upload(caller, args).await?;
    if is_error(&created) {
        return Ok(created);
    }

    let upload = js::parse(created["body"].as_str().unwrap_or("{}")).unwrap_or_default();
    let boundary = format!("cheapkb-{}", uuid::Uuid::new_v4());
    let mut form = String::new();
    for (name, value) in upload["uploadFields"].as_object().into_iter().flatten() {
        let value = value.as_str().unwrap_or("");
        form += &format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        );
    }
    form += &format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\nContent-Type: {mime_type}\r\n\r\n"
    );
    let end = format!("\r\n--{boundary}--\r\n");
    let sent = aws::fetch(
        "POST",
        upload["uploadUrl"].as_str().unwrap_or(""),
        &[(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        )],
        [form.as_bytes(), &bytes, end.as_bytes()].concat(),
        Duration::from_secs(60),
    )
    .await;
    let failure = match sent {
        Ok((200..300, headers, _)) => {
            // A replacement deletes the old search data first, so it waits for the S3 event.
            if upload["reused"] == false {
                let source_key = upload["sourceKey"].as_str().unwrap_or("");
                let version_id = headers.get("x-amz-version-id");
                start_ingest(source_key, version_id, bytes.len() as i64).await;
            }
            None
        }
        Ok(_) => Some("Storage rejected the file. Delete this document before adding it again."),
        Err(error) => {
            eprintln!("[mcp] add_document upload: {error:#}");
            Some(
                "The file may not have reached storage. Delete this document before adding it again.",
            )
        }
    };
    if let Some(message) = failure {
        return Ok(json!({
            "statusCode": 502,
            "body": js::stringify(&json!({
                "error": message,
                "documentId": upload["documentId"],
            })),
        }));
    }

    Ok(json!({
        "statusCode": 202,
        "body": js::stringify(&json!({
            "documentId": upload["documentId"],
            "status": "UPLOADED",
        })),
    }))
}

/// Answers tools/call. A bad argument or a failed tool is a tool error, which the agent reads;
/// an unknown tool or a malformed call is a protocol error.
async fn call_tool(caller: &Caller, id: &Value, params: &Value) -> Value {
    let schema = json!({
        "type": "object",
        "properties": {
            "name": { "type": "string" },
            "arguments": { "type": "object", "propertyNames": { "type": "string" } },
        },
        "required": ["name"],
    });
    let issues = validate(&schema, params);
    if !issues.is_empty() {
        let message = format!("Invalid tools/call request: {}", list_issues(&issues));
        return invalid_params(id, &message);
    }
    if params
        .get("requestState")
        .is_some_and(|state| !state.is_string())
    {
        let data = json!({ "reason": "invalid_request_state" });
        return error_result(id, -32602, "Invalid or expired requestState", Some(data));
    }
    let name = params["name"].as_str().unwrap_or("");
    let tool = TOOLS
        .iter()
        .find(|tool| tool["name"] == name && is_allowed(caller, tool));
    let Some(tool) = tool else {
        return invalid_params(id, &format!("Tool {name} not found"));
    };

    // Arguments a tool does not name are dropped.
    let mut args = Row::new();
    for key in tool["inputSchema"]["properties"]
        .as_object()
        .into_iter()
        .flat_map(Row::keys)
    {
        if let Some(value) = params["arguments"].get(key) {
            args.insert(key.clone(), value.clone());
        }
    }
    if name == "rename_document"
        && let Some(Value::String(title)) = args.get_mut("title")
    {
        *title = js::trim(title).to_owned();
    }
    let issues = validate(&tool["inputSchema"], &Value::Object(args.clone()));
    let (text, is_error) = if issues.is_empty() {
        match run_tool(caller, name, args).await {
            // A 204 has no body, so the status stands in for it.
            Ok(response) => (
                response["body"]
                    .as_str()
                    .filter(|body| !body.is_empty())
                    .map_or_else(
                        || js::stringify(&json!({ "status": response["statusCode"] })),
                        str::to_owned,
                    ),
                is_error(&response),
            ),
            Err(error) => (format!("{error:#}"), true),
        }
    } else {
        let message = format!(
            "Input validation error: Invalid arguments for tool {name}: {}",
            describe(&issues)
        );
        (message, true)
    };

    result(
        id,
        json!({ "content": [{ "type": "text", "text": text }], "isError": is_error }),
    )
}

/// Creates the document and its S3 upload form through the upload handler. A folder key learns
/// only that refused bytes are stored, never where or as what.
async fn create_upload(caller: &Caller, args: Row) -> Result<Value> {
    let input = Input {
        body: Some(args.into()),
        ..Input::default()
    };
    let created = admin::upload::handler(with_user(caller, input)).await?;
    let refused = js::parse(created["body"].as_str().unwrap_or("{}")).unwrap_or_default();
    let folder = refused["folder"].as_str().unwrap_or("");
    if refused["code"] == "DUPLICATE_CONTENT" && !folder.starts_with(&caller.folder) {
        return Ok(json!({
            "statusCode": 409,
            "body": js::stringify(&json!({
                "error": "This file is already stored outside this key's folder",
                "code": "DUPLICATE_CONTENT",
            })),
        }));
    }

    Ok(created)
}

/// Reads one document. A large document's chunk rows are thousands of tokens, so they are left
/// out unless asked for, and the answer says so instead of showing an empty list.
async fn get_document(caller: &Caller, args: Row) -> Result<Value> {
    let has_chunks = args.get("includeChunks") == Some(&Value::Bool(true));
    let input = Input {
        path: json!({ "id": args["documentId"] }),
        query: json!({ "chunks": if has_chunks { "1" } else { "0" } }),
        ..Input::default()
    };
    let mut response = admin::get::handler(with_user(caller, input)).await?;
    if has_chunks || is_error(&response) {
        return Ok(response);
    }
    let mut body: Row = serde_json::from_str(response["body"].as_str().unwrap_or("{}"))?;
    body.shift_remove("chunks");
    body.insert(
        "chunksOmitted".to_owned(),
        "Set includeChunks to true to list the chunks".into(),
    );
    response["body"] = js::stringify(&body.into()).into();

    Ok(response)
}

/// Runs the API handler a tool stands for.
async fn run_tool(caller: &Caller, name: &str, mut args: Row) -> Result<Value> {
    if matches!(name, "list_documents" | "add_document" | "create_upload") {
        match resolve_folder(args.get("folder"), &caller.folder) {
            Ok(folder) => args.insert("folder".to_owned(), folder.into()),
            Err(message) => return Ok(error_response(400, &message)),
        };
    }
    let document_id = args.get("documentId").cloned().unwrap_or_default();
    let tag_name = encode_uri_component(text(&args, "name"));
    let input = match name {
        "delete_document" | "reindex_document" => Input {
            path: json!({ "id": document_id }),
            ..Input::default()
        },
        "get_document_text" => {
            let mut query = json!({ "text": "formatted" });
            for (arg, parameter) in [
                ("format", "text"),
                ("offsetChars", "offset"),
                ("limitChars", "limit"),
            ] {
                match args.get(arg) {
                    Some(Value::String(value)) => query[parameter] = value.as_str().into(),
                    Some(value) => query[parameter] = js::stringify(value).into(),
                    None => {}
                }
            }
            Input {
                path: json!({ "id": document_id }),
                query,
                ..Input::default()
            }
        }
        "update_document" | "rename_document" => {
            args.remove("documentId");
            Input {
                body: Some(args.into()),
                path: json!({ "id": document_id }),
                ..Input::default()
            }
        }
        "list_documents" => {
            // The API ignores a cursor without a limit and would start over with every document.
            if args.contains_key("cursor") && !args.contains_key("limit") {
                return Ok(error_response(400, "cursor needs limit"));
            }
            if let Some(limit) = args.get_mut("limit") {
                *limit = js::stringify(limit).into();
            }
            Input {
                query: args.into(),
                ..Input::default()
            }
        }
        "delete_folder" => Input {
            method: "DELETE",
            query: args.into(),
            ..Input::default()
        },
        "move_documents" | "move_folder" => Input {
            body: Some(args.into()),
            method: "PATCH",
            ..Input::default()
        },
        "update_tag" => Input {
            body: Some(json!({ "color": args["color"] })),
            path: json!({ "name": tag_name }),
            ..Input::default()
        },
        "delete_tag" => Input {
            path: json!({ "name": tag_name }),
            ..Input::default()
        },
        "revoke_key" => Input {
            method: "DELETE",
            path: args.into(),
            ..Input::default()
        },
        "list_keys" => Input {
            method: "GET",
            ..Input::default()
        },
        "delete_all_data" => Input {
            method: "DELETE",
            ..Input::default()
        },
        "add_document" => return Box::pin(add_document(caller, args)).await,
        "create_upload" => return Box::pin(create_upload(caller, args)).await,
        "get_document" => return Box::pin(get_document(caller, args)).await,
        _ => Input {
            body: Some(args.into()),
            method: "POST",
            ..Input::default()
        },
    };
    let event = with_user(caller, input);

    match name {
        "create_folder" | "delete_folder" | "move_documents" | "move_folder" => {
            Box::pin(admin::folders::handler(event)).await
        }
        "create_key" | "list_keys" | "revoke_key" => Box::pin(key::handler(event)).await,
        "create_tag" => Box::pin(tags::create::handler(event)).await,
        "delete_all_data" => Box::pin(admin::reset::handler(event)).await,
        "delete_document" => Box::pin(admin::delete::handler(event)).await,
        "delete_tag" => Box::pin(tags::delete::handler(event)).await,
        "get_account" => Box::pin(admin::account::handler(event)).await,
        "get_document_text" => Box::pin(admin::get::handler(event)).await,
        "get_usage" => Box::pin(admin::usage::handler(event)).await,
        "list_documents" => Box::pin(admin::list::handler(event)).await,
        "list_tags" => Box::pin(tags::list::handler(event)).await,
        "reindex_document" => Box::pin(admin::reindex::handler(event)).await,
        "rename_document" | "update_document" => Box::pin(admin::update::handler(event)).await,
        "update_tag" => Box::pin(tags::update::handler(event)).await,
        _ => Box::pin(query::handler(event)).await,
    }
}

/// Returns the user, folder ("" for all) and permissions of a well-formed, current MCP key, or
/// None. A key is ckb_<base64url user id>.<secret>; a revoked key no longer has its row.
async fn verify_mcp_key(api_key: &str) -> Result<Option<Caller>> {
    let is_base64_url = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    let Some((user, _)) = api_key
        .strip_prefix("ckb_")
        .and_then(|key| key.split_once('.'))
        .filter(|(user, secret)| {
            !user.is_empty() && is_base64_url(user) && secret.len() == 43 && is_base64_url(secret)
        })
    else {
        return Ok(None);
    };
    let user_id = String::from_utf8_lossy(&decode_base64(user)).into_owned();
    let key_hash = sha256_hex(api_key);
    // A revoke must apply to the very next call, so both reads are strong.
    let read = async |sort_key: String| -> Result<Option<Row>> {
        let result = dynamo()
            .get_item()
            .table_name(env("ACCOUNTS_TABLE_NAME"))
            .set_key(item(
                json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": sort_key }),
            ))
            .consistent_read(true)
            .send()
            .await?;
        Ok(result.item.map(row))
    };
    if let Some(named) = read(format!("MCP_KEY#{key_hash}")).await? {
        return Ok(Some(Caller {
            folder: text(&named, "folder").to_owned(),
            permissions: read_mcp_permissions(named.get("permissions")),
            user_id,
        }));
    }
    // A key made before named keys sits in the account's single MCP_KEY row.
    let legacy = read("MCP_KEY".to_owned()).await?;

    Ok(legacy
        .filter(|legacy| text(legacy, "keyHash") == key_hash)
        .map(|legacy| Caller {
            folder: text(&legacy, "folder").to_owned(),
            permissions: DEFAULT_MCP_PERMISSIONS.to_vec(),
            user_id,
        }))
}

/// Decodes base64 the way Node's Buffer does: other characters are skipped, and it stops at
/// the padding.
fn decode_base64(text: &str) -> Vec<u8> {
    let mut digits: Vec<u8> = text
        .bytes()
        .take_while(|byte| *byte != b'=')
        .filter_map(|byte| match byte {
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            b'+' | b'/' => Some(byte),
            _ => byte.is_ascii_alphanumeric().then_some(byte),
        })
        .collect();
    if digits.len() % 4 == 1 {
        digits.pop();
    }

    LENIENT_BASE64.decode(digits).unwrap_or_default()
}

fn encode_uri_component(text: &str) -> String {
    let mut encoded = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded += &format!("%{byte:02X}");
        }
    }

    encoded
}

/// Whether a key gets a tool. Tags, usage, account, keys and deleting all data span the whole
/// account, so a folder key gets none of them.
fn is_allowed(caller: &Caller, tool: &Value) -> bool {
    let can = |permission: &str| caller.permissions.contains(&permission);
    let is_whole_account = caller.folder.is_empty();

    match tool["name"].as_str().unwrap_or("") {
        "search" | "list_documents" | "get_document" | "get_document_text" => true,
        "list_tags" | "get_usage" | "get_account" => is_whole_account,
        "create_tag" | "update_tag" => is_whole_account && can("write"),
        "delete_tag" => is_whole_account && can("delete"),
        "delete_document" | "delete_folder" => can("delete"),
        "list_keys" | "create_key" | "revoke_key" => is_whole_account && can("admin"),
        // Admin alone manages keys; wiping the account also takes the delete permission.
        "delete_all_data" => is_whole_account && can("admin") && can("delete"),
        _ => can("write"),
    }
}

/// Whether text is only base64 digits and whitespace, with at most two = at the end.
fn is_base64(text: &str) -> bool {
    let text = js::trim(text);
    let digits = text.trim_end_matches('=');

    text.len() - digits.len() <= 2
        && digits.chars().all(|char| {
            char.is_ascii_alphanumeric() || matches!(char, '+' | '/') || js::is_whitespace(char)
        })
}

fn is_error(response: &Value) -> bool {
    response["statusCode"].as_u64().unwrap_or(500) >= 400
}

fn list_issues(issues: &[Issue]) -> String {
    let issues: Vec<Value> = issues
        .iter()
        .map(|issue| {
            let path: Vec<Value> = [&[json!("params")], &issue.path[..]].concat();
            json!({
                "expected": issue.expected,
                "code": "invalid_type",
                "path": path,
                "message": issue.message,
            })
        })
        .collect();

    serde_json::to_string_pretty(&issues).unwrap_or_default()
}

fn listen_refused() -> Value {
    error_response(405, "subscriptions/listen is not supported")
}

/// Picks the folder a tool works in: the one asked for, else the key's own. A folder outside
/// the key's is refused.
fn resolve_folder(requested: Option<&Value>, scope: &str) -> Result<String, String> {
    let folder = match requested {
        Some(requested) => parse_folder(Some(requested))?,
        None => scope.to_owned(),
    };
    if !folder.starts_with(scope) {
        let scope = scope.strip_suffix('/').unwrap_or(scope);
        return Err(format!("This key only reaches folder \"{scope}\""));
    }

    Ok(folder)
}

/// The event an API handler sees behind the authorizer, with the HTTP method of the route the
/// tool stands for. Each handler holds a folder key to its folder on the same read it acts on.
fn with_user(caller: &Caller, input: Input<'_>) -> Value {
    json!({
        "body": input.body.as_ref().map(js::stringify),
        "headers": {},
        "pathParameters": input.path,
        "queryStringParameters": input.query,
        "requestContext": {
            "authorizer": {
                "lambda": {
                    "userId": caller.user_id,
                    "folder": caller.folder,
                    "permissions": caller.permissions,
                },
            },
            "http": { "method": if input.method.is_empty() { "POST" } else { input.method } },
        },
    })
}

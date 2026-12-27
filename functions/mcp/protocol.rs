use super::schema::{Issue, join_path, validate};
use cheapkb_logic::js;
use serde_json::{Value, json};
use std::sync::LazyLock;

const PROTOCOL_VERSION: &str = "2026-07-28";
const VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
// Lambda's own request cap, so base64 files of about 4 MB fit.
const MAX_BODY_BYTES: usize = 6 * 1024 * 1024;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const PARSE_ERROR: i64 = -32700;
const HEADER_MISMATCH: i64 = -32020;
const UNSUPPORTED_VERSION: i64 = -32022;
static ENVELOPE_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    js::parse(include_str!("envelope.json")).expect("envelope.json is valid JSON")
});

/// A request of MCP 2026-07-28 whose envelope and headers check out.
pub struct Request {
    pub id: Value,
    pub method: String,
    pub params: Value,
}

/// An error answer to a request that was served, which keeps HTTP 200 unless the method
/// is unknown.
pub fn error_result(id: &Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut error = json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    let status = if code == METHOD_NOT_FOUND { 404 } else { 200 };

    respond(
        status,
        json!({ "jsonrpc": "2.0", "id": id, "error": error }),
    )
}

pub fn invalid_params(id: &Value, message: &str) -> Value {
    error_result(id, INVALID_PARAMS, message, None)
}

pub fn method_not_found(id: &Value) -> Value {
    error_result(id, METHOD_NOT_FOUND, "Method not found", None)
}

/// Reads one stateless MCP 2026-07-28 message, or returns the HTTP response that ends it:
/// 202 for a notification, an error for anything else. There is no 2025 session fallback.
pub fn read_request(http_method: &str, headers: &Value, body: &[u8]) -> Result<Request, Value> {
    let header = |name: &str| {
        headers[name]
            .as_str()
            .map(|value| value.trim_matches([' ', '\t']))
    };
    if http_method != "POST" {
        let mut response = reject(405, -32000, "Method not allowed.", None, &Value::Null);
        response["headers"]["allow"] = "POST".into();
        return Err(response);
    }
    if !is_json_content_type(header("content-type").unwrap_or("")) {
        let message = "Unsupported Media Type: Content-Type must be application/json";
        return Err(reject(415, -32000, message, None, &Value::Null));
    }
    if body.len() > MAX_BODY_BYTES {
        let message =
            format!("Payload Too Large: Request body must not exceed {MAX_BODY_BYTES} bytes");
        return Err(reject(413, -32000, &message, None, &Value::Null));
    }
    let text = String::from_utf8_lossy(body);
    let Ok(body) = js::parse(text.strip_prefix('\u{feff}').unwrap_or(&text)) else {
        let message = "Parse error: the request body is not valid JSON";
        return Err(reject(400, PARSE_ERROR, message, None, &Value::Null));
    };

    if let Some(batch) = body.as_array() {
        return Err(refuse_batch(batch));
    }
    if is_response(&body) {
        let message = "Bad Request: JSON-RPC responses cannot be posted to this endpoint";
        return Err(reject(400, INVALID_REQUEST, message, None, &Value::Null));
    }
    let id = echoable_id(&body);
    if !is_request(&body) && !is_notification(&body) {
        let message = "Bad Request: the request body is not a valid JSON-RPC message";
        return Err(reject(400, INVALID_REQUEST, message, None, &id));
    }
    let method = body["method"].as_str().unwrap_or("");
    let version = header("mcp-protocol-version");
    let method_header = header("mcp-method");
    if !is_request(&body) {
        return Err(
            match check_notification(method, &body["params"], version, method_header) {
                Ok(()) => json!({ "statusCode": 202, "headers": {}, "body": "" }),
                Err(response) => response,
            },
        );
    }

    check_envelope(&id, method, &body["params"], version, method_header)?;
    check_headers(
        &id,
        method,
        &body["params"],
        version,
        method_header,
        header("mcp-name"),
    )?;

    Ok(Request {
        id,
        method: method.to_owned(),
        params: body["params"].clone(),
    })
}

pub fn respond(status: u16, body: Value) -> Value {
    json!({
        "statusCode": status,
        "headers": { "content-type": "application/json" },
        "body": js::stringify(&body),
    })
}

/// A result as every method returns it, stamped with the server's identity.
pub fn result(id: &Value, mut result: Value) -> Value {
    result["resultType"] = "complete".into();
    if result.get("content").is_none() {
        result["ttlMs"] = 0.into();
        result["cacheScope"] = "private".into();
    }
    result["_meta"] = json!({
        "io.modelcontextprotocol/serverInfo": { "name": "cheapkb", "version": "1.0.0" },
    });

    respond(200, json!({ "result": result, "jsonrpc": "2.0", "id": id }))
}

/// What the server offers, the answer to server/discover.
pub fn server_details(id: &Value) -> Value {
    result(
        id,
        json!({
            "supportedVersions": [PROTOCOL_VERSION],
            "capabilities": { "tools": { "listChanged": true } },
        }),
    )
}

/// Checks the per-request envelope in params._meta against the headers. Every request names
/// its protocol version and client capabilities, since no session holds them.
fn check_envelope(
    id: &Value,
    method: &str,
    params: &Value,
    version: Option<&str>,
    method_header: Option<&str>,
) -> Result<(), Value> {
    let meta = &params["_meta"];
    let issues = envelope_issues(meta);
    let claimed = meta[VERSION_KEY].as_str();
    let is_modern_claim = claimed.is_some_and(is_modern) && issues.is_empty();
    if method == "initialize" && !is_modern_claim {
        if let Some(version) = version.filter(|version| is_modern(version)) {
            let message = "an initialize request (legacy handshake) was sent with a modern MCP-Protocol-Version header";
            return Err(mismatch(id, version, message));
        }
        return Err(unsupported_version(id, params["protocolVersion"].as_str()));
    }
    if meta.get(VERSION_KEY).is_none() {
        let Some(version) = version.filter(|version| is_modern(version)) else {
            return Err(unsupported_version(id, version));
        };
        let missing = if meta.is_object() {
            let mut missing = vec![VERSION_KEY];
            if meta.get(CAPABILITIES_KEY).is_none() {
                missing.push(CAPABILITIES_KEY);
            }
            missing
        } else {
            vec!["_meta"]
        };
        let message = format!(
            "Invalid params: the MCP-Protocol-Version header names protocol revision {version}, but the request is missing the required per-request envelope key(s): {}",
            missing.join(", ")
        );
        let data = json!({ "envelope": { "missing": missing } });
        return Err(reject(400, INVALID_PARAMS, &message, Some(data), id));
    }
    if let Some((key, problem)) = issues.into_iter().next() {
        return Err(invalid_envelope(id, &key, &problem));
    }

    let claimed = claimed.unwrap_or("");
    if let Some(version) = version.filter(|version| *version != claimed) {
        let message = format!(
            "the body envelope names protocol version {claimed} but the MCP-Protocol-Version header names {version}"
        );
        return Err(mismatch(id, version, &message));
    }
    if let Some(name) = method_header.filter(|name| *name != method) {
        let message =
            format!("the body names method {method} but the Mcp-Method header names {name}");
        return Err(mismatch(id, name, &message));
    }
    if claimed != PROTOCOL_VERSION {
        return Err(unsupported_version(id, Some(claimed)));
    }

    Ok(())
}

/// Checks that the headers a gateway may route on are there and name what the body does.
fn check_headers(
    id: &Value,
    method: &str,
    params: &Value,
    version: Option<&str>,
    method_header: Option<&str>,
    name_header: Option<&str>,
) -> Result<(), Value> {
    const MISSING: &str = "(missing)";
    if version.is_none() {
        let message = format!(
            "the body envelope names protocol version {PROTOCOL_VERSION} but the required MCP-Protocol-Version header is absent"
        );
        return Err(mismatch(id, MISSING, &message));
    }
    if method_header.is_none() {
        let message =
            format!("the body names method {method} but the required Mcp-Method header is absent");
        return Err(mismatch(id, MISSING, &message));
    }
    let field = match method {
        "tools/call" | "prompts/get" | "events/poll" | "events/stream" | "events/subscribe"
        | "events/unsubscribe" => "name",
        "resources/read" => "uri",
        "tasks/get" | "tasks/update" | "tasks/cancel" => "taskId",
        _ => return Ok(()),
    };
    let name = params[field].as_str();
    let Some(header) = name_header else {
        return name.map_or(Ok(()), |name| {
            let message = format!(
                "the body carries params.{field}=\"{name}\" but the required Mcp-Name header is absent"
            );
            Err(mismatch(id, MISSING, &message))
        });
    };
    let Some(decoded) = decode_header(header) else {
        let message = "the Mcp-Name header carries an invalid Base64 sentinel value";
        return Err(mismatch(id, header, message));
    };
    if let Some(name) = name.filter(|name| *name != decoded) {
        let message = format!(
            "the body carries params.{field}=\"{name}\" but the Mcp-Name header names \"{decoded}\""
        );
        return Err(mismatch(id, header, &message));
    }

    Ok(())
}

fn check_notification(
    method: &str,
    params: &Value,
    version: Option<&str>,
    method_header: Option<&str>,
) -> Result<(), Value> {
    let id = &Value::Null;
    let meta = &params["_meta"];
    let claim = meta.get(VERSION_KEY);
    let named = match claim {
        Some(claim) => {
            let Some(claimed) = claim.as_str() else {
                let issue = envelope_issues(meta)
                    .into_iter()
                    .find(|(key, _)| key == VERSION_KEY);
                let (key, problem) = issue.unwrap_or_default();
                return Err(invalid_envelope(id, &key, &problem));
            };
            if let Some(version) = version.filter(|version| *version != claimed) {
                let message = format!(
                    "the notification envelope names protocol version {claimed} but the MCP-Protocol-Version header names {version}"
                );
                return Err(mismatch(id, version, &message));
            }
            claimed
        }
        None => match version.filter(|version| is_modern(version)) {
            Some(version) => version,
            // A 2025-era notification is dropped, like any other.
            None => return Ok(()),
        },
    };
    if is_modern(named)
        && let Some(name) = method_header.filter(|name| *name != method)
    {
        let message = format!(
            "the notification body names method {method} but the Mcp-Method header names {name}"
        );
        return Err(mismatch(id, name, &message));
    }
    if named != PROTOCOL_VERSION {
        return Err(unsupported_version(id, Some(named)));
    }

    Ok(())
}

/// Reads an Mcp-Name header, which wraps a name outside plain ASCII as =?base64?...?=.
fn decode_header(value: &str) -> Option<String> {
    use base64::{Engine, prelude::BASE64_STANDARD};
    let Some(encoded) = value
        .strip_prefix("=?base64?")
        .and_then(|rest| rest.strip_suffix("?="))
    else {
        return Some(value.to_owned());
    };

    String::from_utf8(BASE64_STANDARD.decode(encoded).ok()?).ok()
}

/// The id to answer with: the body's when it is a request with a readable one.
fn echoable_id(body: &Value) -> Value {
    match &body["id"] {
        id @ (Value::String(_) | Value::Number(_)) if body["method"].is_string() => id.clone(),
        _ => Value::Null,
    }
}

/// The envelope's problems, missing required keys first, each as its key and what is wrong.
fn envelope_issues(meta: &Value) -> Vec<(String, String)> {
    let mut issues: Vec<(String, String)> = [VERSION_KEY, CAPABILITIES_KEY]
        .into_iter()
        .filter(|key| meta.get(key).is_none())
        .map(|key| (key.to_owned(), "missing".to_owned()))
        .collect();
    let is_present =
        |issue: &Issue| issue.path.len() != 1 || meta.get(join_path(&issue.path)).is_some();
    issues.extend(
        validate(&ENVELOPE_SCHEMA, meta)
            .into_iter()
            .filter(is_present)
            .map(|issue| (join_path(&issue.path), issue.message)),
    );

    issues
}

fn has_only(body: &Value, keys: &[&str]) -> bool {
    body["jsonrpc"] == "2.0"
        && body
            .as_object()
            .is_some_and(|body| body.keys().all(|key| keys.contains(&key.as_str())))
}

fn invalid_envelope(id: &Value, key: &str, problem: &str) -> Value {
    let message = format!(
        "Invalid _meta envelope for protocol revision {PROTOCOL_VERSION}: {key}: {problem}"
    );
    let data = json!({ "envelope": { "key": key, "problem": problem } });

    reject(400, INVALID_PARAMS, &message, Some(data), id)
}

fn is_id(value: &Value) -> bool {
    value.is_string() || is_integer(value)
}

fn is_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER)
}

/// Whether the media type is application/json. Its parameters are ignored, but a second
/// media type after a comma is not.
fn is_json_content_type(value: &str) -> bool {
    let (media_type, parameters) = value.split_once(';').unwrap_or((value, ""));
    let is_unquoted_comma = parameters
        .split('"')
        .step_by(2)
        .any(|part| part.contains(','));

    media_type.trim().eq_ignore_ascii_case("application/json") && !is_unquoted_comma
}

/// Whether a protocol version is from the stateless era. Versions are dates, so they sort.
fn is_modern(version: &str) -> bool {
    version >= PROTOCOL_VERSION
}

fn is_notification(body: &Value) -> bool {
    has_only(body, &["jsonrpc", "method", "params"])
        && body["method"].is_string()
        && body.get("params").is_none_or(is_params)
}

/// Whether params or a result is an object whose _meta, if any, is well formed.
fn is_params(params: &Value) -> bool {
    let Some(meta) = params.as_object().map(|params| params.get("_meta")) else {
        return false;
    };

    meta.is_none_or(|meta| {
        meta.is_object()
            && meta.get("progressToken").is_none_or(is_id)
            && meta
                .get("io.modelcontextprotocol/related-task")
                .is_none_or(|task| task["taskId"].is_string())
    })
}

fn is_request(body: &Value) -> bool {
    has_only(body, &["jsonrpc", "id", "method", "params"])
        && is_id(&body["id"])
        && body["method"].is_string()
        && body.get("params").is_none_or(is_params)
}

fn is_response(body: &Value) -> bool {
    let is_result = has_only(body, &["jsonrpc", "id", "result"])
        && is_id(&body["id"])
        && is_params(&body["result"]);
    let is_error = has_only(body, &["jsonrpc", "id", "error"])
        && body.get("id").is_none_or(is_id)
        && is_integer(&body["error"]["code"])
        && body["error"]["message"].is_string();

    is_result || is_error
}

fn mismatch(id: &Value, header: &str, body: &str) -> Value {
    let message = format!("Bad Request: the request headers and body disagree: {body}");
    let data = json!({ "mismatch": { "header": header, "body": body } });

    reject(400, HEADER_MISMATCH, &message, Some(data), id)
}

fn refuse_batch(batch: &[Value]) -> Value {
    let mut message = "Bad Request: JSON-RPC batches are not supported by this endpoint";
    if batch.is_empty() {
        message = "Bad Request: empty JSON-RPC batch";
    }
    for element in batch {
        if element["params"]["_meta"].get(VERSION_KEY).is_some() {
            message = "Bad Request: JSON-RPC batches may not contain requests for protocol revision 2026-07-28 or later";
            break;
        }
        if !is_request(element) && !is_notification(element) && !is_response(element) {
            message = "Bad Request: JSON-RPC batch contains an invalid message";
            break;
        }
    }

    reject(400, INVALID_REQUEST, message, None, &Value::Null)
}

/// An error answer to a message that was not served.
fn reject(status: u16, code: i64, message: &str, data: Option<Value>, id: &Value) -> Value {
    let mut error = json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }

    respond(
        status,
        json!({ "jsonrpc": "2.0", "error": error, "id": id }),
    )
}

fn unsupported_version(id: &Value, requested: Option<&str>) -> Value {
    let mut data = json!({ "supported": [PROTOCOL_VERSION] });
    let message = match requested {
        Some(requested) => {
            data["requested"] = requested.into();
            format!("Unsupported protocol version: {requested}")
        }
        None => {
            "Unsupported protocol version: the request did not name a protocol version".to_owned()
        }
    };

    reject(400, UNSUPPORTED_VERSION, &message, Some(data), id)
}

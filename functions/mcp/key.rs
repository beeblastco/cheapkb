use crate::{
    aws::{condition_failure, dynamo, item, row},
    utils::{
        MCP_PERMISSIONS, env, error_response, extract_user_id, into_row, json_response, now_ms,
        read_mcp_permissions, sha256_hex, text,
    },
};
use anyhow::Result;
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use cheapkb_logic::{js, parse_folder};
use serde_json::{Value, json};

pub const DEFAULT_MCP_PERMISSIONS: [&str; 3] = ["read", "write", "delete"];
// The one key an account had before named keys keeps its row and answers to this id.
const DEFAULT_KEY_ID: &str = "default";
const MAX_KEYS: usize = 20;
const MAX_NAME_LENGTH: usize = 60;

/// GET, POST and DELETE /account/mcp-keys: lists, creates or revokes the caller's MCP keys.
/// The web app and an admin MCP key call it. A new key never gets more than its caller has.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };
    if !scope.is_empty() {
        return Ok(error_response(
            403,
            "A key limited to a folder cannot manage keys",
        ));
    }
    // Only the MCP server sets permissions; the web app's user holds them all.
    let caller_permissions: Vec<&str> =
        match event["requestContext"]["authorizer"]["lambda"]["permissions"].as_array() {
            Some(permissions) => permissions.iter().filter_map(Value::as_str).collect(),
            None => MCP_PERMISSIONS.to_vec(),
        };

    match event["requestContext"]["http"]["method"].as_str() {
        Some("DELETE") => {
            revoke_key(
                &user_id,
                event["pathParameters"]["id"].as_str().unwrap_or(""),
            )
            .await
        }
        Some("POST") => create_key(&user_id, &event["body"], &caller_permissions).await,
        _ => Ok(json_response(
            200,
            json!({ "keys": list_keys(&user_id).await? }),
        )),
    }
}

/// Creates a named key limited to a folder ("" for all) with the permissions asked for.
/// The key is returned once; only its SHA-256 hash is stored, as the row's sort key.
async fn create_key(user_id: &str, body: &Value, caller_permissions: &[&str]) -> Result<Value> {
    let body = body.as_str().filter(|body| !body.is_empty());
    let body = match js::parse(body.unwrap_or("{}")) {
        Ok(body) => into_row(body),
        Err(message) => return Ok(error_response(400, &format!("Invalid JSON: {message}"))),
    };
    let request = read_name(body.get("name")).and_then(|name| {
        let folder = parse_folder(body.get("folder"))?;
        let permissions = read_permissions(body.get("permissions"), caller_permissions)?;
        Ok((name, folder, permissions))
    });
    let (name, folder, permissions) = match request {
        Ok(request) => request,
        Err(message) => return Ok(error_response(400, &message)),
    };
    if permissions.contains(&"admin") && !folder.is_empty() {
        return Ok(error_response(
            400,
            "An admin key reaches the whole account, so it has no folder",
        ));
    }
    if !permissions
        .iter()
        .all(|permission| caller_permissions.contains(permission))
    {
        return Ok(error_response(
            403,
            "A key cannot get a permission the caller does not have",
        ));
    }
    if list_keys(user_id).await?.len() >= MAX_KEYS {
        return Ok(json_response(
            409,
            json!({
                "error": format!("An account holds at most {MAX_KEYS} keys. Revoke one first."),
                "code": "KEY_LIMIT",
            }),
        ));
    }

    let mut secret = [0; 32];
    aws_lc_rs::rand::fill(&mut secret)?;
    let api_key = format!(
        "ckb_{}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(user_id),
        BASE64_URL_SAFE_NO_PAD.encode(secret)
    );
    let id = sha256_hex(&api_key);
    let created_at = js::iso(now_ms());
    dynamo()
        .put_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_item(item(json!({
            "pk": format!("ACCOUNT#{user_id}"),
            "sk": format!("MCP_KEY#{id}"),
            "name": name,
            "folder": folder,
            "permissions": permissions,
            "createdAt": created_at,
        })))
        .send()
        .await?;

    Ok(json_response(
        201,
        json!({
            "id": id,
            "apiKey": api_key,
            "name": name,
            "folder": folder,
            "permissions": permissions,
            "createdAt": created_at,
        }),
    ))
}

/// The caller's keys, oldest first, read strongly so a create sees the one just made.
async fn list_keys(user_id: &str) -> Result<Vec<Value>> {
    let result = dynamo()
        .query()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
        .set_expression_attribute_values(item(json!({
            ":pk": format!("ACCOUNT#{user_id}"),
            ":prefix": "MCP_KEY",
        })))
        .consistent_read(true)
        .send()
        .await?;
    let mut keys: Vec<Value> = result
        .items
        .into_iter()
        .flatten()
        .map(row)
        .map(|key| {
            let named_id = text(&key, "sk").strip_prefix("MCP_KEY#");
            json!({
                "id": named_id.unwrap_or(DEFAULT_KEY_ID),
                "name": if named_id.is_some() { text(&key, "name") } else { "Default key" },
                "folder": text(&key, "folder"),
                "permissions": match named_id {
                    Some(_) => read_mcp_permissions(key.get("permissions")),
                    None => DEFAULT_MCP_PERMISSIONS.to_vec(),
                },
                "createdAt": text(&key, "createdAt"),
            })
        })
        .collect();
    keys.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));

    Ok(keys)
}

/// Deletes one key; the next request with it gets 401, since verification reads strongly.
async fn revoke_key(user_id: &str, id: &str) -> Result<Value> {
    let is_hash = id.len() == 64
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    let sort_key = if id == DEFAULT_KEY_ID {
        "MCP_KEY".to_owned()
    } else if is_hash {
        format!("MCP_KEY#{id}")
    } else {
        return Ok(error_response(400, "Key id is invalid"));
    };
    let deleted = dynamo()
        .delete_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": sort_key }),
        ))
        .condition_expression("attribute_exists(pk)")
        .send()
        .await
        .map_err(anyhow::Error::from);

    match deleted {
        Ok(_) => Ok(json!({ "statusCode": 204 })),
        Err(error) if condition_failure(&error).is_some() => {
            Ok(error_response(404, "Key not found"))
        }
        Err(error) => Err(error),
    }
}

fn read_name(value: Option<&Value>) -> Result<String, String> {
    let name = match value {
        None | Some(Value::Null) => "",
        Some(value) => value.as_str().ok_or("Name must be a string")?,
    };
    if name.is_empty() {
        return Ok("Agent key".to_owned());
    }
    let name = js::trim(name);
    if name.is_empty() || js::len(name) > MAX_NAME_LENGTH || name.contains(char::is_control) {
        return Err(format!(
            "Name must be 1 to {MAX_NAME_LENGTH} characters without control characters"
        ));
    }

    Ok(name.to_owned())
}

/// Reads the permissions asked for, in their fixed order; every key can read.
fn read_permissions(
    value: Option<&Value>,
    caller_permissions: &[&str],
) -> Result<Vec<&'static str>, String> {
    // Left out, a key gets the default as far as its caller holds it, so a narrower admin still succeeds.
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(DEFAULT_MCP_PERMISSIONS
            .into_iter()
            .filter(|permission| caller_permissions.contains(permission))
            .collect());
    };
    let asked: Option<Vec<&str>> = value.as_array().and_then(|asked| {
        asked
            .iter()
            .map(|permission| {
                permission
                    .as_str()
                    .filter(|name| MCP_PERMISSIONS.contains(name))
            })
            .collect()
    });
    let asked = asked.ok_or(format!(
        "Permissions must be a list of {}",
        MCP_PERMISSIONS.join(", ")
    ))?;

    Ok(MCP_PERMISSIONS
        .into_iter()
        .filter(|permission| *permission == "read" || asked.contains(permission))
        .collect())
}

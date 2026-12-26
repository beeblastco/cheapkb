use crate::{
    aws::{dynamo, fetch, item, row},
    utils::{
        bearer_token, check_rate_limit, env, error_response, extract_user_id, json_response,
        now_ms, sha256_hex,
    },
};
use anyhow::{Result, anyhow};
use aws_lc_rs::rand;
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use futures::future::try_join_all;
use serde_json::{Value, json};
use std::time::Duration;

const SESSION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const SESSION_PREFIX: &str = "cks_";
const SHOO_CHECK_URL: &str = "https://shoo.dev/session/check";

/// POST /session trades a verified Shoo token for a 30-day cheapkb session token.
/// DELETE /session ends the caller's own session; DELETE /sessions ends every session.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };
    let token = bearer_token(&event);

    if event["routeKey"] == "DELETE /sessions" {
        delete_all_sessions(&user_id).await?;
        return Ok(json!({ "statusCode": 204 }));
    }
    if event["routeKey"] == "DELETE /session" {
        delete_session(&user_id, token).await?;
        return Ok(json!({ "statusCode": 204 }));
    }

    // A session token cannot mint another one, so a session ends 30 days after Shoo sign-in.
    if token.starts_with(SESSION_PREFIX) {
        return Ok(error_response(403, "Sign in with Shoo to start a session"));
    }
    let allowed = check_rate_limit(
        &user_id,
        &env("RATE_LIMITS_TABLE_NAME"),
        "SESSION",
        20.0,
        20.0,
    )
    .await?;
    if allowed.is_none() {
        return Ok(error_response(429, "Rate limit exceeded. Try again later."));
    }

    match check_shoo_session(token).await? {
        200 => Ok(json_response(201, create_session(&user_id).await?)),
        401 => Ok(error_response(401, "Shoo sign-in is no longer approved")),
        _ => Ok(error_response(503, "Shoo is unavailable. Try again later.")),
    }
}

/// Asks Shoo whether the app is still approved for this token, so a disconnected
/// account cannot start a session. Sends the token's own app origin, as Shoo requires.
/// Returns Shoo's status, or 0 when it cannot be reached.
async fn check_shoo_session(token: &str) -> Result<u16> {
    let payload = token
        .split('.')
        .nth(1)
        .and_then(|payload| BASE64_URL_SAFE_NO_PAD.decode(payload).ok())
        .and_then(|payload| serde_json::from_slice::<Value>(&payload).ok())
        .ok_or_else(|| anyhow!("Invalid JWT"))?;
    let audience = &payload["aud"];
    let audience = audience.get(0).unwrap_or(audience).as_str().unwrap_or("");
    let origin = audience.strip_prefix("origin:").unwrap_or(audience);
    let response = fetch(
        "POST",
        SHOO_CHECK_URL,
        &[
            ("Authorization", &format!("Bearer {token}")),
            ("Origin", origin),
        ],
        Vec::new(),
        Duration::from_secs(5),
    )
    .await;

    Ok(response.map_or(0, |(status, _, _)| status))
}

/// Stores only the token's SHA-256 hash; DynamoDB's TTL removes the row after expiry.
async fn create_session(user_id: &str) -> Result<Value> {
    let mut secret = [0; 32];
    rand::fill(&mut secret)?;
    let token = format!(
        "{SESSION_PREFIX}{}.{}",
        BASE64_URL_SAFE_NO_PAD.encode(user_id),
        BASE64_URL_SAFE_NO_PAD.encode(secret)
    );
    let expires_at = now_ms() + SESSION_MS;
    dynamo()
        .put_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_item(item(json!({
            "pk": format!("ACCOUNT#{user_id}"),
            "sk": format!("SESSION#{}", sha256_hex(&token)),
            "expiresAt": expires_at,
            "ttl": (expires_at + 999) / 1000,
        })))
        .send()
        .await?;

    Ok(json!({ "token": token, "expiresAt": expires_at }))
}

async fn delete_all_sessions(user_id: &str) -> Result<()> {
    let table_name = env("ACCOUNTS_TABLE_NAME");
    let mut start_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(&table_name)
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("ACCOUNT#{user_id}"),
                ":prefix": "SESSION#",
            })))
            .projection_expression("pk, sk")
            .set_exclusive_start_key(start_key)
            // A session started a moment ago must not survive Log out everywhere.
            .consistent_read(true)
            .send()
            .await?;
        let deletes = page
            .items
            .into_iter()
            .flatten()
            .map(row)
            .map(|session| json!({ "pk": session["pk"], "sk": session["sk"] }))
            .map(|key| {
                dynamo()
                    .delete_item()
                    .table_name(&table_name)
                    .set_key(item(key))
                    .send()
            });
        try_join_all(deletes).await?;
        start_key = page.last_evaluated_key;
        if start_key.is_none() {
            return Ok(());
        }
    }
}

async fn delete_session(user_id: &str, token: &str) -> Result<()> {
    dynamo()
        .delete_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_key(item(json!({
            "pk": format!("ACCOUNT#{user_id}"),
            "sk": format!("SESSION#{}", sha256_hex(token)),
        })))
        .send()
        .await?;

    Ok(())
}

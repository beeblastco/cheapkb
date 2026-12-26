use crate::{
    aws::{dynamo, fetch, item, row},
    utils::{bearer_token, env, float, now_ms, sha256_hex},
};
use anyhow::{Context, Result, anyhow, ensure};
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{
    env,
    sync::{Arc, Mutex},
    time::Duration,
};

const JWKS_URL: &str = "https://shoo.dev/.well-known/jwks.json";
const JWKS_MAX_AGE_MS: i64 = 10 * 60 * 1000;
// A token signed by an unknown key asks for the keys again, at most this often.
const JWKS_COOLDOWN_MS: i64 = 30 * 1000;
const SESSION_PREFIX: &str = "cks_";
const SESSION_SECRET_LENGTH: usize = 43;
const SHOO_ISSUER: &str = "https://shoo.dev";

static JWKS: Mutex<Option<(i64, Arc<Vec<Value>>)>> = Mutex::new(None);

/// Why a Shoo token was not accepted.
#[derive(Debug)]
pub enum ShooError {
    Denied(anyhow::Error),
    /// Shoo's keys could not be read, which says nothing about the token.
    Outage(anyhow::Error),
}

/// API Gateway runs this before every API route and caches the verdict per token.
/// Accepts a cheapkb session token or a Shoo ID token.
pub async fn handler(event: Value) -> Result<Value> {
    let token = bearer_token(&event);
    if token.starts_with(SESSION_PREFIX) {
        let user_id = verify_session_token(token).await?;
        return Ok(verdict(&user_id));
    }
    let app_origin = env::var("APP_ORIGIN").unwrap_or("http://localhost:5173".to_owned());

    match verify_shoo_token(token, &app_origin).await {
        Ok(user_id) => Ok(json!({ "isAuthorized": true, "context": { "userId": user_id } })),
        Err(ShooError::Denied(_)) => Ok(verdict("")),
        // A deny is cached for 5 minutes, so an unreachable shoo.dev fails with a 500 instead.
        Err(ShooError::Outage(error)) => Err(error),
    }
}

/// Verifies a Shoo ID token for the app origin and returns its pairwise user id.
/// API Gateway's built-in JWT authorizer only accepts RSA keys and Shoo signs with ES256.
pub async fn verify_shoo_token(id_token: &str, app_origin: &str) -> Result<String, ShooError> {
    let (signed, signature) = id_token
        .rsplit_once('.')
        .ok_or_else(|| denied("Shoo token is not a JWT"))?;
    let (header, payload) = signed
        .split_once('.')
        .ok_or_else(|| denied("Shoo token is not a JWT"))?;
    let header = decode_json(header).map_err(ShooError::Denied)?;
    let signature = BASE64_URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|error| ShooError::Denied(error.into()))?;
    if header["alg"] != "ES256" || header.get("crit").is_some() {
        return Err(denied("Shoo token is not signed with ES256"));
    }

    let key = find_key(&header).await?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
        .verify(signed.as_bytes(), &signature)
        .map_err(|_| denied("Shoo token signature is not valid"))?;
    let claims = decode_json(payload).map_err(ShooError::Denied)?;

    check_claims(&claims, app_origin).map_err(ShooError::Denied)
}

/// Returns the public key that signed the token, asking Shoo again when the key is new.
async fn find_key(header: &Value) -> Result<Vec<u8>, ShooError> {
    let cached = JWKS.lock().unwrap().clone();
    let cached = cached.filter(|(fetched_at, _)| now_ms() < fetched_at + JWKS_MAX_AGE_MS);
    if let Some((fetched_at, keys)) = cached {
        match match_key(&keys, header) {
            Ok(Some(key)) => return Ok(key),
            Ok(None) if now_ms() >= fetched_at + JWKS_COOLDOWN_MS => {}
            Ok(None) => return Err(denied("Shoo token names an unknown key")),
            Err(error) => return Err(ShooError::Denied(error)),
        }
    }

    let keys = load_jwks().await?;
    *JWKS.lock().unwrap() = Some((now_ms(), keys.clone()));

    match_key(&keys, header)
        .map_err(ShooError::Denied)?
        .ok_or_else(|| denied("Shoo token names an unknown key"))
}

async fn load_jwks() -> Result<Arc<Vec<Value>>, ShooError> {
    let (status, _, body) = fetch(
        "GET",
        JWKS_URL,
        &[("Accept", "application/json, application/jwk-set+json")],
        Vec::new(),
        Duration::from_secs(5),
    )
    .await
    .map_err(ShooError::Outage)?;
    if status != 200 {
        return Err(ShooError::Outage(anyhow!(
            "Shoo's key set answered HTTP {status}"
        )));
    }
    let mut jwks: Value = serde_json::from_slice(&body)
        .context("Shoo's key set is not JSON")
        .map_err(ShooError::Outage)?;
    match jwks["keys"].take() {
        Value::Array(keys) => Ok(Arc::new(keys)),
        _ => Err(denied("Shoo's key set is malformed")),
    }
}

/// Returns the owner of a live session token, or "" when it is unknown, revoked or expired.
/// The row is keyed by the full token's hash, so a forged user id in the prefix finds nothing.
async fn verify_session_token(token: &str) -> Result<String> {
    let Some(user_id) = session_user_id(token) else {
        return Ok(String::new());
    };
    let result = dynamo()
        .get_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_key(item(json!({
            "pk": format!("ACCOUNT#{user_id}"),
            "sk": format!("SESSION#{}", sha256_hex(token)),
        })))
        // A session is read right after it is written, and a stale deny is cached for 5 minutes.
        .consistent_read(true)
        .send()
        .await?;
    let expires_at = result
        .item
        .map(row)
        .map_or(0.0, |session| float(&session, "expiresAt"));

    Ok(if expires_at > now_ms() as f64 {
        user_id
    } else {
        String::new()
    })
}

/// Checks who issued the token, for which app and until when, and returns its user id.
fn check_claims(claims: &Value, app_origin: &str) -> Result<String> {
    ensure!(
        claims["iss"] == SHOO_ISSUER,
        "Shoo token has another issuer"
    );
    let mut audiences = vec![format!("origin:{}", origin(app_origin))];
    // Tokens minted for the local dev server are only accepted outside production.
    if env("DEPLOYMENT_STAGE") != "production" {
        audiences.push("origin:http://localhost:5173".to_owned());
    }
    let is_expected = |audience: &Value| audiences.iter().any(|expected| audience == expected);
    let is_for_app = match &claims["aud"] {
        Value::Array(audience) => audience.iter().any(is_expected),
        audience => is_expected(audience),
    };
    ensure!(is_for_app, "Shoo token is for another app");
    let now = now_ms().div_euclid(1000) as f64;
    if let Some(not_before) = claims.get("nbf") {
        ensure!(
            not_before.as_f64().is_some_and(|at| at <= now),
            "Shoo token is not active yet"
        );
    }
    if let Some(expires_at) = claims.get("exp") {
        ensure!(
            expires_at.as_f64().is_some_and(|at| at > now),
            "Shoo token expired"
        );
    }

    claims["pairwise_sub"]
        .as_str()
        .map(str::to_owned)
        .context("Shoo token missing pairwise_sub")
}

fn decode_json(part: &str) -> Result<Value> {
    let value: Value = serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(part)?)?;
    ensure!(value.is_object(), "Shoo token part is not an object");

    Ok(value)
}

fn denied(message: &str) -> ShooError {
    ShooError::Denied(anyhow!(message.to_owned()))
}

/// The uncompressed P-256 point of the one key that can have signed the token, or None when the
/// set has no such key.
fn match_key(keys: &[Value], header: &Value) -> Result<Option<Vec<u8>>> {
    let mut matching = keys.iter().filter(|key| {
        key["kty"] == "EC"
            && key["crv"] == "P-256"
            && (!header["kid"].is_string() || key["kid"] == header["kid"])
            && key.get("alg").is_none_or(|alg| alg == "ES256")
            && key.get("use").is_none_or(|usage| usage == "sig")
            && key["key_ops"]
                .as_array()
                .is_none_or(|operations| operations.iter().any(|name| name == "verify"))
    });
    let Some(key) = matching.next() else {
        return Ok(None);
    };
    ensure!(
        matching.next().is_none(),
        "Shoo's key set has several matching keys"
    );
    let mut point = vec![4];
    for coordinate in ["x", "y"] {
        point.extend(BASE64_URL_SAFE_NO_PAD.decode(key[coordinate].as_str().unwrap_or(""))?);
    }

    Ok(Some(point))
}

/// The scheme, host and port of a URL, as a browser writes an origin.
fn origin(url: &str) -> String {
    let url = url.to_ascii_lowercase();
    let host_start = url.find("://").map_or(0, |at| at + 3);
    let host_end = url[host_start..]
        .find(['/', '?', '#'])
        .map_or(url.len(), |at| host_start + at);
    let origin = &url[..host_end];
    let default_port = if origin.starts_with("https:") {
        ":443"
    } else {
        ":80"
    };

    origin
        .strip_suffix(default_port)
        .unwrap_or(origin)
        .to_owned()
}

/// The user id in a well-formed session token.
fn session_user_id(token: &str) -> Option<String> {
    let (user_id, secret) = token.strip_prefix(SESSION_PREFIX)?.split_once('.')?;
    let is_base64url = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    if !(1..=200).contains(&user_id.len())
        || secret.len() != SESSION_SECRET_LENGTH
        || !is_base64url(user_id)
        || !is_base64url(secret)
    {
        return None;
    }

    String::from_utf8(BASE64_URL_SAFE_NO_PAD.decode(user_id).ok()?).ok()
}

fn verdict(user_id: &str) -> Value {
    json!({ "isAuthorized": !user_id.is_empty(), "context": { "userId": user_id } })
}

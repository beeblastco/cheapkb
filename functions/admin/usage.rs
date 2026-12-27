use crate::utils::{env, extract_user_id, get_usage_summary, json_response};
use anyhow::Result;
use serde_json::Value;

/// GET /account/usage: returns the caller's usage summary for the current month.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let summary = get_usage_summary(&user_id, &env("ACCOUNTS_TABLE_NAME")).await?;

    Ok(json_response(200, summary))
}

use crate::{
    aws::{dynamo, item, row},
    utils::{
        account_id, default_plan_id, env, error_response, extract_user_id, get_default_plan,
        json_response, object, some, text,
    },
};
use anyhow::Result;
use serde_json::{Value, json};

/// GET /account: returns the caller's profile, plan and stored bytes.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let result = dynamo()
        .get_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": "PROFILE" }),
        ))
        .send()
        .await?;
    let Some(account) = result.item.map(row) else {
        return Ok(error_response(404, "Account not found"));
    };
    let plan = get_default_plan(None).await?.unwrap_or_default();
    let plan_value = |key: &str, missing: Value| Some(some(&plan, key).cloned().unwrap_or(missing));

    Ok(json_response(
        200,
        object([
            ("userId", Some(account_id(text(&account, "pk")).into())),
            ("planId", plan_value("planId", default_plan_id().into())),
            (
                "priceMonthlyCents",
                plan_value("priceMonthlyCents", 0.into()),
            ),
            (
                "monthlyAllowanceCents",
                plan_value("monthlyAllowanceCents", 0.into()),
            ),
            ("storageBytes", account.get("storageBytes").cloned()),
            ("createdAt", account.get("createdAt").cloned()),
            ("updatedAt", account.get("updatedAt").cloned()),
        ]),
    ))
}

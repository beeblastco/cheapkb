use crate::{
    aws::{dynamo, item},
    utils::{decode_tag_name, env, extract_user_id, json_response},
};
use anyhow::Result;
use serde_json::{Value, json};

/// API handler for DELETE /tags/{name}; removes the caller's tag.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let name = match decode_tag_name(&event) {
        Ok(name) => name,
        Err(response) => return Ok(response),
    };

    dynamo()
        .delete_item()
        .table_name(env("TAGS_TABLE_NAME"))
        .set_key(item(json!({
            "pk": format!("USER#{user_id}"),
            "sk": format!("TAG#{}", name.to_lowercase()),
        })))
        .send()
        .await?;

    Ok(json_response(200, json!({ "name": name, "deleted": true })))
}

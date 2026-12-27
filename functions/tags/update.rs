use crate::{
    aws::{condition_failure, dynamo, item, names, row},
    tags::{color_error, create::parse_tag_body, parse_color},
    utils::{decode_tag_name, env, error_response, extract_user_id, json_response, object, some},
};
use anyhow::Result;
use aws_sdk_dynamodb::types::ReturnValue;
use serde_json::{Value, json};

/// API handler for PATCH /tags/{name}; changes the color of the caller's tag.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let name = match decode_tag_name(&event) {
        Ok(name) => name,
        Err(response) => return Ok(response),
    };

    let body = match parse_tag_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    let Some(color) = parse_color(body.get("color")) else {
        return Ok(color_error());
    };

    let updated = dynamo()
        .update_item()
        .table_name(env("TAGS_TABLE_NAME"))
        .set_key(item(json!({
            "pk": format!("USER#{user_id}"),
            "sk": format!("TAG#{}", name.to_lowercase()),
        })))
        .update_expression("SET #color = :color")
        .set_expression_attribute_names(names([("#color", "color")]))
        .set_expression_attribute_values(item(json!({ ":color": color })))
        .condition_expression("attribute_exists(pk)")
        .return_values(ReturnValue::AllNew)
        .send()
        .await
        .map_err(anyhow::Error::from);
    let stored = match updated {
        Ok(output) => output.attributes.map(row).unwrap_or_default(),
        Err(error) if condition_failure(&error).is_some() => {
            return Ok(error_response(404, "Tag not found"));
        }
        Err(error) => return Err(error),
    };
    let tag = object([
        (
            "name",
            Some(some(&stored, "name").cloned().unwrap_or(name.into())),
        ),
        ("color", Some(color.into())),
        ("createdAt", stored.get("createdAt").cloned()),
    ]);

    Ok(json_response(200, json!({ "tag": tag })))
}

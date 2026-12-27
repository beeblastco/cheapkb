use crate::{
    aws::{dynamo, item, row},
    tags::{DEFAULT_TAG_COLOR, parse_color},
    utils::{env, extract_user_id, json_response, object, text},
};
use anyhow::{Result, anyhow};
use icu_collator::{
    Collator,
    options::{CollatorOptions, Strength},
};
use serde_json::{Value, json};

/// API handler for GET /tags; returns the caller's tags sorted by name.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let mut tags = Vec::new();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(env("TAGS_TABLE_NAME"))
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("USER#{user_id}"),
                ":prefix": "TAG#",
            })))
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        tags.extend(page.items.into_iter().flatten().map(row));
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            break;
        }
    }

    // Case and accents do not change the order, as in the web app.
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Primary);
    let collator =
        Collator::try_new(Default::default(), options).map_err(|error| anyhow!("{error}"))?;
    tags.sort_by(|left, right| collator.compare(text(left, "name"), text(right, "name")));

    let tags: Vec<Value> = tags
        .iter()
        .map(|tag| {
            let color = parse_color(tag.get("color")).unwrap_or(DEFAULT_TAG_COLOR);
            object([
                ("name", tag.get("name").cloned()),
                ("color", Some(color.into())),
                ("createdAt", tag.get("createdAt").cloned()),
            ])
        })
        .collect();

    Ok(json_response(
        200,
        json!({ "count": tags.len(), "tags": tags }),
    ))
}

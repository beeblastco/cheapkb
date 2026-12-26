use crate::{
    aws::{cancellation_reasons, dynamo, item, row},
    tags::{DEFAULT_TAG_COLOR, color_error, parse_color},
    utils::{env, error_response, extract_user_id, float, json_response, now_ms, object, text},
};
use anyhow::Result;
use aws_sdk_dynamodb::types::{Put, Select, TransactWriteItem, Update};
use cheapkb_logic::{Row, js};
use serde_json::{Value, json};

const MAX_TAG_LENGTH: usize = 50;
const MAX_TAGS_PER_USER: i32 = 200;
// Creates that lose the TAGSEQ race recount and retry this many times.
const MAX_COMMIT_ATTEMPTS: usize = 3;

/// API handler for POST /tags; creates a tag, or returns the existing one with that name.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let body = match parse_tag_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };

    let name = js::trim(text(&body, "name"));
    if name.is_empty() {
        return Ok(error_response(400, "Tag name is required"));
    }
    if js::len(name) > MAX_TAG_LENGTH {
        return Ok(error_response(
            400,
            &format!("Tag name must be {MAX_TAG_LENGTH} characters or fewer"),
        ));
    }

    let color = parse_color(body.get("color"));
    if body.contains_key("color") && color.is_none() {
        return Ok(color_error());
    }

    let pk = format!("USER#{user_id}");
    let sk = format!("TAG#{}", name.to_lowercase());

    let existing = dynamo()
        .get_item()
        .table_name(env("TAGS_TABLE_NAME"))
        .set_key(item(json!({ "pk": pk, "sk": sk })))
        .send()
        .await?;
    if let Some(stored) = existing.item.map(row) {
        return Ok(tag_response(&stored));
    }

    create_within_cap(&pk, &sk, name, color.unwrap_or(DEFAULT_TAG_COLOR)).await
}

/// Creates the tag unless the user is at the cap. Creates commit one at a time against
/// TAGSEQ, so concurrent ones cannot pass the cap (proofs/Proofs/TagCap.lean).
async fn create_within_cap(pk: &str, sk: &str, name: &str, color: &str) -> Result<Value> {
    let table_name = env("TAGS_TABLE_NAME");
    let tag = json!({
        "pk": pk,
        "sk": sk,
        "name": name,
        "color": color,
        "createdAt": js::iso(now_ms()),
    });
    for _ in 0..MAX_COMMIT_ATTEMPTS {
        let sequence = dynamo()
            .get_item()
            .table_name(&table_name)
            .set_key(item(json!({ "pk": pk, "sk": "TAGSEQ" })))
            .consistent_read(true)
            .send()
            .await?;
        let seen = sequence
            .item
            .map(row)
            .map_or(0.0, |sequence| float(&sequence, "seq"));
        let count = dynamo()
            .query()
            .table_name(&table_name)
            .select(Select::Count)
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({ ":pk": pk, ":prefix": "TAG#" })))
            .consistent_read(true)
            .send()
            .await?;
        if count.count >= MAX_TAGS_PER_USER {
            return Ok(error_response(
                409,
                &format!("Tag limit reached ({MAX_TAGS_PER_USER} per user)"),
            ));
        }

        let created = dynamo()
            .transact_write_items()
            .transact_items(
                TransactWriteItem::builder()
                    .put(
                        Put::builder()
                            .table_name(&table_name)
                            .set_item(item(tag.clone()))
                            .condition_expression("attribute_not_exists(pk)")
                            .build()?,
                    )
                    .build(),
            )
            .transact_items(
                TransactWriteItem::builder()
                    .update(
                        Update::builder()
                            .table_name(&table_name)
                            .set_key(item(json!({ "pk": pk, "sk": "TAGSEQ" })))
                            .update_expression("SET seq = :next")
                            .condition_expression("attribute_not_exists(seq) OR seq = :seen")
                            .set_expression_attribute_values(item(json!({
                                ":next": js::number(seen + 1.0),
                                ":seen": js::number(seen),
                            })))
                            .build()?,
                    )
                    .build(),
            )
            .send()
            .await
            .map_err(anyhow::Error::from);
        let Err(error) = created else {
            return Ok(tag_response(&crate::utils::into_row(tag)));
        };
        let Some(reasons) = cancellation_reasons(&error) else {
            return Err(error);
        };
        // A failed Put means another request created this tag; anything else recounts.
        if reasons.first().and_then(|reason| reason.code()) == Some("ConditionalCheckFailed") {
            return raced_response(pk, sk).await;
        }
    }

    Ok(error_response(
        409,
        "Tag changed concurrently; please retry",
    ))
}

/// Returns the tag a concurrent create stored, or a conflict when it is already gone.
async fn raced_response(pk: &str, sk: &str) -> Result<Value> {
    let raced = dynamo()
        .get_item()
        .table_name(env("TAGS_TABLE_NAME"))
        .set_key(item(json!({ "pk": pk, "sk": sk })))
        .consistent_read(true)
        .send()
        .await?;

    Ok(match raced.item.map(row) {
        Some(tag) => tag_response(&tag),
        None => error_response(409, "Tag changed concurrently; please retry"),
    })
}

/// The request's JSON object, or the 400 response when it is something else. An empty body is {}.
pub fn parse_tag_body(event: &Value) -> Result<Row, Value> {
    match js::parse(event["body"].as_str().unwrap_or("{}")) {
        Ok(Value::Object(body)) => Ok(body),
        Ok(_) => Err(error_response(400, "Request body must be a JSON object")),
        Err(message) => Err(error_response(400, &format!("Invalid JSON: {message}"))),
    }
}

fn tag_response(tag: &Row) -> Value {
    let tag = object([
        ("name", tag.get("name").cloned()),
        (
            "color",
            Some(
                parse_color(tag.get("color"))
                    .unwrap_or(DEFAULT_TAG_COLOR)
                    .into(),
            ),
        ),
        ("createdAt", tag.get("createdAt").cloned()),
    ]);

    json_response(200, json!({ "tag": tag }))
}

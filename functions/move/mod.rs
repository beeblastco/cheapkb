use crate::{
    admin::update::{Edit, edit_document, stored_edit},
    aws::{self, condition_failure, dynamo, item},
    pipeline::message_id,
    utils::{env, float, get_document, queue_group, text},
};
use anyhow::{Result, anyhow};
use cheapkb_logic::{Row, js};
use futures::future::join_all;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

// A failed edit already rewrote every vector, so it runs again rarely: the SQS delay cap.
const FAILED_RETRY_SECONDS: i64 = 15 * 60;
const FIRST_RETRY_SECONDS: i64 = 5;
// A vector comes back as about 25 KB of JSON, so this many stay well within 256 MB.
const MAX_CHUNKS_AT_ONCE: u32 = 1000;
const MAX_RETRY_SECONDS: i64 = 60;
const MAX_WAIT_SECONDS: i64 = 2 * 60 * 60;

/// Pipeline move stage: moves one document to its movingTo under the edit lease, then clears
/// movingTo. A document still processing is asked again later; a gone one is done.
pub async fn handler(records: &[Value]) -> Vec<String> {
    // Moves mostly wait on AWS, so they run together, within a limit on the chunks in memory.
    let room = Semaphore::new(MAX_CHUNKS_AT_ONCE as usize);
    let moves = join_all(records.iter().map(async |record| {
        let moved = move_document(record["body"].as_str().unwrap_or(""), &room).await;
        moved.err().map(|error| {
            eprintln!("[move] {} {error:#}", message_id(record));
            message_id(record)
        })
    }))
    .await;

    moves.into_iter().flatten().collect()
}

/// Only clears the target this move read, so a newer move queued meanwhile still stands.
async fn clear_moving_to(document: &Row, target: &str) -> Result<()> {
    let cleared = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": document["pk"], "sk": "META" })))
        .update_expression("REMOVE movingTo")
        .condition_expression("movingTo = :target")
        .set_expression_attribute_values(item(json!({ ":target": target })))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match cleared {
        Err(error) if condition_failure(&error).is_none() => Err(error),
        _ => Ok(()),
    }
}

async fn move_document(body: &str, room: &Semaphore) -> Result<()> {
    let mut message = js::parse(body).map_err(|error| anyhow!(error))?;
    let document_id = message["documentId"].as_str().unwrap_or("").to_owned();
    let document = get_document(&document_id, &env("TABLE_NAME"), true).await?;
    // A newer move replaced this one's target, and its own message moves the document.
    let Some(document) = document.filter(|document| {
        document.get("userId") == message.get("userId")
            && document.get("movingTo") == message.get("to")
    }) else {
        return Ok(());
    };
    let target = message["to"].as_str().unwrap_or("").to_owned();
    if text(&document, "folder") != target {
        let chunks = float(&document, "chunkCount") as u32;
        // A document that changes during this wait refuses the lease and is asked again.
        let held = room
            .acquire_many(chunks.clamp(1, MAX_CHUNKS_AT_ONCE))
            .await?;
        let edit = Edit {
            folder: target.clone(),
            ..stored_edit(&document)
        };
        let result = edit_document(&document, &edit, Some(&target), "").await?;
        drop(held);
        let status = result["statusCode"].as_u64().unwrap_or(500);
        // The move's own write cleared movingTo, and a gone document needs nothing.
        if status == 404 || status < 400 {
            return Ok(());
        }
        let reply = result["body"].as_str().unwrap_or("{}");
        let refusal = js::parse(reply).unwrap_or_default();
        let waited = message["waitedSeconds"].as_i64().unwrap_or(0);
        // A coded refusal (name taken, not movable) is final. A busy document is asked again
        // after as long as it has waited so far, which doubles the wait up to the maximum.
        if refusal["code"].is_null() && waited < MAX_WAIT_SECONDS {
            let delay = if status == 409 {
                waited.clamp(FIRST_RETRY_SECONDS, MAX_RETRY_SECONDS)
            } else {
                FAILED_RETRY_SECONDS
            };
            message["waitedSeconds"] = (waited + delay).into();
            aws::sqs()
                .send_message()
                .queue_url(env("PIPELINE_QUEUE_URL"))
                .set_message_group_id(queue_group(text(&document, "userId")))
                .message_body(js::stringify(&message))
                .delay_seconds(delay as i32)
                .send()
                .await?;
            return Ok(());
        }
        eprintln!("[move] {document_id} stays: {reply}");
    }

    clear_moving_to(&document, &target).await
}

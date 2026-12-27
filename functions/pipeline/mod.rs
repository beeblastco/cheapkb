use crate::{admin::folders, aws, chunk, embed, move_document, parse, utils::env};
use anyhow::Result;
use aws_sdk_dynamodb::operation::update_item::UpdateItemError;
use aws_sdk_s3::{
    error::SdkError,
    operation::{get_object::GetObjectError, put_object::PutObjectError},
};
use cheapkb_logic::js;
use serde_json::{Value, json};

// Waits that double from 10 seconds, 10 minutes in all. The three receives after them still end
// inside the hour that reindex and the processing limit wait for.
const FIRST_RESEND_WAIT_SECONDS: i32 = 10;
const MAX_RESENDS: u32 = 6;

const STAGES: [&str; 5] = ["chunk", "delete", "embed", "move", "parse"];

/// Pipeline queue Lambda entry. One queue feeds every stage so Lambda idle-polls
/// a single event source, which saves the SQS free tier.
pub async fn handler(event: Value) -> Result<Value> {
    let mut failures = Vec::new();
    let is_only_record = event["Records"]
        .as_array()
        .is_some_and(|all| all.len() == 1);
    let mut by_stage: Vec<(&str, Vec<Value>)> = Vec::new();

    for record in event["Records"].as_array().into_iter().flatten() {
        let Some(stage) = read_stage(record) else {
            eprintln!("[pipeline] Unroutable record: {}", message_id(record));
            failures.push(message_id(record));
            continue;
        };
        match by_stage.iter_mut().find(|(name, _)| *name == stage) {
            Some((_, records)) => records.push(record.clone()),
            None => by_stage.push((stage, vec![record.clone()])),
        }
    }

    for (stage, records) in by_stage {
        failures.extend(match stage {
            "chunk" => chunk::handler(&records).await,
            "delete" => folders::finish_deletes(&records).await,
            "embed" => embed::handler(&records).await,
            "move" => move_document::handler(&records).await,
            _ => parse::handler(&records, is_only_record).await,
        });
    }

    Ok(batch_response(failures))
}

/// Queues a parse or chunk message again after a short wait when S3 or DynamoDB failed on its
/// side, and returns whether it did. The copy has its own three receives, so a longer outage
/// still gets the full retries. A failed queue or chunk row write waits the full 900 seconds:
/// embeds may be queued, or other rows still being written, and must not be overwritten.
/// The copy keeps the record's group, since DynamoDB may be too short to name the customer.
pub async fn send_again(record: &Value, message: &Value, error: &anyhow::Error) -> bool {
    let resends = message["resends"].as_u64().unwrap_or(0) as u32;
    let is_brief = is_server_error::<GetObjectError>(error)
        || is_server_error::<PutObjectError>(error)
        || is_server_error::<UpdateItemError>(error);
    if !is_brief || resends >= MAX_RESENDS {
        return false;
    }

    let mut message = message.clone();
    message["resends"] = (resends + 1).into();
    let sent = aws::sqs()
        .send_message()
        .queue_url(env("PIPELINE_QUEUE_URL"))
        .set_message_group_id(
            record["attributes"]["MessageGroupId"]
                .as_str()
                .map(str::to_owned),
        )
        .message_body(js::stringify(&message))
        .delay_seconds(FIRST_RESEND_WAIT_SECONDS << resends)
        .send()
        .await;
    match &sent {
        Ok(_) => println!("[pipeline] Sent again after a brief error: {error:#}"),
        Err(refusal) => eprintln!("[pipeline] Could not send again: {refusal}"),
    }

    sent.is_ok()
}

/// The answer that makes SQS redeliver only the failed messages.
pub fn batch_response(failures: Vec<String>) -> Value {
    let failures: Vec<Value> = failures
        .into_iter()
        .map(|id| json!({ "itemIdentifier": id }))
        .collect();

    json!({ "batchItemFailures": failures })
}

pub fn message_id(record: &Value) -> String {
    record["messageId"].as_str().unwrap_or("").to_owned()
}

/// How many times SQS has delivered the message.
pub fn receive_count(record: &Value) -> i64 {
    record["attributes"]["ApproximateReceiveCount"]
        .as_str()
        .and_then(crate::utils::parse_int)
        .unwrap_or(1)
}

fn is_server_error<E: std::error::Error + Send + Sync + 'static>(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<SdkError<E>>()
        .and_then(SdkError::raw_response)
        .is_some_and(|response| response.status().is_server_error())
}

/// Reads the stage a record names, or None when it names no known stage.
fn read_stage(record: &Value) -> Option<&'static str> {
    let body = js::parse(record["body"].as_str()?).ok()?;

    STAGES.into_iter().find(|stage| body["stage"] == *stage)
}

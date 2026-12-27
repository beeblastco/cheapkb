use crate::{admin::folders, chunk, embed, move_document, parse};
use anyhow::Result;
use cheapkb_logic::js;
use serde_json::{Value, json};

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

/// Reads the stage a record names, or None when it names no known stage.
fn read_stage(record: &Value) -> Option<&'static str> {
    let body = js::parse(record["body"].as_str()?).ok()?;

    STAGES.into_iter().find(|stage| body["stage"] == *stage)
}

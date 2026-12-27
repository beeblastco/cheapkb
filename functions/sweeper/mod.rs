use crate::{
    aws::{self, condition_failure, dynamo, item, names, row},
    utils::{capture_event, env, get_document, into_row, now_ms, queue_group, text},
};
use anyhow::Result;
use aws_sdk_dynamodb::types::ReturnValue;
use aws_sdk_lambda::{primitives::Blob, types::InvocationType};
use cheapkb_logic::js;
use serde_json::{Value, json};

const MAX_BATCHES: usize = 50;
const QUIET_MS: i64 = 30 * 60 * 1000;

/// Runs hourly so nothing that lands in a dead-letter queue is silently lost.
pub async fn handler(_: Value) -> Result<Value> {
    drain(&env("PIPELINE_DLQ_URL"), redrive_pipeline_message).await?;
    drain(&env("ADAPTER_DLQ_URL"), redrive_adapter_event).await?;

    Ok(Value::Null)
}

/// A move that kept failing is given up: its document stays where it is and stops saying it
/// is moving, unless a newer move replaced the target.
async fn cancel_move(document_id: &str, to: &str) -> Result<()> {
    let cancelled = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("REMOVE movingTo")
        .condition_expression("movingTo = :to")
        .set_expression_attribute_values(item(json!({ ":to": to })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    if let Err(error) = cancelled
        && condition_failure(&error).is_none()
    {
        return Err(error);
    }
    eprintln!("[sweeper] Gave up moving {document_id} to {to}");

    Ok(())
}

/// Drains a dead-letter queue through handle, which returns false to leave
/// a message for the next run.
async fn drain(queue_url: &str, handle: impl AsyncFn(&str) -> Result<bool>) -> Result<()> {
    for _ in 0..MAX_BATCHES {
        let messages = aws::sqs()
            .receive_message()
            .queue_url(queue_url)
            .max_number_of_messages(10)
            .visibility_timeout(300)
            .wait_time_seconds(1)
            .send()
            .await?
            .messages
            .unwrap_or_default();
        if messages.is_empty() {
            return Ok(());
        }

        for message in messages {
            let kept = match handle(message.body().unwrap_or("")).await {
                Ok(false) => continue,
                Ok(true) => aws::sqs()
                    .delete_message()
                    .queue_url(queue_url)
                    .set_receipt_handle(message.receipt_handle.clone())
                    .send()
                    .await
                    .err()
                    .map(anyhow::Error::from),
                Err(error) => Some(error),
            };
            if let Some(error) = kept {
                eprintln!(
                    "[sweeper] Kept {} for later: {error:#}",
                    message.message_id().unwrap_or("a message")
                );
            }
        }
    }

    Ok(())
}

/// Marks a stuck document FAILED at step unless it already settled.
async fn mark_failed(document_id: &str, step: &'static str) -> Result<()> {
    let failed = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .return_values(ReturnValue::AllNew)
        .update_expression("SET #s = :failed, lastError = :e, failedStep = :f, updatedAt = :t")
        .condition_expression(
            "attribute_exists(pk) AND NOT #s IN (:deleting, :embedded, :failed, :updating)",
        )
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":deleting": "DELETING",
            ":e": "Processing stopped unexpectedly. Reindex to try again.",
            ":embedded": "EMBEDDED",
            ":f": step,
            ":failed": "FAILED",
            ":t": js::iso(now_ms()),
            ":updating": "UPDATING",
        })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    let document = match failed {
        Ok(output) => output.attributes.map(row).unwrap_or_default(),
        Err(error) if condition_failure(&error).is_some() => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut properties = json!({ "document_id": document_id });
    if let Some(mime_type) = document.get("mimeType") {
        properties["mime_type"] = mime_type.clone();
    }
    properties["step"] = step.into();
    // Not awaited: one sweep can fail hundreds of documents, and a slow PostHog
    // must not push it past its timeout.
    tokio::spawn(async move {
        capture_event(text(&document, "userId"), "document_failed", properties).await;
    });

    Ok(())
}

/// S3 gives up on an adapter after two retries. One more try an hour later covers
/// an outage; a second failure is logged and dropped.
async fn redrive_adapter_event(body: &str) -> Result<bool> {
    let mut record = js::parse(body).unwrap_or_default();
    let payload = into_row(record["requestPayload"].take());
    let function_arn = record["requestContext"]["functionArn"]
        .as_str()
        .unwrap_or("");
    if function_arn.is_empty() || payload.is_empty() || sweeps(&payload) >= 1 {
        eprintln!("[sweeper] Dropping adapter event: {body}");
        return Ok(true);
    }

    let mut payload = Value::Object(payload);
    payload["sweeps"] = 1.into();
    aws::lambda()
        .invoke()
        .function_name(function_arn)
        .invocation_type(InvocationType::Event)
        .payload(Blob::new(js::stringify(&payload)))
        .send()
        .await?;

    Ok(true)
}

/// Gives a dead-lettered pipeline message one more try, then marks its document FAILED.
/// A document that already settled, or that a reindex is moving again, is left alone.
async fn redrive_pipeline_message(body: &str) -> Result<bool> {
    let message = into_row(js::parse(body).unwrap_or_default());
    let document_id = text(&message, "documentId");
    let stage = text(&message, "stage");
    if stage == "move"
        && !document_id.is_empty()
        && let Some(to) = message.get("to").and_then(Value::as_str)
    {
        cancel_move(document_id, to).await?;
        return Ok(true);
    }
    let step = match stage {
        "chunk" => "CHUNKING",
        "embed" => "EMBEDDING",
        "parse" => "PARSING",
        _ => "",
    };
    if document_id.is_empty() || step.is_empty() {
        eprintln!("[sweeper] Dropping pipeline message: {body}");
        return Ok(true);
    }

    let document = get_document(document_id, &env("TABLE_NAME"), true).await?;
    let Some(document) = document.filter(|document| {
        !matches!(
            text(document, "status"),
            "DELETING" | "EMBEDDED" | "FAILED" | "UPDATING"
        )
    }) else {
        return Ok(true);
    };
    let updated_at = js::parse_date(text(&document, "updatedAt"));
    if updated_at.is_some_and(|updated_at| now_ms() - updated_at < QUIET_MS) {
        return Ok(false);
    }

    if sweeps(&message) < 1 {
        let mut again = Value::Object(message.clone());
        again["sweeps"] = 1.into();
        aws::sqs()
            .send_message()
            .queue_url(env("PIPELINE_QUEUE_URL"))
            .set_message_group_id(queue_group(text(&document, "userId")))
            .message_body(js::stringify(&again))
            .send()
            .await?;
        return Ok(true);
    }
    mark_failed(document_id, step).await?;
    println!("[sweeper] Marked {document_id} FAILED");

    Ok(true)
}

/// How often the sweeper already sent this message again.
fn sweeps(message: &cheapkb_logic::Row) -> u64 {
    message.get("sweeps").and_then(Value::as_u64).unwrap_or(0)
}

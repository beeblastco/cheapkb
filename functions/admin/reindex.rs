use crate::{
    aws::{self, condition_failure, dynamo, item, names},
    utils::{
        check_rate_limit, check_usage_limit, env, error_response, extract_user_id, get_document,
        has_parsed_text, json_response, now_ms, object, queue_group, text,
    },
};
use anyhow::Result;
use cheapkb_logic::{is_owned_in_scope, js};
use futures::future::try_join;
use serde_json::{Value, json};

// SQS gives a message 3 receives at 900s visibility, so a document still in a
// processing status after an hour is stuck and safe to restart.
const STALE_PROCESSING_MS: i64 = 60 * 60 * 1000;
// Matches the ingest adapter's grace for a late replacement POST, so a reindex
// never races a replacement that may still land.
const REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;

/// POST /documents/{id}/reindex: requeues a settled or stuck document from its last good stage.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    // Both limits are read at once; the rate limit still answers first.
    let (remaining, has_allowance) = try_join(
        check_rate_limit(
            &user_id,
            &env("RATE_LIMITS_TABLE_NAME"),
            "REINDEX",
            10.0,
            10.0,
        ),
        check_usage_limit(&user_id, &env("ACCOUNTS_TABLE_NAME")),
    )
    .await?;
    if remaining.is_none() {
        let mut response = error_response(429, "Rate limit exceeded. Try again later.");
        response["headers"]["X-RateLimit-Remaining"] = "0".into();
        return Ok(response);
    }
    if !has_allowance {
        return Ok(error_response(
            429,
            "Monthly usage allowance reached. Upgrade to continue.",
        ));
    }

    let document_id = event["pathParameters"]["id"].as_str().unwrap_or("");
    if document_id.is_empty() {
        return Ok(error_response(400, "Document ID is required"));
    }

    // A folder key reads strongly, so a document just moved out of its folder stays hidden.
    let table_name = env("TABLE_NAME");
    let document = get_document(document_id, &table_name, !scope.is_empty()).await?;
    let Some(document) =
        document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))
    else {
        return Ok(error_response(404, "Document not found"));
    };
    let now_ms = now_ms();
    let replacement_expires_at = js::parse_date(text(&document, "replacementExpiresAt"));
    if replacement_expires_at.is_some_and(|at| at + REPLACEMENT_GRACE_MS > now_ms) {
        return Ok(error_response(
            409,
            "A replacement upload is pending; try again once it finishes",
        ));
    }

    let status = text(&document, "status");
    let failed_step = text(&document, "failedStep");
    let updated_at = text(&document, "updatedAt");
    let is_processing = matches!(
        status,
        "QUEUED" | "PARSING" | "PARSED" | "CHUNKING" | "CHUNKED" | "EMBEDDING"
    );
    let is_stale = is_processing
        && js::parse_date(updated_at).is_some_and(|at| now_ms - at > STALE_PROCESSING_MS);
    if !(status == "EMBEDDED" || (status == "FAILED" && failed_step != "UPLOAD") || is_stale) {
        let message = if status == "FAILED" {
            "Upload the file again instead of reindexing"
        } else {
            "Document is still processing"
        };
        return Ok(json_response(
            409,
            json!({ "error": message, "status": status }),
        ));
    }

    // Chunking is deterministic from the parsed file, so a document that reached
    // chunking restarts there and re-embeds every chunk it produces.
    let is_rechunk = has_parsed_text(status, failed_step);
    let target_step = if is_rechunk { "CHUNKING" } else { "PARSING" };

    // The status and updatedAt match makes a second concurrent reindex lose. A pending
    // replacement deletes the chunks it would re-chunk, so it refuses that too. reindexedAt
    // keeps embed messages from before the reset out of the new embeddedCount.
    let now = js::iso(now_ms);
    let mut values = json!({
        ":s": "QUEUED",
        ":current": status,
        ":null": null,
        ":zero": 0,
        ":t": now,
        ":replacementCutoff": js::iso(now_ms - REPLACEMENT_GRACE_MS),
    });
    if !updated_at.is_empty() {
        values[":updatedAt"] = updated_at.into();
    }
    let restarted = dynamo()
        .update_item()
        .table_name(&table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, lastError = :null, retryCount = :zero, embeddedCount = :zero, failedStep = :null, updatedAt = :t, reindexedAt = :t")
        .condition_expression(if updated_at.is_empty() {
            "#s = :current AND attribute_not_exists(updatedAt) AND (attribute_not_exists(replacementToken) OR attribute_not_exists(replacementExpiresAt) OR replacementExpiresAt < :replacementCutoff)"
        } else {
            "#s = :current AND updatedAt = :updatedAt AND (attribute_not_exists(replacementToken) OR attribute_not_exists(replacementExpiresAt) OR replacementExpiresAt < :replacementCutoff)"
        })
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);
    match restarted {
        Ok(_) => {}
        Err(error) if condition_failure(&error).is_some() => {
            return Ok(error_response(409, "Document changed, try again"));
        }
        Err(error) => return Err(error),
    }

    // reindexedAt lets a redelivered chunk message redo chunks embedded before now.
    let mime_type = text(&document, "mimeType");
    let message = if is_rechunk {
        let parsed_file = if mime_type.starts_with("image/") {
            "image.json"
        } else {
            "pages.json"
        };
        json!({
            "stage": "chunk",
            "documentId": document_id,
            "parsedKey": format!("parsed/{document_id}/v1/{parsed_file}"),
            "reindexedAt": now,
        })
    } else {
        object([
            ("stage", Some("parse".into())),
            ("documentId", Some(document_id.into())),
            ("sourceKey", document.get("sourceKey").cloned()),
            (
                "mimeType",
                document
                    .get("mimeType")
                    .filter(|value| !value.is_null())
                    .cloned(),
            ),
        ])
    };
    let queued = aws::sqs()
        .send_message()
        .queue_url(env("PIPELINE_QUEUE_URL"))
        .set_message_group_id(queue_group(&user_id))
        .message_body(js::stringify(&message))
        .send()
        .await;
    if queued.is_err() {
        release_failed_reindex(document_id, target_step, &now).await;
        return Ok(error_response(
            500,
            &format!("Failed to queue document for {target_step}"),
        ));
    }

    Ok(json_response(
        200,
        json!({
            "documentId": document_id,
            "status": "QUEUED",
            "restartFrom": target_step,
            "message": format!("Reindex started from {target_step}"),
        }),
    ))
}

/// Marking it FAILED lets the user reindex again now instead of after the in-flight window.
async fn release_failed_reindex(document_id: &str, target_step: &str, queued_at: &str) {
    let released = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :failed, failedStep = :step, lastError = :e")
        .condition_expression("#s = :queued AND updatedAt = :t")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":e": "Could not start the reindex. Try again.",
            ":failed": "FAILED",
            ":queued": "QUEUED",
            ":step": target_step,
            ":t": queued_at,
        })))
        .send();
    // The queue error is the one to report; the document then waits out the window.
    let _ = released.await;
}

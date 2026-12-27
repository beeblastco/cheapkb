use crate::{
    aws::{self, condition_failure, dynamo, item, names, row},
    embed::{EMBED_CLAIM_LEASE_MS, shared_delay},
    pipeline::{message_id, receive_count, send_again},
    utils::{
        capture_event, delete_chunk_vectors, delete_document_chunk_records, env, env_int, float,
        into_row, list_document_chunk_items, now_ms, queue_group, record_stage_error,
        set_document_status, start_stage, text, truthy,
    },
};
use anyhow::{Result, anyhow, ensure};
use aws_sdk_dynamodb::types::ReturnValue;
use aws_sdk_sqs::types::SendMessageBatchRequestEntry;
use cheapkb_documents::{ContentError, Page, chunk::split_into_chunks, tokenizer};
use cheapkb_logic::{Row, js, pack_embed_messages, pack_send_batches};
use futures::{StreamExt, TryStreamExt, stream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

const CHUNK_WRITE_CONCURRENCY: usize = 32;
const SEND_CONCURRENCY: usize = 10;

#[derive(Deserialize)]
struct ParsedDocument {
    #[serde(default)]
    modality: String,
    #[serde(default)]
    pages: Vec<Page>,
}

/// Chunk stage entry, called by the pipeline router with chunk records.
pub async fn handler(records: &[Value]) -> Vec<String> {
    let mut failures = Vec::new();

    for record in records {
        let Ok(body) = js::parse(record["body"].as_str().unwrap_or("")) else {
            eprintln!("[chunk] Invalid JSON in record: {}", message_id(record));
            failures.push(message_id(record));
            continue;
        };
        let document_id = body["documentId"].as_str().unwrap_or("");
        let parsed_key = body["parsedKey"].as_str().unwrap_or("");
        if document_id.is_empty() || parsed_key.is_empty() {
            eprintln!("[chunk] Missing required fields: {}", message_id(record));
            failures.push(message_id(record));
            continue;
        }
        let reindexed_at = body["reindexedAt"].as_str();
        let parsed_version = body["parsedVersion"].as_str();
        let chunked = chunk_document(document_id, parsed_key, parsed_version, reindexed_at).await;
        let Err(error) = chunked else {
            continue;
        };
        if condition_failure(&error).is_some() {
            println!(
                "[chunk] Document {document_id} was deleted, replaced or already indexed, dropping"
            );
            continue;
        }
        if send_again(record, &body, &error).await {
            continue;
        }
        let is_content_error = error.is::<ContentError>();
        // A message the sweeper re-queued starts a new receive count, but it is
        // still a redelivery.
        let attempt = if is_content_error {
            3
        } else {
            receive_count(record).max(if truthy(body.get("sweeps")) { 2 } else { 1 })
        };
        // A failed error write retries only this record, so the records already
        // chunked in this batch are not replayed.
        let recorded =
            record_stage_error(document_id, &env("TABLE_NAME"), "CHUNKING", &error, attempt).await;
        match recorded {
            Ok(()) if is_content_error => continue,
            Ok(()) => {}
            Err(error) => {
                eprintln!("[chunk] Could not record failure for {document_id}: {error:#}");
            }
        }
        failures.push(message_id(record));
    }

    failures
}

/// Splits a parsed document into chunk rows and queues their text inline for the embed
/// stage. The parsed file stays the source of truth, so no chunk object is written.
async fn chunk_document(
    document_id: &str,
    parsed_key: &str,
    parsed_version: Option<&str>,
    reindexed_at: Option<&str>,
) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let now = js::iso(now_ms());
    // The message names the reset its text was parsed after. A later one means a replacement
    // or reindex queued its own message, and this text may be the old file's.
    let document = start_stage(document_id, &table_name, "CHUNKING", &now, reindexed_at).await?;
    let user_id = text(&document, "userId");
    let previous_count = float(&document, "chunkCount") as usize;
    // A message queued before parses carried reindexedAt has none, so META's is used.
    let reset_at = document
        .get("reindexedAt")
        .and_then(Value::as_str)
        .or(reindexed_at)
        .unwrap_or("");
    // The embed stage counts only chunks created after the reindex, so a clock that trails
    // the reindex Lambda's, or the same millisecond, still yields a later stamp.
    let created_at = match js::parse_date(reset_at) {
        Some(reset_ms) if now.as_str() <= reset_at => js::iso(reset_ms + 1),
        _ => now.clone(),
    };

    let object = aws::s3()
        .get_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(parsed_key)
        .set_version_id(parsed_version.map(str::to_owned))
        .send()
        .await?;
    let parsed: ParsedDocument =
        serde_json::from_slice(&object.body.collect().await?.into_bytes())?;
    if parsed.modality == "image" {
        let chunk_id = format!("image_{document_id}_0");
        let record = json!({
            "pk": format!("DOC#{document_id}"),
            "sk": format!("CHUNK#{chunk_id}"),
            "chunkId": chunk_id,
            "pageStart": 1,
            "pageEnd": 1,
            "status": "QUEUED",
            "createdAt": created_at,
        });
        let message = json!({
            "stage": "embed",
            "documentId": document_id,
            "chunkId": chunk_id,
            "createdAt": created_at,
            "modality": "image",
            "pageStart": 1,
            "pageEnd": 1,
        });
        remove_surplus_chunks(
            document_id,
            std::slice::from_ref(&chunk_id),
            previous_count,
            reset_at,
        )
        .await?;
        let queued = put_chunk_record(record, reset_at).await?;
        let messages = if queued { vec![message] } else { Vec::new() };
        finish_chunking(document_id, user_id, 1, &messages, &now).await?;
        println!("[chunk] OK: {document_id} - image -> {chunk_id}");
        return Ok(());
    }

    let chunks = split_into_chunks(
        &parsed.pages,
        env_int("CHUNK_MAX_TOKENS", 700) as usize,
        env_int("CHUNK_OVERLAP_TOKENS", 100) as usize,
        env_int("MAX_CHUNKS_PER_DOCUMENT", 1000) as usize,
    )?;
    let chunk_ids: Vec<String> = (0..chunks.len())
        .map(|index| format!("chunk_{document_id}_{index}"))
        .collect();
    // A re-chunk that yields fewer chunks must not leave the old tail searchable.
    remove_surplus_chunks(document_id, &chunk_ids, previous_count, reset_at).await?;
    if chunks.is_empty() {
        return set_document_status(document_id, &table_name, "CHUNKED", &now).await;
    }

    // A few dozen writes run at a time so a 1,000-chunk document fits the Lambda timeout.
    let written: Vec<Option<Value>> = stream::iter(chunks.iter().zip(&chunk_ids))
        .map(async |(chunk, chunk_id)| {
            let token_count = tokenizer::count(&chunk.text);
            let record = json!({
                "pk": format!("DOC#{document_id}"),
                "sk": format!("CHUNK#{chunk_id}"),
                "chunkId": chunk_id,
                "pageStart": chunk.page_start,
                "pageEnd": chunk.page_end,
                "tokenCount": token_count,
                "status": "QUEUED",
                "createdAt": created_at,
            });
            let queued = put_chunk_record(record, reset_at).await?;

            anyhow::Ok(queued.then(|| {
                json!({
                    "stage": "embed",
                    "documentId": document_id,
                    "chunkId": chunk_id,
                    "createdAt": created_at,
                    "modality": "text",
                    "text": chunk.text,
                    "tokenCount": token_count,
                    "pageStart": chunk.page_start,
                    "pageEnd": chunk.page_end,
                })
            }))
        })
        .buffered(CHUNK_WRITE_CONCURRENCY)
        .try_collect()
        .await?;
    let messages: Vec<Value> = written.into_iter().flatten().collect();

    finish_chunking(document_id, user_id, chunks.len(), &messages, &now).await?;

    println!(
        "[chunk] OK: {document_id} - {} chunks, {} queued",
        chunks.len(),
        messages.len()
    );

    Ok(())
}

/// Marks the document CHUNKED and queues its new chunks for the embed stage.
async fn finish_chunking(
    document_id: &str,
    user_id: &str,
    chunk_count: usize,
    messages: &[Value],
    now: &str,
) -> Result<()> {
    dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, chunkCount = :c, updatedAt = :t, lastError = :null, retryCount = :zero, failedStep = :null")
        .condition_expression("attribute_exists(pk) AND #s <> :deleting")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":deleting": "DELETING",
            ":s": "CHUNKED",
            ":c": chunk_count,
            ":t": now,
            ":null": null,
            ":zero": 0,
        })))
        .send()
        .await?;
    if messages.is_empty() {
        mark_embedded_if_done(document_id, chunk_count).await?;
    }

    let bodies = embed_messages(document_id, messages)?;
    let sizes: Vec<usize> = bodies.iter().map(String::len).collect();
    let batches = pack_send_batches(&sizes).map_err(|error| anyhow!(error))?;
    let delay = if bodies.len() == 1 {
        shared_delay(messages.len()).await
    } else {
        None
    };
    stream::iter(batches)
        .map(async |batch| {
            let entries = bodies[batch]
                .iter()
                .enumerate()
                .map(|(index, body)| {
                    SendMessageBatchRequestEntry::builder()
                        .id(index.to_string())
                        .message_body(body)
                        .set_delay_seconds(delay)
                        .set_message_group_id(queue_group(user_id))
                        .build()
                })
                .collect::<Result<Vec<_>, _>>()?;
            let response = aws::sqs()
                .send_message_batch()
                .queue_url(env("PIPELINE_QUEUE_URL"))
                .set_entries(Some(entries))
                .send()
                .await?;
            ensure!(response.failed.is_empty(), "Failed to queue some chunks");

            anyhow::Ok(())
        })
        .buffered(SEND_CONCURRENCY)
        .try_collect::<()>()
        .await
}

/// Finishes a document whose chunks were all embedded by an earlier delivery,
/// since no embed step will run for it.
async fn mark_embedded_if_done(document_id: &str, chunk_count: usize) -> Result<()> {
    let updated = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .return_values(ReturnValue::AllOld)
        .update_expression("SET #s = :s, updatedAt = :t")
        .condition_expression(
            "attribute_exists(pk) AND embeddedCount >= :count AND #s <> :deleting",
        )
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":count": chunk_count,
            ":deleting": "DELETING",
            ":s": "EMBEDDED",
            ":t": js::iso(now_ms()),
        })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    let previous = match updated {
        Ok(output) => output.attributes.map(row).unwrap_or_default(),
        Err(error) if condition_failure(&error).is_some() => return Ok(()),
        Err(error) => return Err(error),
    };
    if text(&previous, "status") != "EMBEDDED" {
        capture_indexed(&previous, document_id, chunk_count).await;
    }

    Ok(())
}

/// Writes a chunk record, returning false when it is already embedded and counted, or is being
/// embedded, so it is not billed twice. A chunk from before the last reindex is started over. SQS
/// can deliver a message twice as a first receive, so every delivery checks.
async fn put_chunk_record(record: Value, reindexed_at: &str) -> Result<bool> {
    // The message that claimed a chunk embeds it or is redelivered, so its row needs no new one.
    let mut values = json!({
        ":embedded": "EMBEDDED",
        ":expired": now_ms() - EMBED_CLAIM_LEASE_MS,
    });
    if !reindexed_at.is_empty() {
        values[":reindexedAt"] = reindexed_at.into();
    }
    let written = dynamo()
        .put_item()
        .table_name(env("TABLE_NAME"))
        .set_item(item(record))
        .condition_expression(if reindexed_at.is_empty() {
            "attribute_not_exists(pk) OR #s <> :embedded AND (attribute_not_exists(embedClaimedAt) OR embedClaimedAt < :expired)"
        } else {
            "attribute_not_exists(pk) OR #s <> :embedded AND (attribute_not_exists(embedClaimedAt) OR embedClaimedAt < :expired) OR createdAt < :reindexedAt"
        })
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match written {
        Ok(_) => Ok(true),
        Err(error) if condition_failure(&error).is_some() => Ok(false),
        Err(error) => Err(error),
    }
}

/// Deletes the chunks this run does not write: every index up to previous_count, and any row
/// left from before the last reset, since a replacement clears the count while old runs write.
async fn remove_surplus_chunks(
    document_id: &str,
    chunk_ids: &[String],
    previous_count: usize,
    reset_at: &str,
) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let mut surplus: Vec<Row> = (chunk_ids.len()..previous_count)
        .map(|index| {
            into_row(json!({
                "pk": format!("DOC#{document_id}"),
                "sk": format!("CHUNK#chunk_{document_id}_{index}"),
            }))
        })
        .collect();
    if !reset_at.is_empty() {
        let known: HashSet<String> = chunk_ids
            .iter()
            .map(|chunk_id| format!("CHUNK#{chunk_id}"))
            .chain(surplus.iter().map(|chunk| text(chunk, "sk").to_owned()))
            .collect();
        let listed = list_document_chunk_items(document_id, &table_name).await?;
        // A later row may belong to a run for a newer file, so only older ones are removed.
        surplus.extend(listed.into_iter().filter(|chunk| {
            text(chunk, "createdAt") <= reset_at && !known.contains(text(chunk, "sk"))
        }));
    }
    if surplus.is_empty() {
        return Ok(());
    }
    let vector_bucket_name = env("VECTOR_BUCKET_NAME");
    let vector_index_name = env("VECTOR_INDEX_NAME");
    delete_chunk_vectors(&surplus, &vector_bucket_name, &vector_index_name).await?;
    delete_document_chunk_records(&surplus, &table_name).await?;
    // An embed that saw its row just before the delete may have written its vector since.
    delete_chunk_vectors(&surplus, &vector_bucket_name, &vector_index_name).await?;
    println!(
        "[chunk] Removed {} surplus chunks of {document_id}",
        surplus.len()
    );

    Ok(())
}

/// Tells PostHog that a document became searchable. The embed stage shares it.
pub async fn capture_indexed(document: &Row, document_id: &str, chunk_count: usize) {
    let mut properties = json!({ "chunk_count": chunk_count, "document_id": document_id });
    if let Some(mime_type) = document.get("mimeType") {
        properties["mime_type"] = mime_type.clone();
    }
    capture_event(text(document, "userId"), "document_indexed", properties).await;
}

/// Packs a document's chunks into messages that each fill one Cohere request, since the model's
/// limit counts requests. A chunk alone is its own message.
fn embed_messages(document_id: &str, chunks: &[Value]) -> Result<Vec<String>> {
    let wrap = |chunks: &[Value]| {
        js::stringify(&json!({ "stage": "embed", "documentId": document_id, "chunks": chunks }))
    };
    let sizes: Vec<usize> = chunks
        .iter()
        .map(|chunk| js::stringify(chunk).len())
        .collect();
    let groups = pack_embed_messages(&sizes, wrap(&[]).len()).map_err(|error| anyhow!(error))?;

    Ok(groups
        .into_iter()
        .map(|group| match &chunks[group] {
            [chunk] => js::stringify(chunk),
            chunks => wrap(chunks),
        })
        .collect())
}

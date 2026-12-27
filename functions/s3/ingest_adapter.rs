use super::read_key;
use crate::{
    admin::upload::ALLOWED_MIME_TYPES,
    aws::{self, condition_failure, dynamo, item, names},
    utils::{
        LATE_REPLACEMENT_GRACE_MS, check_usage_limit, delete_chunk_vectors, delete_content_claims,
        delete_document_chunk_records, delete_document_s3_data, delete_document_vectors, env,
        float, get_document, max_image_upload_bytes, max_storage_bytes, max_upload_bytes, now_ms,
        or_null, queue_group, record_usage, some, text, update_storage_bytes,
    },
};
use anyhow::{Result, bail};
use aws_sdk_dynamodb::types::{TransactWriteItem, Update};
use aws_sdk_s3::operation::head_object::HeadObjectError;
use cheapkb_logic::{Row, is_document_in_flight, js};
use serde_json::{Value, json};

const DISPATCH_LEASE_MS: i64 = 60 * 1000;
// This function's timeout, so a charge decided now commits within it.
const INVOCATION_MS: i64 = 60 * 1000;

/// The document an S3 event is about, and the event itself.
struct Upload<'a> {
    document_id: &'a str,
    event_id: String,
    key: &'a str,
    /// The upload caps count a document only while it is in flight, so a file that lands
    /// later, or by the end of this invocation, is held to the storage cap.
    late: bool,
    now_ms: i64,
    version_id: Option<String>,
}

/// S3 ObjectCreated handler for raw/ uploads; validates the file and queues the parse stage.
pub async fn handler(event: Value) -> Result<Value> {
    for record in event["Records"].as_array().into_iter().flatten() {
        let (key, document_id) = read_key(record)?;
        let Some(document_id) = document_id else {
            println!("[ingest-adapter] Skipping non-raw object: {key}");
            continue;
        };
        ingest(&document_id, &key, &record["s3"]["object"]).await?;
    }

    Ok(Value::Null)
}

/// Claims the document for dispatch with a lease; returns false when another event owns it.
async fn claim_dispatch(upload: &Upload<'_>, document: &Row) -> Result<bool> {
    let was_uploaded = text(document, "status") == "UPLOADED";
    if !was_uploaded {
        if text(document, "status") != "QUEUED" || text(document, "dispatchState") == "SENT" {
            return Ok(false);
        }
        let lease_until = js::parse_date(text(document, "dispatchLeaseUntil"));
        if lease_until.is_some_and(|lease_until| lease_until > upload.now_ms) {
            bail!("Document dispatch is already in progress");
        }
    }

    let mut values = json!({
        ":claimed": "CLAIMED",
        ":eventId": upload.event_id,
        ":leaseUntil": js::iso(upload.now_ms + DISPATCH_LEASE_MS),
        ":now": js::iso(upload.now_ms),
        ":queued": "QUEUED",
    });
    let condition = if was_uploaded {
        values[":uploaded"] = "UPLOADED".into();
        "#s = :uploaded"
    } else {
        "#s = :queued AND (attribute_not_exists(dispatchLeaseUntil) OR dispatchLeaseUntil <= :now) AND (attribute_not_exists(dispatchState) OR dispatchState = :claimed)"
    };
    let claimed = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(upload.document_id))
        .update_expression("SET #s = :queued, dispatchState = :claimed, dispatchEventId = :eventId, dispatchLeaseUntil = :leaseUntil, updatedAt = :now")
        .condition_expression(condition)
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match claimed {
        Ok(_) => Ok(true),
        Err(error) if was_uploaded && condition_failure(&error).is_some() => Ok(false),
        Err(error) => Err(error),
    }
}

async fn delete_version(key: &str, version_id: Option<String>) -> Result<()> {
    aws::s3()
        .delete_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(key)
        .set_version_id(version_id)
        .send()
        .await?;

    Ok(())
}

/// Charges the claimed file and queues its parse stage. Returns false when a late file would
/// pass the storage cap, which removes it.
async fn dispatch(upload: &Upload<'_>, document: &Row, object_size: f64) -> Result<bool> {
    let table_name = env("TABLE_NAME");
    let accounts_table_name = env("ACCOUNTS_TABLE_NAME");
    let user_id = text(document, "userId");
    // Charge only the change in source size so a re-ingest or replacement does not
    // double-count bytes. The document's count moves in the same transaction, so a
    // dispatch that fails afterwards cannot leave bytes no document accounts for.
    let charged = update_storage_bytes(
        user_id,
        &accounts_table_name,
        object_size - float(document, "countedBytes"),
        Some(&format!("ingest:{}", upload.event_id)),
        vec![count_bytes(
            upload.document_id,
            "#s = :queued",
            json!({ ":counted": js::number(object_size), ":queued": "QUEUED" }),
        )?],
        None,
        upload.late.then(|| max_storage_bytes() as f64),
    )
    .await?;
    if !charged {
        refuse_late_upload(upload).await?;
        // The refused file is gone, so its bytes can be uploaded again.
        let content_sha256 = if text(document, "replacementToken").is_empty() {
            text(document, "contentSha256")
        } else {
            text(document, "pendingContentSha256")
        };
        delete_content_claims(document, &[content_sha256], &table_name).await?;
        return Ok(false);
    }
    record_usage(
        user_id,
        &accounts_table_name,
        "ingest",
        1.0,
        Some(&upload.event_id),
    )
    .await?;
    let mime_type = some(document, "mimeType")
        .cloned()
        .unwrap_or_else(|| "application/octet-stream".into());
    aws::sqs()
        .send_message()
        .queue_url(env("PIPELINE_QUEUE_URL"))
        .set_message_group_id(queue_group(user_id))
        .message_body(js::stringify(&json!({
            "stage": "parse",
            "documentId": upload.document_id,
            "sourceKey": upload.key,
            "mimeType": mime_type,
        })))
        .send()
        .await?;

    Ok(true)
}

/// Promotes a pending replacement after deleting the old derived data; false for a stale
/// event. reindexedAt marks rows an older chunk run writes after the delete as stale.
async fn finalize_replacement(upload: &Upload<'_>, document: &Row) -> Result<bool> {
    // Past the grace, edits and reindex may run again and the caps stop counting it, so
    // even a redriven event for a timely upload is rolled back, with this invocation's margin.
    let expires_at = js::parse_date(text(document, "replacementExpiresAt"));
    if expires_at.is_some_and(|expires_at| {
        expires_at + LATE_REPLACEMENT_GRACE_MS < upload.now_ms + INVOCATION_MS
    }) {
        revert_replacement(upload, document, "Replacement arrived too late").await?;
        return Ok(false);
    }
    let table_name = env("TABLE_NAME");
    let vector_bucket_name = env("VECTOR_BUCKET_NAME");
    let vector_index_name = env("VECTOR_INDEX_NAME");
    let chunk_items = delete_document_vectors(
        upload.document_id,
        &table_name,
        &vector_bucket_name,
        &vector_index_name,
    )
    .await?;
    delete_document_s3_data(upload.document_id, &env("STORAGE_BUCKET_NAME")).await?;
    delete_document_chunk_records(&chunk_items, &table_name).await?;
    // An old embed may have written a vector and counted it before its row was deleted.
    delete_chunk_vectors(&chunk_items, &vector_bucket_name, &vector_index_name).await?;

    let finalized = dynamo()
        .update_item()
        .table_name(&table_name)
        .set_key(meta_key(upload.document_id))
        .update_expression("SET #s = :uploaded, filename = :filename, title = :title, tags = :tags, authors = :authors, #year = :year, contentSha256 = :sha, updatedAt = :now, reindexedAt = :reindexedAt REMOVE chunkCount, embeddedCount, lastError, retryCount, failedStep, replacementToken, replacementExpiresAt, replacementPreviousStatus, pendingFilename, pendingTitle, pendingTags, pendingAuthors, pendingYear, pendingContentSha256")
        .condition_expression("replacementToken = :token AND #s <> :deleting")
        .set_expression_attribute_names(names([("#s", "status"), ("#year", "year")]))
        .set_expression_attribute_values(item(json!({
            ":uploaded": "UPLOADED",
            ":filename": document.get("pendingFilename"),
            ":title": document.get("pendingTitle"),
            ":tags": document.get("pendingTags"),
            ":authors": document.get("pendingAuthors"),
            ":year": document.get("pendingYear"),
            ":sha": or_null(document, "pendingContentSha256"),
            ":now": js::iso(upload.now_ms),
            // Taken at the write, so it is later than any row an old chunk run wrote during the cleanup.
            ":reindexedAt": js::iso(now_ms()),
            ":token": document.get("replacementToken"),
            ":deleting": "DELETING",
        })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    if let Err(error) = finalized {
        // Another event already finished this replacement, or a delete took the row.
        if condition_failure(&error).is_some() {
            return Ok(false);
        }
        return Err(error);
    }
    // A claim left behind is harmless: uploads ignore one whose document moved on.
    let content_sha256 = text(document, "contentSha256");
    if content_sha256 != text(document, "pendingContentSha256") {
        let released = delete_content_claims(document, &[content_sha256], &table_name).await;
        if let Err(error) = released {
            eprintln!(
                "[ingest-adapter] Could not release the old content claim of {}: {error:#}",
                upload.document_id
            );
        }
    }

    Ok(true)
}

/// Validates one uploaded object and dispatches its document.
async fn ingest(document_id: &str, key: &str, object: &Value) -> Result<()> {
    let version_id = object["versionId"].as_str().map(str::to_owned);
    // The early copy start_ingest sends has no sequencer, so both copies charge under the version.
    let written = version_id.as_deref().or(object["sequencer"].as_str());
    let event_id = format!("{document_id}:{}", written.unwrap_or("undefined"));
    let document = get_document(document_id, &env("TABLE_NAME"), true).await?;
    let Some(document) = document.filter(|document| text(document, "status") != "DELETING") else {
        // The upload landed after or during its document's delete.
        delete_version(key, version_id).await?;
        println!("[ingest-adapter] Removed late upload for {document_id}");
        return Ok(());
    };
    let now_ms = now_ms();
    let upload = Upload {
        document_id,
        event_id,
        key,
        late: !is_document_in_flight(&document, now_ms + INVOCATION_MS),
        now_ms,
        version_id,
    };
    if skip_stale_replacement(&upload, &document).await? {
        return Ok(());
    }

    let object_size = object["size"].as_f64().unwrap_or(0.0);
    let mime_type = text(&document, "mimeType");
    let max_upload_bytes = if mime_type.starts_with("image/") {
        max_image_upload_bytes()
    } else {
        max_upload_bytes()
    };
    let is_too_large = object_size > max_upload_bytes as f64;
    if object_size < 1.0 || is_too_large || !ALLOWED_MIME_TYPES.contains(&mime_type) {
        let message = if is_too_large {
            "File exceeds upload size limit"
        } else {
            "Unsupported or empty file"
        };
        update_failure(&upload, message, false).await?;
        return Ok(());
    }
    if refuse_over_allowance(&upload, &document).await? {
        return Ok(());
    }

    let mut document = document;
    if !text(&document, "replacementToken").is_empty() {
        if !finalize_replacement(&upload, &document).await? {
            println!("[ingest-adapter] Skipping stale replacement event for {document_id}");
            return Ok(());
        }
        document.insert("status".to_owned(), "UPLOADED".into());
    }
    if is_dispatched(&document) {
        recount_storage(&upload, &document, true).await?;
        println!("[ingest-adapter] Document {document_id} already dispatched, skipping");
        return Ok(());
    }
    if !claim_dispatch(&upload, &document).await? {
        println!("[ingest-adapter] Document {document_id} already started, skipping");
        return Ok(());
    }
    match dispatch(&upload, &document, object_size).await {
        Ok(true) => {}
        Ok(false) => return Ok(()),
        Err(error) => {
            rollback_queue_status(&upload).await?;
            return Err(error);
        }
    }
    mark_dispatch_sent(&upload).await?;
    println!("[ingest-adapter] Triggered ingest for {document_id}");

    Ok(())
}

/// Marks the claimed dispatch as sent once the parse message is on the queue.
async fn mark_dispatch_sent(upload: &Upload<'_>) -> Result<()> {
    dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(upload.document_id))
        .update_expression("SET dispatchState = :sent REMOVE dispatchLeaseUntil")
        .condition_expression("dispatchState = :claimed AND dispatchEventId = :eventId")
        .set_expression_attribute_values(item(json!({
            ":claimed": "CLAIMED",
            ":eventId": upload.event_id,
            ":sent": "SENT",
        })))
        .send()
        .await?;

    Ok(())
}

/// Charges the source's current size, since a presigned POST can overwrite it for 15
/// minutes. When capped, a version over the storage cap is removed and the one below rechecked.
async fn recount_storage(upload: &Upload<'_>, document: &Row, capped: bool) -> Result<()> {
    let table_name = env("TABLE_NAME");
    // Two events can both refuse the newest version, so the one under it is recounted too.
    for _ in 0..3 {
        let head = aws::s3()
            .head_object()
            .bucket(env("STORAGE_BUCKET_NAME"))
            .key(upload.key)
            .send()
            .await;
        let object = match head {
            Ok(object) => object,
            Err(error)
                if error
                    .as_service_error()
                    .is_some_and(HeadObjectError::is_not_found) =>
            {
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        let object_size = object.content_length().unwrap_or(0) as f64;
        // Each pass reads the count consistently, since another event may have moved it.
        let current = get_document(upload.document_id, &table_name, true).await?;
        let Some(current) = current.filter(|current| text(current, "status") != "DELETING") else {
            return Ok(());
        };
        let counted_bytes = float(&current, "countedBytes");
        if object_size == counted_bytes {
            return Ok(());
        }

        let mut values = json!({ ":counted": js::number(object_size), ":deleting": "DELETING" });
        let condition = match current.get("countedBytes") {
            Some(previous) => {
                values[":previous"] = previous.clone();
                "countedBytes = :previous AND #s <> :deleting"
            }
            None => "attribute_not_exists(countedBytes) AND #s <> :deleting",
        };
        let charged = update_storage_bytes(
            text(document, "userId"),
            &env("ACCOUNTS_TABLE_NAME"),
            object_size - counted_bytes,
            Some(&format!("recount:{}:{object_size}", upload.event_id)),
            vec![count_bytes(upload.document_id, condition, values)?],
            None,
            capped.then(|| max_storage_bytes() as f64),
        )
        .await?;
        if charged {
            return Ok(());
        }
        // Another event may have charged this version since; then it stays.
        let latest = get_document(upload.document_id, &table_name, true).await?;
        if latest.is_some_and(|latest| {
            latest.get("countedBytes").and_then(Value::as_f64) == Some(object_size)
        }) {
            return Ok(());
        }
        // Removing the refused version makes S3 serve the version under it again.
        delete_version(upload.key, object.version_id).await?;
        println!(
            "[ingest-adapter] Refused a version of {} over the storage cap",
            upload.document_id
        );
    }

    Ok(())
}

/// Fails a late file that would pass the storage cap and removes it. Its count is left as
/// is, so it still matches the version S3 serves once this one is gone.
async fn refuse_late_upload(upload: &Upload<'_>) -> Result<()> {
    let message = "Storage limit reached. Delete documents to upload more.";
    update_failure(upload, message, false).await?;

    delete_version(upload.key, upload.version_id.clone()).await
}

/// The allowance is checked when the upload URL is issued, but a burst of URLs
/// all pass that check before any embedding is billed. Returns true when refused.
async fn refuse_over_allowance(upload: &Upload<'_>, document: &Row) -> Result<bool> {
    let is_replacement = !text(document, "replacementToken").is_empty();
    if text(document, "status") != "UPLOADED" && !is_replacement {
        return Ok(false);
    }
    if check_usage_limit(text(document, "userId"), &env("ACCOUNTS_TABLE_NAME")).await? {
        return Ok(false);
    }

    let message = "Monthly usage allowance reached. Upgrade to continue.";
    if is_replacement {
        revert_replacement(upload, document, message).await?;
        return Ok(true);
    }
    // Another event claimed the upload first; a retry recounts it as dispatched.
    if !update_failure(upload, message, true).await? {
        bail!("Upload {} was claimed concurrently", upload.document_id);
    }
    // A failed upload keeps its source, so its bytes are charged like any other.
    recount_storage(upload, document, upload.late).await?;

    Ok(true)
}

/// Removes every version a refused replacement form wrote, so S3 falls back to the
/// source the search data came from. The token stays until it expires with the form.
async fn revert_replacement(upload: &Upload<'_>, document: &Row, reason: &str) -> Result<()> {
    let bucket_name = env("STORAGE_BUCKET_NAME");
    let listed = aws::s3()
        .list_object_versions()
        .bucket(&bucket_name)
        .prefix(upload.key)
        .send()
        .await?;
    for version in listed.versions() {
        if version.key() != Some(upload.key) {
            continue;
        }
        let object = aws::s3()
            .head_object()
            .bucket(&bucket_name)
            .key(upload.key)
            .set_version_id(version.version_id.clone())
            .send()
            .await?;
        let token = object
            .metadata()
            .and_then(|metadata| metadata.get("upload-token"));
        if token.map(String::as_str) == Some(text(document, "replacementToken")) {
            delete_version(upload.key, version.version_id.clone()).await?;
        }
    }
    let reverted = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(upload.document_id))
        .update_expression("SET lastError = :e")
        .condition_expression("replacementToken = :token")
        .set_expression_attribute_values(item(
            json!({ ":e": reason, ":token": document.get("replacementToken") }),
        ))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match reverted {
        Err(error) if condition_failure(&error).is_none() => Err(error),
        _ => Ok(()),
    }
}

/// Returns a claimed document to UPLOADED when dispatch fails, so a retry can claim it.
async fn rollback_queue_status(upload: &Upload<'_>) -> Result<()> {
    dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(upload.document_id))
        .update_expression("SET #s = :uploaded, updatedAt = :t REMOVE dispatchState, dispatchEventId, dispatchLeaseUntil")
        .condition_expression("#s = :queued AND dispatchState = :claimed AND dispatchEventId = :eventId")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":claimed": "CLAIMED",
            ":eventId": upload.event_id,
            ":queued": "QUEUED",
            ":uploaded": "UPLOADED",
            ":t": js::iso(now_ms()),
        })))
        .send()
        .await?;

    Ok(())
}

/// Returns true when this event wrote through an old token-less POST while a
/// replacement is pending; its bytes are charged and dispatch is skipped.
async fn skip_stale_replacement(upload: &Upload<'_>, document: &Row) -> Result<bool> {
    let replacement_token = text(document, "replacementToken");
    if replacement_token.is_empty() {
        return Ok(false);
    }
    let object = aws::s3()
        .head_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(upload.key)
        .send()
        .await?;
    let token = object
        .metadata()
        .and_then(|metadata| metadata.get("upload-token"));
    if token.map(String::as_str) == Some(replacement_token) {
        return Ok(false);
    }
    // The old token-less POST can still overwrite a dispatched source, or land first after its
    // name was taken over, so charge what now sits there.
    if is_dispatched(document) || text(document, "status") == "UPLOADED" {
        recount_storage(upload, document, true).await?;
    }
    println!(
        "[ingest-adapter] Skipping stale replacement event for {}",
        upload.document_id
    );

    Ok(true)
}

/// Marks the document FAILED at the UPLOAD step with the given error. Returns false when the
/// document is gone or being deleted, or, with only_if_uploaded, was claimed meanwhile.
async fn update_failure(
    upload: &Upload<'_>,
    message: &str,
    only_if_uploaded: bool,
) -> Result<bool> {
    let mut values = json!({
        ":s": "FAILED",
        ":e": message,
        ":f": "UPLOAD",
        ":t": js::iso(upload.now_ms),
    });
    // Another event may have claimed the upload since it was read. An unconditional
    // update would recreate a row a delete just removed.
    let condition = if only_if_uploaded {
        values[":uploaded"] = "UPLOADED".into();
        "#s = :uploaded"
    } else {
        values[":deleting"] = "DELETING".into();
        "attribute_exists(pk) AND #s <> :deleting"
    };
    let failed = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(upload.document_id))
        .update_expression("SET #s = :s, lastError = :e, failedStep = :f, updatedAt = :t")
        .condition_expression(condition)
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match failed {
        Ok(_) => Ok(true),
        Err(error) if condition_failure(&error).is_some() => Ok(false),
        Err(error) => Err(error),
    }
}

/// The transaction item that moves the document's own byte count with the account's.
fn count_bytes(document_id: &str, condition: &str, values: Value) -> Result<TransactWriteItem> {
    let update = Update::builder()
        .table_name(env("TABLE_NAME"))
        .set_key(meta_key(document_id))
        .update_expression("SET countedBytes = :counted")
        .condition_expression(condition)
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .build()?;

    Ok(TransactWriteItem::builder().update(update).build())
}

/// Dispatch already charged this document once, so later events only recount.
/// The handler skips DELETING documents before this runs.
fn is_dispatched(document: &Row) -> bool {
    match text(document, "status") {
        "UPLOADED" => false,
        "QUEUED" => text(document, "dispatchState") == "SENT",
        _ => true,
    }
}

fn meta_key(
    document_id: &str,
) -> Option<std::collections::HashMap<String, aws_sdk_dynamodb::types::AttributeValue>> {
    item(json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }))
}

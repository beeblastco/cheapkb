use crate::{
    aws::{self, condition_failure, dynamo, item, names, row},
    utils::{
        delete_content_claims, delete_document_chunk_records, delete_document_s3_data,
        delete_document_vectors, delete_s3_prefix, env, error_response, extract_user_id,
        get_document, json_response, now_ms, text, update_storage_bytes,
    },
};
use anyhow::Result;
use aws_sdk_dynamodb::types::ReturnValue;
use aws_sdk_s3::{error::SdkError, operation::head_object::HeadObjectError};
use cheapkb_logic::{Row, is_owned_in_scope, js};
use serde_json::{Value, json};

// Matches the update handler's lease TTL. A live edit could outlive this delete if
// its handler times out, so delete waits; reset and S3 removal rely on its cleanup.
const UPDATE_LEASE_TTL_MS: i64 = 5 * 60 * 1000;

/// DELETE /documents/{id}: removes an owned document's vectors, S3 data and rows.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let document_id = event["pathParameters"]["id"].as_str().unwrap_or("");
    if document_id.is_empty() {
        return Ok(error_response(400, "Document ID is required"));
    }

    let table_name = env("TABLE_NAME");
    let document = get_document(document_id, &table_name, !scope.is_empty()).await?;
    let Some(document) =
        document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))
    else {
        return Ok(error_response(404, "Document not found"));
    };

    // Pipeline stages refuse to write to a DELETING document, so nothing they write after
    // this point outlives the cleanup below. Only this delete sets countedBytes after the
    // mark, for a legacy document, so the refund uses the value the mark returns.
    let counted_bytes = match mark_deleting(document_id, None, &scope).await {
        Ok(counted_bytes) => counted_bytes,
        Err(error) if condition_failure(&error).is_some() => {
            return mark_refused_response(document_id, &user_id, &scope).await;
        }
        Err(error) => return Err(error),
    };

    // Older documents have no countedBytes, so the size is read and saved before
    // the source is deleted; a retry then refunds it. Other errors stop the delete.
    let source_key = text(&document, "sourceKey");
    let refund = match counted_bytes {
        Some(counted_bytes) => counted_bytes,
        None if source_key.is_empty() => 0.0,
        None => match save_source_size(document_id, source_key).await {
            Ok(size) => size,
            Err(error) => {
                eprintln!("[delete] source size: {error:#}");
                return unfinished_response(document_id, &["source size"]).await;
            }
        },
    };

    // The three share nothing, so one that fails leaves the others to finish.
    let storage_bucket_name = env("STORAGE_BUCKET_NAME");
    let (vector_bucket_name, vector_index_name) =
        (env("VECTOR_BUCKET_NAME"), env("VECTOR_INDEX_NAME"));
    let (vectors, derived_data, source) = futures::join!(
        delete_document_vectors(
            document_id,
            &table_name,
            &vector_bucket_name,
            &vector_index_name,
        ),
        delete_document_s3_data(document_id, &storage_bucket_name),
        async {
            if source_key.is_empty() {
                return Ok(0);
            }
            delete_s3_prefix(source_key, &storage_bucket_name).await
        },
    );
    let mut warnings = Vec::new();
    let chunk_items = vectors.unwrap_or_else(|error| {
        eprintln!("[delete] vectors: {error:#}");
        warnings.push("vectors");
        Vec::new()
    });
    if let Err(error) = derived_data {
        eprintln!("[delete] derived data: {error:#}");
        warnings.push("derived data");
    }
    if let Err(error) = source {
        eprintln!("[delete] source: {error:#}");
        warnings.push("source");
    }

    if !warnings.is_empty() {
        return unfinished_response(document_id, &warnings).await;
    }

    if let Err(error) = delete_rows(document_id, &document, &chunk_items, refund).await {
        eprintln!("[delete] dynamo: {error:#}");
        return unfinished_response(document_id, &["dynamo"]).await;
    }

    Ok(json_response(
        200,
        json!({ "documentId": document_id, "deleted": true }),
    ))
}

/// A move may have finished between the handler's read and the mark, which froze the row, so
/// the name comes from the row now; the condition keeps a new upload's name row.
async fn delete_name_row(document_id: &str, document: &Row) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let current = get_document(document_id, &table_name, true).await?;
    let dedupe_key = text(current.as_ref().unwrap_or(document), "dedupeKey");
    let deleted = dynamo()
        .delete_item()
        .table_name(table_name)
        .set_key(item(json!({
            "pk": format!("USER#{}", text(document, "userId")),
            "sk": format!("DOCUMENT#{dedupe_key}"),
        })))
        .condition_expression("attribute_not_exists(pk) OR documentId = :documentId")
        .set_expression_attribute_values(item(json!({ ":documentId": document_id })))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match deleted {
        Err(error) if condition_failure(&error).is_none() => Err(error),
        _ => Ok(()),
    }
}

/// Refunds the bytes once and removes the document's rows, META last so a retry finds it.
async fn delete_rows(
    document_id: &str,
    document: &Row,
    chunk_items: &[Row],
    refund: f64,
) -> Result<()> {
    let table_name = env("TABLE_NAME");
    update_storage_bytes(
        text(document, "userId"),
        &env("ACCOUNTS_TABLE_NAME"),
        -refund,
        Some(&format!("delete:{document_id}")),
        Vec::new(),
        None,
        None,
    )
    .await?;
    delete_document_chunk_records(chunk_items, &table_name).await?;
    delete_name_row(document_id, document).await?;
    delete_content_claims(
        document,
        &[
            text(document, "contentSha256"),
            text(document, "pendingContentSha256"),
        ],
        &table_name,
    )
    .await?;
    dynamo()
        .delete_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .send()
        .await?;

    Ok(())
}

/// A failed delete stays DELETING so in-flight pipeline work still cannot write
/// to it; lastError tells the user to delete again. Returns the counted bytes to refund.
async fn mark_deleting(
    document_id: &str,
    last_error: Option<&str>,
    scope: &str,
) -> Result<Option<f64>> {
    let now = now_ms();
    let mut values = json!({
        ":leaseCutoff": js::iso(now - UPDATE_LEASE_TTL_MS),
        ":updating": "UPDATING",
        ":e": last_error,
        ":f": last_error.map(|_| "DELETE"),
        ":s": "DELETING",
        ":t": js::iso(now),
    });
    let in_scope = if scope.is_empty() {
        ""
    } else {
        values[":scope"] = scope.into();
        " AND begins_with(folder, :scope) AND (attribute_not_exists(movingTo) OR begins_with(movingTo, :scope))"
    };
    let result = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, lastError = :e, failedStep = :f, updatedAt = :t")
        // Never take over a live edit lease; a DELETING row always passes.
        // A folder key's delete holds only while the document is, and stays, in its folder.
        .condition_expression(format!(
            "attribute_exists(pk) AND (#s <> :updating OR updatedAt < :leaseCutoff){in_scope}"
        ))
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .return_values(ReturnValue::AllNew)
        .send()
        .await?;

    Ok(result
        .attributes
        .map(row)
        .and_then(|document| document.get("countedBytes")?.as_f64()))
}

/// The first mark fails when the row vanished, left the key's folder or an edit lease is
/// live; tell them apart.
async fn mark_refused_response(document_id: &str, user_id: &str, scope: &str) -> Result<Value> {
    let current = get_document(document_id, &env("TABLE_NAME"), true).await?;
    if !is_owned_in_scope(current.as_ref(), user_id, scope) {
        return Ok(error_response(404, "Document not found"));
    }

    Ok(error_response(409, "Document is being edited, try again"))
}

/// Reads the source's size and stores it on the row. A source that is already gone counts as 0.
async fn save_source_size(document_id: &str, source_key: &str) -> Result<f64> {
    let head = aws::s3()
        .head_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(source_key)
        .send()
        .await;
    let size = match head {
        Ok(head) => head.content_length().unwrap_or(0),
        Err(error) if is_missing(&error) => return Ok(0.0),
        Err(error) => return Err(error.into()),
    };
    dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET countedBytes = :b")
        .condition_expression("attribute_exists(pk)")
        .set_expression_attribute_values(item(json!({ ":b": size })))
        .send()
        .await?;

    Ok(size as f64)
}

async fn unfinished_response(document_id: &str, warnings: &[&str]) -> Result<Value> {
    mark_deleting(document_id, Some("Delete did not finish, try again"), "").await?;

    Ok(json_response(
        500,
        json!({ "documentId": document_id, "deleted": false, "warnings": warnings }),
    ))
}

fn is_missing(error: &SdkError<HeadObjectError>) -> bool {
    error
        .as_service_error()
        .is_some_and(HeadObjectError::is_not_found)
}

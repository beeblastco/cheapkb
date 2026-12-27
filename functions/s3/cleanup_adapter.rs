use super::read_key;
use crate::{
    aws::{self, condition_failure, dynamo, item, names, row},
    utils::{
        delete_content_claims, delete_document_chunk_records, delete_document_s3_data,
        delete_document_vectors, delete_s3_prefix, env, float, get_document, now_ms, text,
        update_storage_bytes,
    },
};
use anyhow::{Result, bail};
use aws_sdk_dynamodb::types::ReturnValue;
use aws_sdk_s3::operation::head_object::HeadObjectError;
use cheapkb_logic::{Row, js};
use futures::future::join3;
use serde_json::{Value, json};

/// S3 ObjectRemoved handler for raw/ objects; deletes the document's vectors, data and records.
pub async fn handler(event: Value) -> Result<Value> {
    for record in event["Records"].as_array().into_iter().flatten() {
        let (key, document_id) = read_key(record)?;
        let Some(document_id) = document_id else {
            println!("[cleanup-adapter] Skipping non-raw object: {key}");
            continue;
        };
        clean_up(&document_id, &key).await?;
    }

    Ok(Value::Null)
}

async fn clean_up(document_id: &str, key: &str) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let bucket_name = env("STORAGE_BUCKET_NAME");
    println!("[cleanup-adapter] Cleaning up document {document_id}");
    let mut document = get_document(document_id, &table_name, true).await?;
    // S3 can deliver a removal after the same key was uploaded again, so a live
    // document is only cleaned up once its object is gone and no upload is reserved.
    let mut counted_bytes = document
        .as_ref()
        .map_or(0.0, |document| float(document, "countedBytes"));
    if document
        .as_ref()
        .is_some_and(|document| text(document, "status") != "DELETING")
    {
        let marked = if object_exists(key).await? {
            None
        } else {
            mark_deleting(document_id).await?
        };
        let Some(marked) = marked else {
            println!("[cleanup-adapter] Skipping stale removal for {key}");
            return Ok(());
        };
        let marked_bytes = float(&marked, "countedBytes");
        counted_bytes = marked_bytes;
        // A move that landed since the read gave the document another name row to delete.
        if !marked.is_empty() {
            document = Some(marked);
        }
    }

    // The three deletes are independent, so they run together and every
    // failure is still reported.
    let raw_prefix = format!("raw/{document_id}/");
    let (vector_bucket_name, vector_index_name) =
        (env("VECTOR_BUCKET_NAME"), env("VECTOR_INDEX_NAME"));
    let (vectors, derived, raw) = join3(
        delete_document_vectors(
            document_id,
            &table_name,
            &vector_bucket_name,
            &vector_index_name,
        ),
        delete_document_s3_data(document_id, &bucket_name),
        delete_s3_prefix(&raw_prefix, &bucket_name),
    )
    .await;
    let mut errors = Vec::new();
    let mut chunk_items = Vec::new();
    match vectors {
        Ok(items) => chunk_items = items,
        Err(error) => errors.push(format!("vectors: {error:#}")),
    }
    if let Err(error) = derived {
        errors.push(format!("derived data: {error:#}"));
    }
    match raw {
        Ok(count) => println!("[cleanup-adapter] Deleted {count} objects from {raw_prefix}"),
        Err(error) => errors.push(format!("raw: {error:#}")),
    }
    if !errors.is_empty() {
        let errors = errors.join("; ");
        eprintln!("[cleanup-adapter] Completed {document_id} with errors: {errors}");
        bail!(errors);
    }

    if let Some(document) = &document
        && counted_bytes != 0.0
    {
        update_storage_bytes(
            text(document, "userId"),
            &env("ACCOUNTS_TABLE_NAME"),
            -counted_bytes,
            Some(&format!("delete:{document_id}")),
            Vec::new(),
            None,
            None,
        )
        .await?;
    }
    delete_dynamo_records(document_id, &chunk_items, document.as_ref()).await?;
    println!("[cleanup-adapter] Completed cleanup for {document_id}");

    Ok(())
}

/// Deletes the chunk rows, dedupe row, content claims and META row of a cleaned-up document.
async fn delete_dynamo_records(
    document_id: &str,
    chunk_items: &[Row],
    document: Option<&Row>,
) -> Result<()> {
    let table_name = env("TABLE_NAME");
    delete_document_chunk_records(chunk_items, &table_name).await?;
    if let Some(document) = document {
        // A direct delete and a new upload of the same name may have finished meanwhile.
        let deleted = dynamo()
            .delete_item()
            .table_name(&table_name)
            .set_key(item(json!({
                "pk": format!("USER#{}", text(document, "userId")),
                "sk": format!("DOCUMENT#{}", text(document, "dedupeKey")),
            })))
            .condition_expression("attribute_not_exists(pk) OR documentId = :documentId")
            .set_expression_attribute_values(item(json!({ ":documentId": document_id })))
            .send()
            .await
            .map_err(anyhow::Error::from);
        if let Err(error) = deleted
            && condition_failure(&error).is_none()
        {
            return Err(error);
        }
        delete_content_claims(
            document,
            &[
                text(document, "contentSha256"),
                text(document, "pendingContentSha256"),
            ],
            &table_name,
        )
        .await?;
    }
    dynamo()
        .delete_item()
        .table_name(&table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .send()
        .await?;
    println!("[cleanup-adapter] Deleted DynamoDB record for {document_id}");

    Ok(())
}

/// Marks the document DELETING so pipeline stages stop writing to it, and returns its row,
/// whose counted bytes and name nothing changes after the mark. Returns an empty row when it is
/// gone, and None while a replacement upload is reserved, since upload cannot reserve a DELETING one.
async fn mark_deleting(document_id: &str) -> Result<Option<Row>> {
    let table_name = env("TABLE_NAME");
    let marked = dynamo()
        .update_item()
        .table_name(&table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, updatedAt = :t")
        .condition_expression("attribute_exists(pk) AND (attribute_not_exists(replacementToken) OR replacementExpiresAt < :t)")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(
            json!({ ":s": "DELETING", ":t": js::iso(now_ms()) }),
        ))
        .return_values(ReturnValue::AllNew)
        .send()
        .await
        .map_err(anyhow::Error::from);
    match marked {
        Ok(output) => return Ok(Some(output.attributes.map(row).unwrap_or_default())),
        Err(error) if condition_failure(&error).is_none() => return Err(error),
        Err(_) => {}
    }
    // Only a document that is gone may still be cleaned up; whoever removed it refunded it.
    let document = get_document(document_id, &table_name, true).await?;

    Ok(document.is_none().then(Row::new))
}

/// Reports whether the removed object has been uploaded again since the event.
async fn object_exists(key: &str) -> Result<bool> {
    let head = aws::s3()
        .head_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(key)
        .send()
        .await;

    match head {
        Ok(_) => Ok(true),
        Err(error)
            if error
                .as_service_error()
                .is_some_and(HeadObjectError::is_not_found) =>
        {
            Ok(false)
        }
        Err(error) => Err(error.into()),
    }
}

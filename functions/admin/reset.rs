use crate::{
    admin::folders::mark_and_refund,
    aws::{self, dynamo, item, row},
    utils::{
        check_rate_limit, delay_ms, delete_request, env, error_response, extract_user_id, float,
        json_response, text, update_storage_bytes,
    },
};
use anyhow::{Result, ensure};
use aws_sdk_dynamodb::types::WriteRequest;
use cheapkb_logic::Row;
use futures::future::try_join_all;
use serde_json::{Value, json};

const BATCH_SIZE: usize = 25;
const DELETE_BACKOFF_MS: u64 = 100;

/// DELETE /account/data: deletes every document, folder and tag the caller owns and brings stored
/// bytes to 0. Usage history and MCP keys stay, so a reset never grants a fresh allowance.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };
    if !scope.is_empty() {
        return Ok(error_response(
            403,
            "A key limited to a folder cannot delete all data",
        ));
    }

    let allowed =
        check_rate_limit(&user_id, &env("RATE_LIMITS_TABLE_NAME"), "RESET", 3.0, 3.0).await?;
    if allowed.is_none() {
        return Ok(error_response(429, "Rate limit exceeded. Try again later."));
    }

    Ok(match reset(&user_id).await {
        Ok((documents, tags)) => json_response(
            202,
            json!({ "deletingDocuments": documents, "deletedTags": tags }),
        ),
        Err(error) => {
            eprintln!("[reset] {error:#}");
            error_response(500, "Failed to delete your data. Try again.")
        }
    })
}

/// Deletes every row under the user's key with the prefix, such as folders or tags.
async fn delete_rows(table_name: &str, user_id: &str, prefix: &str) -> Result<usize> {
    let mut deleted = 0;
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(table_name)
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("USER#{user_id}"),
                ":prefix": prefix,
            })))
            .projection_expression("pk, sk")
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        let keys: Vec<Row> = page.items.into_iter().flatten().map(row).collect();
        for batch in keys.chunks(BATCH_SIZE) {
            let mut requests: Vec<WriteRequest> = batch
                .iter()
                .map(|key| delete_request(&key["pk"], &key["sk"]))
                .collect::<Result<_>>()?;
            // Throttled deletes come back unprocessed and are sent again,
            // backing off so retries don't land in the same throttling window.
            for attempt in 0..3 {
                if attempt > 0 {
                    delay_ms(DELETE_BACKOFF_MS << (attempt - 1)).await;
                }
                requests = dynamo()
                    .batch_write_item()
                    .request_items(table_name, requests)
                    .send()
                    .await?
                    .unprocessed_items
                    .and_then(|mut tables| tables.remove(table_name))
                    .unwrap_or_default();
                if requests.is_empty() {
                    break;
                }
            }
            ensure!(requests.is_empty(), "Failed to delete {prefix} rows");
        }
        deleted += keys.len();
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return Ok(deleted);
        }
    }
}

async fn list_documents(user_id: &str) -> Result<Vec<Row>> {
    let mut documents = Vec::new();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(env("TABLE_NAME"))
            .index_name("GSI2")
            .key_condition_expression("gsi2pk = :pk")
            .set_expression_attribute_values(item(json!({ ":pk": format!("USER#{user_id}") })))
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        documents.extend(page.items.into_iter().flatten().map(row));
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return Ok(documents);
        }
    }
}

/// Deletes the account's data and returns how many documents and tags that covers.
async fn reset(user_id: &str) -> Result<(usize, usize)> {
    let accounts_table_name = env("ACCOUNTS_TABLE_NAME");
    let listed = list_documents(user_id).await?;
    let account = dynamo()
        .get_item()
        .table_name(&accounts_table_name)
        .set_key(item(
            json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": "PROFILE" }),
        ))
        .consistent_read(true)
        .send()
        .await?;
    let stored_bytes = account
        .item
        .map(row)
        .map_or(0.0, |account| float(&account, "storageBytes"));

    // Each batch refunds the documents it marks, so the bytes left are drift from earlier failed
    // deletes, or belong to documents already DELETING, whose own cleanup refunds them.
    let mut documents = Vec::new();
    let mut remaining_bytes = stored_bytes;
    let mut is_unchanged = true;
    for batch in listed.chunks(BATCH_SIZE) {
        let marked = mark_and_refund(user_id, batch, "", "").await?;
        if marked.documents.is_empty() {
            continue;
        }
        is_unchanged &= marked.bytes_before == remaining_bytes;
        remaining_bytes = marked.bytes_after;
        documents.extend(marked.documents);
    }
    let pending_bytes: f64 = documents
        .iter()
        .filter(|document| text(document, "status") == "DELETING")
        .map(|document| float(document, "countedBytes"))
        .sum();

    // The drift goes before any cleanup starts, and only if nothing else moved the total since.
    if is_unchanged && remaining_bytes > pending_bytes {
        update_storage_bytes(
            user_id,
            &accounts_table_name,
            pending_bytes - remaining_bytes,
            None,
            None,
            Some(remaining_bytes),
            None,
        )
        .await?;
    }

    // A delete marker on each source runs the cleanup adapter, which removes the document's data.
    for batch in documents.chunks(BATCH_SIZE) {
        let markers = batch
            .iter()
            .map(|document| text(document, "sourceKey"))
            .filter(|source_key| !source_key.is_empty())
            .map(|source_key| {
                aws::s3()
                    .delete_object()
                    .bucket(env("STORAGE_BUCKET_NAME"))
                    .key(source_key)
                    .send()
            });
        try_join_all(markers).await?;
    }

    let deleted_tags = delete_rows(&env("TAGS_TABLE_NAME"), user_id, "TAG#").await?;
    // Folders with documents go with them; these are the empty ones the user made.
    delete_rows(&env("TABLE_NAME"), user_id, "FOLDER#").await?;

    Ok((documents.len(), deleted_tags))
}

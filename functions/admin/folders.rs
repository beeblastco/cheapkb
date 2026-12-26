use crate::{
    admin::list::list_markers,
    aws::{self, cancellation_reasons, condition_failure, dynamo, item, names, row},
    utils::{
        check_rate_limit, create_dedupe_key, delay_ms, delete_request, doc_id, env, error_response,
        extract_user_id, float, get_document, get_documents_by_id, into_row, json_response, now_ms,
        random, some, storage_operation, storage_update, text,
    },
};
use anyhow::{Result, anyhow, bail, ensure};
use aws_sdk_dynamodb::types::{TransactWriteItem, Update, WriteRequest};
use aws_sdk_s3::operation::head_object::HeadObjectError;
use aws_sdk_sqs::types::SendMessageBatchRequestEntry;
use cheapkb_logic::{Row, js, next_storage, parse_folder};
use futures::future::{join_all, try_join, try_join_all};
use serde_json::{Value, json};
use std::collections::HashSet;

// A deleted document takes two writes of its batch's transaction, which holds at most 100.
const BATCH_SIZE: usize = 25;
// Documents still being embedded are written often, so a bulk delete keeps trying for a few seconds.
const MARK_ATTEMPTS: u32 = 20;
const MARK_BACKOFF_MS: f64 = 25.0;
const MAX_DOCUMENTS: usize = 1000;
// SQS sends at most 10 messages per batch.
const SEND_BATCH: usize = 10;

/// The rows one bulk delete batch marked, as they were read, and the account's stored bytes
/// right before and after their refund.
#[derive(Default)]
pub struct Marked {
    pub bytes_after: f64,
    pub bytes_before: f64,
    pub documents: Vec<Row>,
}

/// A document and the folder it moves to.
struct Move {
    document: Row,
    to: String,
}

/// POST, PATCH and DELETE /folders: creates an empty folder, moves or renames a folder with
/// everything under it, moves chosen documents into a folder, or deletes a folder. Folders are
/// path prefixes on documents, like S3 keys. A folder key works only below its own folder.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let allowed = check_rate_limit(
        &user_id,
        &env("RATE_LIMITS_TABLE_NAME"),
        "FOLDER",
        60.0,
        60.0,
    )
    .await?;
    if allowed.is_none() {
        return Ok(error_response(429, "Rate limit exceeded. Try again later."));
    }

    let raw_body = event["body"]
        .as_str()
        .filter(|body| !body.is_empty())
        .unwrap_or("{}");
    let body = match js::parse(raw_body) {
        Ok(body) => into_row(body),
        Err(message) => return Ok(error_response(400, &format!("Invalid JSON: {message}"))),
    };

    let method = event["requestContext"]["http"]["method"]
        .as_str()
        .unwrap_or("");
    let path = event["queryStringParameters"].get("path");
    let changed = change_folder(&user_id, &scope, method, path, &body).await;

    Ok(changed.unwrap_or_else(|error| {
        eprintln!("[folders] {error:#}");
        error_response(500, "Folder change failed. Try again.")
    }))
}

/// Every document the user owns, read strongly: the index lags a move and a new upload, and a
/// rename, delete or reset must see where each document is right now. The account's recent uploads
/// name the documents the index does not list yet.
pub async fn list_documents(user_id: &str) -> Result<Vec<Row>> {
    let table_name = env("TABLE_NAME");
    let account = dynamo()
        .get_item()
        .table_name(env("ACCOUNTS_TABLE_NAME"))
        .set_key(item(
            json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": "PROFILE" }),
        ))
        .projection_expression("recentUploads")
        .consistent_read(true)
        .send()
        .await?
        .item
        .map(row)
        .unwrap_or_default();
    let mut document_ids: Vec<String> = account
        .get("recentUploads")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|recent| recent.keys().cloned())
        .collect();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(&table_name)
            .index_name("GSI2")
            .key_condition_expression("gsi2pk = :pk")
            .set_expression_attribute_values(item(json!({ ":pk": format!("USER#{user_id}") })))
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        document_ids.extend(
            page.items
                .into_iter()
                .flatten()
                .map(row)
                .map(|document| doc_id(text(&document, "pk"))),
        );
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            break;
        }
    }
    let ids: Vec<&str> = document_ids.iter().map(String::as_str).collect();
    let mut rows = get_documents_by_id(&ids, &table_name).await?;

    Ok(ids
        .iter()
        .filter_map(|id| rows.remove(*id))
        .filter(|document| text(document, "userId") == user_id)
        .collect())
}

/// Marks the documents still in the folder DELETING and refunds their counted bytes in one
/// transaction, so each document is refunded exactly once or not at all. It writes the
/// operation row the cleanup and a single delete check, and leaves countedBytes at 0. A document
/// already DELETING keeps its bytes for whoever marked it. Folder "" covers the whole account.
pub async fn mark_and_refund(
    user_id: &str,
    documents: &[Row],
    scope: &str,
    folder: &str,
) -> Result<Marked> {
    let (table_name, accounts_table_name) = (env("TABLE_NAME"), env("ACCOUNTS_TABLE_NAME"));
    let account_key = json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": "PROFILE" });
    let ids: Vec<String> = documents
        .iter()
        .map(|document| doc_id(text(document, "pk")))
        .collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    // Saved before the mark, so a request cut short still leaves the size to refund.
    try_join_all(documents.iter().map(save_source_size)).await?;
    for attempt in 0..MARK_ATTEMPTS {
        if attempt > 0 {
            let wait = f64::from(1 << attempt.min(3)) * MARK_BACKOFF_MS * (0.5 + random());
            delay_ms(wait as u64).await;
        }
        // Read again on every attempt, since a cancelled write means one of the rows moved.
        let mut rows = get_documents_by_id(&ids, &table_name).await?;
        let documents: Vec<Row> = ids
            .iter()
            .filter_map(|id| rows.remove(*id))
            .filter(|document| {
                text(document, "userId") == user_id
                    && placed_in(document).starts_with(folder)
                    && is_in_scope(document, scope)
            })
            .collect();
        if documents.is_empty() {
            return Ok(Marked::default());
        }
        let account = dynamo()
            .get_item()
            .table_name(&accounts_table_name)
            .set_key(item(account_key.clone()))
            .consistent_read(true)
            .send()
            .await?
            .item
            .map(row)
            .ok_or_else(|| anyhow!("Account profile not found"))?;
        let refund: f64 = documents
            .iter()
            .filter(|document| text(document, "status") != "DELETING")
            .map(|document| float(document, "countedBytes"))
            .sum();
        let now_ms = now_ms();

        let mut writes = Vec::new();
        if refund > 0.0 {
            let next = next_storage(&account, -refund, None, None, now_ms);
            writes.push(storage_update(
                user_id,
                &accounts_table_name,
                &account,
                &next,
            )?);
        }
        for document in &documents {
            writes.push(mark_deleting(document, scope, folder, now_ms)?);
            if text(document, "status") != "DELETING" {
                let operation_id = format!("delete:{}", doc_id(text(document, "pk")));
                writes.push(storage_operation(
                    user_id,
                    &accounts_table_name,
                    &operation_id,
                    now_ms,
                )?);
            }
        }
        let written = dynamo()
            .transact_write_items()
            .set_transact_items(Some(writes))
            .send()
            .await
            .map_err(anyhow::Error::from);
        match written {
            Ok(_) => {
                let bytes_before = float(&account, "storageBytes");
                return Ok(Marked {
                    bytes_after: (bytes_before - refund).max(0.0),
                    bytes_before,
                    documents,
                });
            }
            Err(error) if cancellation_reasons(&error).is_none() => return Err(error),
            Err(_) => {}
        }
    }

    bail!("Documents or storage usage kept changing concurrently")
}

/// Clears a move that was never queued, only while it still names this target.
async fn cancel_move(moved: &Move) -> Result<()> {
    let cancelled = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": moved.document["pk"], "sk": "META" })))
        .update_expression("REMOVE movingTo")
        .condition_expression("movingTo = :to")
        .set_expression_attribute_values(item(json!({ ":to": moved.to })))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match cancelled {
        Err(error) if condition_failure(&error).is_none() => Err(error),
        _ => Ok(()),
    }
}

/// Runs the change the method and body ask for, or returns the 400 response for a bad path.
async fn change_folder(
    user_id: &str,
    scope: &str,
    method: &str,
    path: Option<&Value>,
    body: &Row,
) -> Result<Value> {
    if method == "DELETE" {
        return match read_path(path) {
            Ok(folder) => delete_folder(user_id, scope, &folder).await,
            Err(message) => Ok(error_response(400, &message)),
        };
    }
    if method == "PATCH"
        && let Some(document_ids) = body.get("documentIds")
    {
        let Some(document_ids) = read_document_ids(document_ids) else {
            return Ok(error_response(
                400,
                &format!("documentIds must list 1 to {MAX_DOCUMENTS} document ids"),
            ));
        };
        return match parse_folder(body.get("to")) {
            Ok(to) => move_documents(user_id, scope, &document_ids, &to).await,
            Err(message) => Ok(error_response(400, &message)),
        };
    }
    if method == "PATCH" {
        let paths =
            read_path(body.get("from")).and_then(|from| Ok((from, read_path(body.get("to"))?)));
        return match paths {
            Ok((from, to)) => move_folder(user_id, scope, &from, &to).await,
            Err(message) => Ok(error_response(400, &message)),
        };
    }

    match read_path(body.get("path")) {
        // A folder key creates only inside its own folder.
        Ok(folder) if !folder.starts_with(scope) => Ok(outside_scope(scope)),
        Ok(folder) => {
            put_marker(user_id, &folder).await?;
            Ok(json_response(201, json!({ "folder": folder })))
        }
        Err(message) => Ok(error_response(400, &message)),
    }
}

/// Marks every document under the folder deleting, refunds its bytes and deletes its source, as
/// an account reset does; the cleanup adapter then removes its data. A document moving into the
/// folder counts as in it, one moving out does not. A folder key cannot delete its own.
async fn delete_folder(user_id: &str, scope: &str, folder: &str) -> Result<Value> {
    if !folder.starts_with(scope) || folder == scope {
        return Ok(outside_scope(scope));
    }
    let mut documents = list_documents(user_id).await?;
    documents
        .retain(|document| placed_in(document).starts_with(folder) && is_in_scope(document, scope));
    let mut deleting = 0;
    for batch in documents.chunks(BATCH_SIZE) {
        let marked = mark_and_refund(user_id, batch, scope, folder).await?;
        deleting += marked.documents.len();
        // A missing file still gets a delete, whose delete marker starts the cleanup.
        let markers = marked
            .documents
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
    delete_markers(user_id, &list_markers(user_id, folder).await?).await?;

    Ok(json_response(
        202,
        json!({ "folder": folder, "deletingDocuments": deleting }),
    ))
}

async fn delete_markers(user_id: &str, markers: &[String]) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let pk = Value::from(format!("USER#{user_id}"));
    for batch in markers.chunks(BATCH_SIZE) {
        let mut requests: Vec<WriteRequest> = batch
            .iter()
            .map(|path| delete_request(&pk, &format!("FOLDER#{path}").into()))
            .collect::<Result<_>>()?;
        // Throttled deletes come back unprocessed and are sent again.
        for _ in 0..3 {
            requests = dynamo()
                .batch_write_item()
                .request_items(&table_name, requests)
                .send()
                .await?
                .unprocessed_items
                .and_then(|mut tables| tables.remove(&table_name))
                .unwrap_or_default();
            if requests.is_empty() {
                break;
            }
        }
        ensure!(requests.is_empty(), "Failed to delete folders");
    }

    Ok(())
}

/// Moves the chosen documents into one folder, as a drag of selected rows does. A document
/// outside the key's folder is skipped like one the caller does not own.
async fn move_documents(
    user_id: &str,
    scope: &str,
    document_ids: &[&str],
    to: &str,
) -> Result<Value> {
    if !to.starts_with(scope) {
        return Ok(outside_scope(scope));
    }
    let table_name = env("TABLE_NAME");
    let mut moves = Vec::new();
    for batch in document_ids.chunks(BATCH_SIZE) {
        let found = try_join_all(batch.iter().map(|id| get_document(id, &table_name, true)));
        for document in found.await?.into_iter().flatten() {
            // A move already recorded is sent again, so retrying recovers one whose message was lost.
            let is_elsewhere = text(&document, "folder") != to || document.contains_key("movingTo");
            if text(&document, "userId") == user_id
                && text(&document, "status") != "DELETING"
                && is_in_scope(&document, scope)
                && is_elsewhere
            {
                moves.push(Move {
                    document,
                    to: to.to_owned(),
                });
            }
        }
    }

    queue_moves(user_id, &moves, scope, to).await
}

/// Moves a folder with everything under it, including documents still moving into it. A key
/// limited to a folder stays on its path, so a rename never widens it, and moves only below it.
async fn move_folder(user_id: &str, scope: &str, from: &str, to: &str) -> Result<Value> {
    if !from.starts_with(scope) || from == scope || !to.starts_with(scope) {
        return Ok(outside_scope(scope));
    }
    if from == to {
        return Ok(json_response(
            202,
            json!({ "folder": to, "movingDocuments": 0 }),
        ));
    }
    if to.starts_with(from) {
        return Ok(error_response(400, "A folder cannot move into itself"));
    }

    let (documents, markers) =
        try_join(list_documents(user_id), list_markers(user_id, from)).await?;
    let renamed = |path: &str| format!("{to}{}", &path[from.len()..]);
    let moves: Vec<Move> = documents
        .into_iter()
        .filter(|document| {
            text(document, "status") != "DELETING"
                && placed_in(document).starts_with(from)
                && is_in_scope(document, scope)
        })
        .map(|document| Move {
            to: renamed(placed_in(&document)),
            document,
        })
        .collect();
    let too_long = moves
        .iter()
        .map(|moved| moved.to.clone())
        .chain(markers.iter().map(|path| renamed(path)))
        .find_map(|path| parse_folder(Some(&path.into())).err());
    if let Some(message) = too_long {
        return Ok(error_response(400, &message));
    }
    let response = queue_moves(user_id, &moves, scope, to).await?;
    if response["statusCode"] != 202 {
        return Ok(response);
    }

    let mut previous = vec![from.to_owned()];
    previous.extend(markers.into_iter().filter(|marker| marker != from));
    let created: Vec<String> = previous.iter().map(|marker| renamed(marker)).collect();
    for marker in &created {
        put_marker(user_id, marker).await?;
    }
    // Moving into a parent can recreate one of the old paths, which then stays.
    previous.retain(|marker| !created.contains(marker));
    delete_markers(user_id, &previous).await?;

    Ok(response)
}

async fn put_marker(user_id: &str, folder: &str) -> Result<()> {
    dynamo()
        .put_item()
        .table_name(env("TABLE_NAME"))
        .set_item(item(json!({
            "pk": format!("USER#{user_id}"),
            "sk": format!("FOLDER#{folder}"),
            "createdAt": js::iso(now_ms()),
        })))
        .send()
        .await?;

    Ok(())
}

/// Refuses the whole move when a target already holds a file with the same name, then records
/// each document's target as movingTo and queues it. The worker moves each one under its edit
/// lease; a later move or delete reads movingTo, so it acts on where the document is going.
async fn queue_moves(user_id: &str, moves: &[Move], scope: &str, folder: &str) -> Result<Value> {
    let keys: Vec<String> = moves
        .iter()
        .map(|moved| {
            create_dedupe_key(
                user_id,
                &moved.to,
                text(&moved.document, "filename"),
                text(&moved.document, "mimeType"),
            )
        })
        .collect();
    // Two chosen files with the same name and type cannot both land in one folder.
    let mut seen = HashSet::new();
    let mut taken: Vec<&str> = moves
        .iter()
        .zip(&keys)
        .filter(|(_, key)| !seen.insert(*key))
        .map(|(moved, _)| text(&moved.document, "filename"))
        .collect();
    for (batch, keys) in moves.chunks(BATCH_SIZE).zip(keys.chunks(BATCH_SIZE)) {
        let mappings = try_join_all(keys.iter().map(|key| {
            dynamo()
                .get_item()
                .table_name(env("TABLE_NAME"))
                .set_key(item(json!({
                    "pk": format!("USER#{user_id}"),
                    "sk": format!("DOCUMENT#{key}"),
                })))
                .consistent_read(true)
                .send()
        }))
        .await?;
        for (moved, mapping) in batch.iter().zip(mappings) {
            if mapping.item.map(row).is_some_and(|mapping| {
                text(&mapping, "documentId") != doc_id(text(&moved.document, "pk"))
            }) {
                taken.push(text(&moved.document, "filename"));
            }
        }
    }
    if !taken.is_empty() {
        let place = match folder.strip_suffix('/') {
            Some(path) => format!("\"{path}\""),
            None => "The top level".to_owned(),
        };
        let files = match taken[..] {
            [name] => format!("a file named \"{name}\""),
            _ => format!("{} files with the same names", taken.len()),
        };
        return Ok(json_response(
            409,
            json!({
                "error": format!("{place} already has {files}"),
                "code": "NAME_TAKEN",
                "names": taken.iter().take(20).collect::<Vec<_>>(),
            }),
        ));
    }

    // Each batch is queued before the next is recorded, so a request cut short leaves at most
    // one batch marked without a message; moving again sends those.
    let mut queued = 0;
    for batch in moves.chunks(BATCH_SIZE) {
        let results = join_all(batch.iter().map(|moved| record_move(user_id, scope, moved))).await;
        let mut recorded = Vec::new();
        let mut failure = None;
        for (moved, result) in batch.iter().zip(results) {
            match result {
                Ok(true) => recorded.push(moved),
                Ok(false) => {}
                Err(error) => failure = failure.or(Some(error)),
            }
        }
        queued += recorded.len();
        let unsent = if failure.is_some() {
            recorded
        } else {
            send_moves(user_id, recorded).await?
        };
        // A move with no message would never run, so its row stops saying it is moving.
        try_join_all(unsent.iter().map(|moved| cancel_move(moved))).await?;
        if let Some(error) = failure {
            return Err(error);
        }
        if !unsent.is_empty() {
            return Err(anyhow!("Queueing {} moves failed", unsent.len()));
        }
    }

    Ok(json_response(
        202,
        json!({ "folder": folder, "movingDocuments": queued }),
    ))
}

/// Records a document's move target. Returns false when the document is gone, being deleted,
/// or no longer both in the key's folder and, when moving, moving inside it.
async fn record_move(user_id: &str, scope: &str, moved: &Move) -> Result<bool> {
    let mut values = json!({ ":deleting": "DELETING", ":to": moved.to, ":userId": user_id });
    // A top-level document has no folder attribute, so the whole account skips the check.
    let in_scope = if scope.is_empty() {
        ""
    } else {
        values[":scope"] = scope.into();
        " AND begins_with(folder, :scope) AND (attribute_not_exists(movingTo) OR begins_with(movingTo, :scope))"
    };
    let recorded = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": moved.document["pk"], "sk": "META" })))
        .update_expression("SET movingTo = :to")
        .condition_expression(format!(
            "attribute_exists(pk) AND userId = :userId AND #s <> :deleting{in_scope}"
        ))
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match recorded {
        Ok(_) => Ok(true),
        Err(error) if condition_failure(&error).is_some() => Ok(false),
        Err(error) => Err(error),
    }
}

/// Saves an older document's size for the mark to refund, as a single delete does. Ingest
/// sets countedBytes before a document is EMBEDDED, so only an older one lacks it.
async fn save_source_size(document: &Row) -> Result<()> {
    let source_key = text(document, "sourceKey");
    if text(document, "status") != "EMBEDDED"
        || some(document, "countedBytes").is_some()
        || source_key.is_empty()
    {
        return Ok(());
    }
    let head = aws::s3()
        .head_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(source_key)
        .send()
        .await;
    let size = match head {
        Ok(head) => head.content_length().unwrap_or(0),
        // A file or row already gone has nothing to refund.
        Err(error)
            if error
                .as_service_error()
                .is_some_and(HeadObjectError::is_not_found) =>
        {
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let saved = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": document["pk"], "sk": "META" })))
        .update_expression("SET countedBytes = :b")
        // A replacement's ingest may have counted its own size meanwhile; that one stands.
        .condition_expression("attribute_exists(pk) AND attribute_not_exists(countedBytes)")
        .set_expression_attribute_values(item(json!({ ":b": size })))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match saved {
        Err(error) if condition_failure(&error).is_none() => Err(error),
        _ => Ok(()),
    }
}

/// Sends move messages 10 at a time, resending failed entries up to 3 times. Returns the
/// moves whose message never went out.
async fn send_moves<'a>(user_id: &str, moves: Vec<&'a Move>) -> Result<Vec<&'a Move>> {
    let mut unsent = Vec::new();
    for batch in moves.chunks(SEND_BATCH) {
        let mut batch = batch.to_vec();
        for _ in 0..3 {
            let entries = batch
                .iter()
                .enumerate()
                .map(|(index, moved)| {
                    SendMessageBatchRequestEntry::builder()
                        .id(index.to_string())
                        .message_body(js::stringify(&json!({
                            "stage": "move",
                            "documentId": doc_id(text(&moved.document, "pk")),
                            "userId": user_id,
                            "to": moved.to,
                        })))
                        .build()
                })
                .collect::<Result<Vec<_>, _>>()?;
            let sent = aws::sqs()
                .send_message_batch()
                .queue_url(env("PIPELINE_QUEUE_URL"))
                .set_entries(Some(entries))
                .send()
                .await;
            match sent {
                Ok(sent) => {
                    let failed: Vec<usize> = sent
                        .failed
                        .iter()
                        .filter_map(|entry| entry.id.parse().ok())
                        .collect();
                    batch = failed
                        .iter()
                        .filter_map(|index| batch.get(*index).copied())
                        .collect();
                }
                Err(error) => {
                    eprintln!("[folders] send moves: {:#}", anyhow::Error::from(error));
                }
            }
            if batch.is_empty() {
                break;
            }
        }
        unsent.extend(batch);
    }

    Ok(unsent)
}

/// Whether a folder key reaches the document: where it is and where it is going must both be
/// inside the key's folder, so a queued move in from outside never hands it over early.
fn is_in_scope(document: &Row, scope: &str) -> bool {
    text(document, "folder").starts_with(scope) && placed_in(document).starts_with(scope)
}

/// The transaction item that marks a document DELETING. A document not yet DELETING must still
/// count the bytes that were read, and one in a folder must still be in it and in the key's.
fn mark_deleting(
    document: &Row,
    scope: &str,
    folder: &str,
    now_ms: i64,
) -> Result<TransactWriteItem> {
    let mut values = json!({ ":deleting": "DELETING", ":t": js::iso(now_ms) });
    let (update, condition) = if text(document, "status") == "DELETING" {
        ("SET updatedAt = :t REMOVE lastError", "#s = :deleting")
    } else {
        values[":zero"] = 0.into();
        (
            "SET #s = :deleting, updatedAt = :t, countedBytes = :zero REMOVE lastError",
            match document.get("countedBytes") {
                Some(previous) => {
                    values[":previous"] = previous.clone();
                    "countedBytes = :previous AND #s <> :deleting"
                }
                None => "attribute_not_exists(countedBytes) AND #s <> :deleting",
            },
        )
    };
    let mut place = String::new();
    // A top-level document has no folder attribute, so the whole account skips the check.
    if !folder.is_empty() {
        values[":folder"] = folder.into();
        place.push_str(" AND ((attribute_not_exists(movingTo) AND begins_with(folder, :folder)) OR begins_with(movingTo, :folder))");
    }
    if !scope.is_empty() {
        values[":scope"] = scope.into();
        place.push_str(" AND begins_with(folder, :scope)");
    }
    let update = Update::builder()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": document["pk"], "sk": "META" })))
        .update_expression(update)
        .condition_expression(format!("{condition} AND attribute_exists(pk){place}"))
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .build()?;

    Ok(TransactWriteItem::builder().update(update).build())
}

fn outside_scope(scope: &str) -> Value {
    let folder = scope.strip_suffix('/').unwrap_or(scope);

    error_response(
        403,
        &format!(
            "This key only works inside folder \"{folder}\" and cannot move or delete that folder itself"
        ),
    )
}

/// Where a document is, or where it is going while a move is queued.
fn placed_in(document: &Row) -> &str {
    some(document, "movingTo")
        .and_then(Value::as_str)
        .unwrap_or(text(document, "folder"))
}

fn read_document_ids(value: &Value) -> Option<Vec<&str>> {
    let ids: Vec<&str> = value
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    if !(1..=MAX_DOCUMENTS).contains(&ids.len()) {
        return None;
    }
    let mut seen = HashSet::new();

    Some(ids.into_iter().filter(|id| seen.insert(*id)).collect())
}

/// A folder route names a real folder, never the top level.
fn read_path(value: Option<&Value>) -> Result<String, String> {
    let folder = parse_folder(value)?;
    if folder.is_empty() {
        return Err("Folder path is required".to_owned());
    }

    Ok(folder)
}

use crate::{
    admin::{delete, list::list_markers},
    aws::{self, condition_failure, dynamo, item, names, row},
    pipeline::message_id,
    utils::{
        check_rate_limit, create_dedupe_key, delete_request, doc_id, env, error_response,
        extract_user_id, get_document, get_documents_by_id, has_parsed_text, into_row,
        json_response, now_ms, queue_group, refund_marked, some, text,
    },
};
use anyhow::{Result, anyhow, ensure};
use aws_sdk_dynamodb::types::{Delete, ReturnValue, TransactWriteItem, WriteRequest};
use aws_sdk_s3::operation::head_object::HeadObjectError;
use aws_sdk_sqs::types::SendMessageBatchRequestEntry;
use cheapkb_logic::{Row, is_owned_in_scope, js, parse_folder};
use futures::future::{join, join_all, try_join, try_join_all};
use serde_json::{Value, json};
use std::collections::HashSet;

const BATCH_SIZE: usize = 25;
const DELETE_UNFINISHED: &str = "Delete did not finish, try again";
// The longest SQS delay, well past the cleanups of a call that did finish.
const FINISH_DELAY_SECONDS: i32 = 900;
// Keeps a delete within API Gateway's 30 seconds even when AWS is slow.
const MAX_DELETES: usize = 100;
const MAX_DOCUMENTS: usize = 1000;
// SQS sends at most 10 messages per batch.
const SEND_BATCH: usize = 10;

/// A document and the folder it moves to.
struct Move {
    document: Row,
    to: String,
}

/// POST, PATCH and DELETE /folders: creates an empty folder, moves or renames a folder with
/// everything under it, moves chosen documents into a folder, or deletes a folder or chosen
/// documents. Folders are path prefixes, like S3 keys. A folder key works only below its own.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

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
    // Not rate limited, as a single delete is not.
    if method == "DELETE"
        && let Some(document_ids) = body.get("documentIds")
    {
        let Some(document_ids) = read_document_ids(document_ids, MAX_DELETES) else {
            return Ok(error_response(
                400,
                &format!("documentIds must list 1 to {MAX_DELETES} document ids"),
            ));
        };
        return delete_documents(&user_id, &scope, &document_ids).await;
    }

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

    let path = event["queryStringParameters"].get("path");
    let changed = change_folder(&user_id, &scope, method, path, &body).await;

    Ok(changed.unwrap_or_else(|error| {
        eprintln!("[folders] {error:#}");
        error_response(500, "Folder change failed. Try again.")
    }))
}

/// Pipeline delete stage: 15 minutes after a delete of chosen documents, finishes what it left.
pub async fn finish_deletes(records: &[Value]) -> Vec<String> {
    let mut failures = Vec::new();
    for record in records {
        if let Err(error) = finish_delete(record["body"].as_str().unwrap_or("")).await {
            eprintln!("[folders] {} {error:#}", message_id(record));
            failures.push(message_id(record));
        }
    }

    failures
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
        let Some(document_ids) = read_document_ids(document_ids, MAX_DOCUMENTS) else {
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

/// Deletes the chosen documents as a folder delete does. One that cannot be deleted does not stop
/// the others; it is listed with the status and message that deleting it alone answers.
async fn delete_documents(user_id: &str, scope: &str, document_ids: &[&str]) -> Result<Value> {
    let mut documents = get_documents_by_id(document_ids, &env("TABLE_NAME")).await?;
    documents.retain(|_, document| is_owned_in_scope(Some(document), user_id, scope));
    let owned: Vec<&String> = documents.keys().collect();
    if !owned.is_empty() {
        // Queued before the first mark, so documents a request cut short leaves marked still go.
        aws::sqs()
            .send_message()
            .queue_url(env("PIPELINE_QUEUE_URL"))
            .set_message_group_id(queue_group(user_id))
            .message_body(js::stringify(&json!({
                "stage": "delete",
                "documentIds": owned,
                "userId": user_id,
            })))
            .delay_seconds(FINISH_DELAY_SECONDS)
            .send()
            .await?;
    }
    let mut deleting = 0;
    let mut failed = Vec::new();
    for batch in document_ids.chunks(BATCH_SIZE) {
        let started = join_all(
            batch
                .iter()
                .map(|id| start_delete(id, documents.get(*id), user_id, scope)),
        )
        .await;
        let mut marked = Vec::new();
        for (id, result) in batch.iter().zip(started) {
            match result {
                Ok(document) => marked.push(document),
                Err((status, error)) => {
                    failed.push(json!({ "documentId": id, "status": status, "error": error }));
                }
            }
        }
        deleting += marked.len();
        join(
            refund_marked(user_id, &marked),
            free_names(user_id, &marked),
        )
        .await;
    }

    Ok(json_response(
        202,
        json!({ "deletingDocuments": deleting, "failed": failed }),
    ))
}

/// Marks every document under the folder deleting and deletes its source, as an account reset
/// does; the cleanup adapter then removes its data. A document moving into the folder counts as
/// in it, one moving out does not. A folder key cannot delete its own.
async fn delete_folder(user_id: &str, scope: &str, folder: &str) -> Result<Value> {
    if !folder.starts_with(scope) || folder == scope {
        return Ok(outside_scope(scope));
    }
    let mut documents = list_documents(user_id).await?;
    documents
        .retain(|document| placed_in(document).starts_with(folder) && is_in_scope(document, scope));
    let mut deleting = 0;
    for batch in documents.chunks(BATCH_SIZE) {
        // Saved before the mark, so a retry after a request cut short still refunds the size.
        try_join_all(batch.iter().map(save_source_size)).await?;
        let marked = try_join_all(
            batch
                .iter()
                .map(|document| mark_deleting(document, scope, folder)),
        )
        .await?;
        let marked: Vec<Row> = marked.into_iter().flatten().collect();
        deleting += marked.len();
        // A missing file still gets a delete, whose delete marker starts the cleanup.
        let markers = marked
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
        // After the delete markers, so a file the request never reached stays counted.
        refund_marked(user_id, &marked).await;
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

/// Deletes a marked document's source, whose delete marker starts the cleanup. A row without a
/// source still needs a marker under its prefix.
async fn delete_source(document_id: &str, document: &Row) -> Result<()> {
    let source_key = match text(document, "sourceKey") {
        "" => format!("raw/{document_id}/source"),
        source_key => source_key.to_owned(),
    };
    aws::s3()
        .delete_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(source_key)
        .send()
        .await?;

    Ok(())
}

/// Deletes the source of each listed document that is still marked deleting. Nothing takes that
/// mark back, so this only completes a delete that already passed its checks.
async fn finish_delete(body: &str) -> Result<()> {
    let message = js::parse(body).map_err(|error| anyhow!(error))?;
    let document_ids = read_document_ids(&message["documentIds"], MAX_DELETES)
        .ok_or_else(|| anyhow!("documentIds is not a list of ids"))?;
    for document_id in document_ids {
        let document = get_document(document_id, &env("TABLE_NAME"), true).await?;
        if let Some(document) = document.filter(|document| {
            document.get("userId") == message.get("userId")
                && text(document, "status") == "DELETING"
        }) {
            println!("[folders] Finishing the delete of {document_id}");
            delete_source(document_id, &document).await?;
        }
    }

    Ok(())
}

/// Frees a batch's file names for new uploads in one write. When it fails, as when a repeated call
/// meets a name that is taken again, nothing is written and each cleanup frees its own.
async fn free_names(user_id: &str, marked: &[Row]) {
    let freed = async {
        let names = marked
            .iter()
            .filter(|document| !text(document, "dedupeKey").is_empty())
            .map(|document| {
                let name = Delete::builder()
                    .table_name(env("TABLE_NAME"))
                    .set_key(item(json!({
                        "pk": format!("USER#{user_id}"),
                        "sk": format!("DOCUMENT#{}", text(document, "dedupeKey")),
                    })))
                    .condition_expression("attribute_not_exists(pk) OR documentId = :documentId")
                    .set_expression_attribute_values(item(
                        json!({ ":documentId": doc_id(text(document, "pk")) }),
                    ))
                    .build()?;
                Ok(TransactWriteItem::builder().delete(name).build())
            })
            .collect::<Result<Vec<_>>>()?;
        if !names.is_empty() {
            dynamo()
                .transact_write_items()
                .set_transact_items(Some(names))
                .send()
                .await?;
        }
        anyhow::Ok(())
    };
    if let Err(error) = freed.await {
        eprintln!("[folders] Left a batch's names to the cleanups: {error:#}");
    }
}

/// Returns the row the mark replaced, or None when the document is gone or, since it may have
/// moved after it was listed, no longer in or moving into the folder or has left the key's.
async fn mark_deleting(document: &Row, scope: &str, folder: &str) -> Result<Option<Row>> {
    let mut values = json!({
        ":folder": folder,
        ":s": "DELETING",
        ":t": js::iso(now_ms()),
    });
    let in_scope = if scope.is_empty() {
        ""
    } else {
        values[":scope"] = scope.into();
        " AND begins_with(folder, :scope)"
    };
    let marked = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({ "pk": document["pk"], "sk": "META" })))
        .update_expression("SET #s = :s, updatedAt = :t REMOVE lastError")
        .condition_expression(format!("attribute_exists(pk) AND ((attribute_not_exists(movingTo) AND begins_with(folder, :folder)) OR begins_with(movingTo, :folder)){in_scope}"))
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .return_values(ReturnValue::AllOld)
        .send()
        .await
        .map_err(anyhow::Error::from);

    match marked {
        Ok(output) => Ok(output.attributes.map(row)),
        Err(error) if condition_failure(&error).is_some() => Ok(None),
        Err(error) => Err(error),
    }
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
    // Files or markers at the target mean the rename already finished, so a retry still succeeds.
    let is_known = !markers.is_empty()
        || documents.iter().any(|document| {
            text(document, "status") != "DELETING"
                && is_in_scope(document, scope)
                && (placed_in(document).starts_with(from) || placed_in(document).starts_with(to))
        });
    if !is_known && list_markers(user_id, to).await?.is_empty() {
        return Ok(error_response(404, "Folder not found"));
    }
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
    let mut taken: Vec<(&String, &str)> = moves
        .iter()
        .zip(&keys)
        .filter(|(_, key)| !seen.insert(*key))
        .map(|(moved, key)| (key, text(&moved.document, "filename")))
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
        for ((moved, key), mapping) in batch.iter().zip(keys).zip(mappings) {
            if mapping.item.map(row).is_some_and(|mapping| {
                text(&mapping, "documentId") != doc_id(text(&moved.document, "pk"))
            }) {
                taken.push((key, text(&moved.document, "filename")));
            }
        }
    }
    // A name is reported once, however many chosen files share it.
    let mut reported = HashSet::new();
    let taken: Vec<&str> = taken
        .into_iter()
        .filter(|(key, _)| reported.insert(*key))
        .map(|(_, name)| name)
        .collect();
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

/// Saves an older document's size before its DELETING mark, for the delete to refund. Ingest
/// charges a file and sets countedBytes before parsing starts, so past that only an older one lacks it.
pub async fn save_source_size(document: &Row) -> Result<()> {
    let source_key = text(document, "sourceKey");
    let (status, failed_step) = (text(document, "status"), text(document, "failedStep"));
    let was_charged = some(document, "chunkCount").is_some()
        || has_parsed_text(status, failed_step)
        || status == "PARSING"
        || (status == "FAILED" && failed_step == "PARSING");
    if !was_charged || some(document, "countedBytes").is_some() || source_key.is_empty() {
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
                        .set_message_group_id(queue_group(user_id))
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

/// Marks one chosen document deleting under a single delete's conditions, then deletes its source,
/// whose delete marker starts the cleanup. Returns the row the mark replaced.
async fn start_delete(
    document_id: &str,
    document: Option<&Row>,
    user_id: &str,
    scope: &str,
) -> Result<Row, (u16, &'static str)> {
    let Some(document) = document else {
        return Err((404, "Document not found"));
    };
    let unfinished = |error: anyhow::Error| {
        eprintln!("[folders] delete {document_id}: {error:#}");
        (500, DELETE_UNFINISHED)
    };
    save_source_size(document).await.map_err(unfinished)?;
    let marked = match delete::mark_deleting(document_id, None, scope).await {
        Ok(marked) => marked,
        Err(error) if condition_failure(&error).is_some() => {
            let current = get_document(document_id, &env("TABLE_NAME"), true)
                .await
                .map_err(unfinished)?;
            return Err(if is_owned_in_scope(current.as_ref(), user_id, scope) {
                (409, "Document is being edited, try again")
            } else {
                (404, "Document not found")
            });
        }
        Err(error) => return Err(unfinished(error)),
    };

    if let Err(error) = delete_source(document_id, document).await {
        // The row then says to delete again, as after a single delete that stopped here.
        let noted = delete::mark_deleting(document_id, Some(DELETE_UNFINISHED), "").await;
        if let Err(error) = noted {
            eprintln!("[folders] note on {document_id}: {error:#}");
        }
        return Err(unfinished(error));
    }

    Ok(marked)
}

/// Whether a folder key reaches the document: where it is and where it is going must both be
/// inside the key's folder, so a queued move in from outside never hands it over early.
fn is_in_scope(document: &Row, scope: &str) -> bool {
    text(document, "folder").starts_with(scope) && placed_in(document).starts_with(scope)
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

fn read_document_ids(value: &Value, max: usize) -> Option<Vec<&str>> {
    let ids: Vec<&str> = value
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    if !(1..=max).contains(&ids.len()) {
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

use crate::{
    aws::{self, cancellation_reasons, condition_failure, dynamo, item, names, row},
    utils::{
        DocumentFields, MAX_METADATA_BYTES, MAX_TITLE_LENGTH, check_rate_limit, check_usage_limit,
        chunk_id, create_dedupe_key, doc_id, env, error_response, extract_user_id, get_document,
        is_short_string_array, json_response, list_document_chunk_items, metadata_bytes, now_ms,
        parse_body, rewrite_document_vectors, some, text,
    },
};
use anyhow::Result;
use aws_sdk_dynamodb::types::{Delete, Put, TransactWriteItem, Update};
use cheapkb_logic::{Row, is_owned_in_scope, js, normalize_tags, parse_folder};
use futures::future::try_join;
use serde_json::{Value, json};

const UPDATING_STATUS: &str = "UPDATING";
// A handler killed mid-propagation cannot release its lease, so an abandoned one must
// expire or the document stays uneditable. PATCH times out at 60s, the move worker at 300s.
const LEASE_TTL_MS: i64 = 5 * 60 * 1000;
// Matches the ingest adapter's grace for a POST that started just before its form
// expired, so no edit can race a replacement that may still land.
const REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;
// DeleteVectors accepts up to 500 keys per call.
const VECTOR_DELETE_BATCH: usize = 500;

/// The folder, tags and title a document gets. Tags and title are null when it has none.
pub struct Edit {
    pub folder: String,
    pub tags: Value,
    pub title: Value,
}

struct Lease {
    held_since: String,
    restore_to: String,
}

/// The old and new file-name row keys of a move.
struct MoveKeys {
    from: String,
    to: String,
}

/// PATCH /documents/{id}: renames an owned document, replaces its tags, moves it to another
/// folder, or any of these at once, in META and its vectors.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    // Each edit rewrites every vector, so edits are rate limited. Both limits are read at
    // once; the rate limit still answers first.
    let (remaining, has_allowance) = try_join(
        check_rate_limit(
            &user_id,
            &env("RATE_LIMITS_TABLE_NAME"),
            "UPDATE",
            20.0,
            20.0,
        ),
        check_usage_limit(&user_id, &env("ACCOUNTS_TABLE_NAME")),
    )
    .await?;
    if remaining.is_none() {
        return Ok(error_response(429, "Rate limit exceeded. Try again later."));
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

    let body = match parse_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    let body = match validate_body(&body) {
        Ok(body) => body,
        Err(message) => return Ok(error_response(400, &message)),
    };

    // The lease is taken on this read's revision, so a move after it makes the edit fail.
    let document = get_document(document_id, &env("TABLE_NAME"), true).await?;
    let Some(document) =
        document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))
    else {
        return Ok(error_response(404, "Document not found"));
    };

    // The queued move would land after this one and undo it.
    if body.contains_key("folder") && document.contains_key("movingTo") {
        return Ok(error_response(
            409,
            "This document is moving; try again when it finishes",
        ));
    }
    let edit = requested_edit(body, &document);
    if !edit.folder.starts_with(&scope) {
        return Ok(error_response(
            403,
            "This key cannot move documents out of its folder",
        ));
    }
    // Only an edit that grows the metadata is held to the budget, so documents
    // stored before it can still be retagged or cleared.
    let authors = document.get("authors");
    let next_bytes = metadata_bytes(Some(&edit.title), Some(&edit.tags), authors);
    if next_bytes > MAX_METADATA_BYTES
        && next_bytes > metadata_bytes(document.get("title"), document.get("tags"), authors)
    {
        return Ok(error_response(
            400,
            &format!(
                "Title, tags and authors together must be {MAX_METADATA_BYTES} bytes or fewer"
            ),
        ));
    }

    edit_document(&document, &edit, None, &scope).await
}

/// Sets title, tags and folder in META, the name row and every vector under the edit lease.
/// Shared by PATCH and the folder move worker.
pub async fn edit_document(
    document: &Row,
    edit: &Edit,
    moving_to: Option<&str>,
    scope: &str,
) -> Result<Value> {
    let document_id = doc_id(text(document, "pk"));
    let status = text(document, "status");
    // A running pipeline copies tags into vectors itself and overwrites the lease
    // status, so only settled documents can be retagged.
    if !matches!(status, "EMBEDDED" | "FAILED") && !is_lease_expired(document) {
        return Ok(error_response(
            409,
            &format!("Cannot edit metadata while the document is {status}"),
        ));
    }

    let replacement_expires_at = js::parse_date(text(document, "replacementExpiresAt"));
    if replacement_expires_at.is_some_and(|at| at + REPLACEMENT_GRACE_MS > now_ms()) {
        return Ok(error_response(
            409,
            "A replacement upload is pending; try again once it finishes",
        ));
    }

    let keys = move_keys(document, &edit.folder);
    if keys.is_some() && text(document, "filename").is_empty() {
        return Ok(json_response(
            409,
            json!({ "error": "Upload this document again to move it", "code": "NOT_MOVABLE" }),
        ));
    }
    // Checked before the lease, so a taken name costs no vector writes; the move's transaction
    // checks it again. An expired lease skips it, so the refusal puts back a dead edit's vectors.
    if let Some(keys) = &keys
        && status != UPDATING_STATUS
        && is_name_taken(document, &keys.to).await?
    {
        return Ok(name_taken(document, &edit.folder));
    }
    // Held across propagation to serialize edits: a revision check alone lets one
    // that read mid-propagation pass and split chunks between two edits' tags.
    let Some(lease) = acquire_lease(document, scope).await? else {
        return Ok(error_response(
            409,
            "Document changed while updating; retry",
        ));
    };

    let mut chunk_items = Vec::new();
    let applied = apply_edit(
        document,
        &lease,
        edit,
        keys.as_ref(),
        moving_to,
        &mut chunk_items,
    )
    .await;
    let response = match applied {
        Ok(Some((updated_vectors, updated_at))) => {
            return Ok(json_response(
                200,
                json!({
                    "documentId": document_id,
                    "title": edit.title,
                    "tags": edit.tags,
                    "folder": edit.folder,
                    "updatedVectors": updated_vectors,
                    "updatedAt": updated_at,
                }),
            ));
        }
        // Another upload took the name mid-move, so the vectors go back where META says.
        Ok(None) => name_taken(document, &edit.folder),
        // The META row still holds the old tags and folder, so releasing the lease
        // reports the edit as not applied. Retrying re-propagates and converges.
        Err(error) => {
            eprintln!("[update] {error:#}");
            error_response(500, "Failed to update document")
        }
    };

    // Some batches may hold the new folder or tags; putting them back keeps search on META's.
    let restored = restore_vectors(document, &lease, &chunk_items).await;
    release_lease(document, &lease).await;
    if let Err(error) = remove_writes_after_delete(&document_id, &chunk_items).await {
        eprintln!("[update] cleanup after delete: {error:#}");
    }
    if let Err(error) = restored {
        eprintln!("[update] restore vectors: {error:#}");
        return Ok(error_response(500, "Failed to update document"));
    }

    Ok(response)
}

/// Returns the lease, or None if it was not taken or a folder key's document left its folder.
/// updatedAt doubles as the revision token and the lease timestamp.
async fn acquire_lease(document: &Row, scope: &str) -> Result<Option<Lease>> {
    let status = text(document, "status");
    // Taking over an expired lease must not restore UPDATING as a real status;
    // the dead handler recorded what it displaced.
    let restore_to = if status == UPDATING_STATUS {
        some(document, "previousStatus")
            .and_then(Value::as_str)
            .unwrap_or("EMBEDDED")
    } else {
        status
    };
    let revision = text(document, "updatedAt");
    let now = now_ms();
    let held_since = js::iso(now);
    let mut values = json!({
        ":updating": UPDATING_STATUS,
        ":restoreTo": restore_to,
        ":now": held_since,
        ":replacementCutoff": js::iso(now - REPLACEMENT_GRACE_MS),
        ":userId": text(document, "userId"),
        ":expected": status,
    });
    let revision_matches = if revision.is_empty() {
        "attribute_not_exists(updatedAt)"
    } else {
        values[":revision"] = revision.into();
        "updatedAt = :revision"
    };
    let in_scope = if scope.is_empty() {
        ""
    } else {
        values[":scope"] = scope.into();
        " AND begins_with(folder, :scope) AND (attribute_not_exists(movingTo) OR begins_with(movingTo, :scope))"
    };

    let leased = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(row_key(document)))
        .update_expression("SET #s = :updating, previousStatus = :restoreTo, updatedAt = :now")
        // A pending replacement deletes chunks and vectors when it lands, so it
        // must not run under an edit; reserve_replacement refuses UPDATING likewise.
        .condition_expression(format!("userId = :userId AND #s = :expected AND {revision_matches} AND (attribute_not_exists(replacementToken) OR attribute_not_exists(replacementExpiresAt) OR replacementExpiresAt < :replacementCutoff){in_scope}"))
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);

    match leased {
        Ok(_) => Ok(Some(Lease {
            held_since,
            restore_to: restore_to.to_owned(),
        })),
        Err(error) if condition_failure(&error).is_some() => Ok(None),
        Err(error) => Err(error),
    }
}

/// Rewrites the vectors and then META under the lease. Returns how many vectors changed and
/// when, or None when another document took the name. `chunk_items` keeps what was rewritten.
async fn apply_edit(
    document: &Row,
    lease: &Lease,
    edit: &Edit,
    keys: Option<&MoveKeys>,
    moving_to: Option<&str>,
    chunk_items: &mut Vec<Row>,
) -> Result<Option<(usize, String)>> {
    // Title, tags and folder live in the META row a re-embed reads and the vector metadata
    // search returns. Both must agree or a reindex undoes this.
    *chunk_items =
        list_document_chunk_items(&doc_id(text(document, "pk")), &env("TABLE_NAME")).await?;
    let updated_vectors = rewrite_vectors(document, edit, chunk_items).await?;
    let updated_at = match keys {
        Some(keys) => finalize_move(document, lease, edit, keys, moving_to).await?,
        None => Some(finalize_lease(document, lease, edit).await?),
    };

    Ok(updated_at.map(|updated_at| (updated_vectors, updated_at)))
}

/// Title and tags land only once every store agreed, so a failure leaves the row reporting
/// the edit as not applied rather than advertising values the vectors lack.
async fn finalize_lease(document: &Row, lease: &Lease, edit: &Edit) -> Result<String> {
    let now = js::iso(now_ms());
    release_with(
        document,
        lease,
        "SET tags = :tags, title = :title, #s = :restoreTo, updatedAt = :now REMOVE previousStatus",
        json!({ ":tags": edit.tags, ":title": edit.title, ":now": now }),
    )
    .await?;

    Ok(now)
}

/// Moves META and the file-name row to the new folder in one transaction, so the name
/// is never held by two documents. Returns None when another document took the name. A queued
/// move passes its moving_to, so a newer move recorded meanwhile makes this one fail.
async fn finalize_move(
    document: &Row,
    lease: &Lease,
    edit: &Edit,
    keys: &MoveKeys,
    moving_to: Option<&str>,
) -> Result<Option<String>> {
    let now = js::iso(now_ms());
    let table_name = env("TABLE_NAME");
    let document_id = doc_id(text(document, "pk"));
    let user_key = format!("USER#{}", text(document, "userId"));
    let mut values = json!({
        ":tags": edit.tags,
        ":title": edit.title,
        ":folder": edit.folder,
        ":key": keys.to,
        ":now": now,
        ":restoreTo": lease.restore_to,
        ":updating": UPDATING_STATUS,
        ":heldSince": lease.held_since,
    });
    // A queued move's movingTo is done once this lands.
    let (removed, still_moving) = match moving_to {
        Some(moving_to) => {
            values[":movingTo"] = moving_to.into();
            (", movingTo", " AND movingTo = :movingTo")
        }
        None => ("", ""),
    };

    let moved = dynamo()
        .transact_write_items()
        .transact_items(
            TransactWriteItem::builder()
                .update(
                    Update::builder()
                        .table_name(&table_name)
                        .set_key(item(row_key(document)))
                        .update_expression(format!("SET tags = :tags, title = :title, folder = :folder, dedupeKey = :key, #s = :restoreTo, updatedAt = :now REMOVE previousStatus{removed}"))
                        .condition_expression(format!(
                            "#s = :updating AND updatedAt = :heldSince{still_moving}"
                        ))
                        .set_expression_attribute_names(names([("#s", "status")]))
                        .set_expression_attribute_values(item(values))
                        .build()?,
                )
                .build(),
        )
        .transact_items(
            TransactWriteItem::builder()
                .put(
                    Put::builder()
                        .table_name(&table_name)
                        .set_item(item(json!({
                            "pk": user_key,
                            "sk": format!("DOCUMENT#{}", keys.to),
                            "documentId": document_id,
                            "createdAt": now,
                        })))
                        .condition_expression("attribute_not_exists(pk) OR documentId = :documentId")
                        .set_expression_attribute_values(item(
                            json!({ ":documentId": document_id }),
                        ))
                        .build()?,
                )
                .build(),
        )
        .transact_items(
            TransactWriteItem::builder()
                .delete(
                    Delete::builder()
                        .table_name(&table_name)
                        .set_key(item(json!({
                            "pk": user_key,
                            "sk": format!("DOCUMENT#{}", keys.from),
                        })))
                        .condition_expression("attribute_not_exists(pk) OR documentId = :documentId")
                        .set_expression_attribute_values(item(
                            json!({ ":documentId": document_id }),
                        ))
                        .build()?,
                )
                .build(),
        )
        .send()
        .await
        .map_err(anyhow::Error::from);
    let Err(error) = moved else {
        return Ok(Some(now));
    };

    // Only a lost name with the lease still held is a name conflict; a lost lease fails.
    let reasons: Vec<Option<&str>> = cancellation_reasons(&error)
        .unwrap_or_default()
        .iter()
        .map(|reason| reason.code())
        .collect();
    if let [Some("None"), Some("ConditionalCheckFailed"), ..] = reasons[..] {
        return Ok(None);
    }

    Err(error)
}

/// Whether another document already holds this folder, file name and type.
async fn is_name_taken(document: &Row, dedupe_key: &str) -> Result<bool> {
    let mapping = dynamo()
        .get_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(json!({
            "pk": format!("USER#{}", text(document, "userId")),
            "sk": format!("DOCUMENT#{dedupe_key}"),
        })))
        .consistent_read(true)
        .send()
        .await?;

    Ok(mapping
        .item
        .is_some_and(|mapping| text(&row(mapping), "documentId") != doc_id(text(document, "pk"))))
}

/// Restores the pre-edit status after a failed edit, keeping the old tags.
async fn release_lease(document: &Row, lease: &Lease) {
    let released = release_with(
        document,
        lease,
        "SET #s = :restoreTo, updatedAt = :now REMOVE previousStatus",
        json!({ ":now": js::iso(now_ms()) }),
    );
    // The original failure is the one worth reporting; an unreleased lease
    // expires on its own.
    let _ = released.await;
}

/// Conditioned on the lease still being ours: a successor that took over an
/// expired lease is also UPDATING, so status alone would let us clobber it.
async fn release_with(
    document: &Row,
    lease: &Lease,
    update_expression: &str,
    mut values: Value,
) -> Result<()> {
    values[":restoreTo"] = lease.restore_to.as_str().into();
    values[":updating"] = UPDATING_STATUS.into();
    values[":heldSince"] = lease.held_since.as_str().into();
    dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(row_key(document)))
        .update_expression(update_expression)
        .condition_expression("#s = :updating AND updatedAt = :heldSince")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await?;

    Ok(())
}

/// Deleting or resetting a document does not wait for an edit lease, so a cleanup can
/// run mid-edit; the vectors this edit rewrote after it are removed here.
async fn remove_writes_after_delete(document_id: &str, chunk_items: &[Row]) -> Result<()> {
    let current = get_document(document_id, &env("TABLE_NAME"), true).await?;
    if current.is_some_and(|current| text(&current, "status") != "DELETING") {
        return Ok(());
    }

    let vector_keys: Vec<String> = chunk_items
        .iter()
        .map(|chunk| chunk_id(text(chunk, "sk")))
        .filter(|id| !id.is_empty())
        .collect();
    for keys in vector_keys.chunks(VECTOR_DELETE_BATCH) {
        aws::vectors()
            .delete_vectors()
            .vector_bucket_name(env("VECTOR_BUCKET_NAME"))
            .index_name(env("VECTOR_INDEX_NAME"))
            .set_keys(Some(keys.to_vec()))
            .send()
            .await?;
    }

    Ok(())
}

/// Puts every vector back to META's folder and tags, only while this edit still holds the
/// lease: once it expired, a newer edit owns the vectors.
async fn restore_vectors(document: &Row, lease: &Lease, chunk_items: &[Row]) -> Result<()> {
    let document_id = doc_id(text(document, "pk"));
    let current = get_document(&document_id, &env("TABLE_NAME"), true)
        .await?
        .unwrap_or_default();
    if text(&current, "status") == UPDATING_STATUS
        && text(&current, "updatedAt") == lease.held_since
    {
        rewrite_vectors(document, &stored_edit(document), chunk_items).await?;
    }

    Ok(())
}

/// Writes the edit to every vector; authors and file link come back from the row in case an
/// earlier rewrite trimmed them.
async fn rewrite_vectors(document: &Row, edit: &Edit, chunk_items: &[Row]) -> Result<usize> {
    let fields = DocumentFields {
        authors: document.get("authors"),
        folder: &edit.folder,
        source_key: Some(text(document, "sourceKey")),
        tags: Some(&edit.tags),
        title: edit.title.as_str(),
    };

    rewrite_document_vectors(
        chunk_items,
        &fields,
        &env("VECTOR_BUCKET_NAME"),
        &env("VECTOR_INDEX_NAME"),
    )
    .await
}

/// The document's current folder, tags and title, which an edit starts from.
pub fn stored_edit(document: &Row) -> Edit {
    Edit {
        folder: text(document, "folder").to_owned(),
        tags: document.get("tags").cloned().unwrap_or_default(),
        title: document.get("title").cloned().unwrap_or_default(),
    }
}

/// An UPDATING row whose lease has outlived the function's own timeout belongs to
/// a handler that died before releasing it, so it is safe to take over.
fn is_lease_expired(document: &Row) -> bool {
    text(document, "status") == UPDATING_STATUS
        && js::parse_date(text(document, "updatedAt"))
            .is_none_or(|held_since| now_ms() - held_since > LEASE_TTL_MS)
}

/// The file-name row keys of a move, or None when the folder stays.
fn move_keys(document: &Row, folder: &str) -> Option<MoveKeys> {
    let previous_folder = text(document, "folder");
    if folder == previous_folder {
        return None;
    }
    let key = |path: &str| {
        create_dedupe_key(
            text(document, "userId"),
            path,
            text(document, "filename"),
            text(document, "mimeType"),
        )
    };

    Some(MoveKeys {
        from: match some(document, "dedupeKey").and_then(Value::as_str) {
            Some(stored) => stored.to_owned(),
            None => key(previous_folder),
        },
        to: key(folder),
    })
}

fn name_taken(document: &Row, folder: &str) -> Value {
    let place = match folder.strip_suffix('/') {
        Some(path) => format!("in folder \"{path}\""),
        None => "at the top level".to_owned(),
    };

    json_response(
        409,
        json!({
            "error": format!("\"{}\" already exists {place}", text(document, "filename")),
            "code": "NAME_TAKEN",
        }),
    )
}

/// The folder, tags and title a validated PATCH body asks for, keeping the row's value for
/// any field it leaves out.
fn requested_edit(body: &Row, document: &Row) -> Edit {
    let mut edit = stored_edit(document);
    if let Some(Ok(folder)) = body.get("folder").map(|folder| parse_folder(Some(folder))) {
        edit.folder = folder;
    }
    if let Some(tags) = body.get("tags") {
        edit.tags = json!(normalize_tags(Some(tags)));
    }
    if let Some(title) = body.get("title").and_then(Value::as_str) {
        edit.title = js::trim(title).into();
    }

    edit
}

fn row_key(document: &Row) -> Value {
    json!({ "pk": document["pk"], "sk": document["sk"] })
}

/// Returns the body's fields, or a validation message for a bad edit body.
fn validate_body(body: &Value) -> Result<&Row, String> {
    let fields = body.as_object().ok_or("Request body must be an object")?;
    if !["tags", "folder", "title"]
        .iter()
        .any(|field| fields.contains_key(*field))
    {
        return Err("Title, tags or folder is required".to_owned());
    }
    let title = js::trim(text(fields, "title"));
    if fields.contains_key("title") && (title.is_empty() || js::len(title) > MAX_TITLE_LENGTH) {
        return Err(format!(
            "Title must be a non-empty string of {MAX_TITLE_LENGTH} characters or fewer"
        ));
    }
    if some(fields, "tags").is_some_and(|tags| !is_short_string_array(tags)) {
        return Err(
            "Tags must be an array of at most 20 strings, each 100 characters or fewer".to_owned(),
        );
    }
    parse_folder(fields.get("folder"))?;

    Ok(fields)
}

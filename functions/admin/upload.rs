use crate::{
    aws::{cancellation_reasons, credentials, dynamo, item, names, row},
    utils::{
        LATE_REPLACEMENT_GRACE_MS, MAX_METADATA_BYTES, MAX_TITLE_LENGTH, REPLACEMENT_TTL_MS,
        check_rate_limit, check_usage_limit, create_dedupe_key, delay_ms, doc_id, env,
        error_response, extract_user_id, float, get_document, get_documents_by_id,
        is_short_string_array, json_response, max_image_upload_bytes, max_storage_bytes,
        max_upload_bytes, metadata_bytes, now_ms, parse_body, random, record_usage, some, text,
    },
};
use anyhow::Result;
use aws_lc_rs::hmac::{self, HMAC_SHA256};
use aws_sdk_dynamodb::types::{Put, TransactWriteItem, Update};
use base64::{Engine, prelude::BASE64_STANDARD};
use cheapkb_logic::{
    Row, is_document_in_flight, is_owned_in_scope, js, normalize_tags, parse_folder,
};
use futures::future::try_join;
use serde_json::{Value, json};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};
use uuid::Uuid;

// Bounds GET /documents, which reads every document, and one account's share of
// the pipeline queue.
const MAX_DOCUMENTS: usize = 1000;
const MAX_IN_FLIGHT_DOCUMENTS: usize = 10;
// Uploads that lose the account's uploadSeq race recount and retry this many times.
const MAX_COMMIT_ATTEMPTS: u32 = 3;
// GSI2 can trail a commit, so the account row also lists commits this recent.
const RECENT_UPLOAD_WINDOW_MS: f64 = 30_000.0;
const COMMIT_RETRY_BACKOFF_MS: f64 = 50.0;
pub const ALLOWED_MIME_TYPES: [&str; 8] = [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
    "text/markdown",
    "text/plain",
];

enum Commit {
    /// Another upload moved uploadSeq, so the caps are counted again.
    Busy,
    Committed,
    /// The file is already being uploaded or processed.
    Conflict,
}

/// A validated upload on its way to being committed.
struct Upload<'a> {
    body: &'a Row,
    claim_content: Option<TransactWriteItem>,
    dedupe_key: String,
    /// The document this upload replaces.
    document: Option<Row>,
    document_id: String,
    filename: String,
    folder: String,
    mime_type: &'a str,
    now_ms: i64,
    /// Empty on a first upload, whose form carries no token.
    replacement_token: String,
    /// The folder the caller's key is limited to, or "".
    scope: &'a str,
    source_key: String,
    user_id: &'a str,
}

/// POST /upload: creates or reserves a document and returns a presigned S3 POST for its source.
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
            "UPLOAD",
            50.0,
            50.0,
        ),
        check_usage_limit(&user_id, &env("ACCOUNTS_TABLE_NAME")),
    )
    .await?;
    let Some(remaining) = remaining else {
        let mut response = error_response(429, "Rate limit exceeded. Try again later.");
        response["headers"]["X-RateLimit-Remaining"] = "0".into();
        return Ok(response);
    };
    if !has_allowance {
        return Ok(error_response(
            429,
            "Monthly usage allowance reached. Upgrade to continue.",
        ));
    }

    let body = match parse_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    let (body, folder) = match validate_body(&body) {
        Ok(valid) => valid,
        Err(message) => return Ok(error_response(400, &message)),
    };
    if !folder.starts_with(&scope) {
        return Ok(error_response(
            403,
            "This key cannot upload outside its folder",
        ));
    }

    let mut response = reserve_upload(&user_id, &scope, body, folder)
        .await
        .unwrap_or_else(|error| {
            eprintln!("Upload handler error: {error:#}");
            error_response(500, "An unexpected error occurred. Please try again.")
        });
    if response["statusCode"] == 200 {
        response["headers"]["X-RateLimit-Remaining"] = remaining.to_string().into();
    }

    Ok(response)
}

/// Returns the 429 response when the account is at its storage or in-flight cap, or at its
/// document cap for a new document. Used by commit_within_caps before each write.
async fn check_account_limits(
    upload: &Upload<'_>,
    storage_bytes: f64,
    recent_uploads: &Row,
) -> Result<Option<Value>> {
    // Bytes are counted when S3 accepts a file, so an account can pass the cap by
    // the uploads already in flight: at most MAX_IN_FLIGHT_DOCUMENTS of them.
    if storage_bytes >= max_storage_bytes() as f64 {
        return Ok(Some(error_response(
            429,
            "Storage limit reached. Delete documents to upload more.",
        )));
    }
    let now = now_ms();
    // Recent commits count as in flight at first; the sets merge them with what GSI2 already shows.
    let mut document_ids: HashSet<String> = recent_uploads.keys().cloned().collect();
    let mut in_flight_ids = document_ids.clone();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(env("TABLE_NAME"))
            .index_name("GSI2")
            .key_condition_expression("gsi2pk = :pk")
            .projection_expression("pk, #s, updatedAt, replacementExpiresAt")
            .set_expression_attribute_names(names([("#s", "status")]))
            .set_expression_attribute_values(item(
                json!({ ":pk": format!("USER#{}", upload.user_id) }),
            ))
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        for document in page.items.into_iter().flatten().map(row) {
            let document_id = doc_id(text(&document, "pk"));
            if is_document_in_flight(&document, now) {
                in_flight_ids.insert(document_id.clone());
            }
            document_ids.insert(document_id);
        }
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            break;
        }
    }

    if upload.document.is_none() && document_ids.len() >= MAX_DOCUMENTS {
        return Ok(Some(error_response(
            429,
            "Document limit reached. Delete documents to upload more.",
        )));
    }
    // A small file finishes in seconds, so before refusing, the recent commits are read strongly
    // and those that settled or were deleted stop counting.
    if in_flight_ids.len() >= MAX_IN_FLIGHT_DOCUMENTS && !recent_uploads.is_empty() {
        let recent_ids: Vec<&str> = recent_uploads.keys().map(String::as_str).collect();
        let rows = get_documents_by_id(&recent_ids, &env("TABLE_NAME")).await?;
        in_flight_ids.retain(|id| {
            !recent_uploads.contains_key(id)
                || rows
                    .get(id)
                    .is_some_and(|document| is_document_in_flight(document, now))
        });
    }
    if in_flight_ids.len() >= MAX_IN_FLIGHT_DOCUMENTS {
        return Ok(Some(processing_limit_response(
            "Too many documents processing. Try again when they finish.",
        )));
    }

    Ok(None)
}

/// Counts the account's documents and runs the write, which commits only while uploadSeq
/// still holds the value read before the count. Returns the refusal response, or None on commit.
async fn commit_within_caps(upload: &Upload<'_>) -> Result<Option<Value>> {
    // A commit between the count and the write moves uploadSeq, so concurrent uploads cannot both
    // pass the caps. Each commit also lands in recentUploads, which covers GSI2 replication lag.
    // Storage is read in the same consistent read, which bounds the overshoot (proofs/Proofs/UploadCaps.lean).
    for attempt in 0..MAX_COMMIT_ATTEMPTS {
        let account = dynamo()
            .get_item()
            .table_name(env("ACCOUNTS_TABLE_NAME"))
            .set_key(item(
                json!({ "pk": format!("ACCOUNT#{}", upload.user_id), "sk": "PROFILE" }),
            ))
            .projection_expression("uploadSeq, recentUploads, storageBytes")
            .consistent_read(true)
            .send()
            .await?
            .item
            .map(row)
            .unwrap_or_default();
        let now = now_ms();
        let mut recent_uploads: Row = account
            .get("recentUploads")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(_, at)| now as f64 - at.as_f64().unwrap_or(0.0) < RECENT_UPLOAD_WINDOW_MS)
            .map(|(id, at)| (id.clone(), at.clone()))
            .collect();
        let limited =
            check_account_limits(upload, float(&account, "storageBytes"), &recent_uploads).await?;
        if limited.is_some() {
            return Ok(limited);
        }

        recent_uploads.insert(upload.document_id.clone(), now.into());
        let seen_seq = float(&account, "uploadSeq");
        let account_update = TransactWriteItem::builder()
            .update(
                Update::builder()
                    .table_name(env("ACCOUNTS_TABLE_NAME"))
                    .set_key(item(
                        json!({ "pk": format!("ACCOUNT#{}", upload.user_id), "sk": "PROFILE" }),
                    ))
                    .update_expression("SET uploadSeq = :next, recentUploads = :recentUploads")
                    .condition_expression("attribute_not_exists(uploadSeq) OR uploadSeq = :seen")
                    .set_expression_attribute_values(item(json!({
                        ":next": js::number(seen_seq + 1.0),
                        ":recentUploads": recent_uploads,
                        ":seen": js::number(seen_seq),
                    })))
                    .build()?,
            )
            .build();
        let commit = match &upload.document {
            Some(document) => reserve_replacement(upload, document, account_update).await?,
            None => create_document(upload, account_update).await?,
        };
        match commit {
            Commit::Committed => return Ok(None),
            Commit::Conflict => {
                return Ok(Some(error_response(
                    409,
                    if upload.document.is_some() {
                        "Document is being processed"
                    } else {
                        "Document is being uploaded"
                    },
                )));
            }
            Commit::Busy if attempt + 1 < MAX_COMMIT_ATTEMPTS => {
                let wait = f64::from(attempt + 1) + random();
                delay_ms((wait * COMMIT_RETRY_BACKOFF_MS) as u64).await;
            }
            Commit::Busy => {}
        }
    }

    Ok(Some(processing_limit_response(
        "Too many uploads at once. Try again shortly.",
    )))
}

/// Writes the dedupe mapping, META row and account uploadSeq together.
async fn create_document(upload: &Upload<'_>, account_update: TransactWriteItem) -> Result<Commit> {
    let table_name = env("TABLE_NAME");
    let now = js::iso(upload.now_ms);
    let user_key = format!("USER#{}", upload.user_id);
    let mapping = json!({
        "pk": user_key,
        "sk": format!("DOCUMENT#{}", upload.dedupe_key),
        "documentId": upload.document_id,
        "createdAt": now,
    });
    let document = json!({
        "pk": format!("DOC#{}", upload.document_id),
        "sk": "META",
        "userId": upload.user_id,
        "folder": upload.folder,
        "filename": upload.filename,
        "dedupeKey": upload.dedupe_key,
        "title": title(upload.body, &upload.filename),
        "sourceKey": upload.source_key,
        "mimeType": upload.mime_type,
        "status": "UPLOADED",
        "tags": normalize_tags(upload.body.get("tags")),
        "authors": upload.body.get("authors"),
        "year": upload.body.get("year"),
        "contentSha256": upload.body.get("contentSha256"),
        "createdAt": now,
        "updatedAt": now,
        "gsi2pk": user_key,
        "gsi2sk": now,
    });
    let mut items = Vec::new();
    for new_row in [mapping, document] {
        items.push(
            TransactWriteItem::builder()
                .put(
                    Put::builder()
                        .table_name(&table_name)
                        .set_item(item(new_row))
                        .condition_expression("attribute_not_exists(pk)")
                        .build()?,
                )
                .build(),
        );
    }
    items.extend(upload.claim_content.clone());
    items.push(account_update);

    commit(items).await
}

/// Runs the transaction, whose last item is the account row.
async fn commit(items: Vec<TransactWriteItem>) -> Result<Commit> {
    let written = dynamo()
        .transact_write_items()
        .set_transact_items(Some(items))
        .send()
        .await
        .map_err(anyhow::Error::from);
    let Err(error) = written else {
        return Ok(Commit::Committed);
    };
    let Some(reasons) = cancellation_reasons(&error) else {
        return Err(error);
    };
    // Only a failed condition on a document item is a real conflict; a lost uploadSeq race,
    // a transaction conflict or a throttle is retried.
    let has_document_conflict = reasons.split_last().is_none_or(|(_, documents)| {
        documents
            .iter()
            .any(|reason| reason.code() == Some("ConditionalCheckFailed"))
    });

    Ok(if has_document_conflict {
        Commit::Conflict
    } else {
        Commit::Busy
    })
}

/// Claims an existing document for a re-upload and moves the account uploadSeq.
async fn reserve_replacement(
    upload: &Upload<'_>,
    document: &Row,
    account_update: TransactWriteItem,
) -> Result<Commit> {
    let mut values = json!({
        ":token": upload.replacement_token,
        ":expires": js::iso(upload.now_ms + REPLACEMENT_TTL_MS),
        ":previous": document["status"],
        ":filename": upload.filename,
        ":title": title(upload.body, &upload.filename),
        ":tags": normalize_tags(upload.body.get("tags")),
        ":authors": upload.body.get("authors"),
        ":year": upload.body.get("year"),
        ":sha": upload.body.get("contentSha256"),
        ":now": js::iso(upload.now_ms),
        ":userId": document["userId"],
        ":expected": document["status"],
        // A move since the name row was read gave the document another name.
        ":dedupeKey": upload.dedupe_key,
    });
    let in_scope = if upload.scope.is_empty() {
        ""
    } else {
        values[":scope"] = upload.scope.into();
        " AND (attribute_not_exists(movingTo) OR begins_with(movingTo, :scope))"
    };
    let reservation = TransactWriteItem::builder()
        .update(
            Update::builder()
                .table_name(env("TABLE_NAME"))
                .set_key(item(json!({ "pk": document["pk"], "sk": document["sk"] })))
                .update_expression("SET replacementToken = :token, replacementExpiresAt = :expires, replacementPreviousStatus = :previous, pendingFilename = :filename, pendingTitle = :title, pendingTags = :tags, pendingAuthors = :authors, pendingYear = :year, pendingContentSha256 = :sha, updatedAt = :now")
                .condition_expression(["userId = :userId AND #s = :expected AND (attribute_not_exists(replacementToken) OR replacementExpiresAt < :now) AND (attribute_not_exists(dedupeKey) OR dedupeKey = :dedupeKey)", in_scope].concat())
                .set_expression_attribute_names(names([("#s", "status")]))
                .set_expression_attribute_values(item(values))
                .build()?,
        )
        .build();
    let mut items = vec![reservation];
    items.extend(upload.claim_content.clone());
    items.push(account_update);

    commit(items).await
}

/// Commits the upload within the account's caps and signs the form that sends its file.
async fn reserve_upload(user_id: &str, scope: &str, body: &Row, folder: String) -> Result<Value> {
    let table_name = env("TABLE_NAME");
    let mime_type = text(body, "mimeType");
    let max_upload_bytes = if mime_type.starts_with("image/") {
        max_image_upload_bytes()
    } else {
        max_upload_bytes()
    };
    let filename = sanitize_filename(text(body, "filename"));
    let dedupe_key = create_dedupe_key(user_id, &folder, &filename, mime_type);
    let content_sha256 = text(body, "contentSha256");
    let read = async |sort_key: String| -> Result<Option<Row>> {
        let result = dynamo()
            .get_item()
            .table_name(&table_name)
            .set_key(item(
                json!({ "pk": format!("USER#{user_id}"), "sk": sort_key }),
            ))
            .consistent_read(true)
            .send()
            .await?;
        Ok(result.item.map(row))
    };
    let (mapping, content_claim) = try_join(read(format!("DOCUMENT#{dedupe_key}")), async {
        if content_sha256.is_empty() {
            return Ok(None);
        }
        read(format!("CONTENT#{content_sha256}")).await
    })
    .await?;

    let now_ms = now_ms();
    let mut document = None;
    let mut open_form = None;
    if let Some(mapping) = &mapping {
        document = get_document(text(mapping, "documentId"), &table_name, true).await?;
        let Some(document) = &document else {
            return Ok(error_response(409, "Document mapping is invalid"));
        };
        open_form = open_form_issued_at(document, body, &dedupe_key, &filename, now_ms);
        if open_form.is_none()
            && !matches!(text(document, "status"), "EMBEDDED" | "FAILED")
            && !is_abandoned(document, now_ms)
        {
            return Ok(error_response(409, "Document is being processed"));
        }
        // The new file would land where the document is going, which this key cannot reach.
        if !scope.is_empty() && !is_owned_in_scope(Some(document), user_id, scope) {
            return Ok(error_response(
                409,
                "Document is moving out of this key's folder",
            ));
        }
    }
    let document_id = match &mapping {
        Some(mapping) => text(mapping, "documentId").to_owned(),
        None => format!("doc_{}", Uuid::new_v4()),
    };
    // The same bytes under another name are refused, so they are stored and embedded once.
    let content_claim = content_claim.unwrap_or_default();
    let holder_id = text(&content_claim, "documentId");
    if !content_claim.is_empty() && holder_id != document_id {
        let holder = get_document(holder_id, &table_name, true).await?;
        if let Some(holder) = holder.filter(|holder| {
            text(holder, "userId") == user_id && holds_content(holder, content_sha256, now_ms)
        }) {
            return Ok(duplicate_response(&holder));
        }
    }
    // The claim commits with the document, and only over the claim read above, so
    // two uploads of the same bytes cannot both pass.
    let claim_content = if content_sha256.is_empty() {
        None
    } else {
        Some(
            TransactWriteItem::builder()
                .put(
                    Put::builder()
                        .table_name(&table_name)
                        .set_item(item(json!({
                            "pk": format!("USER#{user_id}"),
                            "sk": format!("CONTENT#{content_sha256}"),
                            "documentId": document_id,
                            "claimedAt": js::iso(now_ms),
                        })))
                        .condition_expression("attribute_not_exists(pk) OR claimedAt = :seen")
                        .set_expression_attribute_values(item(
                            json!({ ":seen": text(&content_claim, "claimedAt") }),
                        ))
                        .build()?,
                )
                .build(),
        )
    };
    let source_key = match &document {
        Some(document) => text(document, "sourceKey").to_owned(),
        None => format!("raw/{document_id}/{filename}"),
    };
    let replacement_token = match &document {
        Some(document) if open_form.is_some() => text(document, "replacementToken").to_owned(),
        Some(_) => Uuid::new_v4().to_string(),
        None => String::new(),
    };
    let upload = Upload {
        body,
        claim_content,
        dedupe_key,
        document,
        document_id,
        filename,
        folder,
        mime_type,
        now_ms: open_form.unwrap_or(now_ms),
        replacement_token,
        scope,
        source_key,
        user_id,
    };
    // An open form already holds its place in the caps, so signing it again commits nothing.
    if open_form.is_none()
        && let Some(refusal) = commit_within_caps(&upload).await?
    {
        return Ok(refusal);
    }

    // A replacement keeps its first upload's time, which is where lists keep showing it.
    let created_at = upload
        .document
        .as_ref()
        .and_then(|document| some(document, "createdAt"))
        .cloned()
        .unwrap_or_else(|| json!(js::iso(upload.now_ms)));
    let form = sign_form(&upload, max_upload_bytes)?;
    record_usage(user_id, &env("ACCOUNTS_TABLE_NAME"), "upload", 1.0, None).await?;

    Ok(json_response(
        200,
        json!({
            "documentId": upload.document_id,
            "createdAt": created_at,
            "uploadUrl": upload_url()?,
            "uploadFields": form,
            "sourceKey": upload.source_key,
            "maxUploadBytes": max_upload_bytes,
            "reused": upload.document.is_some(),
        }),
    ))
}

fn duplicate_response(holder: &Row) -> Value {
    let folder = text(holder, "folder");
    let name = some(holder, "title")
        .and_then(Value::as_str)
        .unwrap_or(text(holder, "filename"));
    let place = match folder.strip_suffix('/') {
        Some(path) => format!("in folder \"{path}\""),
        None => "at the top level".to_owned(),
    };

    json_response(
        409,
        json!({
            "error": format!("This file is already stored as \"{name}\" {place}"),
            "code": "DUPLICATE_CONTENT",
            "documentId": doc_id(text(holder, "pk")),
            "folder": folder,
        }),
    )
}

/// The title the caller sent, or None when it is missing or blank.
fn given_title(body: &Row) -> Option<&Value> {
    body.get("title")
        .filter(|title| !js::trim(title.as_str().unwrap_or("")).is_empty())
}

/// Whether a document still stands for these bytes: as its file, a first upload that can
/// still land, or a replacement that can. A claim whose document moved on is stale.
fn holds_content(document: &Row, content_sha256: &str, now_ms: i64) -> bool {
    let status = text(document, "status");
    if status == "DELETING" {
        return false;
    }
    // An upload form that expired unused left nothing stored.
    if text(document, "contentSha256") == content_sha256 {
        return status != "UPLOADED" || is_document_in_flight(document, now_ms);
    }

    text(document, "pendingContentSha256") == content_sha256
        && js::parse_date(text(document, "replacementExpiresAt"))
            .is_some_and(|expires_at| expires_at + LATE_REPLACEMENT_GRACE_MS > now_ms)
}

/// Whether a first upload's form expired long enough ago that a slow POST has landed too, so
/// another upload can take the name over.
fn is_abandoned(document: &Row, now_ms: i64) -> bool {
    text(document, "status") == "UPLOADED"
        && !is_document_in_flight(document, now_ms)
        && js::parse_date(text(document, "updatedAt")).is_some_and(|updated_at| {
            now_ms - updated_at > REPLACEMENT_TTL_MS + LATE_REPLACEMENT_GRACE_MS
        })
}

/// When the form of an upload still under way was issued, if this request sends the same bytes
/// and details, such as a retry after a dropped connection. Both files landing counts once.
fn open_form_issued_at(
    document: &Row,
    body: &Row,
    dedupe_key: &str,
    filename: &str,
    now_ms: i64,
) -> Option<i64> {
    let (keys, issued_at) = if !text(document, "replacementToken").is_empty() {
        (
            [
                "pendingContentSha256",
                "pendingTitle",
                "pendingTags",
                "pendingAuthors",
                "pendingYear",
            ],
            js::parse_date(text(document, "replacementExpiresAt"))? - REPLACEMENT_TTL_MS,
        )
    } else if text(document, "status") == "UPLOADED" {
        (
            ["contentSha256", "title", "tags", "authors", "year"],
            js::parse_date(text(document, "updatedAt"))?,
        )
    } else {
        return None;
    };
    let sent = [
        body.get("contentSha256").cloned().unwrap_or_default(),
        title(body, filename),
        json!(normalize_tags(body.get("tags"))),
        body.get("authors").cloned().unwrap_or_default(),
        body.get("year").cloned().unwrap_or_default(),
    ];
    let is_same = keys
        .iter()
        .zip(&sent)
        .all(|(key, value)| document.get(*key).unwrap_or(&Value::Null) == value);

    (is_same
        && !text(body, "contentSha256").is_empty()
        && text(document, "status") != "DELETING"
        && ["", dedupe_key].contains(&text(document, "dedupeKey"))
        && now_ms < issued_at + REPLACEMENT_TTL_MS)
        .then_some(issued_at)
}

/// DocumentsCard's bulk sync waits and retries on this code.
fn processing_limit_response(message: &str) -> Value {
    json_response(429, json!({ "error": message, "code": "PROCESSING_LIMIT" }))
}

/// Feeds the S3 key and the dedupe key. Unicode letters, marks and digits are kept so
/// distinct non-ASCII names stay distinct; an ASCII name maps exactly as before.
fn sanitize_filename(filename: &str) -> String {
    js::trim(filename)
        .nfc()
        .map(|char| {
            let is_kept = matches!(char, '.' | '_' | '-')
                || matches!(
                    char.general_category_group(),
                    GeneralCategoryGroup::Letter
                        | GeneralCategoryGroup::Mark
                        | GeneralCategoryGroup::Number
                );
            if is_kept { char } else { '_' }
        })
        .collect()
}

/// Signs the S3 POST policy for the file and returns the form's fields. The Rust SDK has no
/// presigned POST, so this follows AWS's Signature Version 4 steps for browser uploads.
fn sign_form(upload: &Upload<'_>, max_upload_bytes: i64) -> Result<Row> {
    let credentials = credentials()?;
    let region = env("AWS_REGION");
    let now = now_ms();
    let signing_date = js::iso(now)[..19].replace(['-', ':'], "") + "Z";
    let short_date = &signing_date[..8];
    // The form expires within REPLACEMENT_TTL_MS of the committed updatedAt (or
    // replacementExpiresAt), so it never outlives the window the caps count it in.
    let expires_in = ((upload.now_ms + REPLACEMENT_TTL_MS - now).div_euclid(1000) - 1).max(1);
    let expires_at = js::iso(now + expires_in * 1000)[..19].to_owned() + "Z";

    let mut fields = Row::new();
    let mut conditions = vec![
        json!(["content-length-range", 1, max_upload_bytes]),
        json!(["eq", "$Content-Type", upload.mime_type]),
    ];
    fields.insert("Content-Type".to_owned(), upload.mime_type.into());
    let token = &upload.replacement_token;
    if !token.is_empty() {
        fields.insert("x-amz-meta-upload-token".to_owned(), token.as_str().into());
        conditions.push(json!(["eq", "$x-amz-meta-upload-token", token]));
    }
    // S3 refuses bytes whose SHA-256 differs, so the stored hash is the file's own.
    let content_sha256 = text(upload.body, "contentSha256");
    if !content_sha256.is_empty() {
        let checksum = BASE64_STANDARD.encode(hex::decode(content_sha256)?);
        conditions.push(json!(["eq", "$x-amz-checksum-algorithm", "SHA256"]));
        conditions.push(json!(["eq", "$x-amz-checksum-sha256", checksum]));
        fields.insert("x-amz-checksum-algorithm".to_owned(), "SHA256".into());
        fields.insert("x-amz-checksum-sha256".to_owned(), checksum.into());
    }
    let credential = format!(
        "{}/{short_date}/{region}/s3/aws4_request",
        credentials.access_key_id()
    );
    fields.insert("bucket".to_owned(), env("STORAGE_BUCKET_NAME").into());
    fields.insert("X-Amz-Algorithm".to_owned(), "AWS4-HMAC-SHA256".into());
    fields.insert("X-Amz-Credential".to_owned(), credential.into());
    fields.insert("X-Amz-Date".to_owned(), signing_date.as_str().into());
    if let Some(token) = credentials.session_token() {
        fields.insert("X-Amz-Security-Token".to_owned(), token.into());
    }
    fields.insert("key".to_owned(), upload.source_key.as_str().into());
    conditions.extend(fields.iter().map(|(key, value)| json!({ key: value })));

    let policy = BASE64_STANDARD.encode(js::stringify(
        &json!({ "expiration": expires_at, "conditions": conditions }),
    ));
    let mut key = format!("AWS4{}", credentials.secret_access_key()).into_bytes();
    for part in [short_date, &region, "s3", "aws4_request", &policy] {
        let signed = hmac::sign(&hmac::Key::new(HMAC_SHA256, &key), part.as_bytes());
        key = signed.as_ref().to_vec();
    }
    fields.insert("Policy".to_owned(), policy.into());
    fields.insert("X-Amz-Signature".to_owned(), hex::encode(key).into());

    Ok(fields)
}

/// The title to store: a missing or blank one falls back to the filename.
fn title(body: &Row, filename: &str) -> Value {
    given_title(body).cloned().unwrap_or(filename.into())
}

/// Where the browser posts the form.
fn upload_url() -> Result<String> {
    let bucket = env("STORAGE_BUCKET_NAME");

    Ok(match std::env::var("AWS_ENDPOINT_URL") {
        Ok(endpoint) => format!("{}/{bucket}", endpoint.trim_end_matches('/')),
        Err(_) => format!("https://{bucket}.s3.{}.amazonaws.com/", env("AWS_REGION")),
    })
}

/// Returns the body's fields and its folder in stored form, or a message for a bad upload body.
fn validate_body(body: &Value) -> Result<(&Row, String), String> {
    let body = body.as_object().ok_or("Request body must be an object")?;
    let filename = text(body, "filename");
    if js::trim(filename).is_empty() {
        return Err("Filename is required".to_owned());
    }
    // NFC can lengthen a name, so the bound holds after normalizing to keep the S3 key short.
    if filename.nfc().map(char::len_utf16).sum::<usize>() > 255 {
        return Err("Filename must be 255 characters or fewer".to_owned());
    }
    if !ALLOWED_MIME_TYPES.contains(&text(body, "mimeType")) {
        return Err(format!(
            "MIME type must be one of: {}",
            ALLOWED_MIME_TYPES.join(", ")
        ));
    }
    if let Some(title) = body.get("title") {
        let title = title.as_str().ok_or("Title must be a string")?;
        if js::len(title) > MAX_TITLE_LENGTH {
            return Err(format!(
                "Title must be {MAX_TITLE_LENGTH} characters or fewer"
            ));
        }
    }
    for (field, name) in [("tags", "Tags"), ("authors", "Authors")] {
        if body
            .get(field)
            .is_some_and(|value| !is_short_string_array(value))
        {
            return Err(format!(
                "{name} must be an array of at most 20 strings, each 100 characters or fewer"
            ));
        }
    }
    if body.get("year").is_some_and(|year| {
        !year
            .as_i64()
            .is_some_and(|year| (1000..=9999).contains(&year))
    }) {
        return Err("Year must be an integer from 1000 to 9999".to_owned());
    }
    let folder = parse_folder(body.get("folder"))?;
    let is_sha256 = |value: &Value| {
        value.as_str().is_some_and(|sha| {
            sha.len() == 64
                && sha
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
    };
    if body
        .get("contentSha256")
        .is_some_and(|value| !is_sha256(value))
    {
        return Err(
            "contentSha256 must be the file's SHA-256 as 64 lowercase hex characters".to_owned(),
        );
    }
    // A missing or blank title falls back to the filename, so that is what gets stored.
    let title = given_title(body).or(body.get("filename"));
    if metadata_bytes(title, body.get("tags"), body.get("authors")) > MAX_METADATA_BYTES {
        return Err(format!(
            "Title, tags and authors together must be {MAX_METADATA_BYTES} bytes or fewer"
        ));
    }

    Ok((body, folder))
}

use crate::{
    aws::{dynamo, item, names, row},
    utils::{
        doc_id, env, error_response, extract_user_id, get_documents_by_id, json_response, now_ms,
        object, or_null, some, text,
    },
};
use anyhow::{Result, anyhow};
use base64::{
    Engine,
    prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD},
};
use cheapkb_logic::{Row, is_document_in_flight, is_owned_in_scope, js, parse_folder};
use flate2::{Compression, write::GzEncoder};
use futures::future::try_join;
use icu_collator::{Collator, options::CollatorOptions};
use serde_json::{Value, json};
use std::{collections::HashMap, io::Write};
use unicode_normalization::UnicodeNormalization;

// An account holds at most 1,000 documents, so one page never needs more.
const MAX_PAGE: usize = 1000;
// Rows a folder key's page checks at once at least, so a tiny page never checks one by one.
const MIN_CHECK_ROWS: usize = 25;
const GZIP_MIN_BYTES: usize = 2048;
// MCP calls this handler as "ANY /mcp" and reads the body as JSON, so only these compress.
const GZIP_ROUTES: [&str; 2] = ["GET /documents", "GET /folders"];
// Every row field this file and is_document_in_flight read; a field left out here reads as missing.
const ROW_FIELDS: &str = "pk, gsi2sk, userId, folder, movingTo, filename, title, #status, lastError, retryCount, failedStep, mimeType, tags, authors, #year, createdAt, updatedAt, replacementExpiresAt, countedBytes, chunkCount";

#[derive(Default)]
struct FolderCounts {
    count: usize,
    failed: usize,
    files: usize,
    indexed: usize,
}

/// Which of the caller's documents a request covers.
struct Listing<'a> {
    folder: &'a str,
    /// Folded text the title or file name must hold, or "" for any.
    name: &'a str,
    scope: &'a str,
    tag: &'a str,
    user_id: &'a str,
}

/// GET /documents lists documents newest first (?folder=, ?name=, ?tag=, ?limit= with ?cursor=,
/// ?since= adding folder counts); GET /folders gives the counts alone, so the tree draws first.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let query = &event["queryStringParameters"];
    let folder = match parse_folder(query.get("folder")) {
        Ok(folder) => folder,
        Err(message) => return Ok(error_response(400, &message)),
    };
    if !folder.starts_with(&scope) {
        return Ok(error_response(
            403,
            "This key cannot list outside its folder",
        ));
    }
    // The folder counts cover every document, so only the list itself takes a name or a tag.
    let is_folders = event["routeKey"] == "GET /folders";
    let name = query["name"].as_str().filter(|_| !is_folders);
    let tag = query["tag"].as_str().filter(|_| !is_folders);
    let listing = Listing {
        folder: &folder,
        name: &fold(name.unwrap_or("")),
        scope: &scope,
        tag: tag.unwrap_or(""),
        user_id: &user_id,
    };
    let is_filtered = !listing.name.is_empty() || !listing.tag.is_empty();

    if is_folders {
        let (documents, markers) =
            try_join(list_documents(&listing), list_markers(&user_id, &folder)).await?;
        let summaries = summarize(&documents, &markers, &folder)?;
        return list_response(&event, json!({ "folders": summaries }));
    }

    let limit = match query["limit"].as_str().map(parse_limit) {
        Some(None) => {
            return Ok(error_response(
                400,
                &format!("limit must be 1 to {MAX_PAGE}"),
            ));
        }
        limit => limit.flatten(),
    };
    let cursor = match query["cursor"].as_str().map(parse_cursor) {
        Some(None) => return Ok(error_response(400, "cursor is not valid")),
        cursor => cursor.flatten(),
    };
    // Rewritten in the stored form, since the times below compare as text.
    let since = match query["since"].as_str() {
        Some(since) if js::len(since) > 64 => None,
        Some(since) => js::parse_date(since).map(js::iso).map(Some),
        None => Some(None),
    };
    let Some(since) = since else {
        return Ok(error_response(400, "since must be an ISO time"));
    };
    if since.is_some() && is_filtered {
        return Ok(error_response(400, "since does not take a name or a tag"));
    }

    let now = now_ms();
    if let Some(limit) = limit {
        let (documents, cursor) = page_documents(&listing, limit, cursor).await?;
        return list_response(
            &event,
            json!({
                "count": documents.len(),
                "cursor": cursor,
                "documents": to_documents(documents.iter(), now),
            }),
        );
    }

    let (documents, markers) =
        try_join(list_documents(&listing), list_markers(&user_id, &folder)).await?;
    if let Some(since) = since {
        // A refresh also gets the folder counts from the same read, so a poll is one request.
        let changed: Vec<&Row> = documents
            .iter()
            .filter(|document| uploaded_at(document) >= since.as_str())
            .collect();
        return list_response(
            &event,
            json!({
                "count": changed.len(),
                "documents": to_documents(changed.iter().copied(), now),
                "folders": markers,
                "summaries": summarize(&documents, &markers, &folder)?,
            }),
        );
    }

    list_response(
        &event,
        json!({
            "count": documents.len(),
            "documents": to_documents(documents.iter(), now),
            "folders": if is_filtered { Vec::new() } else { markers },
        }),
    )
}

/// Keeps rows a folder key may see, rechecked against the table in the index's order.
async fn check_scope(rows: Vec<Row>, listing: &Listing<'_>) -> Result<Vec<Row>> {
    if listing.scope.is_empty() {
        return Ok(rows);
    }
    let ids: Vec<String> = rows
        .iter()
        .map(|document| doc_id(text(document, "pk")))
        .collect();
    let id_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut checked = get_documents_by_id(&id_refs, &env("TABLE_NAME")).await?;

    Ok(ids
        .iter()
        .filter_map(|id| checked.remove(id))
        .filter(|document| is_owned_in_scope(Some(document), listing.user_id, listing.scope))
        .filter(|document| is_listed(document, listing))
        .collect())
}

/// Every document the listing covers, newest first. The index lags a move, so a folder key
/// checks each row it would show against the table.
async fn list_documents(listing: &Listing<'_>) -> Result<Vec<Row>> {
    let mut rows = Vec::new();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(env("TABLE_NAME"))
            .index_name("GSI2")
            .key_condition_expression("gsi2pk = :pk")
            .set_expression_attribute_names(names([("#status", "status"), ("#year", "year")]))
            .set_expression_attribute_values(item(
                json!({ ":pk": format!("USER#{}", listing.user_id) }),
            ))
            .projection_expression(ROW_FIELDS)
            .scan_index_forward(false)
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        rows.extend(
            page.items
                .into_iter()
                .flatten()
                .map(row)
                .filter(|document| is_listed(document, listing)),
        );
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return check_scope(rows, listing).await;
        }
    }
}

/// The empty-folder markers POST /folders made, at or under the prefix.
pub async fn list_markers(user_id: &str, folder: &str) -> Result<Vec<String>> {
    let mut markers = Vec::new();
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(env("TABLE_NAME"))
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("USER#{user_id}"),
                ":prefix": format!("FOLDER#{folder}"),
            })))
            .projection_expression("sk")
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        markers.extend(
            page.items
                .into_iter()
                .flatten()
                .map(row)
                .map(|marker| text(&marker, "sk").replacen("FOLDER#", "", 1)),
        );
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return Ok(markers);
        }
    }
}

/// Up to limit documents the listing covers, newest first, after the cursor. A full page returns
/// a cursor to the next one, built from the last document shown: new uploads never shift it, and
/// it never names a document that left a key's folder.
async fn page_documents(
    listing: &Listing<'_>,
    limit: usize,
    cursor: Option<(String, String)>,
) -> Result<(Vec<Row>, Option<String>)> {
    let mut rows: Vec<Row> = Vec::new();
    let mut last_key = cursor.and_then(|(at, id)| {
        item(json!({
            "gsi2pk": format!("USER#{}", listing.user_id),
            "gsi2sk": at,
            "pk": format!("DOC#{id}"),
            "sk": "META",
        }))
    });
    loop {
        // A filter applies after reading, so it reads whole pages instead of limit rows.
        let is_unfiltered =
            listing.folder.is_empty() && listing.name.is_empty() && listing.tag.is_empty();
        let page_limit = is_unfiltered.then(|| (limit - rows.len()) as i32);
        let page = dynamo()
            .query()
            .table_name(env("TABLE_NAME"))
            .index_name("GSI2")
            .key_condition_expression("gsi2pk = :pk")
            .set_expression_attribute_names(names([("#status", "status"), ("#year", "year")]))
            .set_expression_attribute_values(item(
                json!({ ":pk": format!("USER#{}", listing.user_id) }),
            ))
            .projection_expression(ROW_FIELDS)
            .scan_index_forward(false)
            .set_exclusive_start_key(last_key)
            .set_limit(page_limit)
            .send()
            .await?;
        let mut found: Vec<Row> = page
            .items
            .into_iter()
            .flatten()
            .map(row)
            .filter(|document| is_listed(document, listing))
            .collect();
        // Rows the check drops are made up from the next batch, so a full page stays full.
        while rows.len() < limit && !found.is_empty() {
            let rest = found.split_off(found.len().min(limit.max(MIN_CHECK_ROWS)));
            rows.extend(check_scope(found, listing).await?);
            found = rest;
        }
        rows.truncate(limit);
        last_key = page.last_evaluated_key;
        if last_key.is_none() || rows.len() == limit {
            break;
        }
    }
    let next = rows.last().filter(|_| rows.len() == limit).map(|last| {
        BASE64_URL_SAFE_NO_PAD.encode(js::stringify(
            &json!({ "at": uploaded_at(last), "id": doc_id(text(last, "pk")) }),
        ))
    });

    Ok((rows, next))
}

/// Whether the client takes gzip; gzip;q=0 refuses it.
fn accepts_gzip(accept_encoding: &str) -> bool {
    accept_encoding.split(',').any(|coding| {
        let mut parts = coding.split(';').map(|part| js::trim(part).to_lowercase());
        let name = parts.next().unwrap_or_default();
        let quality = parts.next().unwrap_or_default();
        let is_refused = quality.strip_prefix("q=0").is_some_and(|rest| {
            rest.is_empty()
                || rest
                    .strip_prefix('.')
                    .is_some_and(|digits| digits.bytes().all(|digit| digit == b'0'))
        });

        name == "gzip" && !is_refused
    })
}

/// Text as a name search compares it: a Mac sends an accent as its own character.
fn fold(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase()
}

/// Whether a document sits under the folder and carries the name and the tag asked for.
fn is_listed(document: &Row, listing: &Listing) -> bool {
    let has_name = listing.name.is_empty()
        || ["title", "filename"]
            .iter()
            .any(|field| fold(text(document, field)).contains(listing.name));
    let has_tag = listing.tag.is_empty()
        || some(document, "tags")
            .and_then(Value::as_array)
            .is_some_and(|tags| tags.iter().any(|tag| tag == listing.tag));

    has_name && has_tag && text(document, "folder").starts_with(listing.folder)
}

/// A JSON response, gzipped when large because API Gateway HTTP APIs never compress.
fn list_response(event: &Value, body: Value) -> Result<Value> {
    let response = json_response(200, body);
    let body = response["body"].as_str().unwrap_or("");
    let route = event["routeKey"].as_str().unwrap_or("");
    let accept_encoding = event["headers"]["accept-encoding"].as_str().unwrap_or("");
    if !GZIP_ROUTES.contains(&route)
        || !accepts_gzip(accept_encoding)
        || body.len() <= GZIP_MIN_BYTES
    {
        return Ok(response);
    }

    // Level 1: higher levels cost more Lambda time than the smaller body saves.
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(1));
    encoder.write_all(body.as_bytes())?;

    Ok(json!({
        "statusCode": 200,
        "headers": {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "Vary": "Accept-Encoding",
        },
        "body": BASE64_STANDARD.encode(encoder.finish()?),
        "isBase64Encoded": true,
    }))
}

/// The time and document id of a cursor a page returned, or None when it is not one.
fn parse_cursor(value: &str) -> Option<(String, String)> {
    let cursor = js::parse(
        &String::from_utf8(
            BASE64_URL_SAFE_NO_PAD
                .decode(value.trim_end_matches('='))
                .ok()?,
        )
        .ok()?,
    )
    .ok()?;
    let (at, id) = (cursor["at"].as_str()?, cursor["id"].as_str()?);
    let is_id = (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));

    (js::len(at) <= 64 && is_id).then(|| (at.to_owned(), id.to_owned()))
}

/// The page size, or None when it is not 1 to MAX_PAGE.
fn parse_limit(value: &str) -> Option<usize> {
    value
        .bytes()
        .all(|byte| byte.is_ascii_digit())
        .then(|| value.parse().ok())
        .flatten()
        .filter(|limit| (1..=MAX_PAGE).contains(limit))
}

/// Every folder at or under the prefix with what sits in it and under it, the prefix included.
/// A document being deleted counts nowhere, and a running move counts as done, as the app shows.
fn summarize(rows: &[Row], markers: &[String], folder: &str) -> Result<Vec<Value>> {
    let mut by_path: HashMap<String, FolderCounts> = HashMap::new();
    by_path.entry(folder.to_owned()).or_default();
    for marker in markers {
        for path in with_ancestors(marker, folder) {
            by_path.entry(path.to_owned()).or_default();
        }
    }
    for document in rows {
        let placed = some(document, "movingTo")
            .and_then(Value::as_str)
            .unwrap_or(text(document, "folder"));
        let status = text(document, "status");
        if status == "DELETING" || !placed.starts_with(folder) {
            continue;
        }
        by_path.entry(placed.to_owned()).or_default().files += 1;
        for path in with_ancestors(placed, folder) {
            let counts = by_path.entry(path.to_owned()).or_default();
            counts.count += 1;
            counts.indexed += usize::from(status == "EMBEDDED");
            counts.failed += usize::from(status == "FAILED");
        }
    }

    let collator = Collator::try_new(Default::default(), CollatorOptions::default())
        .map_err(|error| anyhow!("{error}"))?;
    let mut summaries: Vec<(String, FolderCounts)> = by_path.into_iter().collect();
    summaries.sort_by(|(left, _), (right, _)| {
        collator.compare(left, right).then_with(|| left.cmp(right))
    });

    Ok(summaries
        .into_iter()
        .map(|(path, counts)| {
            json!({
                "count": counts.count,
                "failed": counts.failed,
                "files": counts.files,
                "indexed": counts.indexed,
                "path": path,
            })
        })
        .collect())
}

fn to_documents<'a>(rows: impl Iterator<Item = &'a Row>, now_ms: i64) -> Vec<Value> {
    rows.map(|row| {
        object([
            ("documentId", Some(doc_id(text(row, "pk")).into())),
            ("filename", row.get("filename").cloned()),
            ("folder", Some(text(row, "folder").into())),
            ("movingTo", or_null(row, "movingTo")),
            ("title", row.get("title").cloned()),
            ("status", row.get("status").cloned()),
            ("userId", row.get("userId").cloned()),
            ("lastError", or_null(row, "lastError")),
            (
                "retryCount",
                Some(some(row, "retryCount").cloned().unwrap_or(0.into())),
            ),
            ("failedStep", or_null(row, "failedStep")),
            ("mimeType", row.get("mimeType").cloned()),
            ("tags", or_null(row, "tags")),
            ("authors", or_null(row, "authors")),
            ("year", or_null(row, "year")),
            ("createdAt", row.get("createdAt").cloned()),
            ("updatedAt", row.get("updatedAt").cloned()),
            ("inFlight", Some(is_document_in_flight(row, now_ms).into())),
            ("sizeBytes", or_null(row, "countedBytes")),
            ("chunkCount", or_null(row, "chunkCount")),
        ])
    })
    .collect()
}

/// The index's sort key, the time the document was uploaded with.
fn uploaded_at(document: &Row) -> &str {
    some(document, "gsi2sk")
        .and_then(Value::as_str)
        .unwrap_or(text(document, "createdAt"))
}

/// A path and every folder above it down to the prefix: "a/", "a/b/" for "a/b/" under "".
fn with_ancestors<'a>(path: &'a str, prefix: &'a str) -> Vec<&'a str> {
    let ancestors = path
        .match_indices('/')
        .map(|(at, _)| &path[..=at])
        .filter(|ancestor| ancestor.starts_with(prefix) && *ancestor != prefix);

    std::iter::once(prefix).chain(ancestors).collect()
}

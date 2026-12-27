use crate::{
    aws,
    utils::{
        chunk_id, doc_id, env, error_response, extract_user_id, get_document, has_parsed_text,
        json_response, list_document_chunk_items, now_ms, object, or_null, some, text,
    },
};
use anyhow::Result;
use aws_sdk_s3::{operation::get_object::GetObjectError, presigning::PresigningConfig};
use cheapkb_logic::{is_owned_in_scope, js};
use futures::future::try_join3;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, UNIX_EPOCH};

// Links are signed at the start of a 5-minute window, so reopening a file in that window
// gets the same URL and the browser's cached copy; each link lives 5 to 10 minutes.
const FILE_URL_WINDOW_SECONDS: u64 = 300;
const DOCX_MIME_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// The upload's allowed types, which the browser renders as themselves. Files stored before
// that list, HTML included, read as plain text.
const INLINE_MIME_TYPES: [&str; 7] = [
    "application/pdf",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
    "text/markdown",
    "text/plain",
];
const DEFAULT_TEXT_LIMIT_CHARS: usize = 100_000;
const MAX_TEXT_LIMIT_CHARS: usize = 1_000_000;
const MAX_SAFE_INTEGER: usize = 9_007_199_254_740_991;

#[derive(Deserialize)]
struct StoredPage {
    #[serde(default)]
    text: Value,
}

#[derive(Deserialize)]
struct StoredPages {
    #[serde(default)]
    pages: Vec<StoredPage>,
}

/// GET /documents/{id}: returns one owned document and its chunk statuses; with ?file=1,
/// also a short-lived link to its stored file, and for a Word file to its Markdown, for the web preview.
/// With ?chunks=0 it leaves the chunk rows unread and takes chunkCount from the document row.
/// With ?text=formatted or ?text=raw (and ?offset= and ?limit= character counts), returns that slice
/// of the text the parse stage stored instead: formatted keeps its Markdown and page breaks, raw is
/// the file's own stored text exactly, except for a Word file, whose Markdown renders down to plain
/// words. Slices page with offsetChars and nextOffsetChars, so a long
/// document takes several reads and no response is unbounded.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let document_id = event["pathParameters"]["id"].as_str().unwrap_or("");
    if document_id.is_empty() {
        return Ok(error_response(400, "Document ID is required"));
    }

    let query = &event["queryStringParameters"];
    let text_format = query["text"].as_str();
    let offset = parse_char_count(query["offset"].as_str(), 0);
    let limit = parse_char_count(query["limit"].as_str(), DEFAULT_TEXT_LIMIT_CHARS)
        .filter(|limit| (1..=MAX_TEXT_LIMIT_CHARS).contains(limit));
    let text_request = match (text_format, offset, limit) {
        (None, _, _) => None,
        (Some(format @ ("formatted" | "raw")), Some(offset), Some(limit)) => {
            Some((format, offset, limit))
        }
        _ => {
            return Ok(error_response(
                400,
                "text must be formatted or raw, offset a non-negative integer, limit 1 to 1000000",
            ));
        }
    };

    // A folder key reads strongly, so a document just moved out of its folder stays hidden.
    let table_name = env("TABLE_NAME");
    let document = get_document(document_id, &table_name, !scope.is_empty()).await?;
    let Some(document) =
        document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))
    else {
        return Ok(error_response(404, "Document not found"));
    };

    let mime_type = text(&document, "mimeType");
    let status = text(&document, "status");
    // An edit holds the status for seconds and leaves the stored text alone.
    let settled = if status == "UPDATING" {
        text(&document, "previousStatus")
    } else {
        status
    };
    let is_parsed = has_parsed_text(settled, text(&document, "failedStep"));

    if let Some((format, offset, limit)) = text_request {
        let is_image = mime_type.starts_with("image/");
        let formatted = if is_image || !is_parsed {
            String::new()
        } else {
            read_parsed_text(document_id).await?
        };
        if formatted.is_empty() {
            return Ok(error_response(
                409,
                if is_image {
                    "Images have no text to retrieve"
                } else {
                    "Document text is not available yet"
                },
            ));
        }
        // A folder key rechecked after the read, so a document moved out while its pages
        // loaded does not deliver text the key can no longer reach.
        if !scope.is_empty() {
            let current = get_document(document_id, &table_name, true).await?;
            if !is_owned_in_scope(current.as_ref(), &user_id, &scope) {
                return Ok(error_response(
                    409,
                    "Document moved out of the folder while its text was being read",
                ));
            }
        }
        let full_text = if format == "raw" && mime_type == DOCX_MIME_TYPE {
            to_plain_text(&formatted)
        } else {
            formatted
        };
        let (slice, start, total) = slice_text(&full_text, offset, limit);
        let returned = js::len(slice);
        let end = start + returned;

        return Ok(json_response(
            200,
            object([
                ("documentId", Some(doc_id(text(&document, "pk")).into())),
                ("title", document.get("title").cloned()),
                ("mimeType", document.get("mimeType").cloned()),
                ("status", document.get("status").cloned()),
                ("contentSha256", or_null(&document, "contentSha256")),
                ("updatedAt", document.get("updatedAt").cloned()),
                ("format", Some(format.into())),
                ("text", Some(slice.into())),
                ("offsetChars", Some(start.into())),
                ("returnedChars", Some(returned.into())),
                ("totalChars", Some(total.into())),
                ("nextOffsetChars", Some(json!((end < total).then_some(end)))),
            ]),
        ));
    }

    // Only the web preview asks, so agents polling get_document never carry a file link.
    // An UPLOADED document's file has not landed yet, and a deleting one's is going.
    let source_key = text(&document, "sourceKey");
    let has_file = query["file"] == "1"
        && !source_key.is_empty()
        && !matches!(status, "DELETING" | "UPLOADED");
    // The preview shows a Word file as the Markdown the parse stage indexed, once it exists.
    let has_markdown = has_file && mime_type == DOCX_MIME_TYPE && is_parsed;
    let markdown_key = format!("parsed/{document_id}/v1/document.md");
    let skip_chunks = query["chunks"] == "0";
    // A large document's chunk rows span several 1 MB query pages; signing does not wait on them.
    let (chunk_items, file_url, text_url) = try_join3(
        async {
            if skip_chunks {
                return Ok(Vec::new());
            }
            list_document_chunk_items(document_id, &table_name).await
        },
        sign_file_link(has_file.then_some(source_key), mime_type),
        sign_file_link(
            has_markdown.then_some(markdown_key.as_str()),
            "text/plain; charset=utf-8",
        ),
    )
    .await?;
    let chunks: Vec<Value> = chunk_items
        .iter()
        .map(|chunk| {
            object([
                ("chunkId", Some(chunk_id(text(chunk, "sk")).into())),
                ("pageStart", chunk.get("pageStart").cloned()),
                ("pageEnd", chunk.get("pageEnd").cloned()),
                ("tokenCount", chunk.get("tokenCount").cloned()),
                ("status", chunk.get("status").cloned()),
            ])
        })
        .collect();
    let retry_count = some(&document, "retryCount").cloned();
    let chunk_count = if skip_chunks {
        some(&document, "chunkCount").cloned().unwrap_or(0.into())
    } else {
        chunks.len().into()
    };

    Ok(json_response(
        200,
        json!({
            "document": object([
                ("documentId", Some(doc_id(text(&document, "pk")).into())),
                ("title", document.get("title").cloned()),
                ("status", document.get("status").cloned()),
                ("lastError", or_null(&document, "lastError")),
                ("retryCount", Some(retry_count.unwrap_or(0.into()))),
                ("failedStep", or_null(&document, "failedStep")),
                ("mimeType", document.get("mimeType").cloned()),
                ("tags", or_null(&document, "tags")),
                ("authors", or_null(&document, "authors")),
                ("year", or_null(&document, "year")),
                ("contentSha256", or_null(&document, "contentSha256")),
                ("createdAt", document.get("createdAt").cloned()),
                ("updatedAt", document.get("updatedAt").cloned()),
            ]),
            "chunks": chunks,
            "chunkCount": chunk_count,
            "fileUrl": file_url,
            "textUrl": text_url,
        }),
    ))
}

/// Reads the parse stage's stored pages and joins their text in page order.
/// Returns "" when the file does not exist.
async fn read_parsed_text(document_id: &str) -> Result<String> {
    let object = aws::s3()
        .get_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(format!("parsed/{document_id}/v1/pages.json"))
        .send()
        .await;
    let object = match object {
        Ok(object) => object,
        Err(error)
            if error
                .as_service_error()
                .is_some_and(GetObjectError::is_no_such_key) =>
        {
            return Ok(String::new());
        }
        Err(error) => return Err(error.into()),
    };
    let stored: StoredPages = serde_json::from_slice(&object.body.collect().await?.into_bytes())?;
    let texts: Vec<&str> = stored
        .pages
        .iter()
        .map(|page| page.text.as_str().unwrap_or(""))
        .collect();

    Ok(texts.join("\n\n"))
}

/// Signs a short-lived link to a stored object. A Word file downloads, the inline types keep
/// their type, and anything else reads as plain text, so a stored HTML file never runs.
async fn sign_file_link(key: Option<&str>, mime_type: &str) -> Result<Option<String>> {
    let Some(key) = key else {
        return Ok(None);
    };
    let is_docx = mime_type == DOCX_MIME_TYPE;
    let content_type = if is_docx || INLINE_MIME_TYPES.contains(&mime_type) {
        mime_type
    } else {
        "text/plain; charset=utf-8"
    };
    // Signed at the window's start, so a reopen within it gets the same URL and cached file.
    let now = now_ms() as u64 / 1000;
    let window_start = now - now % FILE_URL_WINDOW_SECONDS;
    let config = PresigningConfig::builder()
        .start_time(UNIX_EPOCH + Duration::from_secs(window_start))
        .expires_in(Duration::from_secs(2 * FILE_URL_WINDOW_SECONDS))
        .build()?;
    let signed = aws::s3()
        .get_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(key)
        .response_cache_control(format!("private, max-age={FILE_URL_WINDOW_SECONDS}"))
        .response_content_disposition(if is_docx { "attachment" } else { "inline" })
        .response_content_type(content_type)
        .presigned(config)
        .await?;

    Ok(Some(signed.uri().to_owned()))
}

/// Reads one mark that starts at a `[`: "[Comment: ", "[Highlight color: " or "[Shading #hex: ".
/// Returns its length, or None when the bracket is ordinary text.
fn mark_length(text: &str) -> Option<usize> {
    let name = &text[1..];
    let label = if name.starts_with("Comment") {
        "Comment".len()
    } else if let Some(color) = name.strip_prefix("Highlight ") {
        let length = color.find([']', ':']).filter(|length| *length > 0)?;
        "Highlight ".len() + length
    } else {
        let shade = name.strip_prefix("Shading #")?.as_bytes().get(..6)?;
        if !shade.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        "Shading #".len() + 6
    };

    name[label..].starts_with(": ").then_some(label + 3)
}

/// Parses a non-negative integer query value, or None when it is not one.
fn parse_char_count(value: Option<&str>, fallback: usize) -> Option<usize> {
    let Some(value) = value else {
        return Some(fallback);
    };

    (!value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| value.parse().ok())
        .flatten()
        .filter(|count| *count <= MAX_SAFE_INTEGER)
}

/// The slice of a text at a JavaScript character offset, that offset and the text's length.
/// Slices never split a surrogate pair, and always hold a character so that paging moves on.
fn slice_text(text: &str, offset: usize, limit: usize) -> (&str, usize, usize) {
    let mut units = 0;
    let mut start = None;
    let mut end = text.len();
    let mut is_full = false;
    for (at, char) in text.char_indices() {
        if start.is_none() && units >= offset {
            start = Some((at, units));
        }
        units += char.len_utf16();
        if !is_full
            && let Some((start_at, start_units)) = start
            && at > start_at
            && units > start_units + limit
        {
            end = at;
            is_full = true;
        }
    }
    let (start, start_units) = start.unwrap_or((text.len(), offset.max(units)));

    (&text[start..end], start_units, units)
}

/// Splits one Markdown table row into its trimmed cells, undoing \| and \\ escapes.
fn split_table_row(row: &str) -> Vec<String> {
    let row = row.strip_prefix('|').unwrap_or(row);
    let row = row.strip_suffix('|').unwrap_or(row);
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut chars = row.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '\\' => cell.push(
                chars
                    .next_if(|next| matches!(next, '|' | '\\'))
                    .unwrap_or(char),
            ),
            '|' => cells.push(std::mem::take(&mut cell)),
            _ => cell.push(char),
        }
    }
    cells.push(cell);

    cells.iter().map(|cell| js::trim(cell).to_owned()).collect()
}

/// Strips a line's Markdown heading marks and then its list dash, each with the spaces after it.
fn strip_line_marks(line: &str) -> &str {
    let trim_start =
        |text: &'_ str| -> usize { text.len() - text.trim_start_matches(js::is_whitespace).len() };
    let hashes = line.bytes().take_while(|byte| *byte == b'#').count();
    let spaces = trim_start(&line[hashes..]);
    let line = if (1..=6).contains(&hashes) && spaces > 0 {
        &line[hashes + spaces..]
    } else {
        line
    };
    let Some(item) = line[trim_start(line)..].strip_prefix('-') else {
        return line;
    };

    match trim_start(item) {
        0 => line,
        spaces => &item[spaces..],
    }
}

/// Renders a Word file's stored Markdown as plain text: its marks unwrap and its headings, lists
/// and tables come off. Every other type's stored text is the file's own, so it never comes here.
fn to_plain_text(formatted: &str) -> String {
    let source = unwrap_marks(formatted);
    let mut lines = Vec::new();
    for line in source.split('\n') {
        let trimmed = js::trim(line);
        if !trimmed.starts_with('|') {
            lines.push(strip_line_marks(line).to_owned());
            continue;
        }
        let is_divider = trimmed.len() > 1
            && trimmed.contains("---")
            && trimmed
                .chars()
                .all(|char| js::is_whitespace(char) || matches!(char, ':' | '|' | '-'));
        if !is_divider {
            lines.push(split_table_row(trimmed).join("\t"));
        }
    }

    lines.join("\n")
}

/// Unwraps Word marks ([Comment: ...], [Highlight color: ...], [Shading #hex: ...]) to the words
/// they wrap, matching brackets by depth so nested marks and brackets inside comments survive.
fn unwrap_marks(text: &str) -> String {
    // Each open bracket waits here with its mark's length until the bracket that closes it.
    let mut open: Vec<(usize, Option<usize>)> = Vec::new();
    let mut removed: Vec<(usize, usize)> = Vec::new();
    let mut at = 0;
    while let Some(found) = text[at..].find(['[', ']']) {
        at += found;
        if text[at..].starts_with('[') {
            let mark = mark_length(&text[at..]);
            open.push((at, mark));
            at += mark.unwrap_or(1);
            continue;
        }
        if let Some((start, Some(length))) = open.pop() {
            removed.push((start, start + length));
            removed.push((at, at + 1));
        }
        at += 1;
    }
    removed.sort_unstable();

    let mut result = String::with_capacity(text.len());
    let mut from = 0;
    for (start, end) in removed {
        result.push_str(&text[from..start]);
        from = end;
    }
    result.push_str(&text[from..]);

    result
}

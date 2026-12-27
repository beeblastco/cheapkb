use crate::{
    aws::{self, condition_failure},
    chunk,
    pipeline::{message_id, receive_count, send_again},
    utils::{
        decode_text, delete_s3_prefix, env, env_int, get_document, matches_image_signature, now_ms,
        record_stage_error, set_document_status, start_stage,
    },
};
use anyhow::Result;
use cheapkb_documents::{ContentError, Page, docx, pdf};
use cheapkb_logic::js;
use futures::future::try_join;
use serde::Serialize;
use serde_json::{Value, json};

// No real text averages 16 characters per token, so longer text cannot fit the chunk cap.
// Rejecting it here keeps a 50 MB text file from exhausting the chunk stage's memory.
const MAX_CHARS_PER_TOKEN: i64 = 16;
// A larger document chunks in its own invocation, with a full timeout to itself.
const INLINE_CHUNK_LIMIT: i64 = 100;
// The longest delay SQS allows, equal to the queue's visibility timeout.
const CHUNK_RETRY_DELAY_SECONDS: i32 = 900;
const DOCX_MIME_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ParsedDocument<'a> {
    document_id: &'a str,
    parser_version: &'a str,
    extracted_at: &'a str,
    page_count: usize,
    pages: &'a [Page],
}

/// Parse stage entry, called by the pipeline router with parse records. A record that is
/// alone in its invocation also chunks a small document, which saves one queue wait.
pub async fn handler(records: &[Value], is_only_record: bool) -> Vec<String> {
    let mut failures = Vec::new();

    for record in records {
        let Ok(body) = js::parse(record["body"].as_str().unwrap_or("")) else {
            eprintln!("[parse] Invalid JSON in record: {}", message_id(record));
            failures.push(message_id(record));
            continue;
        };
        let document_id = body["documentId"].as_str().unwrap_or("");
        let source_key = body["sourceKey"].as_str().unwrap_or("");
        if document_id.is_empty() || source_key.is_empty() {
            eprintln!("[parse] Missing required fields: {}", message_id(record));
            failures.push(message_id(record));
            continue;
        }
        let mime_type = body["mimeType"].as_str().unwrap_or("");
        let inline_record = is_only_record.then_some(record);
        let Err(error) = parse_document(document_id, source_key, mime_type, inline_record).await
        else {
            continue;
        };
        if condition_failure(&error).is_some() {
            println!("[parse] Document {document_id} was deleted or already indexed, dropping");
            if let Err(error) = delete_leftover_text(document_id).await {
                eprintln!("[parse] Could not remove leftover text of {document_id}: {error:#}");
                failures.push(message_id(record));
            }
            continue;
        }
        if send_again(&body, &error).await {
            continue;
        }
        let is_content_error = error.is::<ContentError>();
        let attempt = if is_content_error {
            3
        } else {
            receive_count(record)
        };
        // A failed error write retries only this record, so the records already
        // parsed in this batch are not replayed.
        let recorded =
            record_stage_error(document_id, &env("TABLE_NAME"), "PARSING", &error, attempt).await;
        match recorded {
            Ok(()) if is_content_error => continue,
            Ok(()) => {}
            Err(error) => {
                eprintln!("[parse] Could not record failure for {document_id}: {error:#}");
            }
        }
        failures.push(message_id(record));
    }

    failures
}

/// Deletes the parsed text of a document that was deleted while it was parsed, since the
/// delete may have cleared S3 before the text was written. A live document keeps its text.
async fn delete_leftover_text(document_id: &str) -> Result<()> {
    let document = get_document(document_id, &env("TABLE_NAME"), true).await?;
    if document.is_some_and(|document| document.get("status") != Some(&"DELETING".into())) {
        return Ok(());
    }

    delete_s3_prefix(
        &format!("parsed/{document_id}/"),
        &env("STORAGE_BUCKET_NAME"),
    )
    .await?;

    Ok(())
}

/// Marks the document PARSED, then chunks it here when given the record to run the chunk
/// stage with, or queues its chunk stage message.
async fn finish_parsing(
    document_id: &str,
    parsed_key: &str,
    now: &str,
    inline_record: Option<&Value>,
) -> Result<()> {
    set_document_status(document_id, &env("TABLE_NAME"), "PARSED", now, true).await?;
    let body = js::stringify(&json!({
        "stage": "chunk",
        "documentId": document_id,
        "parsedKey": parsed_key,
    }));
    if let Some(record) = inline_record {
        // Parse retries do not count against the chunk stage, which starts at its first attempt.
        let mut record = record.clone();
        record["attributes"]["ApproximateReceiveCount"] = "1".into();
        record["body"] = body.as_str().into();
        if chunk::handler(&[record]).await.is_empty() {
            return Ok(());
        }
    }

    // After a failed inline run some embeds may be working on their rows. An early retry would
    // overwrite those rows and bill them twice, so it waits as long as a redelivery does.
    aws::sqs()
        .send_message()
        .queue_url(env("PIPELINE_QUEUE_URL"))
        .message_body(body)
        .set_delay_seconds(inline_record.map(|_| CHUNK_RETRY_DELAY_SECONDS))
        .send()
        .await?;

    Ok(())
}

/// Extracts pages or image metadata from the raw upload and hands it to chunking.
/// Uploads are limited to PDF, Word, Markdown, plain text and the image types.
async fn parse_document(
    document_id: &str,
    source_key: &str,
    mime_type: &str,
    record: Option<&Value>,
) -> Result<()> {
    let now = js::iso(now_ms());
    let storage_bucket_name = env("STORAGE_BUCKET_NAME");
    start_stage(document_id, &env("TABLE_NAME"), "PARSING", &now).await?;

    if matches!(
        mime_type,
        "image/gif" | "image/jpeg" | "image/png" | "image/webp"
    ) {
        // Only the magic bytes are checked here; the embed stage reads the whole image.
        let head = aws::s3()
            .get_object()
            .bucket(&storage_bucket_name)
            .key(source_key)
            .range("bytes=0-15")
            .send()
            .await?;
        if !matches_image_signature(&head.body.collect().await?.into_bytes(), mime_type) {
            return Err(content_error(
                "Image content does not match its declared MIME type",
            ));
        }
        let parsed_key = format!("parsed/{document_id}/v1/image.json");
        let image = js::stringify(&json!({
            "documentId": document_id,
            "parserVersion": "multimodal-v1",
            "extractedAt": now,
            "modality": "image",
            "sourceKey": source_key,
            "mimeType": mime_type,
            "pageCount": 1,
        }));
        put_object(&parsed_key, image.into_bytes(), "application/json").await?;
        finish_parsing(document_id, &parsed_key, &now, None).await?;
        println!("[parse] OK: {document_id} - image -> {parsed_key}");
        return Ok(());
    }

    let mut object = aws::s3()
        .get_object()
        .bucket(&storage_bucket_name)
        .key(source_key)
        .send()
        .await?;
    // Read into one buffer, since collecting the parts first holds a large file twice.
    let mut bytes = Vec::with_capacity(object.content_length().unwrap_or(0).max(0) as usize);
    while let Some(part) = object.body.try_next().await? {
        bytes.extend_from_slice(&part);
    }
    let max_chunks = env_int("MAX_CHUNKS_PER_DOCUMENT", 1000);
    let max_tokens = env_int("CHUNK_MAX_TOKENS", 700);
    let max_length = (max_chunks * max_tokens * MAX_CHARS_PER_TOKEN) as usize;
    let pages = match mime_type {
        "application/pdf" => pdf::extract_pages(bytes, max_length)?,
        DOCX_MIME_TYPE => vec![whole_page(docx::to_markdown(&bytes)?)],
        "text/markdown" | "text/plain" | "text/html" => vec![whole_page(decode_text(&bytes))],
        // Documents stored before the MIME allow-list may be PDFs under another type.
        _ => pdf::extract_pages(bytes.clone(), max_length)
            .unwrap_or_else(|_| vec![whole_page(decode_text(&bytes))]),
    };

    if pages.iter().all(|page| js::trim(&page.text).is_empty()) {
        return Err(content_error("Document produced no extractable text"));
    }
    let text_length: usize = pages.iter().map(|page| js::len(&page.text)).sum();
    if text_length as i64 > max_chunks * max_tokens * MAX_CHARS_PER_TOKEN {
        return Err(content_error(&format!(
            "Document exceeds the {max_chunks} chunk limit"
        )));
    }

    let parsed_key = format!("parsed/{document_id}/v1/pages.json");
    let is_docx = mime_type == DOCX_MIME_TYPE;
    let parsed = serde_json::to_vec(&ParsedDocument {
        document_id,
        parser_version: if is_docx { "docx-v1" } else { "unpdf-v1" },
        extracted_at: &now,
        page_count: pages.len(),
        pages: &pages,
    })?;
    let write_pages = put_object(&parsed_key, parsed, "application/json");
    if is_docx {
        // The web preview shows a Word file as the Markdown that was indexed.
        let markdown_key = format!("parsed/{document_id}/v1/document.md");
        let write_markdown = put_object(
            &markdown_key,
            pages[0].text.clone().into_bytes(),
            "text/markdown; charset=utf-8",
        );
        try_join(write_markdown, write_pages).await?;
    } else {
        write_pages.await?;
    }

    // One token per character overestimates nearly all text, so this keeps to small documents.
    let overlap_tokens = env_int("CHUNK_OVERLAP_TOKENS", 100);
    let is_small = text_length as i64 <= INLINE_CHUNK_LIMIT * (max_tokens - overlap_tokens);
    finish_parsing(document_id, &parsed_key, &now, record.filter(|_| is_small)).await?;

    println!(
        "[parse] OK: {document_id} - {} pages -> {parsed_key}",
        pages.len()
    );

    Ok(())
}

async fn put_object(key: &str, body: Vec<u8>, content_type: &str) -> Result<()> {
    aws::s3()
        .put_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(key)
        .body(body.into())
        .content_type(content_type)
        .send()
        .await?;

    Ok(())
}

fn content_error(message: &str) -> anyhow::Error {
    ContentError(message.to_owned()).into()
}

/// Text without page numbers is one page.
fn whole_page(text: String) -> Page {
    Page {
        page_number: 1,
        text,
    }
}

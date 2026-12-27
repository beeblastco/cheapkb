use crate::{
    aws,
    s3::start_ingest,
    utils::{env, error_response, extract_user_id, get_document, json_response, parse_body, text},
};
use anyhow::Result;
use cheapkb_logic::{Row, is_owned_in_scope};
use serde_json::{Value, json};
use std::time::Duration;

const HEAD_TIMEOUT: Duration = Duration::from_secs(2);

/// POST /ingest: reports a document's status, and starts a first upload whose file has landed
/// ahead of S3's own event. Only the ingest adapter queues and charges a document.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };

    let body = match parse_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    let document_id = body["documentId"].as_str().unwrap_or("");
    if document_id.is_empty() {
        return Ok(error_response(400, "Document ID is required"));
    }

    let document = get_document(document_id, &env("TABLE_NAME"), false).await?;
    let Some(document) =
        document.filter(|document| is_owned_in_scope(Some(document), &user_id, &scope))
    else {
        return Ok(error_response(404, "Document not found"));
    };
    // A replacement deletes the old search data first, so it waits for the S3 event.
    if text(&document, "status") == "UPLOADED" && text(&document, "replacementToken").is_empty() {
        start_landed_file(&document).await;
    }

    Ok(json_response(
        200,
        json!({ "documentId": document_id, "status": document["status"] }),
    ))
}

/// Starts the file under the document's own key, if it has landed.
async fn start_landed_file(document: &Row) {
    let source_key = text(document, "sourceKey");
    let head = aws::s3()
        .head_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(source_key)
        .send();
    match tokio::time::timeout(HEAD_TIMEOUT, head).await {
        Ok(Ok(object)) => {
            let size = object.content_length().unwrap_or(0);
            start_ingest(source_key, object.version_id(), size).await;
        }
        _ => println!("[ingest] {source_key} has not landed; left to the S3 event"),
    }
}

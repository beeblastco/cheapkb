use crate::utils::{
    env, error_response, extract_user_id, get_document, json_response, parse_body, text,
};
use anyhow::Result;
use serde_json::{Value, json};

/// The S3 upload event is the only path that queues and charges a document, so
/// this endpoint reports status and never starts processing itself.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, _) = match extract_user_id(&event) {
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
    let Some(document) = document.filter(|document| text(document, "userId") == user_id) else {
        return Ok(error_response(404, "Document not found"));
    };

    Ok(json_response(
        200,
        json!({ "documentId": document_id, "status": document["status"] }),
    ))
}

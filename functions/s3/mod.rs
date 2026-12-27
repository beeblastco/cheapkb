pub mod cleanup_adapter;
pub mod ingest_adapter;

use crate::{
    aws,
    utils::{decode_uri_component, env},
};
use anyhow::{Context, Result};
use aws_sdk_lambda::{primitives::Blob, types::InvocationType};
use cheapkb_logic::js;
use serde_json::{Value, json};
use std::time::Duration;

// S3's own event does the same work, so a slow call here is not worth waiting for.
const START_TIMEOUT: Duration = Duration::from_secs(2);

/// Hands the ingest adapter a first upload's event at once, since S3 takes about a second to send
/// its own. A failure is only logged: S3's event still comes, and the adapter skips the later one.
pub async fn start_ingest(key: &str, version_id: Option<&str>, size: i64) {
    let Some(version_id) = version_id else {
        // Without it the two copies could not be told to be the same upload.
        return;
    };
    let event = json!({
        "Records": [{ "s3": { "object": { "key": key, "size": size, "versionId": version_id } } }],
    });
    let sent = tokio::time::timeout(
        START_TIMEOUT,
        aws::lambda()
            .invoke()
            .function_name(env("INGEST_ADAPTER_NAME"))
            .invocation_type(InvocationType::Event)
            .payload(Blob::new(js::stringify(&event)))
            .send(),
    )
    .await;
    match sent {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => eprintln!(
            "[start-ingest] Left {key} to the S3 event: {:#}",
            anyhow::Error::from(error)
        ),
        Err(_) => eprintln!("[start-ingest] Left {key} to the S3 event: timed out"),
    }
}

/// The decoded key of an S3 event record and, for a raw/ upload, its document id.
fn read_key(record: &Value) -> Result<(String, Option<String>)> {
    let key = record["s3"]["object"]["key"].as_str().unwrap_or("");
    let key = decode_uri_component(&key.replace('+', " ")).context("URI malformed")?;
    let document_id = key
        .strip_prefix("raw/")
        .and_then(|rest| rest.split_once('/'))
        .map(|(document_id, _)| document_id.to_owned());

    Ok((key, document_id))
}

pub mod cleanup_adapter;
pub mod ingest_adapter;

use crate::utils::decode_uri_component;
use anyhow::{Context, Result};
use serde_json::Value;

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

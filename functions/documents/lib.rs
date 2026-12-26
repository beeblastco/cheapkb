pub mod chunk;
pub mod docx;
mod hash;
mod number;
pub mod tokenizer;
mod xml;

use serde::{Deserialize, Serialize};

/// One page of extracted text, as `parsed/{id}/v1/pages.json` stores it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub page_number: u32,
    pub text: String,
}

/// A document the pipeline can never process, so it fails without retries.
#[derive(Debug, PartialEq)]
pub struct ContentError(pub String);

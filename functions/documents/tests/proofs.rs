//! Runs the chunker on the vectors of proofs/Proofs/Chunker.lean, which counts one token per
//! character. PROOF_VECTORS names another folder of vectors, such as random cases.

use cheapkb_documents::{Page, chunk::split_with};
use serde_json::{Value, json};
use std::path::PathBuf;

#[test]
fn splits_pages_into_chunks_like_the_model() {
    let folder = std::env::var_os("PROOF_VECTORS").map_or_else(
        || PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../proofs/vectors")),
        PathBuf::from,
    );
    let cases: Vec<Value> =
        serde_json::from_slice(&std::fs::read(folder.join("chunker.json")).unwrap()).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let pages: Vec<Page> = case["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|page| Page {
                page_number: number(&page["pageNumber"]) as u32,
                text: page["text"].as_str().unwrap().to_owned(),
            })
            .collect();
        let chunks = split_with(
            &pages,
            number(&case["maxTokens"]),
            number(&case["overlapTokens"]),
            number(&case["maxChunks"]),
            |text| text.chars().map(u32::from).collect(),
            |tokens| {
                tokens
                    .iter()
                    .filter_map(|token| char::from_u32(*token))
                    .collect()
            },
        );
        let result = match chunks {
            Ok(chunks) => json!({ "chunks": chunks.iter().map(|chunk| json!({
                "text": chunk.text,
                "pageStart": chunk.page_start,
                "pageEnd": chunk.page_end,
            })).collect::<Vec<_>>() }),
            Err(error) => json!({ "error": error.0 }),
        };
        assert_eq!(result, case["expected"], "{case}");
    }
}

fn number(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

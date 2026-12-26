//! Runs the Rust on the vectors `lake exe vectors` writes from the proved Lean models, and
//! expects the same outputs. PROOF_VECTORS names another folder of them, such as random cases.

use cheapkb_logic::{
    Row, Storage, build_filter, current_cycle, fit_filterable_metadata, is_document_in_flight,
    is_owned_in_scope, js, next_storage, normalize_tags, pack_embedding_batches, parse_folder,
    scope_filters, skew_tolerant_now, storage_cost_nano_usd, take_token, truncate_utf8,
};
use serde_json::{Value, json};
use std::path::PathBuf;

const TOKEN_UNITS: f64 = 3_600_000.0;

#[test]
fn counts_in_flight_documents_like_the_model() {
    for case in vectors("in-flight") {
        let row = row(&[
            ("status", case["status"].clone()),
            ("updatedAt", iso(&case["updatedAt"])),
            ("replacementExpiresAt", iso(&case["replacementExpiresAt"])),
        ]);
        let counts = is_document_in_flight(&row, int(&case["nowMs"]));
        assert_eq!(json!(counts), case["expected"], "{case}");
    }
}

#[test]
fn fits_metadata_like_the_model() {
    for case in vectors("metadata") {
        let fitted = fit_filterable_metadata(object(&case["input"]));
        assert_eq!(Value::Object(fitted), case["expected"], "{case}");
    }
}

#[test]
fn isolates_every_query_to_its_caller_like_the_model() {
    for case in vectors("filter") {
        let filters = filters(&case["filters"]);
        let filter = build_filter(Some(&filters), "user-7", "us.cohere.embed-v4:0");
        if case["expected"].is_object() {
            assert!(filter.is_err(), "{case}");
            continue;
        }
        let conditions: Vec<Value> = array(&filter.unwrap()["$and"])
            .iter()
            .map(|condition| {
                let (key, operation) = object(condition).into_iter().next().unwrap();
                let (operator, value) = object(&operation).into_iter().next().unwrap();
                json!([key, operator, value])
            })
            .collect();
        assert_eq!(Value::Array(conditions), case["expected"], "{case}");
    }
}

#[test]
fn keeps_every_source_snippet_a_model_stands_for() {
    let root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."));
    let anchors = vectors("anchors");
    for case in &anchors {
        let (file, snippet) = (text(&case["file"]), text(&case["text"]));
        let source = std::fs::read_to_string(root.join(file)).unwrap();
        // A model lists a snippet once per place, so a change to one of several still fails.
        let places = anchors.iter().filter(|other| *other == case).count();
        assert_eq!(
            source.matches(snippet).count(),
            places,
            "{file} changed where it has: {snippet}"
        );
    }
}

#[test]
fn limits_a_folder_keys_search_like_the_model() {
    for case in vectors("scope-filter") {
        let scope = text(&case["scope"]);
        let scoped = scope_filters(Some(&filters(&case["filters"])), scope);
        if case["expected"].is_object() {
            let folder = scope.trim_end_matches('/');
            let error = format!("This key only reaches folder \"{folder}\"");
            assert_eq!(scoped, Err(error), "{case}");
            continue;
        }
        // Compared as text, since the order of conditions matters too.
        assert_eq!(
            js::stringify(&Value::Object(scoped.unwrap().unwrap())),
            js::stringify(&Value::Object(filters(&case["expected"]))),
            "{case}"
        );
    }
}

#[test]
fn moves_storage_and_its_cost_like_the_model() {
    for case in vectors("storage-step") {
        let account = row(&[
            ("createdAt", iso(&case["createdAtMs"])),
            ("storageBytes", case["bytes"].clone()),
            ("storageCostNano", case["cost"].clone()),
            ("storageCostUpdatedAt", iso(&case["updatedAtMs"])),
            ("storageCostCycleStart", iso(&case["cycleStartMs"])),
        ]);
        let next = next_storage(
            &account,
            float(&case["delta"]),
            case["cap"].as_f64(),
            case["expectedBytes"].as_f64(),
            int(&case["clockMs"]),
        );
        let expected = match &case["expected"] {
            Value::String(name) if name == "unchanged" => Storage::Unchanged,
            Value::String(_) => Storage::OverCap,
            write => Storage::Write {
                bytes: float(&write["bytes"]),
                cost: float(&write["cost"]),
                cycle_start_ms: int(&write["cycleStartMs"]),
                now_ms: int(&write["nowMs"]),
                clamped: write["clamped"].as_bool().unwrap(),
            },
        };
        assert_eq!(next, expected, "{case}");
    }
}

#[test]
fn normalizes_tags_like_the_model() {
    for case in vectors("tags") {
        let tags = normalize_tags(Some(&case["tags"]));
        assert_eq!(json!(tags), case["expected"], "{case}");
    }
}

#[test]
fn packs_requests_like_the_model() {
    let empty = r#"{"input_type":"search_document","inputs":[],"embedding_types":["float"],"output_dimension":1024,"max_tokens":128000,"truncate":"RIGHT"}"#;
    let input = r#"{"content":[{"type":"text","text":""}]}"#;
    for case in vectors("packing") {
        let items: Vec<(&str, usize)> = array(&case["items"])
            .iter()
            .map(|item| {
                let escaped = js::stringify(&item["text"]).len() - 2;
                let repeat = item["repeat"].as_u64().unwrap() as usize;
                (text(&item["userId"]), input.len() + escaped * repeat)
            })
            .collect();
        let Ok(batches) = pack_embedding_batches(&items, empty.len()) else {
            assert!(case["batchSizes"].is_null());
            continue;
        };
        let sizes: Vec<usize> = batches.iter().map(ExactSizeIterator::len).collect();
        assert_eq!(json!(sizes), case["batchSizes"]);
        let covered: Vec<usize> = batches.into_iter().flatten().collect();
        assert_eq!(covered, (0..items.len()).collect::<Vec<_>>());
    }
}

#[test]
fn picks_billing_cycles_like_the_model() {
    for case in vectors("cycles") {
        let cycle = current_cycle(int(&case["createdAtMs"]), int(&case["nowMs"]));
        assert_eq!(
            cycle,
            (int(&case["startMs"]), int(&case["endMs"])),
            "{case}"
        );
    }
}

#[test]
fn prices_stored_bytes_like_the_model() {
    for case in vectors("storage-cost") {
        let cost =
            storage_cost_nano_usd(float(&case["bytes"]), float(&case["milliseconds"]) / 1000.0);
        assert_eq!(cost, float(&case["expected"]), "{case}");
    }
}

#[test]
fn reads_folder_paths_like_the_model() {
    for case in vectors("folder") {
        let expected = match &case["expected"] {
            Value::Object(folder) if folder.contains_key("folder") => {
                Ok(text(&folder["folder"]).to_owned())
            }
            error => Err(text(&error["error"]).to_owned()),
        };
        assert_eq!(parse_folder(Some(&case["value"])), expected, "{case}");
    }
}

#[test]
fn scopes_a_row_to_its_owner_and_folder_like_the_model() {
    for case in vectors("owned") {
        let row = row(&[
            ("userId", case["userId"].clone()),
            ("folder", case["folder"].clone()),
            ("movingTo", case["movingTo"].clone()),
        ]);
        let owned = is_owned_in_scope(Some(&row), "user-7", text(&case["scope"]));
        assert_eq!(json!(owned), case["expected"], "{case}");
    }
}

#[test]
fn spends_rate_limit_tokens_like_the_model() {
    for case in vectors("rate-limit") {
        let row = row(&[
            ("tokens", json!(float(&case["tokenUnits"]) / TOKEN_UNITS)),
            ("lastRefill", iso(&case["lastRefillMs"])),
        ]);
        let now = skew_tolerant_now(case["lastRefillMs"].as_i64(), int(&case["clockMs"]));
        assert_eq!(now, int(&case["nowMs"]), "{case}");
        let taken = take_token(
            &row,
            now,
            float(&case["max"]),
            float(&case["refillPerHour"]),
        );
        assert_eq!(
            taken.map(|(_, last_refill)| last_refill),
            case["expectedLastMs"].as_i64(),
            "{case} {taken:?}"
        );
        if let Some((left, _)) = taken {
            assert!(
                (left * TOKEN_UNITS - float(&case["expectedUnits"])).abs() < 0.005,
                "{case} {left}"
            );
        }
    }
}

#[test]
fn truncates_utf8_like_the_model() {
    for case in vectors("truncate") {
        let max_bytes = case["maxBytes"].as_u64().unwrap() as usize;
        assert_eq!(
            truncate_utf8(text(&case["text"]), max_bytes),
            text(&case["expected"])
        );
    }
}

fn array(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}

/// A filter object from the key, kind and value triples a vector holds.
fn filters(value: &Value) -> Row {
    let pairs = |value: &Value| -> Vec<(String, Value)> {
        array(value)
            .iter()
            .map(|pair| (text(&pair[0]).to_owned(), pair[1].clone()))
            .collect()
    };
    array(value)
        .iter()
        .map(|filter| {
            let entry = if filter[1] == "ops" {
                Value::Object(pairs(&filter[2]).into_iter().collect())
            } else {
                filter[2].clone()
            };
            (text(&filter[0]).to_owned(), entry)
        })
        .collect()
}

fn float(value: &Value) -> f64 {
    value.as_f64().unwrap()
}

fn int(value: &Value) -> i64 {
    value.as_i64().unwrap()
}

/// The date a row stores for a time in a vector; null there is a missing attribute.
fn iso(value: &Value) -> Value {
    value
        .as_i64()
        .map_or(Value::Null, |ms| Value::from(js::iso(ms)))
}

fn object(value: &Value) -> Row {
    value.as_object().unwrap().clone()
}

/// A row without its null fields, which the vectors use for a missing attribute.
fn row(fields: &[(&str, Value)]) -> Row {
    fields
        .iter()
        .filter(|(_, value)| !value.is_null())
        .map(|(key, value)| ((*key).to_owned(), value.clone()))
        .collect()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn vectors(name: &str) -> Vec<Value> {
    let folder = std::env::var_os("PROOF_VECTORS").map_or_else(
        || PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../proofs/vectors")),
        PathBuf::from,
    );
    let cases: Vec<Value> =
        serde_json::from_slice(&std::fs::read(folder.join(format!("{name}.json"))).unwrap())
            .unwrap();
    assert!(!cases.is_empty(), "{name} has no vectors");

    cases
}

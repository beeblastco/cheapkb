use crate::{
    aws::{self, from_document, to_document},
    embed::is_refused,
    utils::{
        check_rate_limit, check_usage_limit, embedding_dimension, embedding_model, env,
        error_response, extract_user_id, get_documents_by_id, into_row, invoke_embedding_model,
        json_response, matches_image_signature, object, parse_body, record_embed_usage,
        record_query_usage, some, spare_embedding_model, text,
    },
};
use anyhow::Result;
use aws_sdk_bedrockruntime::{error::SdkError, operation::invoke_model::InvokeModelError};
use aws_sdk_s3vectors::types::{IndexMode, QueryOutputVector, VectorData};
use base64::{Engine, prelude::BASE64_STANDARD_NO_PAD};
use cheapkb_logic::{Row, build_filter, is_owned_in_scope, js, scope_filters};
use futures::future::{join, join_all, try_join};
use serde_json::{Value, json};
use std::{collections::VecDeque, iter, sync::Mutex};

const IMAGE_MIME_TYPES: [&str; 4] = ["image/gif", "image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
// Inference profiles that spread requests over regions, as sst.config.ts knows them.
const PROFILE_PREFIXES: [&str; 4] = ["apac.", "eu.", "global.", "us."];
// Each holds at most 16 KB of query text and a 4 KB embedding, so all of them stay near 10 MB.
const MAX_REMEMBERED: usize = 500;

/// Recent text queries of this warm function and their embeddings, oldest first.
static REMEMBERED: Mutex<VecDeque<(TextQuery, Vec<f32>)>> = Mutex::new(VecDeque::new());

/// A validated search request.
struct Search<'a> {
    filter: Value,
    image: &'a str,
    query: &'a str,
    top_k: i64,
}

/// What an embedding depends on, and the customer it was made for, so none is ever shared.
#[derive(PartialEq)]
struct TextQuery {
    dimension: usize,
    model: String,
    query: String,
    user_id: String,
}

/// API handler for POST /query; embeds the text or image and searches the caller's vectors.
pub async fn handler(event: Value) -> Result<Value> {
    let (user_id, scope) = match extract_user_id(&event) {
        Ok(caller) => caller,
        Err(response) => return Ok(response),
    };
    // Both limits are read at once; the rate limit still answers first.
    let (remaining, has_allowance) = try_join(
        check_rate_limit(
            &user_id,
            &env("RATE_LIMITS_TABLE_NAME"),
            "QUERY",
            100.0,
            100.0,
        ),
        check_usage_limit(&user_id, &env("ACCOUNTS_TABLE_NAME")),
    )
    .await?;
    let Some(remaining) = remaining else {
        let mut response = error_response(429, "Rate limit exceeded. Try again later.");
        response["headers"]["X-RateLimit-Remaining"] = "0".into();
        return Ok(response);
    };
    if !has_allowance {
        return Ok(error_response(
            429,
            "Monthly usage allowance reached. Upgrade to continue.",
        ));
    }

    let body = match parse_body(&event) {
        Ok(body) => body,
        Err(response) => return Ok(response),
    };
    let request = match read_request(&body, &user_id, &scope) {
        Ok(request) => request,
        Err(message) => return Ok(error_response(400, &message)),
    };

    Ok(match search(&request, &user_id, &scope).await {
        Ok(results) => {
            let mut response = json_response(200, results);
            response["headers"]["X-RateLimit-Remaining"] = remaining.to_string().into();
            response
        }
        Err(error) => {
            eprintln!("[query] {error:#}");
            if is_refused(&error) {
                error_response(503, "Search is busy. Try again in a minute.")
            } else {
                error_response(500, "Query failed")
            }
        }
    })
}

/// Embeds the request and returns the billed tokens. A text query this customer repeats reuses
/// its embedding: the model is not called, so nothing is billed.
async fn embed_query(
    request: &Search<'_>,
    user_id: &str,
    modality: &str,
) -> Result<(Vec<f32>, Option<u32>)> {
    let text_query = request.image.is_empty().then(|| TextQuery {
        dimension: embedding_dimension(),
        model: embedding_model(),
        query: request.query.to_owned(),
        user_id: user_id.to_owned(),
    });
    if let Some(text_query) = &text_query {
        let remembered = REMEMBERED.lock().unwrap();
        if let Some((_, embedding)) = remembered.iter().find(|(seen, _)| seen == text_query) {
            return Ok((embedding.clone(), None));
        }
    }

    let (mut embeddings, input_tokens) = invoke_with_spare(
        &embedding_request(request.query, request.image),
        user_id,
        modality,
    )
    .await?;
    let embedding = embeddings.swap_remove(0);
    if let Some(text_query) = text_query {
        let mut remembered = REMEMBERED.lock().unwrap();
        if remembered.len() == MAX_REMEMBERED {
            remembered.pop_front();
        }
        remembered.push_back((text_query, embedding.clone()));
    }

    Ok((embedding, input_tokens))
}

/// Embeds a query. Indexing shares the cross-region profile's limit, so when that refuses, the
/// same model in this region answers from its own limit, and then the spare profile, if set.
async fn invoke_with_spare(
    body: &str,
    user_id: &str,
    modality: &str,
) -> Result<(Vec<Vec<f32>>, Option<u32>)> {
    let accounts_table_name = env("ACCOUNTS_TABLE_NAME");
    let model = embedding_model();
    let invoke = async |model_id: &str, has_retries: bool| {
        invoke_embedding_model(
            body.to_owned(),
            model_id,
            has_retries,
            user_id,
            &accounts_table_name,
            "query",
            modality,
        )
        .await
    };
    let in_region = PROFILE_PREFIXES
        .iter()
        .find_map(|prefix| model.strip_prefix(prefix));
    let spare = spare_embedding_model();
    let others: Vec<&str> = in_region.into_iter().chain(spare.as_deref()).collect();
    if others.is_empty() {
        return invoke(&model, true).await;
    }
    for model_id in iter::once(model.as_str()).chain(others) {
        match invoke(model_id, false).await {
            Err(error) if !error.is::<SdkError<InvokeModelError>>() => return Err(error),
            Err(error) if model_id == model && !is_refused(&error) => break,
            // Not every region runs the model itself, and a spare may not be allowed, so once
            // the profile has refused, any error moves on to the next.
            Err(error) => println!("[query] {model_id} did not answer: {error:#}"),
            // An answer without a usable vector is billed too, so it is not asked again.
            answered => return answered,
        }
    }

    // The profile gets the last word, with retries.
    invoke(&model, true).await
}

/// A match's full text and file. Vectors carry their full chunk text; only legacy vectors, cut
/// to 500 characters, point at a chunk object that still holds the full text.
async fn load_chunk(metadata: &Row) -> (Value, Option<Value>) {
    let stored = || some(metadata, "text").cloned().unwrap_or_else(|| "".into());
    let chunk_key = text(metadata, "s3ChunkKey");
    if chunk_key.is_empty() {
        return (stored(), None);
    }

    match read_chunk_object(chunk_key).await {
        Ok(chunk) => (
            some(&chunk, "text").cloned().unwrap_or_else(stored),
            some(&chunk, "sourceKey").cloned(),
        ),
        Err(_) => (stored(), None),
    }
}

async fn read_chunk_object(key: &str) -> Result<Row> {
    let object = aws::s3()
        .get_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(key)
        .send()
        .await?;

    Ok(serde_json::from_slice(
        &object.body.collect().await?.into_bytes(),
    )?)
}

/// Embeds the request, searches the caller's vectors and bills both.
async fn search(request: &Search<'_>, user_id: &str, scope: &str) -> Result<Value> {
    let accounts_table_name = env("ACCOUNTS_TABLE_NAME");
    let modality = match (request.image.is_empty(), request.query.is_empty()) {
        (true, _) => "text",
        (false, true) => "image",
        (false, false) => "mixed",
    };
    let (embedding, input_tokens) = embed_query(request, user_id, modality).await?;
    // The embed usage write overlaps the search; both settle before either error is returned.
    let (billed, found) = join(
        record_embed_usage(user_id, &accounts_table_name, input_tokens),
        aws::vectors()
            .query_vectors()
            .vector_bucket_name(env("VECTOR_BUCKET_NAME"))
            .index_name(env("VECTOR_INDEX_NAME"))
            .query_vector(VectorData::Float32(embedding))
            .top_k(request.top_k as i32)
            .filter(to_document(&request.filter))
            // Filter by owner before ranking, even on a CLASSIC index
            .query_mode(IndexMode::Enhanced)
            .return_metadata(true)
            .return_distance(true)
            .send(),
    )
    .await;
    billed?;
    let mut matches: Vec<(QueryOutputVector, Row)> = found?
        .vectors
        .into_iter()
        .map(|found| {
            let metadata = found.metadata().map(from_document).map(into_row);
            (found, metadata.unwrap_or_default())
        })
        .collect();
    // A move rewrites vectors before its row, so a folder key keeps only documents whose row
    // is in its folder too.
    if !scope.is_empty() && !matches.is_empty() {
        let ids: Vec<&str> = matches
            .iter()
            .map(|(_, metadata)| text(metadata, "documentId"))
            .collect();
        let rows = get_documents_by_id(&ids, &env("TABLE_NAME")).await?;
        matches.retain(|(_, metadata)| {
            is_owned_in_scope(rows.get(text(metadata, "documentId")), user_id, scope)
        });
    }

    let chunks = join_all(matches.iter().map(|(_, metadata)| load_chunk(metadata))).await;
    let bucket = env("STORAGE_BUCKET_NAME");
    let results: Vec<Value> = matches
        .iter()
        .zip(chunks)
        .map(|((found, metadata), (chunk_text, chunk_source))| {
            let document_id = text(metadata, "documentId");
            let source_key = some(metadata, "sourceKey")
                .cloned()
                .or(chunk_source)
                .unwrap_or_else(|| format!("raw/{document_id}/").into());
            object([
                ("documentId", Some(document_id.into())),
                ("chunkId", Some(found.key().into())),
                ("score", Some(js::number(score(found.distance())))),
                ("folder", Some(text(metadata, "folder").into())),
                ("title", metadata.get("title").cloned()),
                ("pageStart", metadata.get("pageStart").cloned()),
                ("pageEnd", metadata.get("pageEnd").cloned()),
                ("modality", metadata.get("modality").cloned()),
                ("mimeType", metadata.get("mimeType").cloned()),
                ("text", Some(chunk_text)),
                (
                    "source",
                    Some(json!({ "bucket": bucket, "key": source_key })),
                ),
            ])
        })
        .collect();

    record_query_usage(user_id, &accounts_table_name, results.len()).await?;

    Ok(json!({
        "query": request.query,
        "inputModality": modality,
        "topK": request.top_k,
        "resultCount": results.len(),
        "results": results,
    }))
}

/// Builds the Cohere Embed v4 search_query request body for text, image or both.
/// The handler already validated the image data URI, so it is sent as given.
fn embedding_request(query: &str, image: &str) -> String {
    let mut content = Vec::new();
    if !query.is_empty() {
        content.push(json!({ "type": "text", "text": query }));
    }
    if !image.is_empty() {
        content.push(json!({ "type": "image_url", "image_url": { "url": image } }));
    }

    js::stringify(&json!({
        "input_type": "search_query",
        "inputs": [{ "content": content }],
        "embedding_types": ["float"],
        "output_dimension": embedding_dimension(),
        "max_tokens": 128000,
        "truncate": "RIGHT",
    }))
}

/// Checks a base64 image data URI is well formed, at most 5 MB, and that its
/// magic bytes match the type it names.
fn is_valid_image_data_uri(value: &str) -> bool {
    let Some((mime_type, encoded)) = value
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
    else {
        return false;
    };
    let padding = encoded.len() - encoded.trim_end_matches('=').len();
    let digits = &encoded[..encoded.len() - padding];
    // The signature sits in the first 12 bytes, so only those are decoded.
    let head = BASE64_STANDARD_NO_PAD.decode(digits.get(..digits.len().min(16)).unwrap_or(""));

    IMAGE_MIME_TYPES.contains(&mime_type)
        && padding <= 2
        && digits
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
        && digits.len() * 3 / 4 <= MAX_IMAGE_BYTES
        && head.is_ok_and(|head| matches_image_signature(&head, mime_type))
}

/// Validates the body, or returns the message of its 400 response.
fn read_request<'a>(body: &'a Value, user_id: &str, scope: &str) -> Result<Search<'a>, String> {
    let query = body["query"].as_str().unwrap_or("");
    let image = body["image"].as_str().unwrap_or("");
    if js::trim(query).is_empty() && image.is_empty() {
        return Err("Query text or image is required".to_owned());
    }
    if js::len(query) > 4000 {
        return Err("Query must be 4000 characters or fewer".to_owned());
    }
    if !image.is_empty() && !is_valid_image_data_uri(image) {
        return Err("Image must be a JPEG, PNG, WebP, or GIF data URI up to 5 MB".to_owned());
    }
    let top_k = match &body["topK"] {
        Value::Number(top_k) => top_k.as_i64().unwrap_or(0),
        _ => 10,
    };
    if !(1..=100).contains(&top_k) {
        return Err("TopK must be an integer from 1 to 100".to_owned());
    }
    let filters = match body.get("filters") {
        None => None,
        Some(Value::Object(filters)) => Some(filters),
        Some(_) => return Err("Filters must be an object".to_owned()),
    };
    let filters = scope_filters(filters, scope)?;

    Ok(Search {
        filter: build_filter(filters.as_ref(), user_id, &embedding_model())?,
        image,
        query: js::trim(query),
        top_k,
    })
}

/// S3 Vectors sends each 32-bit distance with all its digits, so widening it is exact.
fn score(distance: Option<f32>) -> f64 {
    1.0 - f64::from(distance.unwrap_or(0.0))
}

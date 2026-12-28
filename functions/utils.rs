use crate::aws::{
    self, cancellation_reasons, condition_failure, dynamo, from_document, item, names, row,
    to_document,
};
use anyhow::{Result, anyhow, bail, ensure};
use aws_lc_rs::digest::{SHA256, digest};
use aws_sdk_bedrockruntime::{
    config::{
        ConfigBag, Intercept, RuntimeComponents,
        interceptors::BeforeDeserializationInterceptorContextRef,
    },
    error::BoxError,
    operation::RequestId,
    primitives::Blob,
    types::Trace,
};
use aws_sdk_dynamodb::types::{
    CancellationReason, DeleteRequest, KeysAndAttributes, Put, ReturnValue, TransactWriteItem,
    Update, WriteRequest,
};
use aws_sdk_s3::types::{Delete, ObjectIdentifier};
use aws_sdk_s3vectors::types::PutInputVector;
use aws_smithy_types::retry::RetryConfig;
use cheapkb_documents::ContentError;
use cheapkb_logic::{
    Row, Storage, current_cycle, fit_filterable_metadata, js, next_storage, skew_tolerant_now,
    storage_cost_nano_usd, take_token,
};
use futures::{
    future::{join_all, try_join},
    stream::{self, StreamExt},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    env,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

// S3 Vectors caps the filterable part of a vector's metadata at 2 KB. Title, tags
// and authors share MAX_METADATA_BYTES of it, so the rest of a chunk's metadata fits.
pub const MAX_METADATA_BYTES: usize = 1200;
// Upload and rename share the title limit.
pub const MAX_TITLE_LENGTH: usize = 200;
pub const MCP_PERMISSIONS: [&str; 4] = ["read", "write", "delete", "admin"];
// GetVectors caps at 100 keys per call; PutVectors and DeleteVectors allow 500.
const VECTOR_GET_BATCH: usize = 100;
// Batches an edit holds in memory at once, about 2.5 MB each, however long the document.
const VECTOR_REWRITE_CONCURRENCY: usize = 10;
const VECTOR_DELETE_BATCH: usize = 500;
const CHUNK_DELETE_BACKOFF_MS: u64 = 100;
// Files that land together all write one account row. The waits add up to 3.9 seconds at
// most, so a delete still finishes within its 10 second timeout.
const CONFLICT_ATTEMPTS: u32 = 12;
const CONFLICT_BACKOFF_MS: f64 = 50.0;
// Tries when something other than the race for the row refused the write.
const REFUSED_ATTEMPTS: u32 = 3;
// The upload form's TTL, shared so upload, list and sweeper agree.
pub const REPLACEMENT_TTL_MS: i64 = 15 * 60 * 1000;
// A replacement POST that starts just before its form expires can land this much later.
pub const LATE_REPLACEMENT_GRACE_MS: i64 = 15 * 60 * 1000;
const COHERE_EMBEDDING_MODEL: &str = "us.cohere.embed-v4:0";
const DAY_SECONDS: i64 = 24 * 60 * 60;
const NANO_PER_USD: f64 = 1_000_000_000.0;
const NANO_PER_CENT: f64 = NANO_PER_USD / 100.0;
// queryPerResult was priced at one S3 GET per result; only legacy vectors still need one,
// and the rate is kept so the cost basis stays conservative.
const QUERY_PER_REQUEST: f64 = 5_000.0;
const QUERY_PER_RESULT: f64 = 400.0;
const UPLOAD_PER_REQUEST: f64 = 2_000.0;
const INGEST_PER_DOCUMENT: f64 = 5_000.0;
const TOKEN_HEADER: &str = "x-amzn-bedrock-input-token-count";

/// Reads the billed token count, which the SDK output leaves out.
#[derive(Debug)]
struct CaptureInputTokens(Arc<Mutex<Option<u32>>>);

#[derive(Deserialize)]
struct CohereEmbeddingResponse {
    embeddings: CohereEmbeddings,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CohereEmbeddings {
    ByType { float: Vec<Vec<f32>> },
    Plain(Vec<Vec<f32>>),
}

/// What an edit sets on every vector of a document.
#[derive(Default)]
pub struct DocumentFields<'a> {
    pub authors: Option<&'a Value>,
    pub folder: &'a str,
    pub source_key: Option<&'a str>,
    pub tags: Option<&'a Value>,
    pub title: Option<&'a str>,
}

impl Intercept for CaptureInputTokens {
    fn name(&self) -> &'static str {
        "CaptureInputTokens"
    }

    fn read_before_deserialization(
        &self,
        context: &BeforeDeserializationInterceptorContextRef<'_>,
        _: &RuntimeComponents,
        _: &mut ConfigBag,
    ) -> Result<(), BoxError> {
        let tokens = context.response().headers().get(TOKEN_HEADER);
        *self.0.lock().unwrap() = tokens
            .and_then(parse_int)
            .filter(|tokens| *tokens > 0)
            .and_then(|tokens| u32::try_from(tokens).ok());

        Ok(())
    }
}

/// Sends one event to PostHog under the account's Shoo user id, the web app's distinct id.
/// A no-op without POSTHOG_KEY; analytics failures never fail the pipeline.
pub async fn capture_event(user_id: &str, event: &str, properties: Value) {
    let key = env("POSTHOG_KEY");
    if key.is_empty() || user_id.is_empty() {
        return;
    }
    let body = js::stringify(&json!({
        "api_key": key,
        "distinct_id": user_id,
        "event": event,
        "properties": properties,
    }));
    let url = format!("{}/i/v0/e/", env("POSTHOG_HOST"));
    let response = aws::fetch(
        "POST",
        &url,
        &[("Content-Type", "application/json")],
        body.into_bytes(),
        Duration::from_secs(1),
    );
    match response.await {
        Ok((200..=299, _, _)) => {}
        Ok((status, _, _)) => eprintln!("[posthog] {event} rejected with HTTP {status}"),
        Err(error) => eprintln!("[posthog] Failed to send {event}: {error:#}"),
    }
}

/// Takes one token from the caller's bucket for an operation, refilling hourly. Returns the
/// whole tokens left, or None when the request must be rejected.
pub async fn check_rate_limit(
    user_id: &str,
    table_name: &str,
    operation: &str,
    max_tokens: f64,
    refill_per_hour: f64,
) -> Result<Option<f64>> {
    let key = json!({ "pk": format!("RATE#{user_id}"), "sk": format!("LIMIT#{operation}") });

    let found = dynamo()
        .get_item()
        .table_name(table_name)
        .set_key(item(key.clone()))
        .send()
        .await?;
    let (left, written) = if let Some(bucket) = found.item.map(row) {
        // Within the skew allowance lastRefill never moves back (proofs/Proofs/RateLimit.lean).
        let now = skew_tolerant_now(js::parse_date(text(&bucket, "lastRefill")), now_ms());
        let Some(tokens) = take_token(&bucket, now, max_tokens, refill_per_hour) else {
            return Ok(None);
        };
        let written = dynamo()
            .update_item()
            .table_name(table_name)
            .set_key(item(key.clone()))
            .update_expression("SET tokens = :t, lastRefill = :lr")
            // Two writes in one millisecond share lastRefill, so the tokens read are checked too.
            .condition_expression("lastRefill = :oldLr AND tokens = :oldTokens")
            .set_expression_attribute_values(item(json!({
                ":t": js::number(tokens),
                ":lr": js::iso(now),
                ":oldLr": bucket["lastRefill"],
                ":oldTokens": bucket["tokens"],
            })))
            .send()
            .await
            .map(|_| ())
            .map_err(anyhow::Error::from);
        (tokens.floor(), written)
    } else {
        let mut first = key.clone();
        first["tokens"] = js::number(max_tokens - 1.0);
        first["lastRefill"] = js::iso(now_ms()).into();
        let written = dynamo()
            .put_item()
            .table_name(table_name)
            .set_item(item(first))
            .condition_expression("attribute_not_exists(pk)")
            .send()
            .await
            .map(|_| ())
            .map_err(anyhow::Error::from);
        (max_tokens - 1.0, written)
    };
    match written {
        Ok(()) => return Ok(Some(left)),
        Err(error) if condition_failure(&error).is_some() => {}
        Err(error) => return Err(error),
    }

    // A parallel request just refilled the row, so this one takes its token from what is left.
    let taken = dynamo()
        .update_item()
        .table_name(table_name)
        .set_key(item(key))
        .update_expression("SET tokens = tokens - :one")
        .condition_expression("tokens >= :one")
        .set_expression_attribute_values(item(json!({ ":one": 1 })))
        .return_values(ReturnValue::UpdatedNew)
        .send()
        .await
        .map_err(anyhow::Error::from);
    match taken {
        Ok(output) => {
            let bucket = output.attributes.map(row).unwrap_or_default();
            Ok(Some(float(&bucket, "tokens").floor()))
        }
        Err(error) if condition_failure(&error).is_some() => Ok(None),
        Err(error) => Err(error),
    }
}

/// Whether the account can still spend this cycle.
pub async fn check_usage_limit(user_id: &str, table_name: &str) -> Result<bool> {
    let summary = get_usage_summary(user_id, table_name).await?;

    Ok(summary["paused"] == false)
}

/// Deletes the vectors of the given chunk records.
pub async fn delete_chunk_vectors(
    chunk_items: &[Row],
    vector_bucket_name: &str,
    vector_index_name: &str,
) -> Result<()> {
    let vector_keys: Vec<String> = chunk_items
        .iter()
        .map(|chunk| chunk_id(text(chunk, "sk")))
        .filter(|id| !id.is_empty())
        .collect();
    let deletes = vector_keys.chunks(VECTOR_DELETE_BATCH).map(|keys| {
        aws::vectors()
            .delete_vectors()
            .vector_bucket_name(vector_bucket_name)
            .index_name(vector_index_name)
            .set_keys(Some(keys.to_vec()))
            .send()
    });
    // Every batch settles before a failure is returned, so no delete is still in flight.
    for deleted in join_all(deletes).await {
        deleted?;
    }

    Ok(())
}

/// Releases the claims a deleted or replaced document held on its file hashes, so the
/// same bytes can be uploaded again. A claim another document took since is left.
pub async fn delete_content_claims(
    document: &Row,
    hashes: &[&str],
    table_name: &str,
) -> Result<()> {
    let mut seen = HashSet::new();
    for hash in hashes {
        if hash.is_empty() || !seen.insert(hash) {
            continue;
        }
        let deleted = dynamo()
            .delete_item()
            .table_name(table_name)
            .set_key(item(json!({
                "pk": format!("USER#{}", text(document, "userId")),
                "sk": format!("CONTENT#{hash}"),
            })))
            .condition_expression("documentId = :id")
            .set_expression_attribute_values(item(json!({ ":id": doc_id(text(document, "pk")) })))
            .send()
            .await
            .map_err(anyhow::Error::from);
        if let Err(error) = deleted
            && condition_failure(&error).is_none()
        {
            return Err(error);
        }
    }

    Ok(())
}

/// Batch deletes chunk records 25 at a time, retrying unprocessed items.
/// Fails when some records are still left after three attempts.
pub async fn delete_document_chunk_records(chunk_items: &[Row], table_name: &str) -> Result<()> {
    for batch in chunk_items.chunks(25) {
        let mut requests: Vec<WriteRequest> = batch
            .iter()
            .map(|chunk| delete_request(&chunk["pk"], &chunk["sk"]))
            .collect::<Result<_>>()?;

        for attempt in 0..3 {
            // Back off before resending throttled items so retries don't hammer the
            // same throttling window.
            if attempt > 0 {
                delay_ms(CHUNK_DELETE_BACKOFF_MS << (attempt - 1)).await;
            }
            requests = dynamo()
                .batch_write_item()
                .request_items(table_name, requests)
                .send()
                .await?
                .unprocessed_items
                .and_then(|mut tables| tables.remove(table_name))
                .unwrap_or_default();
            if requests.is_empty() {
                break;
            }
        }
        ensure!(
            requests.is_empty(),
            "Failed to delete DynamoDB chunk records"
        );
    }

    Ok(())
}

pub async fn delete_document_s3_data(document_id: &str, storage_bucket_name: &str) -> Result<()> {
    delete_s3_prefix(&format!("chunks/{document_id}/"), storage_bucket_name).await?;
    delete_s3_prefix(&format!("parsed/{document_id}/"), storage_bucket_name).await?;

    Ok(())
}

/// Deletes all of a document's vectors and returns its chunk records.
/// Callers pass the records to delete_document_chunk_records afterwards.
pub async fn delete_document_vectors(
    document_id: &str,
    table_name: &str,
    vector_bucket_name: &str,
    vector_index_name: &str,
) -> Result<Vec<Row>> {
    let chunk_items = list_document_chunk_items(document_id, table_name).await?;
    delete_chunk_vectors(&chunk_items, vector_bucket_name, vector_index_name).await?;

    Ok(chunk_items)
}

/// Deletes every object version and delete marker under a prefix.
/// Returns the number of versions removed; used by delete and cleanup flows.
pub async fn delete_s3_prefix(prefix: &str, storage_bucket_name: &str) -> Result<usize> {
    let mut key_marker = None;
    let mut version_id_marker = None;
    let mut count = 0;

    loop {
        let list = aws::s3()
            .list_object_versions()
            .bucket(storage_bucket_name)
            .prefix(prefix)
            .set_key_marker(key_marker)
            .set_version_id_marker(version_id_marker)
            .send()
            .await?;
        let versions = list
            .versions()
            .iter()
            .map(|version| (version.key(), version.version_id()));
        let markers = list
            .delete_markers()
            .iter()
            .map(|marker| (marker.key(), marker.version_id()));
        let objects = versions
            .chain(markers)
            .map(|(key, version_id)| {
                ObjectIdentifier::builder()
                    .key(key.unwrap_or_default())
                    .set_version_id(version_id.map(str::to_owned))
                    .build()
            })
            .collect::<Result<Vec<_>, _>>()?;
        if objects.is_empty() {
            return Ok(count);
        }

        count += objects.len();
        let response = aws::s3()
            .delete_objects()
            .bucket(storage_bucket_name)
            .delete(
                Delete::builder()
                    .set_objects(Some(objects))
                    .quiet(true)
                    .build()?,
            )
            .send()
            .await?;
        ensure!(response.errors().is_empty(), "Failed to delete S3 versions");
        if list.is_truncated != Some(true) || list.next_key_marker.is_none() {
            return Ok(count);
        }
        key_marker = list.next_key_marker;
        version_id_marker = list.next_version_id_marker;
    }
}

/// Loads the deploy-owned default plan, or None when it is missing. Read fresh on
/// every call so a lowered allowance is enforced at once.
pub async fn get_default_plan(plans_table_name: Option<&str>) -> Result<Option<Row>> {
    let result = dynamo()
        .get_item()
        .table_name(plans_table_name.map_or_else(|| env("PLANS_TABLE_NAME"), str::to_owned))
        .set_key(item(
            json!({ "pk": format!("PLAN#{}", default_plan_id()), "sk": "PLAN" }),
        ))
        .send()
        .await?;

    Ok(result.item.map(row))
}

/// Loads a document's META row, or None when it does not exist. Consistent unless a
/// caller that tolerates staleness opts out to halve the read cost.
/// Used by the pipeline stages, update handler and S3 adapters to decide on writes.
pub async fn get_document(
    document_id: &str,
    table_name: &str,
    consistent_read: bool,
) -> Result<Option<Row>> {
    let result = dynamo()
        .get_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .consistent_read(consistent_read)
        .send()
        .await?;

    Ok(result.item.map(row))
}

/// Reads document rows strongly, 100 per call, keyed by document id. A folder-limited search
/// and list check each result against its row, which a move updates before the index settles.
pub async fn get_documents_by_id(
    document_ids: &[&str],
    table_name: &str,
) -> Result<HashMap<String, Row>> {
    let mut rows = HashMap::new();
    let mut seen = HashSet::new();
    let ids: Vec<&str> = document_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    for batch in ids.chunks(100) {
        let mut keys: Vec<_> = batch
            .iter()
            .filter_map(|id| item(json!({ "pk": format!("DOC#{id}"), "sk": "META" })))
            .collect();
        for _ in 0..3 {
            let result = dynamo()
                .batch_get_item()
                .request_items(
                    table_name,
                    KeysAndAttributes::builder()
                        .set_keys(Some(keys))
                        .consistent_read(true)
                        .build()?,
                )
                .send()
                .await?;
            let found = result
                .responses
                .and_then(|mut tables| tables.remove(table_name));
            for document in found.into_iter().flatten().map(row) {
                rows.insert(doc_id(text(&document, "pk")), document);
            }
            keys = result
                .unprocessed_keys
                .and_then(|mut tables| tables.remove(table_name))
                .map(|unprocessed| unprocessed.keys)
                .unwrap_or_default();
            if keys.is_empty() {
                break;
            }
        }
        ensure!(keys.is_empty(), "Failed to read documents");
    }

    Ok(rows)
}

/// Returns the user's account profile, creating it on the default plan once.
/// Used by get_usage_summary so every caller has an account row.
pub async fn get_or_create_account(user_id: &str, table_name: &str) -> Result<Row> {
    let key = json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": "PROFILE" });
    let read = || {
        dynamo()
            .get_item()
            .table_name(table_name)
            .set_key(item(key.clone()))
            .send()
    };
    if let Some(existing) = read().await?.item {
        return Ok(row(existing));
    }

    let now = js::iso(now_ms());
    let default_plan = get_default_plan(None).await?.unwrap_or_default();
    let account = json!({
        "pk": key["pk"],
        "sk": key["sk"],
        "planId": some(&default_plan, "planId").cloned().unwrap_or(default_plan_id().into()),
        "priceMonthlyCents": js::number(float(&default_plan, "priceMonthlyCents")),
        "monthlyAllowanceCents": js::number(float(&default_plan, "monthlyAllowanceCents")),
        "storageBytes": 0,
        "storageCostCycleStart": now,
        "storageCostNano": 0,
        "storageCostUpdatedAt": now,
        "createdAt": now,
        "updatedAt": now,
    });
    let created = dynamo()
        .put_item()
        .table_name(table_name)
        .set_item(item(account.clone()))
        .condition_expression("attribute_not_exists(pk)")
        .send()
        .await
        .map_err(anyhow::Error::from);
    match created {
        Ok(_) => Ok(into_row(account)),
        Err(error) if condition_failure(&error).is_some() => read()
            .await?
            .item
            .map(row)
            .ok_or_else(|| anyhow!("Account profile not found")),
        Err(error) => Err(error),
    }
}

/// Builds the current billing cycle's spend, storage and allowance summary.
/// Served by the usage handler and used by check_usage_limit.
pub async fn get_usage_summary(user_id: &str, table_name: &str) -> Result<Value> {
    // The plan is still read fresh on every call, alongside the account it does not depend on.
    let (account, plan) = try_join(
        get_or_create_account(user_id, table_name),
        get_default_plan(None),
    )
    .await?;
    let plan = plan.unwrap_or_default();
    let storage_updated_at = js::parse_date(text(&account, "storageCostUpdatedAt"));
    let now = skew_tolerant_now(storage_updated_at, now_ms());
    let created_at = js::parse_date(text(&account, "createdAt"))
        .ok_or_else(|| anyhow!("Account profile has no creation time"))?;
    let (start_ms, end_ms) = current_cycle(created_at, now);

    let spent_nano = sum_usage_nano(
        user_id,
        table_name,
        &day_key(start_ms),
        &day_key(end_ms - 1),
    )
    .await?;

    let storage_bytes = float(&account, "storageBytes");
    let tracked_since = storage_updated_at.filter(|updated_at| {
        starts_same_day(text(&account, "storageCostCycleStart"), start_ms)
            && (start_ms..=now).contains(updated_at)
    });
    let storage_nano = match tracked_since {
        Some(updated_at) => {
            float(&account, "storageCostNano")
                + storage_cost_nano_usd(storage_bytes, (now - updated_at) as f64 / 1000.0)
        }
        None => storage_cost_nano_usd(storage_bytes, (now - start_ms) as f64 / 1000.0),
    };
    let total_spent_nano = spent_nano + storage_nano;
    let allowance_nano = float(&plan, "monthlyAllowanceCents") * NANO_PER_CENT;
    let used_percent = if allowance_nano > 0.0 {
        (total_spent_nano / allowance_nano * 100.0).min(999.0)
    } else {
        0.0
    };
    let plan_id = some(&plan, "planId").cloned();
    let plan_label = some(&plan, "label").cloned();

    Ok(json!({
        "planId": plan_id.unwrap_or(default_plan_id().into()),
        "planLabel": plan_label.unwrap_or(default_plan_id().into()),
        "priceMonthlyUsd":
            js::number(float(&plan, "priceMonthlyCents") * NANO_PER_CENT / NANO_PER_USD),
        "allowanceUsd": js::number(allowance_nano / NANO_PER_USD),
        "spentUsd": js::number(total_spent_nano / NANO_PER_USD),
        "storageUsd": js::number(storage_nano / NANO_PER_USD),
        "pctUsed": js::number(used_percent),
        "paused": total_spent_nano >= allowance_nano,
        "resetAt": js::iso(end_ms),
        "storageBytes": js::number(storage_bytes),
    }))
}

/// Calls the Cohere embedding model and returns one vector per input, plus the billed input
/// tokens, which the caller passes to record_embed_usage. Without retries, a refusal comes back
/// at once instead of after the SDK's own waits.
pub async fn invoke_embedding_model(
    body: String,
    model_id: &str,
    has_retries: bool,
    user_id: &str,
    accounts_table_name: &str,
    operation: &str,
    modality: &str,
) -> Result<(Vec<Vec<f32>>, Option<u32>)> {
    let input_tokens = Arc::new(Mutex::new(None));
    let mut config = aws_sdk_bedrockruntime::config::Builder::new();
    if !has_retries {
        config = config.retry_config(RetryConfig::disabled());
    }
    let response = aws::bedrock()
        .invoke_model()
        .model_id(model_id)
        .content_type("application/json")
        .accept("application/json")
        .request_metadata(js::stringify(&json!({
            "cheapkbEmbeddingModel": model_id,
            "cheapkbInputModality": modality,
            "cheapkbOperation": operation,
            "cheapkbStage": env::var("DEPLOYMENT_STAGE").unwrap_or("unknown".to_owned()),
            "cheapkbUsageCategory": "embed",
            "cheapkbUserId": user_id,
        })))
        .trace(Trace::Enabled)
        .body(Blob::new(body))
        .customize()
        .interceptor(CaptureInputTokens(input_tokens.clone()))
        .config_override(config)
        .send()
        .await?;
    let input_tokens = *input_tokens.lock().unwrap();
    if input_tokens.is_none() {
        eprintln!(
            "[{operation}] Bedrock response omitted its input token count (request {})",
            response.request_id().unwrap_or("unknown")
        );
    }

    let embeddings = match serde_json::from_slice(response.body().as_ref()) {
        Ok(CohereEmbeddingResponse {
            embeddings: CohereEmbeddings::ByType { float } | CohereEmbeddings::Plain(float),
        }) => float,
        Err(error) => {
            eprintln!("[{operation}] Unreadable Bedrock response: {error}");
            Vec::new()
        }
    };
    let dimension = embedding_dimension();
    if embeddings.is_empty() || embeddings.iter().any(|vector| vector.len() != dimension) {
        // Bedrock bills a bad response too, so its usage write lands before the error.
        record_embed_usage(user_id, accounts_table_name, input_tokens).await?;
        bail!("Cohere Embed v4 returned an invalid {dimension}D vector");
    }

    Ok((embeddings, input_tokens))
}

/// Lists every chunk record of a document, following DynamoDB pagination.
/// Used by delete_document_vectors and by the update handler before a retag.
pub async fn list_document_chunk_items(document_id: &str, table_name: &str) -> Result<Vec<Row>> {
    let mut chunk_items = Vec::new();
    let mut last_key = None;

    loop {
        let page = dynamo()
            .query()
            .table_name(table_name)
            .key_condition_expression("pk = :pk AND begins_with(sk, :prefix)")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("DOC#{document_id}"),
                ":prefix": "CHUNK#",
            })))
            // An edit or move right after indexing must see every chunk the row already counts.
            .consistent_read(true)
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        chunk_items.extend(page.items.into_iter().flatten().map(row));
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return Ok(chunk_items);
        }
    }
}

/// Bills the input tokens of one Bedrock call, when it reported any.
pub async fn record_embed_usage(
    user_id: &str,
    accounts_table_name: &str,
    input_tokens: Option<u32>,
) -> Result<()> {
    let Some(input_tokens) = input_tokens else {
        return Ok(());
    };

    record_usage(
        user_id,
        accounts_table_name,
        "embed",
        input_tokens.into(),
        None,
    )
    .await
}

/// Adds one search and the results it returned to the user's daily usage row in one write.
/// Called by the query function; a search without results leaves queryResults untouched.
pub async fn record_query_usage(
    user_id: &str,
    table_name: &str,
    result_count: usize,
) -> Result<()> {
    let now = now_ms();
    let day = day_key(now);
    let cost_nano = QUERY_PER_REQUEST + result_count as f64 * QUERY_PER_RESULT;
    let mut results = "";
    let mut values = json!({
        ":one": 1,
        ":c": js::number(cost_nano),
        ":zero": 0,
        ":day": day,
        ":t": js::iso(now),
        ":ttl": now.div_euclid(1000) + 90 * DAY_SECONDS,
    });
    if result_count > 0 {
        results = "queryResults = if_not_exists(queryResults, :zero) + :n, ";
        values[":n"] = result_count.into();
    }
    dynamo()
        .update_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("ACCOUNT#{user_id}"), "sk": format!("USAGE#{day}") }),
        ))
        .update_expression(format!("SET queryOps = if_not_exists(queryOps, :zero) + :one, {results}costNano = if_not_exists(costNano, :zero) + :c, #day = :day, updatedAt = :t, #ttl = :ttl"))
        .set_expression_attribute_names(names([("#day", "day"), ("#ttl", "ttl")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await?;

    Ok(())
}

/// Records a pipeline stage failure on its document, marking it FAILED on the third
/// attempt. A deleted document has nothing left to record the error on.
pub async fn record_stage_error(
    document_id: &str,
    table_name: &str,
    step: &str,
    error: &anyhow::Error,
    attempt: i64,
) -> Result<()> {
    let now = js::iso(now_ms());
    let failed = attempt >= 3;
    // The private log keeps the real cause; the document only shows a safe summary.
    eprintln!("[pipeline] {step} failed for {document_id}: {error:#}");
    // Raw SDK messages can name buckets and ARNs, so only content errors are shown.
    let last_error = match error.downcast_ref::<ContentError>() {
        // Parser messages can repeat the file, so a long one would not fit the item.
        Some(ContentError(message)) => slice(message, 500),
        None if step == "EMBEDDING" => "Embedding failed. Reindex to try again.".to_owned(),
        None => "Processing failed. Reindex to try again.".to_owned(),
    };

    let mut values = json!({
        ":deleting": "DELETING",
        ":e": last_error,
        ":r": attempt,
        ":f": step,
        ":t": now,
    });
    if failed {
        values[":s"] = "FAILED".into();
    }
    let updated = dynamo()
        .update_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .return_values(ReturnValue::AllOld)
        .update_expression(if failed {
            "SET #s = :s, lastError = :e, retryCount = :r, failedStep = :f, updatedAt = :t"
        } else {
            "SET lastError = :e, retryCount = :r, failedStep = :f, updatedAt = :t"
        })
        .condition_expression("attribute_exists(pk) AND #s <> :deleting")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await
        .map_err(anyhow::Error::from);
    let previous = match updated {
        Ok(output) => output.attributes.map(row).unwrap_or_default(),
        Err(error) if condition_failure(&error).is_some() => return Ok(()),
        Err(error) => return Err(error),
    };
    if failed && text(&previous, "status") != "FAILED" {
        let mut properties = json!({ "document_id": document_id });
        if let Some(mime_type) = previous.get("mimeType") {
            properties["mime_type"] = mime_type.clone();
        }
        properties["step"] = step.into();
        capture_event(text(&previous, "userId"), "document_failed", properties).await;
    }

    if failed {
        println!("[pipeline] Marked {document_id} as FAILED in {step} after {attempt} attempts");
    } else {
        println!("[pipeline] {step} retry {attempt}/3 for {document_id}");
    }

    Ok(())
}

/// Adds billable units to the user's daily usage row, once per operation_id.
/// Called by the upload, ingest and embed functions.
pub async fn record_usage(
    user_id: &str,
    table_name: &str,
    category: &str,
    units: f64,
    operation_id: Option<&str>,
) -> Result<()> {
    if units <= 0.0 {
        return Ok(());
    }

    // embedTokens tracks input tokens (not chunk count) so cost is based on
    // the configured embedding model price per 1M input tokens.
    let (field, cost_nano) = match category {
        "upload" => ("uploadOps", units * UPLOAD_PER_REQUEST),
        "ingest" => ("ingestOps", units * INGEST_PER_DOCUMENT),
        _ => (
            "embedTokens",
            (units * embedding_price_per_token() * NANO_PER_USD + 0.5).floor(),
        ),
    };
    let now = now_ms();
    let day = day_key(now);
    let pk = format!("ACCOUNT#{user_id}");
    let ttl = now.div_euclid(1000) + 90 * DAY_SECONDS;
    let key = item(json!({ "pk": pk, "sk": format!("USAGE#{day}") }));
    let expression = format!(
        "SET {field} = if_not_exists({field}, :zero) + :u, costNano = if_not_exists(costNano, :zero) + :c, #day = :day, updatedAt = :t, #ttl = :ttl"
    );
    let attribute_names = names([("#day", "day"), ("#ttl", "ttl")]);
    let values = item(json!({
        ":u": js::number(units),
        ":c": js::number(cost_nano),
        ":zero": 0,
        ":day": day,
        ":t": js::iso(now),
        ":ttl": ttl,
    }));
    let Some(operation_id) = operation_id else {
        dynamo()
            .update_item()
            .table_name(table_name)
            .set_key(key)
            .update_expression(expression)
            .set_expression_attribute_names(attribute_names)
            .set_expression_attribute_values(values)
            .send()
            .await?;
        return Ok(());
    };

    let event_key = json!({ "pk": pk, "sk": format!("USAGEEVENT#{operation_id}") });
    let mut event = event_key.clone();
    event["ttl"] = ttl.into();
    let transact_items = vec![
        TransactWriteItem::builder()
            .update(
                Update::builder()
                    .table_name(table_name)
                    .set_key(key)
                    .update_expression(expression)
                    .set_expression_attribute_names(attribute_names)
                    .set_expression_attribute_values(values)
                    .build()?,
            )
            .build(),
        TransactWriteItem::builder()
            .put(
                Put::builder()
                    .table_name(table_name)
                    .set_item(item(event))
                    .condition_expression("attribute_not_exists(pk)")
                    .build()?,
            )
            .build(),
    ];
    // Files that land together share the day's row. The marker keeps a repeat from counting twice.
    let mut attempt = 0;
    loop {
        let written = dynamo()
            .transact_write_items()
            .set_transact_items(Some(transact_items.clone()))
            .send()
            .await
            .map_err(anyhow::Error::from);
        let Err(error) = written else {
            return Ok(());
        };
        let Some(reasons) = cancellation_reasons(&error) else {
            return Err(error);
        };
        let existing = dynamo()
            .get_item()
            .table_name(table_name)
            .set_key(item(event_key.clone()))
            .consistent_read(true)
            .send()
            .await?;
        if existing.item.is_some() {
            return Ok(());
        }
        let is_conflict = reasons
            .iter()
            .any(|reason| reason.code() == Some("TransactionConflict"));
        attempt += 1;
        if !is_conflict || attempt == CONFLICT_ATTEMPTS {
            return Err(error);
        }
        wait_after_conflict(attempt - 1).await;
    }
}

/// Refunds a batch a bulk delete just marked with one write of the account row, under the operation
/// ids its cleanups check. When it fails nothing is written, and each cleanup refunds its own.
pub async fn refund_marked(user_id: &str, marked: &[Row]) {
    // Whoever marked a document DELETING earlier may have refunded it already.
    let documents: Vec<&Row> = marked
        .iter()
        .filter(|document| {
            text(document, "status") != "DELETING" && float(document, "countedBytes") > 0.0
        })
        .collect();
    let bytes: f64 = documents
        .iter()
        .map(|document| float(document, "countedBytes"))
        .sum();
    let table_name = env("ACCOUNTS_TABLE_NAME");
    let refunded = async {
        let operations = documents
            .iter()
            .map(|document| {
                let document_id = doc_id(text(document, "pk"));
                let operation = Put::builder()
                    .table_name(&table_name)
                    .set_item(item(json!({
                        "pk": format!("ACCOUNT#{user_id}"),
                        "sk": format!("STORAGE#delete:{document_id}"),
                        "ttl": now_ms().div_euclid(1000) + 90 * DAY_SECONDS,
                    })))
                    .condition_expression("attribute_not_exists(pk)")
                    .build()?;
                Ok(TransactWriteItem::builder().put(operation).build())
            })
            .collect::<Result<_>>()?;
        update_storage_bytes(user_id, &table_name, -bytes, None, operations, None, None).await
    };
    if let Err(error) = refunded.await {
        eprintln!("[storage] Left a bulk refund to the cleanups: {error:#}");
    }
}

/// Sets the tags and folder on a document's vectors and returns how many were rewritten.
/// PutVectors replaces metadata, so each vector is fetched and re-put whole with its embedding.
pub async fn rewrite_document_vectors(
    chunk_items: &[Row],
    fields: &DocumentFields<'_>,
    vector_bucket_name: &str,
    vector_index_name: &str,
) -> Result<usize> {
    let vector_keys: Vec<String> = chunk_items
        .iter()
        .map(|chunk| chunk_id(text(chunk, "sk")))
        .filter(|id| !id.is_empty())
        .collect();
    let batches = vector_keys.chunks(VECTOR_GET_BATCH).map(async |keys| {
        let existing = aws::vectors()
            .get_vectors()
            .vector_bucket_name(vector_bucket_name)
            .index_name(vector_index_name)
            .set_keys(Some(keys.to_vec()))
            .return_data(true)
            .return_metadata(true)
            .send()
            .await?;

        let vectors = existing
            .vectors
            .into_iter()
            // A chunk with no text is never embedded, so it has no vector to rewrite.
            .filter(|vector| !vector.key.is_empty() && vector.data.is_some())
            .map(|vector| {
                let metadata = vector.metadata.as_ref().map(from_document);
                PutInputVector::builder()
                    .key(vector.key)
                    .set_data(vector.data)
                    .metadata(to_document(&apply_document_fields(metadata, fields)))
                    .build()
            })
            .collect::<Result<Vec<_>, _>>()?;
        let count = vectors.len();
        if count > 0 {
            aws::vectors()
                .put_vectors()
                .vector_bucket_name(vector_bucket_name)
                .index_name(vector_index_name)
                .set_vectors(Some(vectors))
                .send()
                .await?;
        }

        anyhow::Ok(count)
    });

    // Every batch settles before a failure is returned, so no stale put lands after
    // the caller releases its update lease.
    stream::iter(batches)
        .buffered(VECTOR_REWRITE_CONCURRENCY)
        .collect::<Vec<_>>()
        .await
        .into_iter()
        .sum()
}

/// Sets a pipeline document's status and resets its failure fields, unless it is gone or
/// being deleted.
pub async fn set_document_status(
    document_id: &str,
    table_name: &str,
    status: &str,
    now: &str,
) -> Result<()> {
    dynamo()
        .update_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, updatedAt = :t, lastError = :null, retryCount = :zero, failedStep = :null")
        .condition_expression("attribute_exists(pk) AND #s <> :deleting")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":deleting": "DELETING",
            ":null": null,
            ":s": status,
            ":t": now,
            ":zero": 0,
        })))
        .send()
        .await?;

    Ok(())
}

/// Moves a document into the parse or chunk stage. Reindex and replacement leave EMBEDDED
/// first, so an EMBEDDED document means a late redelivery, refused like a deleted one.
/// A `parsed_after` refuses a document reset since then. Returns the updated row, so a stage
/// does not read it again.
pub async fn start_stage(
    document_id: &str,
    table_name: &str,
    status: &str,
    now: &str,
    parsed_after: Option<&str>,
) -> Result<Row> {
    let mut values = json!({
        ":deleting": "DELETING",
        ":embedded": "EMBEDDED",
        ":s": status,
        ":t": now,
    });
    if let Some(parsed_after) = parsed_after {
        values[":parsedAfter"] = parsed_after.into();
    }
    let output = dynamo()
        .update_item()
        .table_name(table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .return_values(ReturnValue::AllNew)
        .update_expression("SET #s = :s, updatedAt = :t")
        .condition_expression(if parsed_after.is_some() {
            "attribute_exists(pk) AND NOT #s IN (:deleting, :embedded) AND (attribute_not_exists(reindexedAt) OR reindexedAt = :parsedAfter)"
        } else {
            "attribute_exists(pk) AND NOT #s IN (:deleting, :embedded)"
        })
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(values))
        .send()
        .await?;

    Ok(output.attributes.map(row).unwrap_or_default())
}

/// Adds delta_bytes to the account's storage and accrued cost, once per operation_id.
/// also_write commits atomically with it; expected_bytes skips it unless the total matches.
/// Returns false, writing nothing, when growth would take the total past cap_bytes.
pub async fn update_storage_bytes(
    user_id: &str,
    table_name: &str,
    delta_bytes: f64,
    operation_id: Option<&str>,
    also_write: Vec<TransactWriteItem>,
    expected_bytes: Option<f64>,
    cap_bytes: Option<f64>,
) -> Result<bool> {
    // A paired write must still run, with its condition, when the bytes do not change.
    if delta_bytes == 0.0 && also_write.is_empty() {
        return Ok(true);
    }
    let pk = format!("ACCOUNT#{user_id}");
    let profile_key = json!({ "pk": pk, "sk": "PROFILE" });
    let operation_key = operation_id.map(|id| json!({ "pk": pk, "sk": format!("STORAGE#{id}") }));

    for attempt in 0..CONFLICT_ATTEMPTS {
        if let Some(operation_key) = &operation_key {
            let existing = dynamo()
                .get_item()
                .table_name(table_name)
                .set_key(item(operation_key.clone()))
                .consistent_read(true)
                .send()
                .await?;
            if existing.item.is_some() {
                return Ok(true);
            }
        }

        let result = dynamo()
            .get_item()
            .table_name(table_name)
            .set_key(item(profile_key.clone()))
            .consistent_read(true)
            .send()
            .await?;
        let account = result
            .item
            .map(row)
            .ok_or_else(|| anyhow!("Account profile not found"))?;
        let next = next_storage(&account, delta_bytes, cap_bytes, expected_bytes, now_ms());
        let (bytes, cost, cycle_start_ms, clamped, now) = match next {
            Storage::Unchanged => return Ok(true),
            Storage::OverCap => return Ok(false),
            Storage::Write {
                bytes,
                cost,
                cycle_start_ms,
                clamped,
                now_ms,
            } => (bytes, cost, cycle_start_ms, clamped, now_ms),
        };
        if clamped {
            eprintln!("[storage] Clamped negative storage of {user_id} to 0");
        }

        let mut values = json!({
            ":cost": js::number(cost),
            ":currentBytes": js::number(float(&account, "storageBytes")),
            ":cycleStart": js::iso(cycle_start_ms),
            ":nextBytes": js::number(bytes),
            ":now": js::iso(now),
        });
        let previous_update = text(&account, "storageCostUpdatedAt");
        if !previous_update.is_empty() {
            values[":previousUpdate"] = previous_update.into();
        }
        let mut transact_items = vec![
            TransactWriteItem::builder()
                .update(
                    Update::builder()
                        .table_name(table_name)
                        .set_key(item(profile_key.clone()))
                        .update_expression("SET storageBytes = :nextBytes, storageCostNano = :cost, storageCostUpdatedAt = :now, storageCostCycleStart = :cycleStart, updatedAt = :now")
                        .condition_expression(if previous_update.is_empty() {
                            "storageBytes = :currentBytes AND attribute_not_exists(storageCostUpdatedAt)"
                        } else {
                            "storageBytes = :currentBytes AND storageCostUpdatedAt = :previousUpdate"
                        })
                        .set_expression_attribute_values(item(values))
                        .build()?,
                )
                .build(),
        ];
        transact_items.extend(also_write.clone());
        if let Some(operation_key) = &operation_key {
            let mut operation = operation_key.clone();
            operation["ttl"] = (now.div_euclid(1000) + 90 * DAY_SECONDS).into();
            transact_items.push(
                TransactWriteItem::builder()
                    .put(
                        Put::builder()
                            .table_name(table_name)
                            .set_item(item(operation))
                            .condition_expression("attribute_not_exists(pk)")
                            .build()?,
                    )
                    .build(),
            );
        }

        let written = dynamo()
            .transact_write_items()
            .set_transact_items(Some(transact_items))
            .send()
            .await
            .map_err(anyhow::Error::from);
        let Err(error) = written else {
            return Ok(true);
        };
        let Some(reasons) = cancellation_reasons(&error) else {
            return Err(error);
        };
        let attempts = if lost_account_row(reasons) {
            CONFLICT_ATTEMPTS
        } else {
            REFUSED_ATTEMPTS
        };
        if attempt + 1 >= attempts {
            break;
        }
        wait_after_conflict(attempt).await;
    }

    bail!("Storage usage changed concurrently")
}

pub fn account_id(pk: &str) -> String {
    pk.replacen("ACCOUNT#", "", 1)
}

pub fn chunk_id(sk: &str) -> String {
    sk.replacen("CHUNK#", "", 1)
}

/// The document's identity within its owner: folder, file name and type. Upload and move
/// key the file-name row by it; a top-level document keeps the key it had before folders.
pub fn create_dedupe_key(user_id: &str, folder: &str, filename: &str, mime_type: &str) -> String {
    sha256_hex(&format!("{user_id}\0{folder}{filename}\0{mime_type}"))
}

/// The file as text, without a leading byte order mark. Bad bytes become U+FFFD.
pub fn decode_text(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);

    text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned()
}

/// Reads a /tags/{name} path's tag name, or returns a 400 response when it is invalid.
pub fn decode_tag_name(event: &Value) -> Result<String, Value> {
    let raw = event["pathParameters"]["name"].as_str().unwrap_or("");
    let Some(decoded) = decode_uri_component(raw) else {
        return Err(error_response(
            400,
            "Tag name contains invalid URL encoding",
        ));
    };
    let name = js::trim(&decoded);
    if name.is_empty() {
        return Err(error_response(400, "Tag name is required"));
    }

    Ok(name.to_owned())
}

/// decodeURIComponent, or None where JavaScript throws.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((byte, tail)) = rest.split_first() {
        if *byte != b'%' {
            bytes.push(*byte);
            rest = tail;
            continue;
        }
        let (code, tail) = tail.split_at_checked(2)?;
        bytes.extend(hex::decode(code).ok()?);
        rest = tail;
    }

    String::from_utf8(bytes).ok()
}

pub fn default_plan_id() -> String {
    env::var("DEFAULT_PLAN_ID").unwrap_or("basic".to_owned())
}

pub fn doc_id(pk: &str) -> String {
    pk.replacen("DOC#", "", 1)
}

pub fn embedding_dimension() -> usize {
    usize::try_from(env_int("EMBEDDING_DIMENSION", 1024)).unwrap_or(1024)
}

pub fn embedding_model() -> String {
    env::var("BEDROCK_EMBEDDING_MODEL").unwrap_or(COHERE_EMBEDDING_MODEL.to_owned())
}

/// A JSON API response that carries one error message.
pub fn error_response(status: u16, message: &str) -> Value {
    json_response(status, json!({ "error": message }))
}

/// Reads an environment variable, or "" when it is unset.
pub fn env(name: &str) -> String {
    env::var(name).unwrap_or_default()
}

/// Reads a whole-number setting, or the default when it is unset or not a number.
pub fn env_int(name: &str, default: i64) -> i64 {
    parse_int(&env(name)).unwrap_or(default)
}

/// Returns the caller's user id, which the API's Lambda authorizer verified, and the folder
/// their key is limited to. Handlers return the 401 response as-is.
pub fn extract_user_id(event: &Value) -> Result<(String, String), Value> {
    let authorizer = &event["requestContext"]["authorizer"]["lambda"];
    let user_id = authorizer["userId"].as_str().unwrap_or("");
    if user_id.is_empty() {
        return Err(error_response(401, "Missing authorization token"));
    }

    // Only the MCP server sets folder, for a key limited to one; "" is the whole account.
    Ok((
        user_id.to_owned(),
        authorizer["folder"].as_str().unwrap_or("").to_owned(),
    ))
}

/// A number field of a row, or 0 when it is missing.
pub fn float(row: &Row, key: &str) -> f64 {
    row.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

/// True once the parse stage has written a document's text, so reindex can re-chunk it
/// and the preview can link its Markdown.
pub fn has_parsed_text(status: &str, failed_step: &str) -> bool {
    matches!(
        status,
        "PARSED" | "CHUNKING" | "CHUNKED" | "EMBEDDING" | "EMBEDDED"
    ) || (status == "FAILED" && matches!(failed_step, "CHUNKING" | "EMBEDDING"))
}

/// The token after "Bearer " in the Authorization header, or "" when there is none.
pub fn bearer_token(event: &Value) -> &str {
    let header = event["headers"]["authorization"].as_str().unwrap_or("");
    match header.split_at_checked(7) {
        Some((scheme, token)) if scheme.eq_ignore_ascii_case("bearer ") => token,
        _ => "",
    }
}

/// The object inside a JSON value, or an empty one.
pub fn into_row(value: Value) -> Row {
    match value {
        Value::Object(fields) => fields,
        _ => Row::new(),
    }
}

/// Checks a tags or authors list: at most 20 strings of at most 100 characters.
/// Upload and update share it so both accept the same lists.
pub fn is_short_string_array(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items.len() <= 20
            && items
                .iter()
                .all(|item| item.as_str().is_some_and(|text| js::len(text) <= 100))
    })
}

/// A JSON API response.
pub fn json_response(status: u16, body: Value) -> Value {
    json!({
        "statusCode": status,
        "headers": { "Content-Type": "application/json" },
        "body": js::stringify(&body),
    })
}

/// Checks the leading magic bytes match the declared image MIME type.
/// Used by the parse stage for uploads and the query handler for data URIs.
pub fn matches_image_signature(bytes: &[u8], mime_type: &str) -> bool {
    match mime_type {
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

// Upload, ingest and embed share these limits. Cohere embeds an image of at most
// 5 MB, so a larger image setting is clamped here.
pub fn max_image_upload_bytes() -> i64 {
    env_int("MAX_IMAGE_UPLOAD_BYTES", 5_242_880).min(5 * 1024 * 1024)
}

pub fn max_storage_bytes() -> i64 {
    env_int("MAX_STORAGE_BYTES", 1_073_741_824)
}

pub fn max_upload_bytes() -> i64 {
    env_int("MAX_UPLOAD_BYTES", 52_428_800)
}

/// UTF-8 size of the searchable metadata, measured the same way as the web client.
/// Used by the upload and update handlers to hold title, tags and authors to budget.
pub fn metadata_bytes(
    title: Option<&Value>,
    tags: Option<&Value>,
    authors: Option<&Value>,
) -> usize {
    let present = |value: Option<&Value>, missing: Value| {
        value
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(missing)
    };

    js::stringify(&json!([
        present(title, "".into()),
        present(tags, json!([])),
        present(authors, json!([])),
    ]))
    .len()
}

/// Milliseconds since 1970, like Date.now().
pub fn now_ms() -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64);
    #[cfg(feature = "harness")]
    let now = now + crate::bridge::clock_offset_ms();

    now
}

/// A JSON object without its missing fields, as JSON.stringify leaves out undefined ones.
pub fn object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    fields
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), value?)))
        .collect()
}

/// A field for `object` that is null when the row has none.
pub fn or_null(row: &Row, key: &str) -> Option<Value> {
    Some(row.get(key).cloned().unwrap_or_default())
}

/// The parsed request body, or the 400 response when it is missing or not JSON.
pub fn parse_body(event: &Value) -> Result<Value, Value> {
    let body = event["body"].as_str().unwrap_or("");
    if body.is_empty() {
        return Err(error_response(400, "Request body is required"));
    }

    js::parse(body).map_err(|message| error_response(400, &format!("Invalid JSON: {message}")))
}

/// JavaScript's parseInt in base 10: the leading digits, or None where it gives NaN.
pub fn parse_int(text: &str) -> Option<i64> {
    let text = text.trim_start_matches(js::is_whitespace);
    let sign = usize::from(text.starts_with(['+', '-']));
    let digits = text[sign..].bytes().take_while(u8::is_ascii_digit).count();

    text[..sign + digits].parse().ok()
}

/// A named key row's permissions in their fixed order; a row without any can only read.
/// The key route and the MCP route share it.
pub fn read_mcp_permissions(value: Option<&Value>) -> Vec<&'static str> {
    match value.and_then(Value::as_array) {
        Some(granted) => MCP_PERMISSIONS
            .into_iter()
            .filter(|permission| granted.iter().any(|item| item == permission))
            .collect(),
        None => vec!["read"],
    }
}

/// The first `length` UTF-16 units of a text. A cut inside a surrogate pair drops the pair.
pub fn slice(text: &str, length: usize) -> String {
    let mut units = 0;

    text.chars()
        .take_while(|char| {
            units += char.len_utf16();
            units <= length
        })
        .collect()
}

/// A field that is neither missing nor null.
pub fn some<'a>(row: &'a Row, key: &str) -> Option<&'a Value> {
    row.get(key).filter(|value| !value.is_null())
}

/// Another profile of the same model, asked when the usual one is out of its limit.
pub fn spare_embedding_model() -> Option<String> {
    env::var("BEDROCK_SPARE_MODEL")
        .ok()
        .filter(|model| !model.is_empty())
}

/// A text field of a row, or "" when it is missing.
pub fn text<'a>(row: &'a Row, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Whether JavaScript treats the value as true: missing, null, "", 0 and false are not.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64() != Some(0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(_) => true,
    }
}

pub async fn delay_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Sums the nano USD cost of a user's daily usage rows between two days.
/// Used by get_usage_summary for the current cycle.
async fn sum_usage_nano(
    user_id: &str,
    table_name: &str,
    start_day: &str,
    end_day: &str,
) -> Result<f64> {
    let mut total = 0.0;
    let mut last_key = None;
    loop {
        let page = dynamo()
            .query()
            .table_name(table_name)
            .key_condition_expression("pk = :pk AND sk BETWEEN :start AND :end")
            .set_expression_attribute_values(item(json!({
                ":pk": format!("ACCOUNT#{user_id}"),
                ":start": format!("USAGE#{start_day}"),
                ":end": format!("USAGE#{end_day}"),
            })))
            .set_exclusive_start_key(last_key)
            .send()
            .await?;
        for usage in page.items.into_iter().flatten().map(row) {
            total += float(&usage, "costNano");
        }
        last_key = page.last_evaluated_key;
        if last_key.is_none() {
            return Ok(total);
        }
    }
}

/// Random waits that grow for the first tries, so writes that met once spread out.
async fn wait_after_conflict(attempt: u32) {
    let wait = f64::from(attempt.min(5) + 1) * (0.5 + random());
    delay_ms((wait * CONFLICT_BACKOFF_MS) as u64).await;
}

/// Returns vector metadata with its tags and folder replaced, dropping a key when empty, and
/// the row's title, authors and file link put back. Used by rewrite_document_vectors.
fn apply_document_fields(metadata: Option<Value>, fields: &DocumentFields) -> Value {
    let mut next = metadata.map(into_row).unwrap_or_default();
    let filled = |value: Option<&Value>| {
        value
            .filter(|value| value.as_array().is_some_and(|items| !items.is_empty()))
            .cloned()
    };
    // The embed step omits a key rather than storing an empty value; match it so
    // rewritten vectors keep the same shape as freshly built ones.
    match filled(fields.tags) {
        Some(tags) => next.insert("tags".to_owned(), tags),
        None => next.remove("tags"),
    };
    if fields.folder.is_empty() {
        next.remove("folder");
    } else {
        next.insert("folder".to_owned(), fields.folder.into());
    }
    if let Some(title) = fields.title.filter(|title| !title.is_empty()) {
        next.insert("title".to_owned(), title.into());
    }
    if let Some(authors) = filled(fields.authors) {
        next.insert("authors".to_owned(), authors);
    }
    if let Some(source_key) = fields.source_key.filter(|key| !key.is_empty()) {
        next.insert("sourceKey".to_owned(), source_key.into());
    }

    Value::Object(fit_filterable_metadata(next))
}

fn day_key(ms: i64) -> String {
    js::iso(ms)[..10].to_owned()
}

/// One BatchWriteItem delete of the row with this key.
pub fn delete_request(pk: &Value, sk: &Value) -> Result<WriteRequest> {
    Ok(WriteRequest::builder()
        .delete_request(
            DeleteRequest::builder()
                .set_key(item(json!({ "pk": pk, "sk": sk })))
                .build()?,
        )
        .build())
}

/// The model's price per input token in USD; a bad setting falls back to Cohere's list price.
fn embedding_price_per_token() -> f64 {
    env("EMBEDDING_INPUT_PRICE_PER_1M_TOKENS")
        .parse()
        .ok()
        .filter(|price: &f64| price.is_finite() && *price > 0.0)
        .unwrap_or(0.12)
        / 1_000_000.0
}

/// Whether only another write to the account row refused a storage charge. A refused document
/// or operation row is not a race that waiting wins.
fn lost_account_row(reasons: &[CancellationReason]) -> bool {
    reasons
        .iter()
        .enumerate()
        .all(|(index, reason)| match reason.code() {
            Some("ConditionalCheckFailed") => index == 0,
            Some("None" | "TransactionConflict") | None => true,
            Some(_) => false,
        })
}

/// A number from 0 up to 1 that spreads out retries.
pub fn random() -> f64 {
    f64::from(uuid::Uuid::new_v4().as_fields().0) / (f64::from(u32::MAX) + 1.0)
}

/// The SQS message group of a customer's pipeline work, so a customer with a long backlog does not
/// hold up the others. Hashed, since a group id takes at most 128 characters.
pub fn queue_group(user_id: &str) -> Option<String> {
    (!user_id.is_empty()).then(|| sha256_hex(user_id))
}

pub fn sha256_hex(text: &str) -> String {
    hex::encode(digest(&SHA256, text.as_bytes()))
}

// Cycles used to start at the account's creation time; one stored from that
// time still counts as the current cycle, so accrued cost carries over.
fn starts_same_day(stored_start: &str, start_ms: i64) -> bool {
    js::parse_date(stored_start).is_some_and(|stored| day_key(stored) == day_key(start_ms))
}

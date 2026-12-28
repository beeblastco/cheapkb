use crate::{
    aws::{self, cancellation_reasons, condition_failure, dynamo, item, names, row, to_document},
    chunk::capture_indexed,
    pipeline::{message_id, receive_count},
    utils::{
        delay_ms, embedding_dimension, embedding_model, env, env_int, float, get_document,
        invoke_embedding_model, max_image_upload_bytes, now_ms, queue_group, random,
        record_embed_usage, record_stage_error, slice, spare_embedding_model, text, truthy,
    },
};
use anyhow::{Result, anyhow, bail, ensure};
use aws_sdk_bedrockruntime::{error::SdkError, operation::invoke_model::InvokeModelError};
use aws_sdk_dynamodb::types::{ReturnValuesOnConditionCheckFailure, TransactWriteItem, Update};
use aws_sdk_s3vectors::types::{PutInputVector, VectorData};
use aws_sdk_sqs::types::SendMessageBatchRequestEntry;
use aws_smithy_types::retry::RetryConfig;
use base64::{prelude::BASE64_STANDARD, write::EncoderStringWriter};
use cheapkb_documents::{ContentError, tokenizer};
use cheapkb_logic::{
    Row, fit_filterable_metadata, js, pack_embedding_batches, pack_send_batches, truncate_utf8,
};
use futures::{
    StreamExt,
    future::{BoxFuture, FutureExt, join, join_all},
    stream,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

const CLAIM_CONCURRENCY: usize = 32;
// Waits double from the first to the last, then repeat: about 10 seconds in all. A batch marks
// at most ten documents, so even every one of them conflicting stays inside the 300 second timeout.
const CONFLICT_FIRST_WAIT_MS: f64 = 50.0;
const CONFLICT_LAST_WAIT_MS: f64 = 800.0;
const CONFLICT_RETRIES: i32 = 15;
// Matches the pipeline Lambda timeout, so a crashed attempt's claim has expired
// before SQS redelivers its message (visibility timeout 900 seconds).
pub const EMBED_CLAIM_LEASE_MS: i64 = 300_000;
// S3 Vectors allows 40 KB of metadata per vector, 2 KB of it filterable. The full
// chunk text (about 3 KB at 700 tokens) is kept so search needs no S3 read.
const MAX_VECTOR_TEXT_BYTES: usize = 32 * 1024;
// A transaction holds up to 100 items: the chunk rows plus their META row.
const MAX_TRANSACT_CHUNKS: usize = 99;

// The vectors are paid for by now, and a failed batch waits 900 seconds and is embedded again.
const PUT_ATTEMPTS: u32 = 8;
// Chunks Bedrock refused are sent again soon, then after waits that double up to SQS's longest
// delay. With three receives after those, they fail inside the hour reindex and the limit wait for.
const THROTTLE_FIRST_WAIT_SECONDS: f64 = 10.0;
const THROTTLE_LAST_WAIT_SECONDS: f64 = 900.0;
const THROTTLE_RESENDS: i32 = 5;
const THROTTLE_SECOND_WAIT_SECONDS: f64 = 120.0;
// Ten messages of at most this many chunks, as many as one delivery brings, fit in one request.
const SHARED_MESSAGE_CHUNKS: usize = 9;
// Small messages sent while Bedrock refuses come back at the same moment, so files share a
// request. Tried more often with shorter waits, they still give up within half an hour.
const SHARED_RESENDS: i32 = 22;
const SHARED_SLOT_MS: i64 = 5000;
const SHARED_LAST_WAIT_MS: i64 = 75_000;
// How long after a refusal this environment lets new small messages wait for each other too.
const SHARED_AFTER_REFUSAL_MS: i64 = 30_000;

static REFUSED_AT: AtomicI64 = AtomicI64::new(0);

type LoadedDocuments = HashMap<String, Result<Option<Row>, Arc<anyhow::Error>>>;

enum Claim {
    /// Holds the embedClaimedAt this delivery wrote, which names the claim as its own.
    Claimed(f64),
    Embedded,
    Held,
    Missing,
    Stale,
}

/// What became of one chunk message before embedding.
enum Loaded {
    Dropped,
    /// An earlier delivery embedded it, so only the document's status is checked again.
    Embedded,
    Work(Box<EmbeddingWork>),
}

struct EmbeddingChunk {
    attempt: i64,
    /// The message as SQS delivered it, to send it again when Bedrock refuses it.
    body: Arc<Value>,
    chunk_id: String,
    created_at: String,
    document_id: String,
    is_image: bool,
    message_id: String,
    page_end: Option<Value>,
    page_start: Option<Value>,
    text: String,
    token_count: usize,
}

struct EmbeddingWork {
    attempt: i64,
    body: Arc<Value>,
    chunk_id: String,
    claimed_at: f64,
    created_at: String,
    document_id: String,
    /// The Cohere input as JSON, written once and used for both the size and the request.
    input: String,
    is_image: bool,
    message_id: String,
    metadata: Row,
    text: String,
    user_id: String,
}

struct Failure {
    attempt: i64,
    document_id: String,
    error: Arc<anyhow::Error>,
    message_id: String,
}

/// The delay for a document's only embed message, so that it shares a request with other small
/// ones. None when Bedrock refused nothing lately or the message is large.
pub async fn shared_delay(chunks: usize) -> Option<i32> {
    let is_short_of_requests =
        now_ms() - REFUSED_AT.load(Ordering::Relaxed) < SHARED_AFTER_REFUSAL_MS;
    if !is_short_of_requests || chunks > SHARED_MESSAGE_CHUNKS {
        return None;
    }

    Some(slot_delay(wait_for_full_second().await, 0))
}

/// Embed stage entry, called by the pipeline router with embed records.
pub async fn handler(records: &[Value]) -> Vec<String> {
    let mut messages = Vec::new();
    let mut failed: Vec<String> = Vec::new();

    for record in records {
        match parse_embed_record(record) {
            Some(chunks) => messages.push(chunks),
            None => failed.push(message_id(record)),
        }
    }

    // A zero or unparsable setting would loop forever or skip every record.
    let batch_size = match env_int("EMBED_BATCH", 10) {
        0 => 10,
        size => size.max(1) as usize,
    };
    while !messages.is_empty() {
        let rest = messages.split_off(messages.len().min(batch_size));
        let batch: Vec<EmbeddingChunk> = messages.into_iter().flatten().collect();
        messages = rest;
        let failures = batch_process(&batch).await.unwrap_or_else(|error| {
            eprintln!("[embed] Batch failed: {error:#}");
            let error = Arc::new(error);
            batch.iter().map(|chunk| failure(chunk, &error)).collect()
        });
        // Each document records its failure once, from the message tried most often.
        let mut documents: Vec<&Failure> = Vec::new();
        for failure in &failures {
            failed.push(failure.message_id.clone());
            match documents
                .iter_mut()
                .find(|previous| previous.document_id == failure.document_id)
            {
                Some(previous) if previous.attempt < failure.attempt => *previous = failure,
                Some(_) => {}
                None => documents.push(failure),
            }
        }
        // A failed error write cannot fail chunks that were already embedded; only the failed
        // chunks' own messages are retried.
        let table_name = env("TABLE_NAME");
        let writes = documents.iter().map(|failure| {
            record_stage_error(
                &failure.document_id,
                &table_name,
                "EMBEDDING",
                &failure.error,
                failure.attempt,
            )
        });
        for (failure, write) in documents.iter().zip(join_all(writes).await) {
            match write {
                // An image is its document's only chunk, so nothing is left to retry.
                Ok(()) if failure.error.is::<ContentError>() => {
                    failed.retain(|id| *id != failure.message_id);
                }
                Ok(()) => {}
                Err(error) => eprintln!("[embed] Could not record failure: {error:#}"),
            }
        }
    }

    let mut unique = Vec::new();
    for id in failed {
        if !unique.contains(&id) {
            unique.push(id);
        }
    }

    unique
}

/// Embeds one batch of chunks, writes their vectors and marks them embedded.
/// Returns the per-message failures for the handler to record.
async fn batch_process(batch: &[EmbeddingChunk]) -> Result<Vec<Failure>> {
    let mut failures = Vec::new();
    let mut written_documents: Vec<String> = Vec::new();
    let mut work = Vec::new();
    let table_name = env("TABLE_NAME");

    // Title, tags and source come from META, read once per document in the batch.
    let mut document_ids: Vec<&str> = Vec::new();
    for chunk in batch {
        if !document_ids.contains(&chunk.document_id.as_str()) {
            document_ids.push(&chunk.document_id);
        }
    }
    let documents: LoadedDocuments = join_all(document_ids.iter().map(async |id| {
        let document = get_document(id, &table_name, false).await;
        ((*id).to_owned(), document.map_err(Arc::new))
    }))
    .await
    .into_iter()
    .collect();
    let loaded: Vec<_> = stream::iter(batch)
        .map(|chunk| load_chunk(chunk, &documents))
        .buffered(CLAIM_CONCURRENCY)
        .collect()
        .await;
    for (chunk, loaded) in batch.iter().zip(loaded) {
        match loaded {
            Ok(Loaded::Dropped) => {}
            Ok(Loaded::Embedded) => push_new(&mut written_documents, &chunk.document_id),
            Ok(Loaded::Work(item)) => work.push(*item),
            Err(error) => failures.push(failure(chunk, &error)),
        }
    }

    let sizes: Vec<(&str, usize)> = work
        .iter()
        .map(|item| (item.user_id.as_str(), item.input.len()))
        .collect();
    let batches = pack_embedding_batches(&sizes, embedding_request(&[]).len())
        .map_err(|error| anyhow!(error))?;
    let embedded = join_all(batches.into_iter().map(|range| embed_items(&work[range]))).await;
    let embeddings: Vec<Result<Vec<f32>, Arc<anyhow::Error>>> =
        embedded.into_iter().flatten().collect();

    let mut refused = Vec::new();
    let mut vectors = Vec::new();
    for (item, embedding) in work.iter().zip(embeddings) {
        let embedding = match embedding {
            Ok(embedding) => embedding,
            Err(error) if is_refused(&error) && throttles(&item.body) < max_resends(&item.body) => {
                refused.push((item, error));
                continue;
            }
            Err(error) => {
                failures.push(work_failure(item, &error));
                continue;
            }
        };
        let mut metadata = item.metadata.clone();
        metadata.insert("embeddingModel".to_owned(), embedding_model().into());
        let mut metadata = fit_filterable_metadata(metadata);
        metadata.insert(
            "text".to_owned(),
            truncate_utf8(&item.text, MAX_VECTOR_TEXT_BYTES).into(),
        );
        metadata.insert("chunkPreview".to_owned(), slice(&item.text, 200).into());
        vectors.push((
            item,
            PutInputVector::builder()
                .key(&item.chunk_id)
                .data(VectorData::Float32(embedding))
                .metadata(to_document(&Value::Object(metadata)))
                .build()?,
        ));
    }

    if !vectors.is_empty() {
        // PutVectors takes 1 to 500 vectors, so the setting is clamped to that range.
        let vector_batch_size = match env_int("VECTOR_BATCH", 500) {
            0 => 500,
            size => size.clamp(1, 500) as usize,
        };
        let mut chunks_by_document: Vec<(&str, Vec<&EmbeddingWork>)> = Vec::new();
        let mut written = 0;
        for group in vectors.chunks(vector_batch_size) {
            let put = aws::vectors()
                .put_vectors()
                .vector_bucket_name(env("VECTOR_BUCKET_NAME"))
                .index_name(env("VECTOR_INDEX_NAME"))
                .set_vectors(Some(
                    group.iter().map(|(_, vector)| vector.clone()).collect(),
                ))
                .customize()
                .config_override(
                    aws_sdk_s3vectors::config::Builder::new()
                        .retry_config(RetryConfig::standard().with_max_attempts(PUT_ATTEMPTS)),
                )
                .send()
                .await;
            if let Err(error) = put {
                let error = Arc::new(anyhow::Error::from(error));
                failures.extend(group.iter().map(|(item, _)| work_failure(item, &error)));
                continue;
            }
            written += group.len();
            for (item, _) in group {
                push_new(&mut written_documents, &item.document_id);
                match chunks_by_document
                    .iter_mut()
                    .find(|(id, _)| *id == item.document_id)
                {
                    Some((_, chunks)) => chunks.push(item),
                    None => chunks_by_document.push((&item.document_id, vec![item])),
                }
            }
        }
        // A document that cannot be committed fails its own chunks, never the rest of the batch,
        // which would be embedded and billed again.
        for (document_id, chunks) in &chunks_by_document {
            if let Err(error) = mark_chunks_embedded(document_id, chunks).await {
                let error = Arc::new(error);
                failures.extend(chunks.iter().map(|item| work_failure(item, &error)));
                written_documents.retain(|id| id != document_id);
            }
        }
        println!("[embed] OK: {written} vectors written");
    }
    let mut sent = Vec::new();
    if !refused.is_empty() {
        REFUSED_AT.store(now_ms(), Ordering::Relaxed);
        // Small messages wait by their own rule, so a large one never holds them up.
        let (small, large): (Vec<_>, Vec<_>) = refused
            .iter()
            .map(|(item, _)| *item)
            .partition(|item| is_small(&item.body));
        for items in [small, large] {
            sent.extend(send_again(&items).await.unwrap_or_else(|error| {
                eprintln!("[embed] Could not send refused chunks again: {error:#}");
                Vec::new()
            }));
        }
        // A chunk SQS did not take back waits out its visibility timeout instead.
        for (item, error) in &refused {
            if !sent.contains(&item.message_id) {
                failures.push(work_failure(item, error));
            }
        }
    }
    let marked = join_all(written_documents.iter().map(|id| mark_embedded(id))).await;
    for (document_id, marked) in written_documents.iter().zip(marked) {
        let Err(error) = marked else { continue };
        let error = Arc::new(error);
        failures.extend(
            batch
                .iter()
                .filter(|chunk| {
                    chunk.document_id == *document_id && !sent.contains(&chunk.message_id)
                })
                .map(|chunk| failure(chunk, &error)),
        );
    }

    Ok(failures)
}

/// Claims a chunk for this delivery. A failed claim returns the row it saw, which tells an
/// embedded chunk from a live claim, a row from a newer chunking, or one that no longer exists.
async fn claim_chunk(chunk: &EmbeddingChunk) -> Result<Claim> {
    // The random fraction tells this claim from a duplicate's made in the same millisecond.
    let now = now_ms() as f64 + random();
    let claimed = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(chunk_key(&chunk.document_id, &chunk.chunk_id)))
        .update_expression("SET embedClaimedAt = :now")
        .condition_expression("attribute_exists(pk) AND createdAt = :createdAt AND #s <> :embedded AND (attribute_not_exists(embedClaimedAt) OR embedClaimedAt < :expired)")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":createdAt": chunk.created_at,
            ":embedded": "EMBEDDED",
            ":expired": now - EMBED_CLAIM_LEASE_MS as f64,
            ":now": now,
        })))
        .return_values_on_condition_check_failure(ReturnValuesOnConditionCheckFailure::AllOld)
        .send()
        .await
        .map_err(anyhow::Error::from);
    let Err(error) = claimed else {
        return Ok(Claim::Claimed(now));
    };

    match condition_failure(&error) {
        None => Err(error),
        Some(None) => Ok(Claim::Missing),
        Some(Some(seen)) if text(&seen, "createdAt") != chunk.created_at => Ok(Claim::Stale),
        Some(Some(seen)) if text(&seen, "status") == "EMBEDDED" => Ok(Claim::Embedded),
        // The SDK repeats a claim whose answer was lost, and the repeat finds the first one's.
        Some(Some(seen)) if float(&seen, "embedClaimedAt") == now => Ok(Claim::Claimed(now)),
        Some(Some(_)) => Ok(Claim::Held),
    }
}

/// Waits for the next full second and returns it. SQS delays count whole seconds, so messages
/// sent apart only return together when each is sent on a full second.
async fn wait_for_full_second() -> i64 {
    let now = now_ms();
    let second = now + (1000 - now % 1000) % 1000;
    delay_ms((second - now) as u64).await;

    second
}

/// Embeds one packed request and returns a vector or an error per item, halving the request on
/// error to isolate the failing item. A refused request is not halved, since no item is at
/// fault and every half would be refused too.
fn embed_items(
    items: &[EmbeddingWork],
) -> BoxFuture<'_, Vec<Result<Vec<f32>, Arc<anyhow::Error>>>> {
    async move {
        match request_embeddings(items).await {
            Ok(embeddings) => embeddings.into_iter().map(Ok).collect(),
            Err(error) if items.len() == 1 && items[0].is_image && is_invalid(&error) => {
                let message =
                    "Could not read this image. Check that it opens, then upload it again.";
                vec![Err(Arc::new(
                    error.context(ContentError(message.to_owned())),
                ))]
            }
            Err(error) if items.len() == 1 || is_refused(&error) => {
                let error = Arc::new(error);
                items.iter().map(|_| Err(error.clone())).collect()
            }
            Err(_) => {
                let (left, right) = items.split_at(items.len().div_ceil(2));
                let (mut left, right) = join(embed_items(left), embed_items(right)).await;
                left.extend(right);
                left
            }
        }
    }
    .boxed()
}

/// Checks one chunk against its document, claims it and builds its Cohere input.
async fn load_chunk(
    chunk: &EmbeddingChunk,
    documents: &LoadedDocuments,
) -> Result<Loaded, Arc<anyhow::Error>> {
    let mut document = match documents.get(&chunk.document_id) {
        Some(Ok(document)) => document.clone(),
        Some(Err(error)) => return Err(error.clone()),
        None => None,
    };
    // An eventually consistent miss is confirmed with a strong read before dropping.
    if document.as_ref().is_none_or(is_deleting) {
        document = get_document(&chunk.document_id, &env("TABLE_NAME"), true).await?;
    }
    let Some(document) = document.filter(|document| !is_deleting(document)) else {
        println!("[embed] {} was deleted, dropping", chunk.document_id);
        return Ok(Loaded::Dropped);
    };

    Ok(claim_and_build(chunk, &document).await?)
}

async fn claim_and_build(chunk: &EmbeddingChunk, document: &Row) -> Result<Loaded> {
    let user_id = text(document, "userId");
    ensure!(!user_id.is_empty(), "Document owner is missing");
    let reindexed_at = text(document, "reindexedAt");
    if !reindexed_at.is_empty() && chunk.created_at.as_str() <= reindexed_at {
        println!("[embed] {} predates a reindex, dropping", chunk.chunk_id);
        return Ok(Loaded::Dropped);
    }
    if !chunk.is_image && js::trim(&chunk.text).is_empty() {
        return Ok(Loaded::Dropped);
    }

    let mut metadata = Row::new();
    metadata.insert("documentId".to_owned(), chunk.document_id.as_str().into());
    metadata.insert("userId".to_owned(), user_id.into());
    metadata.insert("chunkId".to_owned(), chunk.chunk_id.as_str().into());
    metadata.insert(
        "modality".to_owned(),
        if chunk.is_image { "image" } else { "text" }.into(),
    );
    if !chunk.is_image {
        let token_count = match chunk.token_count {
            0 => tokenizer::count(&chunk.text),
            count => count,
        };
        metadata.insert("tokenCount".to_owned(), token_count.into());
    }
    for field in [
        "folder",
        "title",
        "tags",
        "authors",
        "year",
        "mimeType",
        "sourceKey",
    ] {
        let value = document.get(field);
        if truthy(value) {
            metadata.insert(field.to_owned(), value.cloned().unwrap_or_default());
        }
    }
    for (field, value) in [
        ("pageStart", &chunk.page_start),
        ("pageEnd", &chunk.page_end),
    ] {
        if let Some(value) = value {
            metadata.insert(field.to_owned(), value.clone());
        }
    }

    // Only the delivery that claims the chunk calls Bedrock, so a duplicate
    // message is never embedded and billed twice.
    let (claimed_at, reason) = match claim_chunk(chunk).await? {
        Claim::Claimed(claimed_at) => (claimed_at, ""),
        Claim::Embedded => return Ok(Loaded::Embedded),
        Claim::Held => (0.0, "claimed by another delivery"),
        Claim::Missing => (0.0, "missing, its document was deleted or re-chunked"),
        Claim::Stale => (0.0, "stale, its document was deleted or re-chunked"),
    };
    if !reason.is_empty() {
        println!("[embed] {} is {reason}, dropping", chunk.chunk_id);
        return Ok(Loaded::Dropped);
    }

    let (input, text) = if chunk.is_image {
        let description = image_description(&metadata);
        (image_input(&metadata, &description).await?, description)
    } else {
        let input = json!({ "content": [{ "type": "text", "text": chunk.text }] });
        (js::stringify(&input), chunk.text.clone())
    };

    Ok(Loaded::Work(Box::new(EmbeddingWork {
        attempt: chunk.attempt,
        body: chunk.body.clone(),
        chunk_id: chunk.chunk_id.clone(),
        claimed_at,
        created_at: chunk.created_at.clone(),
        document_id: chunk.document_id.clone(),
        input,
        is_image: chunk.is_image,
        message_id: chunk.message_id.clone(),
        metadata,
        text,
        user_id: user_id.to_owned(),
    })))
}

/// Builds the Cohere input of an image: its description and the file as a data URI. The file
/// is encoded as it arrives, so ten images at once stay in memory once, not three times.
async fn image_input(metadata: &Row, description: &str) -> Result<String> {
    let source_key = text(metadata, "sourceKey");
    let mime_type = text(metadata, "mimeType");
    ensure!(
        !source_key.is_empty() && !mime_type.is_empty(),
        "Image chunk is missing its source key or MIME type"
    );
    let mut image = aws::s3()
        .get_object()
        .bucket(env("STORAGE_BUCKET_NAME"))
        .key(source_key)
        .send()
        .await?;
    let max_bytes = max_image_upload_bytes();
    let length = image.content_length().unwrap_or(0).clamp(0, max_bytes);
    let mut input = String::with_capacity(length as usize / 3 * 4 + 1024);
    input.push_str(r#"{"content":["#);
    if !description.is_empty() {
        let part = json!({ "type": "text", "text": description });
        input.push_str(&js::stringify(&part));
        input.push(',');
    }
    input.push_str(r#"{"type":"image_url","image_url":{"url":"data:"#);
    input.push_str(mime_type);
    input.push_str(";base64,");
    let mut encoder = EncoderStringWriter::from_consumer(input, &BASE64_STANDARD);
    let mut bytes = 0;
    while let Some(part) = image.body.try_next().await? {
        bytes += part.len() as i64;
        ensure!(
            bytes <= max_bytes,
            "Image exceeds the configured Cohere embedding limit"
        );
        encoder.write_all(&part)?;
    }
    ensure!(
        matches!(
            mime_type,
            "image/gif" | "image/jpeg" | "image/png" | "image/webp"
        ),
        "Unsupported image MIME type: {mime_type}"
    );
    let mut input = encoder.into_inner();
    input.push_str(r#""}}]}"#);

    Ok(input)
}

/// Marks a chunk EMBEDDED and bumps the document count in one transaction. A chunk already
/// embedded or older than the last reindex is left alone; one whose document or row is gone
/// loses its vector. proofs/Proofs/EmbedProtocol.lean shows the count then never drifts.
async fn mark_chunk_embedded(document_id: &str, chunk: &EmbeddingWork) -> Result<()> {
    let table_name = env("TABLE_NAME");
    let marked = transact(vec![
        embedded_chunk_update(document_id, chunk)?,
        TransactWriteItem::builder()
            .update(
                Update::builder()
                    .table_name(&table_name)
                    .set_key(item(
                        json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
                    ))
                    .update_expression("SET #s = :embedding, embeddedCount = if_not_exists(embeddedCount, :zero) + :one")
                    .condition_expression("attribute_exists(pk) AND #s <> :deleting AND (attribute_not_exists(reindexedAt) OR reindexedAt < :createdAt)")
                    .set_expression_attribute_names(names([("#s", "status")]))
                    .set_expression_attribute_values(item(json!({
                        ":createdAt": chunk.created_at,
                        ":deleting": "DELETING",
                        ":embedding": "EMBEDDING",
                        ":one": 1,
                        ":zero": 0,
                    })))
                    .build()?,
            )
            .build(),
    ])
    .await;
    let Err(error) = marked else {
        return Ok(());
    };
    if cancellation_reasons(&error).is_none() {
        return Err(error);
    }

    // Delete marks META as DELETING before it removes vectors, and a shorter re-chunk removes
    // surplus rows, so a vector written after either is removed instead of staying searchable.
    let document = get_document(document_id, &table_name, true).await?;
    let existing = dynamo()
        .get_item()
        .table_name(&table_name)
        .set_key(item(chunk_key(document_id, &chunk.chunk_id)))
        .consistent_read(true)
        .send()
        .await?
        .item
        .map(row);
    let (Some(document), Some(existing)) =
        (document.filter(|document| !is_deleting(document)), existing)
    else {
        aws::vectors()
            .delete_vectors()
            .vector_bucket_name(env("VECTOR_BUCKET_NAME"))
            .index_name(env("VECTOR_INDEX_NAME"))
            .keys(&chunk.chunk_id)
            .send()
            .await?;
        return Ok(());
    };
    // A newer chunking owns the row and writes its own vector under this key.
    if text(&existing, "createdAt") != chunk.created_at || text(&existing, "status") == "EMBEDDED" {
        return Ok(());
    }
    // A reindex reset the count after this chunking; its re-chunk embeds the row again.
    let reindexed_at = text(&document, "reindexedAt");
    if !reindexed_at.is_empty() && chunk.created_at.as_str() <= reindexed_at {
        return Ok(());
    }

    Err(error)
}

/// Marks a document's chunks EMBEDDED and adds them to its count, one transaction
/// per 99 chunks. A group a condition cancelled retries chunk by chunk to keep those semantics.
async fn mark_chunks_embedded(document_id: &str, chunks: &[&EmbeddingWork]) -> Result<()> {
    for group in chunks.chunks(MAX_TRANSACT_CHUNKS) {
        let mut items = group
            .iter()
            .map(|chunk| embedded_chunk_update(document_id, chunk))
            .collect::<Result<Vec<_>>>()?;
        // The oldest chunk decides; a group mixing generations retries chunk by chunk.
        let oldest = group.iter().map(|chunk| &chunk.created_at).min();
        items.push(
            TransactWriteItem::builder()
                .update(
                    Update::builder()
                        .table_name(env("TABLE_NAME"))
                        .set_key(item(
                            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
                        ))
                        .update_expression("SET #s = :embedding ADD embeddedCount :n")
                        .condition_expression("attribute_exists(pk) AND #s <> :deleting AND (attribute_not_exists(reindexedAt) OR reindexedAt < :createdAt)")
                        .set_expression_attribute_names(names([("#s", "status")]))
                        .set_expression_attribute_values(item(json!({
                            ":createdAt": oldest,
                            ":deleting": "DELETING",
                            ":embedding": "EMBEDDING",
                            ":n": group.len(),
                        })))
                        .build()?,
                )
                .build(),
        );
        if let Err(error) = transact(items).await {
            if cancellation_reasons(&error).is_none() || is_conflict(&error) {
                return Err(error);
            }
            for chunk in group {
                mark_chunk_embedded(document_id, chunk).await?;
            }
        }
    }

    Ok(())
}

/// Marks the document EMBEDDED once every chunk has been embedded.
async fn mark_embedded(document_id: &str) -> Result<()> {
    let table_name = env("TABLE_NAME");
    // Read strongly so the count includes the increment this call just committed.
    let document = get_document(document_id, &table_name, true)
        .await?
        .unwrap_or_default();
    let expected = float(&document, "chunkCount");
    let done = float(&document, "embeddedCount");
    // A repeated message must not end an edit's lease, which a status change here would.
    if expected <= 0.0 || done < expected || text(&document, "status") == "UPDATING" {
        return Ok(());
    }

    let updated = dynamo()
        .update_item()
        .table_name(&table_name)
        .set_key(item(
            json!({ "pk": format!("DOC#{document_id}"), "sk": "META" }),
        ))
        .update_expression("SET #s = :s, updatedAt = :t, lastError = :null, retryCount = :zero, failedStep = :null")
        .condition_expression("attribute_exists(pk) AND embeddedCount >= :expected AND #s <> :s AND #s <> :deleting")
        .set_expression_attribute_names(names([("#s", "status")]))
        .set_expression_attribute_values(item(json!({
            ":deleting": "DELETING",
            ":s": "EMBEDDED",
            ":t": js::iso(now_ms()),
            ":expected": js::number(expected),
            ":null": null,
            ":zero": 0,
        })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    match updated {
        Ok(_) => capture_indexed(&document, document_id, expected as usize).await,
        Err(error) if condition_failure(&error).is_some() => {}
        Err(error) => return Err(error),
    }

    Ok(())
}

/// Gives up this delivery's claim, so the chunk can be claimed again before its lease ends.
/// Returns false when the claim is another delivery's by now or the row is gone.
async fn release_claim(work: &EmbeddingWork) -> Result<bool> {
    let released = dynamo()
        .update_item()
        .table_name(env("TABLE_NAME"))
        .set_key(item(chunk_key(&work.document_id, &work.chunk_id)))
        .update_expression("REMOVE embedClaimedAt")
        .condition_expression("embedClaimedAt = :mine")
        .set_expression_attribute_values(item(json!({ ":mine": work.claimed_at })))
        .send()
        .await
        .map_err(anyhow::Error::from);
    match released {
        Ok(_) => Ok(true),
        Err(error) if condition_failure(&error).is_some() => Ok(false),
        Err(error) => Err(error),
    }
}

/// Embeds the items in one Bedrock call and bills its tokens.
async fn request_embeddings(items: &[EmbeddingWork]) -> Result<Vec<Vec<f32>>> {
    let accounts_table_name = env("ACCOUNTS_TABLE_NAME");
    let user_id = &items[0].user_id;
    let images = items.iter().filter(|item| item.is_image).count();
    let modality = match images {
        0 => "text",
        count if count == items.len() => "image",
        _ => "mixed",
    };
    let body = embedding_request(items);
    // Pictures make a request several MB, so it is copied only when a second call may need it.
    let spare = spare_embedding_model().map(|spare| (spare, body.clone()));
    let invoke = async |body: String, model_id: &str, has_retries: bool| {
        invoke_embedding_model(
            body,
            model_id,
            has_retries,
            user_id,
            &accounts_table_name,
            "ingest",
            modality,
        )
        .await
    };
    let mut answered = invoke(body, &embedding_model(), true).await;
    if let Some((spare, body)) = spare
        && answered.as_ref().is_err_and(is_refused)
    {
        println!("[embed] Bedrock refused, asking {spare}");
        let second = invoke(body, &spare, false).await;
        // When the spare fails too, the first refusal stands and the chunks wait on the queue.
        match second {
            Err(error) if error.is::<SdkError<InvokeModelError>>() => {
                println!("[embed] {spare} did not answer: {error:#}");
            }
            second => answered = second,
        }
    }
    let (embeddings, input_tokens) = answered?;
    record_embed_usage(user_id, &accounts_table_name, input_tokens).await?;
    if embeddings.len() != items.len() {
        bail!(
            "Cohere Embed v4 returned {} vectors for {} inputs",
            embeddings.len(),
            items.len()
        );
    }

    Ok(embeddings)
}

/// Puts messages with refused chunks back on the queue with a delay and returns the ones SQS
/// took. Their claims go first, since a message drops every chunk it finds claimed.
async fn send_again(refused: &[&EmbeddingWork]) -> Result<Vec<String>> {
    let released: Vec<bool> = stream::iter(refused)
        .map(async |work| release_claim(work).await.unwrap_or(false))
        .buffered(CLAIM_CONCURRENCY)
        .collect()
        .await;
    let held: Vec<&str> = refused
        .iter()
        .zip(released)
        .filter_map(|(work, released)| (!released).then_some(work.message_id.as_str()))
        .collect();
    // A message with a claim that stayed waits for SQS, which outlasts the claim's lease.
    let mut ready: Vec<(&EmbeddingWork, String)> = Vec::new();
    for work in refused {
        let is_ready = ready
            .iter()
            .any(|(seen, _)| seen.message_id == work.message_id);
        if !is_ready && !held.contains(&work.message_id.as_str()) {
            let mut body = (*work.body).clone();
            body["throttles"] = (throttles(&work.body) + 1).into();
            ready.push((work, js::stringify(&body)));
        }
    }
    let sizes: Vec<usize> = ready.iter().map(|(_, body)| body.len()).collect();
    let mut sent = Vec::new();
    for batch in pack_send_batches(&sizes).map_err(|error| anyhow!(error))? {
        let group = &ready[batch];
        // One wait for the group, so its chunks come back as one batch and one Bedrock call.
        let resends = group.iter().map(|(work, _)| throttles(&work.body)).max();
        let wait = match resends.unwrap_or(0) {
            0 => THROTTLE_FIRST_WAIT_SECONDS,
            resends => THROTTLE_SECOND_WAIT_SECONDS * 2f64.powi(resends - 1),
        };
        let wait = (wait.min(THROTTLE_LAST_WAIT_SECONDS) * (1.0 + random()) / 2.0) as i32;
        let second = if group.iter().any(|(work, _)| is_small(&work.body)) {
            wait_for_full_second().await
        } else {
            0
        };
        let mut entries = Vec::new();
        for (index, (work, body)) in group.iter().enumerate() {
            entries.push(
                SendMessageBatchRequestEntry::builder()
                    .id(index.to_string())
                    // A small message keeps its own wait, so an old one never holds up a new file.
                    .delay_seconds(if is_small(&work.body) {
                        slot_delay(second, shared_wait_ms(throttles(&work.body)))
                    } else {
                        wait
                    })
                    .message_body(body)
                    .set_message_group_id(queue_group(&work.user_id))
                    .build()?,
            );
        }
        let response = aws::sqs()
            .send_message_batch()
            .queue_url(env("PIPELINE_QUEUE_URL"))
            .set_entries(Some(entries))
            .send()
            .await?;
        for entry in response.successful {
            sent.push(group[entry.id.parse::<usize>()?].0.message_id.clone());
        }
    }
    if sent.is_empty() {
        return Ok(sent);
    }
    println!(
        "[embed] Bedrock refused: {} messages sent again",
        sent.len()
    );

    Ok(sent)
}

/// Sends a transaction, and sends it again unchanged while other writes to its rows are all
/// that cancels it. A batch that gives up waits 900 seconds and is embedded and billed again.
async fn transact(items: Vec<TransactWriteItem>) -> Result<()> {
    let mut retries = 0;
    loop {
        let sent = dynamo()
            .transact_write_items()
            .set_transact_items(Some(items.clone()))
            .send()
            .await
            .map_err(anyhow::Error::from);
        if retries < CONFLICT_RETRIES && sent.as_ref().is_err_and(is_conflict) {
            let wait = (CONFLICT_FIRST_WAIT_MS * 2f64.powi(retries)).min(CONFLICT_LAST_WAIT_MS);
            delay_ms((wait * (0.5 + random())) as u64).await;
            retries += 1;
            continue;
        }
        if retries > 0 {
            println!("[embed] Transaction conflict: sent again {retries} times");
        }

        return sent.map(drop);
    }
}

fn chunk_key(document_id: &str, chunk_id: &str) -> Value {
    json!({ "pk": format!("DOC#{document_id}"), "sk": format!("CHUNK#{chunk_id}") })
}

fn embedded_chunk_update(document_id: &str, chunk: &EmbeddingWork) -> Result<TransactWriteItem> {
    Ok(TransactWriteItem::builder()
        .update(
            Update::builder()
                .table_name(env("TABLE_NAME"))
                .set_key(item(chunk_key(document_id, &chunk.chunk_id)))
                .update_expression("SET #s = :embedded")
                .condition_expression("attribute_exists(pk) AND createdAt = :createdAt AND (attribute_not_exists(#s) OR #s <> :embedded)")
                .set_expression_attribute_names(names([("#s", "status")]))
                .set_expression_attribute_values(item(json!({
                    ":createdAt": chunk.created_at,
                    ":embedded": "EMBEDDED",
                })))
                .build()?,
        )
        .build())
}

/// Builds the Cohere Embed v4 search_document request body for text and image items.
fn embedding_request(items: &[EmbeddingWork]) -> String {
    let length: usize = items.iter().map(|item| item.input.len() + 1).sum();
    let mut request = String::with_capacity(length + 256);
    request.push_str(r#"{"input_type":"search_document","inputs":["#);
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            request.push(',');
        }
        request.push_str(&item.input);
    }
    request.push_str(&format!(
        r#"],"embedding_types":["float"],"output_dimension":{},"max_tokens":128000,"truncate":"RIGHT"}}"#,
        embedding_dimension()
    ));

    request
}

fn failure(chunk: &EmbeddingChunk, error: &Arc<anyhow::Error>) -> Failure {
    Failure {
        attempt: chunk.attempt,
        document_id: chunk.document_id.clone(),
        error: error.clone(),
        message_id: chunk.message_id.clone(),
    }
}

fn image_description(metadata: &Row) -> String {
    let list = |field: &str| {
        let items = metadata.get(field)?.as_array()?;
        let texts: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
        (!texts.is_empty()).then(|| texts.join(", "))
    };
    let mut lines = Vec::new();
    let title = text(metadata, "title");
    if !title.is_empty() {
        lines.push(title.to_owned());
    }
    if let Some(authors) = list("authors") {
        lines.push(format!("Authors: {authors}"));
    }
    if let Some(tags) = list("tags") {
        lines.push(format!("Tags: {tags}"));
    }

    lines.join("\n")
}

/// Whether a transaction was cancelled only because other writes held its rows.
fn is_conflict(error: &anyhow::Error) -> bool {
    let codes: Vec<&str> = cancellation_reasons(error)
        .unwrap_or_default()
        .iter()
        .map(|reason| reason.code().unwrap_or("None"))
        .collect();

    codes.contains(&"TransactionConflict")
        && codes
            .iter()
            .all(|code| matches!(*code, "TransactionConflict" | "None"))
}

fn is_deleting(document: &Row) -> bool {
    text(document, "status") == "DELETING"
}

/// Whether Bedrock refused the input itself, which it would refuse again on every retry.
fn is_invalid(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<SdkError<InvokeModelError>>()
        .and_then(SdkError::as_service_error)
        .is_some_and(InvokeModelError::is_validation_exception)
}

/// Whether Bedrock turned the request away before running the model, so nothing is billed. An
/// internal error or a timeout may come after the model ran, so neither counts.
pub fn is_refused(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<SdkError<InvokeModelError>>()
        .and_then(SdkError::as_service_error)
        .is_some_and(|error| {
            error.is_model_not_ready_exception()
                || error.is_service_unavailable_exception()
                || error.is_throttling_exception()
        })
}

/// Whether ten messages like this one fit in one request.
fn is_small(body: &Value) -> bool {
    body["chunks"].as_array().map_or(1, Vec::len) <= SHARED_MESSAGE_CHUNKS
}

/// How often a refused message is sent again before its failure counts.
fn max_resends(body: &Value) -> i32 {
    if is_small(body) {
        SHARED_RESENDS
    } else {
        THROTTLE_RESENDS
    }
}

/// Reads an embed record's chunks, or returns None after logging why it is unusable. A chunk
/// that travels alone is the message itself.
fn parse_embed_record(record: &Value) -> Option<Vec<EmbeddingChunk>> {
    let Ok(body) = js::parse(record["body"].as_str().unwrap_or("")) else {
        eprintln!("[embed] Invalid JSON in record: {}", message_id(record));
        return None;
    };
    let body = Arc::new(body);
    let chunks = match body["chunks"].as_array() {
        Some(chunks) => chunks.as_slice(),
        None => std::slice::from_ref(&*body),
    };
    let parsed: Option<Vec<EmbeddingChunk>> = chunks
        .iter()
        .map(|chunk| parse_chunk(chunk, &body, record))
        .collect();
    if parsed.is_none() {
        eprintln!("[embed] Missing required fields: {}", message_id(record));
    }

    parsed
}

fn parse_chunk(chunk: &Value, body: &Arc<Value>, record: &Value) -> Option<EmbeddingChunk> {
    let text_of = |field: &str| chunk[field].as_str().unwrap_or("").to_owned();
    let (chunk_id, created_at, document_id) = (
        text_of("chunkId"),
        text_of("createdAt"),
        text_of("documentId"),
    );
    if document_id.is_empty() || chunk_id.is_empty() || created_at.is_empty() {
        return None;
    }

    Some(EmbeddingChunk {
        attempt: receive_count(record),
        body: body.clone(),
        chunk_id,
        created_at,
        document_id,
        is_image: chunk["modality"] == "image",
        message_id: message_id(record),
        page_end: chunk.get("pageEnd").cloned(),
        page_start: chunk.get("pageStart").cloned(),
        text: text_of("text"),
        token_count: chunk["tokenCount"].as_u64().unwrap_or(0) as usize,
    })
}

fn push_new(ids: &mut Vec<String>, id: &str) {
    if !ids.iter().any(|known| known == id) {
        ids.push(id.to_owned());
    }
}

/// The least a small message waits: up to a slot four times, then twice as long each time.
fn shared_wait_ms(resends: i32) -> i64 {
    match resends {
        0..4 => 0,
        4..8 => SHARED_SLOT_MS << (resends - 3),
        _ => SHARED_LAST_WAIT_MS,
    }
    .min(SHARED_LAST_WAIT_MS)
}

/// The seconds from a full second to the first slot that is more than `min_ms` away.
fn slot_delay(second: i64, min_ms: i64) -> i32 {
    let slot = ((second + min_ms) / SHARED_SLOT_MS + 1) * SHARED_SLOT_MS;

    ((slot - second) / 1000) as i32
}

/// How often this message was already sent again because Bedrock refused it.
fn throttles(body: &Value) -> i32 {
    body["throttles"].as_i64().unwrap_or(0) as i32
}

fn work_failure(item: &EmbeddingWork, error: &Arc<anyhow::Error>) -> Failure {
    let is_content_error = error.is::<ContentError>();

    Failure {
        attempt: if is_content_error { 3 } else { item.attempt },
        document_id: item.document_id.clone(),
        error: error.clone(),
        message_id: item.message_id.clone(),
    }
}

//! Lets the test suite script AWS: every HTTP request leaves as a JSON line on stdout, and its
//! response comes back as a line on stdin. Built only with the `harness` feature.

use aws_smithy_runtime_api::{
    client::{
        http::{
            HttpConnector, HttpConnectorFuture, HttpConnectorSettings, SharedHttpClient,
            SharedHttpConnector, http_client_fn,
        },
        orchestrator::{HttpRequest, HttpResponse},
        result::ConnectorError,
        runtime_components::RuntimeComponents,
    },
    http::StatusCode,
};
use aws_smithy_types::body::SdkBody;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Write,
    sync::{
        Mutex,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
};
use tokio::sync::oneshot;

/// Milliseconds the test's clock is ahead of the real one.
static CLOCK_OFFSET_MS: AtomicI64 = AtomicI64::new(0);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static WAITING: Mutex<Option<HashMap<u64, oneshot::Sender<Value>>>> = Mutex::new(None);

#[derive(Debug)]
struct Bridge;

impl HttpConnector for Bridge {
    fn call(&self, mut request: HttpRequest) -> HttpConnectorFuture {
        HttpConnectorFuture::new(async move {
            let headers: HashMap<String, String> = request
                .headers()
                .iter()
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .collect();
            let (method, url) = (request.method().to_owned(), request.uri().to_owned());
            let body = aws_smithy_types::byte_stream::ByteStream::new(request.take_body())
                .collect()
                .await
                .map_err(|error| ConnectorError::user(error.into()))?
                .to_vec();
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let (sender, receiver) = oneshot::channel();
            WAITING
                .lock()
                .unwrap()
                .get_or_insert_default()
                .insert(id, sender);
            send(&json!({
                "body": BASE64_STANDARD.encode(body),
                "headers": headers,
                "id": id,
                "method": method,
                "url": url,
            }));
            let answer = receiver
                .await
                .map_err(|error| ConnectorError::other(error.into(), None))?;
            if let Some(message) = answer["error"].as_str() {
                return Err(ConnectorError::io(message.to_owned().into()));
            }
            let status = StatusCode::try_from(answer["status"].as_u64().unwrap_or(500) as u16)
                .map_err(|error| ConnectorError::other(error.into(), None))?;
            let body = BASE64_STANDARD
                .decode(answer["body"].as_str().unwrap_or(""))
                .map_err(|error| ConnectorError::other(error.into(), None))?;
            let mut response = HttpResponse::new(status, SdkBody::from(body));
            for (name, value) in answer["headers"].as_object().into_iter().flatten() {
                response.headers_mut().insert(
                    name.clone(),
                    value.as_str().unwrap_or_default().to_owned(),
                );
            }

            Ok(response)
        })
    }
}

/// Hands a response line to the request that waits for it.
pub fn answer(message: Value) {
    let id = message["id"].as_u64().unwrap_or_default();
    let sender = WAITING
        .lock()
        .unwrap()
        .get_or_insert_default()
        .remove(&id);
    if let Some(sender) = sender {
        // The caller may have given up on the request, as a timeout does.
        let _ = sender.send(message);
    }
}

pub fn clock_offset_ms() -> i64 {
    CLOCK_OFFSET_MS.load(Ordering::Relaxed)
}

pub fn http_client() -> SharedHttpClient {
    http_client_fn(|_: &HttpConnectorSettings, _: &RuntimeComponents| {
        SharedHttpConnector::new(Bridge)
    })
}

/// Writes one message to the test suite.
pub fn send(message: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

pub fn set_clock_offset_ms(offset_ms: i64) {
    CLOCK_OFFSET_MS.store(offset_ms, Ordering::Relaxed);
}

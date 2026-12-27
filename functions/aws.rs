use anyhow::{Context, Result, anyhow, ensure};
use aws_credential_types::{Credentials, provider::SharedCredentialsProvider};
use aws_sdk_dynamodb::{
    error::SdkError,
    operation::{
        delete_item::DeleteItemError, put_item::PutItemError,
        transact_write_items::TransactWriteItemsError, update_item::UpdateItemError,
    },
    types::{AttributeValue, CancellationReason},
};
use aws_smithy_async::rt::sleep::{SharedAsyncSleep, TokioSleep};
use aws_smithy_runtime_api::{
    client::{
        http::{HttpConnector, SharedHttpClient, SharedHttpConnector},
        interceptors::context::InterceptorContext,
        orchestrator::{HttpRequest, OrchestratorError},
        retries::classifiers::{ClassifyRetry, RetryAction},
    },
    http::Headers,
};
use aws_smithy_types::{Document, Number, body::SdkBody, retry::RetryConfig};
use aws_types::{SdkConfig, region::Region};
use cheapkb_logic::{Row, js};
use serde_json::Value;
use std::{collections::HashMap, env, sync::LazyLock, time::Duration};

#[cfg(all(test, not(feature = "harness")))]
mod tests;

static BEDROCK: LazyLock<aws_sdk_bedrockruntime::Client> =
    LazyLock::new(|| aws_sdk_bedrockruntime::Client::new(&CONFIG));
// Requests to anything but AWS, over connections of their own.
static CONNECTOR: LazyLock<SharedHttpConnector> = LazyLock::new(connector);
// Built by hand, since the aws-config crate only adds credential sources Lambda never uses.
static CONFIG: LazyLock<SdkConfig> = LazyLock::new(sdk_config);
static DYNAMO: LazyLock<aws_sdk_dynamodb::Client> = LazyLock::new(|| dynamo_client(&CONFIG));
static HTTP: LazyLock<SharedHttpClient> = LazyLock::new(http_client);
static LAMBDA: LazyLock<aws_sdk_lambda::Client> =
    LazyLock::new(|| aws_sdk_lambda::Client::new(&CONFIG));
static S3: LazyLock<aws_sdk_s3::Client> = LazyLock::new(|| {
    aws_sdk_s3::Client::from_conf(
        aws_sdk_s3::config::Builder::from(&*CONFIG)
            // A local S3 has no wildcard DNS for bucket hosts.
            .force_path_style(CONFIG.endpoint_url().is_some())
            .build(),
    )
});
static SQS: LazyLock<aws_sdk_sqs::Client> = LazyLock::new(|| aws_sdk_sqs::Client::new(&CONFIG));
static VECTORS: LazyLock<aws_sdk_s3vectors::Client> =
    LazyLock::new(|| aws_sdk_s3vectors::Client::new(&CONFIG));

/// Retries a single write that DynamoDB refused because a transaction held its row. The write
/// changed nothing, and the SDK retries every other passing error but not this one.
#[derive(Debug)]
struct RetryConflict;

impl ClassifyRetry for RetryConflict {
    fn classify_retry(&self, context: &InterceptorContext) -> RetryAction {
        let error = context
            .output_or_error()
            .and_then(Result::err)
            .and_then(OrchestratorError::as_operation_error);
        let is_conflict = error.is_some_and(|error| {
            matches!(
                error.downcast_ref(),
                Some(UpdateItemError::TransactionConflictException(_))
            ) || matches!(
                error.downcast_ref(),
                Some(PutItemError::TransactionConflictException(_))
            ) || matches!(
                error.downcast_ref(),
                Some(DeleteItemError::TransactionConflictException(_))
            )
        });

        if is_conflict {
            RetryAction::transient_error()
        } else {
            RetryAction::NoActionIndicated
        }
    }

    fn name(&self) -> &'static str {
        "RetryConflict"
    }
}

/// Sends one HTTPS request over a pooled connection and returns its status, headers and body.
pub async fn fetch(
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
    timeout: Duration,
) -> Result<(u16, Headers, Vec<u8>)> {
    let mut request = HttpRequest::new(SdkBody::from(body));
    request.set_method(method)?;
    request.set_uri(url)?;
    for (name, value) in headers {
        request
            .headers_mut()
            .insert((*name).to_owned(), (*value).to_owned());
    }

    tokio::time::timeout(timeout, async {
        let response = CONNECTOR
            .call(request)
            .await
            .map_err(|error| anyhow!(error).context(format!("{method} {url} failed")))?;
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let body = aws_smithy_types::byte_stream::ByteStream::new(response.into_body())
            .collect()
            .await?;

        Ok((status, headers, body.to_vec()))
    })
    .await
    .with_context(|| format!("{method} {url} timed out"))?
}

/// Opens the DynamoDB connection during start-up, when Lambda gives a full core at any memory
/// size. The call is free, and a refusal or a timeout changes nothing for the first request.
pub async fn warm_up() {
    let call = DYNAMO.describe_endpoints().customize().config_override(
        aws_sdk_dynamodb::config::Builder::new().retry_config(RetryConfig::disabled()),
    );
    let _ = tokio::time::timeout(Duration::from_millis(500), call.send()).await;
}

pub fn bedrock() -> &'static aws_sdk_bedrockruntime::Client {
    &BEDROCK
}

/// Why each item of a cancelled transaction failed, or None when the error is something else.
pub fn cancellation_reasons(error: &anyhow::Error) -> Option<&[CancellationReason]> {
    match error
        .downcast_ref::<SdkError<TransactWriteItemsError>>()?
        .as_service_error()?
    {
        TransactWriteItemsError::TransactionCanceledException(cancelled) => {
            Some(cancelled.cancellation_reasons())
        }
        _ => None,
    }
}

/// The row a failed condition saw, or None when the error is something else. The row itself is
/// None unless the write asked for it.
pub fn condition_failure(error: &anyhow::Error) -> Option<Option<Row>> {
    let failure = if let Some(error) = error.downcast_ref::<SdkError<UpdateItemError>>() {
        match error.as_service_error()? {
            UpdateItemError::ConditionalCheckFailedException(failure) => failure,
            _ => return None,
        }
    } else if let Some(error) = error.downcast_ref::<SdkError<PutItemError>>() {
        match error.as_service_error()? {
            PutItemError::ConditionalCheckFailedException(failure) => failure,
            _ => return None,
        }
    } else {
        match error
            .downcast_ref::<SdkError<DeleteItemError>>()?
            .as_service_error()?
        {
            DeleteItemError::ConditionalCheckFailedException(failure) => failure,
            _ => return None,
        }
    };

    Some(failure.item.clone().map(row))
}

pub fn dynamo() -> &'static aws_sdk_dynamodb::Client {
    &DYNAMO
}

/// A vector's metadata as JSON.
pub fn from_document(document: &Document) -> Value {
    match document {
        Document::Array(values) => Value::Array(values.iter().map(from_document).collect()),
        Document::Bool(value) => Value::Bool(*value),
        Document::Null => Value::Null,
        Document::Number(value) => js::number(value.to_f64_lossy()),
        Document::Object(fields) => Value::Object(sorted(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), from_document(value))),
        )),
        Document::String(value) => Value::String(value.clone()),
    }
}

/// A JSON object as DynamoDB attributes: a key, an item or expression values.
pub fn item(value: Value) -> Option<HashMap<String, AttributeValue>> {
    let Value::Object(fields) = value else {
        return None;
    };

    Some(
        fields
            .into_iter()
            .map(|(key, value)| (key, attribute(value)))
            .collect(),
    )
}

pub fn lambda() -> &'static aws_sdk_lambda::Client {
    &LAMBDA
}

/// Expression attribute names, such as `[("#s", "status")]`.
pub fn names<const N: usize>(pairs: [(&str, &str); N]) -> Option<HashMap<String, String>> {
    Some(
        pairs
            .iter()
            .map(|(name, field)| ((*name).to_owned(), (*field).to_owned()))
            .collect(),
    )
}

/// DynamoDB attributes as a JSON object.
pub fn row(item: HashMap<String, AttributeValue>) -> Row {
    sorted(
        item.into_iter()
            .map(|(key, value)| (key, attribute_json(value))),
    )
}

pub fn s3() -> &'static aws_sdk_s3::Client {
    &S3
}

pub fn sqs() -> &'static aws_sdk_sqs::Client {
    &SQS
}

/// JSON as the metadata of a vector.
pub fn to_document(value: &Value) -> Document {
    match value {
        Value::Array(values) => Document::Array(values.iter().map(to_document).collect()),
        Value::Bool(value) => Document::Bool(*value),
        Value::Null => Document::Null,
        Value::Number(number) => Document::Number(match (number.as_u64(), number.as_i64()) {
            (Some(value), _) => Number::PosInt(value),
            (None, Some(value)) => Number::NegInt(value),
            _ => Number::Float(number.as_f64().unwrap_or_default()),
        }),
        Value::Object(fields) => Document::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), to_document(value)))
                .collect(),
        ),
        Value::String(value) => Document::String(value.clone()),
    }
}

pub fn vectors() -> &'static aws_sdk_s3vectors::Client {
    &VECTORS
}

fn attribute(value: Value) -> AttributeValue {
    match value {
        Value::Array(values) => AttributeValue::L(values.into_iter().map(attribute).collect()),
        Value::Bool(value) => AttributeValue::Bool(value),
        Value::Null => AttributeValue::Null(true),
        Value::Number(_) => AttributeValue::N(js::stringify(&value)),
        Value::Object(fields) => AttributeValue::M(
            fields
                .into_iter()
                .map(|(key, value)| (key, attribute(value)))
                .collect(),
        ),
        Value::String(value) => AttributeValue::S(value),
    }
}

fn attribute_json(value: AttributeValue) -> Value {
    match value {
        AttributeValue::Bool(value) => Value::Bool(value),
        AttributeValue::L(values) => Value::Array(values.into_iter().map(attribute_json).collect()),
        AttributeValue::M(fields) => Value::Object(row(fields)),
        AttributeValue::N(value) => js::number(value.parse().unwrap_or_default()),
        AttributeValue::S(value) => Value::String(value),
        // cheapkb stores no sets or binary attributes.
        _ => Value::Null,
    }
}

#[cfg(feature = "harness")]
fn connector() -> SharedHttpConnector {
    crate::bridge::connector()
}

#[cfg(not(feature = "harness"))]
fn connector() -> SharedHttpConnector {
    use aws_smithy_http_client::{
        Connector,
        tls::{Provider, rustls_provider::CryptoMode},
    };

    SharedHttpConnector::new(
        Connector::builder()
            .tls_provider(Provider::Rustls(CryptoMode::AwsLc))
            .build(),
    )
}

fn dynamo_client(shared: &SdkConfig) -> aws_sdk_dynamodb::Client {
    let mut config =
        aws_sdk_dynamodb::config::Builder::from(shared).retry_classifier(RetryConflict);
    // DynamoDB's own default of four attempts would win over the shared setting.
    if cfg!(feature = "harness") {
        config = config.retry_config(retry_config());
    }

    aws_sdk_dynamodb::Client::from_conf(config.build())
}

#[cfg(feature = "harness")]
fn http_client() -> SharedHttpClient {
    crate::bridge::http_client()
}

#[cfg(not(feature = "harness"))]
fn http_client() -> SharedHttpClient {
    use aws_smithy_http_client::{
        Builder,
        tls::{Provider, rustls_provider::CryptoMode},
    };

    Builder::new()
        .tls_provider(Provider::Rustls(CryptoMode::AwsLc))
        .build_https()
}

fn sdk_config() -> SdkConfig {
    let mut config = SdkConfig::builder()
        .behavior_version(aws_sdk_dynamodb::config::BehaviorVersion::latest())
        .http_client(HTTP.clone())
        .region(Region::new(
            env::var("AWS_REGION").unwrap_or("us-east-1".to_owned()),
        ))
        .retry_config(retry_config())
        .sleep_impl(SharedAsyncSleep::new(TokioSleep::new()))
        .time_source(aws_smithy_async::time::SystemTimeSource::new());
    if let Ok(credentials) = credentials() {
        config = config.credentials_provider(SharedCredentialsProvider::new(credentials));
    }
    if let Ok(endpoint) = env::var("AWS_ENDPOINT_URL") {
        config = config.endpoint_url(endpoint);
    }

    config.build()
}

/// The function role's credentials, which Lambda sets for the life of the process.
pub fn credentials() -> Result<Credentials> {
    let access_key = env::var("AWS_ACCESS_KEY_ID")?;
    let secret_key = env::var("AWS_SECRET_ACCESS_KEY")?;
    ensure!(!access_key.is_empty(), "AWS_ACCESS_KEY_ID is empty");

    Ok(Credentials::new(
        access_key,
        secret_key,
        env::var("AWS_SESSION_TOKEN")
            .ok()
            .filter(|token| !token.is_empty()),
        None,
        "environment",
    ))
}

fn retry_config() -> RetryConfig {
    // The test harness scripts every answer, so a scripted failure must not be asked again.
    if cfg!(feature = "harness") {
        return RetryConfig::disabled();
    }

    RetryConfig::standard()
}

/// SDK maps have no order, so keys are sorted to keep output stable.
fn sorted(fields: impl Iterator<Item = (String, Value)>) -> Row {
    let mut fields: Vec<_> = fields.collect();
    fields.sort_by(|left, right| left.0.cmp(&right.0));

    fields.into_iter().collect()
}

use super::*;
use aws_smithy_runtime_api::{
    client::{
        http::{HttpConnectorFuture, http_client_fn},
        orchestrator::HttpResponse,
    },
    http::StatusCode,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

/// Refuses the first `refusals` requests with `error`, then accepts.
#[derive(Clone, Debug)]
struct Table {
    error: &'static str,
    refusals: usize,
    requests: Arc<AtomicUsize>,
}

impl HttpConnector for Table {
    fn call(&self, _: HttpRequest) -> HttpConnectorFuture {
        let is_refused = self.requests.fetch_add(1, Ordering::SeqCst) < self.refusals;
        let (status, body) = if is_refused {
            (400, format!(r#"{{"__type":"{}"}}"#, self.error))
        } else {
            (200, "{}".to_owned())
        };

        HttpConnectorFuture::ready(Ok(HttpResponse::new(
            StatusCode::try_from(status).unwrap(),
            SdkBody::from(body),
        )))
    }
}

async fn update(error: &'static str, refusals: usize) -> (bool, usize) {
    let table = Table {
        error,
        refusals,
        requests: Arc::default(),
    };
    let connector = SharedHttpConnector::new(table.clone());
    let config = SdkConfig::builder()
        .behavior_version(aws_sdk_dynamodb::config::BehaviorVersion::latest())
        .credentials_provider(SharedCredentialsProvider::new(Credentials::new(
            "id", "secret", None, None, "test",
        )))
        .http_client(http_client_fn(move |_, _| connector.clone()))
        .region(Region::new("us-east-1"))
        .sleep_impl(SharedAsyncSleep::new(TokioSleep::new()))
        .build();
    let updated = dynamo_client(&config)
        .update_item()
        .table_name("table")
        .key("pk", AttributeValue::S("ACCOUNT#user".to_owned()))
        .send()
        .await;

    (updated.is_ok(), table.requests.load(Ordering::SeqCst))
}

#[tokio::test]
async fn a_write_waits_out_a_transaction_on_its_row() {
    assert_eq!(update("TransactionConflictException", 2).await, (true, 3));
}

#[tokio::test]
async fn a_failed_condition_is_not_sent_again() {
    assert_eq!(
        update("ConditionalCheckFailedException", 1).await,
        (false, 1)
    );
}

use cheapkb::{aws, dispatch, utils::env};
use lambda_runtime::{Error, LambdaEvent, run, service_fn};
use serde_json::Value;

/// Every function runs this one binary; CHEAPKB_FUNCTION names the handler it serves.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let function = env("CHEAPKB_FUNCTION");
    let function = function.as_str();

    aws::warm_up().await;
    run(service_fn(async |event: LambdaEvent<Value>| {
        let handled = dispatch(function, event.payload).await;
        handled.map_err(|error| {
            eprintln!("[{function}] {error:?}");
            Error::from(format!("{error:#}"))
        })
    }))
    .await
}

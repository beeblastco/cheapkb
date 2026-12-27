//! Runs handlers and shared functions for tests/helpers/rust.ts, one JSON line per message.

use anyhow::{Error, Result, bail};
use cheapkb::{
    admin::update::{Edit, edit_document},
    bridge::{answer, set_clock_offset_ms},
    chunk, dispatch, embed, move_document, parse, pipeline,
    utils::{
        check_rate_limit, embedding_model, get_or_create_account, get_usage_summary, into_row,
        now_ms, record_query_usage, record_usage, update_storage_bytes,
    },
};
use cheapkb_logic::build_filter;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    task::{LocalSet, spawn_local},
};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    LocalSet::new().run_until(read_calls()).await
}

async fn read_calls() -> Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let message: Value = serde_json::from_str(&line)?;
        if message.get("fn").is_none() {
            answer(message);
            continue;
        }
        spawn_local(async move {
            // A panic is caught here, so it fails one call and not the whole run.
            let call = spawn_local(call(message.clone()));
            let mut done = json!({ "done": message["call"] });
            match call.await {
                Ok(Ok(result)) => done["result"] = result,
                Ok(Err(error)) => done["error"] = format!("{error:#}").into(),
                Err(panic) => done["error"] = format!("panicked: {panic}").into(),
            }
            // Sent after the call's own log lines on stderr, so a test sees those first.
            eprintln!("{done}");
        });
    }

    Ok(())
}

/// Sets the test's environment and clock, then runs the function it names.
async fn call(message: Value) -> Result<Value> {
    for (name, value) in message["env"].as_object().into_iter().flatten() {
        // SAFETY: one thread runs every task, and tests do not overlap calls.
        unsafe {
            match value.as_str() {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
    set_clock_offset_ms(0);
    set_clock_offset_ms(message["nowMs"].as_i64().unwrap_or(now_ms()) - now_ms());

    let args = &message["args"];
    let text = |index: usize| args[index].as_str().unwrap_or("");
    let float = |index: usize| args[index].as_f64().unwrap_or(0.0);
    let records = || args[0]["Records"].as_array().cloned().unwrap_or_default();
    Ok(match message["fn"].as_str().unwrap_or("") {
        "buildFilter" => {
            build_filter(args[0].as_object(), text(1), &embedding_model()).map_err(Error::msg)?
        }
        "checkRateLimit" => {
            let remaining = check_rate_limit(text(0), text(1), text(2), float(3), float(4)).await?;
            json!({ "allowed": remaining.is_some(), "remaining": remaining.unwrap_or(0.0) })
        }
        "chunk" => pipeline::batch_response(chunk::handler(&records()).await),
        "editDocument" => {
            let edit = Edit {
                folder: args[1]["folder"].as_str().unwrap_or("").to_owned(),
                tags: args[1]["tags"].clone(),
                title: args[1]["title"].clone(),
            };
            edit_document(&into_row(args[0].clone()), &edit, args[2].as_str(), text(3)).await?
        }
        "embed" => pipeline::batch_response(embed::handler(&records()).await),
        "getOrCreateAccount" => get_or_create_account(text(0), text(1)).await?.into(),
        "getUsageSummary" => get_usage_summary(text(0), text(1)).await?,
        "move" => pipeline::batch_response(move_document::handler(&records()).await),
        "parse" => pipeline::batch_response(parse::handler(&records(), false).await),
        "recordQueryUsage" => {
            record_query_usage(text(0), text(1), float(2) as usize).await?;
            Value::Null
        }
        "recordUsage" => {
            record_usage(text(0), text(1), text(2), float(3), args[4].as_str()).await?;
            Value::Null
        }
        "updateStorageBytes" => {
            let updated = update_storage_bytes(
                text(0),
                text(1),
                float(2),
                args[3].as_str(),
                Vec::new(),
                args[5].as_f64(),
                args[6].as_f64(),
            );
            updated.await?.into()
        }
        "" => bail!("The call names no function"),
        function => dispatch(function, args[0].clone()).await?,
    })
}

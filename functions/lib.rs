pub mod admin;
pub mod authorizer;
pub mod aws;
#[cfg(feature = "harness")]
pub mod bridge;
pub mod chunk;
pub mod embed;
pub mod mcp;
#[path = "move/mod.rs"]
pub mod move_document;
pub mod parse;
pub mod pipeline;
pub mod query;
pub mod s3;
pub mod sweeper;
pub mod tags;
pub mod utils;

use anyhow::{Result, bail};
use serde_json::Value;

/// Runs one Lambda function by the name sst.config.ts gives it in CHEAPKB_FUNCTION.
pub async fn dispatch(function: &str, event: Value) -> Result<Value> {
    match function {
        "account-reset" => admin::reset::handler(event).await,
        "admin-delete" => admin::delete::handler(event).await,
        "admin-folders" => admin::folders::handler(event).await,
        "admin-get" => admin::get::handler(event).await,
        "admin-list" => admin::list::handler(event).await,
        "admin-reindex" => admin::reindex::handler(event).await,
        "admin-update" => admin::update::handler(event).await,
        "authorizer" => authorizer::handler(event).await,
        "billing" => admin::usage::handler(event).await,
        "billing-account" => admin::account::handler(event).await,
        "cleanup-adapter" => s3::cleanup_adapter::handler(event).await,
        "ingest" => admin::ingest::handler(event).await,
        "ingest-adapter" => s3::ingest_adapter::handler(event).await,
        "mcp" => mcp::handler(event).await,
        "mcp-key" => mcp::key::handler(event).await,
        "pipeline" => pipeline::handler(event).await,
        "query" => query::handler(event).await,
        "session" => admin::session::handler(event).await,
        "sweeper" => sweeper::handler(event).await,
        "tags-create" => tags::create::handler(event).await,
        "tags-delete" => tags::delete::handler(event).await,
        "tags-list" => tags::list::handler(event).await,
        "tags-update" => tags::update::handler(event).await,
        "upload" => admin::upload::handler(event).await,
        _ => bail!("CHEAPKB_FUNCTION names no function: {function:?}"),
    }
}

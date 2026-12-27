//! The logic the Lean proofs in proofs/ cover. Each module mirrors the model of the same name
//! and does no I/O, so tests and Kani run the code the handlers run.

pub mod batching;
pub mod billing;
pub mod folders;
pub mod js;
pub mod lifecycle;
pub mod metadata;
pub mod query_filter;
pub mod rate_limit;
pub mod tags;
pub mod truncate;

use serde_json::{Map, Value};

/// A DynamoDB row or JSON object. A missing key is JavaScript's undefined.
pub type Row = Map<String, Value>;

pub use batching::{pack_embed_messages, pack_embedding_batches, pack_send_batches};
pub use billing::{Storage, current_cycle, next_storage, storage_cost_nano_usd};
pub use folders::{is_owned_in_scope, parse_folder};
pub use lifecycle::{is_document_in_flight, skew_tolerant_now};
pub use metadata::fit_filterable_metadata;
pub use query_filter::{build_filter, scope_filters};
pub use rate_limit::take_token;
pub use tags::normalize_tags;
pub use truncate::truncate_utf8;

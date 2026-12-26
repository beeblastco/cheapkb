use crate::js;
use serde_json::Value;
use std::collections::HashSet;

/// Trims tags and drops blanks and case-insensitive duplicates; None when none remain.
/// The first occurrence wins, so the casing the user picked first survives.
pub fn normalize_tags(tags: Option<&Value>) -> Option<Vec<String>> {
    let mut seen = HashSet::new();
    let mut kept = Vec::new();
    for tag in tags?.as_array()?.iter().filter_map(Value::as_str) {
        let trimmed = js::trim(tag);
        if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
            kept.push(trimmed.to_string());
        }
    }

    (!kept.is_empty()).then_some(kept)
}

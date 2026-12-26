use crate::{Row, js};
use serde_json::Value;

const MAX_FILTERABLE_METADATA_BYTES: usize = 2048;

/// The JSON bytes of a record so far. A field costs a comma, its quoted key and a colon; a list
/// also costs its brackets.
struct Budget {
    total: usize,
}

impl Budget {
    fn add(&mut self, bytes: usize) -> bool {
        let fits = self.total + bytes <= MAX_FILTERABLE_METADATA_BYTES;
        if fits {
            self.total += bytes;
        }

        fits
    }

    /// Marks each value of a list that still fits, in order. `field` is the empty list's cost.
    fn add_list(&mut self, field: &str, values: &[usize], keep: &mut [bool]) {
        let mut overhead = field.len();
        for (bytes, keep) in values.iter().zip(keep) {
            *keep = self.add(bytes + overhead);
            if *keep {
                overhead = 1;
            }
        }
    }
}

/// Keeps a vector's filterable metadata under the S3 Vectors cap. When it is over,
/// sourceKey, title, tags and then authors are added back while they fit.
pub fn fit_filterable_metadata(mut metadata: Row) -> Row {
    let filterable = |row: &Row| {
        let entries: Vec<usize> = row
            .iter()
            .filter(|(key, _)| !matches!(key.as_str(), "chunkPreview" | "s3ChunkKey" | "text"))
            .map(|(key, value)| js::stringify(&Value::from(key.as_str())).len() + 1 + size(value))
            .collect();
        entries.iter().sum::<usize>() + entries.len().saturating_sub(1) + 2
    };
    if filterable(&metadata) <= MAX_FILTERABLE_METADATA_BYTES {
        return metadata;
    }
    eprintln!(
        "Trimmed metadata of {} to fit the filterable cap",
        metadata
            .get("chunkId")
            .and_then(Value::as_str)
            .unwrap_or("undefined")
    );

    // The short sourceKey goes first, so a search result keeps its file link over a long title.
    let optional = ["sourceKey", "title"].map(|key| (key, metadata.shift_remove(key)));
    let lists = ["tags", "authors"].map(|key| (key, list(metadata.shift_remove(key))));
    let mut budget = Budget {
        total: filterable(&metadata),
    };
    for (key, value) in optional {
        if let Some(value) = value
            && budget.add(size(&value) + key.len() + r#","":"#.len())
        {
            metadata.insert(key.to_string(), value);
        }
    }
    for (key, mut values) in lists {
        let sizes: Vec<usize> = values.iter().map(size).collect();
        let mut keep = vec![false; values.len()];
        budget.add_list(&format!(r#","{key}":[]"#), &sizes, &mut keep);
        let mut keep = keep.into_iter();
        values.retain(|_| keep.next() == Some(true));
        if !values.is_empty() {
            metadata.insert(key.to_string(), Value::Array(values));
        }
    }

    metadata
}

fn list(value: Option<Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(values)) => values,
        _ => Vec::new(),
    }
}

fn size(value: &Value) -> usize {
    js::stringify(value).len()
}

#[cfg(kani)]
mod proofs {
    use super::*;

    /// For every record size and the sizes of any four list values: the budget equals the list's
    /// JSON counted from scratch, and never passes the cap.
    #[kani::proof]
    #[kani::unwind(6)]
    fn keeps_only_what_fits() {
        let required = kani::any_where(|bytes| *bytes <= MAX_FILTERABLE_METADATA_BYTES);
        let values: [usize; 4] = kani::any();
        kani::assume(values.iter().all(|bytes| *bytes <= 1 << 20));
        let field = r#","authors":[]"#;
        let mut keep = [false; 4];
        let mut budget = Budget { total: required };
        budget.add_list(field, &values, &mut keep);

        let mut total = required;
        let mut count = 0;
        for at in 0..values.len() {
            if keep[at] {
                total += values[at];
                count += 1;
            }
        }
        if count > 0 {
            total += field.len() + count - 1;
        }
        assert!(total == budget.total && total <= MAX_FILTERABLE_METADATA_BYTES);
    }
}

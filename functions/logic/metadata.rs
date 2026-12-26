use crate::{Row, js};
use serde_json::Value;

const MAX_FILTERABLE_METADATA_BYTES: usize = 2048;

/// Which optional fields and list values still fit, from their JSON sizes alone.
#[derive(Debug, Default, PartialEq)]
struct Kept {
    source_key: bool,
    title: bool,
    tags: Vec<bool>,
    authors: Vec<bool>,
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

    let source_key = metadata.shift_remove("sourceKey");
    let title = metadata.shift_remove("title");
    let tags = list(metadata.shift_remove("tags"));
    let authors = list(metadata.shift_remove("authors"));
    let kept = fit(
        filterable(&metadata),
        source_key.as_ref().map(size),
        title.as_ref().map(size),
        &tags.iter().map(size).collect::<Vec<_>>(),
        &authors.iter().map(size).collect::<Vec<_>>(),
    );
    for (key, value, keep) in [
        ("sourceKey", source_key, kept.source_key),
        ("title", title, kept.title),
    ] {
        if let (Some(value), true) = (value, keep) {
            metadata.insert(key.to_string(), value);
        }
    }
    for (key, values, keep) in [
        ("tags", tags, kept.tags),
        ("authors", authors, kept.authors),
    ] {
        let values: Vec<Value> = values
            .into_iter()
            .zip(keep)
            .filter_map(|(value, keep)| keep.then_some(value))
            .collect();
        if !values.is_empty() {
            metadata.insert(key.to_string(), Value::Array(values));
        }
    }

    metadata
}

/// The short sourceKey goes first, so a search result keeps its file link over a long title.
/// A field costs a comma, its quoted key and a colon; a list also costs its brackets.
fn fit(
    required: usize,
    source_key: Option<usize>,
    title: Option<usize>,
    tags: &[usize],
    authors: &[usize],
) -> Kept {
    let mut total = required;
    let mut add = |bytes: usize| {
        let fits = total + bytes <= MAX_FILTERABLE_METADATA_BYTES;
        if fits {
            total += bytes;
        }
        fits
    };
    let mut kept = Kept {
        source_key: source_key.is_some_and(|bytes| add(bytes + ",\"sourceKey\":".len())),
        title: title.is_some_and(|bytes| add(bytes + ",\"title\":".len())),
        ..Kept::default()
    };
    for (list, values, field) in [
        (&mut kept.tags, tags, ",\"tags\":[]".len()),
        (&mut kept.authors, authors, ",\"authors\":[]".len()),
    ] {
        let mut overhead = field;
        for bytes in values {
            let fits = add(bytes + overhead);
            if fits {
                overhead = 1;
            }
            list.push(fits);
        }
    }

    kept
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

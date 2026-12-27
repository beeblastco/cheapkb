use crate::Row;
use serde_json::{Value, json};

const FILTER_KEYS: [&str; 8] = [
    "authors",
    "documentId",
    "folder",
    "mimeType",
    "modality",
    "tags",
    "title",
    "year",
];
// $startsWith limits a search to a folder and its subfolders, like an S3 prefix.
const FILTER_OPERATORS: [&str; 5] = ["$eq", "$gte", "$lte", "$in", "$startsWith"];
// S3 Vectors caps a filter at 100 constraints, counting each $in value
const MAX_FILTER_CONSTRAINTS: usize = 100;

/// S3 Vectors rejects a filter with several top-level keys, so every condition
/// goes inside $and. The caller's userId is always replaced with their own.
pub fn build_filter(
    filters: Option<&Row>,
    user_id: &str,
    embedding_model: &str,
) -> Result<Value, String> {
    let mut conditions = vec![
        json!({ "embeddingModel": { "$eq": embedding_model } }),
        json!({ "userId": { "$eq": user_id } }),
    ];
    let mut constraints = conditions.len();
    for (key, value) in filters.into_iter().flatten() {
        if key == "userId" {
            continue;
        }
        if !FILTER_KEYS.contains(&key.as_str()) {
            return Err(format!(
                "Unsupported filter: {key}. Allowed keys: {}",
                FILTER_KEYS.join(", ")
            ));
        }
        if let Value::Object(operators) = value {
            if operators.is_empty()
                || operators
                    .iter()
                    .any(|(operator, value)| !is_valid_operator(operator, value))
            {
                return Err(format!(
                    "Unsupported operator for filter: {key}. Allowed operators: {}",
                    FILTER_OPERATORS.join(", ")
                ));
            }
            for (operator, value) in operators {
                conditions.push(json!({ key: { operator: value } }));
                constraints += value.as_array().map_or(1, Vec::len);
            }
        } else {
            if !is_scalar(value) {
                return Err(format!(
                    "Invalid filter value for: {key}. Must be a string, number, boolean, or operator object"
                ));
            }
            conditions.push(json!({ key: { "$eq": value } }));
            constraints += 1;
        }
    }
    if constraints > MAX_FILTER_CONSTRAINTS {
        return Err(format!(
            "Filters allow at most {} values in total, counting each $in value",
            MAX_FILTER_CONSTRAINTS - 2
        ));
    }

    Ok(json!({ "$and": conditions }))
}

/// Narrows a folder key's filters to its folder. A $startsWith inside it is kept, and any other
/// folder condition stays ANDed, so a caller can only narrow the search further.
pub fn scope_filters(filters: Option<&Row>, scope: &str) -> Result<Option<Row>, String> {
    if scope.is_empty() {
        return Ok(filters.cloned());
    }
    let mut scoped = filters.cloned().unwrap_or_default();
    let mut conditions = match scoped.get("folder") {
        None => Row::new(),
        Some(Value::Object(operators)) => operators.clone(),
        Some(value) => Row::from_iter([("$eq".to_string(), value.clone())]),
    };
    let prefix = match conditions.get("$startsWith") {
        None => Some(scope),
        Some(Value::String(prefix)) if prefix.starts_with(scope) => Some(prefix.as_str()),
        Some(Value::String(prefix)) if scope.starts_with(prefix.as_str()) => Some(scope),
        // A prefix above the key's folder narrows to it; one beside it is refused, not widened.
        Some(Value::String(_)) => {
            return Err(format!(
                "This key only reaches folder \"{}\"",
                scope.strip_suffix('/').unwrap_or(scope)
            ));
        }
        // A non-string prefix is left for build_filter to refuse with a 400.
        Some(_) => None,
    }
    .map(Value::from);
    if let Some(prefix) = prefix {
        conditions.insert("$startsWith".to_string(), prefix);
    }
    scoped.insert("folder".to_string(), Value::Object(conditions));

    Ok(Some(scoped))
}

/// js::parse reads a number too large for JavaScript, such as 1e999, as the largest one, and
/// S3 Vectors rejects the Infinity it stands for with a 500.
fn is_finite(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.abs() < f64::MAX)
}

fn is_scalar(value: &Value) -> bool {
    value.is_string() || is_finite(value) || value.is_boolean()
}

/// Checks that a filter operator is known and its value has the type S3 Vectors accepts for it.
fn is_valid_operator(operator: &str, value: &Value) -> bool {
    match operator {
        "$eq" => is_scalar(value),
        "$gte" | "$lte" => is_finite(value),
        "$startsWith" => value.is_string(),
        "$in" => value.as_array().is_some_and(|items| {
            !items.is_empty() && items.len() <= 100 && items.iter().all(is_scalar)
        }),
        _ => false,
    }
}

use cheapkb_logic::js;
use serde_json::{Value, json};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// One reason a value does not fit its schema.
pub struct Issue {
    /// The type the value should have had, for a wrong type.
    pub expected: Option<&'static str>,
    pub message: String,
    pub path: Vec<Value>,
}

/// Checks a value against a tool or envelope schema and returns every issue in schema order.
/// It covers the JSON Schema keywords tools.json and envelope.json use, and no more.
/// The messages are the ones agents got from the TypeScript server, which used zod.
pub fn validate(schema: &Value, value: &Value) -> Vec<Issue> {
    let mut issues = Vec::new();
    check(schema, Some(value), &[], &mut issues);

    issues
}

/// The issues on one line, as a tool error shows them.
pub fn describe(issues: &[Issue]) -> String {
    let lines: Vec<String> = issues
        .iter()
        .map(|issue| {
            if issue.path.is_empty() {
                return issue.message.clone();
            }
            format!("{}: {}", join_path(&issue.path), issue.message)
        })
        .collect();

    lines.join(", ")
}

pub fn join_path(path: &[Value]) -> String {
    let parts: Vec<String> = path
        .iter()
        .map(|part| {
            part.as_str()
                .map_or_else(|| part.to_string(), str::to_owned)
        })
        .collect();

    parts.join(".")
}

fn check(schema: &Value, value: Option<&Value>, path: &[Value], issues: &mut Vec<Issue>) {
    if let Some(expected) = schema.get("const") {
        if value != Some(expected) {
            let message = format!("Invalid input: expected {}", js::stringify(expected));
            issues.push(issue(path, message));
        }
        return;
    }
    if let Some(options) = schema["enum"].as_array() {
        if !value.is_some_and(|value| options.contains(value)) {
            let options: Vec<String> = options.iter().map(js::stringify).collect();
            let message = format!("Invalid option: expected one of {}", options.join("|"));
            issues.push(issue(path, message));
        }
        return;
    }

    match (schema["type"].as_str(), value) {
        (Some("string"), Some(Value::String(text))) => check_string(schema, text, path, issues),
        (Some("integer"), Some(Value::Number(number))) => {
            check_integer(schema, number.as_f64().unwrap_or(0.0), path, issues);
        }
        (Some("array"), Some(Value::Array(items))) => {
            check_array(schema, items, path, issues);
        }
        (Some("object"), Some(value @ Value::Object(_))) => {
            check_object(schema, value, path, issues);
        }
        (Some("boolean"), Some(Value::Bool(_))) | (None, _) => {}
        (Some(expected), value) => {
            let expected = match expected {
                "array" => "array",
                "boolean" => "boolean",
                "integer" => "number",
                "object" if schema.get("propertyNames").is_some() => "record",
                "object" => "object",
                _ => "string",
            };
            let received = match value {
                None => "undefined",
                Some(Value::Null) => "null",
                Some(Value::Bool(_)) => "boolean",
                Some(Value::Number(_)) => "number",
                Some(Value::String(_)) => "string",
                Some(Value::Array(_)) => "array",
                Some(Value::Object(_)) => "object",
            };
            issues.push(Issue {
                expected: Some(expected),
                message: format!("Invalid input: expected {expected}, received {received}"),
                path: path.to_vec(),
            });
        }
    }
}

fn check_array(schema: &Value, items: &[Value], path: &[Value], issues: &mut Vec<Issue>) {
    if let Some(max) = schema["maxItems"].as_u64()
        && items.len() as u64 > max
    {
        let message = format!("Too big: expected array to have <={max} items");
        issues.push(issue(path, message));
        return;
    }
    for (index, item) in items.iter().enumerate() {
        let path = [path, &[json!(index)]].concat();
        check(&schema["items"], Some(item), &path, issues);
    }
    if let Some(min) = schema["minItems"].as_u64()
        && (items.len() as u64) < min
    {
        let message = format!("Too small: expected array to have >={min} items");
        issues.push(issue(path, message));
    }
}

fn check_integer(schema: &Value, number: f64, path: &[Value], issues: &mut Vec<Issue>) {
    if number.fract() != 0.0 {
        let message = "Invalid input: expected int, received number".to_owned();
        issues.push(issue(path, message));
        return;
    }
    if number > MAX_SAFE_INTEGER {
        let message = format!("Too big: expected int to be <={MAX_SAFE_INTEGER}");
        issues.push(issue(path, message));
    }
    if number < -MAX_SAFE_INTEGER {
        let message = format!("Too small: expected int to be >=-{MAX_SAFE_INTEGER}");
        issues.push(issue(path, message));
    }
    // A bound at the edge of the safe range is the one reported above.
    if let Some(min) = schema["minimum"].as_f64()
        && number < min
    {
        let message = format!("Too small: expected number to be >={min}");
        issues.push(issue(path, message));
    }
    if let Some(max) = schema["maximum"].as_f64()
        && max < MAX_SAFE_INTEGER
        && number > max
    {
        let message = format!("Too big: expected number to be <={max}");
        issues.push(issue(path, message));
    }
}

fn check_object(schema: &Value, value: &Value, path: &[Value], issues: &mut Vec<Issue>) {
    let required = schema["required"].as_array();
    for (key, property) in schema["properties"].as_object().into_iter().flatten() {
        let is_required = required.is_some_and(|required| {
            required
                .iter()
                .any(|name| name.as_str() == Some(key.as_str()))
        });
        let field = value.get(key);
        if field.is_some() || is_required {
            let path = [path, &[json!(key)]].concat();
            check(property, field, &path, issues);
        }
    }
    if schema.get("propertyNames").is_some() {
        for (key, field) in value.as_object().into_iter().flatten() {
            let path = [path, &[json!(key)]].concat();
            check(&schema["additionalProperties"], Some(field), &path, issues);
        }
    }
}

/// Lengths count characters, not UTF-16 units.
fn check_string(schema: &Value, text: &str, path: &[Value], issues: &mut Vec<Issue>) {
    let length = text.chars().count() as u64;
    if let Some(min) = schema["minLength"].as_u64()
        && length < min
    {
        let message = format!("Too small: expected string to have >={min} characters");
        issues.push(issue(path, message));
    }
    if let Some(max) = schema["maxLength"].as_u64()
        && length > max
    {
        let message = format!("Too big: expected string to have <={max} characters");
        issues.push(issue(path, message));
    }
    // The only pattern a tool uses is a SHA-256 in hex.
    if let Some(pattern) = schema["pattern"].as_str()
        && !(text.len() == 64
            && text
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
    {
        let message = format!("Invalid string: must match pattern /{pattern}/");
        issues.push(issue(path, message));
    }
}

fn issue(path: &[Value], message: String) -> Issue {
    Issue {
        expected: None,
        message,
        path: path.to_vec(),
    }
}

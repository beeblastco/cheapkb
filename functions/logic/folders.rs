use crate::{Row, js};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

const MAX_FOLDER_BYTES: usize = 512;
const MAX_FOLDER_NAME_LENGTH: usize = 100;

/// Whether the caller owns the row and it sits, and any queued move keeps it, in their key's
/// folder ("" for the whole account). A row outside answers as not found.
pub fn is_owned_in_scope(document: Option<&Row>, user_id: &str, scope: &str) -> bool {
    let Some(document) = document else {
        return false;
    };
    let text = |key| document.get(key).and_then(Value::as_str);

    text("userId") == Some(user_id)
        && text("folder").unwrap_or("").starts_with(scope)
        && text("movingTo").unwrap_or(scope).starts_with(scope)
}

/// Reads a folder path into its stored form, "a/b/" or "" for the top level, like an S3 key
/// prefix. Upload, move, the folder routes and the MCP key share it.
pub fn parse_folder(value: Option<&Value>) -> Result<String, String> {
    let path = match value {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::String(path)) if path.is_empty() => return Ok(String::new()),
        Some(Value::String(path)) => path.nfc().collect::<String>(),
        Some(_) => return Err("Folder must be a string".to_string()),
    };
    if path.starts_with('/') {
        return Err("Folder must not start with /".to_string());
    }
    let names = path.strip_suffix('/').unwrap_or(&path);
    for name in names.split('/') {
        if js::trim(name).is_empty() || name == "." || name == ".." {
            return Err("Folder names must not be blank, . or ..".to_string());
        }
        if js::len(name) > MAX_FOLDER_NAME_LENGTH {
            return Err(format!(
                "Each folder name must be {MAX_FOLDER_NAME_LENGTH} characters or fewer"
            ));
        }
        if name.chars().any(char::is_control) {
            return Err("Folder names must not contain control characters".to_string());
        }
    }
    let folder = format!("{names}/");
    if folder.len() > MAX_FOLDER_BYTES {
        return Err(format!(
            "Folder path must be {MAX_FOLDER_BYTES} bytes or fewer"
        ));
    }

    Ok(folder)
}

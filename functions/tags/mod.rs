pub mod create;
pub mod delete;
pub mod list;
pub mod update;

use serde_json::Value;

pub const DEFAULT_TAG_COLOR: &str = "gray";
pub const TAG_COLORS: [&str; 9] = [
    "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red",
];

pub fn color_error() -> Value {
    crate::utils::error_response(
        400,
        &format!("Tag color must be one of: {}", TAG_COLORS.join(", ")),
    )
}

/// The color a value names, or None when it is not one of TAG_COLORS.
pub fn parse_color(value: Option<&Value>) -> Option<&'static str> {
    let color = value?.as_str()?;

    TAG_COLORS.into_iter().find(|known| *known == color)
}

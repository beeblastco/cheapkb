use crate::{ContentError, Page};

pub fn extract_pages(_: &[u8]) -> Result<Vec<Page>, ContentError> {
    Err(ContentError("PDF parsing is not merged yet".to_owned()))
}

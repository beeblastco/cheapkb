mod bidi;
mod bytes;
mod cff;
mod cmap;
mod crypto;
mod document;
mod filter;
mod font;
mod lexer;
mod object;
mod parser;
mod tables;
mod text;
mod truetype;
mod type1;
mod unicode;
mod xref;

use crate::{ContentError, Page};
use document::Document;
use object::Error;
use text::Extractor;

const MAX_PAGES: f64 = 2000.0;
/// Damaged files can nest their objects thousands deep.
const STACK_BYTES: usize = 256 * 1024 * 1024;

/// The text of every page that has some, laid out the way pdf.js 6.5.438 does.
/// This folder is ported from pdf.js, copyright Mozilla Foundation, under the Apache License 2.0.
pub fn extract_pages(bytes: &[u8]) -> Result<Vec<Page>, ContentError> {
    let result = std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, || read_pages(bytes))
            .map(|thread| thread.join())
    });
    match result {
        Ok(Ok(result)) => result,
        _ => Err(ContentError(
            "Could not read PDF: the file is damaged".to_owned(),
        )),
    }
}

fn read_pages(bytes: &[u8]) -> Result<Vec<Page>, ContentError> {
    let fail = |error: Error| ContentError(format!("Could not read PDF: {}", error.message));
    let document = Document::open(bytes).map_err(fail)?;
    if document.page_count > MAX_PAGES {
        return Err(ContentError(format!(
            "PDF exceeds the {MAX_PAGES} page limit"
        )));
    }
    let mut extractor = Extractor::new(&document.xref);
    let mut pages = Vec::new();
    for index in 0..document.page_count.max(0.0) as usize {
        let page = document.page(index).map_err(fail)?;
        let units = extractor.page_text(&page).map_err(fail)?;
        let text = String::from_utf16_lossy(&units);
        let text = cheapkb_logic::js::trim(&text);
        if !text.is_empty() {
            pages.push(Page {
                page_number: index as u32 + 1,
                text: text.to_owned(),
            });
        }
    }
    Ok(pages)
}

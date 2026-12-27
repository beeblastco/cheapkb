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
use cheapkb_logic::js;
use document::Document;
use filter::MAX_UNPACKED;
use object::Error;
use text::Extractor;

const MAX_PAGES: f64 = 2000.0;
/// Damaged files can nest their objects thousands deep.
const STACK_BYTES: usize = 256 * 1024 * 1024;

/// The text of every page that has some, laid out the way pdf.js 6.5.438 does.
/// Reading stops once the text passes `max_length` UTF-16 units, so the result is longer than that.
/// This folder is ported from pdf.js, copyright Mozilla Foundation, under the Apache License 2.0.
pub fn extract_pages(bytes: Vec<u8>, max_length: usize) -> Result<Vec<Page>, ContentError> {
    let result = std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, move || read_pages(bytes, max_length))
            .map(|thread| thread.join())
    });
    match result {
        Ok(Ok(result)) => result,
        _ => Err(ContentError(
            "Could not read PDF: the file is damaged".to_owned(),
        )),
    }
}

fn read_pages(bytes: Vec<u8>, max_length: usize) -> Result<Vec<Page>, ContentError> {
    let fail = |error: Error| ContentError(format!("Could not read PDF: {}", error.message));
    let document = Document::open(bytes).map_err(fail)?;
    if document.page_count > MAX_PAGES {
        return Err(ContentError(format!(
            "PDF exceeds the {MAX_PAGES} page limit"
        )));
    }
    let mut extractor = Extractor::new(&document.xref, max_length);
    let mut pages = Vec::new();
    let mut length = 0;
    for index in 0..document.page_count.max(0.0) as usize {
        let page = document.page(index).map_err(fail)?;
        extractor.free_fonts();
        let units = extractor.page_text(&page).map_err(fail)?;
        if extractor.is_oversized {
            return Err(ContentError(format!(
                "Page {} of the PDF unpacks to more than {} MB",
                index + 1,
                MAX_UNPACKED >> 20
            )));
        }
        let text = String::from_utf16_lossy(&units);
        let is_cut = units.len() > max_length;
        let text = if is_cut { &text } else { js::trim(&text) };
        length += js::len(text);
        if !text.is_empty() {
            pages.push(Page {
                page_number: index as u32 + 1,
                text: text.to_owned(),
            });
        }
        if length > max_length {
            break;
        }
    }
    Ok(pages)
}

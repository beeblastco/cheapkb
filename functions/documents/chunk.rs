use cheapkb_logic::js;

use crate::{ContentError, Page, tokenizer};

/// A window of tokens and the pages its text comes from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chunk {
    pub text: String,
    pub page_start: u32,
    pub page_end: u32,
}

/// Splits page text into overlapping token windows and fails past `max_chunks`.
pub fn split_into_chunks(
    pages: &[Page],
    max_tokens: usize,
    overlap_tokens: usize,
    max_chunks: usize,
) -> Result<Vec<Chunk>, ContentError> {
    split_with(
        pages,
        max_tokens,
        overlap_tokens,
        max_chunks,
        tokenizer::encode,
        tokenizer::decode,
    )
}

/// `split_into_chunks` with any tokenizer, so the proof vectors can count one token per character.
/// Windows span pages, and each token remembers its page so the range stays exact.
pub fn split_with(
    pages: &[Page],
    max_tokens: usize,
    overlap_tokens: usize,
    max_chunks: usize,
    encode: impl Fn(&str) -> Vec<u32>,
    decode: impl Fn(&[u32]) -> String,
) -> Result<Vec<Chunk>, ContentError> {
    let mut chunks = Vec::new();
    let mut buffer: Vec<u32> = Vec::new();
    let mut buffer_pages: Vec<u32> = Vec::new();
    let mut fresh = 0;

    // Emits the buffered tokens as a chunk and keeps the overlap tail. A tail
    // with no new tokens after it was already emitted, so it is skipped.
    let mut flush = |buffer: &mut Vec<u32>, buffer_pages: &mut Vec<u32>, fresh: &mut usize| {
        if *fresh == 0 {
            return Ok(());
        }
        let decoded = decode(buffer);
        let text = js::trim(&decoded);
        if !text.is_empty() {
            chunks.push(Chunk {
                text: text.to_owned(),
                page_start: buffer_pages[0],
                page_end: buffer_pages[buffer_pages.len() - 1],
            });
            if chunks.len() > max_chunks {
                return Err(ContentError(format!(
                    "Document exceeds the {max_chunks} chunk limit"
                )));
            }
        }
        let keep_from = buffer.len().saturating_sub(overlap_tokens);
        buffer.drain(..keep_from);
        buffer_pages.drain(..keep_from);
        *fresh = 0;
        Ok(())
    };

    for page in pages {
        if js::trim(&page.text).is_empty() {
            continue;
        }
        // The separator belongs to the page before it, so a window that fills on it
        // does not claim a page it has no text from.
        let separator = buffer_pages.last().map(|page| (encode("\n\n"), *page));
        let tokens = (encode(&page.text), page.page_number);
        for (tokens, page_number) in separator.into_iter().chain([tokens]) {
            for token in tokens {
                buffer.push(token);
                buffer_pages.push(page_number);
                fresh += 1;
                if buffer.len() >= max_tokens {
                    flush(&mut buffer, &mut buffer_pages, &mut fresh)?;
                }
            }
        }
    }
    flush(&mut buffer, &mut buffer_pages, &mut fresh)?;

    Ok(chunks)
}

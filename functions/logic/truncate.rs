/// Cuts text to at most max_bytes of UTF-8, backing off a split character.
pub fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
    &text[..cut_point(text.as_bytes(), max_bytes)]
}

/// Continuation bytes are 10xxxxxx, so the cut moves back to a character start.
fn cut_point(bytes: &[u8], max_bytes: usize) -> usize {
    if bytes.len() <= max_bytes {
        return bytes.len();
    }
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }

    end
}

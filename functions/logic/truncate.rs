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

#[cfg(kani)]
mod proofs {
    use super::cut_point;

    /// For every text of up to 8 bytes and every limit: the cut fits, starts a character, and
    /// steps over continuation bytes only, so it is the last character start within the limit.
    #[kani::proof]
    #[kani::unwind(10)]
    fn cuts_at_the_last_character_start() {
        let bytes: [u8; 8] = kani::any();
        let len: usize = kani::any_where(|len| *len <= bytes.len());
        let max_bytes: usize = kani::any();
        let bytes = &bytes[..len];
        let end = cut_point(bytes, max_bytes);

        assert!(end <= len && end <= max_bytes);
        if len <= max_bytes {
            assert!(end == len);
        } else {
            assert!(end == 0 || bytes[end] & 0xc0 != 0x80);
            let skipped: usize = kani::any_where(|at| *at > end && *at <= max_bytes);
            assert!(bytes[skipped] & 0xc0 == 0x80);
        }
    }
}

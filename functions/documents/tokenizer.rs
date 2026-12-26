use std::cmp::Reverse;
use std::collections::BinaryHeap;

use crate::hash::hash;

const TOKENS: usize = 199_998;
static VOCABULARY: &[u8] = include_bytes!("data/o200k_base.bin");
static OFFSETS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/offsets.bin"));
static SLOTS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/slots.bin"));
static CLASS_BLOCKS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/class_blocks.bin"));
static CLASS_INDEX: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/class_index.bin"));
const TOKEN_MASK: u32 = (1 << 18) - 1;
const NO_RANK: u32 = u32::MAX;
// Scanning every pair is fastest for words; longer pieces, such as a run of dashes, use a heap.
const MAX_SCANNED_BYTES: usize = 128;

/// Counts the o200k_base tokens of a text.
pub fn count(text: &str) -> usize {
    let mut total = 0;
    for_each_token(text, |_| total += 1);

    total
}

/// Turns tokens back into text. Bytes cut in the middle of a character become U+FFFD, as in TextDecoder.
pub fn decode(tokens: &[u32]) -> String {
    let mut bytes = Vec::with_capacity(tokens.len() * 4);
    for token in tokens {
        bytes.extend_from_slice(token_bytes(*token));
    }

    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

/// Splits a text into o200k_base tokens. Special tokens such as <|endoftext|> are plain text.
pub fn encode(text: &str) -> Vec<u32> {
    let mut tokens = Vec::with_capacity(text.len() / 4);
    for_each_token(text, |token| tokens.push(token));

    tokens
}

/// The class of a character in the split pattern: S space, N number, U upper case, W lower case,
/// B other letters, M combining marks, "." the rest.
fn class(c: char) -> u8 {
    let code = c as usize;

    CLASS_BLOCKS[usize::from(CLASS_INDEX[code >> 8]) << 8 | code & 0xff]
}

/// The length of a contraction such as 'll, or 0.
fn contraction(text: &str) -> usize {
    let mut chars = text.chars();
    if chars.next() != Some('\'') {
        return 0;
    }
    match (chars.next(), chars.next().map(|c| c.to_ascii_lowercase())) {
        (Some(c @ ('s' | 'S' | 'ſ' | 'd' | 'D' | 'm' | 'M' | 't' | 'T')), _) => 1 + c.len_utf8(),
        (Some('l' | 'L'), Some('l')) | (Some('v' | 'V' | 'r' | 'R'), Some('e')) => 3,
        _ => 0,
    }
}

fn for_each_token(text: &str, mut emit: impl FnMut(u32)) {
    let mut start = 0;
    while start < text.len() {
        let end = start + piece_length(&text[start..]);
        let piece = &text.as_bytes()[start..end];
        match rank(piece) {
            NO_RANK if piece.len() <= MAX_SCANNED_BYTES => merge_short(piece, &mut emit),
            NO_RANK => merge_long(piece, &mut emit),
            token => emit(token),
        }
        start = end;
    }
}

/// The length of a word: an optional leading symbol, upper case letters, lower case letters and a
/// contraction. Letters without case and marks count as both cases. Returns 0 when no word starts here.
fn letters(text: &str) -> usize {
    let mut chars = text.char_indices();
    let Some((_, first)) = chars.next() else {
        return 0;
    };
    let first_class = class(first);
    let leads = !matches!(first, '\r' | '\n') && matches!(first_class, b'S' | b'M' | b'.');
    let with_lead = if leads {
        word(text, first.len_utf8(), true)
    } else {
        0
    };
    if with_lead > 0 {
        return with_lead;
    }
    let lower_word = word(text, 0, true);
    if lower_word > 0 {
        return lower_word;
    }
    let with_lead = if leads {
        word(text, first.len_utf8(), false)
    } else {
        0
    };

    if with_lead > 0 {
        with_lead
    } else {
        word(text, 0, false)
    }
}

/// Merges the lowest-ranked pairs of a long piece first, with a heap so long runs stay fast.
fn merge_long(piece: &[u8], emit: &mut impl FnMut(u32)) {
    let mut next: Vec<usize> = (1..=piece.len() + 1).collect();
    let mut previous: Vec<usize> = (0..=piece.len()).map(|at| at.wrapping_sub(1)).collect();
    let mut ranks = vec![NO_RANK; piece.len() + 1];
    let mut heap = BinaryHeap::new();
    let pair = |next: &[usize], at: usize| {
        let middle = next[at];
        if middle >= piece.len() {
            NO_RANK
        } else {
            rank(&piece[at..next[middle]])
        }
    };
    for (at, rank) in ranks.iter_mut().enumerate().take(piece.len()) {
        *rank = pair(&next, at);
        if *rank != NO_RANK {
            heap.push(Reverse((*rank, at)));
        }
    }
    while let Some(Reverse((rank, at))) = heap.pop() {
        if ranks[at] != rank {
            continue;
        }
        let merged = next[at];
        ranks[merged] = NO_RANK;
        next[at] = next[merged];
        previous[next[merged]] = at;
        for changed in [Some(at), at.checked_sub(1).map(|_| previous[at])]
            .into_iter()
            .flatten()
        {
            ranks[changed] = pair(&next, changed);
            if ranks[changed] != NO_RANK {
                heap.push(Reverse((ranks[changed], changed)));
            }
        }
    }
    let mut at = 0;
    while at < piece.len() {
        emit(rank(&piece[at..next[at]]));
        at = next[at];
    }
}

/// Merges the lowest-ranked pairs of a short piece first by scanning all of them.
fn merge_short(piece: &[u8], emit: &mut impl FnMut(u32)) {
    let mut starts = [0_usize; MAX_SCANNED_BYTES + 1];
    let mut ranks = [NO_RANK; MAX_SCANNED_BYTES + 1];
    let mut parts = piece.len();
    for at in 0..=parts {
        starts[at] = at;
        if at + 2 <= parts {
            ranks[at] = rank(&piece[at..at + 2]);
        }
    }
    loop {
        let mut best = 0;
        for at in 1..parts {
            if ranks[at] < ranks[best] {
                best = at;
            }
        }
        if ranks[best] == NO_RANK {
            break;
        }
        starts.copy_within(best + 2..=parts, best + 1);
        ranks.copy_within(best + 2..=parts, best + 1);
        parts -= 1;
        for at in best.saturating_sub(1)..=best {
            ranks[at] = if at + 2 <= parts {
                rank(&piece[starts[at]..starts[at + 2]])
            } else {
                NO_RANK
            };
        }
    }
    for at in 0..parts {
        emit(rank(&piece[starts[at]..starts[at + 1]]));
    }
}

/// The length of the first match of the o200k_base split pattern, tried in the pattern's order.
fn piece_length(text: &str) -> usize {
    let word = letters(text);
    if word > 0 {
        return word;
    }
    let first = text.chars().next().map_or(b'.', class);
    if first == b'N' {
        return run(text, |c| class(c) == b'N', 3);
    }
    let is_symbol = |c| matches!(class(c), b'.' | b'M');
    let space = usize::from(text.starts_with(' '));
    let symbols = run(&text[space..], is_symbol, usize::MAX);
    if symbols > 0 {
        let end = space + symbols;
        return end + run(&text[end..], |c| matches!(c, '\r' | '\n' | '/'), usize::MAX);
    }
    // Only white space is left. It ends after its last line break, else before the space of the next word.
    let spaces = run(text, |c| class(c) == b'S', usize::MAX);
    if let Some(line_break) = text[..spaces].rfind(['\r', '\n']) {
        return line_break + 1;
    }
    let last = text[..spaces].chars().next_back().map_or(0, char::len_utf8);
    if spaces < text.len() && spaces > last {
        spaces - last
    } else {
        spaces
    }
}

/// The token of the exact bytes, or NO_RANK.
fn rank(bytes: &[u8]) -> u32 {
    let hash = hash(bytes);
    let slots = SLOTS.len() / 4;
    let mut slot = hash as usize % slots;
    loop {
        let entry = word_at(SLOTS, slot);
        if entry == 0 {
            return NO_RANK;
        }
        let token = (entry & TOKEN_MASK) - 1;
        if entry >> 18 == (hash >> 50) as u32 && token_bytes(token) == bytes {
            return token;
        }
        slot = (slot + 1) % slots;
    }
}

/// The byte length of the leading characters that match, at most `limit` of them.
fn run(text: &str, matches: impl Fn(char) -> bool, limit: usize) -> usize {
    text.char_indices()
        .enumerate()
        .find(|(count, (_, c))| *count == limit || !matches(*c))
        .map_or(text.len(), |(_, (at, _))| at)
}

fn token_bytes(token: u32) -> &'static [u8] {
    let start = word_at(OFFSETS, token as usize) as usize;
    let end = word_at(OFFSETS, token as usize + 1) as usize;

    &VOCABULARY[TOKENS + start..TOKENS + end]
}

/// Matches upper case then lower case letters from `start`. With `lower`, at least one lower case letter
/// must follow, so the upper case run gives letters back; without it, one upper case letter is enough.
fn word(text: &str, start: usize, lower: bool) -> usize {
    let is_upper = |c| matches!(class(c), b'U' | b'B' | b'M');
    let is_lower = |c| matches!(class(c), b'W' | b'B' | b'M');
    let upper_end = start + run(&text[start..], is_upper, usize::MAX);
    let lower_end = upper_end + run(&text[upper_end..], is_lower, usize::MAX);
    let end = if lower && lower_end == upper_end {
        text[start..upper_end]
            .char_indices()
            .rev()
            .find(|(_, c)| is_lower(*c))
            .map_or(start, |(at, c)| start + at + c.len_utf8())
    } else if !lower && upper_end == start {
        start
    } else {
        lower_end
    };

    if end == start {
        0
    } else {
        end + contraction(&text[end..])
    }
}

fn word_at(words: &[u8], index: usize) -> u32 {
    let at = index * 4;

    u32::from_le_bytes([words[at], words[at + 1], words[at + 2], words[at + 3]])
}

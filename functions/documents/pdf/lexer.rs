use std::borrow::Cow;
use std::rc::Rc;

use bytes::Bytes;

use super::object::{Error, Obj, Res};

const MAX_OPERATOR: usize = 5;
const OPERATORS: &[&str] = &[
    "\"", "'", "B", "B*", "BD", "BDC", "BI", "BM", "BMC", "BT", "BX", "CS", "DP", "Do", "EI",
    "EMC", "ET", "EX", "F", "G", "ID", "J", "K", "M", "MP", "Q", "RG", "S", "SC", "SCN", "T*",
    "TD", "TJ", "TL", "Tc", "Td", "Tf", "Tj", "Tm", "Tr", "Ts", "Tw", "Tz", "W", "W*", "b", "b*",
    "c", "cm", "cs", "d", "d0", "d1", "f", "f*", "fa", "fal", "fals", "false", "g", "gs", "h", "i",
    "j", "k", "l", "m", "n", "nu", "nul", "null", "q", "re", "rg", "ri", "s", "sc", "scn", "sh",
    "true", "v", "w", "y",
];

const OPERATOR_KEYS: [u64; OPERATORS.len()] = {
    let mut keys = [0; OPERATORS.len()];
    let mut index = 0;
    while index < keys.len() {
        keys[index] = operator_key(OPERATORS[index].as_bytes());
        index += 1;
    }
    keys
};

/// A byte range with the read position semantics of a pdf.js stream.
#[derive(Clone)]
pub struct Source {
    pub data: Bytes,
    pub start: usize,
    pub end: usize,
    pub pos: usize,
    pub failure: Option<Error>,
}

/// `ch` is the current byte, or -1 at the end of the data.
pub struct Lexer {
    pub source: Source,
    pub ch: i32,
    pub known: bool,
    pub inline_image: Option<usize>,
    pub failure: Option<Error>,
}

impl Lexer {
    pub fn new(source: Source, known: bool) -> Self {
        let mut lexer = Self {
            source,
            ch: -1,
            known,
            inline_image: None,
            failure: None,
        };
        lexer.next();
        lexer
    }

    pub fn next(&mut self) -> i32 {
        self.ch = self.source.byte();
        if self.ch < 0 && self.failure.is_none() {
            self.failure = self.source.failure.clone();
        }
        self.ch
    }

    pub fn object(&mut self) -> Res<Obj> {
        let mut comment = false;
        loop {
            if self.ch < 0 {
                if let Some(error) = &self.failure {
                    return Err(error.clone());
                }
                return Ok(Obj::Eof);
            }
            if comment {
                if self.ch == 0x0a || self.ch == 0x0d {
                    comment = false;
                }
            } else if self.ch == 0x25 {
                comment = true;
            } else if !is_space(self.ch) {
                break;
            }
            self.next();
        }
        let first = self.ch as u8;
        match first {
            b'0'..=b'9' | b'+' | b'-' | b'.' => return self.number(),
            b'(' => return Ok(self.string()),
            b'/' => return Ok(self.name()),
            b'[' | b']' | b'{' | b'}' => {
                self.next();
                return Ok(command(first));
            }
            b'<' => {
                if self.next() == 0x3c {
                    self.next();
                    return Ok(Obj::Cmd("<<".into()));
                }
                return Ok(self.hex_string());
            }
            b'>' => {
                if self.next() == 0x3e {
                    self.next();
                    return Ok(Obj::Cmd(">>".into()));
                }
                return Ok(command(first));
            }
            b')' => {
                self.next();
                return Err(Error::format("Illegal character: 41"));
            }
            _ => {}
        }
        if !(0x20..=0x7f).contains(&first) && (0x20..=0x7f).contains(&self.source.peek()) {
            self.next();
            return Ok(command(first));
        }
        self.word(first)
    }

    pub fn skip_to_next_line(&mut self) {
        while self.ch >= 0 {
            if self.ch == 0x0d {
                if self.next() == 0x0a {
                    self.next();
                }
                return;
            }
            if self.ch == 0x0a {
                self.next();
                return;
            }
            self.next();
        }
    }

    fn hex_string(&mut self) -> Obj {
        let mut text = Vec::new();
        let mut first = None;
        loop {
            if self.ch < 0 {
                break;
            }
            if self.ch == 0x3e {
                self.next();
                break;
            }
            if let Some(digit) = hex_digit(self.ch) {
                match first.take() {
                    None => first = Some(digit),
                    Some(high) => text.push(high << 4 | digit),
                }
            }
            self.next();
        }
        if let Some(high) = first {
            text.push(high << 4);
        }
        Obj::Str(Rc::from(text))
    }

    fn name(&mut self) -> Obj {
        let rest = self.source.peek_bytes(usize::MAX);
        let length = rest
            .iter()
            .take_while(|byte| (0x21..0x7f).contains(*byte) && !is_delimiter(i32::from(**byte)))
            .count();
        // Most names are plain ASCII without escapes, so they are taken in one piece.
        if !rest[..length].contains(&b'#')
            && rest
                .get(length)
                .is_none_or(|byte| is_delimiter(i32::from(*byte)))
            && let Ok(name) = std::str::from_utf8(&rest[..length])
        {
            let name = Obj::Name(Rc::from(name));
            self.source.pos += length;
            self.next();
            return name;
        }
        let mut text = String::new();
        while self.next() >= 0 && !is_delimiter(self.ch) {
            if self.ch != 0x23 {
                text.push(char_of(self.ch));
                continue;
            }
            self.next();
            if is_delimiter(self.ch) {
                text.push('#');
                break;
            }
            let Some(high) = hex_digit(self.ch) else {
                text.push('#');
                text.push(char_of(self.ch));
                continue;
            };
            let previous = self.ch;
            self.next();
            if let Some(low) = hex_digit(self.ch) {
                text.push(char_of(i32::from(high << 4 | low)));
                continue;
            }
            text.push('#');
            text.push(char_of(previous));
            if is_delimiter(self.ch) {
                break;
            }
            text.push(char_of(self.ch));
        }
        Obj::Name(Rc::from(text))
    }

    fn number(&mut self) -> Res<Obj> {
        let mut divide = 0.0;
        let mut sign = 1.0;
        if self.ch == 0x2d {
            sign = -1.0;
            if self.next() == 0x2d {
                self.next();
            }
        } else if self.ch == 0x2b {
            self.next();
        }
        while self.ch == 0x0a || self.ch == 0x0d {
            self.next();
        }
        if self.ch == 0x2e {
            divide = 10.0;
            self.next();
        }
        if !(0x30..=0x39).contains(&self.ch) {
            if matches!(self.ch, 0x20 | 0x09 | 0x0d | 0x0a | 0x28 | 0x3c | -1) {
                return Ok(Obj::Num(0.0));
            }
            return Err(Error::format(format!(
                "Invalid number: {} (charCode {})",
                char_of(self.ch),
                self.ch
            )));
        }
        let mut value = f64::from(self.ch - 0x30);
        while self.next() >= 0 {
            match self.ch as u8 {
                digit @ b'0'..=b'9' => {
                    if divide != 0.0 {
                        divide *= 10.0;
                    }
                    value = value * 10.0 + f64::from(digit - b'0');
                }
                b'.' if divide == 0.0 => divide = 1.0,
                b'-' => {}
                _ => break,
            }
        }
        if divide != 0.0 {
            value /= divide;
        }
        Ok(Obj::Num(sign * value))
    }

    fn string(&mut self) -> Obj {
        let mut depth = 1;
        let mut text: Vec<u16> = Vec::new();
        self.next();
        loop {
            match self.ch {
                -1 => break,
                0x28 => {
                    depth += 1;
                    text.push(0x28);
                }
                0x29 => {
                    depth -= 1;
                    if depth == 0 {
                        self.next();
                        break;
                    }
                    text.push(0x29);
                }
                0x5c => {
                    self.next();
                    match self.ch {
                        -1 => break,
                        0x6e => text.push(0x0a),
                        0x72 => text.push(0x0d),
                        0x74 => text.push(0x09),
                        0x62 => text.push(0x08),
                        0x66 => text.push(0x0c),
                        0x30..=0x37 => {
                            let mut value = (self.ch & 0x0f) as u16;
                            self.next();
                            if !(0x30..=0x37).contains(&self.ch) {
                                text.push(value);
                                continue;
                            }
                            value = value << 3 | (self.ch & 0x0f) as u16;
                            self.next();
                            if !(0x30..=0x37).contains(&self.ch) {
                                text.push(value);
                                continue;
                            }
                            text.push(value << 3 | (self.ch & 0x0f) as u16);
                        }
                        0x0d => {
                            if self.source.peek() == 0x0a {
                                self.next();
                            }
                        }
                        0x0a => {}
                        other => text.push(other as u16),
                    }
                }
                other => text.push(other as u16),
            }
            self.next();
        }
        Obj::Str(Rc::from(text))
    }

    /// The operator at the read position, which may run into the text after it.
    fn known_word(&self) -> Option<&'static str> {
        let rest = &self.source.data[self.source.pos - 1..self.source.end];
        let mut known = None;
        for length in 1..=MAX_OPERATOR + 1 {
            let next = rest.get(..length).and_then(find_operator);
            if known.is_some() && next.is_none() {
                return known;
            }
            known = next;
            if rest
                .get(length)
                .is_none_or(|byte| is_delimiter(i32::from(*byte)))
            {
                return known;
            }
        }
        None
    }

    fn word(&mut self, first: u8) -> Res<Obj> {
        if self.known
            && let Some(operator) = self.known_word()
            && !matches!(operator, "BI" | "true" | "false" | "null")
        {
            self.source.pos += operator.len() - 1;
            self.next();
            return Ok(Obj::Cmd(Cow::Borrowed(operator)));
        }
        let mut text = String::new();
        text.push(char::from(first));
        let mut known = self.operator(&text);
        let mut length = 1;
        while self.next() >= 0 && !is_delimiter(self.ch) {
            let end = text.len();
            text.push(char_of(self.ch));
            let next_known = self.operator(&text);
            if known.is_some() && next_known.is_none() {
                text.truncate(end);
                break;
            }
            if length == 128 {
                return Err(Error::format("Command token too long: 128"));
            }
            length += 1;
            known = next_known;
        }
        Ok(match &*text {
            "true" => Obj::Bool(true),
            "false" => Obj::Bool(false),
            "null" => Obj::Null,
            _ => {
                if text == "BI" {
                    self.inline_image = Some(self.source.pos);
                }
                Obj::Cmd(known.map_or(Cow::Owned(text), Cow::Borrowed))
            }
        })
    }

    /// The operator that `text` spells, when the lexer reads page content.
    fn operator(&self, text: &str) -> Option<&'static str> {
        find_operator(text.as_bytes()).filter(|_| self.known)
    }
}

impl Source {
    pub fn new(data: Vec<u8>) -> Self {
        let end = data.len();
        Self {
            data: data.into(),
            start: 0,
            end,
            pos: 0,
            failure: None,
        }
    }

    pub fn byte(&mut self) -> i32 {
        if self.pos >= self.end {
            return -1;
        }
        self.pos += 1;
        i32::from(self.data[self.pos - 1])
    }

    pub fn peek(&self) -> u8 {
        if self.pos >= self.end {
            return 0xff;
        }
        self.data[self.pos]
    }

    pub fn peek_bytes(&self, length: usize) -> &[u8] {
        let pos = self.pos.min(self.end);
        &self.data[pos..self.end.min(pos.saturating_add(length))]
    }

    /// A missing length, or a zero end, means the rest of the data.
    pub fn sub(&self, start: usize, length: Option<usize>) -> Self {
        let end = match length {
            Some(length) if start + length > 0 => (start + length).min(self.data.len()),
            _ => self.data.len(),
        };
        Self {
            data: self.data.clone(),
            start,
            end,
            pos: start,
            failure: None,
        }
    }
}

pub fn hex_digit(ch: i32) -> Option<u16> {
    match ch {
        0x30..=0x39 => Some((ch & 0x0f) as u16),
        0x41..=0x46 | 0x61..=0x66 => Some((ch & 0x0f) as u16 + 9),
        _ => None,
    }
}

pub fn find_operator(text: &[u8]) -> Option<&'static str> {
    if text.len() > MAX_OPERATOR {
        return None;
    }
    let index = OPERATOR_KEYS.binary_search(&operator_key(text)).ok()?;
    Some(OPERATORS[index])
}

/// The space, tab, CR and LF test, narrower than the lexer's own.
pub fn is_white(ch: i32) -> bool {
    matches!(ch, 0x20 | 0x09 | 0x0d | 0x0a)
}

fn char_of(ch: i32) -> char {
    char::from_u32(ch as u32 & 0xffff).unwrap_or('\u{fffd}')
}

fn command(byte: u8) -> Obj {
    Obj::Cmd(match byte {
        b'[' => "[".into(),
        b']' => "]".into(),
        _ => char::from(byte).to_string().into(),
    })
}

fn is_delimiter(ch: i32) -> bool {
    is_space(ch)
        || matches!(
            ch,
            0x25 | 0x28 | 0x29 | 0x2f | 0x3c | 0x3e | 0x5b | 0x5d | 0x7b | 0x7d
        )
}

/// Packs the text into a number that sorts the same way.
const fn operator_key(text: &[u8]) -> u64 {
    let mut key = 0;
    let mut index = 0;
    while index < 8 {
        key = key << 8
            | if index < text.len() {
                text[index] as u64
            } else {
                0
            };
        index += 1;
    }
    key
}

fn is_space(ch: i32) -> bool {
    matches!(ch, 0x00 | 0x09 | 0x0a | 0x0c | 0x0d | 0x20)
}

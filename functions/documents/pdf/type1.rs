use super::bytes::{Bytes, latin1};
use super::lexer::{hex_digit, is_white};
use super::object::{Error, Res};
use super::tables;
use crate::number::{parse_float, parse_int};
use foldhash::{HashMap, HashMapExt};

const CHARSTRING_KEY: u16 = 4330;
const EEXEC: &[u8] = b"eexec";
const EEXEC_KEY: u16 = 55665;
const MAX_SUBR_NESTING: usize = 16;
const PFB_HEADER: usize = 6;
const SCAN_LENGTH: usize = 2048;

/// What the clear-text header of a Type 1 font says.
#[derive(Default)]
pub struct Header {
    pub encoding: Option<Encoding>,
    pub matrix: Option<Vec<f64>>,
}

pub enum Encoding {
    Custom(Vec<(u32, String)>),
    Named(&'static str),
}

struct Tokens<'a> {
    source: Bytes<'a>,
    ch: i32,
}

/// Reads the header, and the glyph widths by glyph name.
pub fn read(data: &[u8], length: Option<f64>, header: &mut Header) -> Res<Vec<(String, f64)>> {
    let mut file = Bytes::new(data);
    let mut length = length;
    let start = &data[..data.len().min(PFB_HEADER)];
    let has_pfb_header = start.starts_with(&[0x80, 1]);
    if has_pfb_header {
        file.pos += PFB_HEADER;
        length = <[u8; 4]>::try_from(start.get(2..).unwrap_or_default())
            .ok()
            .map(|length| f64::from(i32::from_le_bytes(length)));
    }
    read_header(header_block(&mut file, length), header);
    if has_pfb_header {
        file.take(PFB_HEADER);
    }
    let program = file.take(0);
    if program.is_empty() {
        return Err(Error::format("getEexecBlock - no font program found."));
    }
    let hex = |index: usize| {
        program
            .get(index)
            .is_some_and(|byte| byte.is_ascii_hexdigit())
    };
    let is_text = (hex(0) || is_white(i32::from(program[0]))) && (1..8).all(hex);
    let program = if is_text {
        decrypt(&hex_bytes(program), EEXEC_KEY, 4)
    } else {
        decrypt(program, EEXEC_KEY, 4)
    };
    Ok(read_program(&program))
}

/// Reads a CID-keyed font (Adobe Technical Note 5014), or None when the data is not one.
pub fn read_cid_keyed(data: &[u8]) -> Option<Header> {
    let sample = latin1(&data[..data.len().min(SCAN_LENGTH)]);
    let is_keyed = sample.starts_with("%!")
        && (sample.contains("Resource-CIDFont")
            || sample.split("/CIDFontType").skip(1).any(is_type_zero));
    if !is_keyed {
        return None;
    }
    let mut tokens = Tokens::new(data);
    let mut header = Header::default();
    let mut numbers: HashMap<String, i32> = HashMap::new();
    let mut previous: Vec<String> = Vec::new();
    loop {
        let token = tokens.next()?;
        if token == "StartData" {
            break;
        }
        previous.push(token.clone());
        if token != "/" {
            continue;
        }
        let name = tokens.next()?;
        previous.push(name.clone());
        match name.as_str() {
            "FontMatrix" => header.matrix = Some(tokens.numbers()),
            "CIDCount" | "CIDMapOffset" | "GDBytes" => {
                let value = tokens.int();
                numbers.insert(name, value);
            }
            _ => {}
        }
    }
    let [.., open, kind, close, length] = previous.as_slice() else {
        return None;
    };
    let number = |name: &str| numbers.get(name).copied();
    let is_valid = open == "("
        && close == ")"
        && (kind == "Binary" || kind == "Hex")
        && length.bytes().all(|byte| byte.is_ascii_digit())
        && number("CIDCount").is_some_and(|count| count > 0)
        && number("CIDMapOffset").is_some_and(|offset| offset >= 0)
        && number("GDBytes").is_some_and(|size| (1..=4).contains(&size));
    is_valid.then_some(header)
}

impl<'a> Tokens<'a> {
    fn new(data: &'a [u8]) -> Self {
        let mut source = Bytes::new(data);
        let ch = source.byte();
        Self { source, ch }
    }

    fn advance(&mut self) -> i32 {
        self.ch = self.source.byte();
        self.ch
    }

    fn int(&mut self) -> i32 {
        let token = self.next().unwrap_or_default();
        parse_int(&token, 10).map_or(0, |value| value as i64 as i32)
    }

    fn next(&mut self) -> Option<String> {
        let mut is_comment = false;
        loop {
            if self.ch == -1 {
                return None;
            }
            if is_comment {
                is_comment = !matches!(self.ch, 0x0a | 0x0d);
            } else if self.ch == 0x25 {
                is_comment = true;
            } else if !is_white(self.ch) {
                break;
            }
            self.advance();
        }
        let mut token = String::new();
        token.push(char::from(self.ch as u8));
        if is_special(self.ch) {
            self.advance();
            return Some(token);
        }
        while self.advance() >= 0 && !is_white(self.ch) && !is_special(self.ch) {
            token.push(char::from(self.ch as u8));
        }
        Some(token)
    }

    fn numbers(&mut self) -> Vec<f64> {
        self.next();
        let mut numbers = Vec::new();
        while let Some(token) = self.next().filter(|token| token != "]" && token != "}") {
            numbers.push(parse_float(&token));
        }
        numbers
    }

    fn previous(&mut self) {
        self.source.pos = self.source.pos.saturating_sub(2);
        self.advance();
    }

    /// The bytes of a charstring or subroutine, decrypted.
    fn program(&mut self, length: i32, skipped: f64) -> Vec<u8> {
        let data = match length {
            1.. => self.source.take(length as usize),
            _ => &[],
        };
        if skipped == -1.0 {
            return data.to_vec();
        }
        decrypt(data, CHARSTRING_KEY, skipped.max(0.0) as usize)
    }
}

fn decrypt(data: &[u8], key: u16, skipped: usize) -> Vec<u8> {
    let mut key = key;
    let mut plain = Vec::with_capacity(data.len());
    for byte in data {
        plain.push(byte ^ (key >> 8) as u8);
        key = u16::from(*byte)
            .wrapping_add(key)
            .wrapping_mul(52845)
            .wrapping_add(22719);
    }
    plain.split_off(skipped.min(plain.len()))
}

/// The end of the signature and the white space after it, or where the scan stopped.
fn find_eexec(block: &[u8], start: usize) -> (bool, usize) {
    let limit = block.len().saturating_sub(EEXEC.len());
    let mut position = start;
    while position < limit {
        if block[position..].starts_with(EEXEC) {
            position += EEXEC.len();
            while position < block.len() && is_white(i32::from(block[position])) {
                position += 1;
            }
            return (true, position);
        }
        position += 1;
    }
    (false, position)
}

/// The clear-text part, searched for when its declared length is wrong.
fn header_block<'a>(file: &mut Bytes<'a>, length: Option<f64>) -> &'a [u8] {
    let start = file.pos;
    let suggested = length.filter(|length| *length >= 0.0 && length.fract() == 0.0);
    let suggested = suggested.map_or(0, |length| length as usize);
    let block = file.take(suggested);
    if block.len() == suggested && suggested >= 2 * EEXEC.len() {
        let (found, end) = find_eexec(block, suggested - 2 * EEXEC.len());
        if found && end == suggested {
            return block;
        }
    }
    file.pos = start;
    loop {
        let rest = &file.data[file.pos.min(file.data.len())..];
        let (found, end) = find_eexec(&rest[..rest.len().min(SCAN_LENGTH)], 0);
        if end == 0 {
            break;
        }
        file.pos += end;
        if found {
            let actual = file.pos - start;
            file.pos = start;
            return file.take(actual);
        }
    }
    file.pos = start;
    file.take(suggested)
}

fn hex_bytes(data: &[u8]) -> Vec<u8> {
    let digits: Vec<u8> = data
        .iter()
        .filter_map(|byte| hex_digit(i32::from(*byte)))
        .map(|digit| digit as u8)
        .collect();
    digits
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| pair[0] << 4 | pair[1])
        .collect()
}

fn is_special(ch: i32) -> bool {
    matches!(ch, 0x2f | 0x5b | 0x5d | 0x7b | 0x7d | 0x28 | 0x29)
}

/// The regular expression `\s+0\b`.
fn is_type_zero(text: &str) -> bool {
    let rest = text.trim_start();
    let mut rest = rest.strip_prefix('0').unwrap_or_default().chars();
    text.starts_with(char::is_whitespace)
        && text.trim_start().starts_with('0')
        && rest
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
}

fn read_header(data: &[u8], header: &mut Header) {
    let mut tokens = Tokens::new(data);
    while let Some(token) = tokens.next() {
        if token != "/" {
            continue;
        }
        match tokens.next().as_deref() {
            Some("FontMatrix") => header.matrix = Some(tokens.numbers()),
            Some("Encoding") => {
                let argument = tokens.next().unwrap_or_default();
                if argument.is_empty() || !argument.bytes().all(|byte| byte.is_ascii_digit()) {
                    header.encoding = tables::encoding_name(&argument).map(Encoding::Named);
                    continue;
                }
                let size = parse_int(&argument, 10).map_or(0, |size| size as i64 as i32);
                let mut names: HashMap<u32, String> = HashMap::new();
                tokens.next();
                for _ in 0..size {
                    let mut token = tokens.next();
                    while !matches!(token.as_deref(), Some("dup" | "def")) {
                        token = tokens.next();
                        if token.is_none() {
                            return;
                        }
                    }
                    if token.as_deref() == Some("def") {
                        break;
                    }
                    let code = tokens.int();
                    tokens.next();
                    let glyph = tokens.next();
                    if let (Ok(code), Some(glyph)) = (u32::try_from(code), glyph) {
                        names.insert(code, glyph);
                    }
                    tokens.next();
                }
                let mut names: Vec<(u32, String)> = names.into_iter().collect();
                names.sort_unstable();
                header.encoding = Some(Encoding::Custom(names));
            }
            _ => {}
        }
    }
}

fn read_program(data: &[u8]) -> Vec<(String, f64)> {
    let mut tokens = Tokens::new(data);
    let mut skipped = 4.0;
    let mut subrs: HashMap<i32, Vec<u8>> = HashMap::new();
    let mut glyphs: Vec<(String, Vec<u8>)> = Vec::new();
    let (mut has_glyphs, mut has_subrs) = (false, false);
    while let Some(token) = tokens.next() {
        if token != "/" {
            continue;
        }
        match tokens.next().as_deref() {
            Some("CharStrings") if !has_glyphs => {
                has_glyphs = true;
                for _ in 0..4 {
                    tokens.next();
                }
                while let Some(token) = tokens.next().filter(|token| token != "end") {
                    if token != "/" {
                        continue;
                    }
                    let glyph = tokens.next().unwrap_or_default();
                    let length = tokens.int();
                    tokens.next();
                    let program = tokens.program(length, skipped);
                    tokens.advance();
                    match tokens.next().as_deref() {
                        Some("noaccess") => {
                            tokens.next();
                        }
                        Some("/") => tokens.previous(),
                        _ => {}
                    }
                    glyphs.push((glyph, program));
                }
            }
            Some("Subrs") if !has_subrs => {
                has_subrs = true;
                tokens.int();
                tokens.next();
                while tokens.next().as_deref() == Some("dup") {
                    let index = tokens.int();
                    let length = tokens.int();
                    tokens.next();
                    let program = tokens.program(length, skipped);
                    tokens.advance();
                    if tokens.next().as_deref() == Some("noaccess") {
                        tokens.next();
                    }
                    subrs.insert(index, program);
                }
            }
            Some(
                "BlueValues" | "OtherBlues" | "FamilyBlues" | "FamilyOtherBlues" | "StemSnapH"
                | "StemSnapV" | "StdHW" | "StdVW",
            ) => {
                tokens.numbers();
            }
            Some("lenIV") => skipped = parse_float(&tokens.next().unwrap_or("0".to_owned())),
            Some(
                "BlueShift" | "BlueFuzz" | "BlueScale" | "LanguageGroup" | "ExpansionFactor"
                | "ForceBold",
            ) => {
                tokens.next();
            }
            _ => {}
        }
    }
    glyphs
        .into_iter()
        .map(|(glyph, program)| {
            let width = width(&program, &subrs, &mut Vec::new(), 0);
            (glyph, width.unwrap_or(0.0))
        })
        .collect()
}

/// Runs a charstring up to the operator that sets its width.
fn width(
    program: &[u8],
    subrs: &HashMap<i32, Vec<u8>>,
    stack: &mut Vec<f64>,
    depth: usize,
) -> Option<f64> {
    if depth > MAX_SUBR_NESTING {
        return None;
    }
    let mut bytes = program.iter().copied();
    while let Some(byte) = bytes.next() {
        let mut next = || f64::from(bytes.next().unwrap_or(0));
        let value = match byte {
            10 => {
                let subr = subrs.get(&(stack.pop()? as i32))?;
                if let Some(width) = width(subr, subrs, stack, depth + 1) {
                    return Some(width);
                }
                continue;
            }
            11 => return None,
            13 => return stack.pop(),
            12 => {
                match next() as u8 {
                    7 => {
                        stack.pop();
                        return stack.pop();
                    }
                    12 => {
                        let divisor = stack.pop()?;
                        let dividend = stack.pop()?;
                        stack.push(dividend / divisor);
                    }
                    16 => {
                        stack.pop();
                        stack.pop();
                    }
                    17 => {}
                    _ => stack.clear(),
                }
                continue;
            }
            0..=31 => {
                stack.clear();
                continue;
            }
            32..=246 => f64::from(byte) - 139.0,
            247..=250 => (f64::from(byte) - 247.0) * 256.0 + next() + 108.0,
            251..=254 => -((f64::from(byte) - 251.0) * 256.0) - next() - 108.0,
            255 => {
                let bytes = [next() as u8, next() as u8, next() as u8, next() as u8];
                f64::from(i32::from_be_bytes(bytes))
            }
        };
        stack.push(value);
    }
    None
}

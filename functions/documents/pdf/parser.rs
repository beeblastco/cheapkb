use std::rc::Rc;

use super::crypto::Transform;
use super::filter::{Filter, Stream};
use super::lexer::{Lexer, Source, find_operator, is_white};
use super::object::{Dict, Error, Kind, Obj, Ref, Res, bytes_of, text_of};
use super::xref::Xref;

const EI_CHECK: usize = 15;
const END_LENGTH: usize = "endstream".len();
const MAX_DEPTH: usize = 5_000;
/// Operators that take up to a number of arguments rather than an exact one.
const VARIABLE: &[&str] = &["SC", "SCN", "sc", "scn"];

pub struct Parser<'a> {
    pub lexer: Lexer,
    pub buf1: Obj,
    pub buf2: Obj,
    xref: Option<&'a Xref>,
    streams: bool,
    recovery: bool,
    depth: usize,
}

impl<'a> Parser<'a> {
    pub fn new(lexer: Lexer, xref: Option<&'a Xref>, streams: bool) -> Res<Self> {
        let mut parser = Self {
            lexer,
            buf1: Obj::Null,
            buf2: Obj::Null,
            xref,
            streams,
            recovery: false,
            depth: 0,
        };
        parser.buf1 = parser.lexer.object()?;
        parser.buf2 = parser.lexer.object()?;
        Ok(parser)
    }

    pub fn object(&mut self) -> Res<Obj> {
        self.decrypted(None)
    }

    pub fn decrypted(&mut self, transform: Option<&Transform>) -> Res<Obj> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(Error::other("Maximum call stack size exceeded"));
        }
        let object = self.nested(transform);
        self.depth -= 1;
        object
    }

    pub fn recovering(mut self) -> Self {
        self.recovery = true;
        self
    }

    fn array(&mut self, transform: Option<&Transform>) -> Res<Obj> {
        let mut array = Vec::new();
        while !self.buf1.is_cmd("]") && !matches!(self.buf1, Obj::Eof) {
            array.push(self.decrypted(transform)?);
        }
        if matches!(self.buf1, Obj::Eof) {
            if self.recovery {
                return Ok(Obj::Array(Rc::new(array)));
            }
            return Err(Error::new(Kind::Eof, "End of file inside array."));
        }
        self.shift()?;
        Ok(Obj::Array(Rc::new(array)))
    }

    fn dict(&mut self, transform: Option<&Transform>) -> Res<Obj> {
        let mut dict = Dict::default();
        while !self.buf1.is_cmd(">>") && !matches!(self.buf1, Obj::Eof) {
            let Obj::Name(key) = self.buf1.clone() else {
                self.shift()?;
                continue;
            };
            self.shift()?;
            if matches!(self.buf1, Obj::Eof) {
                break;
            }
            let value = self.decrypted(transform)?;
            dict.map.insert(key, value);
        }
        let dict = Rc::new(dict);
        if matches!(self.buf1, Obj::Eof) {
            if self.recovery {
                return Ok(Obj::Dict(dict));
            }
            return Err(Error::new(Kind::Eof, "End of file inside dictionary."));
        }
        if self.buf2.is_cmd("stream") {
            if self.streams {
                return self.stream(dict, transform);
            }
            return Ok(Obj::Dict(dict));
        }
        self.shift()?;
        Ok(Obj::Dict(dict))
    }

    fn fetch(&self, object: &Obj) -> Res<Obj> {
        match self.xref {
            Some(xref) => xref.resolve(object),
            None => Ok(object.clone()),
        }
    }

    fn filter(
        &self,
        name: &str,
        params: &Obj,
        dict: &Dict,
        transform: Option<&Transform>,
        filters: &mut Vec<Filter>,
    ) -> Res<()> {
        let param = |key: &str| match params {
            Obj::Dict(params) => self.get(params, key),
            _ => Ok(Obj::Undefined),
        };
        match name {
            "Fl" | "FlateDecode" => filters.push(Filter::Flate),
            "LZW" | "LZWDecode" => {
                let mut early = 1;
                if params.truthy() {
                    if params.dict().is_none() {
                        return Err(Error::other("params.has is not a function"));
                    }
                    let value = param("EarlyChange")?;
                    if !matches!(value, Obj::Undefined) {
                        early = value.num().unwrap_or(0.0) as i32;
                    }
                }
                filters.push(Filter::Lzw { early });
            }
            "DCT" | "DCTDecode" | "JPX" | "JPXDecode" | "CCF" | "CCITTFaxDecode"
            | "JBIG2Decode" => filters.push(Filter::Image),
            "A85" | "ASCII85Decode" => filters.push(Filter::Ascii85),
            "AHx" | "ASCIIHexDecode" => filters.push(Filter::AsciiHex),
            "RL" | "RunLengthDecode" => filters.push(Filter::RunLength),
            "BrotliDecode" => filters.push(Filter::Brotli),
            "Crypt" => {
                if let (Some(transform), Some(xref)) = (transform, self.xref) {
                    let name = match param("Name")? {
                        name @ Obj::Name(_) => name,
                        _ => Obj::Name(Rc::from("Identity")),
                    };
                    filters.push(Filter::Decrypt(transform.stream(
                        xref,
                        dict,
                        Some(&name),
                    )?));
                }
            }
            _ => {}
        }
        if !matches!(filters.last(), Some(Filter::Flate | Filter::Lzw { .. })) {
            return Ok(());
        }
        let number = |key: &str, other: f64| -> Res<f64> {
            let value = param(key)?;
            Ok(if value.truthy() {
                value.num().unwrap_or(f64::NAN)
            } else {
                other
            })
        };
        let predictor = number("Predictor", 1.0)?;
        if predictor <= 1.0 {
            return Ok(());
        }
        if predictor < 10.0 && predictor != 2.0 || predictor > 15.0 {
            return Err(Error::format("Unsupported predictor"));
        }
        let bits = match param("BPC")? {
            Obj::Undefined => number("BitsPerComponent", 8.0)?,
            _ => number("BPC", 8.0)?,
        };
        filters.push(Filter::Predictor {
            predictor,
            colors: number("Colors", 1.0)?,
            bits,
            columns: number("Columns", 1.0)?,
        });
        Ok(())
    }

    fn filters(
        &self,
        dict: &Dict,
        length: usize,
        transform: Option<&Transform>,
    ) -> Res<Vec<Filter>> {
        let filter = self.get_either(dict, "F", "Filter")?;
        let params = self.get_either(dict, "DP", "DecodeParms")?;
        let mut filters = Vec::new();
        if let (Some(transform), Some(xref)) = (transform, self.xref)
            && !self.has_crypt(&filter)?
        {
            filters.push(Filter::Decrypt(transform.stream(xref, dict, None)?));
        }
        let mut chain = Vec::new();
        match &filter {
            Obj::Name(_) => chain.push((filter.clone(), params)),
            Obj::Array(names) => {
                for (index, name) in names.iter().enumerate() {
                    let name = self.fetch(name)?;
                    if name.name().is_none() {
                        return Err(Error::format("Bad filter name"));
                    }
                    let params = match &params {
                        Obj::Array(params) => match params.get(index) {
                            Some(params) => self.fetch(params)?,
                            None => Obj::Null,
                        },
                        _ => Obj::Null,
                    };
                    chain.push((name, params));
                }
            }
            _ => {}
        }
        for (index, (name, params)) in chain.iter().enumerate() {
            if index == 0 && length == 0 {
                filters.push(Filter::Empty);
                continue;
            }
            let count = filters.len();
            let name = name.name().unwrap_or_default();
            if self
                .filter(name, params, dict, transform, &mut filters)
                .is_err()
            {
                filters.truncate(count);
                filters.push(Filter::Empty);
            }
        }
        Ok(filters)
    }

    fn get(&self, dict: &Dict, key: &str) -> Res<Obj> {
        match self.xref {
            Some(xref) => xref.get(dict, key),
            None => Ok(dict.raw(key)),
        }
    }

    fn get_either(&self, dict: &Dict, first: &str, second: &str) -> Res<Obj> {
        self.get(dict, if dict.has(first) { first } else { second })
    }

    fn has_crypt(&self, filter: &Obj) -> Res<bool> {
        if let Obj::Array(filters) = filter {
            for filter in filters.iter() {
                if self.fetch(filter)?.is_name("Crypt") {
                    return Ok(true);
                }
            }
        }
        Ok(filter.is_name("Crypt"))
    }

    fn inline_image(&mut self, transform: Option<&Transform>) -> Res<Obj> {
        let mut dict = Dict::default();
        while !self.buf1.is_cmd("ID") && !matches!(self.buf1, Obj::Eof) {
            let Obj::Name(key) = self.buf1.clone() else {
                return Err(Error::format("Dictionary key must be a name object"));
            };
            self.shift()?;
            if matches!(self.buf1, Obj::Eof) {
                break;
            }
            let value = self.decrypted(transform)?;
            dict.map.insert(key, value);
        }
        let mut filter = self.get_either(&dict, "F", "Filter")?;
        if let Obj::Array(filters) = &filter {
            filter = match filters.first() {
                Some(first) => self.fetch(first)?,
                None => Obj::Null,
            };
        }
        let source = &mut self.lexer.source;
        let start = source.pos;
        let length = match filter.name() {
            Some("DCT" | "DCTDecode") => {
                let found = jpeg_end(source);
                skip_ei(source, start, found)?
            }
            Some("A85" | "ASCII85Decode") => {
                let found = find_byte(source, 0x7e);
                skip_ei(source, start, found)?
            }
            Some("AHx" | "ASCIIHexDecode") => {
                let found = find_byte(source, 0x3e);
                skip_ei(source, start, found)?
            }
            _ => default_inline_end(source)?,
        };
        let base = source.sub(start, Some(length));
        let filters = self.filters(&dict, length, transform)?;
        self.buf2 = Obj::Cmd("EI".into());
        self.shift()?;
        Ok(Obj::Stream(Rc::new(Stream::new(
            Rc::new(dict),
            base,
            filters,
        ))))
    }

    fn nested(&mut self, transform: Option<&Transform>) -> Res<Obj> {
        let buf1 = std::mem::replace(&mut self.buf1, Obj::Null);
        self.shift()?;
        match &buf1 {
            Obj::Cmd(name) => match &**name {
                "BI" => self.inline_image(transform),
                "[" => self.array(transform),
                "<<" => self.dict(transform),
                _ => Ok(buf1),
            },
            Obj::Num(num) if num.fract() == 0.0 && self.buf2.is_cmd("R") => {
                let Some(generation) = self.buf1.int() else {
                    return Ok(buf1);
                };
                let object = Ref {
                    num: *num as u32,
                    generation: generation as u32,
                };
                self.shift()?;
                self.shift()?;
                Ok(Obj::Ref(object))
            }
            Obj::Str(text) => match (transform, self.xref) {
                (Some(transform), Some(xref)) => {
                    let cipher = transform.string(xref)?;
                    Ok(Obj::Str(text_of(&cipher.decrypt_string(&bytes_of(text)))))
                }
                _ => Ok(buf1),
            },
            _ => Ok(buf1),
        }
    }

    fn shift(&mut self) -> Res<()> {
        if self.buf2.is_cmd("ID") {
            self.buf1 = std::mem::replace(&mut self.buf2, Obj::Null);
            return Ok(());
        }
        let next = self.lexer.object();
        self.buf1 = std::mem::replace(&mut self.buf2, Obj::Null);
        self.buf2 = next?;
        Ok(())
    }

    fn stream(&mut self, dict: Rc<Dict>, transform: Option<&Transform>) -> Res<Obj> {
        self.lexer.skip_to_next_line();
        let start = self.lexer.source.pos.saturating_sub(1);
        let length = self.get(&dict, "Length")?.int().unwrap_or(0.0);
        self.lexer.source.pos = (start as f64 + length).max(0.0) as usize;
        self.lexer.next();
        let mut length = length.max(0.0) as usize;
        if self.shift().is_ok() && self.buf2.is_cmd("endstream") {
            self.shift()?;
        } else {
            let source = &mut self.lexer.source;
            let Some(end) = stream_end(source, start) else {
                return Err(Error::format("Missing endstream command."));
            };
            source.pos = end;
            length = end - start;
            self.lexer.next();
            self.shift()?;
            self.shift()?;
        }
        self.shift()?;
        let base = self.lexer.source.sub(start, Some(length));
        let filters = self.filters(&dict, length, transform)?;
        Ok(Obj::Stream(Rc::new(Stream::new(dict, base, filters))))
    }
}

/// The argument count of a content operator, and whether it is only a maximum.
pub fn argument_count(operator: &str) -> Option<(usize, bool)> {
    let count = match operator {
        "BM" | "BD" | "true" | "fa" | "fal" | "fals" | "false" | "nu" | "nul" | "null" => {
            return None;
        }
        "SC" | "sc" => 4,
        "SCN" | "scn" => 33,
        "cm" | "c" | "Tm" | "d1" => 6,
        "v" | "y" | "re" | "K" | "k" => 4,
        "\"" | "RG" | "rg" => 3,
        "d" | "m" | "l" | "Tf" | "Td" | "TD" | "d0" | "DP" | "BDC" => 2,
        "w" | "J" | "j" | "M" | "ri" | "i" | "gs" | "Tc" | "Tw" | "Tz" | "TL" | "Tr" | "Ts"
        | "Tj" | "TJ" | "'" | "CS" | "cs" | "G" | "g" | "sh" | "EI" | "Do" | "MP" | "BMC" => 1,
        _ if find_operator(operator.as_bytes()).is_some() => 0,
        _ => return None,
    };
    Some((count, VARIABLE.contains(&operator)))
}

/// Finds the `EI` that is followed by plain text and a valid operator.
fn default_inline_end(source: &mut Source) -> Res<usize> {
    let start = source.pos;
    let mut state = 0;
    let mut maybe = None;
    let ended = loop {
        let ch = source.byte();
        if ch < 0 {
            break true;
        }
        if state < 2 {
            state = match (state, ch) {
                (0, 0x45) => 1,
                (1, 0x49) => 2,
                _ => 0,
            };
            continue;
        }
        if !matches!(ch, 0x20 | 0x0a | 0x0d) {
            state = 0;
            continue;
        }
        maybe = Some(source.pos);
        let following = source.peek_bytes(EI_CHECK);
        if following.is_empty() {
            break false;
        }
        let binary = following.iter().enumerate().any(|(index, byte)| {
            let lone_nul = *byte == 0 && following.get(index + 1) != Some(&0);
            !lone_nul && !matches!(*byte, 0x0a | 0x0d | 0x20..=0x7f)
        });
        if binary {
            state = 0;
            continue;
        }
        let sample = Source::new(Rc::new(source.peek_bytes(5 * EI_CHECK).to_vec()));
        if starts_with_operator(Lexer::new(sample, true))? {
            break false;
        }
        state = 0;
    };
    if ended && let Some(maybe) = maybe {
        source.pos = maybe;
    }
    let before = source.pos.checked_sub(4).map(|pos| source.data[pos]);
    let offset = match before {
        Some(byte) if is_white(i32::from(byte)) => 4,
        _ => 3,
    };
    Ok(source.pos.saturating_sub(offset + start))
}

fn find_byte(source: &mut Source, wanted: i32) -> bool {
    loop {
        let ch = source.byte();
        if ch < 0 || ch == wanted {
            return ch >= 0;
        }
    }
}

/// Reads up to the end-of-image marker, stepping over segments by their length.
fn jpeg_end(source: &mut Source) -> bool {
    loop {
        let ch = source.byte();
        if ch < 0 {
            return false;
        }
        if ch != 0xff {
            continue;
        }
        match source.byte() {
            0xff => source.pos -= 1,
            0xd9 => return true,
            0xc0..=0xcf | 0xda..=0xef | 0xfe => {
                let (high, low) = (source.byte(), source.byte());
                if low < 0 {
                    return false;
                }
                let length = high << 8 | low;
                if length > 2 {
                    source.pos += length as usize - 2;
                } else {
                    source.pos -= 2;
                }
            }
            _ => {}
        }
    }
}

fn skip_ei(source: &mut Source, start: usize, found: bool) -> Res<usize> {
    if !found {
        source.pos = start;
        return default_inline_end(source);
    }
    let length = source.pos - start;
    let mut state = 0;
    loop {
        let ch = source.byte();
        if ch < 0 || state == 2 {
            return Ok(length);
        }
        state = match (state, ch) {
            (0, 0x45) => 1,
            (1, 0x49) => 2,
            _ => 0,
        };
    }
}

fn starts_with_operator(mut lexer: Lexer) -> Res<bool> {
    let mut count = 0;
    loop {
        match lexer.object()? {
            Obj::Eof => return Ok(false),
            Obj::Cmd(name) => {
                let Some((wanted, variable)) = argument_count(&name) else {
                    return Ok(false);
                };
                if count == wanted || variable && count < wanted {
                    return Ok(true);
                }
                count = 0;
            }
            _ => count += 1,
        }
    }
}

/// Finds `endstream`, also when it is misspelled or cut short.
fn stream_end(source: &Source, start: usize) -> Option<usize> {
    let data = &source.data[..source.end];
    (start..data.len().saturating_sub(END_LENGTH)).find(|pos| {
        let Some(rest) = data[*pos..].strip_prefix(b"end") else {
            return false;
        };
        rest.starts_with(b"stream")
            || [&b"steam"[..], b"strea"]
                .iter()
                .any(|part| rest.starts_with(part) && is_white(i32::from(rest[part.len()])))
    })
}

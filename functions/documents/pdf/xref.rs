use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;

use super::crypto::Encryption;
use super::filter::Stream;
use super::lexer::{Lexer, Source};
use super::object::{Dict, Error, Kind, Obj, Ref, Res};
use super::parser::Parser;
use foldhash::{HashMap, HashSet, HashSetExt};

const MAX_STREAM_BYTES: usize = 16 * 1024 * 1024;
const MAX_STREAMS: usize = 256;

#[derive(Clone, Copy)]
struct Entry {
    offset: f64,
    generation: i64,
    free: bool,
    uncompressed: bool,
}

/// The cross-reference table, which finds, decrypts and caches indirect objects.
pub struct Xref {
    pub source: Source,
    pub root: RefCell<Option<Rc<Dict>>>,
    cache: RefCell<HashMap<u32, Obj>>,
    encryption: RefCell<Option<Rc<Encryption>>>,
    entries: RefCell<HashMap<u32, Entry>>,
    generation_fallback: Cell<bool>,
    pending: RefCell<HashSet<Ref>>,
    queue: RefCell<VecDeque<f64>>,
    streams: RefCell<HashMap<Ref, Rc<Stream>>>,
    top: RefCell<Option<Rc<Dict>>>,
    visited_streams: RefCell<HashSet<u64>>,
}

impl Xref {
    pub fn new(source: Source) -> Self {
        Self {
            source,
            root: RefCell::default(),
            cache: RefCell::default(),
            encryption: RefCell::default(),
            entries: RefCell::default(),
            generation_fallback: Cell::new(false),
            pending: RefCell::default(),
            queue: RefCell::default(),
            streams: RefCell::default(),
            top: RefCell::default(),
            visited_streams: RefCell::default(),
        }
    }

    pub fn fetch(&self, object: Ref, plain: bool) -> Res<Obj> {
        if let Some(cached) = self.cache.borrow().get(&object.num) {
            if let Obj::Dict(dict) = cached
                && dict.id.get().is_none()
            {
                dict.id.set(Some(object));
            }
            return Ok(cached.clone());
        }
        if !plain && let Some(stream) = self.streams.borrow().get(&object) {
            return Ok(Obj::Stream(stream.clone()));
        }
        let Some(entry) = self.entry(object.num) else {
            return Ok(Obj::Null);
        };
        if !self.pending.borrow_mut().insert(object) {
            self.pending.borrow_mut().remove(&object);
            return Ok(Obj::Circular);
        }
        let result = if entry.uncompressed {
            self.fetch_uncompressed(object, entry, plain)
        } else {
            self.fetch_compressed(object, entry)
        };
        self.pending.borrow_mut().remove(&object);
        let result = result?;
        match &result {
            Obj::Dict(dict) => dict.id.set(Some(object)),
            Obj::Stream(stream) => {
                stream.dict.id.set(Some(object));
                if !plain {
                    let mut streams = self.streams.borrow_mut();
                    let held: usize = streams.values().map(|stream| stream.held()).sum();
                    // Streams still in use live on, and the others are decoded again when needed.
                    if streams.len() >= MAX_STREAMS || held > MAX_STREAM_BYTES {
                        streams.clear();
                    }
                    streams.insert(object, stream.clone());
                }
            }
            _ => {}
        }
        Ok(result)
    }

    /// The value of a key with a reference followed.
    pub fn get(&self, dict: &Dict, key: &str) -> Res<Obj> {
        match dict.map.get(key) {
            Some(Obj::Ref(object)) => self.fetch(*object, dict.plain.get()),
            Some(value) => Ok(value.clone()),
            None => Ok(Obj::Undefined),
        }
    }

    /// Like `get`, and also follows the references inside an array.
    pub fn get_array(&self, dict: &Dict, key: &str) -> Res<Obj> {
        let value = self.get(dict, key)?;
        let Obj::Array(array) = &value else {
            return Ok(value);
        };
        let items: Res<Vec<Obj>> = array
            .iter()
            .map(|item| match item {
                Obj::Ref(object) => self.fetch(*object, dict.plain.get()),
                _ => Ok(item.clone()),
            })
            .collect();
        Ok(Obj::Array(Rc::new(items?)))
    }

    pub fn parse(&self, start: f64, recovery: bool) -> Res<()> {
        *self.queue.borrow_mut() = VecDeque::from([start]);
        let trailer = if recovery {
            self.index_objects()?
        } else {
            self.read_tables()?
                .ok_or_else(|| Error::new(Kind::Parse, ""))?
        };
        if let Ok(Obj::Dict(encrypt)) = self.get(&trailer, "Encrypt") {
            let id = match self.get(&trailer, "ID")? {
                Obj::Array(ids) if !ids.is_empty() => match &ids[0] {
                    Obj::Str(id) => id.clone(),
                    _ => return Err(Error::other("Invalid argument for stringToBytes")),
                },
                _ => Rc::from([]),
            };
            encrypt.plain.set(true);
            let encryption = Encryption::new(self, &encrypt, &id)?;
            *self.encryption.borrow_mut() = Some(Rc::new(encryption));
        }
        if let Ok(Obj::Dict(root)) = self.get(&trailer, "Root")
            && let Ok(Obj::Dict(_)) = self.get(&root, "Pages")
        {
            *self.root.borrow_mut() = Some(root);
            return Ok(());
        }
        if !recovery {
            return Err(Error::new(Kind::Parse, ""));
        }
        Err(Error::other("Invalid Root reference."))
    }

    pub fn resolve(&self, object: &Obj) -> Res<Obj> {
        match object {
            Obj::Ref(object) => self.fetch(*object, false),
            _ => Ok(object.clone()),
        }
    }

    fn entry(&self, num: u32) -> Option<Entry> {
        let entry = *self.entries.borrow().get(&num)?;
        (!entry.free && entry.offset != 0.0).then_some(entry)
    }

    fn fetch_compressed(&self, object: Ref, entry: Entry) -> Res<Obj> {
        let table = entry.offset;
        let container = Ref {
            num: table as u32,
            generation: 0,
        };
        let Obj::Stream(stream) = self.fetch(container, false)? else {
            return Err(Error::format("bad ObjStm stream"));
        };
        let first = self.get(&stream.dict, "First")?.int();
        let count = self.get(&stream.dict, "N")?.int();
        let (Some(first), Some(count)) = (first, count) else {
            return Err(Error::format(
                "invalid first and n parameters for ObjStm stream",
            ));
        };
        if count < 0.0 {
            return Err(Error::other("Invalid array length"));
        }
        let count = count as usize;
        let source = stream.source();
        let start = source.start as f64 + first;
        let mut parser = Parser::new(Lexer::new(source.clone(), false), Some(self), true)?;
        let mut objects = Vec::new();
        for index in 0..count {
            let num = parser.object()?.int();
            let offset = parser.object()?.int();
            let (Some(num), Some(offset)) = (num, offset) else {
                return Err(Error::format("invalid object in the ObjStm stream"));
            };
            objects.push((num, offset));
            if let Some(entry) = self.entries.borrow_mut().get_mut(&(num as u32))
                && !entry.free
                && entry.offset == table
            {
                entry.generation = index as i64;
            }
        }
        let wanted = self
            .entries
            .borrow()
            .get(&object.num)
            .map_or(entry.generation, |entry| entry.generation);
        let mut found = None;
        for (index, (num, offset)) in objects.iter().enumerate() {
            let length = match objects.get(index + 1) {
                Some((_, next)) if next < offset => {
                    return Err(Error::format("Invalid offset in the ObjStm stream."));
                }
                Some((_, next)) => Some((next - offset) as usize),
                None => None,
            };
            let source = source.sub((start + offset).max(0.0) as usize, length);
            let object = Parser::new(Lexer::new(source, false), Some(self), true)?.object()?;
            if index as i64 == wanted {
                found = Some(object.clone());
            }
            if matches!(object, Obj::Stream(_)) {
                continue;
            }
            let num = *num as u32;
            if let Some(entry) = self.entries.borrow().get(&num)
                && entry.offset == table
                && entry.generation == index as i64
            {
                self.cache.borrow_mut().insert(num, object);
            }
        }
        found.ok_or_else(|| Error::entry(format!("Bad (compressed) XRef entry: {object}")))
    }

    fn fetch_uncompressed(&self, object: Ref, entry: Entry, plain: bool) -> Res<Obj> {
        let generation = i64::from(object.generation);
        if entry.generation != generation {
            if self.generation_fallback.get() && entry.generation < generation {
                let previous = Ref {
                    num: object.num,
                    generation: entry.generation as u32,
                };
                return self.fetch_uncompressed(previous, entry, plain);
            }
            return Err(Error::entry(format!(
                "Inconsistent generation in XRef: {object}"
            )));
        }
        let start = (entry.offset + self.source.start as f64).max(0.0) as usize;
        let source = self.source.sub(start, None);
        let mut parser = Parser::new(Lexer::new(source, false), Some(self), true)?;
        let num = parser.object()?;
        let generation = parser.object()?;
        let keyword = parser.object()?;
        let bad = || Error::entry(format!("Bad (uncompressed) XRef entry: {object}"));
        let Obj::Cmd(keyword) = keyword else {
            return Err(bad());
        };
        if num.num() != Some(f64::from(object.num))
            || generation.num() != Some(f64::from(object.generation))
        {
            return Err(bad());
        }
        if &*keyword != "obj" {
            return keyword
                .strip_prefix("obj")
                .and_then(|digits| crate::number::parse_int(digits, 10))
                .map(Obj::Num)
                .ok_or_else(bad);
        }
        let encryption = self.encryption.borrow().clone();
        let value = match encryption {
            Some(encryption) if !plain => parser.decrypted(Some(&encryption.transform(object)))?,
            _ => parser.object()?,
        };
        if !matches!(value, Obj::Stream(_)) {
            self.cache.borrow_mut().insert(object.num, value.clone());
        }
        Ok(value)
    }

    /// Rebuilds the table by scanning the whole file for objects.
    fn index_objects(&self) -> Res<Rc<Dict>> {
        self.entries.borrow_mut().clear();
        self.cache.borrow_mut().clear();
        self.streams.borrow_mut().clear();
        let data = &self.source.data[..self.source.end];
        let base = self.source.start;
        let mut position = base;
        let mut trailers = Vec::new();
        let mut tables = Vec::new();
        while position < data.len() {
            match data[position] {
                b'\t' | b'\n' | b'\r' | b' ' => {
                    position += 1;
                    continue;
                }
                b'%' => {
                    position += 1;
                    while position < data.len() && !matches!(data[position], b'\n' | b'\r') {
                        position += 1;
                    }
                    continue;
                }
                _ => {}
            }
            let token = scan_token(data, position);
            if is_keyword(token, b"xref") {
                position += find(&data[position..], b"trailer");
                trailers.push(position);
                position += find(&data[position..], b"startxref");
            } else if let Some((num, generation, _)) = object_header(token) {
                let start = position + token.len();
                let known = self.entries.borrow().get(&num).copied();
                let update = match known {
                    None => true,
                    Some(entry) if entry.generation == generation => {
                        let lexer = Lexer::new(self.source.sub(start, None), false);
                        let object = Parser::new(lexer, None, false).and_then(|mut p| p.object());
                        !matches!(object, Err(error) if error.kind == Kind::Eof)
                    }
                    Some(_) => false,
                };
                if update {
                    self.entries.borrow_mut().insert(
                        num,
                        Entry {
                            offset: (position - base) as f64,
                            generation,
                            free: false,
                            uncompressed: true,
                        },
                    );
                }
                let end = next_boundary(data, start, object_end);
                let content = &data[position..end.min(data.len())];
                let tag = find(content, b"/XRef");
                if content.get(tag + 5).is_some_and(|byte| *byte < 64) {
                    tables.push((position - base) as f64);
                    self.visited_streams
                        .borrow_mut()
                        .insert((position - base) as u64);
                }
                position = end;
            } else if is_keyword(token, b"trailer") {
                trailers.push(position);
                position = next_boundary(data, position + token.len(), trailer_end);
            } else {
                position += token.len() + 1;
            }
        }
        for table in tables {
            self.queue.borrow_mut().push_back(table);
            self.read_tables()?;
        }
        let mut dicts = Vec::new();
        for trailer in &trailers {
            let mut source = self.source.clone();
            source.pos = *trailer;
            let mut parser = Parser::new(Lexer::new(source, false), Some(self), true)?.recovering();
            if parser.object()?.is_cmd("trailer")
                && let Obj::Dict(dict) = parser.object()?
            {
                dicts.push(dict);
            }
        }
        if let Some(trailer) = self.main_trailer(&dicts) {
            return Ok(trailer);
        }
        if let Some(top) = &*self.top.borrow() {
            return Ok(top.clone());
        }
        if dicts.is_empty() {
            let mut objects: Vec<(u32, i64)> = self
                .entries
                .borrow()
                .iter()
                .map(|(num, entry)| (*num, entry.generation))
                .collect();
            objects.sort_unstable();
            for (num, generation) in objects {
                let object = Ref {
                    num,
                    generation: generation as u32,
                };
                let dict = match self.fetch(object, false) {
                    Ok(Obj::Dict(dict)) => dict,
                    Ok(Obj::Stream(stream)) => stream.dict.clone(),
                    _ => continue,
                };
                if dict.has("Root") {
                    return Ok(dict);
                }
            }
        }
        Err(Error::other("Invalid PDF structure."))
    }

    fn main_trailer(&self, dicts: &[Rc<Dict>]) -> Option<Rc<Dict>> {
        let encrypted = dicts.iter().any(|dict| dict.has("Encrypt"));
        let mut candidate = None;
        for fallback in [false, true] {
            if fallback {
                self.generation_fallback.set(true);
            }
            let mut failed = false;
            for dict in dicts {
                let count = (|| -> Res<Option<Obj>> {
                    let Obj::Dict(root) = self.get(dict, "Root")? else {
                        return Ok(None);
                    };
                    let Obj::Dict(pages) = self.get(&root, "Pages")? else {
                        return Ok(None);
                    };
                    self.get(&pages, "Count").map(Some)
                })();
                let count = match count {
                    Ok(Some(count)) => count,
                    Ok(None) => continue,
                    Err(_) => {
                        failed = true;
                        continue;
                    }
                };
                if count.int().is_some() && (!encrypted || dict.has("Encrypt")) && dict.has("ID") {
                    return Some(dict.clone());
                }
                candidate = Some(dict.clone());
            }
            if !failed {
                break;
            }
        }
        candidate
    }

    fn read_table(&self, start: f64) -> Res<()> {
        let position = start + self.source.start as f64;
        if position < 0.0 {
            return Err(Error::format("Invalid XRef stream header"));
        }
        let mut source = self.source.clone();
        source.pos = position as usize;
        let mut parser = Parser::new(Lexer::new(source, false), Some(self), true)?;
        let object = parser.object()?;
        let dict = if object.is_cmd("xref") {
            let dict = self.read_table_section(&mut parser)?;
            self.top.borrow_mut().get_or_insert_with(|| dict.clone());
            if let Some(offset) = self.get(&dict, "XRefStm")?.int()
                && self.visited_streams.borrow_mut().insert(offset as u64)
            {
                self.queue.borrow_mut().push_back(offset);
            }
            dict
        } else if object.int().is_some() {
            let generation = parser.object()?.int();
            let keyword = parser.object()?;
            let (Some(_), true) = (generation, keyword.is_cmd("obj")) else {
                return Err(Error::format("Invalid XRef stream"));
            };
            let Obj::Stream(stream) = parser.object()? else {
                return Err(Error::format("Invalid XRef stream"));
            };
            self.read_table_stream(&stream)?;
            self.top
                .borrow_mut()
                .get_or_insert_with(|| stream.dict.clone());
            stream.dict.clone()
        } else {
            return Err(Error::format("Invalid XRef stream header"));
        };
        if let Some(previous) = self.get(&dict, "Prev")?.int() {
            self.queue.borrow_mut().push_back(previous);
        }
        Ok(())
    }

    fn read_table_section(&self, parser: &mut Parser) -> Res<Rc<Dict>> {
        loop {
            let first = parser.object()?;
            if first.is_cmd("trailer") {
                break;
            }
            let count = parser.object()?.int();
            let (Some(mut first), Some(count)) = (first.int(), count) else {
                return Err(Error::format(
                    "Invalid XRef table: wrong types in subsection header",
                ));
            };
            let mut index = 0.0;
            while index < count {
                let offset = parser.object()?.int();
                let generation = parser.object()?.int();
                let kind = parser.object()?;
                let (free, uncompressed) = (kind.is_cmd("f"), kind.is_cmd("n"));
                let (Some(offset), Some(generation), true) =
                    (offset, generation, free || uncompressed)
                else {
                    return Err(Error::format("Invalid entry in XRef subsection"));
                };
                if index == 0.0 && free && first == 1.0 {
                    first = 0.0;
                }
                self.set_entry(
                    first + index,
                    Entry {
                        offset,
                        generation: generation as i64,
                        free,
                        uncompressed,
                    },
                );
                index += 1.0;
            }
        }
        if self
            .entries
            .borrow()
            .get(&0)
            .is_some_and(|entry| !entry.free)
        {
            return Err(Error::format("Invalid XRef table: unexpected first object"));
        }
        match parser.object()? {
            Obj::Dict(dict) => Ok(dict),
            Obj::Stream(stream) => Ok(stream.dict.clone()),
            _ => Err(Error::format(
                "Invalid XRef table: could not parse trailer dictionary",
            )),
        }
    }

    fn read_table_stream(&self, stream: &Stream) -> Res<()> {
        let widths = self.get(&stream.dict, "W")?;
        let index = self.get(&stream.dict, "Index")?;
        let ranges = match &index {
            Obj::Array(ranges) => ranges.to_vec(),
            _ if index.truthy() => return Err(Error::format("Invalid XRef range fields")),
            _ => vec![Obj::Num(0.0), self.get(&stream.dict, "Size")?],
        };
        let Obj::Array(widths) = widths else {
            return Err(Error::other("byteWidths is not iterable"));
        };
        let mut source = stream.source();
        let mut read = |width: usize| -> Res<f64> {
            let mut value = 0.0;
            for _ in 0..width {
                let byte = source.byte();
                if byte < 0 {
                    return Err(Error::format("Invalid XRef byteWidths"));
                }
                value = value * 256.0 + f64::from(byte);
            }
            Ok(value)
        };
        for range in ranges.chunks(2) {
            let first = range[0].int();
            let count = range.get(1).and_then(Obj::int);
            let (Some(first), Some(count)) = (first, count) else {
                return Err(Error::format("Invalid XRef range fields"));
            };
            let width = |index: usize| {
                widths
                    .get(index)
                    .and_then(Obj::int)
                    .filter(|width| *width >= 0.0)
                    .map(|width| width as usize)
            };
            let (Some(kind_width), Some(offset_width), Some(generation_width)) =
                (width(0), width(1), width(2))
            else {
                return Err(Error::format("Invalid XRef entry fields length"));
            };
            if kind_width + offset_width + generation_width == 0 {
                return Err(Error::format("Invalid XRef entry fields length"));
            }
            let mut index = 0.0;
            while index < count {
                let kind = if kind_width == 0 {
                    1
                } else {
                    read(kind_width)? as u64 as u32
                };
                let offset = read(offset_width)?;
                let generation = i64::from(read(generation_width)? as u64 as u32 as i32);
                if kind > 2 {
                    return Err(Error::format(format!("Invalid XRef entry type: {kind}")));
                }
                self.set_entry(
                    first + index,
                    Entry {
                        offset,
                        generation,
                        free: kind == 0,
                        uncompressed: kind == 1,
                    },
                );
                index += 1.0;
            }
        }
        Ok(())
    }

    /// Reads every queued table, skipping the damaged ones.
    fn read_tables(&self) -> Res<Option<Rc<Dict>>> {
        let mut parsed = HashSet::new();
        loop {
            let Some(start) = self.queue.borrow().front().copied() else {
                break;
            };
            if parsed.insert(start.to_bits()) {
                let _ = self.read_table(start);
            }
            self.queue.borrow_mut().pop_front();
        }
        Ok(self.top.borrow().clone())
    }

    fn set_entry(&self, num: f64, entry: Entry) {
        if (0.0..=f64::from(u32::MAX)).contains(&num) {
            self.entries.borrow_mut().entry(num as u32).or_insert(entry);
        }
    }
}

/// The distance to the wanted bytes, or to the end of the data.
fn find(data: &[u8], wanted: &[u8]) -> usize {
    memchr::memmem::find(data, wanted).unwrap_or(data.len())
}

fn is_keyword(token: &[u8], keyword: &[u8]) -> bool {
    token
        .strip_prefix(keyword)
        .is_some_and(|rest| rest.first().is_none_or(|byte| is_space(*byte)))
}

/// The regular expression class `\s` for a byte.
fn is_space(byte: u8) -> bool {
    matches!(byte, 0x09..=0x0d | 0x20 | 0xa0)
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The end of the first match that starts at a word boundary, or of the data.
fn next_boundary(data: &[u8], from: usize, matches: fn(&[u8]) -> Option<usize>) -> usize {
    let mut position = from;
    while position < data.len() {
        if is_word(data[position])
            && (position == 0 || !is_word(data[position - 1]))
            && let Some(skip) = matches(&data[position..])
        {
            return position + skip;
        }
        position += 1;
    }
    data.len()
}

/// How far to skip for an `endobj`, or zero for the start of another object.
fn object_end(data: &[u8]) -> Option<usize> {
    let boundary = |length: usize| data.get(length).is_none_or(|byte| !is_word(*byte));
    if data.starts_with(b"endobj") && boundary(6) {
        return Some(7);
    }
    if object_header(data).is_some() || data.starts_with(b"xref") && boundary(4) {
        return Some(0);
    }
    let rest = data.strip_prefix(b"trailer")?;
    let spaces = rest.iter().take_while(|byte| is_space(**byte)).count();
    let rest = rest[spaces..].strip_prefix(b"<<")?;
    rest.first().is_some_and(|byte| is_word(*byte)).then_some(0)
}

/// Matches `12 0 obj` and gives both numbers and the matched length.
fn object_header(data: &[u8]) -> Option<(u32, i64, usize)> {
    let mut position = 0;
    let mut numbers = [0u64; 2];
    for number in &mut numbers {
        let digits = data[position..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        for byte in &data[position..position + digits] {
            *number = number.wrapping_mul(10).wrapping_add(u64::from(byte - b'0'));
        }
        position += digits;
        let spaces = data[position..]
            .iter()
            .take_while(|byte| is_space(**byte))
            .count();
        if digits == 0 || spaces == 0 {
            return None;
        }
        position += spaces;
    }
    let rest = data[position..].strip_prefix(b"obj")?;
    if rest.first().is_some_and(|byte| is_word(*byte)) {
        return None;
    }
    Some((
        numbers[0] as u32,
        i64::from(numbers[1] as i32),
        position + 3,
    ))
}

fn scan_token(data: &[u8], position: usize) -> &[u8] {
    let rest = &data[position..];
    let length = rest
        .iter()
        .position(|byte| matches!(byte, b'\n' | b'\r' | b'<'))
        .unwrap_or(rest.len() - 1);
    &rest[..length]
}

fn trailer_end(data: &[u8]) -> Option<usize> {
    if data.starts_with(b"startxref") && data.get(9).is_none_or(|byte| !is_word(*byte)) {
        return Some(10);
    }
    object_header(data).map(|_| 0)
}

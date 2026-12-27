use std::cell::RefCell;

use std::rc::Rc;

use super::filter::{MAX_UNPACKED, Stream};
use super::lexer::{Lexer, Source, is_white};
use super::object::{Dict, Error, Kind, Obj, Ref, Res};
use super::parser::Parser;
use super::xref::Xref;
use foldhash::{HashMap, HashSet, HashSetExt};

const LETTER_SIZE: [f64; 4] = [0.0, 0.0, 612.0, 792.0];
const SCAN_LENGTH: usize = 1024;

/// An opened file, with its page tree checked the way pdf.js checks it.
pub struct Document {
    pub xref: Xref,
    pub page_count: f64,
    linearization: Option<Linearization>,
    kid_counts: RefCell<HashMap<Ref, f64>>,
    pages: RefCell<HashMap<u64, Res<Rc<Dict>>>>,
}

/// What text extraction needs from one page.
pub struct Page {
    pub content: Source,
    pub content_id: Option<Ref>,
    pub resources: Rc<Dict>,
    pub view: [f64; 4],
}

struct Linearization {
    first_object: f64,
    first_page: f64,
    page_count: f64,
}

impl Document {
    pub fn open(bytes: Vec<u8>) -> Res<Self> {
        if bytes.is_empty() {
            return Err(Error::other(
                "The PDF file is empty, i.e. its size is zero bytes.",
            ));
        }
        let mut source = Source::new(bytes);
        if let Some(position) = memchr::memmem::find(source.peek_bytes(SCAN_LENGTH), b"%PDF-")
            && position + 5 < source.peek_bytes(SCAN_LENGTH).len()
        {
            source.start = position;
            source.pos = position + 5;
            let mut version = 0;
            while source.byte() > 0x20 && version < 7 {
                version += 1;
            }
        }
        let linearization = linearization(&source).unwrap_or_default();
        source.pos = source.start;
        let start = start_of_table(&source, linearization.is_some());
        let mut document = Self {
            xref: Xref::new(source),
            page_count: 0.0,
            linearization,
            kid_counts: RefCell::default(),
            pages: RefCell::default(),
        };
        match document.load(start, false) {
            Err(error) if error.kind == Kind::Parse => document.load(start, true)?,
            result => result?,
        }
        Ok(document)
    }

    pub fn page(&self, index: usize) -> Res<Page> {
        let dict = self.page_dict(index as f64)?;
        let xref = &self.xref;
        self.inherited(&dict, "Rotate", false)?;
        xref.get(&dict, "UserUnit")?;
        let media_box = self.bounds(&dict, "MediaBox")?.unwrap_or(LETTER_SIZE);
        let crop_box = self.bounds(&dict, "CropBox")?.unwrap_or(media_box);
        let contents = xref.get_array(&dict, "Contents")?;
        let levels = self.inherited(&dict, "Resources", false)?;
        let resources = match levels.as_slice() {
            [Obj::Dict(only)] => only.clone(),
            [Obj::Dict(_), ..] => Rc::new(merged(levels.iter().filter_map(Obj::dict))),
            _ => Rc::default(),
        };
        let mut page = Page {
            content: Source::new(Vec::new()),
            content_id: None,
            resources,
            view: intersection(crop_box, media_box),
        };
        match &contents {
            Obj::Stream(stream) if !stream.is_image() => {
                page.content = stream.source();
                page.content_id = stream.dict.id.get();
                if let Obj::Dict(local) = xref.get(&stream.dict, "Resources")?
                    && !local.map.is_empty()
                {
                    page.resources = Rc::new(merged_deep(&local, &page.resources));
                }
            }
            Obj::Array(parts) => page.content = Source::new(joined(parts)),
            _ => {}
        }
        Ok(page)
    }

    fn all_page_dicts(&self, recovery: bool) -> Res<Vec<Res<Rc<Dict>>>> {
        let xref = &self.xref;
        let (top, top_ref) = self.top_pages()?;
        let mut queue = vec![(top, 0)];
        let mut visited: HashSet<Ref> = top_ref.into_iter().collect();
        let mut pages: Vec<Res<Rc<Dict>>> = Vec::new();
        let fail = |pages: &mut Vec<Res<Rc<Dict>>>, error: Error| -> Res<()> {
            if error.kind == Kind::Entry && !recovery {
                return Err(error);
            }
            let first = recovery && pages.is_empty();
            pages.push(if first { Ok(Rc::default()) } else { Err(error) });
            Ok(())
        };
        while let Some((node, position)) = queue.last().cloned() {
            let kids = match xref.resolve(&node.raw("Kids")) {
                Ok(kids) => kids,
                Err(error) => {
                    fail(&mut pages, error)?;
                    break;
                }
            };
            let Obj::Array(kids) = kids else {
                match self.is_page(&node) {
                    Ok(true) => pages.push(Ok(node)),
                    Ok(false) => fail(&mut pages, kids_error())?,
                    Err(error) => fail(&mut pages, error)?,
                }
                break;
            };
            let Some(kid) = kids.get(position) else {
                queue.pop();
                continue;
            };
            if let Obj::Ref(object) = kid
                && !visited.insert(*object)
            {
                fail(&mut pages, circular_error())?;
                break;
            }
            let last = queue.len() - 1;
            let value = match xref.resolve(kid) {
                Ok(value) => value,
                Err(error) => {
                    fail(&mut pages, error)?;
                    queue[last].1 += 1;
                    continue;
                }
            };
            let Obj::Dict(dict) = value else {
                fail(&mut pages, kid_error())?;
                break;
            };
            match self.is_page(&dict) {
                Ok(true) => pages.push(Ok(dict)),
                Ok(false) => queue.push((dict, 0)),
                Err(error) => {
                    fail(&mut pages, error)?;
                    break;
                }
            }
            queue[last].1 += 1;
        }
        Ok(pages)
    }

    fn bounds(&self, dict: &Rc<Dict>, key: &str) -> Res<Option<[f64; 4]>> {
        let values = self.inherited(dict, key, true)?;
        let rect: Option<Vec<f64>> = values
            .first()
            .and_then(Obj::array)
            .and_then(|items| items.iter().map(Obj::num).collect());
        let Some(rect) = rect.filter(|rect| rect.len() == 4) else {
            return Ok(None);
        };
        let (mut left, mut bottom, mut right, mut top) = (rect[0], rect[1], rect[2], rect[3]);
        if left > right {
            (left, right) = (right, left);
        }
        if bottom > top {
            (bottom, top) = (top, bottom);
        }
        let usable = right - left > 0.0 && top - bottom > 0.0;
        Ok(usable.then_some([left, bottom, right, top]))
    }

    /// Checks the last page, and counts the pages one by one when it is missing.
    fn check_last_page(&mut self, recovery: bool) -> Res<()> {
        let mut last = None;
        let result = self.declared_count().and_then(|count| {
            self.page_count = count;
            if count > 1.0 {
                last = Some(count - 1.0);
                self.page_dict(count - 1.0)?;
            }
            Ok(())
        });
        let Err(error) = result else {
            return Ok(());
        };
        if let Some(last) = last {
            self.pages.borrow_mut().remove(&last.to_bits());
        }
        self.kid_counts.borrow_mut().clear();
        if error.kind == Kind::Entry && !recovery {
            return Err(Error::new(Kind::Parse, ""));
        }
        match self.all_page_dicts(recovery) {
            Ok(pages) => {
                self.page_count = pages.len() as f64;
                let pages = pages.into_iter().enumerate();
                self.pages
                    .borrow_mut()
                    .extend(pages.map(|(index, page)| ((index as f64).to_bits(), page)));
            }
            Err(error) if error.kind == Kind::Entry && !recovery => {
                return Err(Error::new(Kind::Parse, ""));
            }
            Err(_) => self.page_count = 1.0,
        }
        Ok(())
    }

    fn declared_count(&self) -> Res<f64> {
        let (top, _) = self.top_pages()?;
        let count = self.xref.get(&top, "Count")?.int().ok_or_else(|| {
            Error::format("Page count in top-level pages dictionary is not an integer.")
        })?;
        Ok(self
            .linearization
            .as_ref()
            .map_or(count, |linearization| linearization.page_count))
    }

    fn find_page_dict(&self, index: f64) -> Res<Rc<Dict>> {
        let xref = &self.xref;
        let (top, top_ref) = self.top_pages()?;
        let mut nodes = vec![Obj::Dict(top)];
        let mut visited: HashSet<Ref> = top_ref.into_iter().collect();
        let mut current = 0.0;
        while let Some(node) = nodes.pop() {
            if let Obj::Ref(object) = node {
                let count = self.kid_counts.borrow().get(&object).copied();
                if let Some(count) = count.filter(|count| *count >= 0.0 && current + count <= index)
                {
                    current += count;
                    continue;
                }
                if !visited.insert(object) {
                    return Err(circular_error());
                }
                let value = xref.fetch(object, false)?;
                if let Obj::Dict(dict) = &value
                    && self.is_page(dict)?
                {
                    self.kid_counts.borrow_mut().entry(object).or_insert(1.0);
                    if current == index {
                        return Ok(dict.clone());
                    }
                    current += 1.0;
                    continue;
                }
                nodes.push(value);
                continue;
            }
            let Obj::Dict(dict) = node else {
                return Err(kid_error());
            };
            let count = xref.resolve(&dict.raw("Count"))?.int();
            if let Some(count) = count.filter(|count| *count >= 0.0) {
                if let Some(id) = dict.id.get() {
                    self.kid_counts.borrow_mut().entry(id).or_insert(count);
                }
                if current + count <= index {
                    current += count;
                    continue;
                }
            }
            let Obj::Array(kids) = xref.resolve(&dict.raw("Kids"))? else {
                if self.is_page(&dict)? {
                    if current == index {
                        return Ok(dict);
                    }
                    current += 1.0;
                    continue;
                }
                return Err(kids_error());
            };
            nodes.extend(kids.iter().rev().cloned());
        }
        Err(Error::other(format!("Page index {index} not found.")))
    }

    /// The values of a key on the page and on every node above it.
    fn inherited(&self, page: &Rc<Dict>, key: &str, deep: bool) -> Res<Vec<Obj>> {
        let mut values = Vec::new();
        let mut visited = HashSet::new();
        let mut node = Obj::Dict(page.clone());
        while let Obj::Dict(dict) = &node {
            if dict.id.get().is_some_and(|id| !visited.insert(id)) {
                break;
            }
            let value = if deep {
                self.xref.get_array(dict, key)?
            } else {
                self.xref.get(dict, key)?
            };
            if !matches!(value, Obj::Undefined) {
                values.push(value);
            }
            node = self.xref.get(dict, "Parent")?;
        }
        Ok(values)
    }

    fn is_page(&self, dict: &Dict) -> Res<bool> {
        let kind = self.xref.resolve(&dict.raw("Type"))?;
        Ok(kind.is_name("Page") || !dict.has("Kids"))
    }

    fn linearized_page(&self, linearization: &Linearization) -> Res<Option<Rc<Dict>>> {
        let object = Ref {
            num: linearization.first_object as u32,
            generation: 0,
        };
        let Obj::Dict(dict) = self.xref.fetch(object, false)? else {
            return Ok(None);
        };
        let kind = self.xref.resolve(&dict.raw("Type"))?;
        let untyped = !dict.has("Type") && !dict.has("Kids") && dict.has("Contents");
        if !kind.is_name("Page") && !untyped {
            return Ok(None);
        }
        self.kid_counts.borrow_mut().entry(object).or_insert(1.0);
        Ok(Some(dict))
    }

    fn load(&mut self, start: f64, recovery: bool) -> Res<()> {
        self.xref.parse(start, recovery)?;
        self.kid_counts.borrow_mut().clear();
        self.top_pages()?;
        if !recovery
            && let Err(error) = self.page_dict(0.0)
            && error.kind == Kind::Entry
        {
            self.pages.borrow_mut().clear();
            return Err(Error::new(Kind::Parse, ""));
        }
        self.check_last_page(recovery)
    }

    fn page_dict(&self, index: f64) -> Res<Rc<Dict>> {
        if let Some(page) = self.pages.borrow().get(&index.to_bits()) {
            return page.clone();
        }
        let first = self
            .linearization
            .as_ref()
            .filter(|linearization| linearization.first_page == index)
            .and_then(|linearization| self.linearized_page(linearization).ok().flatten());
        let page = match first {
            Some(page) => Ok(page),
            None => self.find_page_dict(index),
        };
        self.pages
            .borrow_mut()
            .insert(index.to_bits(), page.clone());
        page
    }

    fn top_pages(&self) -> Res<(Rc<Dict>, Option<Ref>)> {
        let root = self.xref.root.borrow().clone();
        let root = root.ok_or_else(|| Error::format("Catalog object is not a dictionary."))?;
        let Obj::Dict(pages) = self.xref.get(&root, "Pages")? else {
            return Err(Error::format("Invalid top-level pages dictionary."));
        };
        let object = match root.raw("Pages") {
            Obj::Ref(object) => Some(object),
            _ => None,
        };
        Ok((pages, object))
    }
}

fn circular_error() -> Error {
    Error::format("Pages tree contains circular reference.")
}

fn intersection(crop: [f64; 4], media: [f64; 4]) -> [f64; 4] {
    let area = [
        crop[0].max(media[0]),
        crop[1].max(media[1]),
        crop[2].min(media[2]),
        crop[3].min(media[3]),
    ];
    if area[2] - area[0] > 0.0 && area[3] - area[1] > 0.0 {
        return area;
    }
    media
}

/// Joins the content streams with a line feed, leaving out the unreadable ones.
fn joined(parts: &[Obj]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let streams = parts.iter().filter_map(Obj::stream);
    for stream in streams.filter(|stream: &&Rc<Stream>| !stream.is_image()) {
        let part = stream.decode();
        if part.failure.is_none() {
            bytes.extend(&part.data[part.start.min(part.end)..part.end]);
            bytes.push(b'\n');
        }
        if bytes.len() > MAX_UNPACKED {
            break;
        }
    }
    bytes
}

fn kid_error() -> Error {
    Error::format("Page dictionary kid reference points to wrong type of object.")
}

fn kids_error() -> Error {
    Error::format("Page dictionary kids object is not an array.")
}

fn linearization(source: &Source) -> Res<Option<Linearization>> {
    let mut parser = Parser::new(Lexer::new(source.clone(), false), None, false)?;
    let num = parser.object()?;
    let generation = parser.object()?;
    let keyword = parser.object()?;
    let Obj::Dict(dict) = parser.object()? else {
        return Ok(None);
    };
    if num.int().is_none()
        || generation.int().is_none()
        || !keyword.is_cmd("obj")
        || dict
            .raw("Linearized")
            .num()
            .is_none_or(|value| value <= 0.0)
    {
        return Ok(None);
    }
    let positive = |key: &str| dict.raw(key).int().filter(|value| *value > 0.0);
    let length = (source.end - source.start) as f64;
    let hints = dict.raw("H");
    let hinted = hints.array().is_some_and(|hints| {
        matches!(hints.len(), 2 | 4)
            && hints
                .iter()
                .all(|hint| hint.int().is_some_and(|hint| hint > 0.0))
    });
    let first_page = match dict.raw("P") {
        Obj::Undefined => Some(0.0),
        page => page.int().filter(|page| *page >= 0.0),
    };
    let (true, Some(first_object), Some(_), Some(page_count), Some(_), Some(first_page)) = (
        positive("L") == Some(length) && hinted,
        positive("O"),
        positive("E"),
        positive("N"),
        positive("T"),
        first_page,
    ) else {
        return Ok(None);
    };
    Ok(Some(Linearization {
        first_object,
        first_page,
        page_count,
    }))
}

/// Keeps the first value of every key.
fn merged<'a>(dicts: impl Iterator<Item = &'a Rc<Dict>>) -> Dict {
    let mut result = Dict::default();
    for dict in dicts {
        for (key, value) in &dict.map {
            result
                .map
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
    }
    result
}

/// Like `merged`, and also merges the dictionaries one level down.
fn merged_deep(first: &Rc<Dict>, second: &Rc<Dict>) -> Dict {
    let mut result = merged([first, second].into_iter());
    for (key, value) in &mut result.map {
        if let (Obj::Dict(left), Obj::Dict(right)) = (first.raw(key), second.raw(key)) {
            *value = Obj::Dict(Rc::new(merged([&left, &right].into_iter())));
        }
    }
    result
}

/// The position of the last cross-reference table, relative to the header.
fn start_of_table(source: &Source, linearized: bool) -> f64 {
    let mut source = source.clone();
    if linearized {
        let head = source.peek_bytes(SCAN_LENGTH);
        let Some(position) =
            memchr::memmem::find(head, b"endobj").filter(|position| position + 6 < head.len())
        else {
            return 0.0;
        };
        source.pos += position + 6;
        while is_white(i32::from(source.peek())) {
            source.pos += 1;
        }
        return (source.pos - source.start) as f64;
    }
    let mut position = source.end;
    while position > 0 {
        position = position.saturating_sub(SCAN_LENGTH - 9);
        source.pos = position;
        let block = source.peek_bytes(SCAN_LENGTH);
        if block.len() <= 9 {
            continue;
        }
        let Some(found) = memchr::memmem::rfind(block, b"startxref") else {
            continue;
        };
        source.pos += found + 9;
        let mut ch = source.byte();
        while is_white(ch) {
            ch = source.byte();
        }
        let mut digits = String::new();
        while (0x20..=0x39).contains(&ch) {
            digits.push(char::from(ch as u8));
            ch = source.byte();
        }
        return crate::number::parse_int(&digits, 10).unwrap_or(0.0);
    }
    0.0
}

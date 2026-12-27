use super::lexer::{Lexer, Source};
use super::object::{Error, Obj, Res};
use super::unicode::Text;
use foldhash::HashMap;

const MAX_ENTRIES: f64 = 16_777_215.0;

/// What a character code maps to: a CID, or the characters of a string.
#[derive(Clone, Default, PartialEq)]
pub enum Mapped {
    #[default]
    None,
    Cid(f64),
    Text(Text),
}

/// Codes in the order they were first set, as pdf.js walks them.
#[derive(Clone, Default)]
pub struct CodeMap {
    codes: Vec<u32>,
    dense: Vec<Mapped>,
    sparse: HashMap<u32, Mapped>,
}

#[derive(Clone, Default)]
pub struct CMap {
    pub identity: bool,
    pub map: CodeMap,
    pub vertical: bool,
    entries: f64,
    name: String,
    ranges: [Vec<(u32, u32)>; 4],
}

impl CMap {
    /// The predefined maps other than Identity ship apart from pdf.js, so they fail to load.
    pub fn built_in(name: &str) -> Res<Self> {
        if name != "Identity-H" && name != "Identity-V" {
            return Err(Error::other("Built-in CMap parameters are not provided."));
        }
        let mut cmap = Self {
            identity: true,
            vertical: name == "Identity-V",
            ..Self::default()
        };
        cmap.ranges[1].push((0, 0xffff));
        Ok(cmap)
    }

    pub fn parse(source: Source) -> Res<Self> {
        let mut cmap = Self::default();
        let mut lexer = Lexer::new(source, false);
        let mut previous = None;
        let mut parent = None;
        loop {
            match lexer.object() {
                Ok(Obj::Eof) => break,
                Ok(Obj::Name(name)) => {
                    if &*name == "WMode" {
                        if let Ok(value) = lexer.object()
                            && let Some(value) = value.int()
                        {
                            cmap.vertical = value != 0.0;
                        }
                    } else if &*name == "CMapName"
                        && let Ok(Obj::Name(value)) = lexer.object()
                    {
                        cmap.name = value.to_string();
                    }
                    previous = Some(name);
                }
                Ok(Obj::Cmd(command)) => {
                    // A damaged section keeps the entries read before the fault.
                    let _ = match &*command {
                        "endcmap" => break,
                        "usecmap" => {
                            parent = previous.clone().or(parent);
                            Ok(())
                        }
                        "begincodespacerange" => cmap.code_space(&mut lexer),
                        "beginbfchar" => cmap.single(&mut lexer, "endbfchar", true),
                        "begincidchar" => cmap.single(&mut lexer, "endcidchar", false),
                        "beginbfrange" => cmap.text_range(&mut lexer),
                        "begincidrange" => cmap.cid_range(&mut lexer),
                        _ => Ok(()),
                    };
                }
                Err(_) if lexer.ch < 0 => break,
                _ => {}
            }
        }
        if let Some(parent) = parent {
            cmap.extend(&Self::built_in(&parent)?);
        }
        if (cmap.name == "Identity-H" || cmap.name == "Identity-V")
            && cmap.map.codes.len() == 0x10000
            && (0..0x10000).all(|code| cmap.map.get(code) == &Mapped::Cid(f64::from(code)))
        {
            return Self::built_in(&cmap.name);
        }
        Ok(cmap)
    }

    pub fn lookup(&self, code: u32) -> Mapped {
        if !self.identity {
            return self.map.get(code).clone();
        }
        if code > 0xffff {
            return Mapped::None;
        }
        Mapped::Cid(f64::from(code))
    }

    /// Reads one character code and its length in bytes.
    pub fn read_code(&self, text: &[u16], offset: usize) -> (u32, usize) {
        let mut code = 0u32;
        for (index, ranges) in self.ranges.iter().enumerate() {
            let unit = text.get(offset + index).copied().unwrap_or(0);
            code = code << 8 | u32::from(unit);
            if in_ranges(ranges, code) {
                return (code, index + 1);
            }
        }
        (0, 1)
    }

    fn cid_range(&mut self, lexer: &mut Lexer) -> Res<()> {
        loop {
            let object = lexer.object()?;
            if matches!(object, Obj::Eof) || object.is_cmd("endcidrange") {
                return Ok(());
            }
            let low = code_of(&object)?;
            let high = code_of(&lexer.object()?)?;
            let cid = expect_int(&lexer.object()?)?;
            self.consume(f64::from(high) - f64::from(low) + 1.0)?;
            for (step, code) in (low..=high).enumerate() {
                self.map.set(code, Mapped::Cid(cid + step as f64));
            }
        }
    }

    fn code_space(&mut self, lexer: &mut Lexer) -> Res<()> {
        loop {
            let object = lexer.object()?;
            if object.is_cmd("endcodespacerange") {
                return Ok(());
            }
            let low = code_of(&object)?;
            let object = lexer.object()?;
            let high = code_of(&object)?;
            let length = object.str().map_or(0, |text| text.len());
            let Some(ranges) = length
                .checked_sub(1)
                .and_then(|index| self.ranges.get_mut(index))
            else {
                return Err(Error::other("Invalid codespace range."));
            };
            ranges.push((low, high));
        }
    }

    fn consume(&mut self, count: f64) -> Res<()> {
        if count <= 0.0 {
            return Ok(());
        }
        if self.entries + count > MAX_ENTRIES {
            return Err(Error::other("ignoring data above MAX_MAP_RANGE."));
        }
        self.entries += count;
        Ok(())
    }

    fn extend(&mut self, parent: &Self) {
        if self.ranges.iter().all(Vec::is_empty) {
            self.ranges.clone_from(&parent.ranges);
        }
        for code in 0..0x10000 {
            if self.map.get(code) == &Mapped::None {
                self.map.set(code, Mapped::Cid(f64::from(code)));
            }
        }
    }

    fn single(&mut self, lexer: &mut Lexer, end: &str, text: bool) -> Res<()> {
        loop {
            let object = lexer.object()?;
            if matches!(object, Obj::Eof) || object.is_cmd(end) {
                return Ok(());
            }
            let code = code_of(&object)?;
            let object = lexer.object()?;
            let value = if text {
                code_of(&object)?;
                mapped(&object)
            } else {
                Mapped::Cid(expect_int(&object)?)
            };
            self.map.set(code, value);
        }
    }

    fn text_range(&mut self, lexer: &mut Lexer) -> Res<()> {
        loop {
            let object = lexer.object()?;
            if object.is_cmd("endbfrange") {
                return Ok(());
            }
            let low = code_of(&object)?;
            let high = code_of(&lexer.object()?)?;
            let object = lexer.object()?;
            let count = f64::from(high) - f64::from(low) + 1.0;
            let mut text = match &object {
                Obj::Str(text) => text.to_vec(),
                _ if object.int().is_some() => {
                    vec![object.int().unwrap_or(0.0) as i64 as u16]
                }
                _ if object.is_cmd("[") => {
                    let mut items = Vec::new();
                    loop {
                        let item = lexer.object()?;
                        if item.is_cmd("]") || matches!(item, Obj::Eof) {
                            break;
                        }
                        items.push(mapped(&item));
                    }
                    self.consume(count.min(items.len() as f64))?;
                    for (code, item) in (low..=high).zip(items) {
                        self.map.set(code, item);
                    }
                    continue;
                }
                _ => return Err(Error::format("Invalid bf range.")),
            };
            self.consume(count)?;
            let last = text.len().checked_sub(1);
            for code in low..=high {
                self.map.set(code, Mapped::Text(Text::from_slice(&text)));
                increment(&mut text, last);
            }
        }
    }
}

impl CodeMap {
    pub fn get(&self, code: u32) -> &Mapped {
        if code <= 0xffff {
            return self.dense.get(code as usize).unwrap_or(&Mapped::None);
        }
        self.sparse.get(&code).unwrap_or(&Mapped::None)
    }

    pub fn has(&self, code: u32) -> bool {
        self.get(code) != &Mapped::None
    }

    pub fn iter(&self) -> impl Iterator<Item = (u32, &Mapped)> {
        self.codes.iter().map(|code| (*code, self.get(*code)))
    }

    pub fn len(&self) -> usize {
        self.codes.len()
    }

    pub fn set(&mut self, code: u32, value: Mapped) {
        if !self.has(code) {
            self.codes.push(code);
        }
        if code > 0xffff {
            self.sparse.insert(code, value);
            return;
        }
        let index = code as usize;
        if self.dense.len() <= index {
            self.dense.resize(index + 1, Mapped::None);
        }
        self.dense[index] = value;
    }
}

fn code_of(object: &Obj) -> Res<u32> {
    let Obj::Str(text) = object else {
        return Err(Error::format("Malformed CMap: expected string."));
    };
    Ok(text
        .iter()
        .fold(0u32, |code, unit| code << 8 | u32::from(*unit)))
}

fn expect_int(object: &Obj) -> Res<f64> {
    object
        .int()
        .ok_or_else(|| Error::format("Malformed CMap: expected int."))
}

fn in_ranges(ranges: &[(u32, u32)], code: u32) -> bool {
    ranges
        .iter()
        .any(|(low, high)| (*low..=*high).contains(&code))
}

/// Steps the last byte, carrying at most once into the byte before it.
fn increment(text: &mut Vec<u16>, last: Option<usize>) {
    let Some(last) = last else {
        *text = vec![0];
        return;
    };
    let next = text[last] + 1;
    if next <= 0xff {
        text.truncate(last);
        text.push(next);
        return;
    }
    let carried = last.checked_sub(1).map(|index| text[index] + 1);
    text.truncate(last.saturating_sub(1));
    text.push(carried.unwrap_or(0));
    text.push(0);
}

fn mapped(object: &Obj) -> Mapped {
    match object {
        Obj::Num(value) => Mapped::Cid(*value),
        Obj::Str(text) => Mapped::Text(Text::from_slice(text)),
        _ => Mapped::Text(Text::new()),
    }
}

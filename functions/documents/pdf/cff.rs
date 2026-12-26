use std::ops::Range;

use super::object::{Error, Res};
use super::tables;
use foldhash::{HashMap, HashMapExt, HashSet, HashSetExt};

const CHARSET: u16 = 15;
const CHAR_STRINGS: u16 = 17;
const ENCODING: u16 = 16;
const FD_ARRAY: u16 = 0x0c24;
const FD_SELECT: u16 = 0x0c25;
const FONT_MATRIX: u16 = 0x0c07;
const MAX_FONT_DICTS: usize = 256;
const PRIVATE: u16 = 18;
const ROS: u16 = 0x0c1e;
const SUBRS: u16 = 19;

/// What a CFF font program says about its characters.
pub struct Cff {
    pub encoding: Vec<(u32, String)>,
    pub is_cid: bool,
}

struct Reader<'a> {
    data: &'a [u8],
    private_length: usize,
    private_seen: HashSet<(u64, u64)>,
    subrs_seen: HashSet<u64>,
}

type Dict = HashMap<u16, Vec<f64>>;

/// Reads a font and sets its matrix, which stays set when a later part is damaged.
pub fn read(data: &[u8], matrix: &mut Vec<f64>) -> Res<Cff> {
    let start = data
        .iter()
        .position(|byte| *byte == 1)
        .ok_or_else(|| Error::format("Invalid CFF header"))?;
    let mut reader = Reader {
        data: &data[start..],
        private_length: 0,
        private_seen: HashSet::new(),
        subrs_seen: HashSet::new(),
    };
    let (_, end) = reader.index(usize::from(reader.at(2)))?;
    let (top_dicts, end) = reader.index(end)?;
    let (strings, end) = reader.index(end)?;
    reader.index(end)?;
    let top = top_dicts
        .first()
        .ok_or_else(|| Error::other("Missing CFF Top DICT"))?;
    let top = reader.dict(top.clone());
    reader.private(&top)?;
    let offset = |key: u16| top.get(&key).map_or(0.0, |value| value[0]);
    let (glyphs, _) = reader.index(position(offset(CHAR_STRINGS)))?;
    *matrix = match top.get(&FONT_MATRIX) {
        Some(values) => values.clone(),
        None => vec![0.001, 0.0, 0.0, 0.001, 0.0, 0.0],
    };
    let is_cid = top.contains_key(&ROS);
    if is_cid {
        let (dicts, _) = reader.index(position(offset(FD_ARRAY)))?;
        for dict in dicts.into_iter().take(MAX_FONT_DICTS) {
            let dict = reader.dict(dict);
            reader.private(&dict)?;
        }
        reader.charset(offset(CHARSET), glyphs.len(), None)?;
        reader.font_dict_select(position(offset(FD_SELECT)), glyphs.len())?;
        return Ok(Cff {
            encoding: Vec::new(),
            is_cid,
        });
    }
    let strings: Vec<String> = strings
        .into_iter()
        .map(|range| super::bytes::latin1(&reader.data[range]))
        .collect();
    let charset = reader.charset(offset(CHARSET), glyphs.len(), Some(&strings))?;
    Ok(Cff {
        encoding: reader.encoding(offset(ENCODING), &charset, &strings)?,
        is_cid,
    })
}

impl Reader<'_> {
    fn at(&self, position: usize) -> u8 {
        self.data.get(position).copied().unwrap_or(0)
    }

    /// The glyph names, or nothing to name when the font is CID-keyed.
    fn charset(
        &self,
        offset: f64,
        glyphs: usize,
        strings: Option<&[String]>,
    ) -> Res<Vec<Option<String>>> {
        for (index, name) in ["adobe", "expert", "expert-subset"].iter().enumerate() {
            if offset == index as f64 {
                let names = tables::cff_charset(name);
                return Ok(names.iter().map(|name| Some((*name).to_owned())).collect());
            }
        }
        let mut position = position(offset);
        let format = self.data.get(position).copied();
        position += 1;
        let mut names = vec![Some(".notdef".to_owned())];
        let name = |id: usize| strings.and_then(|strings| tables::cff_string(id, strings));
        match format {
            Some(0) => {
                for _ in 1..glyphs {
                    names.push(name(self.uint16(position)));
                    position += 2;
                }
            }
            Some(format @ (1 | 2)) => {
                let step = if format == 1 { 3 } else { 4 };
                while names.len() < glyphs {
                    if format == 1 && position + 3 > self.data.len() {
                        break;
                    }
                    let first = self.uint16(position);
                    let left = if format == 1 {
                        usize::from(self.at(position + 2))
                    } else {
                        self.uint16(position + 2)
                    };
                    position += step;
                    names.extend((first..=first + left).map(name));
                }
            }
            _ => return Err(Error::format("Unknown charset format")),
        }
        Ok(names)
    }

    fn dict(&self, range: Range<usize>) -> Dict {
        let data = &self.data[range];
        let mut entries = Dict::new();
        let mut operands: Vec<f64> = Vec::new();
        let mut position = 0;
        while position < data.len() {
            let byte = data[position];
            if byte > 21 {
                operands.push(operand(data, &mut position));
                continue;
            }
            let mut key = u16::from(byte);
            if byte == 12 {
                position += 1;
                key = key << 8 | u16::from(data.get(position).copied().unwrap_or(0));
            }
            position += 1;
            let values = std::mem::take(&mut operands);
            if values.is_empty() || values.iter().any(|value| value.is_nan()) {
                continue;
            }
            entries.insert(key, values);
        }
        entries
    }

    fn encoding(
        &self,
        offset: f64,
        charset: &[Option<String>],
        strings: &[String],
    ) -> Res<Vec<(u32, String)>> {
        let mut glyphs: HashMap<u32, usize> = HashMap::new();
        if offset == 0.0 || offset == 1.0 {
            let name = if offset == 0.0 {
                "StandardEncoding"
            } else {
                "ExpertEncoding"
            };
            let mut codes: HashMap<&str, u32> = HashMap::new();
            for (code, name) in tables::encoding(name).into_iter().flatten().enumerate() {
                codes.entry(name).or_insert(code as u32);
            }
            for (glyph, name) in charset.iter().enumerate() {
                if let Some(code) = name.as_deref().and_then(|name| codes.get(name)) {
                    glyphs.insert(*code, glyph);
                }
            }
        } else {
            let mut position = position(offset);
            let mut next = || {
                position += 1;
                self.at(position - 1)
            };
            let format = next();
            match format & 0x7f {
                0 => {
                    for glyph in 1..=usize::from(next()) {
                        glyphs.insert(u32::from(next()), glyph);
                    }
                }
                1 => {
                    let mut glyph = 1;
                    for _ in 0..next() {
                        let first = u32::from(next());
                        for code in first..=first + u32::from(next()) {
                            glyphs.insert(code, glyph);
                            glyph += 1;
                        }
                    }
                }
                _ => {
                    return Err(Error::format(format!(
                        "Unknown encoding format: {format} in CFF"
                    )));
                }
            }
            if format & 0x80 != 0 {
                for _ in 0..next() {
                    let code = u32::from(next());
                    let id = usize::from(next()) << 8 | usize::from(next());
                    let name = tables::cff_string(id, strings);
                    match charset.iter().position(|known| *known == name) {
                        Some(glyph) => glyphs.insert(code, glyph),
                        None => glyphs.remove(&code),
                    };
                }
            }
        }
        let mut names: Vec<(u32, String)> = glyphs
            .into_iter()
            .filter_map(|(code, glyph)| Some((code, charset.get(glyph)?.clone()?)))
            .filter(|(_, name)| !name.is_empty())
            .collect();
        names.sort_unstable();
        Ok(names)
    }

    /// Only checks the table, since the font dictionaries hold nothing that text needs.
    fn font_dict_select(&self, mut position: usize, glyphs: usize) -> Res<()> {
        let invalid = || Error::format("parseFDSelect: Invalid font data.");
        match self.data.get(position) {
            Some(0) => Ok(()),
            Some(3) => {
                let mut count = 0;
                let ranges = self.uint16(position + 1);
                position += 3;
                for range in 0..ranges {
                    let first = if range == 0 { 0 } else { self.uint16(position) };
                    let next = self.uint16(position + 3);
                    if next.saturating_sub(first) > glyphs - count {
                        return Err(invalid());
                    }
                    count += next.saturating_sub(first);
                    position += 3;
                }
                if count == glyphs {
                    return Ok(());
                }
                Err(invalid())
            }
            format => Err(Error::format(format!(
                "parseFDSelect: Unknown format \"{format:?}\"."
            ))),
        }
    }

    /// The byte range of every item, and the position after the index.
    fn index(&self, mut position: usize) -> Res<(Vec<Range<usize>>, usize)> {
        let count = self.uint16(position);
        position += 2;
        if count == 0 {
            return Ok((Vec::new(), position));
        }
        let size = usize::from(self.at(position));
        position += 1;
        if !(1..=4).contains(&size) {
            return Err(Error::format(format!(
                "Invalid CFF INDEX offset size: {size}"
            )));
        }
        let start = position + (count + 1) * size - 1;
        let mut previous = start;
        let mut offsets = Vec::with_capacity(count + 1);
        for _ in 0..=count {
            let offset = (0..size).fold(0i32, |offset, index| {
                offset << 8 | i32::from(self.at(position + index))
            });
            position += size;
            let offset = start as i64 + i64::from(offset);
            previous = offset
                .max(previous as i64)
                .min(self.data.len() as i64)
                .max(0) as usize;
            offsets.push(previous);
        }
        let items = offsets.windows(2).map(|pair| pair[0]..pair[1].max(pair[0]));
        Ok((items.collect(), previous))
    }

    fn private(&mut self, parent: &Dict) -> Res<()> {
        let [size, offset] = match parent.get(&PRIVATE).map(Vec::as_slice) {
            None => return Ok(()),
            Some([size, offset]) => [size, offset],
            Some(_) => return Err(Error::other("Missing CFF Private DICT")),
        };
        let length = self.data.len() as f64;
        if *size == 0.0 || *offset >= length {
            return Ok(());
        }
        if offset + size > length {
            return Err(Error::format("CFF Private DICT extends past end of font"));
        }
        if !self.private_seen.insert((offset.to_bits(), size.to_bits())) {
            return Ok(());
        }
        let start = position(*offset);
        let end = position(offset + size).max(start);
        self.add_private(end - start)?;
        let dict = self.dict(start..end);
        let subrs = dict.get(&SUBRS).map_or(0.0, |value| value[0]);
        let position = offset + subrs;
        if subrs == 0.0 || position >= length || !self.subrs_seen.insert(position.to_bits()) {
            return Ok(());
        }
        let (items, end) = self.index(position as usize)?;
        self.add_private((end.saturating_sub(position as usize)).max(items.len()))
    }

    fn add_private(&mut self, length: usize) -> Res<()> {
        self.private_length += length;
        if self.private_length > self.data.len() {
            return Err(Error::format(
                "CFF Private DICT data exceeds the font length",
            ));
        }
        Ok(())
    }

    fn uint16(&self, position: usize) -> usize {
        usize::from(self.at(position)) << 8 | usize::from(self.at(position + 1))
    }
}

fn operand(data: &[u8], position: &mut usize) -> f64 {
    let mut next = || {
        *position += 1;
        data.get(*position - 1).copied().unwrap_or(0)
    };
    let byte = next();
    match byte {
        28 => f64::from(i16::from_be_bytes([next(), next()])),
        29 => f64::from(i32::from_be_bytes([next(), next(), next(), next()])),
        30 => real(data, position),
        32..=246 => f64::from(byte) - 139.0,
        247..=250 => (f64::from(byte) - 247.0) * 256.0 + f64::from(next()) + 108.0,
        251..=254 => -((f64::from(byte) - 251.0) * 256.0) - f64::from(next()) - 108.0,
        _ => f64::NAN,
    }
}

fn position(offset: f64) -> usize {
    offset.max(0.0) as usize
}

fn real(data: &[u8], position: &mut usize) -> f64 {
    let mut text = String::new();
    while let Some(byte) = data.get(*position) {
        *position += 1;
        for nibble in [byte >> 4, byte & 15] {
            match nibble {
                0..=9 => text.push(char::from(b'0' + nibble)),
                10 => text.push('.'),
                11 => text.push('E'),
                12 => text.push_str("E-"),
                14 => text.push('-'),
                15 => return crate::number::parse_float(&text),
                _ => text.push_str("null"),
            }
        }
    }
    crate::number::parse_float(&text)
}

use std::rc::Rc;

use foldhash::{HashMap, HashMapExt};
use smallvec::smallvec;

use super::cff;
use super::cmap::{CMap, Mapped};
use super::filter::Stream;
use super::object::{Dict, Error, Obj, Res};
use super::tables;
use super::truetype;
use super::type1;
use super::unicode::{Category, Text, category, from_code_point, map_special};
use super::xref::Xref;

const ADOBE_COLLECTIONS: [&str; 4] = ["GB1", "CNS1", "Japan1", "Korea1"];
/// Font names in GBK, whose text pdf.js reads through a map it does not ship.
const CHINESE_FONTS: [&str; 10] = [
    "\u{cb}\u{ce}\u{cc}\u{e5}",
    "\u{ba}\u{da}\u{cc}\u{e5}",
    "\u{bf}\u{ac}\u{cc}\u{e5}",
    "\u{b7}\u{c2}\u{cb}\u{ce}",
    "\u{bf}\u{ac}\u{cc}\u{e5}_GB2312",
    "\u{b7}\u{c2}\u{cb}\u{ce}_GB2312",
    "\u{c1}\u{a5}\u{ca}\u{e9}",
    "\u{d0}\u{c2}\u{cb}\u{ce}",
    "\u{b7}\u{c2}\u{cb}\u{ce}\u{cc}\u{e5}",
    "\u{d0}\u{a1}\u{b1}\u{ea}\u{cb}\u{ce}",
];
pub const IDENTITY: [f64; 6] = [0.001, 0.0, 0.0, 0.001, 0.0, 0.0];
const MAX_CODE: f64 = 0x10_ffff as f64;
const NONSYMBOLIC: i32 = 32;
const SPACE_LIKE: [u32; 5] = [0x20, 0x2212, 0x31, 0x69, 0x49];
const SYMBOLIC: i32 = 4;

/// Everything text layout asks of a font.
#[derive(Default)]
pub struct Font {
    pub bbox: Option<[f64; 4]>,
    pub char_procs: Option<Rc<Dict>>,
    pub has_glyph_bounds: bool,
    pub is_error: bool,
    pub is_type3: bool,
    pub matrix: Option<Vec<f64>>,
    pub name: Option<String>,
    pub vertical: Option<bool>,
    base_encoding: Option<&'static str>,
    cid_encoding: Option<String>,
    cid_to_gid: Option<HashMap<u32, u32>>,
    cmap: Option<CMap>,
    default_encoding: &'static str,
    default_vertical: Option<f64>,
    default_width: f64,
    differences: HashMap<u32, String>,
    fallback_unicode: Option<UnicodeMap>,
    first: f64,
    flags: i32,
    has_encoding: bool,
    has_unicode: bool,
    is_cff_file: bool,
    is_composite: bool,
    is_missing: bool,
    kind: String,
    last: f64,
    unicode: ToUnicode,
    vertical_widths: HashMap<u32, f64>,
    widths: HashMap<u32, f64>,
}

#[derive(Clone)]
pub struct Glyph {
    pub category: Category,
    pub is_space: bool,
    pub unicode: Text,
    pub vertical: f64,
    pub width: f64,
}

/// The dictionaries of a font, with the descendant one split out for a composite font.
struct Parts {
    base: Rc<Dict>,
    descriptor: Option<Rc<Dict>>,
    dict: Rc<Dict>,
    unicode: Obj,
}

enum ToUnicode {
    Identity { first: f64, last: f64 },
    Map(UnicodeMap),
}

type UnicodeMap = HashMap<u32, Text>;

impl Default for ToUnicode {
    fn default() -> Self {
        ToUnicode::Map(UnicodeMap::new())
    }
}

impl Font {
    /// The stand-in for a font that cannot be read, which shows no glyphs.
    pub fn error() -> Self {
        Self {
            is_error: true,
            ..Self::default()
        }
    }

    /// Roughly how many table entries the font holds, counting a small font as a thousand.
    pub fn entries(&self) -> usize {
        let unicode = match &self.unicode {
            ToUnicode::Map(map) => map.len(),
            ToUnicode::Identity { .. } => 0,
        };
        let codes = self.cmap.as_ref().map_or(0, |cmap| cmap.map.len());
        let glyphs = self.cid_to_gid.as_ref().map_or(0, HashMap::len);
        1000 + unicode + codes + glyphs + self.widths.len() + self.vertical_widths.len()
    }

    pub fn read(xref: &Xref, base: &Rc<Dict>) -> Res<Self> {
        let mut kind = subtype(xref, base)?;
        let mut dict = base.clone();
        let is_composite = kind == "Type0";
        if is_composite {
            let descendants = xref.get(base, "DescendantFonts")?;
            let descendant = match &descendants {
                Obj::Array(fonts) => xref.resolve(fonts.first().unwrap_or(&Obj::Undefined))?,
                other => other.clone(),
            };
            let Obj::Dict(descendant) = descendant else {
                return Err(Error::format("Descendant font is not a dictionary."));
            };
            kind = subtype(xref, &descendant)?;
            dict = descendant;
        }
        let descriptor = match xref.get(&dict, "FontDescriptor")? {
            Obj::Dict(descriptor) => Some(descriptor),
            other if other.truthy() => return Err(Error::other("Invalid font descriptor")),
            _ => None,
        };
        let mut unicode = xref.get(&dict, "ToUnicode")?;
        if !unicode.truthy() {
            unicode = xref.get(base, "ToUnicode")?;
        }
        let last = if is_composite { 65535.0 } else { 255.0 };
        let mut font = Self {
            first: xref.get(&dict, "FirstChar")?.int().unwrap_or(0.0),
            is_composite,
            is_type3: kind == "Type3",
            kind,
            last: xref.get(&dict, "LastChar")?.int().unwrap_or(last),
            ..Self::default()
        };
        let parts = Parts {
            base: base.clone(),
            descriptor,
            dict,
            unicode,
        };
        if parts.descriptor.is_none() && !font.is_type3 && !is_composite {
            font.read_standard(xref, &parts)?;
            return Ok(font);
        }
        font.read_described(xref, &parts)?;
        Ok(font)
    }

    /// The glyphs of a string, passed on one at a time.
    pub fn glyphs(&self, text: &[u16], cache: &mut HashMap<(u32, bool), Glyph>) -> Vec<Glyph> {
        if self.is_error {
            return Vec::new();
        }
        let mut glyphs = Vec::with_capacity(text.len());
        let mut position = 0;
        while position < text.len() {
            let (code, length) = match &self.cmap {
                Some(cmap) => cmap.read_code(text, position),
                None => (u32::from(text[position]), 1),
            };
            position += length;
            let is_space = length == 1 && text[position - 1] == 0x20;
            let glyph = cache
                .entry((code, is_space))
                .or_insert_with(|| self.glyph(code, is_space));
            glyphs.push(glyph.clone());
        }
        glyphs
    }

    /// Fills in what the font's own encoding knows and the dictionary leaves out.
    fn add_built_in_encoding(&mut self, encoding: &type1::Encoding) {
        let ToUnicode::Map(unicode) = &mut self.unicode else {
            return;
        };
        if self.has_unicode {
            return;
        }
        let named: Vec<(u32, String)>;
        let codes = match encoding {
            type1::Encoding::Named(name) if *name == self.default_encoding => return,
            type1::Encoding::Named(name) => {
                let glyphs = tables::encoding(name).into_iter().flatten().enumerate();
                named = glyphs
                    .map(|(code, glyph)| (code as u32, (*glyph).to_owned()))
                    .collect();
                &named
            }
            type1::Encoding::Custom(codes) => codes,
        };
        for (code, glyph) in codes {
            if self.has_encoding
                && (self.base_encoding.is_some() || self.differences.contains_key(code))
            {
                continue;
            }
            if let Some(value) = tables::glyph_unicode(glyph) {
                unicode.insert(*code, smallvec![value as u16]);
            }
        }
    }

    fn add_fallback_unicode(&mut self) {
        let (ToUnicode::Map(unicode), Some(fallback)) = (&mut self.unicode, &self.fallback_unicode)
        else {
            return;
        };
        for (code, text) in fallback {
            unicode.entry(*code).or_insert_with(|| text.clone());
        }
    }

    /// The Windows encoding, for a symbolic TrueType font that says nothing better.
    fn add_windows_encoding(&mut self) {
        if self.has_unicode
            || self.has_encoding
            || self.flags & SYMBOLIC == 0
            || self.default_encoding == "WinAnsiEncoding"
        {
            return;
        }
        let ToUnicode::Map(unicode) = &mut self.unicode else {
            return;
        };
        let glyphs = tables::encoding("WinAnsiEncoding").into_iter().flatten();
        for (code, glyph) in glyphs.enumerate() {
            if let Some(value) = tables::glyph(glyph) {
                unicode.insert(code as u32, smallvec![value as u16]);
            }
        }
    }

    fn default_glyph(&self, code: u32) -> Option<&str> {
        let encoding = tables::encoding(self.default_encoding)?;
        encoding.get(code as usize).copied()
    }

    /// Goes without the font file, which changes the text of a few kinds of font.
    fn fall_back_to_system(&mut self) {
        self.is_missing = true;
        let name = self.name.clone().unwrap_or_default();
        let is_identity = self
            .cid_encoding
            .as_deref()
            .is_some_and(|encoding| encoding.starts_with("Identity-"));
        if self.kind == "CIDFontType2" && is_identity && is_standard(&name) {
            self.unicode = ToUnicode::Map(self.standard_glyph_codes(&name));
        }
        self.add_fallback_unicode();
    }

    /// The embedded font file, with the declared length of its clear-text part.
    fn font_file(
        &mut self,
        xref: &Xref,
        descriptor: &Dict,
    ) -> Res<(Option<Rc<Stream>>, Option<f64>)> {
        for key in ["FontFile", "FontFile2", "FontFile3"] {
            match xref.get(descriptor, key) {
                Ok(Obj::Stream(file)) => {
                    let source = file.source();
                    if source.start >= source.end {
                        return Ok((None, None));
                    }
                    self.is_cff_file = key == "FontFile3";
                    let length = xref.get(&file.dict, "Length1")?.num();
                    for key in ["Subtype", "Length2", "Length3"] {
                        xref.get(&file.dict, key)?;
                    }
                    return Ok((Some(file), length));
                }
                Ok(value) if !value.truthy() => {}
                _ => return Ok((None, None)),
            }
        }
        Ok((None, None))
    }

    /// The text of simple fonts, worked out from their glyph names.
    fn named_unicode(&self, force_hex: bool) -> UnicodeMap {
        let mut unicode = UnicodeMap::new();
        let base = self.base_encoding.and_then(tables::encoding);
        let defaults = tables::encoding(self.default_encoding);
        let mut names: HashMap<u32, &str> = defaults
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(code, name)| (code as u32, *name))
            .collect();
        for (code, name) in &self.differences {
            if name != ".notdef" {
                names.insert(*code, name);
            }
        }
        for (code, name) in names {
            if name.is_empty() {
                continue;
            }
            if let Some(value) = tables::glyph(name) {
                unicode.insert(code, smallvec![value as u16]);
                continue;
            }
            let length = name.chars().count();
            let digits = &name[name.chars().next().map_or(0, char::len_utf8)..];
            let value = match name.as_bytes()[0] {
                b'G' if length == 3 => crate::number::parse_int(digits, 16),
                b'g' if length == 5 => crate::number::parse_int(digits, 16),
                b'C' | b'c' if (3..=4).contains(&length) => {
                    let hex = crate::number::parse_int(digits, 16);
                    let value = crate::number::number(digits);
                    if force_hex {
                        hex
                    } else if value.is_nan() && hex.is_some() {
                        return self.named_unicode(true);
                    } else {
                        Some(value)
                    }
                }
                b'u' => tables::glyph_unicode(name).map(f64::from),
                _ => {
                    if matches!(name, "f_h" | "f_t" | "T_h") {
                        let text = name.replace('_', "");
                        unicode.insert(code, text.encode_utf16().collect());
                    }
                    None
                }
            };
            let Some(value) =
                value.filter(|value| *value > 0.0 && *value <= MAX_CODE && value.fract() == 0.0)
            else {
                continue;
            };
            let value = value as u32;
            let known = base
                .filter(|_| value == code)
                .and_then(|base| base.get(code as usize))
                .filter(|glyph| !glyph.is_empty());
            unicode.insert(
                code,
                match known {
                    Some(glyph) => smallvec![tables::glyph(glyph).unwrap_or(0) as u16],
                    None => from_code_point(value),
                },
            );
        }
        unicode
    }

    fn glyph(&self, code: u32, is_space: bool) -> Glyph {
        let width_code = match self.cmap.as_ref().map(|cmap| cmap.lookup(code)) {
            Some(Mapped::Cid(cid)) => Some(cid as u32),
            Some(Mapped::Text(text)) => match *text {
                [low] => Some(u32::from(low)),
                [high, low] => Some(u32::from(high) << 8 | u32::from(low)),
                _ => None,
            },
            _ => Some(code),
        };
        let known = width_code.and_then(|code| self.widths.get(&code));
        let mut width = known.copied().unwrap_or(self.default_width);
        let vertical = width_code
            .and_then(|code| self.vertical_widths.get(&code).copied())
            .or(self.default_vertical);

        let text = self.text(code).filter(|text| !text.is_empty());
        let mut unicode = text.unwrap_or_else(|| smallvec![code as u16]);
        if self.is_missing && self.kind == "Type1" {
            let name = match self.differences.get(&code) {
                Some(name) if !name.is_empty() => Some(name.as_str()),
                _ => self.default_glyph(code),
            };
            if name == Some("") {
                if width == 0.0 || width.is_nan() {
                    width = self.space_width();
                }
                if !self.has_text(code) {
                    unicode = smallvec![0x20];
                }
            }
        }
        if self.is_missing && self.vertical == Some(true) {
            let form = tables::codes("vertical")
                .iter()
                .find(|(from, _)| Some(*from) == self.system_code(code));
            if let Some((_, form)) = form {
                unicode = smallvec![*form as u16];
            }
        }
        Glyph {
            category: category(&unicode),
            is_space,
            unicode,
            vertical: vertical.unwrap_or(f64::NAN),
            width,
        }
    }

    fn read_cid_to_gid(&mut self, bytes: &[u8]) {
        let map = bytes.chunks(2).enumerate().filter_map(|(code, pair)| {
            let glyph = u32::from(pair[0]) << 8 | pair.get(1).copied().map_or(0, u32::from);
            let code = code as u32;
            (glyph != 0 || self.has_text(code)).then_some((code, glyph))
        });
        self.cid_to_gid = Some(map.collect());
    }

    /// A font with a descriptor, which may carry the font file.
    fn read_described(&mut self, xref: &Xref, parts: &Parts) -> Res<()> {
        let empty = Rc::default();
        let descriptor = parts.descriptor.as_ref().unwrap_or(&empty);
        let dict = &parts.dict;
        self.name = Some(self.read_name(xref, descriptor, dict)?);
        let (file, length) = self.font_file(xref, descriptor)?;
        self.matrix = Some(
            numbers(&xref.get_array(dict, "FontMatrix")?)
                .filter(|matrix| matrix.len() == 6)
                .unwrap_or(IDENTITY.to_vec()),
        );
        let mut bbox = xref.get_array(descriptor, "FontBBox")?;
        if !bbox.truthy() {
            bbox = xref.get_array(dict, "FontBBox")?;
        }
        let bbox = numbers(&bbox).and_then(|bbox| <[f64; 4]>::try_from(bbox).ok());
        self.bbox = match bbox {
            Some([left, bottom, right, top]) => Some([
                left.min(right),
                bottom.min(top),
                left.max(right),
                bottom.max(top),
            ]),
            None => self.is_type3.then_some([0.0; 4]),
        };
        self.flags = xref.get(descriptor, "Flags")?.int().unwrap_or(0.0) as i64 as i32;
        if self.is_composite {
            let cmap = match xref.get(&parts.base, "Encoding")? {
                Obj::Name(name) => {
                    self.cid_encoding = Some(name.to_string());
                    CMap::built_in(&name)?
                }
                Obj::Stream(stream) => CMap::parse(stream.source())?,
                _ => return Err(Error::other("Encoding required.")),
            };
            self.vertical = Some(cmap.vertical);
            self.cmap = Some(cmap);
        }
        self.read_encoding(xref, parts, file.is_some())?;
        self.read_widths(xref, dict, descriptor)?;
        if self.is_type3 {
            let Obj::Dict(char_procs) = xref.get(dict, "CharProcs")? else {
                return Err(Error::other("Type3 font load error"));
            };
            xref.get(dict, "Resources")?;
            self.char_procs = Some(char_procs);
            return Ok(());
        }
        self.vertical.get_or_insert(false);
        let Some(file) = file else {
            self.fall_back_to_system();
            return Ok(());
        };
        let matrix = self.matrix.clone();
        if self.read_file(xref, &file, length).is_err() {
            self.matrix = matrix;
            self.fall_back_to_system();
            return Ok(());
        }
        self.add_fallback_unicode();
        Ok(())
    }

    fn read_encoding(&mut self, xref: &Xref, parts: &Parts, has_file: bool) -> Res<()> {
        let dict = &parts.dict;
        let unicode = read_unicode(&parts.unicode)?;
        let mut is_adobe_collection = false;
        let mut cid_to_gid = None;
        if self.is_composite {
            if let Obj::Dict(info) = xref.get(dict, "CIDSystemInfo")? {
                let registry = system_info(xref, &info, "Registry")?;
                let ordering = system_info(xref, &info, "Ordering")?;
                is_adobe_collection =
                    registry == "Adobe" && ADOBE_COLLECTIONS.contains(&ordering.as_str());
            }
            if let Ok(Obj::Stream(map)) = xref.get(dict, "CIDToGIDMap") {
                cid_to_gid = map.bytes().ok();
            }
        }
        let encoding = xref.get(dict, "Encoding")?;
        let mut base = encoding.name().map(str::to_owned);
        if let Obj::Dict(encoding) = &encoding {
            let name = xref.get(encoding, "BaseEncoding")?;
            base = name.name().map(str::to_owned);
            if encoding.has("Differences") {
                self.read_differences(xref, &xref.get(encoding, "Differences")?)?;
            }
        }
        let name = self.name.clone().unwrap_or_default();
        let is_symbols = tables::is_symbol_font(&name);
        self.base_encoding = ["MacRomanEncoding", "MacExpertEncoding", "WinAnsiEncoding"]
            .into_iter()
            .find(|known| base.as_deref() == Some(known) && (has_file || !is_symbols));
        if self.base_encoding == Some("WinAnsiEncoding")
            && !has_file
            && CHINESE_FONTS.contains(&name.as_str())
        {
            CMap::built_in("GBK-EUC-H")?;
        }
        self.default_encoding = self
            .base_encoding
            .unwrap_or_else(|| self.implied_encoding(&name, has_file));
        self.has_encoding = self.base_encoding.is_some() || !self.differences.is_empty();
        self.has_unicode = match &unicode {
            Some(ToUnicode::Map(map)) => !map.is_empty(),
            Some(ToUnicode::Identity { .. }) => true,
            None => false,
        };
        if let Some(unicode) = unicode.filter(|_| self.has_unicode) {
            if !self.is_composite && self.has_encoding {
                self.fallback_unicode = Some(self.named_unicode(false));
            }
            self.unicode = unicode;
        } else if !self.is_composite {
            self.unicode = ToUnicode::Map(self.named_unicode(false));
        } else if is_adobe_collection {
            CMap::built_in("Adobe-UCS2")?;
        } else {
            self.unicode = ToUnicode::Identity {
                first: self.first,
                last: self.last,
            };
        }
        if let Some(bytes) = cid_to_gid {
            self.read_cid_to_gid(&bytes);
        }
        Ok(())
    }

    /// Follows the array of codes and glyph names that change the base encoding.
    fn read_differences(&mut self, xref: &Xref, differences: &Obj) -> Res<()> {
        let Obj::Array(entries) = differences else {
            return Err(Error::other("Differences is not iterable"));
        };
        let mut index = 0.0;
        for entry in entries.iter() {
            match xref.resolve(entry)? {
                Obj::Num(value) => index = value,
                Obj::Name(name) => {
                    if index >= 0.0 && index.fract() == 0.0 {
                        self.differences.insert(index as u32, name.to_string());
                    }
                    index += 1.0;
                }
                _ => return Err(Error::format("Invalid entry in 'Differences' array")),
            }
        }
        Ok(())
    }

    /// Reads the font file for its encoding, its matrix and a few widths.
    fn read_file(&mut self, xref: &Xref, file: &Stream, length: Option<f64>) -> Res<()> {
        let data = file.bytes()?;
        let mut matrix = self.matrix.clone().unwrap_or_default();
        let is_cff = data.len() >= 4 && data[0] >= 1 && (1..=4).contains(&data[3]);
        let subtype = xref.get(&file.dict, "Subtype")?;
        let subtype = subtype.name().unwrap_or_default();
        if [&b"\0\x01\0\0"[..], b"true", b"ttcf", b"OTTO"]
            .iter()
            .any(|tag| data.starts_with(tag))
        {
            let name = self.name.as_deref().unwrap_or_default();
            let is_cff_file = self.is_cff_file;
            let font = truetype::read(&data, name, self.is_composite, is_cff_file, &mut matrix)?;
            self.matrix = Some(matrix);
            self.scale_widths();
            if let Some(encoding) = font.cff_encoding.filter(|encoding| !encoding.is_empty()) {
                self.add_built_in_encoding(&type1::Encoding::Custom(encoding));
            } else if font.is_windows && !self.is_composite {
                self.add_windows_encoding();
            }
            return Ok(());
        }
        let is_type1 = data.starts_with(b"%!") || data.starts_with(&[0x80, 1]);
        let is_known = matches!(self.kind.as_str(), "Type1" | "MMType1" | "CIDFontType0");
        if !is_type1 && !is_cff && !is_known {
            return Err(Error::format("Unsupported font file"));
        }
        if !is_type1 && (is_cff || matches!(subtype, "Type1C" | "CIDFontType0C")) {
            let font = cff::read(&data, &mut matrix)?;
            self.matrix = Some(matrix);
            self.scale_widths();
            if !font.encoding.is_empty() {
                self.add_built_in_encoding(&type1::Encoding::Custom(font.encoding));
            }
            return Ok(());
        }
        let keyed = self.is_composite.then_some(&data);
        let mut header = type1::Header::default();
        if let Some(keyed) = keyed.and_then(|data| type1::read_cid_keyed(data)) {
            header = keyed;
        } else {
            let glyphs = type1::read(&data, length, &mut header)?;
            // pdf.js fails to rebuild a font whose matrix was cut short.
            if (header.matrix.as_ref()).is_some_and(|matrix| (1..6).contains(&matrix.len())) {
                return Err(Error::other("Incomplete font matrix"));
            }
            self.read_glyph_widths(&header, &glyphs);
        }
        self.matrix = Some(header.matrix.unwrap_or(matrix));
        self.scale_widths();
        if let Some(encoding) = &header.encoding {
            self.add_built_in_encoding(encoding);
        }
        Ok(())
    }

    /// Takes the widths the dictionary leaves out from the Type 1 program.
    fn read_glyph_widths(&mut self, header: &type1::Header, glyphs: &[(String, f64)]) {
        let mut codes: HashMap<&str, u32> = HashMap::new();
        match &header.encoding {
            Some(type1::Encoding::Custom(names)) => {
                for (code, name) in names {
                    codes.entry(name).or_insert(*code);
                }
            }
            Some(type1::Encoding::Named(name)) => {
                let names = tables::encoding(name).into_iter().flatten();
                for (code, name) in names.enumerate() {
                    codes.entry(name).or_insert(code as u32);
                }
            }
            None => {}
        }
        for (name, width) in glyphs {
            if let Some(code) = codes.get(name.as_str())
                && (self.first..=self.last).contains(&f64::from(*code))
            {
                self.widths.entry(*code).or_insert(*width);
            }
        }
    }

    fn read_name(&self, xref: &Xref, descriptor: &Dict, dict: &Dict) -> Res<String> {
        let read = |dict: &Dict, key: &str| -> Res<Obj> {
            Ok(match xref.get(dict, key)? {
                Obj::Str(text) => Obj::Name(Rc::from(String::from_utf16_lossy(&text))),
                other => other,
            })
        };
        let mut name = read(descriptor, "FontName")?;
        let base = read(dict, "BaseFont")?;
        let own = name.name().filter(|name| !name.is_empty());
        if self.is_type3 {
            if own.is_none() {
                return Ok(self.kind.clone());
            }
        } else if name.name() != base.name() {
            if let (Some(own), Some(base)) = (own, base.name().filter(|base| !base.is_empty()))
                && (base.starts_with(own)
                    || !tables::is_known_font(own) && tables::is_known_font(base))
            {
                name = Obj::Null;
            }
            if !name.truthy() {
                name = base;
            }
        }
        name.name()
            .map(str::to_owned)
            .ok_or_else(|| Error::format("invalid font name"))
    }

    /// One of the 14 standard fonts, or any simple font without a descriptor.
    fn read_standard(&mut self, xref: &Xref, parts: &Parts) -> Res<()> {
        let base = xref.get(&parts.dict, "BaseFont")?;
        let name = base
            .name()
            .ok_or_else(|| Error::format("Base font is not specified"))?;
        let name = tables::normalized(name);
        let metrics = tables::base_metrics(&name);
        let family = name.split('-').next().unwrap_or(&name);
        self.flags = if tables::is_symbol_font(family) {
            SYMBOLIC
        } else {
            NONSYMBOLIC
        };
        self.default_width = metrics.default_width;
        self.name = Some(name.clone());
        self.vertical = Some(false);
        self.read_encoding(xref, parts, false)?;
        match xref.get(&parts.dict, "Widths")? {
            Obj::Array(widths) => self.read_width_list(xref, &widths)?,
            _ => self.read_named_widths(metrics),
        }
        self.fall_back_to_system();
        Ok(())
    }

    fn read_named_widths(&mut self, metrics: &tables::Metrics) {
        for code in 0..256 {
            let named = |name: Option<&str>| {
                let width = metrics.widths.get(name?).copied();
                width.filter(|width| *width != 0.0)
            };
            let difference = named(self.differences.get(&code).map(String::as_str));
            if let Some(width) = difference.or_else(|| named(self.default_glyph(code))) {
                self.widths.insert(code, width);
            }
        }
    }

    fn read_vertical_widths(&mut self, xref: &Xref, dict: &Dict) -> Res<()> {
        let origin = numbers(&xref.get_array(dict, "DW2")?).filter(|origin| origin.len() == 2);
        self.default_vertical = Some(origin.map_or(-1000.0, |origin| origin[1]));
        let Obj::Array(entries) = xref.get(dict, "W2")? else {
            return Ok(());
        };
        let at = |entries: &[Obj], index: usize| {
            xref.resolve(entries.get(index).unwrap_or(&Obj::Undefined))
        };
        let metric = |entries: &[Obj], index: usize| -> Res<Option<f64>> {
            let first = at(entries, index)?.num();
            let rest = [at(entries, index + 1)?.num(), at(entries, index + 2)?.num()];
            Ok(first.filter(|_| rest.iter().all(Option::is_some)))
        };
        let mut index = 0;
        while index < entries.len() {
            let Some(mut start) = at(&entries, index)?.int() else {
                break;
            };
            let code = at(&entries, index + 1)?;
            if let Obj::Array(widths) = &code {
                for position in (0..widths.len()).step_by(3) {
                    if let Some(width) = metric(widths, position)? {
                        self.vertical_widths.insert(start as u32, width);
                    }
                    start += 1.0;
                }
                index += 2;
                continue;
            }
            let Some(end) = code.int() else {
                break;
            };
            if let Some(width) = metric(&entries, index + 2)? {
                for code in start.max(0.0) as u32..=end.min(MAX_CODE) as u32 {
                    self.vertical_widths.insert(code, width);
                }
            }
            index += 5;
        }
        Ok(())
    }

    fn read_width_list(&mut self, xref: &Xref, widths: &[Obj]) -> Res<()> {
        for (index, width) in widths.iter().enumerate() {
            let code = self.first + index as f64;
            if let Some(width) = xref.resolve(width)?.num()
                && code >= 0.0
            {
                self.widths.insert(code as u32, width);
            }
        }
        Ok(())
    }

    fn read_widths(&mut self, xref: &Xref, dict: &Dict, descriptor: &Dict) -> Res<()> {
        if !self.is_composite {
            if let Obj::Array(widths) = xref.get(dict, "Widths")? {
                self.read_width_list(xref, &widths)?;
                self.default_width = xref.get(descriptor, "MissingWidth")?.num().unwrap_or(0.0);
            } else if let Obj::Name(name) = xref.get(dict, "BaseFont")? {
                let metrics = tables::base_metrics(&name);
                self.default_width = metrics.default_width;
                self.read_named_widths(metrics);
            }
            return Ok(());
        }
        self.default_width = xref.get(dict, "DW")?.num().map_or(1000.0, f64::ceil);
        if let Obj::Array(entries) = xref.get(dict, "W")? {
            let at = |index: usize| xref.resolve(entries.get(index).unwrap_or(&Obj::Undefined));
            let mut index = 0;
            while index < entries.len() {
                let Some(start) = at(index)?.int() else {
                    break;
                };
                let code = at(index + 1)?;
                if let Obj::Array(widths) = &code {
                    for (offset, width) in widths.iter().enumerate() {
                        let code = start + offset as f64;
                        if let Some(width) = xref.resolve(width)?.num()
                            && code >= 0.0
                        {
                            self.widths.insert(code as u32, width);
                        }
                    }
                    index += 2;
                    continue;
                }
                let Some(end) = code.int() else {
                    break;
                };
                if let Some(width) = at(index + 2)?.num() {
                    for code in start.max(0.0) as u32..=end.min(MAX_CODE) as u32 {
                        self.widths.insert(code, width);
                    }
                }
                index += 3;
            }
        }
        if self.vertical == Some(true) {
            self.read_vertical_widths(xref, dict)?;
        }
        Ok(())
    }

    /// Widths come in the units of the font matrix, and layout wants thousandths.
    fn scale_widths(&mut self) {
        let Some(matrix) = &self.matrix else {
            return;
        };
        let unit = matrix.first().copied().unwrap_or(f64::NAN);
        if unit == IDENTITY[0] {
            return;
        }
        let scale = 0.001 / unit;
        for width in self.widths.values_mut() {
            *width *= scale;
        }
        self.default_width *= scale;
    }

    fn has_text(&self, code: u32) -> bool {
        match &self.unicode {
            ToUnicode::Identity { first, last } => (*first..=*last).contains(&f64::from(code)),
            ToUnicode::Map(map) => map.contains_key(&code),
        }
    }

    /// The encoding for a font that names none, which depends on what kind of font it is.
    fn implied_encoding(&mut self, name: &str, has_file: bool) -> &'static str {
        let is_nonsymbolic = self.flags & NONSYMBOLIC != 0;
        if self.kind == "TrueType" && is_nonsymbolic && !self.differences.is_empty() {
            self.flags &= !SYMBOLIC;
        }
        if self.flags & SYMBOLIC == 0 && !tables::is_symbol_font(name) {
            return if self.kind == "TrueType" && !is_nonsymbolic {
                "WinAnsiEncoding"
            } else {
                "StandardEncoding"
            };
        }
        let name = name.to_ascii_lowercase();
        if has_file {
            "MacRomanEncoding"
        } else if name.contains("symbol") {
            "SymbolSetEncoding"
        } else if name.contains("dingbats") {
            "ZapfDingbatsEncoding"
        } else if name.contains("wingdings") {
            "WinAnsiEncoding"
        } else {
            "MacRomanEncoding"
        }
    }

    fn space_width(&self) -> f64 {
        for unicode in SPACE_LIKE {
            let mapped = self.cmap.as_ref().map(|cmap| cmap.lookup(unicode));
            let mut code = match mapped {
                Some(Mapped::Cid(cid)) => cid as u32,
                Some(Mapped::Text(text)) => text
                    .iter()
                    .fold(0, |code, unit| code << 8 | u32::from(*unit)),
                _ => 0,
            };
            if code == 0 {
                code = unicode;
            }
            let width = self.widths.get(&code).copied().unwrap_or(0.0);
            if width != 0.0 && !width.is_nan() {
                return width;
            }
        }
        self.default_width
    }

    /// Glyph ids of the standard fonts, turned back into characters.
    fn standard_glyph_codes(&self, name: &str) -> UnicodeMap {
        let lower = name.to_ascii_lowercase();
        let mut maps = vec!["standard"];
        if lower.contains("trebuchet") {
            maps = vec!["mac", "trebuchet"];
        } else if lower.contains("arialblack") || lower.contains("arial-black") {
            maps.push("arial-black");
        } else if lower.contains("calibri") {
            maps.push("calibri");
        }
        let mut codes: HashMap<u32, u32> = maps
            .into_iter()
            .flat_map(|name| tables::codes(name).iter().copied())
            .collect();
        if let Some(glyphs) = &self.cid_to_gid {
            for value in codes.values_mut() {
                *value = glyphs.get(value).copied().unwrap_or(*value);
            }
            if let ToUnicode::Identity { first, last } = &self.unicode
                && self.has_unicode
                && glyphs.len() as f64 != last + 1.0 - first
            {
                codes.retain(|code, value| glyphs.contains_key(value) || !self.has_text(*code));
            }
        }
        if let ToUnicode::Map(unicode) = &self.unicode {
            for (code, text) in unicode {
                codes.insert(*code, first_code_point(text));
            }
        }
        codes
            .into_iter()
            .map(|(code, value)| {
                let text: Text = match value {
                    0 => Text::new(),
                    _ => smallvec![value as u16],
                };
                (code, text)
            })
            .collect()
    }

    /// The character that a missing font would draw with a system font.
    fn system_code(&self, code: u32) -> Option<u32> {
        let name = tables::normalized(self.name.as_deref().unwrap_or_default());
        let is_standard = is_standard(&name);
        let is_identity = matches!(self.unicode, ToUnicode::Identity { .. });
        let resolved = tables::standard_font(&name)
            .or_else(|| tables::other_font(&name))
            .unwrap_or(&name)
            .to_ascii_lowercase();
        let named = |encoding: &str| {
            let name = match self.differences.get(&code) {
                Some(name) => Some(name.as_str()),
                None => tables::encoding(encoding)?.get(code as usize).copied(),
            };
            tables::glyph_unicode(name?)
        };
        let known = if self.kind == "CIDFontType2" && is_standard && !is_identity {
            self.text(code).map(|text| first_code_point(&text))
        } else if resolved.contains("dingbats") {
            return None;
        } else if resolved.contains("symbol") {
            named("SymbolSetEncoding")
        } else if is_standard {
            named(self.default_encoding)
        } else if is_identity && (resolved.contains("tahoma") || resolved.contains("verdana")) {
            let mut codes = tables::codes("standard").iter();
            let glyph = codes.find(|(glyph, _)| *glyph == code);
            Some(glyph.map_or(code, |(_, value)| *value))
        } else {
            self.text(code).map(|text| first_code_point(&text))
        };
        Some(map_special(
            known.filter(|known| *known != 0).unwrap_or(code),
        ))
    }

    fn text(&self, code: u32) -> Option<Text> {
        match &self.unicode {
            ToUnicode::Identity { .. } => self.has_text(code).then(|| smallvec![code as u16]),
            ToUnicode::Map(map) => map.get(&code).cloned(),
        }
    }
}

fn first_code_point(text: &[u16]) -> u32 {
    match text {
        [high @ 0xd800..=0xdbff, low @ 0xdc00..=0xdfff, ..] => {
            0x10000 + ((u32::from(*high) & 0x3ff) << 10) + (u32::from(*low) & 0x3ff)
        }
        [first, ..] => u32::from(*first),
        [] => 0,
    }
}

fn is_standard(name: &str) -> bool {
    let name = tables::normalized(name);
    tables::standard_font(&name).is_some()
        || tables::other_font(&name).is_some_and(|name| tables::standard_font(name).is_some())
}

fn numbers(value: &Obj) -> Option<Vec<f64>> {
    value.array()?.iter().map(Obj::num).collect()
}

/// The ToUnicode entry, or None when it is missing or damaged.
fn read_unicode(entry: &Obj) -> Res<Option<ToUnicode>> {
    let everything = ToUnicode::Identity {
        first: 0.0,
        last: 65535.0,
    };
    let stream = match entry {
        Obj::Name(name) => return CMap::built_in(name).map(|_| Some(everything)),
        Obj::Stream(stream) => stream,
        _ => return Ok(None),
    };
    let Ok(cmap) = CMap::parse(stream.source()) else {
        return Ok(None);
    };
    if cmap.identity {
        return Ok(Some(everything));
    }
    let mut unicode = UnicodeMap::with_capacity(cmap.map.len());
    for (code, mapped) in cmap.map.iter() {
        let text = match mapped {
            Mapped::Cid(value) => {
                if !(0.0..=MAX_CODE).contains(value) || value.fract() != 0.0 {
                    return Ok(None);
                }
                from_code_point(*value as u32)
            }
            Mapped::Text(token) => utf16_text(token),
            Mapped::None => continue,
        };
        unicode.insert(code, text);
    }
    Ok(Some(ToUnicode::Map(unicode)))
}

fn subtype(xref: &Xref, dict: &Dict) -> Res<String> {
    let kind = xref.get(dict, "Subtype")?;
    kind.name()
        .map(str::to_owned)
        .ok_or_else(|| Error::format("invalid font Subtype"))
}

fn system_info(xref: &Xref, info: &Dict, key: &str) -> Res<String> {
    match xref.get(info, key)? {
        Obj::Str(text) => Ok(String::from_utf16_lossy(&text)),
        Obj::Null | Obj::Undefined => Err(Error::other("Invalid CIDSystemInfo")),
        _ => Ok(String::new()),
    }
}

/// Decodes the bytes of a ToUnicode string as big-endian UTF-16.
fn utf16_text(token: &[u16]) -> Text {
    let (odd, pairs) = token.as_rchunks::<2>();
    let units = pairs.iter().map(|pair| pair[0] << 8 | pair[1]);
    let mut units = odd.iter().copied().chain(units);
    let mut text = Text::new();
    while let Some(unit) = units.next() {
        if unit & 0xf800 != 0xd800 {
            text.push(unit);
            continue;
        }
        let low = units.next().unwrap_or(0);
        let code = (u32::from(unit & 0x3ff) << 10) + u32::from(low & 0x3ff) + 0x10000;
        text.extend_from_slice(&from_code_point(code));
    }
    text
}

use foldhash::{HashMap, HashMapExt, HashSet, HashSetExt};

use std::sync::LazyLock;

const NOTDEF: &str = ".notdef";

/// The font tables of pdf.js 6.5.438, one named table to a line.
struct Tables {
    codes: HashMap<&'static str, Vec<(u32, u32)>>,
    encodings: HashMap<&'static str, Encoding>,
    fonts: HashMap<&'static str, HashMap<String, &'static str>>,
    metrics: HashMap<&'static str, Metrics>,
    names: HashMap<&'static str, Vec<&'static str>>,
    serif: HashSet<String>,
}

/// The glyph name of every character code, empty where a code has none.
pub type Encoding = Vec<&'static str>;

pub struct Metrics {
    pub default_width: f64,
    pub widths: HashMap<&'static str, f64>,
}

static GLYPHS: LazyLock<HashMap<&'static str, u32>> = LazyLock::new(|| {
    include_str!("../data/glyphs.txt")
        .lines()
        .filter_map(|line| line.split_once(' '))
        .map(|(name, code)| (name, u32::from_str_radix(code, 16).unwrap_or(0)))
        .collect()
});

static TABLES: LazyLock<Tables> = LazyLock::new(read_tables);

pub fn base_metrics(font: &str) -> &'static Metrics {
    let name = normalized(font);
    let name = standard_font(&name).unwrap_or(&name);
    let metrics = &TABLES.metrics;
    let fallback = if is_serif(font) {
        "Times-Roman"
    } else {
        "Helvetica"
    };
    metrics.get(name).unwrap_or(&metrics[fallback])
}

pub fn cff_charset(name: &str) -> &'static [&'static str] {
    &TABLES.names[name]
}

/// A string of a CFF font: one of the standard ones, or one of the font's own.
pub fn cff_string(index: usize, own: &[String]) -> Option<String> {
    let standard = &TABLES.names["standard"];
    match standard.get(index) {
        Some(name) => Some((*name).to_owned()),
        None if index - standard.len() <= own.len() => own.get(index - standard.len()).cloned(),
        None => Some(NOTDEF.to_owned()),
    }
}

pub fn codes(name: &str) -> &'static [(u32, u32)] {
    &TABLES.codes[name]
}

pub fn encoding(name: &str) -> Option<&'static Encoding> {
    TABLES.encodings.get(name)
}

pub fn encoding_name(name: &str) -> Option<&'static str> {
    TABLES.encodings.get_key_value(name).map(|(name, _)| *name)
}

pub fn glyph(name: &str) -> Option<u32> {
    GLYPHS.get(name).copied()
}

/// The code point of a glyph name, also reading the `uniXXXX` and `uXXXX` forms.
pub fn glyph_unicode(name: &str) -> Option<u32> {
    if let Some(code) = glyph(name) {
        return Some(code);
    }
    let digits = match name.len() {
        7 if name.starts_with("uni") => &name[3..],
        5..=7 if name.starts_with('u') => name.get(1..)?,
        _ => return None,
    };
    if digits.chars().any(|c| c.is_lowercase()) {
        return None;
    }
    crate::number::parse_int(digits, 16)
        .filter(|code| *code >= 0.0)
        .map(|code| code as u32)
}

pub fn is_known_font(name: &str) -> bool {
    let name = normalized(name);
    standard_font(&name).is_some()
        || other_font(&name).is_some()
        || TABLES.serif.contains(&name)
        || is_symbol_font(&name)
}

pub fn is_symbol_font(name: &str) -> bool {
    TABLES.names["symbol"].contains(&name)
}

pub fn normalized(font: &str) -> String {
    font.chars()
        .filter(|c| !cheapkb_logic::js::is_whitespace(*c))
        .map(|c| if matches!(c, ',' | '_') { '-' } else { c })
        .collect()
}

pub fn other_font(name: &str) -> Option<&'static str> {
    TABLES.fonts["other"].get(name).copied()
}

pub fn standard_font(name: &str) -> Option<&'static str> {
    TABLES.fonts["standard"].get(name).copied()
}

fn is_serif(font: &str) -> bool {
    let family = font.split('-').next().unwrap_or(font);
    TABLES.serif.contains(family) || family.to_ascii_lowercase().contains("serif")
}

fn pairs(
    fields: std::str::Split<'static, char>,
) -> impl Iterator<Item = (&'static str, &'static str)> {
    fields.filter_map(|field| field.split_once('='))
}

fn read_tables() -> Tables {
    let mut tables = Tables {
        codes: HashMap::new(),
        encodings: HashMap::new(),
        fonts: HashMap::new(),
        metrics: HashMap::new(),
        names: HashMap::new(),
        serif: HashSet::new(),
    };
    for line in include_str!("../data/fonts.txt").lines() {
        let mut fields = line.split(' ');
        let kind = fields.next().unwrap_or_default();
        let name = fields.next().unwrap_or_default();
        match kind {
            "codes" => {
                let codes = pairs(fields)
                    .filter_map(|(from, to)| Some((from.parse().ok()?, to.parse().ok()?)))
                    .collect();
                tables.codes.insert(name, codes);
            }
            "encoding" => {
                let glyphs = fields.map(|glyph| if glyph == "-" { "" } else { glyph });
                tables.encodings.insert(name, glyphs.collect());
            }
            "fonts" => {
                let fonts = pairs(fields).map(|(from, to)| (from.to_owned(), to));
                tables.fonts.insert(name, fonts.collect());
            }
            "metrics" => {
                let single = fields.clone().next().and_then(|width| width.parse().ok());
                let widths = pairs(fields)
                    .filter_map(|(glyph, width)| Some((glyph, width.parse().ok()?)))
                    .collect();
                tables.metrics.insert(
                    name,
                    Metrics {
                        default_width: single.unwrap_or(0.0),
                        widths,
                    },
                );
            }
            _ if name == "serif" => {
                tables.serif = fields.map(|font| font.replace('?', " ")).collect();
            }
            _ => {
                tables.names.insert(name, fields.collect());
            }
        }
    }
    tables
}

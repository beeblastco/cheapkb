use smallvec::{SmallVec, smallvec};
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, UnicodeGeneralCategory};

/// The text of one glyph, kept inline because it is nearly always one character.
pub type Text = SmallVec<[u16; 4]>;

/// How text layout treats a glyph.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Category {
    FormatMark,
    None,
    Whitespace,
    ZeroWidthMark,
}

pub fn category(text: &[u16]) -> Category {
    let mut category = None;
    for c in char::decode_utf16(text.iter().copied()) {
        let Ok(c) = c else {
            return Category::None;
        };
        let next = if cheapkb_logic::js::is_whitespace(c) {
            Category::Whitespace
        } else {
            match c.general_category() {
                GeneralCategory::NonspacingMark => Category::ZeroWidthMark,
                GeneralCategory::Format => Category::FormatMark,
                _ => return Category::None,
            }
        };
        if category.is_some_and(|known| known != next) {
            return Category::None;
        }
        category = Some(next);
    }
    category.unwrap_or(Category::None)
}

pub fn from_code_point(code: u32) -> Text {
    match code {
        0..=0xffff => smallvec![code as u16],
        _ => {
            let code = code - 0x10000;
            smallvec![0xd800 | (code >> 10) as u16, 0xdc00 | (code & 0x3ff) as u16]
        }
    }
}

pub fn map_special(code: u32) -> u32 {
    match code {
        0xfff0..=0xffff => 0,
        0xad => 0x2d,
        0xf8e9 | 0xf6d9 => 0xa9,
        0xf8e8 | 0xf6da => 0xae,
        0xf8ea | 0xf6db => 0x2122,
        0xf8e6 => 0x23d0,
        0xf8e7 => 0x23af,
        0xf8f5 => 0x23ae,
        0xf8f1..=0xf8f3 => code - 0xf8f1 + 0x23a7,
        0xf8fc..=0xf8fe => code - 0xf8fc + 0x23ab,
        0xf8ee..=0xf8f0 => code - 0xf8ee + 0x23a1,
        0xf8f9..=0xf8fb => code - 0xf8f9 + 0x23a4,
        0xf8eb..=0xf8ed => code - 0xf8eb + 0x239b,
        0xf8f6..=0xf8f8 => code - 0xf8f6 + 0x239e,
        _ => code,
    }
}

/// Splits ligatures and other compatibility characters into plain ones.
pub fn normalize(text: Vec<u16>) -> Vec<u16> {
    if text.iter().all(|unit| *unit < 0xa0) {
        return text;
    }
    let mut result = Vec::with_capacity(text.len());
    let mut position = 0;
    while position < text.len() {
        let unit = text[position];
        let rest = &text[position..];
        if unit == 0xfb05 {
            let count = rest.iter().take_while(|unit| **unit == 0xfb05).count();
            // pdf.js looks a run of these up as a whole, and knows only the single one.
            let known = if count == 1 { "\u{17f}t" } else { "undefined" };
            result.extend(known.encode_utf16());
            position += count;
            continue;
        }
        let count = rest.iter().take_while(|unit| is_compatible(**unit)).count();
        if count == 0 {
            result.push(unit);
            position += 1;
            continue;
        }
        let run = String::from_utf16_lossy(&rest[..count]);
        let mut buffer = [0; 2];
        for c in run.nfkc() {
            result.extend_from_slice(c.encode_utf16(&mut buffer));
        }
        position += count;
    }
    result
}

fn is_compatible(unit: u16) -> bool {
    matches!(
        unit,
        0xa0 | 0xb5
            | 0x37e
            | 0xeb3
            | 0x2000..=0x200a
            | 0x202f
            | 0x2126
            | 0xfb00..=0xfb04
            | 0xfb06
            | 0xfb20..=0xfb36
            | 0xfb38..=0xfb3c
            | 0xfb3e
            | 0xfb40
            | 0xfb41
            | 0xfb43
            | 0xfb44
            | 0xfb46..=0xfba1
            | 0xfba4..=0xfba9
            | 0xfbae..=0xfbb1
            | 0xfbd3..=0xfbdc
            | 0xfbde..=0xfbe7
            | 0xfbea..=0xfbf8
            | 0xfbfc
            | 0xfbfd
            | 0xfc00..=0xfc5d
            | 0xfc64..=0xfcf1
            | 0xfcf5..=0xfd3d
            | 0xfd88
            | 0xfdf4
            | 0xfdfa
            | 0xfdfb
            | 0xfe71
            | 0xfe77
            | 0xfe79
            | 0xfe7b
            | 0xfe7d
    )
}

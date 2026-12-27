use super::bytes::{Bytes, latin1};
use super::cff;
use super::object::{Error, Res};
use foldhash::{HashMap, HashMapExt};

const TABLES: [&str; 14] = [
    "OS/2", "cmap", "head", "hhea", "hmtx", "maxp", "name", "post", "loca", "glyf", "fpgm", "prep",
    "cvt ", "CFF ",
];

/// What text needs from a TrueType or OpenType font file.
#[derive(Default)]
pub struct TrueType {
    pub cff_encoding: Option<Vec<(u32, String)>>,
    /// Whether the name table has records and all of them are for Windows.
    pub is_windows: bool,
}

#[derive(Clone, Copy)]
struct Table<'a> {
    data: &'a [u8],
    length: usize,
    offset: usize,
}

struct Name {
    is_windows: bool,
    text: String,
}

type Tables<'a> = HashMap<String, Table<'a>>;

/// Reads the font, failing where pdf.js finds the file beyond repair.
pub fn read(
    data: &[u8],
    name: &str,
    is_composite: bool,
    is_cff_file: bool,
    matrix: &mut Vec<f64>,
) -> Res<TrueType> {
    let (version, tables) = if data.starts_with(b"ttcf") {
        collection(data, name)?
    } else {
        font(data, 0)
    };
    if let Some(program) = tables.get("CFF ") {
        let parsed = cff::read(program.data, matrix);
        let is_cid = parsed.is_ok_and(|cff| cff.is_cid);
        let has_tables = ["head", "hhea", "maxp", "post"]
            .iter()
            .all(|table| tables.contains_key(*table));
        if version == "OTTO" && (!is_composite || is_cff_file && is_cid) || !has_tables {
            return Ok(TrueType {
                cff_encoding: Some(cff::read(program.data, matrix)?.encoding),
                is_windows: false,
            });
        }
    } else if !tables.contains_key("loca") {
        return Err(Error::format("Required \"loca\" table is not found"));
    }
    check(data, &tables)?;
    let names = tables.get("name").map(|table| names(data, *table));
    Ok(TrueType {
        cff_encoding: None,
        is_windows: names
            .is_some_and(|names| !names.is_empty() && names.iter().all(|name| name.is_windows)),
    })
}

fn check(data: &[u8], tables: &Tables) -> Res<()> {
    let missing = |name: &str| Error::format(format!("Required \"{name}\" table is not found"));
    let table = |name: &str| tables.get(name).ok_or_else(|| missing(name));
    let maxp = table("maxp")?;
    let mut reader = Bytes::new(data);
    reader.pos = maxp.offset;
    let version = reader.int32();
    let glyphs = reader.uint16();
    if version != 0x10000 && version != 0x5000 && maxp.length != 6 && maxp.length < 32 {
        return Err(Error::format("\"maxp\" table has a wrong version number"));
    }
    let head = table("head")?.data;
    table("hhea")?;
    table("hmtx")?;
    if head.len() < 4 {
        return Err(Error::other("Offset is outside the bounds of the DataView"));
    }
    let Some(loca) = tables.get("loca").filter(|_| !tables.contains_key("CFF ")) else {
        return Ok(());
    };
    if glyphs == 0 {
        return Err(Error::other("Missing glyph locations"));
    }
    let format = i32::from(head.get(50).copied().unwrap_or(0)) << 8
        | i32::from(head.get(51).copied().unwrap_or(0));
    let entries = glyphs as usize + 1;
    let wanted = entries * if format == 0 { 2 } else { 4 };
    let next = tables
        .values()
        .map(|table| table.offset)
        .filter(|offset| *offset > loca.offset)
        .min();
    let has_room = next.is_some_and(|next| loca.offset + wanted < next);
    let length = if has_room { wanted } else { loca.length };
    if format > 1 && length != entries * 2 && length != entries * 4 {
        return Err(Error::format("Could not fix indexToLocFormat"));
    }
    Ok(())
}

/// The font of a collection that has the wanted name, or a part of it.
fn collection<'a>(data: &'a [u8], name: &str) -> Res<(String, Tables<'a>)> {
    let mut reader = Bytes::new(data);
    reader.pos = 4;
    let version = reader.uint16();
    reader.pos += 2;
    if version != 1 && version != 2 {
        return Err(Error::format(format!(
            "Invalid TrueType Collection majorVersion: {version}."
        )));
    }
    let count = reader.int32() as u32;
    let mut fallback = None;
    for _ in 0..count {
        if reader.pos >= data.len() {
            break;
        }
        let offset = reader.int32() as u32 as usize;
        let (version, tables) = font(data, offset);
        let table = tables.get("name").ok_or_else(|| {
            Error::format("TrueType Collection font must contain a \"name\" table.")
        })?;
        for known in names(data, *table) {
            let known: String = known
                .text
                .chars()
                .filter(|c| !cheapkb_logic::js::is_whitespace(*c))
                .collect();
            if known.is_empty() {
                continue;
            }
            if known == name {
                return Ok((version, tables));
            }
            if name.contains('+') && name.split('+').any(|part| part == known) {
                fallback = Some((version.clone(), tables.clone()));
            }
        }
    }
    fallback.ok_or_else(|| {
        Error::format(format!(
            "TrueType Collection does not contain \"{name}\" font."
        ))
    })
}

fn font(data: &[u8], offset: usize) -> (String, Tables<'_>) {
    let mut reader = Bytes::new(data);
    reader.pos = offset.min(data.len());
    let version = latin1(reader.take(4));
    let count = reader.uint16();
    reader.pos += 6;
    let mut tables = Tables::new();
    for _ in 0..count {
        let tag = latin1(reader.take(4));
        reader.int32();
        let offset = reader.int32() as u32 as usize;
        let length = reader.int32() as u32 as usize;
        if length > 0 && TABLES.contains(&tag.as_str()) {
            let start = offset.min(data.len());
            let end = data.len().min(start + length);
            let data = &data[start..end];
            tables.insert(
                tag,
                Table {
                    data,
                    length,
                    offset,
                },
            );
        }
        if reader.pos >= data.len() {
            break;
        }
    }
    (version, tables)
}

/// The Macintosh and Windows records, with the text of each.
fn names(data: &[u8], table: Table) -> Vec<Name> {
    let mut names = Vec::new();
    let mut reader = Bytes::new(data);
    reader.pos = table.offset;
    let end = table.offset + table.length;
    if reader.uint16() != 0 || table.length < 6 {
        return names;
    }
    let count = reader.uint16();
    let strings = reader.uint16().max(0) as usize;
    for _ in 0..count {
        if reader.pos + 12 > end || reader.pos >= data.len() {
            break;
        }
        let field: [i32; 6] = std::array::from_fn(|_| reader.uint16());
        let is_windows = field[..3] == [3, 1, 0x409];
        if !is_windows && field[..3] != [1, 0, 0] {
            continue;
        }
        let start = table.offset + strings + field[5].max(0) as usize;
        let stop = start + field[4].max(0) as usize;
        let bytes = if stop > end {
            &[]
        } else {
            data.get(start..stop).unwrap_or_default()
        };
        let text = if is_windows {
            let units: Vec<u16> = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16_lossy(&units)
        } else {
            latin1(bytes)
        };
        names.push(Name { is_windows, text });
    }
    names
}

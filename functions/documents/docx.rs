use std::collections::HashMap;

use cheapkb_logic::js;
use flate2::{Decompress, FlushDecompress, Status};

use crate::xml::{self, Document};
use crate::{ContentError, number};

const CENTRAL_HEADER: u32 = 0x0201_4b50;
const DATA_DESCRIPTOR: u32 = 0x0807_4b50;
const LOCAL_HEADER: u32 = 0x0403_4b50;
// Word files hold a few dozen parts, so a zip that lists many more is not one.
const MAX_ENTRIES: usize = 10_000;
// Word tables have at most 63 columns, so wider spans and tables are cut there.
const MAX_COLUMNS: usize = 63;
const MAX_XML_MEGABYTES: usize = 10;
const PARTS: [&str; 3] = ["word/comments.xml", "word/document.xml", "word/styles.xml"];
// Deleted and moved-away text, field codes and the fallback copy of text boxes are not content.
const SKIPPED_TAGS: [&str; 7] = [
    "mc:Fallback",
    "w:del",
    "w:delText",
    "w:instrText",
    "w:moveFrom",
    "w:pPr",
    "w:rPr",
];

struct Context {
    comments: HashMap<String, String>,
    heading_levels: HashMap<String, usize>,
}

/// A zip entry's stored bytes, and where its header and the next entry's scan start.
struct Entry<'a> {
    name: &'a [u8],
    compression: u16,
    data: &'a [u8],
    is_truncated: bool,
    end: usize,
}

/// Converts a Word file to Markdown, with comments as [Comment: ...] and colors as
/// [Highlight color: ...] or [Shading #hex: ...]. Only the body, comments and styles are unzipped.
pub fn to_markdown(bytes: &[u8]) -> Result<String, ContentError> {
    let [comments_xml, document_xml, styles_xml] = unzip_parts(bytes)?;
    if document_xml.is_empty() {
        return Err(unreadable("no document body"));
    }
    let mut context = Context {
        comments: HashMap::new(),
        heading_levels: HashMap::new(),
    };

    let comments = parse(&comments_xml)?;
    for comment in comments.find_all(Document::ROOT, "w:comment") {
        let text = inline_text(&comments, comment, &mut context, "");
        let id = comments.attribute(Some(comment), "w:id").to_owned();
        context
            .comments
            .insert(id, js::trim(&collapse_spaces(&text)).to_owned());
    }
    // Style ids are localized, but built-in style names stay English.
    let styles = parse(&styles_xml)?;
    for style in styles.find_all(Document::ROOT, "w:style") {
        let name = styles
            .attribute(styles.child(Some(style), "w:name"), "w:val")
            .to_lowercase();
        let level = match name.strip_prefix("heading ").map(str::as_bytes) {
            Some([digit @ b'1'..=b'9']) => usize::from(digit - b'0').min(6),
            _ if name == "title" => 1,
            _ => continue,
        };
        let id = styles.attribute(Some(style), "w:styleId").to_owned();
        context.heading_levels.insert(id, level);
    }

    let document = parse(&document_xml)?;
    let mut blocks = Vec::new();
    if let Some(body) = document.find_all(Document::ROOT, "w:body").first() {
        push_blocks(&document, *body, &mut context, &mut blocks);
    }

    Ok(blocks.join("\n\n"))
}

/// Names the color of a run's or cell's properties, such as "Highlight dark yellow" or "Shading #C5E0B3".
/// Highlight is drawn over shading, so it wins; the exact shade is kept since each one can be a code.
fn color_mark(document: &Document, properties: Option<usize>) -> String {
    let highlight = document.attribute(document.child(properties, "w:highlight"), "w:val");
    if !highlight.is_empty() && highlight != "none" {
        let mut words = String::new();
        for c in highlight.chars() {
            if c.is_ascii_uppercase() {
                words.push(' ');
            }
            words.push(c);
        }
        return format!("Highlight {}", words.to_lowercase());
    }
    let fill = document
        .attribute(document.child(properties, "w:shd"), "w:fill")
        .to_uppercase();
    let is_color = fill.len() == 6 && fill.bytes().all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'F'));

    if is_color && fill != "FFFFFF" {
        format!("Shading #{fill}")
    } else {
        String::new()
    }
}

/// JavaScript's `text.replace(/\s+/g, " ")`.
fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        let is_space = js::is_whitespace(c);
        if !is_space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = is_space;
    }

    out
}

/// Finds the next local file header at or after `from` and the data it owns. Parts are found by scanning,
/// not through the zip's index, so a cut-off file still yields the parts before the cut.
fn find_entry(bytes: &[u8], from: usize) -> Option<Entry<'_>> {
    let start = find_signature(bytes, from, &[LOCAL_HEADER])?;
    let u16_at = |at: usize| u16::from_le_bytes([bytes[at], bytes[at + 1]]);
    let name_end = start
        + 30
        + usize::from(*bytes.get(start + 26)?)
        + (usize::from(*bytes.get(start + 27)?) << 8);
    let extra_length =
        usize::from(*bytes.get(start + 28)?) + (usize::from(*bytes.get(start + 29)?) << 8);
    let data_start = name_end + extra_length;
    if data_start >= bytes.len() {
        return None;
    }
    let (size, is_zip64) = stored_size(bytes, start, name_end, data_start);
    let entry = |data_end: usize, end: usize, is_truncated: bool| Entry {
        name: &bytes[start + 30..name_end],
        compression: u16_at(start + 8),
        data: &bytes[data_start..data_end.clamp(data_start, bytes.len())],
        is_truncated,
        end,
    };
    if u16_at(start + 6) & 8 == 0 {
        let end = data_start.saturating_add(size);
        return Some(entry(end, end, end > bytes.len()));
    }
    // The size follows the data in a descriptor, whose own signature is optional.
    let wide = if is_zip64 { 8 } else { 0 };
    let signatures = [DATA_DESCRIPTOR, LOCAL_HEADER, CENTRAL_HEADER];
    Some(match find_signature(bytes, data_start, &signatures) {
        None => entry(bytes.len(), bytes.len(), true),
        Some(at) if word(bytes, at) == DATA_DESCRIPTOR => entry(at, at + 12 + wide, false),
        Some(at) => entry(at.saturating_sub(12 + wide), at, false),
    })
}

fn find_signature(bytes: &[u8], from: usize, signatures: &[u32]) -> Option<usize> {
    (from..bytes.len().saturating_sub(4))
        .find(|at| bytes[*at] == b'P' && signatures.contains(&word(bytes, *at)))
}

/// Inflates or copies a part's data, up to one byte past `limit`.
fn inflate(entry: &Entry, limit: usize) -> Result<Vec<u8>, ContentError> {
    if entry.data.is_empty() || entry.compression == 0 {
        return Ok(entry.data[..entry.data.len().min(limit + 1)].to_vec());
    }
    if entry.compression != 8 {
        return Err(unreadable(&format!(
            "unknown compression type {}",
            entry.compression
        )));
    }
    let mut out = Vec::with_capacity(entry.data.len().saturating_mul(6).min(limit + 1));
    let mut inflater = Decompress::new(false);
    loop {
        if out.len() == out.capacity() {
            out.reserve((out.len() / 2).max(4096));
        }
        let read = inflater.total_in() as usize;
        let length = out.len();
        let status = inflater
            .decompress_vec(&entry.data[read..], &mut out, FlushDecompress::None)
            .map_err(|_| unreadable("invalid zip data"))?;
        if status == Status::StreamEnd || out.len() > limit {
            return Ok(out);
        }
        if inflater.total_in() as usize == read && out.len() == length {
            let is_cut = entry.is_truncated;
            return if is_cut {
                Ok(out)
            } else {
                Err(unreadable("unexpected EOF"))
            };
        }
    }
}

/// Joins the text of Word runs, with tabs, line breaks and comments in place. Neighboring runs of one
/// highlight or shade become a single [Highlight color: ...] or [Shading #hex: ...], since color can carry
/// a code. `around` is the color of the paragraph or cell, so runs of that color are not marked again.
fn inline_text(document: &Document, node: usize, context: &mut Context, around: &str) -> String {
    let mut text = String::new();
    let mut marked = String::new();
    let mut mark = String::new();
    for child in document.children(node) {
        let Some(tag) = document.tag(child) else {
            continue;
        };
        if SKIPPED_TAGS.contains(&tag) {
            continue;
        }
        let part = node_text(document, child, tag, context, around);
        // Runs without text, such as page break marks, keep a highlight open. So do bookmarks and
        // proofing marks between runs.
        if part.is_empty() {
            continue;
        }
        if tag != "w:r" {
            text += &mark_color(&marked, &mark);
            text += &part;
            marked.clear();
            mark.clear();
            continue;
        }
        let color = color_mark(document, document.child(Some(child), "w:rPr"));
        let run_mark = if color == around {
            String::new()
        } else {
            color
        };
        if run_mark != mark {
            text += &mark_color(&marked, &mark);
            marked.clear();
            mark = run_mark;
        }
        if mark.is_empty() {
            text += &part;
        } else {
            marked += &part;
        }
    }
    text += &mark_color(&marked, &mark);

    text
}

/// Wraps colored text as [mark: ...], such as [Highlight yellow: ...], keeping its outer spaces outside.
fn mark_color(text: &str, mark: &str) -> String {
    let body = js::trim(text);
    if mark.is_empty() || body.is_empty() {
        return text.to_owned();
    }
    let start = text.len() - text.trim_start_matches(js::is_whitespace).len();

    format!(
        "{}[{mark}: {body}]{}",
        &text[..start],
        &text[start + body.len()..]
    )
}

/// The text of a paragraph or cell, marked once with its own highlight or shade, since that colors all of it.
fn marked_text(
    document: &Document,
    node: usize,
    properties: &str,
    context: &mut Context,
    around: &str,
) -> String {
    let color = color_mark(document, document.child(Some(node), properties));
    let mark = if color.is_empty() { around } else { &color };
    let text = inline_text(document, node, context, mark);

    mark_color(&text, if mark == around { "" } else { mark })
}

/// The text of one Word element: run text, a tab, a break, a comment or nested content.
fn node_text(
    document: &Document,
    node: usize,
    tag: &str,
    context: &mut Context,
    around: &str,
) -> String {
    match tag {
        "w:t" => document
            .children(node)
            .map(|child| document.text(child))
            .collect(),
        "w:tab" => "\t".into(),
        "w:noBreakHyphen" => "-".into(),
        "w:br" | "w:cr" => "\n".into(),
        // Word references each comment once, so a repeated reference cannot copy its text again.
        "w:commentReference" => context
            .comments
            .remove(document.attribute(Some(node), "w:id"))
            .filter(|comment| !comment.is_empty())
            .map_or_else(String::new, |comment| format!(" [Comment: {comment}]")),
        // Paragraphs inside text boxes and table cells sit on their own lines.
        "w:p" => format!(
            "\n{}\n",
            marked_text(document, node, "w:pPr", context, around)
        ),
        _ => inline_text(document, node, context, around),
    }
}

/// One Word paragraph as Markdown: a heading by its style, a list item when numbered, else text.
/// Only the current properties count, not the old copy Word keeps for a tracked change.
fn paragraph_markdown(document: &Document, paragraph: usize, context: &mut Context) -> String {
    let marked = marked_text(document, paragraph, "w:pPr", context, "");
    let text = js::trim(&marked);
    if text.is_empty() {
        return String::new();
    }
    let properties = document.child(Some(paragraph), "w:pPr");
    let style = document.attribute(document.child(properties, "w:pStyle"), "w:val");
    if let Some(level) = context.heading_levels.get(style) {
        return format!("{} {}", "#".repeat(*level), collapse_spaces(text));
    }
    let numbering = document.child(properties, "w:numPr");
    // Numbering id 0 turns off a list inherited from the style.
    if numbering.is_some()
        && document.attribute(document.child(numbering, "w:numId"), "w:val") != "0"
    {
        // Word has list levels 0 to 8. The cast turns NaN into 0.
        let level = document.attribute(document.child(numbering, "w:ilvl"), "w:val");
        let depth = number::number(level).clamp(0.0, 8.0) as usize;
        return format!("{}- {text}", "  ".repeat(depth));
    }

    text.to_owned()
}

fn parse(xml: &str) -> Result<Document<'_>, ContentError> {
    xml::parse(xml).map_err(|message| unreadable(&message))
}

/// Turns body-level Word elements into Markdown blocks: paragraphs, headings, list items and tables.
fn push_blocks(document: &Document, node: usize, context: &mut Context, blocks: &mut Vec<String>) {
    for child in document.children(node) {
        let block = match document.tag(child) {
            Some(tag) if SKIPPED_TAGS.contains(&tag) => continue,
            Some("w:p") => paragraph_markdown(document, child, context),
            Some("w:tbl") => table_markdown(document, child, context),
            // Content controls and custom XML wrap ordinary paragraphs and tables.
            _ => {
                push_blocks(document, child, context, blocks);
                continue;
            }
        };
        if !block.is_empty() {
            blocks.push(block);
        }
    }
}

/// The compressed size of an entry, from its zip64 field when the header has no room for it.
fn stored_size(bytes: &[u8], start: usize, extra: usize, data_start: usize) -> (usize, bool) {
    let size = word(bytes, start + 18);
    let is_wide = [size, word(bytes, start + 22)].map(|size| size == u32::MAX);
    let mut at = extra;
    while is_wide.contains(&true) && at + 4 < data_start {
        let field = word(bytes, at);
        if field & 0xffff == 1 {
            let at = at + 4 + if is_wide[1] { 8 } else { 0 };
            let wide = bytes.get(at..at + 8).map_or(0, |size| {
                usize::try_from(u64::from_le_bytes(size.try_into().unwrap())).unwrap_or(usize::MAX)
            });
            return (if is_wide[0] { wide } else { size as usize }, true);
        }
        at += 4 + (field >> 16) as usize;
    }

    (size as usize, false)
}

/// One Word table as a Markdown table whose first row is the header.
fn table_markdown(document: &Document, table: usize, context: &mut Context) -> String {
    let mut rows = Vec::new();
    // Rows and cells deleted as tracked changes are left out, as with deleted text.
    for row in document.find_all(table, "w:tr") {
        if document
            .child(document.child(Some(row), "w:trPr"), "w:del")
            .is_some()
        {
            continue;
        }
        let mut cells = Vec::new();
        let mut kept = document.find_all(row, "w:tc");
        kept.retain(|cell| {
            document
                .child(document.child(Some(*cell), "w:tcPr"), "w:cellDel")
                .is_none()
        });
        for cell in kept.into_iter().take(MAX_COLUMNS) {
            // A shaded cell, such as a code in a legend, carries its shade like coded text does.
            let text = marked_text(document, cell, "w:tcPr", context, "");
            cells.push(
                js::trim(&collapse_spaces(&text))
                    .replace('\\', "\\\\")
                    .replace('|', "\\|"),
            );
            // A merged cell keeps its columns, so later cells stay under their headers.
            let properties = document.child(Some(cell), "w:tcPr");
            let span = document.attribute(document.child(properties, "w:gridSpan"), "w:val");
            let extra = (number::number(span).trunc() - 1.0).clamp(0.0, (MAX_COLUMNS - 1) as f64);
            cells.resize(cells.len() + extra as usize, String::new());
        }
        cells.truncate(MAX_COLUMNS);
        rows.push(cells);
    }
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    if width == 0 {
        return String::new();
    }
    // GitHub Markdown fills short rows with empty cells, so only the header is padded.
    rows[0].resize(width, String::new());
    rows.insert(1, vec!["---".into(); width]);
    let lines: Vec<String> = rows
        .iter()
        .map(|cells| format!("| {} |", cells.join(" | ")))
        .collect();

    lines.join("\n")
}

fn unreadable(reason: &str) -> ContentError {
    ContentError(format!("Could not read Word document: {reason}"))
}

/// Unzips the parts the converter reads, in the order of `PARTS`. Bytes are counted as they come out,
/// since a zip can state any size for a part.
fn unzip_parts(bytes: &[u8]) -> Result<[String; 3], ContentError> {
    let limit = MAX_XML_MEGABYTES * 1024 * 1024;
    let mut parts = [const { String::new() }; 3];
    let mut total = 0;
    let mut entries = 0;
    let mut at = 0;
    while let Some(entry) = find_entry(bytes, at) {
        entries += 1;
        if entries > MAX_ENTRIES {
            return Err(ContentError(format!(
                "Word document has more than {MAX_ENTRIES} parts"
            )));
        }
        if let Some(part) = PARTS.iter().position(|part| part.as_bytes() == entry.name) {
            let xml = inflate(&entry, limit - total)?;
            total += xml.len();
            if total > limit {
                return Err(ContentError(format!(
                    "Word document exceeds the {MAX_XML_MEGABYTES} MB text limit"
                )));
            }
            let xml = xml.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&xml);
            // XML reads every line break as "\n".
            parts[part] = String::from_utf8_lossy(xml)
                .replace("\r\n", "\n")
                .replace('\r', "\n");
        }
        if entry.is_truncated {
            return Err(unreadable("invalid zip data"));
        }
        at = entry.end;
    }

    Ok(parts)
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

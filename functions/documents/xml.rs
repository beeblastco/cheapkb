use std::borrow::Cow;
use std::collections::HashMap;

use regex_lite::Regex;

use cheapkb_logic::js;

use crate::number;

const ATTRIBUTES: [&str; 4] = ["w:fill", "w:id", "w:styleId", "w:val"];
const MAX_ENTITIES: usize = 1000;
const MAX_ENTITY_UNITS: usize = 10_000;
const MAX_ENTITY_REFERENCE_UNITS: usize = 32;
const MAX_EXPANDED_UNITS: usize = 100_000;
const MAX_NESTED_TAGS: usize = 100;
const NAMED_ENTITIES: [(&str, &str); 38] = [
    ("af", "؋"),
    ("amp", "&"),
    ("apos", "'"),
    ("birr", "ብር"),
    ("bull", "•"),
    ("cedil", "¸"),
    ("cent", "¢"),
    ("copy", "©"),
    ("curren", "¤"),
    ("deg", "°"),
    ("dollar", "$"),
    ("euro", "€"),
    ("fnof", "ƒ"),
    ("frac12", "½"),
    ("frac14", "¼"),
    ("frac34", "¾"),
    ("gt", ">"),
    ("hellip", "…"),
    ("inr", "₹"),
    ("laquo", "«"),
    ("ldquo", "“"),
    ("lsquo", "‘"),
    ("lt", "<"),
    ("mdash", "—"),
    ("nbsp", "\u{a0}"),
    ("ndash", "–"),
    ("para", "¶"),
    ("peso", "₱"),
    ("pound", "£"),
    ("quot", "\""),
    ("raquo", "»"),
    ("rdquo", "”"),
    ("reg", "®"),
    ("rsquo", "’"),
    ("rub", "₽"),
    ("sect", "§"),
    ("trade", "™"),
    ("won", "₩"),
];
const YEN: [&str; 2] = ["yen", "yuan"];
const RESERVED_NAMES: [&str; 3] = ["__proto__", "constructor", "prototype"];
const S: &str = r"[\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
// The is-unsafe rules for HTML and XML. {s} is JavaScript's \s, which regex-lite limits to ASCII.
const UNSAFE_PATTERNS: [&str; 29] = [
    r"(?i)<script(?:{s}|[>/])",
    r"(?i)</script(?:{s}|>)",
    r"(?i)j[\t\n\r ]*a[\t\n\r ]*v[\t\n\r ]*a[\t\n\r ]*s[\t\n\r ]*c[\t\n\r ]*r[\t\n\r ]*i[\t\n\r ]*p[\t\n\r ]*t[\t\n\r ]*:",
    r"(?i)vbscript[\t\n\r ]*:",
    r"(?i)data[\t\n\r ]*:[\t\n\r ]*text/html",
    r"(?i)data[\t\n\r ]*:[\t\n\r ]*application/xhtml",
    r"(?i)data[\t\n\r ]*:[\t\n\r ]*image/svg\+xml",
    r"(?i)\bon\w{1,30}{s}*=",
    r"(?i)(?:&#x0*3c;?|&#0*60;?|&lt;){s}*script",
    r"(?i)(?:&#x0*6a;?|&#0*106;?){s}*(?:&#x0*61;?|a)(?s:.){0,80}script{s}*:",
    r"(?i)style(?s:.){0,20}expression{s}*\(",
    r"(?i)<(?:object|embed)(?:{s}|[>/])",
    r"(?i)<base(?:{s}|>)",
    r"(?i)<meta(?s:.){0,40}http-equiv(?s:.){0,20}refresh",
    r"(?i)srcdoc{s}*=",
    r"(?i)<iframe(?:{s}|[>/])",
    r"(?i)<form(?:{s}|[>/])",
    r"(?i)<!\[CDATA\[",
    r"\]\]>",
    r"(?i)<\?(?:xml[\- ]|php|asp)",
    r"(?i)<!DOCTYPE(?:{s}|\[|$)",
    r#"(?i)\bSYSTEM{s}+["']"#,
    r#"(?i)\bPUBLIC{s}+["']"#,
    r"(?i)<!ENTITY(?:{s}|%)",
    r"(?:&\w{1,20};){3,}",
    r"(?i)\bxmlns(?::\w{1,40})?{s}*=",
    r"<!--",
    r"-->",
    r"\?>",
];

/// A parsed XML file. Elements and texts sit in one list, linked by index, and node 0 is the document.
pub struct Document<'a> {
    nodes: Vec<Node<'a>>,
    attributes: Vec<(&'static str, Cow<'a, str>)>,
}

#[derive(Default)]
struct Node<'a> {
    /// The tag, or None for a text node.
    tag: Option<&'a str>,
    text: Cow<'a, str>,
    attributes: std::ops::Range<usize>,
    first_child: usize,
    last_child: usize,
    next: usize,
}

struct Entities {
    named: HashMap<String, String>,
    expanded_units: usize,
}

struct Tag<'a> {
    name: &'a str,
    /// The text after the name, or None when no white space follows it.
    attributes: Option<&'a str>,
    /// Where the closing ">" or "?>" starts.
    end: usize,
}

impl<'a> Document<'a> {
    pub const ROOT: usize = 0;

    /// Reads one attribute, or "" when it is missing. A repeated attribute keeps its last value.
    pub fn attribute(&self, node: Option<usize>, name: &str) -> &str {
        node.and_then(|node| {
            let attributes = &self.attributes[self.nodes[node].attributes.clone()];
            attributes.iter().rev().find(|(known, _)| *known == name)
        })
        .map_or("", |(_, value)| value)
    }

    /// Returns the first direct child element with the tag.
    pub fn child(&self, node: Option<usize>, tag: &str) -> Option<usize> {
        self.children(node?)
            .find(|child| self.tag(*child) == Some(tag))
    }

    pub fn children(&self, node: usize) -> impl Iterator<Item = usize> + '_ {
        let link = |index: usize| (index > 0).then_some(index);

        std::iter::successors(link(self.nodes[node].first_child), move |child| {
            link(self.nodes[*child].next)
        })
    }

    /// Finds every element with the tag under a node, without looking inside a match.
    pub fn find_all(&self, node: usize, tag: &str) -> Vec<usize> {
        let mut found = Vec::new();
        for child in self.children(node) {
            if self.tag(child) == Some(tag) {
                found.push(child);
            } else {
                found.extend(self.find_all(child, tag));
            }
        }

        found
    }

    /// The tag of an element, or None for text.
    pub fn tag(&self, node: usize) -> Option<&'a str> {
        self.nodes[node].tag
    }

    /// The text of a text node, "" for an element.
    pub fn text(&self, node: usize) -> &str {
        &self.nodes[node].text
    }

    fn add(&mut self, parent: usize, node: Node<'a>) -> usize {
        let index = self.nodes.len();
        self.nodes.push(node);
        let last = self.nodes[parent].last_child;
        if last == 0 {
            self.nodes[parent].first_child = index;
        } else {
            self.nodes[last].next = index;
        }
        self.nodes[parent].last_child = index;

        index
    }

    fn add_text(
        &mut self,
        parent: usize,
        text: &mut Cow<'a, str>,
        entities: &mut Entities,
    ) -> Result<(), String> {
        let text = entities.decode(std::mem::take(text))?;
        if !text.is_empty() {
            self.add(
                parent,
                Node {
                    text,
                    ..Node::default()
                },
            );
        }

        Ok(())
    }

    /// Keeps the attributes the Word converter reads. A name without a quoted value is skipped.
    fn read_attributes(
        &mut self,
        source: &'a str,
        entities: &mut Entities,
    ) -> Result<std::ops::Range<usize>, String> {
        let first = self.attributes.len();
        let mut rest = source;
        loop {
            rest = rest.trim_start_matches(|c| c == '=' || js::is_whitespace(c));
            if rest.is_empty() {
                return Ok(first..self.attributes.len());
            }
            let end = rest
                .find(|c| c == '=' || js::is_whitespace(c))
                .unwrap_or(rest.len());
            let (name, after) = rest.split_at(end);
            rest = after;
            let Some(value) = after
                .trim_start_matches(js::is_whitespace)
                .strip_prefix('=')
            else {
                continue;
            };
            let value = value.trim_start_matches(js::is_whitespace);
            let Some(quote) = value.chars().next().filter(|c| matches!(c, '"' | '\'')) else {
                continue;
            };
            let Some((value, after)) = value[1..].split_once(quote) else {
                continue;
            };
            rest = after;
            let value = entities.decode(Cow::Borrowed(value))?;
            if let Some(known) = ATTRIBUTES.iter().find(|known| **known == name) {
                self.attributes.push((known, value));
            }
        }
    }
}

impl Entities {
    /// Replaces named and numeric references. Unknown ones stay as they are.
    fn decode<'a>(&mut self, text: Cow<'a, str>) -> Result<Cow<'a, str>, String> {
        if !text.contains('&') {
            return Ok(text);
        }
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_ref();
        while let Some(at) = rest.find('&') {
            out.push_str(&rest[..at]);
            rest = &rest[at..];
            let reference = reference_name(&rest[1..]);
            let Some((name, value)) = reference.and_then(|name| Some((name, self.resolve(name)?)))
            else {
                out.push('&');
                rest = &rest[1..];
                continue;
            };
            let grown = js::len(&value).saturating_sub(js::len(name) + 2);
            self.expanded_units += grown;
            if grown > 0 && self.expanded_units > MAX_EXPANDED_UNITS {
                return Err(format!(
                    "[EntityReplacer] Expanded content length limit exceeded: {} > {MAX_EXPANDED_UNITS}",
                    self.expanded_units
                ));
            }
            out.push_str(&value);
            rest = &rest[name.len() + 2..];
        }
        out.push_str(rest);

        Ok(Cow::Owned(out))
    }

    fn resolve(&self, name: &str) -> Option<Cow<'static, str>> {
        if let Some(number) = name.strip_prefix('#') {
            return numeric_reference(number);
        }
        if let Some(value) = self.named.get(name) {
            return Some(Cow::Owned(value.clone()));
        }
        if YEN.contains(&name) {
            return Some(Cow::Borrowed("¥"));
        }

        NAMED_ENTITIES
            .iter()
            .find(|(known, _)| *known == name)
            .map(|(_, value)| Cow::Borrowed(*value))
    }
}

/// Parses XML as leniently as fast-xml-parser 5 does today: closing tags are not matched by name, and
/// open tags at the end are fine. The errors carry the same text, since they reach the user.
pub fn parse(xml: &str) -> Result<Document<'_>, String> {
    let mut document = Document {
        nodes: vec![Node::default()],
        attributes: Vec::new(),
    };
    let mut entities = Entities {
        named: HashMap::new(),
        expanded_units: 0,
    };
    let mut open = Vec::new();
    let mut current = Document::ROOT;
    let mut text: Cow<'_, str> = Cow::Borrowed("");
    let mut has_doctype = false;
    let mut at = 0;
    while at < xml.len() {
        let rest = &xml[at..];
        let Some(tag_start) = rest.find('<') else {
            break;
        };
        if tag_start > 0 {
            if text.is_empty() {
                text = Cow::Borrowed(&rest[..tag_start]);
            } else {
                text.to_mut().push_str(&rest[..tag_start]);
            }
            at += tag_start;
            continue;
        }
        if rest.starts_with("</") {
            let end = rest.find('>').ok_or("Closing Tag is not closed.")?;
            check_name(js::trim(&rest[2..end]))?;
            document.add_text(current, &mut text, &mut entities)?;
            current = open.pop().unwrap_or(Document::ROOT);
            at += end + 1;
        } else if rest.starts_with("<?") {
            let tag = read_tag(xml, at, "?>").ok_or("Pi Tag is not closed.")?;
            document.add_text(current, &mut text, &mut entities)?;
            document.read_attributes(tag.attributes.unwrap_or(""), &mut entities)?;
            document.add(
                current,
                Node {
                    tag: Some(tag.name),
                    ..Node::default()
                },
            );
            at = tag.end + 2;
        } else if let Some(comment) = rest.strip_prefix("<!--") {
            at += 4 + comment.find("-->").ok_or("Comment is not closed.")? + 3;
        } else if rest.starts_with("<!D") {
            if has_doctype {
                return Err("Multiple DOCTYPE declarations found.".into());
            }
            has_doctype = true;
            entities.expanded_units = 0;
            at = read_doctype(xml, at, &mut entities.named)? + 1;
        } else if rest.starts_with("<![") {
            let end = rest.find("]]>").ok_or("CDATA is not closed.")?;
            document.add_text(current, &mut text, &mut entities)?;
            let text = Cow::Borrowed(rest.get(9..end).unwrap_or(""));
            document.add(
                current,
                Node {
                    text,
                    ..Node::default()
                },
            );
            at += end + 3;
        } else {
            let tag = read_tag(xml, at, ">").ok_or_else(|| unclosed_tag(xml, at))?;
            if tag.name == "#text" {
                return Err("Invalid tag name: #text".into());
            }
            check_name(tag.name)?;
            // Text around the outermost element is not content.
            if current == Document::ROOT {
                text = Cow::Borrowed("");
            } else {
                document.add_text(current, &mut text, &mut entities)?;
            }
            let self_closing = tag.attributes.unwrap_or(tag.name).ends_with('/');
            let (name, attributes) = match tag.name.strip_suffix('/') {
                Some(name) if self_closing => (name, ""),
                _ => {
                    let attributes = tag.attributes.unwrap_or("");
                    (tag.name, attributes.strip_suffix('/').unwrap_or(attributes))
                }
            };
            let attributes = document.read_attributes(attributes, &mut entities)?;
            if self_closing {
                check_name(name)?;
            } else if open.len() > MAX_NESTED_TAGS {
                return Err("Maximum nested tags exceeded".into());
            }
            let node = document.add(
                current,
                Node {
                    tag: Some(name),
                    attributes,
                    ..Node::default()
                },
            );
            if !self_closing {
                open.push(current);
                current = node;
            }
            at = tag.end + 1;
        }
    }

    Ok(document)
}

fn check_name(name: &str) -> Result<(), String> {
    if RESERVED_NAMES.contains(&name) {
        return Err(format!(
            "[SECURITY] Invalid name: \"{name}\" is a reserved JavaScript keyword that could cause prototype pollution"
        ));
    }

    Ok(())
}

fn check_xml_name(name: &str) -> Result<(), String> {
    if is_xml_name(name) {
        Ok(())
    } else {
        Err(format!("Invalid entity name {name}"))
    }
}

/// Decodes the references is-unsafe decodes before it checks a value for markup.
fn decode_for_check(value: &str) -> String {
    let references = Regex::new(
        r"&(?:#[xX]0*([0-9a-fA-F]{1,6});?|#0*([0-9]{1,7});?|([a-zA-Z][a-zA-Z0-9]{1,15});)",
    )
    .expect("the pattern is valid");

    references
        .replace_all(value, |found: &regex_lite::Captures| {
            let code = if let Some(hex) = found.get(1) {
                u32::from_str_radix(hex.as_str(), 16).ok()
            } else if let Some(decimal) = found.get(2) {
                decimal.as_str().parse().ok()
            } else {
                match &found[3] {
                    "colon" => Some(u32::from(':')),
                    "Tab" => Some(9),
                    "NewLine" => Some(10),
                    _ => None,
                }
            };
            code.and_then(char::from_u32)
                .map_or_else(|| found[0].to_owned(), String::from)
        })
        .into_owned()
}

/// Whether an entity's value holds markup. Such an entity is ignored, so its references stay as text.
fn is_unsafe(value: &str) -> bool {
    let decoded = decode_for_check(value);

    UNSAFE_PATTERNS.iter().any(|pattern| {
        let pattern = Regex::new(&pattern.replace("{s}", S)).expect("the pattern is valid");
        pattern.is_match(value) || pattern.is_match(&decoded)
    })
}

/// XML 1.0's QName: one optional colon between two names.
fn is_xml_name(name: &str) -> bool {
    let is_start = |c: char| {
        matches!(c, 'A'..='Z' | 'a'..='z' | '_' | '\u{c0}'..='\u{d6}' | '\u{d8}'..='\u{f6}'
            | '\u{f8}'..='\u{2ff}' | '\u{370}'..='\u{37d}' | '\u{37f}'..='\u{486}'
            | '\u{488}'..='\u{1fff}' | '\u{200c}'..='\u{200d}' | '\u{2070}'..='\u{218f}'
            | '\u{2c00}'..='\u{2fef}' | '\u{3001}'..='\u{d7ff}' | '\u{f900}'..='\u{fdcf}'
            | '\u{fdf0}'..='\u{fffd}')
    };
    let is_part = |c: char| {
        is_start(c)
            || matches!(c, '-' | '.' | '0'..='9' | '\u{b7}' | '\u{300}'..='\u{36f}'
                | '\u{203f}'..='\u{2040}')
    };
    let is_name = |name: &str| name.starts_with(is_start) && name.chars().all(is_part);

    match name.split_once(':') {
        Some((prefix, local)) => is_name(prefix) && is_name(local),
        None => is_name(name),
    }
}

/// The character of a numeric reference, "" for one XML forbids, or None when it is no number.
fn numeric_reference(number: &str) -> Option<Cow<'static, str>> {
    let (digits, radix) = match number.strip_prefix(['x', 'X']) {
        Some(hex) => (hex, 16),
        None => (number, 10),
    };
    let code = number::parse_int(digits, radix)?;
    if !(0.0..=1_114_111.0).contains(&code) {
        return None;
    }
    let code = code as u32;

    Some(match char::from_u32(code) {
        Some(c) if code >= 0x20 || matches!(c, '\t' | '\n' | '\r') => Cow::Owned(c.to_string()),
        _ => Cow::Borrowed(""),
    })
}

/// Reads a DOCTYPE for its internal entities and returns where its last ">" is.
fn read_doctype(
    xml: &str,
    start: usize,
    named: &mut HashMap<String, String>,
) -> Result<usize, String> {
    if !xml[start..].starts_with("<!DOCTYPE") {
        return Err("Invalid Tag instead of DOCTYPE".into());
    }
    let bytes = xml.as_bytes();
    let mut declared: Vec<(&str, &str)> = Vec::new();
    let mut depth = 1;
    let mut has_body = false;
    let mut in_comment = false;
    let mut quote = None;
    let mut at = start + 9;
    while at < bytes.len() {
        let byte = bytes[at];
        if quote.is_some() {
            if quote == Some(byte) {
                quote = None;
            }
        } else if !has_body && !in_comment && matches!(byte, b'"' | b'\'') {
            quote = Some(byte);
        } else if byte == b'<' && !in_comment {
            let rest = &xml[at + 1..];
            if has_body && rest.starts_with("!ENTITY") {
                let (name, value, end) = read_entity(xml, at + 8)?;
                at = end;
                if !value.contains('&') {
                    if declared.len() >= MAX_ENTITIES {
                        return Err(format!(
                            "Entity count ({}) exceeds maximum allowed ({MAX_ENTITIES})",
                            declared.len() + 1
                        ));
                    }
                    declared.push((name, value));
                }
            } else if has_body && rest.starts_with("!ELEMENT") {
                at = read_element(xml, at + 9)?;
            } else if has_body && rest.starts_with("!ATTLIST") {
                at += 8;
            } else if has_body && rest.starts_with("!NOTATION") {
                at = read_notation(xml, at + 10)?;
            } else if rest.starts_with("!--") {
                in_comment = true;
            } else {
                return Err("Invalid DOCTYPE".into());
            }
            depth += 1;
        } else if byte == b'>' {
            if !in_comment || bytes[..at].ends_with(b"--") {
                in_comment = false;
                depth -= 1;
            }
            if depth == 0 {
                break;
            }
        } else if byte == b'[' {
            has_body = true;
        }
        at += 1;
    }
    if quote.is_some() || depth != 0 {
        return Err("Unclosed DOCTYPE".into());
    }
    for (name, value) in declared {
        named.remove(name);
        if !is_unsafe(value) {
            named.insert(name.to_owned(), value.to_owned());
        }
    }

    Ok(at)
}

/// Skips an element declaration and returns the last position it covers.
fn read_element(xml: &str, start: usize) -> Result<usize, String> {
    let (name, at) = read_word(xml, skip_space(xml, start), "");
    if !is_xml_name(name) {
        return Err(format!("Invalid element name: \"{name}\""));
    }
    let at = skip_space(xml, at);
    let rest = &xml[at..];
    if rest.starts_with("EMPTY") {
        Ok(at + 4)
    } else if rest.starts_with("ANY") {
        Ok(at + 2)
    } else if rest.starts_with('(') {
        rest.find(')')
            .map(|end| at + end)
            .ok_or_else(|| "Unterminated content model".into())
    } else if rest.starts_with(['E', 'A']) {
        Ok(at)
    } else {
        Err(format!(
            "Invalid Element Expression, found \"{}\"",
            first_character(rest)
        ))
    }
}

/// Reads an internal entity's name and value, and the position of its closing quote.
fn read_entity(xml: &str, start: usize) -> Result<(&str, &str, usize), String> {
    let (name, at) = read_word(xml, skip_space(xml, start), "\"'");
    check_xml_name(name)?;
    let at = skip_space(xml, at);
    let rest = &xml[at..];
    if starts_with_keyword(rest, "SYSTEM") {
        return Err("External entities are not supported".into());
    }
    if rest.starts_with('%') {
        return Err("Parameter entities are not supported".into());
    }
    let (value, end) = read_quoted(xml, at, "entity")?;
    if js::len(value) > MAX_ENTITY_UNITS {
        return Err(format!(
            "Entity \"{name}\" size ({}) exceeds maximum allowed size ({MAX_ENTITY_UNITS})",
            js::len(value)
        ));
    }

    Ok((name, value, end - 1))
}

/// Skips a notation declaration and returns the last position it covers.
fn read_notation(xml: &str, start: usize) -> Result<usize, String> {
    let (name, at) = read_word(xml, skip_space(xml, start), "");
    check_xml_name(name)?;
    let at = skip_space(xml, at);
    let rest = &xml[at..];
    let is_public = starts_with_keyword(rest, "PUBLIC");
    if !is_public && !starts_with_keyword(rest, "SYSTEM") {
        let found = first_units(rest, 6);
        return Err(format!(
            "Expected SYSTEM or PUBLIC, found \"{}\"",
            found.to_uppercase()
        ));
    }
    let at = skip_space(xml, at + 6);
    if is_public {
        let (_, end) = read_quoted(xml, at, "publicIdentifier")?;
        let next = skip_space(xml, end);
        if xml[next..].starts_with(['"', '\'']) {
            return Ok(read_quoted(xml, next, "systemIdentifier")?.1 - 1);
        }
        return Ok(next - 1);
    }
    let (value, end) = read_quoted(xml, at, "systemIdentifier")?;
    if value.is_empty() {
        return Err("Missing mandatory system identifier for SYSTEM notation".into());
    }

    Ok(end - 1)
}

fn read_quoted<'a>(xml: &'a str, at: usize, kind: &str) -> Result<(&'a str, usize), String> {
    let rest = &xml[at..];
    if !rest.starts_with(['"', '\'']) {
        return Err(format!(
            "Expected quoted string, found \"{}\"",
            first_character(rest)
        ));
    }
    let length = rest[1..]
        .find(&rest[..1])
        .ok_or_else(|| format!("Unterminated {kind} value"))?;

    Ok((&rest[1..=length], at + length + 2))
}

/// Reads a tag's name and attributes up to `close`, which may also appear inside quotes.
fn read_tag<'a>(xml: &'a str, start: usize, close: &str) -> Option<Tag<'a>> {
    let bytes = xml.as_bytes();
    let mut at = start + 1;
    loop {
        match *bytes.get(at)? {
            quote @ (b'"' | b'\'') => {
                at += 1 + bytes[at + 1..].iter().position(|byte| *byte == quote)?;
            }
            _ if bytes[at..].starts_with(close.as_bytes()) => break,
            _ => {}
        }
        at += 1;
    }
    let content = &xml[start + 1..at];
    let (name, attributes) = match content.find(js::is_whitespace) {
        Some(space) => (
            &content[..space],
            Some(content[space..].trim_start_matches(js::is_whitespace)),
        ),
        None => (content, None),
    };

    Some(Tag {
        name,
        attributes,
        end: at,
    })
}

/// Reads up to white space or one of the stop characters, and returns where it ended.
fn read_word<'a>(xml: &'a str, at: usize, stops: &str) -> (&'a str, usize) {
    let rest = &xml[at..];
    let end = rest
        .find(|c| js::is_whitespace(c) || stops.contains(c))
        .unwrap_or(rest.len());

    (&rest[..end], at + end)
}

/// The name in a reference whose ";" comes within reach, given the text after its "&".
fn reference_name(text: &str) -> Option<&str> {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if c == ';' {
            return (at > 0).then(|| &text[..at]);
        }
        units += c.len_utf16();
        if units > MAX_ENTITY_REFERENCE_UNITS {
            return None;
        }
    }

    None
}

fn skip_space(xml: &str, at: usize) -> usize {
    xml.len() - xml[at..].trim_start_matches(js::is_whitespace).len()
}

/// Whether a text starts with a keyword in any case.
fn starts_with_keyword(text: &str, keyword: &str) -> bool {
    text.get(..keyword.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(keyword))
}

/// The first UTF-16 unit as JavaScript prints `text[0]`.
fn first_character(text: &str) -> String {
    if text.is_empty() {
        return "undefined".into();
    }

    first_units(text, 1)
}

/// JavaScript's `text.slice(0, count)`. Half of a surrogate pair becomes U+FFFD, as it does in UTF-8.
fn first_units(text: &str, count: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(count).collect();

    String::from_utf16_lossy(&units)
}

fn unclosed_tag(xml: &str, at: usize) -> String {
    let before: Vec<u16> = xml[..at].encode_utf16().collect();
    let position = before.len();
    let context: Vec<u16> = before[position.saturating_sub(50)..]
        .iter()
        .copied()
        .chain(xml[at..].encode_utf16().take(50))
        .collect();

    format!(
        "readTagExp returned undefined at position {position}. Context: \"{}\"",
        String::from_utf16_lossy(&context)
    )
}

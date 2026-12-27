use std::borrow::Cow;
use std::rc::Rc;

use super::bidi::reorder;
use super::document::Page;
use super::filter::MAX_UNPACKED;
use super::font::{Font, Glyph, IDENTITY};
use super::lexer::{Lexer, Source};
use super::object::{Dict, Error, Obj, Ref, Res};
use super::parser::{Parser, argument_count};
use super::unicode::{Category, normalize};
use super::xref::Xref;
use foldhash::{HashMap, HashMapExt, HashSet, HashSetExt};

const LINE_FEED: u16 = 10;
const MAX_ARGUMENTS: usize = 33;
/// About 20 MB of character maps, past which a new font takes the place of other pages' fonts.
const MAX_FONT_ENTRIES: usize = 500_000;
/// About 45 MB, the eight full fonts of two families in documents made by PHP libraries.
const MAX_KEPT_ENTRIES: usize = 1_200_000;
const MAX_INVALID_PATHS: usize = 10;
const SPACE: u16 = 0x20;
const START: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

// The spacing rules of pdf.js, each a share of the font size.
const NEGATIVE_SPACE: f64 = -0.2;
const NOT_A_SPACE: f64 = 0.03;
const SPACE_IN_FLOW_MAX: f64 = 0.6;
const SPACE_IN_FLOW_MIN: f64 = 0.102;
const TRACKING_SPACE: f64 = 0.102;
const VERTICAL_SHIFT: f64 = 0.25;

/// Reads the text of pages, keeping each font for the pages after it.
pub struct Extractor<'a> {
    xref: &'a Xref,
    max_length: usize,
    earlier_fonts: HashMap<FontKey, Rc<LoadedFont>>,
    page_fonts: HashMap<FontKey, Rc<LoadedFont>>,
    /// Forms that only draw, which no page has to read again.
    textless_forms: HashSet<Ref>,
    unpacked: usize,
    pub is_oversized: bool,
}

/// The layout of one content stream, and the text it has produced so far.
struct Layout<'a> {
    chunk: Chunk,
    current: Option<State>,
    items: usize,
    last_chars: [bool; 2],
    last_position: usize,
    may_show_text: bool,
    output: &'a mut Vec<u16>,
    view: [f64; 4],
}

/// The run of text being put together, with the measures of pdf.js's text item.
#[derive(Default)]
struct Chunk {
    advance_scale: f64,
    has_eol: bool,
    height: f64,
    is_started: bool,
    is_vertical: bool,
    negative_space: f64,
    not_a_space: f64,
    previous: Option<Matrix>,
    previous_rise: f64,
    space_max: f64,
    space_min: f64,
    text: Vec<u16>,
    total_height: f64,
    total_width: f64,
    tracking_space: f64,
    width: f64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum FontKey {
    Fallback,
    Dict(usize),
    Ref(Ref),
}

struct LoadedFont {
    cache: std::cell::RefCell<HashMap<(u32, bool), Glyph>>,
    /// Its address can be the font's key, so it lives as long as the font.
    _dict: Rc<Dict>,
    font: Font,
    matrix: Vec<f64>,
}

/// Reads operators with their arguments, and keeps the graphics state stack.
struct Operators<'a> {
    invalid_paths: usize,
    is_path: bool,
    left_over: Vec<Obj>,
    parser: Parser<'a>,
    stack: Vec<State>,
    state: State,
}

#[derive(Clone)]
struct State {
    char_spacing: f64,
    ctm: Matrix,
    font: Option<Rc<LoadedFont>>,
    font_name: Option<Rc<str>>,
    font_size: f64,
    leading: f64,
    line_matrix: Matrix,
    matrix: Matrix,
    rise: f64,
    scale: f64,
    word_spacing: f64,
}

type Matrix = [f64; 6];

impl<'a> Extractor<'a> {
    pub fn new(xref: &'a Xref, max_length: usize) -> Self {
        Self {
            xref,
            max_length,
            earlier_fonts: HashMap::new(),
            page_fonts: HashMap::new(),
            textless_forms: HashSet::new(),
            unpacked: 0,
            is_oversized: false,
        }
    }

    pub fn page_text(&mut self, page: &Page) -> Res<Vec<u16>> {
        let mut output = Vec::new();
        let seen: HashSet<Ref> = page.content_id.into_iter().collect();
        self.read(
            page.content.clone(),
            &page.resources,
            State::default(),
            page.view,
            &seen,
            &mut output,
        )?;
        Ok(output)
    }

    /// Keeps the fonts of earlier pages for the next one, unless they take too much memory.
    pub fn start_page(&mut self) {
        self.earlier_fonts.extend(self.page_fonts.drain());
        if entries(&self.earlier_fonts) > MAX_KEPT_ENTRIES {
            self.earlier_fonts.clear();
        }
    }

    /// Loads a font once, and gives a font without glyphs for one that cannot be read.
    fn font(&mut self, name: &str, font: Option<Obj>, resources: &Dict) -> Res<Rc<LoadedFont>> {
        let entry = match font.filter(Obj::truthy) {
            Some(font) => font,
            None => match self.xref.get(resources, "Font")? {
                Obj::Dict(fonts) => fonts.raw(name),
                other if other.truthy() => return Err(Error::other("Invalid font resources")),
                _ => Obj::Undefined,
            },
        };
        if let Obj::Ref(object) = entry
            && let Some(font) = self.kept_font(FontKey::Ref(object))
        {
            return Ok(font);
        }
        let dict = match self.xref.resolve(&entry) {
            Ok(Obj::Dict(dict)) => Some(dict),
            _ => None,
        };
        let key = match (&entry, &dict) {
            (Obj::Ref(object), _) => FontKey::Ref(*object),
            (_, Some(dict)) => FontKey::Dict(Rc::as_ptr(dict) as usize),
            _ => FontKey::Fallback,
        };
        if let Some(font) = self.kept_font(key) {
            return Ok(font);
        }
        // Makes room between fonts, and only from other pages, so no page reads a font twice.
        if !self.earlier_fonts.is_empty()
            && entries(&self.earlier_fonts) + entries(&self.page_fonts) > MAX_FONT_ENTRIES
        {
            self.earlier_fonts.clear();
        }
        let dict = dict.unwrap_or_else(|| Rc::new(fallback_font()));
        let mut font = Font::read(self.xref, &dict).unwrap_or_else(|_| Font::error());
        if let Some(char_procs) = font.char_procs.clone() {
            self.measure_glyphs(&mut font, &char_procs);
        }
        let loaded = Rc::new(LoadedFont {
            cache: std::cell::RefCell::default(),
            _dict: dict,
            matrix: font.matrix.clone().unwrap_or(IDENTITY.to_vec()),
            font,
        });
        self.page_fonts.insert(key, loaded.clone());
        Ok(loaded)
    }

    /// A font that was read before, which this page now uses too.
    fn kept_font(&mut self, key: FontKey) -> Option<Rc<LoadedFont>> {
        if let Some(font) = self.page_fonts.get(&key) {
            return Some(font.clone());
        }
        let font = self.earlier_fonts.remove(&key)?;
        self.page_fonts.insert(key, font.clone());
        Some(font)
    }

    /// Takes the bounds of a Type 3 font from its glyphs when it declares none that fit.
    fn measure_glyphs(&self, font: &mut Font, char_procs: &Dict) {
        let [left, bottom, right, top] = font.bbox.unwrap_or_default();
        let font_size = hypot(right - left, top - bottom);
        let mut bounds: Option<[f64; 4]> = None;
        for name in char_procs.map.keys() {
            let glyph = self
                .xref
                .get(char_procs, name)
                .and_then(|glyph| glyph_bounds(self.xref, &glyph, font_size));
            if let Ok(Some(glyph)) = glyph {
                let known = bounds.unwrap_or(glyph);
                bounds = Some(union(known, glyph));
            }
        }
        if bounds.is_some() {
            font.has_glyph_bounds = true;
            font.bbox = bounds;
        }
    }

    /// Reads a content stream, adding its text to the output. Returns the number of items added,
    /// and whether the stream could show text on another page, with other fonts and forms.
    fn read(
        &mut self,
        content: Source,
        resources: &Rc<Dict>,
        state: State,
        view: [f64; 4],
        seen: &HashSet<Ref>,
        output: &mut Vec<u16>,
    ) -> Res<(usize, bool)> {
        // Forms are read inside the page or form that draws them, so all their data is held at once.
        let size = content.end.saturating_sub(content.start);
        if self.unpacked + size > MAX_UNPACKED {
            self.is_oversized = true;
            return Ok((0, true));
        }
        let mut operators = Operators::new(self.xref, content, state)?;
        self.unpacked += size;
        let mut layout = Layout {
            chunk: Chunk::default(),
            current: None,
            items: 0,
            last_chars: [true; 2],
            last_position: 0,
            may_show_text: false,
            output,
            view,
        };
        // An error ends the stream and keeps the text before it.
        let result = self.read_operators(&mut operators, &mut layout, resources, seen);
        self.unpacked -= size;
        layout.flush();
        Ok((layout.items, layout.may_show_text || result.is_err()))
    }

    fn read_form(
        &mut self,
        form: &Obj,
        operators: &Operators,
        layout: &mut Layout,
        resources: &Rc<Dict>,
        seen: &HashSet<Ref>,
    ) -> Res<bool> {
        let form = self.xref.resolve(form)?;
        let Obj::Stream(form) = form else {
            return Err(Error::format("XObject should be a stream"));
        };
        let kind = self.xref.get(&form.dict, "Subtype")?;
        let kind = kind
            .name()
            .ok_or_else(|| Error::format("XObject should have a Name subtype"))?;
        if kind != "Form" {
            return Ok(true);
        }
        let mut state = operators.state.clone();
        let matrix = self.xref.get_array(&form.dict, "Matrix")?;
        let matrix: Option<Vec<f64>> = matrix
            .array()
            .and_then(|matrix| matrix.iter().map(Obj::num).collect());
        if let Some(matrix) = matrix.and_then(|matrix| Matrix::try_from(matrix).ok()) {
            state.ctm = multiply(&state.ctm, &matrix);
        }
        let own = match self.xref.get(&form.dict, "Resources")? {
            Obj::Dict(own) => own,
            _ => resources.clone(),
        };
        let mut seen = seen.clone();
        if let Some(id) = form.dict.id.get()
            && !seen.insert(id)
        {
            return Err(Error::other("getTextContent - ignoring circular reference"));
        }
        let source = form.source();
        let (items, may_show_text) =
            self.read(source, &own, state, layout.view, &seen, layout.output)?;
        if !may_show_text {
            self.textless_forms.extend(form.dict.id.get());
        }
        layout.items += items;
        Ok(items == 0)
    }

    fn read_graphics_state(
        &mut self,
        name: &str,
        operators: &mut Operators,
        layout: &mut Layout,
        resources: &Dict,
    ) -> Res<bool> {
        let Obj::Dict(states) = self.xref.get(resources, "ExtGState")? else {
            return Err(Error::format("ExtGState should be a dictionary."));
        };
        let Obj::Dict(state) = self.xref.get(&states, name)? else {
            return Err(Error::format("GState should be a dictionary."));
        };
        let font = self.xref.get(&state, "Font")?;
        if !font.truthy() {
            return Ok(true);
        }
        layout.flush();
        let entries = font.array().map(|entries| entries.as_slice());
        let entries = entries.unwrap_or_default();
        operators.state.font_name = None;
        operators.state.font_size = number(entries, 1);
        let font = self.font("null", entries.first().cloned(), resources)?;
        operators.state.font = Some(font);
        Ok(false)
    }

    fn read_operators(
        &mut self,
        operators: &mut Operators,
        layout: &mut Layout,
        resources: &Rc<Dict>,
        seen: &HashSet<Ref>,
    ) -> Res<()> {
        let mut forms = None;
        let mut empty_forms: HashSet<Rc<str>> = HashSet::new();
        let mut empty_form_ids: HashSet<Ref> = HashSet::new();
        let mut plain_states: HashSet<Rc<str>> = HashSet::new();
        let mut args = Vec::new();
        while let Some(operator) = operators.next(&mut args)? {
            if layout.output.len() > self.max_length || self.is_oversized {
                return Ok(());
            }
            let state = &mut operators.state;
            if layout.current.is_none() {
                layout.current = Some(state.clone());
            }
            layout.may_show_text |= matches!(&*operator, "Do" | "TJ" | "Tj" | "'" | "\"");
            match &*operator {
                "Tf" => {
                    let name = match &args[0] {
                        Obj::Name(name) => name.clone(),
                        _ => Rc::from("undefined"),
                    };
                    let size = number(&args, 1);
                    if state.font.is_some()
                        && state.font_name.as_ref() == Some(&name)
                        && state.font_size == size
                    {
                        continue;
                    }
                    state.font_name = Some(name.clone());
                    state.font_size = size;
                    state.font = Some(self.font(&name, None, resources)?);
                }
                "Ts" => state.rise = number(&args, 0),
                "Tz" => state.scale = number(&args, 0) / 100.0,
                "TL" => state.leading = number(&args, 0),
                "Td" => state.move_line(number(&args, 0), number(&args, 1)),
                "TD" => {
                    state.leading = -number(&args, 1);
                    state.move_line(number(&args, 0), number(&args, 1));
                }
                "T*" => state.next_line(),
                "Tm" => {
                    state.matrix = std::array::from_fn(|index| number(&args, index));
                    state.line_matrix = state.matrix;
                    layout.update_scale(state);
                }
                "Tc" => state.char_spacing = number(&args, 0),
                "Tw" => state.word_spacing = number(&args, 0),
                "BT" => {
                    state.matrix = START;
                    state.line_matrix = START;
                }
                "TJ" if state.font.is_some() => layout.show_spaced(state, &args[0])?,
                "Tj" if state.font.is_some() => layout.show(state, &args[0], 0.0),
                "'" if state.font.is_some() => {
                    state.next_line();
                    layout.show(state, &args[0], 0.0);
                }
                "\"" if state.font.is_some() => {
                    state.word_spacing = number(&args, 0);
                    state.char_spacing = number(&args, 1);
                    state.next_line();
                    layout.show(state, &args[2], 0.0);
                }
                "Do" => {
                    layout.flush();
                    if forms.is_none() {
                        forms = Some(self.xref.get(resources, "XObject")?);
                    }
                    let (Obj::Name(name), Some(Obj::Dict(forms))) = (&args[0], &forms) else {
                        continue;
                    };
                    let form = forms.raw(name);
                    let id = match form {
                        Obj::Ref(id) => Some(id),
                        _ => None,
                    };
                    if empty_forms.contains(name)
                        || id.is_some_and(|id| {
                            empty_form_ids.contains(&id) || self.textless_forms.contains(&id)
                        })
                    {
                        continue;
                    }
                    if let Ok(true) = self.read_form(&form, operators, layout, resources, seen) {
                        empty_forms.insert(name.clone());
                        empty_form_ids.extend(id);
                    }
                }
                "gs" => {
                    let Obj::Name(name) = &args[0] else {
                        continue;
                    };
                    if plain_states.contains(name) {
                        continue;
                    }
                    if let Ok(true) = self.read_graphics_state(name, operators, layout, resources) {
                        plain_states.insert(name.clone());
                    }
                }
                "BMC" | "BDC" | "EMC" => layout.flush(),
                _ => {}
            }
        }
        Ok(())
    }
}

impl Layout<'_> {
    /// Adds a space of its own, or one inside the run when the gap is no wider than a word space.
    fn add_space(&mut self, width: f64, orientation: f64) -> bool {
        if orientation * self.chunk.space_min <= width
            && width <= orientation * self.chunk.space_max
        {
            if self.chunk.is_started {
                self.reset_last_chars();
                self.chunk.text.push(SPACE);
            }
            return false;
        }
        self.flush();
        self.reset_last_chars();
        self.push_space();
        true
    }

    /// Compares the next glyph with the end of the last one, and ends the run, the line or
    /// neither. Returns false for a glyph outside the page.
    fn compare_position(&mut self, state: &State, glyph_width: f64) -> bool {
        let transform = state.transform();
        let (mut x, mut y) = (transform[4], transform[5]);
        let is_vertical = state.is_vertical();
        let view = self.view;
        if is_vertical {
            if x < view[0] || x > view[2] || y + glyph_width < view[1] || y > view[3] {
                return false;
            }
        } else if x + glyph_width < view[0] || x > view[2] || y < view[1] || y > view[3] {
            return false;
        }
        let Some(previous) = self.chunk.previous else {
            return true;
        };
        let (mut last_x, mut last_y) = (previous[4], previous[5]);
        if last_x == x && last_y == y {
            return true;
        }
        let is_set = |value: f64| value != 0.0 && !value.is_nan();
        if is_set(transform[0]) && transform[1] == 0.0 && transform[2] == 0.0 {
            if transform[0] <= 0.0 {
                (x, y, last_x, last_y) = (-x, -y, -last_x, -last_y);
            }
        } else if is_set(transform[1]) && transform[0] == 0.0 && transform[3] == 0.0 {
            (x, y, last_x, last_y) = if transform[1] > 0.0 {
                (y, x, last_y, last_x)
            } else {
                (-y, -x, -last_y, -last_x)
            };
        } else {
            (x, y) = unrotate(x, y, &transform);
            (last_x, last_y) = unrotate(last_x, last_y, &previous);
        }

        if is_vertical {
            self.compare_vertical(x - last_x, last_y - y);
        } else {
            self.compare_horizontal(state, &transform, x - last_x, y - last_y);
        }
        true
    }

    fn compare_horizontal(&mut self, state: &State, transform: &Matrix, x: f64, y: f64) {
        let advance = x / self.chunk.advance_scale;
        let width = or(self.chunk.width, self.chunk.total_width);
        let orientation = sign(width);
        if advance < orientation * self.chunk.negative_space {
            if y.abs() > 0.5 * self.chunk.height {
                self.end_line();
                return;
            }
            self.reset_last_chars();
            self.flush();
            return;
        }
        let rise = state.rise - self.chunk.previous_rise;
        let shift = if rise == 0.0 {
            y
        } else {
            y - transform[3] / state.font_size * rise
        };
        if shift.abs() > self.chunk.height {
            self.end_line();
            return;
        }
        if advance <= orientation * self.chunk.not_a_space {
            self.reset_last_chars();
        }
        if advance <= orientation * self.chunk.tracking_space {
            if self.should_add_space() {
                self.reset_last_chars();
                self.flush();
                self.push_space();
            } else {
                self.chunk.width += advance;
            }
        } else if !self.add_space(advance, orientation) {
            if self.chunk.text.is_empty() {
                self.reset_last_chars();
                self.push_space();
            } else {
                self.chunk.width += advance;
            }
        }
        if y.abs() > self.chunk.height * VERTICAL_SHIFT {
            self.flush();
        }
    }

    fn compare_vertical(&mut self, x: f64, y: f64) {
        let advance = y / self.chunk.advance_scale;
        let height = or(self.chunk.height, self.chunk.total_height);
        let orientation = sign(height);
        if advance < orientation * self.chunk.negative_space {
            if x.abs() > 0.5 * self.chunk.width {
                self.end_line();
                return;
            }
            self.reset_last_chars();
            self.flush();
            return;
        }
        if x.abs() > self.chunk.width {
            self.end_line();
            return;
        }
        if advance <= orientation * self.chunk.not_a_space {
            self.reset_last_chars();
        }
        if advance <= orientation * self.chunk.tracking_space {
            if self.should_add_space() {
                self.reset_last_chars();
                self.flush();
                self.push_space();
            } else {
                self.chunk.height += advance;
            }
        } else if !self.add_space(advance, orientation) {
            if self.chunk.text.is_empty() {
                self.reset_last_chars();
                self.push_space();
            } else {
                self.chunk.height += advance;
            }
        }
        if x.abs() > self.chunk.width * VERTICAL_SHIFT {
            self.flush();
        }
    }

    fn end_line(&mut self) {
        self.reset_last_chars();
        if self.chunk.is_started {
            self.chunk.has_eol = true;
            self.flush();
            return;
        }
        self.items += 1;
        self.output.push(LINE_FEED);
    }

    fn flush(&mut self) {
        let chunk = &mut self.chunk;
        if !chunk.is_started {
            return;
        }
        if chunk.is_vertical {
            chunk.total_height += chunk.height * chunk.advance_scale;
        } else {
            chunk.total_width += chunk.width * chunk.advance_scale;
        }
        let mut text = normalize(std::mem::take(&mut chunk.text));
        if !chunk.is_vertical {
            text = reorder(text);
        }
        self.output.extend_from_slice(&text);
        if chunk.has_eol {
            self.output.push(LINE_FEED);
        }
        text.clear();
        chunk.text = text;
        chunk.is_started = false;
        self.items += 1;
    }

    fn push_space(&mut self) {
        self.items += 1;
        self.output.push(SPACE);
    }

    fn reset_last_chars(&mut self) {
        self.last_chars = [true; 2];
        self.last_position = 0;
    }

    /// Keeps whether the last two characters were spaces. Returns whether a space stood
    /// between a character before it and this one.
    fn save_last_char(&mut self, is_space: bool) -> bool {
        let next = 1 - self.last_position;
        let result = !self.last_chars[self.last_position] && self.last_chars[next];
        self.last_chars[self.last_position] = is_space;
        self.last_position = next;
        result
    }

    fn should_add_space(&self) -> bool {
        !self.last_chars[self.last_position] && self.last_chars[1 - self.last_position]
    }

    fn show(&mut self, state: &mut State, text: &Obj, extra: f64) {
        match text {
            Obj::Str(text) => self.show_text(state, text, extra),
            _ if text.truthy() => self.start_text(state),
            _ => self.show_text(state, &[], extra),
        }
    }

    fn show_spaced(&mut self, state: &mut State, items: &Obj) -> Res<()> {
        let items = match items {
            Obj::Array(items) => items.as_slice(),
            Obj::Str(text) => {
                if !text.is_empty() {
                    self.show_text(state, text, 0.0);
                }
                return Ok(());
            }
            _ => return Err(Error::other("args[0] is not iterable")),
        };
        let direction = if state.is_vertical() { 1.0 } else { -1.0 };
        let factor = direction * state.font_size / 1000.0;
        let mut text: Vec<u16> = Vec::new();
        for item in items {
            match item {
                Obj::Str(part) => text.extend_from_slice(part),
                Obj::Num(value) if *value != 0.0 => {
                    self.show_text(state, &text, value * factor);
                    text.clear();
                }
                _ => {}
            }
        }
        if items.iter().rev().any(|item| matches!(item, Obj::Str(_))) && !text.is_empty() {
            self.show_text(state, &text, 0.0);
        }
        Ok(())
    }

    fn show_text(&mut self, state: &mut State, text: &[u16], extra: f64) {
        self.start_text(state);
        let Some(loaded) = state.font.clone() else {
            return;
        };
        let is_vertical = state.is_vertical();
        let base_spacing = if is_vertical {
            -state.char_spacing
        } else {
            state.char_spacing
        };
        if text.is_empty() {
            state.advance(base_spacing + extra, is_vertical);
            return;
        }
        let glyphs = loaded.font.glyphs(text, &mut loaded.cache.borrow_mut());
        let scale = loaded.matrix.first().copied().unwrap_or(f64::NAN) * state.font_size;
        let count = glyphs.len();
        for (index, glyph) in glyphs.iter().enumerate() {
            if glyph.category == Category::FormatMark {
                continue;
            }
            let mut spacing = base_spacing + if index + 1 == count { extra } else { 0.0 };
            let width = if is_vertical {
                glyph.vertical
            } else {
                glyph.width
            };
            let mut size = width * scale;
            if glyph.is_space {
                spacing += state.word_spacing;
            }
            if glyph.category == Category::Whitespace {
                if is_vertical {
                    spacing += -size;
                    state.translate(0.0, -spacing);
                } else {
                    spacing += size;
                    state.translate(spacing * state.scale, 0.0);
                }
                self.save_last_char(true);
                continue;
            }
            let is_mark = glyph.category == Category::ZeroWidthMark;
            if !is_mark && !self.compare_position(state, size) {
                if is_vertical {
                    state.translate(0.0, size);
                } else {
                    state.translate(size * state.scale, 0.0);
                }
                continue;
            }
            self.start_chunk(state);
            if is_mark {
                size = 0.0;
            }
            if is_vertical {
                state.translate(0.0, size);
                size = size.abs();
                self.chunk.height += size;
            } else {
                size *= state.scale;
                state.translate(size, 0.0);
                self.chunk.width += size;
            }
            if size != 0.0 && !size.is_nan() {
                self.chunk.previous = Some(state.transform());
                self.chunk.previous_rise = state.rise;
            }
            if self.save_last_char(glyph.unicode.as_slice() == [SPACE]) {
                self.chunk.text.push(SPACE);
            }
            self.chunk.text.extend_from_slice(&glyph.unicode);
            state.advance(spacing, is_vertical);
        }
    }

    fn start_chunk(&mut self, state: &State) {
        if self.chunk.is_started {
            return;
        }
        let transform = state.transform();
        let chunk = &mut self.chunk;
        chunk.is_vertical = state.is_vertical();
        if chunk.is_vertical {
            chunk.width = hypot(transform[0], transform[1]);
            chunk.height = 0.0;
        } else {
            chunk.width = 0.0;
            chunk.height = hypot(transform[2], transform[3]);
        }
        chunk.total_width = chunk.width;
        chunk.total_height = chunk.height;
        chunk.advance_scale = state.advance_scale();
        chunk.tracking_space = state.font_size * TRACKING_SPACE;
        chunk.not_a_space = state.font_size * NOT_A_SPACE;
        chunk.negative_space = state.font_size * NEGATIVE_SPACE;
        chunk.space_min = state.font_size * SPACE_IN_FLOW_MIN;
        chunk.space_max = state.font_size * SPACE_IN_FLOW_MAX;
        chunk.has_eol = false;
        chunk.is_started = true;
    }

    /// Ends the run when the font or its size has changed.
    fn start_text(&mut self, state: &State) {
        let Some(current) = &self.current else {
            return;
        };
        let font = |state: &State| {
            state
                .font
                .as_ref()
                .map(|loaded| (loaded.font.name.clone(), loaded.font.vertical))
        };
        if current.font_size != state.font_size
            || current.font_name != state.font_name && font(current) != font(state)
        {
            self.flush();
            self.current = Some(state.clone());
        }
    }

    fn update_scale(&mut self, state: &State) {
        let chunk = &mut self.chunk;
        let scale = state.advance_scale();
        if !chunk.is_started || scale == chunk.advance_scale {
            return;
        }
        if chunk.is_vertical {
            chunk.total_height += chunk.height * chunk.advance_scale;
            chunk.height = 0.0;
        } else {
            chunk.total_width += chunk.width * chunk.advance_scale;
            chunk.width = 0.0;
        }
        chunk.advance_scale = scale;
    }
}

impl<'a> Operators<'a> {
    fn new(xref: &'a Xref, content: Source, state: State) -> Res<Self> {
        Ok(Self {
            invalid_paths: 0,
            is_path: false,
            left_over: Vec::new(),
            parser: Parser::new(Lexer::new(content, true), Some(xref), false)?,
            stack: Vec::new(),
            state,
        })
    }

    fn next(&mut self, args: &mut Vec<Obj>) -> Res<Option<Cow<'static, str>>> {
        args.clear();
        loop {
            let operator = match self.parser.object()? {
                Obj::Cmd(operator) => operator,
                Obj::Eof => return Ok(None),
                Obj::Null => continue,
                object => {
                    args.push(object);
                    if args.len() > MAX_ARGUMENTS {
                        return Err(Error::format("Too many arguments"));
                    }
                    continue;
                }
            };
            let Some((count, is_variable)) = argument_count(&operator) else {
                continue;
            };
            if !self.is_path {
                self.invalid_paths = 0;
            }
            self.is_path = is_path(&operator);
            if !is_variable {
                if args.len() > count {
                    let extra = args.len() - count;
                    self.left_over.extend(args.drain(..extra));
                }
                while args.len() < count
                    && let Some(arg) = self.left_over.pop()
                {
                    args.insert(0, arg);
                }
                if args.len() < count {
                    self.invalid_paths += usize::from(self.is_path);
                    if self.is_path && self.invalid_paths > MAX_INVALID_PATHS {
                        return Err(Error::format(format!("Invalid command {operator}")));
                    }
                    args.clear();
                    continue;
                }
            }
            match &*operator {
                "q" => self.stack.push(self.state.clone()),
                "Q" => {
                    if let Some(state) = self.stack.pop() {
                        self.state = state;
                    }
                }
                "cm" => {
                    let matrix = std::array::from_fn(|index| number(args, index));
                    self.state.ctm = multiply(&self.state.ctm, &matrix);
                }
                _ => {}
            }
            return Ok(Some(operator));
        }
    }
}

impl State {
    fn advance(&mut self, spacing: f64, is_vertical: bool) {
        if spacing == 0.0 || spacing.is_nan() {
            return;
        }
        if is_vertical {
            self.translate(0.0, -spacing);
        } else {
            self.translate(spacing * self.scale, 0.0);
        }
    }

    fn advance_scale(&self) -> f64 {
        hypot(self.ctm[0], self.ctm[1]) * hypot(self.line_matrix[0], self.line_matrix[1])
    }

    fn is_vertical(&self) -> bool {
        self.font
            .as_ref()
            .is_some_and(|loaded| loaded.font.vertical == Some(true))
    }

    fn move_line(&mut self, x: f64, y: f64) {
        translate(&mut self.line_matrix, x, y);
        self.matrix = self.line_matrix;
    }

    fn next_line(&mut self) {
        self.move_line(0.0, -self.leading);
    }

    /// The glyph space to page space matrix, taller for Type 3 fonts with tiny sizes.
    fn transform(&self) -> Matrix {
        let size = self.font_size;
        let mut text = [size * self.scale, 0.0, 0.0, size, 0.0, self.rise];
        if let Some(loaded) = &self.font
            && loaded.font.is_type3
            && (size <= 1.0 || loaded.font.has_glyph_bounds)
            && loaded.matrix != IDENTITY
        {
            let bbox = loaded.font.bbox.unwrap_or_default();
            let height = bbox[3] - bbox[1];
            if height > 0.0 {
                text[3] *= height * loaded.matrix[3];
            }
        }
        multiply(&self.ctm, &multiply(&self.matrix, &text))
    }

    fn translate(&mut self, x: f64, y: f64) {
        translate(&mut self.matrix, x, y);
    }
}

impl Default for State {
    fn default() -> Self {
        Self {
            char_spacing: 0.0,
            ctm: START,
            font: None,
            font_name: None,
            font_size: 0.0,
            leading: 0.0,
            line_matrix: START,
            matrix: START,
            rise: 0.0,
            scale: 1.0,
            word_spacing: 0.0,
        }
    }
}

/// The extremes of a Bézier curve along one axis.
fn curve_range(points: [f64; 4]) -> (f64, f64) {
    let [start, first, second, end] = points;
    let (mut low, mut high) = (start.min(end), start.max(end));
    let a = 3.0 * (-start + 3.0 * (first - second) + end);
    let b = 6.0 * (start - 2.0 * first + second);
    let c = 3.0 * (first - start);
    let roots = if a.abs() < 1e-12 {
        [-c / b, f64::NAN]
    } else {
        let root = (b * b - 4.0 * c * a).sqrt();
        [(-b + root) / (2.0 * a), (-b - root) / (2.0 * a)]
    };
    for t in roots.into_iter().filter(|t| *t > 0.0 && *t < 1.0) {
        let rest = 1.0 - t;
        let value = rest * (rest * (rest * start + 3.0 * t * first) + 3.0 * t * t * second)
            + t * t * t * end;
        low = low.min(value);
        high = high.max(value);
    }
    (low, high)
}

fn entries(fonts: &HashMap<FontKey, Rc<LoadedFont>>) -> usize {
    fonts.values().map(|loaded| loaded.font.entries()).sum()
}

fn fallback_font() -> Dict {
    let mut dict = Dict::default();
    for (key, name) in [
        ("BaseFont", "Helvetica"),
        ("Encoding", "WinAnsiEncoding"),
        ("Subtype", "FallbackType"),
    ] {
        dict.map.insert(Rc::from(key), Obj::Name(Rc::from(name)));
    }
    dict
}

/// The bounds of a Type 3 glyph when the font's own are missing or far too small.
fn glyph_bounds(xref: &Xref, glyph: &Obj, font_size: f64) -> Res<Option<[f64; 4]>> {
    let Obj::Stream(glyph) = glyph else {
        return Ok(None);
    };
    let mut operators = Operators::new(xref, glyph.source(), State::default())?;
    let mut args = Vec::new();
    let Some(first) = operators.next(&mut args)? else {
        return Ok(None);
    };
    if &*first == "d1" {
        let [left, bottom, right, top] = std::array::from_fn(|index| number(&args, index + 2));
        let (width, height) = ((right - left).abs(), (top - bottom).abs());
        let is_larger = (hypot(width, height) / font_size + 0.5).floor() >= 10.0;
        let is_used = width != 0.0 && height != 0.0 && (font_size == 0.0 || is_larger);
        let bounds = [left, bottom, left, bottom];
        return Ok(is_used.then(|| union(bounds, [right, top, right, top])));
    }
    if &*first != "d0" || font_size != 0.0 {
        return Ok(None);
    }
    let mut bounds: Option<[f64; 4]> = None;
    let mut path: Option<[f64; 4]> = None;
    let (mut x, mut y) = (0.0, 0.0);
    while let Some(operator) = operators.next(&mut args)? {
        let arg = |index: usize| number(&args, index);
        let (from_x, from_y) = (x, y);
        let (xs, ys) = match &*operator {
            "m" | "l" => {
                (x, y) = (arg(0), arg(1));
                ((x, x), (y, y))
            }
            "re" => {
                (x, y) = (arg(0), arg(1));
                let (right, top) = (x + arg(2), y + arg(3));
                ((x.min(right), x.max(right)), (y.min(top), y.max(top)))
            }
            "c" => {
                (x, y) = (arg(4), arg(5));
                (
                    curve_range([from_x, arg(0), arg(2), x]),
                    curve_range([from_y, arg(1), arg(3), y]),
                )
            }
            "v" => {
                (x, y) = (arg(2), arg(3));
                (
                    curve_range([from_x, from_x, arg(0), x]),
                    curve_range([from_y, from_y, arg(1), y]),
                )
            }
            "y" => {
                (x, y) = (arg(2), arg(3));
                (
                    curve_range([from_x, arg(0), x, x]),
                    curve_range([from_y, arg(1), y, y]),
                )
            }
            "S" | "s" | "f" | "F" | "f*" | "B" | "B*" | "b" | "b*" | "n" => {
                if let Some(path) = path.take() {
                    bounds = Some(union(bounds.unwrap_or(path), path));
                }
                continue;
            }
            _ => continue,
        };
        // pdf.js keeps these in single precision.
        let area = [xs.0, ys.0, xs.1, ys.1].map(|value| f64::from(value as f32));
        path = Some(union(path.unwrap_or(area), area));
    }
    Ok(bounds)
}

/// `Math.hypot` as V8 computes it, so that close comparisons fall the same way.
fn hypot(x: f64, y: f64) -> f64 {
    let (x, y) = (x.abs(), y.abs());
    if x.is_infinite() || y.is_infinite() {
        return f64::INFINITY;
    }
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    let largest = x.max(y);
    if largest == 0.0 {
        return 0.0;
    }
    let (mut sum, mut compensation) = (0.0, 0.0);
    for value in [x / largest, y / largest] {
        let summand = value * value - compensation;
        let preliminary = sum + summand;
        compensation = preliminary - sum - summand;
        sum = preliminary;
    }
    f64::sqrt(sum) * largest
}

fn is_path(operator: &str) -> bool {
    matches!(
        operator,
        "m" | "l"
            | "c"
            | "v"
            | "y"
            | "h"
            | "re"
            | "S"
            | "s"
            | "f"
            | "F"
            | "f*"
            | "B"
            | "B*"
            | "b"
            | "b*"
            | "n"
    )
}

fn multiply(first: &Matrix, second: &Matrix) -> Matrix {
    [
        first[0] * second[0] + first[2] * second[1],
        first[1] * second[0] + first[3] * second[1],
        first[0] * second[2] + first[2] * second[3],
        first[1] * second[2] + first[3] * second[3],
        first[0] * second[4] + first[2] * second[5] + first[4],
        first[1] * second[4] + first[3] * second[5] + first[5],
    ]
}

fn number(args: &[Obj], index: usize) -> f64 {
    args.get(index).and_then(Obj::num).unwrap_or(f64::NAN)
}

/// The JavaScript `first || second`.
fn or(first: f64, second: f64) -> f64 {
    if first == 0.0 || first.is_nan() {
        return second;
    }
    first
}

/// `Math.sign`, which is zero for zero.
fn sign(value: f64) -> f64 {
    if value == 0.0 {
        return 0.0;
    }
    value.signum()
}

fn translate(matrix: &mut Matrix, x: f64, y: f64) {
    matrix[4] += matrix[0] * x + matrix[2] * y;
    matrix[5] += matrix[1] * x + matrix[3] * y;
}

fn union(first: [f64; 4], second: [f64; 4]) -> [f64; 4] {
    [
        first[0].min(second[0]),
        first[1].min(second[1]),
        first[2].max(second[2]),
        first[3].max(second[3]),
    ]
}

fn unrotate(x: f64, y: f64, matrix: &Matrix) -> (f64, f64) {
    let scale = hypot(matrix[0], matrix[1]);
    (
        (matrix[0] * x + matrix[1] * y) / scale,
        (matrix[2] * x + matrix[3] * y) / scale,
    )
}

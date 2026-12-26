use std::borrow::Cow;
use std::cell::Cell;

use std::rc::Rc;

use super::filter::Stream;
use foldhash::HashMap;

pub type Res<T> = Result<T, Error>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Entry,
    Eof,
    Format,
    Other,
    Parse,
}

#[derive(Clone, Debug)]
pub struct Error {
    pub kind: Kind,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Ref {
    pub num: u32,
    pub generation: u32,
}

/// `Undefined` is a missing key, which pdf.js tells apart from an explicit `null`.
#[derive(Clone)]
pub enum Obj {
    Array(Rc<Vec<Obj>>),
    Bool(bool),
    Circular,
    Cmd(Cow<'static, str>),
    Dict(Rc<Dict>),
    Eof,
    Name(Rc<str>),
    Null,
    Num(f64),
    Ref(Ref),
    Stream(Rc<Stream>),
    Str(Rc<[u16]>),
    Undefined,
}

#[derive(Default)]
pub struct Dict {
    pub map: HashMap<Rc<str>, Obj>,
    pub id: Cell<Option<Ref>>,
    pub plain: Cell<bool>,
}

impl Dict {
    pub fn has(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    pub fn raw(&self, key: &str) -> Obj {
        self.map.get(key).cloned().unwrap_or(Obj::Undefined)
    }
}

impl Error {
    pub fn entry(message: impl Into<String>) -> Self {
        Self::new(Kind::Entry, message)
    }

    pub fn format(message: impl Into<String>) -> Self {
        Self::new(Kind::Format, message)
    }

    pub fn new(kind: Kind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(Kind::Other, message)
    }
}

impl Obj {
    pub fn array(&self) -> Option<&Rc<Vec<Obj>>> {
        match self {
            Obj::Array(value) => Some(value),
            _ => None,
        }
    }

    pub fn dict(&self) -> Option<&Rc<Dict>> {
        match self {
            Obj::Dict(value) => Some(value),
            _ => None,
        }
    }

    /// `Number.isInteger`.
    pub fn int(&self) -> Option<f64> {
        self.num()
            .filter(|value| value.is_finite() && value.fract() == 0.0)
    }

    pub fn is_cmd(&self, name: &str) -> bool {
        matches!(self, Obj::Cmd(value) if value == name)
    }

    pub fn is_name(&self, name: &str) -> bool {
        self.name() == Some(name)
    }

    pub fn name(&self) -> Option<&str> {
        match self {
            Obj::Name(value) => Some(value),
            _ => None,
        }
    }

    pub fn num(&self) -> Option<f64> {
        match self {
            Obj::Num(value) => Some(*value),
            _ => None,
        }
    }

    pub fn stream(&self) -> Option<&Rc<Stream>> {
        match self {
            Obj::Stream(value) => Some(value),
            _ => None,
        }
    }

    pub fn str(&self) -> Option<&Rc<[u16]>> {
        match self {
            Obj::Str(value) => Some(value),
            _ => None,
        }
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Obj::Bool(value) => *value,
            Obj::Null | Obj::Undefined => false,
            Obj::Num(value) => *value != 0.0 && !value.is_nan(),
            Obj::Str(value) => !value.is_empty(),
            _ => true,
        }
    }
}

impl std::fmt::Display for Ref {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.generation == 0 {
            return write!(f, "{}R", self.num);
        }
        write!(f, "{}R{}", self.num, self.generation)
    }
}

/// `stringToBytes`, which keeps the low byte of every character.
pub fn bytes_of(text: &[u16]) -> Vec<u8> {
    text.iter().map(|unit| *unit as u8).collect()
}

pub fn text_of(bytes: &[u8]) -> Rc<[u16]> {
    bytes.iter().map(|byte| u16::from(*byte)).collect()
}

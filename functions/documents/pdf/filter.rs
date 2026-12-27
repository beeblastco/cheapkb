use std::borrow::Cow;
use std::cell::OnceCell;
use std::io::Read;
use std::rc::Rc;

use super::crypto::Cipher;
use super::lexer::{Source, is_white};
use super::object::{Dict, Error, Res};

const BROTLI_BUFFER: usize = 4096;
const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];
const DISTANCE_BASE: [usize; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const LENGTH_BASE: [usize; 31] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258, 258, 258,
];
const LZW_BLOCK: usize = 512;
const LZW_SIZE: usize = 4096;
/// Decoding stops just past this size, so a small file cannot fill the memory.
pub const MAX_UNPACKED: usize = 64 * 1024 * 1024;

pub enum Filter {
    Ascii85,
    AsciiHex,
    Brotli,
    Decrypt(Cipher),
    /// A filter pdf.js could not set up, which leaves an empty stream.
    Empty,
    Flate,
    /// Image decoders never carry text, so their data is not decoded.
    Image,
    Lzw {
        early: i32,
    },
    Predictor {
        predictor: f64,
        colors: f64,
        bits: f64,
        columns: f64,
    },
    RunLength,
}

pub struct Stream {
    pub dict: Rc<Dict>,
    pub base: Source,
    pub filters: Vec<Filter>,
    decoded: OnceCell<Source>,
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
    buffer: u32,
    size: u32,
}

struct Table {
    codes: Vec<u32>,
    bits: u32,
}

impl Bits<'_> {
    fn code(&mut self, table: &Table) -> Option<usize> {
        while self.size < table.bits && self.pos < self.data.len() {
            self.buffer |= u32::from(self.data[self.pos]) << self.size;
            self.pos += 1;
            self.size += 8;
        }
        let entry = table.codes[(self.buffer & ((1 << table.bits) - 1)) as usize];
        let length = entry >> 16;
        if length < 1 || self.size < length {
            return None;
        }
        self.buffer >>= length;
        self.size -= length;
        Some((entry & 0xffff) as usize)
    }

    fn take(&mut self, count: u32) -> Option<usize> {
        while self.size < count {
            let byte = *self.data.get(self.pos)?;
            self.buffer |= u32::from(byte) << self.size;
            self.pos += 1;
            self.size += 8;
        }
        let value = self.buffer & ((1 << count) - 1);
        self.buffer >>= count;
        self.size -= count;
        Some(value as usize)
    }
}

impl Stream {
    pub fn new(dict: Rc<Dict>, base: Source, filters: Vec<Filter>) -> Self {
        Self {
            dict,
            base,
            filters,
            decoded: OnceCell::new(),
        }
    }

    /// Every decoded byte, or the first decoding error.
    pub fn bytes(&self) -> Res<Vec<u8>> {
        let source = self.source();
        if let Some(error) = source.failure {
            return Err(error);
        }
        Ok(source.data[source.start.min(source.end)..source.end].to_vec())
    }

    /// The decoded data without keeping it for the next reader.
    pub fn decode(&self) -> Source {
        if self.filters.is_empty() {
            return self.base.clone();
        }
        if let Some(source) = self.decoded.get() {
            return source.clone();
        }
        let base = &self.base;
        let mut data = Cow::Borrowed(&base.data[base.start.min(base.end)..base.end]);
        let mut failure = None;
        for filter in &self.filters {
            let (decoded, error) = apply(filter, &data);
            data = Cow::Owned(decoded);
            failure = failure.or(error);
        }
        let mut source = Source::new(data.into_owned());
        source.failure = failure;
        source
    }

    /// The bytes this stream holds in memory besides the file itself.
    pub fn held(&self) -> usize {
        self.decoded.get().map_or(0, |source| source.data.len())
    }

    pub fn is_image(&self) -> bool {
        matches!(self.filters.last(), Some(Filter::Image))
    }

    /// The decoded data, with an error left for the reader that reaches the end.
    pub fn source(&self) -> Source {
        if self.filters.is_empty() {
            return self.base.clone();
        }
        self.decoded.get_or_init(|| self.decode()).clone()
    }
}

fn apply(filter: &Filter, data: &[u8]) -> (Vec<u8>, Option<Error>) {
    match filter {
        Filter::Ascii85 => (ascii85(data), None),
        Filter::AsciiHex => (ascii_hex(data), None),
        Filter::Brotli => brotli(data),
        Filter::Decrypt(cipher) => (cipher.decrypt_stream(data), None),
        Filter::Empty | Filter::Image => (Vec::new(), None),
        Filter::Flate => (flate(data), None),
        Filter::Lzw { early } => (lzw(data, *early), None),
        Filter::Predictor {
            predictor,
            colors,
            bits,
            columns,
        } => {
            let row = ((columns * colors * bits + 7.0) / 8.0).floor();
            if !(1.0..=MAX_UNPACKED as f64).contains(&row) || *colors < 1.0 || *bits < 1.0 {
                return (Vec::new(), None);
            }
            if *predictor == 2.0 {
                return (
                    tiff(
                        data,
                        row as usize,
                        *colors as usize,
                        *bits as u32,
                        *columns as usize,
                    ),
                    None,
                );
            }
            let pixel = ((colors * bits + 7.0) / 8.0).floor() as usize;
            png(data, row as usize, pixel)
        }
        Filter::RunLength => (run_length(data), None),
    }
}

fn ascii85(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * 4 / 5 + 4);
    let mut bytes = data.iter().filter(|byte| !is_white(i32::from(**byte)));
    while out.len() <= MAX_UNPACKED {
        let first = match bytes.next() {
            None | Some(b'~') => return out,
            Some(b'z') => {
                out.extend([0; 4]);
                continue;
            }
            Some(byte) => *byte,
        };
        let mut input = [0x21 + 84; 5];
        input[0] = first;
        let mut count = 1;
        while count < 5 {
            match bytes.next() {
                None | Some(b'~') => break,
                Some(byte) => input[count] = *byte,
            }
            count += 1;
        }
        let value = input
            .iter()
            .fold(0i64, |total, byte| total * 85 + i64::from(*byte) - 0x21);
        out.extend(&(value as u32).to_be_bytes()[..count - 1]);
        if count < 5 {
            break;
        }
    }
    out
}

fn ascii_hex(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 2 + 1);
    let mut first = None;
    for byte in data {
        let digit = match byte {
            b'0'..=b'9' => byte & 0x0f,
            b'A'..=b'Z' | b'a'..=b'f' => (byte & 0x0f).wrapping_add(9),
            b'>' => {
                if let Some(high) = first {
                    out.push(high << 4);
                }
                break;
            }
            _ => continue,
        };
        match first.take() {
            None => first = Some(digit),
            Some(high) => out.push(high << 4 | digit),
        }
    }
    out
}

fn brotli(data: &[u8]) -> (Vec<u8>, Option<Error>) {
    let mut out = Vec::new();
    let decoder = brotli_decompressor::Decompressor::new(data, BROTLI_BUFFER);
    match decoder.take(MAX_UNPACKED as u64 + 1).read_to_end(&mut out) {
        Ok(_) => (out, None),
        Err(_) => (Vec::new(), Some(Error::other("Brotli error code: -11"))),
    }
}

fn flate(data: &[u8]) -> Vec<u8> {
    let &[cmf, flg, ref body @ ..] = data else {
        return Vec::new();
    };
    let header = u32::from(cmf) << 8 | u32::from(flg);
    if cmf & 0x0f != 8 || !header.is_multiple_of(31) || flg & 0x20 != 0 {
        return Vec::new();
    }
    let mut decoder = flate2::Decompress::new(false);
    let mut out = Vec::with_capacity((body.len() * 4 + 64).min(MAX_UNPACKED + 1));
    loop {
        let rest = &body[decoder.total_in() as usize..];
        match decoder.decompress_vec(rest, &mut out, flate2::FlushDecompress::None) {
            Ok(flate2::Status::StreamEnd) => return out,
            Ok(_) if out.len() > MAX_UNPACKED => return out,
            Ok(_) if out.len() == out.capacity() => {
                out.reserve_exact(out.len().min(MAX_UNPACKED + 1 - out.len()));
            }
            _ => break,
        }
    }
    inflate_lenient(body)
}

fn huffman(lengths: &[u8]) -> Table {
    let bits = u32::from(lengths.iter().copied().max().unwrap_or(0));
    let size = 1usize << bits;
    let mut codes = vec![0; size];
    let mut code = 0u32;
    for length in 1..=bits {
        for (value, _) in lengths
            .iter()
            .enumerate()
            .filter(|(_, l)| u32::from(**l) == length)
        {
            let reversed = (code & ((1 << length) - 1)).reverse_bits() >> (32 - length);
            for slot in codes[reversed as usize..].iter_mut().step_by(1 << length) {
                *slot = length << 16 | value as u32;
            }
            code += 1;
        }
        code <<= 1;
    }
    Table { codes, bits }
}

/// Follows pdf.js on damaged data, keeping everything decoded before the fault.
fn inflate_lenient(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * 4);
    let mut bits = Bits {
        data,
        pos: 0,
        buffer: 0,
        size: 0,
    };
    while inflate_block(&mut bits, &mut out).is_some_and(|more| more) {}
    out
}

fn inflate_block(bits: &mut Bits, out: &mut Vec<u8>) -> Option<bool> {
    let header = bits.take(3)?;
    let more = header & 1 == 0;
    let (literals, distances) = match header >> 1 {
        0 => {
            let head = bits.data.get(bits.pos..bits.pos + 4)?;
            let length = usize::from(head[0]) | usize::from(head[1]) << 8;
            let check = usize::from(head[2]) | usize::from(head[3]) << 8;
            bits.pos += 4;
            if check != !length & 0xffff && (length != 0 || check != 0) {
                return None;
            }
            bits.buffer = 0;
            bits.size = 0;
            let block = &bits.data[bits.pos..bits.data.len().min(bits.pos + length)];
            out.extend(block);
            bits.pos += block.len();
            return Some(more && block.len() == length && bits.pos < bits.data.len());
        }
        1 => {
            let mut lengths = [8; 288];
            lengths[144..256].fill(9);
            lengths[256..280].fill(7);
            (huffman(&lengths), huffman(&[5; 32]))
        }
        2 => {
            let literal_count = bits.take(5)? + 257;
            let count = literal_count + bits.take(5)? + 1;
            let order_count = bits.take(4)? + 4;
            let mut order = [0; 19];
            for index in &CODE_LENGTH_ORDER[..order_count] {
                order[*index] = bits.take(3)? as u8;
            }
            let table = huffman(&order);
            let mut lengths = Vec::with_capacity(count);
            let mut last = 0;
            while lengths.len() < count {
                let code = bits.code(&table)?;
                let repeat = match code {
                    16 => bits.take(2)? + 3,
                    17 => bits.take(3)? + 3,
                    18 => bits.take(7)? + 11,
                    _ => 1,
                };
                if code != 16 {
                    last = if code > 16 { 0 } else { code as u8 };
                }
                lengths.resize((lengths.len() + repeat).min(count), last);
            }
            (
                huffman(&lengths[..literal_count]),
                huffman(&lengths[literal_count..]),
            )
        }
        _ => return None,
    };
    loop {
        if out.len() > MAX_UNPACKED {
            return None;
        }
        let code = bits.code(&literals)?;
        if code < 256 {
            out.push(code as u8);
            continue;
        }
        if code == 256 {
            return Some(more);
        }
        let index = code - 257;
        let extra = match index {
            8..28 => (index - 4) as u32 / 4,
            _ => 0,
        };
        let length = LENGTH_BASE.get(index).copied().unwrap_or(0) + bits.take(extra)?;
        let index = bits.code(&distances)?;
        let extra = match index {
            4..30 => (index as u32 - 2) / 2,
            _ => 0,
        };
        let distance = DISTANCE_BASE.get(index).copied().unwrap_or(0) + bits.take(extra)?;
        for _ in 0..length {
            let byte = match out.len().checked_sub(distance) {
                Some(from) if distance > 0 => out[from],
                _ => 0,
            };
            out.push(byte);
        }
    }
}

fn lzw(data: &[u8], early: i32) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * 3);
    let mut values = [0u8; LZW_SIZE];
    let mut lengths = [0u16; LZW_SIZE];
    let mut previous = [0u16; LZW_SIZE];
    for index in 0..256 {
        values[index] = index as u8;
        lengths[index] = 1;
    }
    let mut sequence: Vec<u8> = Vec::with_capacity(LZW_SIZE);
    let (mut next, mut width, mut last) = (258usize, 9u32, 0usize);
    let (mut cached, mut cached_bits, mut pos) = (0u32, 0u32, 0usize);
    loop {
        let mut ended = false;
        for _ in 0..LZW_BLOCK {
            while cached_bits < width && pos < data.len() {
                cached = cached << 8 | u32::from(data[pos]);
                cached_bits += 8;
                pos += 1;
            }
            // Past the end pdf.js keeps reading code 0 until its block is full.
            let code = if cached_bits < width {
                ended = true;
                0
            } else {
                cached_bits -= width;
                (cached >> cached_bits & ((1 << width) - 1)) as usize
            };
            let has_previous = !sequence.is_empty();
            match code {
                0..256 => {
                    sequence.clear();
                    sequence.push(code as u8);
                }
                256 => {
                    width = 9;
                    next = 258;
                    sequence.clear();
                    continue;
                }
                257 => return out,
                _ if code < next => {
                    sequence.resize(usize::from(lengths[code]), 0);
                    let mut from = code;
                    for slot in sequence.iter_mut().rev() {
                        *slot = values[from];
                        from = usize::from(previous[from]);
                    }
                }
                _ => {
                    let first = sequence.first().copied().unwrap_or(0);
                    if sequence.len() < LZW_SIZE {
                        sequence.push(first);
                    }
                }
            }
            if has_previous {
                if next < LZW_SIZE {
                    previous[next] = last as u16;
                    lengths[next] = lengths[last] + 1;
                    values[next] = sequence.first().copied().unwrap_or(0);
                }
                next += 1;
                let limit = next as i32 + early;
                if limit & (limit - 1) == 0 {
                    width = (limit.trailing_zeros() + 1).min(12);
                }
            }
            last = code;
            out.extend(&sequence);
        }
        if ended || out.len() > MAX_UNPACKED {
            return out;
        }
    }
}

fn png(data: &[u8], row_bytes: usize, pixel: usize) -> (Vec<u8>, Option<Error>) {
    let mut out = Vec::with_capacity(data.len());
    let mut above = vec![0; row_bytes];
    for chunk in data.chunks(row_bytes + 1) {
        let (kind, raw) = (chunk[0], &chunk[1..]);
        if raw.is_empty() {
            break;
        }
        let mut row = vec![0; row_bytes];
        for (index, byte) in raw.iter().enumerate() {
            let left = if index < pixel { 0 } else { row[index - pixel] };
            let up = above[index];
            let base = match kind {
                0 => 0,
                1 => left,
                2 => up,
                3 => ((u16::from(left) + u16::from(up)) >> 1) as u8,
                4 => {
                    let corner = if index < pixel {
                        0
                    } else {
                        above[index - pixel]
                    };
                    paeth(left, up, corner)
                }
                _ => {
                    let error = Error::format(format!("Unsupported predictor: {kind}"));
                    return (out, Some(error));
                }
            };
            row[index] = base.wrapping_add(*byte);
        }
        out.extend(&row);
        above = row;
    }
    (out, None)
}

fn paeth(left: u8, up: u8, corner: u8) -> u8 {
    let (a, b, c) = (i16::from(left), i16::from(up), i16::from(corner));
    let (pa, pb, pc) = ((b - c).abs(), (a - c).abs(), (a + b - 2 * c).abs());
    if pa <= pb && pa <= pc {
        left
    } else if pb <= pc {
        up
    } else {
        corner
    }
}

fn run_length(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * 2);
    let mut pos = 0;
    while pos + 1 < data.len() && data[pos] != 128 && out.len() <= MAX_UNPACKED {
        let (head, value) = (usize::from(data[pos]), data[pos + 1]);
        pos += 2;
        if head > 128 {
            out.resize(out.len() + 257 - head, value);
            continue;
        }
        out.push(value);
        let end = out.len() + head;
        let rest = &data[pos..data.len().min(pos + head)];
        out.extend(rest);
        out.resize(end, 0);
        pos += rest.len();
    }
    out
}

fn tiff(data: &[u8], row_bytes: usize, colors: usize, bits: u32, columns: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    for raw in data.chunks(row_bytes) {
        let mut row = raw.to_vec();
        row.resize(row_bytes, 0);
        match bits {
            1 if colors == 1 => {
                let mut carry = 0;
                for byte in &mut row {
                    let mut value = *byte ^ carry;
                    value ^= value >> 1;
                    value ^= value >> 2;
                    value ^= value >> 4;
                    carry = (value & 1) << 7;
                    *byte = value;
                }
            }
            8 => {
                for index in colors..row_bytes {
                    row[index] = row[index].wrapping_add(row[index - colors]);
                }
            }
            16 => {
                let pixel = colors * 2;
                for index in (pixel..row_bytes.saturating_sub(1)).step_by(2) {
                    let left = u16::from_be_bytes([row[index - pixel], row[index - pixel + 1]]);
                    let sum = u16::from_be_bytes([row[index], row[index + 1]]).wrapping_add(left);
                    row[index..index + 2].copy_from_slice(&sum.to_be_bytes());
                }
            }
            _ => row = tiff_packed(&row, colors, bits, columns),
        }
        row.resize(row_bytes, 0);
        out.extend(&row);
    }
    out
}

fn tiff_packed(raw: &[u8], colors: usize, bits: u32, columns: usize) -> Vec<u8> {
    let bits = bits.min(8);
    let mask = (1u32 << bits) - 1;
    let mut row = Vec::with_capacity(raw.len());
    let mut components = vec![0u32; colors];
    let (mut input, mut input_bits, mut output, mut output_bits) = (0u32, 0, 0u32, 0);
    let mut bytes = raw.iter();
    for _ in 0..columns {
        for component in &mut components {
            if input_bits < bits {
                input = input << 8 | u32::from(bytes.next().copied().unwrap_or(0));
                input_bits += 8;
            }
            *component = component.wrapping_add(input >> (input_bits - bits)) & mask;
            input_bits -= bits;
            output = output << bits | *component;
            output_bits += bits;
            if output_bits >= 8 {
                row.push((output >> (output_bits - 8)) as u8);
                output_bits -= 8;
            }
        }
    }
    if output_bits > 0 {
        let rest = 8 - output_bits;
        row.push(((output << rest) + (input & ((1 << rest) - 1))) as u8);
    }
    row
}

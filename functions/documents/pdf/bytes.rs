/// Big-endian reads over a font file. Past the end a 16-bit read gives -1, as in pdf.js.
#[derive(Clone)]
pub struct Bytes<'a> {
    pub data: &'a [u8],
    pub pos: usize,
}

impl<'a> Bytes<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    pub fn byte(&mut self) -> i32 {
        let byte = self.data.get(self.pos);
        self.pos += usize::from(byte.is_some());
        byte.map_or(-1, |byte| i32::from(*byte))
    }

    pub fn int32(&mut self) -> i32 {
        (0..4).fold(0i32, |value, _| {
            value.wrapping_shl(8).wrapping_add(self.byte())
        })
    }

    /// The next bytes, or all that are left when the length is zero.
    pub fn take(&mut self, length: usize) -> &'a [u8] {
        let start = self.pos.min(self.data.len());
        let end = match length {
            0 => self.data.len(),
            _ => self.data.len().min(start.saturating_add(length)),
        };
        self.pos = end;
        &self.data[start..end]
    }

    pub fn uint16(&mut self) -> i32 {
        let (high, low) = (self.byte(), self.byte());
        if high < 0 || low < 0 {
            return -1;
        }
        high << 8 | low
    }
}

/// `bytesToString`.
pub fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| char::from(*byte)).collect()
}

use serde_json::{Map, Number, Value, ser::Formatter};
use std::io;

const DAY_MS: i64 = 86_400_000;
const MAX_DATE_MS: i64 = 8_640_000_000_000_000;
// V8 has no depth limit; this one keeps a hostile body from overflowing the stack.
const MAX_DEPTH: usize = 512;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

struct JsFormatter;

struct Parser<'a> {
    at: usize,
    source: &'a str,
}

impl Formatter for JsFormatter {
    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format(value).as_bytes())
    }
}

impl Parser<'_> {
    fn array(&mut self, depth: usize) -> Result<Value, String> {
        let mut items = Vec::new();
        self.at += 1;
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.at += 1;
            return Ok(Value::Array(items));
        }
        loop {
            items.push(self.value(depth + 1)?);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.at += 1,
                Some(b']') => {
                    self.at += 1;
                    return Ok(Value::Array(items));
                }
                _ => return Err(self.expected("Expected ',' or ']' after array element in JSON")),
            }
        }
    }

    fn escape(&mut self, text: &mut String) -> Result<(), String> {
        self.at += 1;
        let escaped = match self.peek() {
            None => return Err(self.unexpected()),
            Some(b'"') => '"',
            Some(b'\\') => '\\',
            Some(b'/') => '/',
            Some(b'b') => '\u{8}',
            Some(b'f') => '\u{c}',
            Some(b'n') => '\n',
            Some(b'r') => '\r',
            Some(b't') => '\t',
            Some(b'u') => {
                let unit = self.hex_unit()?;
                text.push(self.surrogate_pair(unit)?);
                return Ok(());
            }
            _ => return Err(self.expected("Bad escaped character in JSON")),
        };
        self.at += 1;
        text.push(escaped);

        Ok(())
    }

    /// An error that names its position, counted in UTF-16 units as V8 does.
    fn expected(&self, message: &str) -> String {
        let before = &self.source[..self.at];
        let lines = before.replace("\r\n", "\n").replace('\r', "\n");
        let line = lines.matches('\n').count() + 1;
        let column = len(lines.rsplit('\n').next().unwrap_or("")) + 1;

        format!(
            "{message} at position {} (line {line} column {column})",
            len(before)
        )
    }

    /// Reads the four hex digits after `\u`.
    fn hex_unit(&mut self) -> Result<u32, String> {
        self.at += 1;
        let mut unit = 0;
        for _ in 0..4 {
            let digit = self
                .peek()
                .and_then(|byte| char::from(byte).to_digit(16))
                .ok_or_else(|| self.expected("Bad Unicode escape in JSON"))?;
            unit = unit * 16 + digit;
            self.at += 1;
        }

        Ok(unit)
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, String> {
        for byte in word.bytes() {
            if self.peek() != Some(byte) {
                return Err(self.unexpected());
            }
            self.at += 1;
        }

        Ok(value)
    }

    fn number(&mut self) -> Result<Value, String> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
            if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(self.expected("No number after minus sign in JSON"));
            }
        }
        if self.peek() == Some(b'0') {
            self.at += 1;
            if self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(self.expected("Unexpected number in JSON"));
            }
        }
        self.skip_digits();
        if self.peek() == Some(b'.') {
            self.at += 1;
            if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(self.expected("Unterminated fractional number in JSON"));
            }
            self.skip_digits();
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if !self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                return Err(self.expected("Exponent part is missing a number in JSON"));
            }
            self.skip_digits();
        }

        Ok(number(
            self.source[start..self.at].parse().unwrap_or(f64::MAX),
        ))
    }

    fn object(&mut self, depth: usize) -> Result<Value, String> {
        let mut fields = Map::new();
        self.at += 1;
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.at += 1;
            return Ok(Value::Object(fields));
        }
        if self.peek() != Some(b'"') {
            return Err(self.expected("Expected property name or '}' in JSON"));
        }
        loop {
            let key = self.string()?;
            self.skip_whitespace();
            if self.peek() != Some(b':') {
                return Err(self.expected("Expected ':' after property name in JSON"));
            }
            self.at += 1;
            let value = self.value(depth + 1)?;
            fields.insert(key, value);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.at += 1,
                Some(b'}') => {
                    self.at += 1;
                    return Ok(Value::Object(fields));
                }
                _ => return Err(self.expected("Expected ',' or '}' after property value in JSON")),
            }
            self.skip_whitespace();
            if self.peek() != Some(b'"') {
                return Err(self.expected("Expected double-quoted property name in JSON"));
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.source.as_bytes().get(self.at).copied()
    }

    fn skip_digits(&mut self) {
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.at += 1;
        }
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn string(&mut self) -> Result<String, String> {
        let mut text = String::new();
        self.at += 1;
        loop {
            let start = self.at;
            while self
                .peek()
                .is_some_and(|byte| byte != b'"' && byte != b'\\' && byte >= 0x20)
            {
                self.at += 1;
            }
            text.push_str(&self.source[start..self.at]);
            match self.peek() {
                None => return Err(self.expected("Unterminated string in JSON")),
                Some(b'"') => {
                    self.at += 1;
                    return Ok(text);
                }
                Some(b'\\') => self.escape(&mut text)?,
                _ => return Err(self.expected("Bad control character in string literal in JSON")),
            }
        }
    }

    /// Joins an escaped surrogate pair. Rust strings cannot hold an unpaired half, so one becomes
    /// U+FFFD, which is what DynamoDB, S3 and SQS store for it too.
    fn surrogate_pair(&mut self, unit: u32) -> Result<char, String> {
        if !(0xd800..0xdc00).contains(&unit) || !self.source[self.at..].starts_with("\\u") {
            return Ok(char::from_u32(unit).unwrap_or(char::REPLACEMENT_CHARACTER));
        }
        let second = self.at;
        self.at += 1;
        let low = self.hex_unit()?;
        if (0xdc00..0xe000).contains(&low) {
            let code = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
            return Ok(char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER));
        }
        self.at = second;

        Ok(char::REPLACEMENT_CHARACTER)
    }

    /// V8's message for a character that cannot start or continue a value, with its excerpt.
    fn unexpected(&self) -> String {
        let Some(token) = self.source[self.at..].chars().next() else {
            return "Unexpected end of JSON input".to_owned();
        };
        if matches!(
            self.source,
            "Infinity" | "NaN" | "undefined" | "[object Object]"
        ) {
            return format!("\"{}\" is not valid JSON", self.source);
        }
        let units: Vec<u16> = self.source.encode_utf16().collect();
        let position = len(&self.source[..self.at]);
        let (mut start, mut end) = (0, units.len());
        if units.len() > 20 {
            start = position.saturating_sub(10);
            if position + 10 < units.len() {
                end = position + 10;
            }
        }
        let excerpt = String::from_utf16_lossy(&units[start..end]);
        let before = if units.len() > 20 && position >= 10 {
            "..."
        } else {
            ""
        };
        let after = if end < units.len() { "..." } else { "" };

        format!("Unexpected token '{token}', {before}\"{excerpt}\"{after} is not valid JSON")
    }

    fn value(&mut self, depth: usize) -> Result<Value, String> {
        self.skip_whitespace();
        if depth > MAX_DEPTH {
            return Err("Maximum nesting depth exceeded".to_owned());
        }
        match self.peek() {
            Some(b'"') => self.string().map(Value::String),
            Some(b'[') => self.array(depth),
            Some(b'{') => self.object(depth),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(b't') => self.literal("true", Value::Bool(true)),
            Some(b'f') => self.literal("false", Value::Bool(false)),
            Some(b'n') => self.literal("null", Value::Null),
            _ => Err(self.unexpected()),
        }
    }
}

/// Date.prototype.toISOString for the years 0 to 9999.
pub fn iso(ms: i64) -> String {
    let (year, month, day) = date_of(ms);
    let time = ms.rem_euclid(DAY_MS);

    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1000 % 60,
        time % 1000
    )
}

/// String.prototype.length: UTF-16 units, not bytes or characters.
pub fn len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// A JavaScript number as JSON holds it: a whole number prints without a fraction.
pub fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        return Value::from(value as i64);
    }

    // JSON has no infinity, so an overflowing literal such as 1e999 becomes the largest number.
    Value::Number(Number::from_f64(value.clamp(f64::MIN, f64::MAX)).unwrap_or(Number::from(0)))
}

/// JSON.parse, with V8's error messages, since the API returns them.
pub fn parse(source: &str) -> Result<Value, String> {
    let mut parser = Parser { at: 0, source };
    let value = parser.value(0)?;
    parser.skip_whitespace();
    if parser.at < source.len() {
        return Err(parser.expected("Unexpected non-whitespace character after JSON"));
    }

    Ok(value)
}

/// Date.parse for ISO 8601 text in milliseconds, or None where JavaScript gives NaN.
/// A date alone is UTC, and so is a time without an offset, as Lambda runs in UTC.
pub fn parse_date(text: &str) -> Option<i64> {
    let (date, time) = text
        .split_once('T')
        .map_or((text, None), |(date, time)| (date, Some(time)));
    let mut fields = date.split('-');
    let year = digits(fields.next()?, 4)?;
    let month = fields.next().map_or(Some(1), |field| digits(field, 2))?;
    let day = fields.next().map_or(Some(1), |field| digits(field, 2))?;
    if fields.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let midnight = days_from_civil(year, month, day) * DAY_MS;
    let ms = midnight + time.map_or(Some(0), parse_time)?;

    (ms.abs() <= MAX_DATE_MS).then_some(ms)
}

/// JSON.stringify without indentation.
pub fn stringify(value: &Value) -> String {
    let mut out = Vec::with_capacity(256);
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, JsFormatter);
    serde::Serialize::serialize(value, &mut serializer).expect("a JSON value always serializes");

    String::from_utf8(out).expect("JSON output is UTF-8")
}

/// String.prototype.trim: unlike Rust's, it strips U+FEFF and keeps U+0085.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_whitespace)
}

/// What JavaScript's `\s` and trim treat as whitespace.
pub fn is_whitespace(char: char) -> bool {
    char == '\u{feff}' || (char.is_whitespace() && char != '\u{85}')
}

/// Days from 1970-01-01 to a proleptic Gregorian date.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;

    era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468
}

/// The UTC year, month (1 to 12) and day of a time.
pub fn date_of(ms: i64) -> (i64, i64, i64) {
    let days = ms.div_euclid(DAY_MS) + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let month = if shifted < 10 {
        shifted + 3
    } else {
        shifted - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);

    (year, month, day_of_year - (153 * shifted + 2) / 5 + 1)
}

/// The number of days in a month, 1 to 12.
pub fn days_in_month(year: i64, month: i64) -> i64 {
    let (next_year, next) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };

    days_from_civil(next_year, next, 1) - days_from_civil(year, month, 1)
}

fn digits(text: &str, count: usize) -> Option<i64> {
    (text.len() == count && text.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// Milliseconds after midnight UTC for `HH:mm`, `HH:mm:ss` or `HH:mm:ss.sss` with an optional offset.
fn parse_time(text: &str) -> Option<i64> {
    let (clock, offset) = match text.find(['Z', '+', '-']) {
        None => (text, 0),
        Some(at) if &text[at..] == "Z" => (&text[..at], 0),
        Some(at) => {
            let (hours, minutes) = text[at + 1..].split_once(':')?;
            let (hours, minutes) = (digits(hours, 2)?, digits(minutes, 2)?);
            if hours > 23 || minutes > 59 {
                return None;
            }
            let sign = if text[at..].starts_with('-') { -1 } else { 1 };
            (&text[..at], sign * (hours * 60 + minutes) * 60_000)
        }
    };
    let mut fields = clock.split(':');
    let hours = digits(fields.next()?, 2)?;
    let minutes = digits(fields.next()?, 2)?;
    let (seconds, fraction) = match fields.next() {
        None => (0, 0),
        Some(field) => {
            let (seconds, fraction) = field.split_once('.').unwrap_or((field, "0"));
            digits(fraction, fraction.len()).filter(|_| !fraction.is_empty())?;
            let padded = format!("{fraction:0<3}");
            (digits(seconds, 2)?, padded[..3].parse().ok()?)
        }
    };
    let ms = ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
    let whole_day = hours == 24 && ms == DAY_MS;
    if fields.next().is_some() || minutes > 59 || seconds > 59 || (hours > 23 && !whole_day) {
        return None;
    }

    Some(ms - offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_bad_json_like_v8() {
        // Recorded from Node 22's JSON.parse.
        for line in include_str!("v8-json-errors.jsonl").lines() {
            let case: Vec<String> = serde_json::from_str(line).unwrap();
            let message = parse(&case[0]).err().unwrap_or("OK".to_owned());
            assert_eq!(message, case[1], "{:?}", case[0]);
        }
    }

    #[test]
    fn prints_numbers_like_javascript() {
        let value = parse(r#"[1.0,1e21,0.1,-0,1e-7,123456789012345680000,5e-324,"\ud83d\ude00"]"#);
        assert_eq!(
            stringify(&value.unwrap()),
            r#"[1,1e+21,0.1,0,1e-7,123456789012345680000,5e-324,"😀"]"#
        );
    }

    #[test]
    fn round_trips_dates_and_refuses_what_javascript_refuses() {
        for (text, ms) in [
            ("2026-01-01T00:00:00.000Z", 1_767_225_600_000),
            ("2024-02-29T23:59:59.999Z", 1_709_251_199_999),
            ("1969-12-31T23:59:59.999Z", -1),
            ("0000-01-01T00:00:00.000Z", -62_167_219_200_000),
        ] {
            assert_eq!(parse_date(text), Some(ms));
            assert_eq!(iso(ms), text);
        }
        assert_eq!(
            parse_date("2026-01-01T02:00+02:00"),
            Some(1_767_225_600_000)
        );
        // JavaScript rolls a day past the end of a month into the next one.
        assert_eq!(parse_date("2026-02-30"), Some(1_772_409_600_000));
        assert_eq!(parse_date("2026"), Some(1_767_225_600_000));
        for text in [
            "",
            "2026-13-01",
            "2026-02-32",
            "2026-01-01T25:00Z",
            "2026-01-01T",
            "x",
        ] {
            assert_eq!(parse_date(text), None, "{text}");
        }
    }
}

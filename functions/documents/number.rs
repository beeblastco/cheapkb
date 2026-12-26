use cheapkb_logic::js::trim;

/// JavaScript's `Number(text)`, with NaN for text that is no number.
pub fn number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if text
            .get(..2)
            .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
        {
            let digits = &text[2..];
            let is_valid = !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix));
            return if is_valid {
                parse_int(digits, radix).unwrap_or(f64::NAN)
            } else {
                f64::NAN
            };
        }
    }
    match text.trim_start_matches(['+', '-']) {
        "Infinity" if text.len() <= 9 => {
            if text.starts_with('-') {
                f64::NEG_INFINITY
            } else {
                f64::INFINITY
            }
        }
        // Rust also reads names such as "inf" and "nan", which JavaScript does not.
        _ if text
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E')) =>
        {
            text.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

/// JavaScript's `parseFloat(text)`: the longest leading number, or NaN when there is none.
pub fn parse_float(text: &str) -> f64 {
    let text = trim(text);
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned.starts_with("Infinity") {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    let digits = |from: usize| {
        let rest = unsigned.as_bytes()[from..].iter();
        from + rest.take_while(|byte| byte.is_ascii_digit()).count()
    };
    let mut end = digits(0);
    if unsigned.as_bytes().get(end) == Some(&b'.') {
        end = digits(end + 1);
    }
    let sign = text.len() - unsigned.len();
    let mantissa = end;
    if unsigned
        .as_bytes()
        .get(end)
        .is_some_and(|byte| matches!(byte, b'e' | b'E'))
    {
        let signed = unsigned.as_bytes().get(end + 1);
        let from = end + 1 + usize::from(signed.is_some_and(|byte| matches!(byte, b'+' | b'-')));
        if from < unsigned.len() && digits(from) > from {
            end = digits(from);
        }
    }
    text[..sign + end]
        .parse()
        .or_else(|_| text[..sign + mantissa].parse())
        .unwrap_or(f64::NAN)
}

/// JavaScript's `parseInt(text, radix)`: the leading digits, or None when there are none.
pub fn parse_int(text: &str, radix: u32) -> Option<f64> {
    let text = trim(text);
    let (sign, digits) = match text.strip_prefix('-') {
        Some(digits) => (-1.0, digits),
        None => (1.0, text.strip_prefix('+').unwrap_or(text)),
    };
    let digits = match digits.get(..2) {
        Some("0x" | "0X") if radix == 16 => &digits[2..],
        _ => digits,
    };
    let mut value = None;
    for digit in digits.chars().map_while(|c| c.to_digit(radix)) {
        value = Some(value.unwrap_or(0.0) * f64::from(radix) + f64::from(digit));
    }

    value.map(|value| sign * value)
}

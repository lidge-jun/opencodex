use crate::json_doc::JsonError;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Format an IEEE 754 binary64 number using exact ECMA-262 6.1.6.1.20 `Number::toString`
/// semantics for `JSON.stringify` (`NaN` / `±Infinity` -> `"null"`, `-0.0` -> `"0"`, `1.0` -> `"1"`).
pub(crate) fn write_js_number(value: f64, out: &mut String) {
    if !value.is_finite() {
        out.push_str("null");
        return;
    }
    if value == 0.0 {
        out.push('0');
        return;
    }
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        let mut buf = itoa::Buffer::new();
        out.push_str(buf.format(value as i64));
        return;
    }
    let abs = if value.is_sign_negative() {
        out.push('-');
        -value
    } else {
        value
    };
    write_positive_finite_ecma(abs, out);
}

fn write_positive_finite_ecma(abs: f64, out: &mut String) {
    let mut ryu_buf = ryu::Buffer::new();
    let formatted = ryu_buf.format_finite(abs);

    let (mantissa, exp) = match formatted.find(['e', 'E']) {
        Some(idx) => {
            let exp = parse_i32_ascii(&formatted.as_bytes()[idx + 1..]);
            (&formatted.as_bytes()[..idx], exp)
        }
        None => (formatted.as_bytes(), 0),
    };

    let mut raw = [0u8; 32];
    let mut raw_len = 0usize;
    let mut dot_index: Option<usize> = None;
    for &b in mantissa {
        if b == b'.' {
            dot_index = Some(raw_len);
        } else if raw_len < raw.len() {
            raw[raw_len] = b;
            raw_len += 1;
        }
    }
    let dot_pos = dot_index.unwrap_or(raw_len);

    let mut lead = 0usize;
    while lead < raw_len && raw[lead] == b'0' {
        lead += 1;
    }
    let mut end = raw_len;
    while end > lead && raw[end - 1] == b'0' {
        end -= 1;
    }
    let sig = &raw[lead..end];
    let k = sig.len() as i32;
    let n = (dot_pos as i32 - lead as i32) + exp;

    if k <= n && n <= 21 {
        push_ascii_digits(sig, out);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        push_ascii_digits(&sig[..split], out);
        out.push('.');
        push_ascii_digits(&sig[split..], out);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        push_ascii_digits(sig, out);
    } else {
        out.push(sig[0] as char);
        if sig.len() > 1 {
            out.push('.');
            push_ascii_digits(&sig[1..], out);
        }
        out.push('e');
        let sci_exp = n - 1;
        if sci_exp >= 0 {
            out.push('+');
        }
        let mut exp_buf = itoa::Buffer::new();
        out.push_str(exp_buf.format(sci_exp));
    }
}

fn push_ascii_digits(digits: &[u8], out: &mut String) {
    if let Ok(text) = std::str::from_utf8(digits) {
        out.push_str(text);
    }
}

fn parse_i32_ascii(bytes: &[u8]) -> i32 {
    let (neg, rest) = match bytes.first() {
        Some(b'-') => (true, &bytes[1..]),
        Some(b'+') => (false, &bytes[1..]),
        _ => (false, bytes),
    };
    let mut acc: i32 = 0;
    for &b in rest {
        acc = acc.saturating_mul(10).saturating_add(i32::from(b - b'0'));
    }
    if neg { -acc } else { acc }
}

/// Validate RFC 8259 JSON number syntax starting at `start` and parse as IEEE 754 `f64`.
/// Returns `(value, next_offset)`.
pub(crate) fn scan_and_parse_number(input: &str, start: usize) -> Result<(f64, usize), JsonError> {
    let bytes = input.as_bytes();
    let mut pos = start;

    if bytes.get(pos) == Some(&b'-') {
        pos += 1;
    }
    match bytes.get(pos) {
        Some(b'0') => {
            pos += 1;
            if matches!(bytes.get(pos), Some(b'0'..=b'9')) {
                return Err(JsonError::InvalidNumber { offset: start });
            }
        }
        Some(b'1'..=b'9') => {
            pos += 1;
            while matches!(bytes.get(pos), Some(b'0'..=b'9')) {
                pos += 1;
            }
        }
        _ => return Err(JsonError::InvalidNumber { offset: start }),
    }

    if bytes.get(pos) == Some(&b'.') {
        pos += 1;
        if !matches!(bytes.get(pos), Some(b'0'..=b'9')) {
            return Err(JsonError::InvalidNumber { offset: start });
        }
        while matches!(bytes.get(pos), Some(b'0'..=b'9')) {
            pos += 1;
        }
    }

    if matches!(bytes.get(pos), Some(b'e' | b'E')) {
        pos += 1;
        if matches!(bytes.get(pos), Some(b'+' | b'-')) {
            pos += 1;
        }
        if !matches!(bytes.get(pos), Some(b'0'..=b'9')) {
            return Err(JsonError::InvalidNumber { offset: start });
        }
        while matches!(bytes.get(pos), Some(b'0'..=b'9')) {
            pos += 1;
        }
    }

    let slice = &input[start..pos];
    let parsed = slice
        .parse::<f64>()
        .map_err(|_| JsonError::InvalidNumber { offset: start })?;
    Ok((parsed, pos))
}

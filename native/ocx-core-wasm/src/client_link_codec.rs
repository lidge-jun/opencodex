//! Pure zero-I/O base64url decoder and strict JSON structure/duplicate-key
//! scanner for `client_link`.

use std::collections::HashSet;

use crate::client_link::{LinkError, LinkErrorCode, MAX_BASE64URL_LEN, MAX_DECODED_BYTES};

pub(crate) const MAX_JSON_DEPTH: usize = 16;

pub(crate) fn decode_base64url(input: &str) -> Result<Vec<u8>, LinkError> {
    if input.is_empty() {
        return Err(LinkError::new(
            LinkErrorCode::InvalidBase64,
            "deep link data parameter must be non-empty",
        ));
    }
    if input.len() > MAX_BASE64URL_LEN {
        return Err(LinkError::new(
            LinkErrorCode::PayloadTooLarge,
            "deep link payload exceeds 16 KiB limit",
        ));
    }

    let raw = input.as_bytes();
    let mut pad = 0usize;
    let mut end = raw.len();
    while end > 0 && raw[end - 1] == b'=' {
        pad += 1;
        end -= 1;
    }
    if pad > 2 || (pad > 0 && !raw.len().is_multiple_of(4)) {
        return Err(LinkError::new(
            LinkErrorCode::InvalidBase64,
            "deep link base64url padding is invalid",
        ));
    }
    let body = &raw[..end];
    if body.len() % 4 == 1 {
        return Err(LinkError::new(
            LinkErrorCode::InvalidBase64,
            "deep link base64url length is invalid",
        ));
    }

    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    };

    let mut out = Vec::with_capacity((body.len() * 3) / 4);
    let mut chunks = body.chunks_exact(4);
    for chunk in &mut chunks {
        let (Some(a), Some(b), Some(c), Some(d)) =
            (val(chunk[0]), val(chunk[1]), val(chunk[2]), val(chunk[3]))
        else {
            return Err(LinkError::new(
                LinkErrorCode::InvalidBase64,
                "deep link data contains non-base64url characters",
            ));
        };
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }

    let rem = chunks.remainder();
    match rem.len() {
        0 => {}
        2 => {
            let (Some(a), Some(b)) = (val(rem[0]), val(rem[1])) else {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidBase64,
                    "deep link data contains non-base64url characters",
                ));
            };
            if (b & 0x0f) != 0 {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidBase64,
                    "deep link base64url has non-canonical trailing bits",
                ));
            }
            out.push((a << 2) | (b >> 4));
        }
        3 => {
            let (Some(a), Some(b), Some(c)) = (val(rem[0]), val(rem[1]), val(rem[2])) else {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidBase64,
                    "deep link data contains non-base64url characters",
                ));
            };
            if (c & 0x03) != 0 {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidBase64,
                    "deep link base64url has non-canonical trailing bits",
                ));
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        }
        _ => {
            return Err(LinkError::new(
                LinkErrorCode::InvalidBase64,
                "deep link base64url length is invalid",
            ));
        }
    }

    if out.len() > MAX_DECODED_BYTES {
        return Err(LinkError::new(
            LinkErrorCode::PayloadTooLarge,
            "deep link payload exceeds 16 KiB limit",
        ));
    }
    Ok(out)
}

struct JsonScanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonScanner<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn scan_string(&mut self) -> Result<String, LinkError> {
        if self.pos >= self.bytes.len() || self.bytes[self.pos] != b'"' {
            return Err(LinkError::new(
                LinkErrorCode::InvalidJson,
                "expected JSON string",
            ));
        }
        let start = self.pos;
        self.pos += 1;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'\\' {
                self.pos += 2;
                if self.pos > self.bytes.len() {
                    return Err(LinkError::new(
                        LinkErrorCode::InvalidJson,
                        "unterminated JSON string escape",
                    ));
                }
            } else if b == b'"' {
                self.pos += 1;
                return serde_json::from_str::<String>(&self.src[start..self.pos]).map_err(|_| {
                    LinkError::new(LinkErrorCode::InvalidJson, "invalid JSON string literal")
                });
            } else if b < 0x20 {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "unescaped control character in JSON string",
                ));
            } else {
                self.pos += 1;
            }
        }
        Err(LinkError::new(
            LinkErrorCode::InvalidJson,
            "unterminated JSON string",
        ))
    }

    fn scan_value(&mut self, depth: usize) -> Result<(), LinkError> {
        if depth > MAX_JSON_DEPTH {
            return Err(LinkError::new(
                LinkErrorCode::NestingLimitExceeded,
                "deep link JSON exceeds maximum nesting depth",
            ));
        }
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return Err(LinkError::new(
                LinkErrorCode::InvalidJson,
                "unexpected end of JSON input",
            ));
        }
        match self.bytes[self.pos] {
            b'{' => self.scan_object(depth + 1),
            b'[' => self.scan_array(depth + 1),
            b'"' => {
                let _ = self.scan_string()?;
                Ok(())
            }
            b't' => self.expect_literal(b"true"),
            b'f' => self.expect_literal(b"false"),
            b'n' => self.expect_literal(b"null"),
            b'-' | b'0'..=b'9' => self.scan_number(),
            _ => Err(LinkError::new(
                LinkErrorCode::InvalidJson,
                "unexpected token in JSON payload",
            )),
        }
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), LinkError> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(LinkError::new(
                LinkErrorCode::InvalidJson,
                "invalid JSON literal",
            ))
        }
    }

    fn scan_number(&mut self) -> Result<(), LinkError> {
        if self.bytes[self.pos] == b'-' {
            self.pos += 1;
        }
        let digit_start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        if self.pos == digit_start {
            return Err(LinkError::new(
                LinkErrorCode::InvalidJson,
                "invalid JSON number",
            ));
        }
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'.' {
            self.pos += 1;
            let frac_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
            if self.pos == frac_start {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "invalid JSON fractional number",
                ));
            }
        }
        if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'e' | b'E') {
            self.pos += 1;
            if self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b'+' | b'-') {
                self.pos += 1;
            }
            let exp_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
            if self.pos == exp_start {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "invalid JSON exponent",
                ));
            }
        }
        Ok(())
    }

    fn scan_object(&mut self, depth: usize) -> Result<(), LinkError> {
        self.pos += 1;
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'}' {
            self.pos += 1;
            return Ok(());
        }
        let mut keys = HashSet::new();
        loop {
            self.skip_ws();
            let key = self.scan_string()?;
            if !keys.insert(key) {
                return Err(LinkError::new(
                    LinkErrorCode::DuplicateKey,
                    "deep link JSON contains duplicate object keys",
                ));
            }
            self.skip_ws();
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b':' {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "expected colon in JSON object",
                ));
            }
            self.pos += 1;
            self.scan_value(depth)?;
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "unterminated JSON object",
                ));
            }
            match self.bytes[self.pos] {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Ok(());
                }
                _ => {
                    return Err(LinkError::new(
                        LinkErrorCode::InvalidJson,
                        "expected comma or closing brace in JSON object",
                    ));
                }
            }
        }
    }

    fn scan_array(&mut self, depth: usize) -> Result<(), LinkError> {
        self.pos += 1;
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b']' {
            self.pos += 1;
            return Ok(());
        }
        loop {
            self.scan_value(depth)?;
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err(LinkError::new(
                    LinkErrorCode::InvalidJson,
                    "unterminated JSON array",
                ));
            }
            match self.bytes[self.pos] {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Ok(());
                }
                _ => {
                    return Err(LinkError::new(
                        LinkErrorCode::InvalidJson,
                        "expected comma or closing bracket in JSON array",
                    ));
                }
            }
        }
    }
}

pub(crate) fn check_json_structure(json_text: &str) -> Result<(), LinkError> {
    let mut scanner = JsonScanner::new(json_text);
    scanner.scan_value(0)?;
    scanner.skip_ws();
    if scanner.pos != scanner.bytes.len() {
        return Err(LinkError::new(
            LinkErrorCode::InvalidJson,
            "trailing characters after JSON payload",
        ));
    }
    Ok(())
}

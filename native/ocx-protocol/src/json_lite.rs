//! Minimal zero-dependency RFC 8259 JSON parser and SSE block data extractor.
//!
//! Bounded in nesting depth and total nodes so untrusted upstream SSE payloads
//! cannot cause stack overflow or unbounded allocation. Duplicate object keys
//! are normalized on parse using JavaScript `JSON.parse` last-key-wins semantics.

use std::collections::HashMap;

use crate::sse_field_value;

const MAX_JSON_DEPTH: usize = 64;
const MAX_JSON_NODES: usize = 16_384;
const SMALL_OBJECT_LINEAR_THRESHOLD: usize = 16;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub(crate) fn as_object(&self) -> Option<&[(String, JsonValue)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }

    pub(crate) fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s),
            _ => None,
        }
    }

    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) if n.is_finite() => Some(*n),
            _ => None,
        }
    }

    pub(crate) fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    pub(crate) fn get(&self, key: &str) -> Option<&JsonValue> {
        let entries = self.as_object()?;
        entries
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub(crate) fn has_own(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
}

pub(crate) fn parse_json(input: &str) -> Option<JsonValue> {
    let mut parser = JsonParser {
        src: input,
        bytes: input.as_bytes(),
        pos: 0,
        nodes: 0,
    };
    parser.skip_ws();
    let value = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos == parser.bytes.len() {
        Some(value)
    } else {
        None
    }
}

/// Parse four strictly ASCII hexadecimal digits from `bytes[pos..pos+4]`.
pub(crate) fn parse_hex4_at(bytes: &[u8], pos: &mut usize) -> Option<u16> {
    let slice = bytes.get(*pos..*pos + 4)?;
    if !slice.iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut val: u16 = 0;
    for &b in slice {
        let digit = match b {
            b'0'..=b'9' => u16::from(b - b'0'),
            b'a'..=b'f' => u16::from(b - b'a' + 10),
            b'A'..=b'F' => u16::from(b - b'A' + 10),
            _ => return None,
        };
        val = (val << 4) | digit;
    }
    *pos += 4;
    Some(val)
}

struct JsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    nodes: usize,
}

impl<'a> JsonParser<'a> {
    fn bump_node(&mut self) -> Option<()> {
        self.nodes += 1;
        (self.nodes <= MAX_JSON_NODES).then_some(())
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsonValue> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        self.bump_node()?;
        self.skip_ws();
        let &b = self.bytes.get(self.pos)?;
        match b {
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'"' => self.parse_string().map(JsonValue::String),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsonValue::Number),
            _ => None,
        }
    }

    fn parse_literal(&mut self, lit: &[u8], val: JsonValue) -> Option<JsonValue> {
        if self.bytes.get(self.pos..)?.starts_with(lit) {
            self.pos += lit.len();
            Some(val)
        } else {
            None
        }
    }

    fn parse_array(&mut self, depth: usize) -> Option<JsonValue> {
        self.pos += 1;
        self.skip_ws();
        let mut items = Vec::new();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Some(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.bytes.get(self.pos)? {
                b',' => {
                    self.pos += 1;
                    self.skip_ws();
                }
                b']' => {
                    self.pos += 1;
                    return Some(JsonValue::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Option<JsonValue> {
        self.pos += 1;
        self.skip_ws();
        let mut entries: Vec<(String, JsonValue)> = Vec::new();
        let mut index_map: Option<HashMap<String, usize>> = None;
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Some(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b'"') {
                return None;
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return None;
            }
            self.pos += 1;
            let value = self.parse_value(depth)?;

            // Deduplicate keys using JS JSON.parse last-key-wins semantics without
            // quadratic scans on large objects.
            if let Some(map) = index_map.as_mut() {
                if let Some(&idx) = map.get(&key) {
                    entries[idx].1 = value;
                } else {
                    let idx = entries.len();
                    map.insert(key.clone(), idx);
                    entries.push((key, value));
                }
            } else if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| *k == key) {
                *existing = value;
            } else {
                entries.push((key, value));
                if entries.len() >= SMALL_OBJECT_LINEAR_THRESHOLD {
                    let mut map = HashMap::with_capacity(entries.len() * 2);
                    for (idx, (k, _)) in entries.iter().enumerate() {
                        map.insert(k.clone(), idx);
                    }
                    index_map = Some(map);
                }
            }

            self.skip_ws();
            match self.bytes.get(self.pos)? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(JsonValue::Object(entries));
                }
                _ => return None,
            }
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        let mut run_start = self.pos;

        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    if self.pos > run_start {
                        out.push_str(&self.src[run_start..self.pos]);
                    }
                    self.pos += 1;
                    return Some(out);
                }
                b'\\' => {
                    if self.pos > run_start {
                        out.push_str(&self.src[run_start..self.pos]);
                    }
                    self.pos += 1;
                    let &esc = self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = parse_hex4_at(self.bytes, &mut self.pos)?;
                            if (0xD800..=0xDBFF).contains(&code) {
                                if self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u") {
                                    let saved = self.pos;
                                    self.pos += 2;
                                    let low = parse_hex4_at(self.bytes, &mut self.pos)?;
                                    if (0xDC00..=0xDFFF).contains(&low) {
                                        let combined = 0x10000
                                            + ((u32::from(code) - 0xD800) << 10)
                                            + (u32::from(low) - 0xDC00);
                                        out.push(char::from_u32(combined).unwrap_or('\u{FFFD}'));
                                        run_start = self.pos;
                                        continue;
                                    }
                                    self.pos = saved;
                                }
                                out.push('\u{FFFD}');
                            } else if (0xDC00..=0xDFFF).contains(&code) {
                                out.push('\u{FFFD}');
                            } else {
                                out.push(char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}'));
                            }
                        }
                        _ => return None,
                    }
                    run_start = self.pos;
                }
                0x00..=0x1F => return None,
                _ => {
                    // `self.src` is already valid UTF-8 and ASCII delimiters (< 0x80) never appear
                    // inside multi-byte UTF-8 sequences, so advancing one byte stays O(N) overall.
                    self.pos += 1;
                }
            }
        }
        None
    }

    fn parse_number(&mut self) -> Option<f64> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.bytes.get(self.pos)? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                self.pos += 1;
                while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        self.src[start..self.pos].parse::<f64>().ok()
    }
}

/// Extract joined `data:` field lines from one SSE block, matching `sseDataPayload` in TS.
pub(crate) fn sse_data_payload(block: &str) -> Option<String> {
    let bytes = block.as_bytes();
    let mut result = String::new();
    let mut found = false;
    let mut line_start = 0;

    while line_start < bytes.len() {
        let mut line_end = line_start;
        while line_end < bytes.len() && bytes[line_end] != b'\r' && bytes[line_end] != b'\n' {
            line_end += 1;
        }
        let line = &block[line_start..line_end];
        if let Some(value) = sse_field_value(line, "data") {
            if found {
                result.push('\n');
            } else {
                found = true;
            }
            result.push_str(value);
        }
        line_start = line_end;
        if line_start < bytes.len() {
            line_start += if bytes[line_start] == b'\r' && bytes.get(line_start + 1) == Some(&b'\n')
            {
                2
            } else {
                1
            };
        }
    }

    found.then_some(result)
}

#[cfg(test)]
mod tests {
    use super::{parse_json, sse_data_payload};

    #[test]
    fn parses_objects_surrogates_duplicate_keys_and_strict_hex4() {
        let v = parse_json(r#"{"a":1,"a":2,"s":"hi \uD83D\uDE80","arr":[true,null,-3.5e1]}"#)
            .expect("valid json");
        assert_eq!(v.get("a").and_then(|x| x.as_f64()), Some(2.0));
        assert_eq!(v.as_object().map(|o| o.len()), Some(3));
        assert_eq!(v.get("s").and_then(|x| x.as_str()), Some("hi 🚀"));
        assert!(parse_json(r#"{"s":"\u+061"}"#).is_none());
        assert!(parse_json(r#"{"s":"\uD83D\u+061"}"#).is_none());
        assert!(parse_json(r#"{"s":"\u0061"}"#).is_some());
        assert!(parse_json("{\"a\":}").is_none());
        assert!(parse_json("[1] trailing").is_none());
    }

    #[test]
    fn parses_large_string_linearly() {
        let payload = format!(r#"{{"text":"{}"}}"#, "한a".repeat(32_768));
        let parsed = parse_json(&payload).expect("valid large string");
        assert_eq!(
            parsed.get("text").and_then(|v| v.as_str()).map(|s| s.len()),
            Some(32_768 * 4)
        );
    }

    #[test]
    fn extracts_sse_data_payload_across_line_endings() {
        assert_eq!(
            sse_data_payload("event: x\r\ndata: a\rdata: b\ndata"),
            Some("a\nb\n".to_string())
        );
        assert_eq!(sse_data_payload(": comment\nevent: x"), None);
    }
}

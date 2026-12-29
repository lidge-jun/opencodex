//! Minimal zero-dependency RFC 8259 JSON parser and SSE block data extractor.
//!
//! Bounded in nesting depth and total nodes so untrusted upstream SSE payloads
//! cannot cause stack overflow or unbounded allocation. Duplicate object keys
//! are normalized on parse using JavaScript `JSON.parse` last-key-wins semantics.

use std::collections::HashMap;

use crate::json_cursor::JsonCursor;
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
        entries.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
    }
}

pub(crate) fn parse_json(input: &str) -> Option<JsonValue> {
    let mut parser = JsonParser {
        cursor: JsonCursor::new(input),
        nodes: 0,
    };
    let value = parser.parse_value(0)?;
    parser.cursor.skip_ws();
    parser.cursor.is_eof().then_some(value)
}

struct JsonParser<'a> {
    cursor: JsonCursor<'a>,
    nodes: usize,
}

impl JsonParser<'_> {
    fn bump_node(&mut self) -> Option<()> {
        self.nodes += 1;
        (self.nodes <= MAX_JSON_NODES).then_some(())
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsonValue> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        self.bump_node()?;
        self.cursor.skip_ws();
        match self.cursor.peek()? {
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'"' => self.cursor.parse_string().map(JsonValue::String),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1),
            b'-' | b'0'..=b'9' => self.cursor.parse_number().map(JsonValue::Number),
            _ => None,
        }
    }

    fn parse_literal(&mut self, lit: &[u8], val: JsonValue) -> Option<JsonValue> {
        self.cursor.expect_lit(lit)?;
        Some(val)
    }

    fn parse_array(&mut self, depth: usize) -> Option<JsonValue> {
        self.cursor.advance();
        self.cursor.skip_ws();
        let mut items = Vec::new();
        if self.cursor.peek() == Some(b']') {
            self.cursor.advance();
            return Some(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.cursor.skip_ws();
            match self.cursor.peek()? {
                b',' => {
                    self.cursor.advance();
                    self.cursor.skip_ws();
                }
                b']' => {
                    self.cursor.advance();
                    return Some(JsonValue::Array(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Option<JsonValue> {
        self.cursor.advance();
        self.cursor.skip_ws();
        let mut entries: Vec<(String, JsonValue)> = Vec::new();
        let mut index_map: Option<HashMap<String, usize>> = None;
        if self.cursor.peek() == Some(b'}') {
            self.cursor.advance();
            return Some(JsonValue::Object(entries));
        }
        loop {
            self.cursor.skip_ws();
            let key = self.cursor.parse_string()?;
            self.cursor.skip_ws();
            if self.cursor.peek() != Some(b':') {
                return None;
            }
            self.cursor.advance();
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

            self.cursor.skip_ws();
            match self.cursor.peek()? {
                b',' => self.cursor.advance(),
                b'}' => {
                    self.cursor.advance();
                    return Some(JsonValue::Object(entries));
                }
                _ => return None,
            }
        }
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
    fn cursor_preserves_number_grammar_and_unpaired_surrogates() {
        for invalid in [
            "-",
            "01",
            "1.",
            "1e",
            "1e+",
            "[.2]",
            "true false",
            "[null,]",
        ] {
            assert!(parse_json(invalid).is_none(), "{invalid}");
        }
        assert_eq!(
            parse_json(" \t-1.25E+2\r\n").unwrap().as_f64(),
            Some(-125.0)
        );
        assert_eq!(
            parse_json(r#""\uD800\u0061\uDC00""#).unwrap().as_str(),
            Some("�a�")
        );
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

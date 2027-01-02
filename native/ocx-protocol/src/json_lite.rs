//! Minimal zero-dependency RFC 8259 JSON parser and SSE block data extractor.
//!
//! Bounded in nesting depth and total nodes so untrusted upstream SSE payloads
//! cannot cause stack overflow or unbounded allocation. Duplicate object keys
//! are normalized on parse using JavaScript `JSON.parse` last-key-wins semantics.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::json_cursor::JsonCursor;
use crate::json_veto_scan::{VetoVerdict, scan_nested};
use crate::sse_field_value;

const MAX_JSON_DEPTH: usize = 64;
const MAX_JSON_NODES: usize = 16_384;
const SMALL_OBJECT_LINEAR_THRESHOLD: usize = 16;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    Unsigned(u64),
    Veto(VetoVerdict),
    Opaque,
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

    pub(crate) fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Unsigned(n) => Some(*n),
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
            Self::Unsigned(n) => Some(*n as f64),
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
    let mut parser = JsonParser::new(input, false);
    let value = parser.parse_value(0, Scope::Full)?;
    parser.cursor.skip_ws();
    (parser.cursor.is_eof() && !parser.over_budget()).then_some(value)
}

#[derive(Default)]
pub(crate) struct Spans<'a> {
    pub root: Vec<&'a str>,
    pub response: Vec<&'a str>,
}

pub(crate) struct EventProjection<'a> {
    pub value: JsonValue,
    pub spans: Spans<'a>,
    pub over_budget: bool,
}

pub(crate) fn project_event(input: &str) -> Option<EventProjection<'_>> {
    let mut parser = JsonParser::new(input, true);
    parser.cursor.skip_ws();
    if parser.cursor.peek() != Some(b'{') {
        return None;
    }
    let value = parser.parse_value(0, Scope::Root)?;
    parser.cursor.skip_ws();
    parser.cursor.is_eof().then(|| EventProjection {
        over_budget: parser.over_budget(),
        value,
        spans: parser.spans,
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Scope {
    Full,
    Root,
    Response,
    Carrier(usize),
    Usage,
    Scalar,
}

struct JsonParser<'a> {
    cursor: JsonCursor<'a>,
    spans: Spans<'a>,
    projecting: bool,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str, projecting: bool) -> Self {
        Self {
            cursor: JsonCursor::new(input),
            spans: Spans::default(),
            projecting,
        }
    }

    fn over_budget(&self) -> bool {
        self.cursor.nodes > MAX_JSON_NODES || self.cursor.max_depth > MAX_JSON_DEPTH
    }

    fn parse_value(&mut self, depth: usize, scope: Scope) -> Option<JsonValue> {
        self.cursor.skip_ws();
        if scope == Scope::Full && (depth > MAX_JSON_DEPTH || self.cursor.nodes >= MAX_JSON_NODES) {
            if !self.projecting {
                return None;
            }
            self.cursor.skip_value(depth)?;
            return Some(JsonValue::Null);
        }
        if scope == Scope::Scalar && matches!(self.cursor.peek(), Some(b'{' | b'[')) {
            self.cursor.skip_value(depth)?;
            return Some(JsonValue::Opaque);
        }
        if scope != Scope::Full && self.cursor.peek() == Some(b'[') {
            self.cursor.skip_value(depth)?;
            return Some(JsonValue::Array(vec![]));
        }
        self.cursor.count_value(depth);
        match self.cursor.peek()? {
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'"' => self.cursor.parse_string().map(JsonValue::String),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1, scope),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn number(&mut self) -> Option<JsonValue> {
        let start = self.cursor.pos();
        self.cursor.skip_number()?;
        let raw = self.cursor.since(start);
        if let Ok(n) = raw.parse::<u64>() {
            Some(JsonValue::Unsigned(n))
        } else {
            raw.parse().ok().map(JsonValue::Number)
        }
    }

    fn field(&mut self, key: &str, depth: usize, parent: Scope) -> Option<JsonValue> {
        use Scope::*;
        if parent == Full {
            return self.parse_value(depth, Full);
        }
        let scope = match (parent, key) {
            (Root, "response") => {
                self.spans.response.clear();
                Response
            }
            (Root | Response, "usage") => Usage,
            (Root | Response, "error" | "last_error" | "incomplete_details") => Carrier(depth),
            (Carrier(1), "last_error") if depth == 2 => Carrier(1),
            (Root | Response | Carrier(_), "cause" | "details") => {
                let level = match parent {
                    Carrier(level) => level,
                    _ => depth - 1,
                };
                return scan_nested(&mut self.cursor, key, level, depth).map(JsonValue::Veto);
            }
            (Root | Response, "output") if self.cursor.peek() == Some(b'[') => {
                let start = self.cursor.pos();
                self.cursor.skip_value(depth)?;
                let content = self.cursor.since(start);
                let empty = content[1..content.len() - 1].trim().is_empty();
                return Some(JsonValue::Array(if empty {
                    vec![]
                } else {
                    vec![JsonValue::Null]
                }));
            }
            (Root, "delta") if self.cursor.peek() == Some(b'"') => {
                let start = self.cursor.pos();
                self.cursor.count_value(depth);
                self.cursor.skip_string()?;
                return Some(if self.cursor.pos() == start + 2 {
                    JsonValue::String(String::new())
                } else {
                    JsonValue::Opaque
                });
            }
            (Response, "tools" | "metadata" | "text" | "prompt" | "tool_choice" | "reasoning")
            | (Usage, "input_tokens_details" | "output_tokens_details") => Full,
            _ => Scalar,
        };
        self.parse_value(depth, scope)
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
            let item = self.parse_value(depth, Scope::Full)?;
            if !self.over_budget() {
                items.push(item);
            }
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

    fn parse_object(&mut self, depth: usize, scope: Scope) -> Option<JsonValue> {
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
            self.cursor.skip_ws();
            let start = self.cursor.pos();
            let value = self.field(&key, depth, scope)?;
            let raw = self.cursor.since(start);
            let retain = scope != Scope::Full || !self.over_budget();
            let spans = match scope {
                Scope::Root => Some(&mut self.spans.root),
                Scope::Response => Some(&mut self.spans.response),
                _ => None,
            };

            // Deduplicate keys using JS JSON.parse last-key-wins semantics without
            // quadratic scans on large objects.
            let index = match &index_map {
                Some(map) => map.get(&key).copied(),
                None => entries.iter().position(|(k, _)| *k == key),
            };
            if let Some(idx) = index {
                entries[idx].1 = value;
                if let Some(fields) = spans {
                    fields[idx] = raw;
                }
            } else if retain {
                if let Some(fields) = spans {
                    fields.push(raw);
                }
                if let Some(map) = index_map.as_mut() {
                    map.insert(key.clone(), entries.len());
                }
                entries.push((key, value));
                if entries.len() == SMALL_OBJECT_LINEAR_THRESHOLD {
                    index_map = Some(
                        entries
                            .iter()
                            .enumerate()
                            .map(|(i, (k, _))| (k.clone(), i))
                            .collect(),
                    );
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
    event_fields(block).1.map(Cow::into_owned)
}

pub(crate) fn event_fields(block: &str) -> (Option<&str>, Option<Cow<'_, str>>) {
    let mut name = None;
    let bytes = block.as_bytes();
    let mut result: Option<Cow<'_, str>> = None;
    let mut line_start = 0;

    while line_start < bytes.len() {
        let mut line_end = line_start;
        while line_end < bytes.len() && bytes[line_end] != b'\r' && bytes[line_end] != b'\n' {
            line_end += 1;
        }
        let line = &block[line_start..line_end];
        if let Some(value) = sse_field_value(line, "event") {
            name = Some(value);
        } else if let Some(value) = sse_field_value(line, "data") {
            if let Some(data) = &mut result {
                data.to_mut().push('\n');
                data.to_mut().push_str(value);
            } else {
                result = Some(Cow::Borrowed(value));
            }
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

    (name, result)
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

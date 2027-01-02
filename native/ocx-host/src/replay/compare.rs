#![forbid(unsafe_code)]

use std::collections::HashSet;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayDiff {
    pub checkpoint: String,
    pub stage: String,
    pub pointer: String,
    pub diff_class: String,
    pub first_diff_byte: usize,
    pub len_delta: isize,
    pub fingerprint: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawJson {
    Null,
    Bool(bool),
    Number(String),
    String { raw: String, decoded: String },
    Array(Vec<RawJson>),
    Object(Vec<(String, RawJson)>),
}

impl RawJson {
    pub fn parse(input: &str) -> Result<Self, &'static str> {
        let mut parser = JsonParser::new(input);
        let value = parser.parse_value(0)?;
        parser.skip_ws();
        if parser.pos != parser.bytes.len() {
            return Err("trailing_characters");
        }
        Ok(value)
    }

    pub fn as_object(&self) -> Option<&[(String, RawJson)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&RawJson> {
        self.as_object()?
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub fn wire_text(&self) -> String {
        match self {
            Self::Null => "null".to_owned(),
            Self::Bool(true) => "true".to_owned(),
            Self::Bool(false) => "false".to_owned(),
            Self::Number(raw) => raw.clone(),
            Self::String { raw, .. } => raw.clone(),
            Self::Array(items) => {
                let mut out = String::from("[");
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&item.wire_text());
                }
                out.push(']');
                out
            }
            Self::Object(entries) => {
                let mut out = String::from("{");
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_owned()));
                    out.push(':');
                    out.push_str(&v.wire_text());
                }
                out.push('}');
                out
            }
        }
    }

    pub fn set_object_key_preserving_order(&mut self, target_key: &str, new_value: RawJson) {
        if let Self::Object(entries) = self {
            for (k, v) in entries.iter_mut() {
                if k == target_key {
                    *v = new_value;
                    return;
                }
            }
            entries.push((target_key.to_owned(), new_value));
        }
    }
}

struct JsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

const MAX_PARSE_DEPTH: usize = 256;

impl<'a> JsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<RawJson, &'static str> {
        if depth > MAX_PARSE_DEPTH {
            return Err("max_depth_exceeded");
        }
        self.skip_ws();
        let &ch = self.bytes.get(self.pos).ok_or("unexpected_eof")?;
        match ch {
            b'n' => self.parse_literal(b"null", RawJson::Null),
            b't' => self.parse_literal(b"true", RawJson::Bool(true)),
            b'f' => self.parse_literal(b"false", RawJson::Bool(false)),
            b'"' => self.parse_string(),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err("unexpected_token"),
        }
    }

    fn parse_literal(&mut self, expected: &[u8], out: RawJson) -> Result<RawJson, &'static str> {
        if self.bytes.get(self.pos..self.pos + expected.len()) == Some(expected) {
            self.pos += expected.len();
            Ok(out)
        } else {
            Err("invalid_literal")
        }
    }

    fn parse_string(&mut self) -> Result<RawJson, &'static str> {
        let start = self.pos;
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected_string");
        }
        self.pos += 1;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'\\' => {
                    self.pos += 2;
                    if self.pos > self.bytes.len() {
                        return Err("unterminated_escape");
                    }
                }
                b'"' => {
                    self.pos += 1;
                    let raw = self.src[start..self.pos].to_owned();
                    let decoded: String = serde_json::from_str(&raw).map_err(|_| "bad_string")?;
                    return Ok(RawJson::String { raw, decoded });
                }
                b if b < 0x20 => return Err("control_char_in_string"),
                _ => self.pos += 1,
            }
        }
        Err("unterminated_string")
    }

    fn parse_number(&mut self) -> Result<RawJson, &'static str> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.bytes.get(self.pos) {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err("invalid_number"),
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                return Err("invalid_fraction");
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
                return Err("invalid_exponent");
            }
            while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Ok(RawJson::Number(self.src[start..self.pos].to_owned()))
    }

    fn parse_array(&mut self, depth: usize) -> Result<RawJson, &'static str> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Ok(RawJson::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(RawJson::Array(items));
                }
                _ => return Err("expected_array_delimiter"),
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<RawJson, &'static str> {
        self.pos += 1;
        let mut entries = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Ok(RawJson::Object(entries));
        }
        loop {
            self.skip_ws();
            let RawJson::String { decoded: key, .. } = self.parse_string()? else {
                return Err("expected_object_key");
            };
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return Err("expected_colon");
            }
            self.pos += 1;
            let value = self.parse_value(depth)?;
            entries.push((key, value));
            self.skip_ws();
            match self.bytes.get(self.pos) {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(RawJson::Object(entries));
                }
                _ => return Err("expected_object_delimiter"),
            }
        }
    }
}

pub fn escape_pointer_part(part: &str) -> String {
    part.replace('~', "~0").replace('/', "~1")
}

pub fn build_diff(
    checkpoint: &str,
    stage: &str,
    pointer: String,
    diff_class: &str,
    ts_wire: &str,
    rust_wire: &str,
    detail: &str,
) -> ReplayDiff {
    let a = ts_wire.as_bytes();
    let b = rust_wire.as_bytes();
    let mut first_diff_byte = 0usize;
    while first_diff_byte < a.len()
        && first_diff_byte < b.len()
        && a[first_diff_byte] == b[first_diff_byte]
    {
        first_diff_byte += 1;
    }
    let len_delta = b.len() as isize - a.len() as isize;
    let escaped_pointer = pointer.replace('%', "%25").replace('|', "%7C");
    let fingerprint =
        format!("{stage}|{escaped_pointer}|{first_diff_byte}|{len_delta}|{diff_class}");
    ReplayDiff {
        checkpoint: checkpoint.to_owned(),
        stage: stage.to_owned(),
        pointer,
        diff_class: diff_class.to_owned(),
        first_diff_byte,
        len_delta,
        fingerprint,
        detail: detail.to_owned(),
    }
}

pub fn compare_raw_json(
    stage: &str,
    base_pointer: &str,
    ts: &RawJson,
    rust: &RawJson,
    diffs: &mut Vec<ReplayDiff>,
) {
    match (ts, rust) {
        (RawJson::Null, RawJson::Null) => {}
        (RawJson::Bool(a), RawJson::Bool(b)) if a == b => {}
        (RawJson::Number(a), RawJson::Number(b)) => {
            if a != b {
                diffs.push(build_diff(
                    "numeric_drift",
                    stage,
                    base_pointer.to_owned(),
                    "number",
                    a,
                    b,
                    "numeric representation or value drift",
                ));
            }
        }
        (
            RawJson::String {
                raw: a_raw,
                decoded: a_dec,
            },
            RawJson::String {
                raw: b_raw,
                decoded: b_dec,
            },
        ) => {
            if a_dec != b_dec {
                diffs.push(build_diff(
                    "value_mismatch",
                    stage,
                    base_pointer.to_owned(),
                    "value",
                    a_dec,
                    b_dec,
                    "string value mismatch",
                ));
            } else if a_raw != b_raw {
                diffs.push(build_diff(
                    "string_escape",
                    stage,
                    base_pointer.to_owned(),
                    "escape",
                    a_raw,
                    b_raw,
                    "string escape spelling differs",
                ));
            }
        }
        (RawJson::Array(a_items), RawJson::Array(b_items)) => {
            let max_len = a_items.len().max(b_items.len());
            for idx in 0..max_len {
                let child_ptr = format!("{base_pointer}/{idx}");
                match (a_items.get(idx), b_items.get(idx)) {
                    (Some(av), Some(bv)) => compare_raw_json(stage, &child_ptr, av, bv, diffs),
                    (Some(av), None) => diffs.push(build_diff(
                        "missing_field",
                        stage,
                        child_ptr,
                        "missing",
                        &av.wire_text(),
                        "",
                        "array element missing on rust side",
                    )),
                    (None, Some(bv)) => diffs.push(build_diff(
                        "extra_field",
                        stage,
                        child_ptr,
                        "extra",
                        "",
                        &bv.wire_text(),
                        "extra array element on rust side",
                    )),
                    (None, None) => {}
                }
            }
        }
        (RawJson::Object(a_entries), RawJson::Object(b_entries)) => {
            let a_keys: Vec<&str> = a_entries.iter().map(|(k, _)| k.as_str()).collect();
            let b_keys: Vec<&str> = b_entries.iter().map(|(k, _)| k.as_str()).collect();
            let b_set: HashSet<&str> = b_keys.iter().copied().collect();
            let a_set: HashSet<&str> = a_keys.iter().copied().collect();

            let mut all_keys: Vec<&str> = a_set.union(&b_set).copied().collect();
            all_keys.sort_unstable();

            for key in all_keys {
                let child_ptr = format!("{base_pointer}/{}", escape_pointer_part(key));
                match (ts.get(key), rust.get(key)) {
                    (Some(av), Some(bv)) => compare_raw_json(stage, &child_ptr, av, bv, diffs),
                    (Some(av), None) => diffs.push(build_diff(
                        "missing_field",
                        stage,
                        child_ptr,
                        "missing",
                        &av.wire_text(),
                        "",
                        "object key missing on rust side",
                    )),
                    (None, Some(bv)) => diffs.push(build_diff(
                        "extra_field",
                        stage,
                        child_ptr,
                        "extra",
                        "",
                        &bv.wire_text(),
                        "extra object key on rust side",
                    )),
                    (None, None) => {}
                }
            }

            let a_shared: Vec<&str> = a_keys
                .iter()
                .copied()
                .filter(|k| b_set.contains(k))
                .collect();
            let b_shared: Vec<&str> = b_keys
                .iter()
                .copied()
                .filter(|k| a_set.contains(k))
                .collect();
            if a_shared != b_shared {
                let a_json = serde_json::to_string(&a_shared).unwrap_or_default();
                let b_json = serde_json::to_string(&b_shared).unwrap_or_default();
                let order_ptr = format!("{base_pointer}/keyOrder");
                diffs.push(build_diff(
                    "key_order",
                    stage,
                    order_ptr,
                    "order",
                    &a_json,
                    &b_json,
                    "object key order differs",
                ));
            }
        }
        _ => {
            diffs.push(build_diff(
                "value_mismatch",
                stage,
                base_pointer.to_owned(),
                "value",
                &ts.wire_text(),
                &rust.wire_text(),
                "json value or type mismatch",
            ));
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSseFrame {
    pub event_name: Option<String>,
    pub data: String,
    pub is_done: bool,
    pub terminal_kind: Option<&'static str>,
}

pub fn parse_sse_frames(raw: &str) -> Vec<ParsedSseFrame> {
    let normalized = raw.replace("\r\n", "\n");
    let mut frames = Vec::new();
    for block in normalized.split("\n\n") {
        let trimmed = block.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut event_name: Option<String> = None;
        let mut data_lines = Vec::new();
        for line in block.lines() {
            if line.starts_with(':') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                event_name = Some(rest.trim().to_owned());
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
            }
        }
        if data_lines.is_empty() && event_name.is_none() {
            continue;
        }
        let data = data_lines.join("\n");
        let is_done = data.trim() == "[DONE]";
        let terminal_kind = if is_done {
            None
        } else {
            detect_terminal_kind(event_name.as_deref(), &data)
        };
        frames.push(ParsedSseFrame {
            event_name,
            data,
            is_done,
            terminal_kind,
        });
    }
    frames
}

fn detect_terminal_kind(event_name: Option<&str>, data: &str) -> Option<&'static str> {
    if let Some(name) = event_name {
        match name {
            "response.completed" => return Some("completed"),
            "response.failed" => return Some("failed"),
            "response.incomplete" => return Some("incomplete"),
            _ => {}
        }
    }
    let Ok(parsed) = RawJson::parse(data) else {
        return None;
    };
    let Some(RawJson::String { decoded, .. }) = parsed.get("type") else {
        return None;
    };
    match decoded.as_str() {
        "response.completed" => Some("completed"),
        "response.failed" => Some("failed"),
        "response.incomplete" => Some("incomplete"),
        _ => None,
    }
}

pub fn extract_usage_from_raw(value: &RawJson) -> Option<&RawJson> {
    value
        .get("response")
        .and_then(|resp| resp.get("usage"))
        .or_else(|| value.get("usage"))
        .filter(|u| u.as_object().is_some())
}

pub fn extract_usage_from_sse(frames: &[ParsedSseFrame]) -> Option<RawJson> {
    for frame in frames.iter().rev() {
        if frame.is_done {
            continue;
        }
        if let Ok(parsed) = RawJson::parse(&frame.data)
            && let Some(usage) = extract_usage_from_raw(&parsed)
        {
            return Some(usage.clone());
        }
    }
    None
}

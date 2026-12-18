//! Non-recursive, zero-tree RFC 8259 JSON terminal scanner and cyber-policy classifier.
//!
//! Validates the entire JSON payload in O(N) time without building a `JsonValue`
//! tree for unrelated fields, so valid in-limit terminals with deeply nested or
//! large flat arrays are still recognized with exact last-key-wins semantics.

use crate::json_lite::parse_hex4_at;

pub(crate) const CYBER_POLICY_ERROR_CODE: &str = "cyber_policy";
pub(crate) const CYBER_POLICY_FALLBACK_MESSAGE: &str =
    "Request rejected due to cybersecurity policy";

#[derive(Debug, Clone, Default)]
struct CandidateFields {
    code: Option<String>,
    message: Option<String>,
    error_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CyberPolicyMatch {
    pub(crate) error_type: String,
    pub(crate) message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScannedTerminal {
    pub(crate) event_type: Option<String>,
    pub(crate) policy_error: Option<CyberPolicyMatch>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    Skip,
    Root,
    RootError,
    RootLastError,
    Response,
    ResponseError,
    ResponseIncompleteDetails,
}

impl Slot {
    fn index(self) -> Option<usize> {
        match self {
            Self::RootError => Some(0),
            Self::RootLastError => Some(1),
            Self::ResponseError => Some(2),
            Self::ResponseIncompleteDetails => Some(3),
            Self::Root => Some(4),
            Self::Response => Some(5),
            Self::Skip => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Frame {
    Array { expect_first: bool },
    Object { slot: Slot, expect_first: bool },
}

pub(crate) fn is_cyber_policy_code(code: Option<&str>) -> bool {
    code.is_some_and(|c| c.trim() == CYBER_POLICY_ERROR_CODE)
}

/// Matches `isCyberPolicyMessage` in `src/lib/errors.ts:192-203`.
pub(crate) fn is_cyber_policy_message(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if has_serialized_cyber_policy_code(&lower) || has_kv_cyber_policy_code(&lower) {
        return true;
    }
    if lower.contains("high-risk cybersecurity")
        || lower.contains("high-risk cyber activity")
        || lower.contains("high-risk cyber ")
        || lower.contains("possible cybersecurity risk")
    {
        return true;
    }
    lower.contains("flagged")
        && (lower.contains("cybersecurity") || lower.contains("cyber activity"))
}

fn has_serialized_cyber_policy_code(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let needle = b"\"code\"";
    let mut start = 0;
    while let Some(rel) = lower[start..].find("\"code\"") {
        let mut i = start + rel + needle.len();
        while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
            i += 1;
        }
        if bytes.get(i) == Some(&b':') {
            i += 1;
            while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                i += 1;
            }
            if lower[i..].starts_with("\"cyber_policy\"") {
                return true;
            }
        }
        start += rel + 1;
    }
    false
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_kv_cyber_policy_code(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let needle = "code";
    let mut start = 0;
    while let Some(rel) = lower[start..].find(needle) {
        let pos = start + rel;
        let left_ok = pos == 0 || !is_word_byte(bytes[pos - 1]);
        if left_ok {
            let mut i = pos + needle.len();
            while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                i += 1;
            }
            if matches!(bytes.get(i), Some(b':' | b'=')) {
                i += 1;
                while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                    i += 1;
                }
                if matches!(bytes.get(i), Some(b'"' | b'\'')) {
                    i += 1;
                }
                let tok = "cyber_policy";
                if lower[i..].starts_with(tok) {
                    let end = i + tok.len();
                    if end == bytes.len() || !is_word_byte(bytes[end]) {
                        return true;
                    }
                }
            }
        }
        start = pos + 1;
    }
    false
}

/// Strictly validate an entire JSON object and extract terminal classification
/// fields without allocating a JSON tree for unrelated values.
pub(crate) fn scan_terminal_json(input: &str) -> Option<ScannedTerminal> {
    let mut scanner = TerminalScanner {
        src: input,
        bytes: input.as_bytes(),
        pos: 0,
        candidates: Default::default(),
    };
    scanner.skip_ws();
    if scanner.bytes.get(scanner.pos) != Some(&b'{') {
        return None;
    }
    scanner.scan_root_object()?;
    scanner.skip_ws();
    if scanner.pos != scanner.bytes.len() {
        return None;
    }

    let event_type = scanner.candidates[Slot::Root.index()?].error_type.clone();
    let policy_error = extract_cyber_policy_match(&scanner.candidates);
    Some(ScannedTerminal {
        event_type,
        policy_error,
    })
}

fn extract_cyber_policy_match(candidates: &[CandidateFields; 6]) -> Option<CyberPolicyMatch> {
    for cand in candidates {
        if is_cyber_policy_code(cand.code.as_deref()) {
            let message = cand
                .message
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(CYBER_POLICY_FALLBACK_MESSAGE)
                .to_owned();
            let error_type = cand
                .error_type
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(CYBER_POLICY_ERROR_CODE)
                .to_owned();
            return Some(CyberPolicyMatch {
                error_type,
                message,
            });
        }
    }
    for cand in candidates {
        if let Some(msg) = cand
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && is_cyber_policy_message(msg)
        {
            let error_type = cand
                .error_type
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(CYBER_POLICY_ERROR_CODE)
                .to_owned();
            return Some(CyberPolicyMatch {
                error_type,
                message: msg.to_owned(),
            });
        }
    }
    None
}

struct TerminalScanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    candidates: [CandidateFields; 6],
}

impl<'a> TerminalScanner<'a> {
    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn scan_root_object(&mut self) -> Option<()> {
        self.pos += 1; // '{'
        let mut stack = vec![Frame::Object {
            slot: Slot::Root,
            expect_first: true,
        }];

        while let Some(top) = stack.last_mut() {
            self.skip_ws();
            match *top {
                Frame::Array { expect_first } => {
                    if self.bytes.get(self.pos) == Some(&b']') {
                        self.pos += 1;
                        stack.pop();
                        continue;
                    }
                    if !expect_first {
                        if self.bytes.get(self.pos) != Some(&b',') {
                            return None;
                        }
                        self.pos += 1;
                        self.skip_ws();
                    }
                    *top = Frame::Array {
                        expect_first: false,
                    };
                    self.scan_value(&mut stack, Slot::Skip, None)?;
                }
                Frame::Object { slot, expect_first } => {
                    if self.bytes.get(self.pos) == Some(&b'}') {
                        self.pos += 1;
                        stack.pop();
                        continue;
                    }
                    if !expect_first {
                        if self.bytes.get(self.pos) != Some(&b',') {
                            return None;
                        }
                        self.pos += 1;
                        self.skip_ws();
                    }
                    *top = Frame::Object {
                        slot,
                        expect_first: false,
                    };
                    let key_name = if slot == Slot::Skip {
                        self.skip_string()?;
                        None
                    } else {
                        Some(self.parse_string()?)
                    };
                    self.skip_ws();
                    if self.bytes.get(self.pos) != Some(&b':') {
                        return None;
                    }
                    self.pos += 1;
                    self.skip_ws();

                    let (child_slot, capture_field) = match (slot, key_name.as_deref()) {
                        (Slot::Root, Some("error")) => (Slot::RootError, None),
                        (Slot::Root, Some("last_error")) => (Slot::RootLastError, None),
                        (Slot::Root, Some("response")) => (Slot::Response, None),
                        (Slot::Response, Some("error")) => (Slot::ResponseError, None),
                        (Slot::Response, Some("incomplete_details")) => {
                            (Slot::ResponseIncompleteDetails, None)
                        }
                        (s, Some("type")) if s != Slot::Skip => (Slot::Skip, Some((s, Field::Type))),
                        (s, Some("code")) if s != Slot::Skip => (Slot::Skip, Some((s, Field::Code))),
                        (s, Some("message")) if s != Slot::Skip => {
                            (Slot::Skip, Some((s, Field::Message)))
                        }
                        _ => (Slot::Skip, None),
                    };

                    // Last-key-wins: overwriting a tracked nested object resets its prior fields.
                    if let Some(idx) = child_slot.index() {
                        self.candidates[idx] = CandidateFields::default();
                        if child_slot == Slot::Response {
                            self.candidates[2] = CandidateFields::default();
                            self.candidates[3] = CandidateFields::default();
                        }
                    }
                    self.scan_value(&mut stack, child_slot, capture_field)?;
                }
            }
        }
        Some(())
    }

    fn scan_value(
        &mut self,
        stack: &mut Vec<Frame>,
        child_slot: Slot,
        capture: Option<(Slot, Field)>,
    ) -> Option<()> {
        let &b = self.bytes.get(self.pos)?;
        match b {
            b'{' => {
                self.pos += 1;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                stack.push(Frame::Object {
                    slot: child_slot,
                    expect_first: true,
                });
                Some(())
            }
            b'[' => {
                self.pos += 1;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                stack.push(Frame::Array { expect_first: true });
                Some(())
            }
            b'"' => {
                if let Some((slot, field)) = capture {
                    let s = self.parse_string()?;
                    self.set_field(slot, field, Some(s));
                } else {
                    self.skip_string()?;
                }
                Some(())
            }
            b't' => {
                self.expect_lit(b"true")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'f' => {
                self.expect_lit(b"false")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'n' => {
                self.expect_lit(b"null")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'-' | b'0'..=b'9' => {
                self.skip_number()?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            _ => None,
        }
    }

    fn set_field(&mut self, slot: Slot, field: Field, val: Option<String>) {
        if let Some(idx) = slot.index() {
            match field {
                Field::Type => self.candidates[idx].error_type = val,
                Field::Code => self.candidates[idx].code = val,
                Field::Message => self.candidates[idx].message = val,
            }
        }
    }

    fn expect_lit(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..)?.starts_with(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn skip_string(&mut self) -> Option<()> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return None;
        }
        self.pos += 1;
        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    self.pos += 1;
                    return Some(());
                }
                b'\\' => {
                    self.pos += 1;
                    let &esc = self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        b'u' => {
                            let _ = parse_hex4_at(self.bytes, &mut self.pos)?;
                        }
                        _ => return None,
                    }
                }
                0x00..=0x1F => return None,
                _ => self.pos += 1,
            }
        }
        None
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
                _ => self.pos += 1,
            }
        }
        None
    }

    fn skip_number(&mut self) -> Option<()> {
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
        Some(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Field {
    Type,
    Code,
    Message,
}

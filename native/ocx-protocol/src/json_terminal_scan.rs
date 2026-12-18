//! Non-recursive, zero-tree RFC 8259 JSON terminal scanner and cyber-policy classifier.
//!
//! Validates the entire JSON payload in O(N) time without building a `JsonValue`
//! tree for unrelated fields, matching `terminalStatusFromParsed`,
//! `cyberPolicyTerminalError`, `responsesCompletionError`, and
//! `isUntypedBareUpstreamError` in TypeScript.

use crate::json_cursor::JsonCursor;

pub(crate) const CYBER_POLICY_ERROR_CODE: &str = "cyber_policy";
pub(crate) const CYBER_POLICY_FALLBACK_MESSAGE: &str =
    "Request rejected due to cybersecurity policy";
pub(crate) const NON_REPLAYABLE_COMPLETION_MESSAGE: &str =
    "Upstream reported a non-replayable failed completion.";
const MAX_BARE_CLASS_UTF16_UNITS: usize = 128;

#[derive(Debug, Clone, Default)]
struct CandidateFields {
    code: Option<String>,
    message: Option<String>,
    error_type: Option<String>,
}

impl CandidateFields {
    fn has_nonblank_error_field(&self) -> bool {
        nonblank(self.error_type.as_deref()).is_some()
            || nonblank(self.code.as_deref()).is_some()
            || nonblank(self.message.as_deref()).is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CyberPolicyMatch {
    pub(crate) error_type: String,
    pub(crate) message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScannedTerminal {
    pub(crate) event_type: Option<String>,
    pub(crate) is_untyped_bare_error: bool,
    pub(crate) untyped_bare_is_cyber_policy: bool,
    pub(crate) has_completion_error: bool,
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
    ResponseLastError,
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
            Self::ResponseLastError => Some(6),
            Self::Skip => None,
        }
    }

    fn completion_error_index(self) -> Option<usize> {
        match self {
            Self::RootError => Some(0),
            Self::RootLastError => Some(1),
            Self::ResponseError => Some(2),
            Self::ResponseLastError => Some(3),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Frame {
    Array { expect_first: bool },
    Object { slot: Slot, expect_first: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Field {
    Type,
    Code,
    Message,
}

/// Matches ECMAScript `String.prototype.trim()` WhiteSpace + LineTerminator set
/// (includes `U+FEFF`, excludes `U+0085`).
fn is_es_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub(crate) fn trim_es(s: &str) -> &str {
    s.trim_matches(is_es_whitespace)
}

pub(crate) fn nonblank(s: Option<&str>) -> Option<&str> {
    s.map(trim_es).filter(|t| !t.is_empty())
}

/// Matches `classField` in `src/server/bare-upstream-error.ts:25-30`:
/// rejects identifiers longer than 128 UTF-16 code units.
fn bare_class_code(s: Option<&str>) -> Option<&str> {
    let trimmed = nonblank(s)?;
    (trimmed.encode_utf16().count() <= MAX_BARE_CLASS_UTF16_UNITS).then_some(trimmed)
}

pub(crate) fn is_cyber_policy_code(code: Option<&str>) -> bool {
    nonblank(code) == Some(CYBER_POLICY_ERROR_CODE)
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
        cursor: JsonCursor::new(input),
        candidates: Default::default(),
        has_root_type_key: false,
        root_error_is_object: false,
        completion_string_errors: [false; 4],
    };
    scanner.cursor.skip_ws();
    if scanner.cursor.peek() != Some(b'{') {
        return None;
    }
    scanner.scan_root_object()?;
    scanner.cursor.skip_ws();
    if !scanner.cursor.is_eof() {
        return None;
    }

    let event_type = scanner.candidates[Slot::Root.index()?].error_type.clone();
    let is_untyped_bare_error = !scanner.has_root_type_key && scanner.root_error_is_object;
    // `bareUpstreamError` first-code precedence for untyped bare envelopes:
    // [root.error, root.last_error, response?.error, response?.incomplete_details, root]
    let untyped_first_code = [0, 1, 2, 3, 4]
        .into_iter()
        .find_map(|idx| bare_class_code(scanner.candidates[idx].code.as_deref()));
    let untyped_bare_is_cyber_policy =
        is_untyped_bare_error && is_cyber_policy_code(untyped_first_code);

    // Matches `responsesCompletionError` in `src/lib/errors.ts:132-144`:
    // checks [event.error, event.last_error, response?.error, response?.last_error].
    let has_completion_error = scanner.completion_string_errors.iter().any(|&v| v)
        || [0, 1, 2, 6]
            .into_iter()
            .any(|idx| scanner.candidates[idx].has_nonblank_error_field());

    let policy_error = extract_cyber_policy_match(&scanner.candidates);
    Some(ScannedTerminal {
        event_type,
        is_untyped_bare_error,
        untyped_bare_is_cyber_policy,
        has_completion_error,
        policy_error,
    })
}

fn extract_cyber_policy_match(candidates: &[CandidateFields; 7]) -> Option<CyberPolicyMatch> {
    // Matches `cyberPolicyTerminalError` candidate order in `src/server/relay.ts:667-674`:
    // [root.error, root.last_error, response?.error, response?.incomplete_details, root, response]
    const ORDER: [usize; 6] = [0, 1, 2, 3, 4, 5];
    for idx in ORDER {
        let cand = &candidates[idx];
        if is_cyber_policy_code(cand.code.as_deref()) {
            let message = nonblank(cand.message.as_deref())
                .unwrap_or(CYBER_POLICY_FALLBACK_MESSAGE)
                .to_owned();
            let error_type = nonblank(cand.error_type.as_deref())
                .unwrap_or(CYBER_POLICY_ERROR_CODE)
                .to_owned();
            return Some(CyberPolicyMatch {
                error_type,
                message,
            });
        }
    }
    for idx in ORDER {
        let cand = &candidates[idx];
        if let Some(msg) = nonblank(cand.message.as_deref())
            && is_cyber_policy_message(msg)
        {
            let error_type = nonblank(cand.error_type.as_deref())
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
    cursor: JsonCursor<'a>,
    candidates: [CandidateFields; 7],
    has_root_type_key: bool,
    root_error_is_object: bool,
    completion_string_errors: [bool; 4],
}

impl<'a> TerminalScanner<'a> {
    fn scan_root_object(&mut self) -> Option<()> {
        self.cursor.advance(); // '{'
        let mut stack = vec![Frame::Object {
            slot: Slot::Root,
            expect_first: true,
        }];

        while let Some(top) = stack.last_mut() {
            self.cursor.skip_ws();
            match *top {
                Frame::Array { expect_first } => {
                    if self.cursor.peek() == Some(b']') {
                        self.cursor.advance();
                        stack.pop();
                        continue;
                    }
                    if !expect_first {
                        if self.cursor.peek() != Some(b',') {
                            return None;
                        }
                        self.cursor.advance();
                        self.cursor.skip_ws();
                    }
                    *top = Frame::Array {
                        expect_first: false,
                    };
                    self.scan_value(&mut stack, Slot::Skip, None)?;
                }
                Frame::Object { slot, expect_first } => {
                    if self.cursor.peek() == Some(b'}') {
                        self.cursor.advance();
                        stack.pop();
                        continue;
                    }
                    if !expect_first {
                        if self.cursor.peek() != Some(b',') {
                            return None;
                        }
                        self.cursor.advance();
                        self.cursor.skip_ws();
                    }
                    *top = Frame::Object {
                        slot,
                        expect_first: false,
                    };
                    let key_name = if slot == Slot::Skip {
                        self.cursor.skip_string()?;
                        None
                    } else {
                        Some(self.cursor.parse_string()?)
                    };
                    self.cursor.skip_ws();
                    if self.cursor.peek() != Some(b':') {
                        return None;
                    }
                    self.cursor.advance();
                    self.cursor.skip_ws();

                    if slot == Slot::Root && key_name.as_deref() == Some("type") {
                        self.has_root_type_key = true;
                    }

                    let (child_slot, capture_field) = match (slot, key_name.as_deref()) {
                        (Slot::Root, Some("error")) => (Slot::RootError, None),
                        (Slot::Root, Some("last_error")) => (Slot::RootLastError, None),
                        (Slot::Root, Some("response")) => (Slot::Response, None),
                        (Slot::Response, Some("error")) => (Slot::ResponseError, None),
                        (Slot::Response, Some("last_error")) => (Slot::ResponseLastError, None),
                        (Slot::Response, Some("incomplete_details")) => {
                            (Slot::ResponseIncompleteDetails, None)
                        }
                        (s, Some("type")) if s != Slot::Skip => {
                            (Slot::Skip, Some((s, Field::Type)))
                        }
                        (s, Some("code")) if s != Slot::Skip => {
                            (Slot::Skip, Some((s, Field::Code)))
                        }
                        (s, Some("message")) if s != Slot::Skip => {
                            (Slot::Skip, Some((s, Field::Message)))
                        }
                        _ => (Slot::Skip, None),
                    };

                    // Last-key-wins: overwriting a tracked nested slot resets its prior fields.
                    if child_slot == Slot::RootError {
                        self.root_error_is_object = self.cursor.peek() == Some(b'{');
                    }
                    if let Some(cidx) = child_slot.completion_error_index() {
                        self.completion_string_errors[cidx] = false;
                    }
                    if let Some(idx) = child_slot.index() {
                        self.candidates[idx] = CandidateFields::default();
                        if child_slot == Slot::Response {
                            self.candidates[2] = CandidateFields::default();
                            self.candidates[3] = CandidateFields::default();
                            self.candidates[6] = CandidateFields::default();
                            self.completion_string_errors[2] = false;
                            self.completion_string_errors[3] = false;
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
        let b = self.cursor.peek()?;
        match b {
            b'{' => {
                self.cursor.advance();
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
                self.cursor.advance();
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                stack.push(Frame::Array { expect_first: true });
                Some(())
            }
            b'"' => {
                if let Some((slot, field)) = capture {
                    let s = self.cursor.parse_string()?;
                    self.set_field(slot, field, Some(s));
                } else if let Some(cidx) = child_slot.completion_error_index() {
                    let s = self.cursor.parse_string()?;
                    self.completion_string_errors[cidx] = nonblank(Some(&s)).is_some();
                } else {
                    self.cursor.skip_string()?;
                }
                Some(())
            }
            b't' => {
                self.cursor.expect_lit(b"true")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'f' => {
                self.cursor.expect_lit(b"false")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'n' => {
                self.cursor.expect_lit(b"null")?;
                if let Some((slot, field)) = capture {
                    self.set_field(slot, field, None);
                }
                Some(())
            }
            b'-' | b'0'..=b'9' => {
                self.cursor.skip_number()?;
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
}

pub(crate) fn format_policy_failed_block(policy: &CyberPolicyMatch) -> Vec<u8> {
    format_failed_envelope_block(&policy.error_type, CYBER_POLICY_ERROR_CODE, &policy.message)
}

pub(crate) fn format_replay_refusal_block(refusal_code: Option<&str>) -> Vec<u8> {
    let (err_type, code, message) = match refusal_code {
        Some("upstream_response_refused") => (
            "upstream_error",
            "upstream_response_refused",
            "Upstream produced a non-replayable response refused by the proxy.",
        ),
        Some("upstream_reset_replay_refused") => (
            "upstream_error",
            "upstream_reset_replay_refused",
            "Upstream connection reset before response; replay refused.",
        ),
        _ => (
            "upstream_error",
            "upstream_server_error",
            NON_REPLAYABLE_COMPLETION_MESSAGE,
        ),
    };
    format_failed_envelope_block(err_type, code, message)
}

fn format_failed_envelope_block(error_type: &str, code: &str, message: &str) -> Vec<u8> {
    let err_type = json_escape(error_type);
    let err_code = json_escape(code);
    let msg = json_escape(message);
    let err_json = format!(r#"{{"type":{err_type},"code":{err_code},"message":{msg}}}"#);
    format!(
        "event: response.failed\ndata: {{\"type\":\"response.failed\",\"response\":{{\"status\":\"failed\",\"error\":{err_json},\"last_error\":{err_json},\"retryable\":false}}}}"
    )
    .into_bytes()
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let code = c as u32;
                out.push_str(&format!("\\u{code:04x}"));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

//! Terminal classification over the Responses event projection.

use crate::json_lite::JsonValue;

pub(crate) const CYBER_POLICY_ERROR_CODE: &str = "cyber_policy";
pub(crate) const CYBER_POLICY_FALLBACK_MESSAGE: &str =
    "Request rejected due to cybersecurity policy";
pub(crate) const NON_REPLAYABLE_COMPLETION_MESSAGE: &str =
    "Upstream reported a non-replayable failed completion.";
const MAX_BARE_CLASS_UTF16_UNITS: usize = 128;
const MAX_BARE_ERROR_MESSAGE_UTF16_UNITS: usize = 512;

#[derive(Default)]
struct CandidateFields<'a> {
    code: Option<&'a str>,
    message: Option<&'a str>,
    error_type: Option<&'a str>,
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
    pub(crate) bare_error_code: Option<String>,
    pub(crate) bare_error_type: Option<String>,
    pub(crate) bare_error_message: Option<String>,
    pub(crate) policy_error: Option<CyberPolicyMatch>,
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

fn skip_es_ws(s: &str, mut pos: usize) -> usize {
    while let Some(ch) = s[pos..].chars().next() {
        if is_es_whitespace(ch) {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    pos
}

fn has_serialized_cyber_policy_code(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let needle = b"\"code\"";
    let mut start = 0;
    while let Some(rel) = lower[start..].find("\"code\"") {
        let mut i = skip_es_ws(lower, start + rel + needle.len());
        if bytes.get(i) == Some(&b':') {
            i = skip_es_ws(lower, i + 1);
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
            let mut i = skip_es_ws(lower, pos + needle.len());
            if matches!(bytes.get(i), Some(b':' | b'=')) {
                i = skip_es_ws(lower, i + 1);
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

pub(crate) fn terminal_fields(root: &JsonValue) -> ScannedTerminal {
    let response = root.get("response");
    let slots = [
        root.get("error"),
        root.get("last_error"),
        response.and_then(|r| r.get("error")),
        response.and_then(|r| r.get("incomplete_details")),
        Some(root),
        response,
        response.and_then(|r| r.get("last_error")),
    ];
    let candidates = slots.map(|value| {
        let field = |key| value.and_then(|v| v.get(key)).and_then(JsonValue::as_str);
        CandidateFields {
            code: field("code"),
            message: field("message"),
            error_type: field("type"),
        }
    });
    let event_type = candidates[4].error_type.map(str::to_owned);
    let is_untyped_bare_error =
        root.get("type").is_none() && slots[0].and_then(JsonValue::as_object).is_some();
    // `bareUpstreamError` candidate precedence (`bare-upstream-error.ts:94-100`):
    // untyped: [root.error(0), root.last_error(1), response.error(2), response.incomplete_details(3), root(4)]
    // typed:   [root(4), root.error(0), root.last_error(1), response.error(2), response.incomplete_details(3)]
    let code_order: [usize; 5] = if is_untyped_bare_error {
        [0, 1, 2, 3, 4]
    } else {
        [4, 0, 1, 2, 3]
    };
    let bare_error_code = code_order
        .into_iter()
        .find_map(|idx| bare_class_code(candidates[idx].code))
        .map(str::to_owned);
    let bare_error_type = [0, 1, 2, 3]
        .into_iter()
        .find_map(|idx| bare_class_code(candidates[idx].error_type))
        .map(str::to_owned);
    // Matches `bareUpstreamError` (`bare-upstream-error.ts:106-116`) +
    // `upstreamErrorMessageFromPayload` (`errors.ts:148-170`):
    // untyped: [root.error(0), root.last_error(1), response.error(2), response.last_error(6), response.incomplete_details(3)]
    // typed:   [root(4), root.error(0), root.last_error(1), response.error(2), response.last_error(6), response.incomplete_details(3)]
    // Only a typed envelope's own message is trimmed (`field()`); a nested message is
    // tested for blankness but kept as written, so leading padding counts against the bound.
    let nested_message = |idx: usize| {
        let raw = candidates[idx].message;
        raw.filter(|msg| nonblank(Some(msg)).is_some())
    };
    let bare_error_message = if is_untyped_bare_error {
        [0, 1, 2, 6, 3].into_iter().find_map(nested_message)
    } else {
        nonblank(candidates[4].message)
            .or_else(|| [0, 1, 2, 6, 3].into_iter().find_map(nested_message))
    }
    .map(|msg| truncate_utf16_units(msg, MAX_BARE_ERROR_MESSAGE_UTF16_UNITS));
    let untyped_bare_is_cyber_policy =
        is_untyped_bare_error && is_cyber_policy_code(bare_error_code.as_deref());

    let policy_error = extract_cyber_policy_match(&candidates);
    ScannedTerminal {
        event_type,
        is_untyped_bare_error,
        untyped_bare_is_cyber_policy,
        bare_error_code,
        bare_error_type,
        bare_error_message,
        policy_error,
    }
}

fn truncate_utf16_units(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let next = units + ch.len_utf16();
        if next > max_units {
            break;
        }
        units = next;
        end = idx + ch.len_utf8();
    }
    s[..end].to_owned()
}

fn extract_cyber_policy_match(candidates: &[CandidateFields; 7]) -> Option<CyberPolicyMatch> {
    // Matches `cyberPolicyTerminalError` candidate order in `src/server/relay.ts:667-674`:
    // [root.error, root.last_error, response?.error, response?.incomplete_details, root, response]
    const ORDER: [usize; 6] = [0, 1, 2, 3, 4, 5];
    for idx in ORDER {
        let cand = &candidates[idx];
        if is_cyber_policy_code(cand.code) {
            let message = nonblank(cand.message)
                .unwrap_or(CYBER_POLICY_FALLBACK_MESSAGE)
                .to_owned();
            let error_type = nonblank(cand.error_type)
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
        if let Some(msg) = nonblank(cand.message)
            && is_cyber_policy_message(msg)
        {
            let error_type = nonblank(cand.error_type)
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

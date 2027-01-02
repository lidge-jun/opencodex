use crate::json_doc::{JsonDoc, JsonObject, JsonValue};
use crate::recovery::overflow_scan::{
    contains_spaced_words, has_ascii_word, has_ascii_word_prefix, has_position_verdict,
    has_state_verdict, has_too_long_verdict, is_negated_before, is_word_boundary_left,
    is_word_boundary_right, strip_ci_word,
};

const MAX_OVERFLOW_MESSAGE_BYTES: usize = 16_384;
const MAX_CONTEXT_OVERFLOW_ENVELOPES: usize = 4;

const DEFINITE_PHRASES: &[&str] = &[
    "exceeds the context window",
    "exceed the context window",
    "context window exceeded",
    "context length exceeded",
    "maximum context length",
    "maximum context window",
    "too many tokens",
];

const CONTEXT_PARAM_NAMES: &[&str] = &[
    "messages",
    "input",
    "input_text",
    "input_tokens",
    "prompt",
    "content",
    "contents",
    "max_tokens",
    "max_completion_tokens",
    "max_output_tokens",
];

/// Returns `true` when the message describes a rate/throughput limit rather than a single-turn
/// context window overflow (matches TS `isThroughputLimitText`).
pub fn is_throughput_limit_text(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if has_ascii_word(&lower, "quota")
        || has_ascii_word(&lower, "tpm")
        || has_ascii_word_prefix(&lower, "rate limit")
    {
        return true;
    }
    for unit in ["per second", "per minute", "per hour", "per day"] {
        if has_ascii_word(&lower, unit) {
            return true;
        }
    }
    false
}

fn is_context_param(param: &str) -> bool {
    let lower = param.to_ascii_lowercase();
    for &name in CONTEXT_PARAM_NAMES {
        if let Some(rest) = lower.strip_prefix(name)
            && (rest.is_empty() || rest.starts_with('.') || rest.starts_with('['))
        {
            return true;
        }
    }
    false
}

fn is_parameter_validation_record(obj: &JsonObject) -> bool {
    if let Some(code) = obj.get("code").and_then(JsonValue::as_str) {
        let lower = code.to_ascii_lowercase();
        if lower == "invalid_value" || lower == "invalid_type" {
            return true;
        }
    }
    if let Some(param) = obj.get("param").and_then(JsonValue::as_str)
        && !param.is_empty()
        && !is_context_param(param)
    {
        return true;
    }
    false
}

fn has_parameter_validation_marker(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if has_ascii_word(&lower, "invalid_value") || has_ascii_word(&lower, "invalid_type") {
        return true;
    }
    if contains_spaced_words(&lower, &["unsupported", "parameter"]) {
        return true;
    }
    if contains_spaced_words(&lower, &["validation", "error", "for"])
        || contains_spaced_words(&lower, &["validation", "errors", "for"])
    {
        return true;
    }
    for noun in [
        "tool",
        "function",
        "parameter",
        "argument",
        "field",
        "value",
    ] {
        if contains_spaced_words(&lower, &["invalid", noun]) {
            return true;
        }
    }
    let mut start = 0;
    while let Some(pos) = lower[start..].find("input_value") {
        let abs = start + pos;
        let end = abs + "input_value".len();
        if is_word_boundary_left(lower.as_bytes(), abs)
            && lower[end..].trim_start().starts_with('=')
        {
            return true;
        }
        start = abs + 1;
    }
    start = 0;
    while let Some(pos) = lower[start..].find("invalid") {
        let abs = start + pos;
        let end = abs + "invalid".len();
        if is_word_boundary_left(lower.as_bytes(), abs)
            && is_word_boundary_right(lower.as_bytes(), end)
        {
            let rest = &text[end..];
            if rest.starts_with(char::is_whitespace) {
                let mut after = rest.trim_start();
                if let Some(after_val) = strip_ci_word(after, "value")
                    && after_val.starts_with(char::is_whitespace)
                    && let Some(after_for) = strip_ci_word(after_val.trim_start(), "for")
                    && after_for.starts_with(char::is_whitespace)
                {
                    after = after_for.trim_start();
                }
                if after.starts_with(['\'', '"', '`', '\u{2018}', '\u{201c}']) {
                    return true;
                }
            }
        }
        start = abs + 1;
    }
    for quote in ['"', '\''] {
        let needle = format!("{quote}param{quote}");
        let mut p = 0;
        while let Some(pos) = lower[p..].find(&needle) {
            let after = lower[p + pos + needle.len()..].trim_start();
            if let Some(after_colon) = after.strip_prefix(':') {
                let val_str = after_colon.trim_start();
                if let Some(rest) = val_str
                    .strip_prefix('"')
                    .or_else(|| val_str.strip_prefix('\''))
                {
                    let is_context = rest
                        .find(['"', '\'', '.', '['])
                        .is_some_and(|name_end| CONTEXT_PARAM_NAMES.contains(&&rest[..name_end]));
                    if !is_context {
                        return true;
                    }
                }
            }
            p += pos + 1;
        }
    }
    false
}

fn has_anchored_verdict(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("prompt is too long: ") {
        let digits1: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits1.is_empty()
            && let Some(after_tok) = rest[digits1.len()..].strip_prefix(" tokens > ")
        {
            let digits2: String = after_tok
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if !digits2.is_empty() && after_tok[digits2.len()..].starts_with(" maximum") {
                return true;
            }
        }
    }
    if let Some(rest) = lower.strip_prefix("input is too long for requested model")
        && is_word_boundary_right(rest.as_bytes(), 0)
    {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("please reduce the length of the messages or completion")
        && is_word_boundary_right(rest.as_bytes(), 0)
    {
        return true;
    }
    false
}

fn is_definite_context_overflow_message(text: &str, allow_ambiguous: bool) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower == "context_length_exceeded" {
        return true;
    }
    for &phrase in DEFINITE_PHRASES {
        let mut s = 0;
        while let Some(pos) = lower[s..].find(phrase) {
            let abs = s + pos;
            if !is_negated_before(text, abs) {
                return true;
            }
            s = abs + 1;
        }
    }
    has_position_verdict(text, &lower)
        || has_too_long_verdict(text, &lower)
        || has_state_verdict(text, &lower, allow_ambiguous)
        || has_anchored_verdict(text.trim())
}

fn strip_provider_error_prefix(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("Provider error ") else {
        return text;
    };
    let bytes = rest.as_bytes();
    if bytes.len() >= 4
        && bytes[0].is_ascii_digit()
        && bytes[1].is_ascii_digit()
        && bytes[2].is_ascii_digit()
        && bytes[3] == b':'
    {
        rest[4..].trim()
    } else {
        text
    }
}

/// Pure zero-regex port of TS `isDefiniteContextOverflow` (`src/lib/context-overflow-verdict.ts`).
pub fn is_definite_context_overflow(status: u16, message: &str) -> bool {
    if !matches!(status, 400 | 413 | 422) && status < 500 {
        return false;
    }
    if message.len() > MAX_OVERFLOW_MESSAGE_BYTES {
        return false;
    }
    let allow_ambiguous = status < 500;
    let mut text = message.trim().to_owned();
    for unwrapped in 0..=MAX_CONTEXT_OVERFLOW_ENVELOPES {
        let stripped = strip_provider_error_prefix(&text);
        if stripped.len() != text.len() {
            text = stripped.to_owned();
        }
        if !text.starts_with('{') {
            return !has_parameter_validation_marker(&text)
                && is_definite_context_overflow_message(&text, allow_ambiguous);
        }
        if unwrapped == MAX_CONTEXT_OVERFLOW_ENVELOPES {
            return false;
        }
        let Ok(doc) = JsonDoc::parse_str(&text) else {
            return false;
        };
        let Some(record) = doc.root().as_object() else {
            return false;
        };
        let response = record.get("response").and_then(JsonValue::as_object);
        let error_obj = record.get("error").and_then(JsonValue::as_object);
        let candidates = [
            error_obj,
            response.and_then(|r| r.get("error")?.as_object()),
            response.and_then(|r| r.get("last_error")?.as_object()),
            record.get("last_error").and_then(JsonValue::as_object),
            Some(record),
        ];
        let source = candidates
            .into_iter()
            .flatten()
            .find(|obj| obj.get("message").and_then(JsonValue::as_str).is_some());
        if let Some(src) = source {
            if is_parameter_validation_record(record)
                || response.is_some_and(is_parameter_validation_record)
                || error_obj.is_some_and(is_parameter_validation_record)
                || is_parameter_validation_record(src)
            {
                return false;
            }
            if let Some(msg) = src.get("message").and_then(JsonValue::as_str) {
                text = msg.trim().to_owned();
                continue;
            }
        }
        let mut string_err: Option<(&JsonObject, &str)> = None;
        if let Some(s) = record.get("error").and_then(JsonValue::as_str) {
            string_err = Some((record, s));
        } else if let Some(resp) = response {
            if let Some(s) = resp.get("error").and_then(JsonValue::as_str) {
                string_err = Some((resp, s));
            } else if let Some(s) = resp.get("last_error").and_then(JsonValue::as_str) {
                string_err = Some((resp, s));
            }
        }
        if string_err.is_none()
            && let Some(s) = record.get("last_error").and_then(JsonValue::as_str)
        {
            string_err = Some((record, s));
        }
        let Some((owner, err_text)) = string_err else {
            return false;
        };
        if is_parameter_validation_record(record)
            || response.is_some_and(is_parameter_validation_record)
            || error_obj.is_some_and(is_parameter_validation_record)
            || is_parameter_validation_record(owner)
        {
            return false;
        }
        text = err_text.trim().to_owned();
    }
    false
}

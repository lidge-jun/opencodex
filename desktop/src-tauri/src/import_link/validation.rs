#![forbid(unsafe_code)]

use super::{
    ImportLinkError, MAX_PATH_SEGMENTS, MAX_QUERY_KEY_LEN, MAX_QUERY_PARAMS, MAX_QUERY_VALUE_LEN,
    MAX_SAFE_HINT_LEN, MAX_SEGMENT_LEN, MAX_URL_LEN, SCHEME,
};
use std::collections::BTreeMap;
use tauri::Url;

pub fn is_deep_link_candidate(arg: &str) -> bool {
    arg.len() >= 4 && arg.as_bytes()[..4].eq_ignore_ascii_case(b"ocx:")
}

pub(crate) fn is_same_document_navigation(current: &Url, target: &Url) -> bool {
    current.scheme() == target.scheme()
        && current.host_str() == target.host_str()
        && current.port_or_known_default() == target.port_or_known_default()
        && current.path() == target.path()
        && current.query() == target.query()
}

pub fn extract_first_candidate_from_args<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .map(|value| value.as_ref().to_owned())
        .find(|value| is_deep_link_candidate(value))
}

pub(super) fn redacted_scheme_label(raw: &str) -> &'static str {
    if is_deep_link_candidate(raw) {
        SCHEME
    } else {
        "<other>"
    }
}

pub(super) fn validate_raw_bytes(raw: &str) -> Result<(), ImportLinkError> {
    if raw.is_empty() {
        return Err(ImportLinkError::Empty);
    }
    if raw.len() > MAX_URL_LEN {
        return Err(ImportLinkError::TooLong);
    }
    for ch in raw.chars() {
        if ch.is_control() {
            return Err(ImportLinkError::ControlCharacter);
        }
        if ch.is_whitespace() {
            return Err(ImportLinkError::Whitespace);
        }
    }
    if contains_percent_encoded_control(raw) {
        return Err(ImportLinkError::ControlCharacter);
    }
    if !is_deep_link_candidate(raw) {
        return Err(ImportLinkError::UnsupportedScheme);
    }
    if raw.len() < 6 || &raw.as_bytes()[4..6] != b"//" {
        return Err(ImportLinkError::MissingAuthority);
    }
    Ok(())
}

fn contains_percent_encoded_control(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'%' {
            if let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                let decoded = (hi << 4) | lo;
                if decoded < 0x20 || decoded == 0x7F {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub(super) fn validate_raw_path(raw: &str) -> Result<(), ImportLinkError> {
    let rest = &raw[6..];
    let before_query = rest.split(['?', '#']).next().unwrap_or(rest);
    if before_query.contains('\\') {
        return Err(ImportLinkError::InvalidPath);
    }
    let Some(slash) = before_query.find('/') else {
        return Ok(());
    };
    let raw_path = &before_query[slash..];
    parse_path_segments(raw_path).map(|_| ())
}

pub(super) fn parse_path_segments(path: &str) -> Result<Vec<String>, ImportLinkError> {
    if path.is_empty() || path == "/" {
        return Ok(Vec::new());
    }
    if path.contains('\\') || path.contains('%') || path.contains("//") {
        return Err(ImportLinkError::InvalidPath);
    }
    let trimmed = path.trim_start_matches('/').trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty()
            || segment.len() > MAX_SEGMENT_LEN
            || segment == "."
            || segment == ".."
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(ImportLinkError::InvalidPath);
        }
        segments.push(segment.to_ascii_lowercase());
    }
    if segments.len() > MAX_PATH_SEGMENTS {
        return Err(ImportLinkError::InvalidPath);
    }
    Ok(segments)
}

pub(super) fn parse_query_params(url: &Url) -> Result<BTreeMap<String, String>, ImportLinkError> {
    let mut params = BTreeMap::new();
    for (raw_key, raw_value) in url.query_pairs() {
        if params.len() >= MAX_QUERY_PARAMS {
            return Err(ImportLinkError::TooManyQueryParams);
        }
        if raw_key.is_empty()
            || raw_key.len() > MAX_QUERY_KEY_LEN
            || !raw_key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(ImportLinkError::InvalidQueryKey);
        }
        if raw_value.len() > MAX_QUERY_VALUE_LEN {
            return Err(ImportLinkError::QueryValueTooLong);
        }
        if raw_value.chars().any(char::is_control) {
            return Err(ImportLinkError::ControlCharacter);
        }
        params.insert(raw_key.to_ascii_lowercase(), raw_value.into_owned());
    }
    Ok(params)
}

pub(super) fn is_safe_route_hint_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SAFE_HINT_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

pub(super) fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push('%');
            out.push(hex_upper(byte >> 4));
            out.push(hex_upper(byte & 0x0F));
        }
    }
    out
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

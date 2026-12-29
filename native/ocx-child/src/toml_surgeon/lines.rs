use super::{OCX_ROUTING_MARKER_LINE, OCX_SECTION_MARKER};

pub fn dominant_eol(content: &str) -> &'static str {
    let crlf = content.matches("\r\n").count();
    if crlf == 0 {
        return "\n";
    }
    let total_lf = content.matches('\n').count();
    let bare_lf = total_lf.saturating_sub(crlf);
    if crlf >= bare_lf { "\r\n" } else { "\n" }
}

pub fn apply_eol(content: &str, eol: &str) -> String {
    let lf = content.replace("\r\n", "\n");
    if eol == "\n" {
        lf
    } else {
        lf.replace('\n', "\r\n")
    }
}

pub fn is_ocx_routing_marker_line(line: &str) -> bool {
    let t = line.trim();
    t == OCX_SECTION_MARKER || t == OCX_ROUTING_MARKER_LINE
}

pub fn toml_escape_basic_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\u{007f}' => {
                out.push_str(&format!("\\u{:04X}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn parse_toml_quoted_string(raw_val: &str) -> Option<String> {
    let trimmed = strip_inline_comment(raw_val).trim();
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        let inner = &trimmed[1..trimmed.len() - 1];
        if inner.contains('\'') {
            return None;
        }
        return Some(inner.to_owned());
    }
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next()? {
                    '\\' => out.push('\\'),
                    '"' => out.push('"'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000c}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        let mut hex = String::with_capacity(4);
                        for _ in 0..4 {
                            hex.push(chars.next()?);
                        }
                        let cp = u32::from_str_radix(&hex, 16).ok()?;
                        out.push(char::from_u32(cp)?);
                    }
                    'U' => {
                        let mut hex = String::with_capacity(8);
                        for _ in 0..8 {
                            hex.push(chars.next()?);
                        }
                        let cp = u32::from_str_radix(&hex, 16).ok()?;
                        out.push(char::from_u32(cp)?);
                    }
                    _ => return None,
                }
            } else if ch == '"' {
                return None;
            } else {
                out.push(ch);
            }
        }
        return Some(out);
    }
    None
}

pub(super) fn strip_inline_comment(val: &str) -> &str {
    let mut in_basic = false;
    let mut in_literal = false;
    let mut escaped = false;
    for (idx, ch) in val.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_basic {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_basic = false;
            }
        } else if in_literal {
            if ch == '\'' {
                in_literal = false;
            }
        } else {
            match ch {
                '"' => in_basic = true,
                '\'' => in_literal = true,
                '#' => return &val[..idx],
                _ => {}
            }
        }
    }
    val
}

pub fn parse_key_value_line(line: &str) -> Option<(String, &str)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
        return None;
    }
    let (raw_key, rhs) = trimmed.split_once('=')?;
    let key_trim = raw_key.trim();
    let key = if (key_trim.starts_with('"') && key_trim.ends_with('"'))
        || (key_trim.starts_with('\'') && key_trim.ends_with('\''))
    {
        parse_toml_quoted_string(key_trim)?
    } else if !key_trim.is_empty()
        && key_trim
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        key_trim.to_owned()
    } else {
        return None;
    };
    Some((key, rhs.trim()))
}

pub fn parse_single_line_string_assignment(
    line: &str,
    expected_key: &str,
) -> Result<Option<String>, String> {
    let Some((key, rhs)) = parse_key_value_line(line) else {
        return Ok(None);
    };
    if key != expected_key {
        return Ok(None);
    }
    parse_toml_quoted_string(rhs)
        .map(Some)
        .ok_or_else(|| format!("corrupt or multiline string assignment for {expected_key}"))
}

pub(super) fn is_table_header(line: &str) -> bool {
    let t = line.trim();
    t.starts_with('[') && !t.starts_with('#')
}

pub(super) fn parse_simple_table_name(line: &str) -> Option<String> {
    let t = strip_inline_comment(line).trim();
    if !t.starts_with('[') || t.starts_with("[") && t.starts_with("[[") || !t.ends_with(']') {
        return None;
    }
    let inner = t[1..t.len() - 1].trim();
    if (inner.starts_with('"') && inner.ends_with('"'))
        || (inner.starts_with('\'') && inner.ends_with('\''))
    {
        parse_toml_quoted_string(inner)
    } else {
        Some(inner.to_owned())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MultilineQuote {
    Basic,
    Literal,
}

fn quote_run_length(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut end = start;
    while end < bytes.len() && bytes[end] == quote && end - start < 5 {
        end += 1;
    }
    end - start
}

/// Ports `markStructuralLines` (`src/codex/toml-source-lines.ts:158-223`) so lines beginning
/// inside multiline strings (`"""`/`'''`) or multiline arrays/inline tables are never treated
/// as table headers, root keys, or ownership markers. Returns `(structural_flags, unclosed_multiline)`.
pub fn mark_structural_lines<S: AsRef<str>>(lines: &[S]) -> (Vec<bool>, bool) {
    let mut multiline: Option<MultilineQuote> = None;
    let mut square_depth: usize = 0;
    let mut curly_depth: usize = 0;
    let mut flags = Vec::with_capacity(lines.len());

    for raw in lines {
        let text = raw.as_ref();
        flags.push(multiline.is_none() && square_depth == 0 && curly_depth == 0);
        let mut single: Option<MultilineQuote> = None;
        let bytes = text.as_bytes();
        let mut idx = 0usize;
        while idx < bytes.len() {
            if let Some(MultilineQuote::Basic) = multiline {
                if bytes[idx..].starts_with(b"\"\"\"") {
                    multiline = None;
                    idx += quote_run_length(bytes, idx, b'"');
                } else if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else {
                    idx += 1;
                }
                continue;
            }
            if let Some(MultilineQuote::Literal) = multiline {
                if bytes[idx..].starts_with(b"'''") {
                    multiline = None;
                    idx += quote_run_length(bytes, idx, b'\'');
                } else {
                    idx += 1;
                }
                continue;
            }
            if let Some(MultilineQuote::Basic) = single {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx] == b'"' {
                    single = None;
                    idx += 1;
                } else {
                    idx += 1;
                }
                continue;
            }
            if let Some(MultilineQuote::Literal) = single {
                if bytes[idx] == b'\'' {
                    single = None;
                }
                idx += 1;
                continue;
            }
            if bytes[idx] == b'#' {
                break;
            }
            if bytes[idx..].starts_with(b"\"\"\"") {
                multiline = Some(MultilineQuote::Basic);
                idx += 3;
            } else if bytes[idx..].starts_with(b"'''") {
                multiline = Some(MultilineQuote::Literal);
                idx += 3;
            } else if bytes[idx] == b'"' {
                single = Some(MultilineQuote::Basic);
                idx += 1;
            } else if bytes[idx] == b'\'' {
                single = Some(MultilineQuote::Literal);
                idx += 1;
            } else if bytes[idx] == b'[' {
                square_depth += 1;
                idx += 1;
            } else if bytes[idx] == b']' {
                square_depth = square_depth.saturating_sub(1);
                idx += 1;
            } else if bytes[idx] == b'{' {
                curly_depth += 1;
                idx += 1;
            } else if bytes[idx] == b'}' {
                curly_depth = curly_depth.saturating_sub(1);
                idx += 1;
            } else {
                idx += 1;
            }
        }
    }
    (flags, multiline.is_some())
}

pub(super) fn root_end_index<S: AsRef<str>>(lines: &[S], structural: &[bool]) -> usize {
    lines
        .iter()
        .enumerate()
        .position(|(i, l)| structural[i] && is_table_header(l.as_ref()))
        .unwrap_or(lines.len())
}

//! Lossless physical-line lexical scanner and key/header parser for TOML documents.

use super::{PatchError, PatchErrorCode};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SourceLine {
    pub text: String,
    pub eol: String,
    /// False when this physical line begins inside a multiline string or collection.
    pub structural: bool,
    pub has_comment: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HeaderKind {
    Table(Vec<String>),
    Array(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ParsedAssignment {
    pub path: Vec<String>,
    pub value_start_in_line: usize,
}

pub(super) fn split_bom(content: &str) -> (&str, &str) {
    match content.strip_prefix('\u{FEFF}') {
        Some(rest) => ("\u{FEFF}", rest),
        None => ("", content),
    }
}

pub(super) fn detect_eol(content: &str) -> &'static str {
    if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

pub(super) fn split_source_lines(content: &str) -> Result<Vec<SourceLine>, PatchError> {
    let mut lines = Vec::new();
    let bytes = content.as_bytes();
    let mut offset = 0usize;
    while offset < bytes.len() {
        if let Some(rel_lf) = content[offset..].find('\n') {
            let lf = offset + rel_lf;
            let crlf = lf > offset && bytes[lf - 1] == b'\r';
            let text_end = if crlf { lf - 1 } else { lf };
            lines.push(SourceLine {
                text: content[offset..text_end].to_owned(),
                eol: if crlf { "\r\n" } else { "\n" }.to_owned(),
                structural: true,
                has_comment: false,
            });
            offset = lf + 1;
        } else {
            lines.push(SourceLine {
                text: content[offset..].to_owned(),
                eol: String::new(),
                structural: true,
                has_comment: false,
            });
            break;
        }
    }
    mark_structural_lines(&mut lines)?;
    Ok(lines)
}

pub(super) fn join_source_lines(lines: &[SourceLine]) -> String {
    let mut out = String::new();
    for line in lines {
        out.push_str(&line.text);
        out.push_str(&line.eol);
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MultilineKind {
    Basic,
    Literal,
}

pub(super) fn quote_run_len(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut end = start;
    while end < bytes.len() && bytes[end] == quote && end - start < 5 {
        end += 1;
    }
    end - start
}

fn mark_structural_lines(lines: &mut [SourceLine]) -> Result<(), PatchError> {
    let mut multiline: Option<MultilineKind> = None;
    let mut square_depth: usize = 0;
    let mut curly_depth: usize = 0;

    for line in lines.iter_mut() {
        line.structural = multiline.is_none() && square_depth == 0 && curly_depth == 0;
        let bytes = line.text.as_bytes();
        let mut i = 0usize;
        let mut single: Option<MultilineKind> = None;

        while i < bytes.len() {
            if let Some(kind) = multiline {
                match kind {
                    MultilineKind::Basic => {
                        if bytes[i..].starts_with(b"\"\"\"") {
                            multiline = None;
                            i += quote_run_len(bytes, i, b'"');
                        } else if bytes[i] == b'\\' {
                            i += if i + 1 < bytes.len() { 2 } else { 1 };
                        } else {
                            i += 1;
                        }
                    }
                    MultilineKind::Literal => {
                        if bytes[i..].starts_with(b"'''") {
                            multiline = None;
                            i += quote_run_len(bytes, i, b'\'');
                        } else {
                            i += 1;
                        }
                    }
                }
                continue;
            }
            if let Some(kind) = single {
                match kind {
                    MultilineKind::Basic => {
                        if bytes[i] == b'\\' {
                            if i + 1 >= bytes.len() {
                                return Err(PatchError::new(
                                    PatchErrorCode::InvalidSyntax,
                                    "unterminated escape in TOML string",
                                ));
                            }
                            i += 2;
                        } else if bytes[i] == b'"' {
                            single = None;
                            i += 1;
                        } else {
                            i += 1;
                        }
                    }
                    MultilineKind::Literal => {
                        if bytes[i] == b'\'' {
                            single = None;
                        }
                        i += 1;
                    }
                }
                continue;
            }

            if bytes[i] == b'#' {
                line.has_comment = true;
                break;
            } else if bytes[i..].starts_with(b"\"\"\"") {
                multiline = Some(MultilineKind::Basic);
                i += 3;
            } else if bytes[i..].starts_with(b"'''") {
                multiline = Some(MultilineKind::Literal);
                i += 3;
            } else if bytes[i] == b'"' {
                single = Some(MultilineKind::Basic);
                i += 1;
            } else if bytes[i] == b'\'' {
                single = Some(MultilineKind::Literal);
                i += 1;
            } else if bytes[i] == b'[' {
                square_depth += 1;
                i += 1;
            } else if bytes[i] == b']' {
                if square_depth == 0 {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "unmatched ']' in TOML document",
                    ));
                }
                square_depth -= 1;
                i += 1;
            } else if bytes[i] == b'{' {
                curly_depth += 1;
                i += 1;
            } else if bytes[i] == b'}' {
                if curly_depth == 0 {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "unmatched '}' in TOML document",
                    ));
                }
                curly_depth -= 1;
                i += 1;
            } else {
                i += 1;
            }
        }

        if single.is_some() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "unterminated single-line string in TOML document",
            ));
        }
    }

    if multiline.is_some() || square_depth != 0 || curly_depth != 0 {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "unterminated multiline string or collection in TOML document",
        ));
    }
    Ok(())
}

pub(super) fn skip_inline_ws(text: &str, mut pos: usize) -> usize {
    let bytes = text.as_bytes();
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    pos
}

pub(super) fn parse_toml_basic_string(
    text: &str,
    pos: usize,
) -> Result<(String, usize), PatchError> {
    if !text[pos..].starts_with('"') {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "expected TOML basic string",
        ));
    }
    let mut i = pos + 1;
    let mut out = String::new();
    while let Some(ch) = text[i..].chars().next() {
        if ch == '"' {
            return Ok((out, i + 1));
        }
        if ch == '\\' {
            i += 1;
            let Some(esc) = text[i..].chars().next() else {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "unterminated escape in TOML string",
                ));
            };
            i += esc.len_utf8();
            match esc {
                'b' => out.push('\u{0008}'),
                't' => out.push('\t'),
                'n' => out.push('\n'),
                'f' => out.push('\u{000C}'),
                'r' => out.push('\r'),
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                'u' | 'U' => {
                    let len = if esc == 'u' { 4 } else { 8 };
                    let Some(hex) = text.get(i..i + len) else {
                        return Err(PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "truncated unicode escape in TOML string",
                        ));
                    };
                    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "invalid unicode escape in TOML string",
                        ));
                    }
                    let code = u32::from_str_radix(hex, 16).map_err(|_| {
                        PatchError::new(PatchErrorCode::InvalidSyntax, "invalid unicode escape")
                    })?;
                    let decoded = char::from_u32(code).ok_or_else(|| {
                        PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "invalid unicode scalar in TOML string",
                        )
                    })?;
                    out.push(decoded);
                    i += len;
                }
                _ => {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "unsupported escape sequence in TOML basic string",
                    ));
                }
            }
        } else if (ch as u32) < 0x20 && ch != '\t' || ch as u32 == 0x7F {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "unescaped control character in TOML string",
            ));
        } else {
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    Err(PatchError::new(
        PatchErrorCode::InvalidSyntax,
        "unterminated TOML basic string",
    ))
}

pub(super) fn parse_toml_literal_string(
    text: &str,
    pos: usize,
) -> Result<(String, usize), PatchError> {
    if !text[pos..].starts_with('\'') {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "expected TOML literal string",
        ));
    }
    let start = pos + 1;
    let Some(rel_end) = text[start..].find('\'') else {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "unterminated TOML literal string",
        ));
    };
    let slice = &text[start..start + rel_end];
    if slice
        .chars()
        .any(|c| ((c as u32) < 0x20 && c != '\t') || c as u32 == 0x7F)
    {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "control character in TOML literal string",
        ));
    }
    Ok((slice.to_owned(), start + rel_end + 1))
}

pub(super) fn parse_key_segment(text: &str, pos: usize) -> Result<(String, usize), PatchError> {
    let pos = skip_inline_ws(text, pos);
    let Some(first) = text.as_bytes().get(pos).copied() else {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "expected TOML key",
        ));
    };
    match first {
        b'"' => parse_toml_basic_string(text, pos),
        b'\'' => parse_toml_literal_string(text, pos),
        _ => {
            let mut end = pos;
            let bytes = text.as_bytes();
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
            {
                end += 1;
            }
            if end == pos {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "invalid bare TOML key character",
                ));
            }
            Ok((text[pos..end].to_owned(), end))
        }
    }
}

pub(super) fn parse_dotted_key(
    text: &str,
    mut pos: usize,
) -> Result<(Vec<String>, usize), PatchError> {
    let mut segments = Vec::new();
    loop {
        let (seg, next) = parse_key_segment(text, pos)?;
        segments.push(seg);
        pos = skip_inline_ws(text, next);
        if text.as_bytes().get(pos) == Some(&b'.') {
            pos += 1;
        } else {
            break;
        }
    }
    Ok((segments, pos))
}

pub(super) fn parse_table_header(line: &str) -> Result<Option<HeaderKind>, PatchError> {
    let pos = skip_inline_ws(line, 0);
    if !line[pos..].starts_with('[') {
        return Ok(None);
    }
    let is_array = line[pos..].starts_with("[[");
    let after_open = pos + if is_array { 2 } else { 1 };
    let (segments, next) = parse_dotted_key(line, after_open)?;
    let close_pos = skip_inline_ws(line, next);
    let expected_close = if is_array { "]]" } else { "]" };
    if !line[close_pos..].starts_with(expected_close) {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "malformed TOML table header",
        ));
    }
    let tail = skip_inline_ws(line, close_pos + expected_close.len());
    if tail < line.len() && !line[tail..].starts_with('#') {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "unexpected trailing token after TOML table header",
        ));
    }
    Ok(Some(if is_array {
        HeaderKind::Array(segments)
    } else {
        HeaderKind::Table(segments)
    }))
}

pub(super) fn parse_assignment_line(line: &str) -> Result<Option<ParsedAssignment>, PatchError> {
    let pos = skip_inline_ws(line, 0);
    if pos >= line.len() || line[pos..].starts_with('#') || line[pos..].starts_with('[') {
        return Ok(None);
    }
    let (path, next) = parse_dotted_key(line, pos)?;
    let eq_pos = skip_inline_ws(line, next);
    if line.as_bytes().get(eq_pos) != Some(&b'=') {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "expected '=' in TOML key-value assignment",
        ));
    }
    let val_pos = skip_inline_ws(line, eq_pos + 1);
    if val_pos >= line.len() || line[val_pos..].starts_with('#') {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "missing value in TOML assignment",
        ));
    }
    Ok(Some(ParsedAssignment {
        path,
        value_start_in_line: val_pos,
    }))
}

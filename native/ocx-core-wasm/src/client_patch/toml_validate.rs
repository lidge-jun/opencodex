//! Structural and value-level syntax validator for TOML 1.0 documents.

use std::collections::HashMap;

use super::toml_lex::{
    HeaderKind, SourceLine, parse_assignment_line, parse_dotted_key, parse_table_header,
    parse_toml_basic_string, parse_toml_literal_string, quote_run_len, skip_inline_ws,
};
use super::{PatchError, PatchErrorCode};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ScopeSeg {
    Key(String),
    ArrayElem(String, usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeKind {
    Scalar,
    InlineTable,
    ImplicitTable,
    DottedTable,
    ExplicitTable,
    ArrayOfTables,
}

pub(super) fn validate_toml_document(lines: &[SourceLine]) -> Result<(), PatchError> {
    let mut current_scope: Vec<ScopeSeg> = Vec::new();
    let mut active_array_gen: HashMap<Vec<ScopeSeg>, usize> = HashMap::new();
    let mut nodes: HashMap<Vec<ScopeSeg>, NodeKind> = HashMap::new();

    let mut i = 0usize;
    while i < lines.len() {
        let line = &lines[i];
        if !line.structural {
            i += 1;
            continue;
        }
        let trimmed = line.text.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }
        if let Some(header) = parse_table_header(&line.text)? {
            match header {
                HeaderKind::Table(path) => {
                    current_scope = open_explicit_table(&path, &active_array_gen, &mut nodes)?;
                }
                HeaderKind::Array(path) => {
                    current_scope = open_array_table(&path, &mut active_array_gen, &mut nodes)?;
                }
            }
            i += 1;
            continue;
        }
        let Some(assign) = parse_assignment_line(&line.text)? else {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "invalid TOML statement",
            ));
        };
        let mut end = i + 1;
        while end < lines.len() && !lines[end].structural {
            end += 1;
        }
        let mut value_text = line.text[assign.value_start_in_line..].to_owned();
        if end > i + 1 {
            value_text.push_str(&line.eol);
            for cont in &lines[i + 1..end] {
                value_text.push_str(&cont.text);
                value_text.push_str(&cont.eol);
            }
        }
        let val_trimmed = strip_value_trailing_comment(value_text.trim());
        validate_toml_value_depth(val_trimmed, 0)?;
        let leaf_kind = if val_trimmed.starts_with('{') {
            NodeKind::InlineTable
        } else {
            NodeKind::Scalar
        };
        insert_assignment_path(&current_scope, &assign.path, leaf_kind, &mut nodes)?;
        i = end;
    }
    Ok(())
}

fn open_explicit_table(
    path: &[String],
    active_array_gen: &HashMap<Vec<ScopeSeg>, usize>,
    nodes: &mut HashMap<Vec<ScopeSeg>, NodeKind>,
) -> Result<Vec<ScopeSeg>, PatchError> {
    let mut scope: Vec<ScopeSeg> = Vec::with_capacity(path.len());
    for (idx, seg) in path.iter().enumerate() {
        let mut key_path = scope.clone();
        key_path.push(ScopeSeg::Key(seg.clone()));
        let is_last = idx + 1 == path.len();
        if !is_last {
            if let Some(&elem_gen) = active_array_gen.get(&key_path) {
                scope.push(ScopeSeg::ArrayElem(seg.clone(), elem_gen));
                continue;
            }
            match nodes.get(&key_path).copied() {
                None => {
                    nodes.insert(key_path.clone(), NodeKind::ImplicitTable);
                }
                Some(NodeKind::ImplicitTable | NodeKind::ExplicitTable | NodeKind::DottedTable) => {
                }
                Some(NodeKind::Scalar | NodeKind::InlineTable | NodeKind::ArrayOfTables) => {
                    return Err(PatchError::new(
                        PatchErrorCode::DuplicateKey,
                        format!(
                            "TOML table header [{}] conflicts with existing value",
                            path.join(".")
                        ),
                    ));
                }
            }
            scope.push(ScopeSeg::Key(seg.clone()));
        } else {
            match nodes.get(&key_path).copied() {
                None | Some(NodeKind::ImplicitTable) => {
                    nodes.insert(key_path.clone(), NodeKind::ExplicitTable);
                }
                Some(_) => {
                    return Err(PatchError::new(
                        PatchErrorCode::DuplicateKey,
                        format!("duplicate or conflicting TOML table [{}]", path.join(".")),
                    ));
                }
            }
            scope.push(ScopeSeg::Key(seg.clone()));
        }
    }
    Ok(scope)
}

fn open_array_table(
    path: &[String],
    active_array_gen: &mut HashMap<Vec<ScopeSeg>, usize>,
    nodes: &mut HashMap<Vec<ScopeSeg>, NodeKind>,
) -> Result<Vec<ScopeSeg>, PatchError> {
    let mut scope: Vec<ScopeSeg> = Vec::with_capacity(path.len());
    for (idx, seg) in path.iter().enumerate() {
        let mut key_path = scope.clone();
        key_path.push(ScopeSeg::Key(seg.clone()));
        let is_last = idx + 1 == path.len();
        if !is_last {
            if let Some(&elem_gen) = active_array_gen.get(&key_path) {
                scope.push(ScopeSeg::ArrayElem(seg.clone(), elem_gen));
                continue;
            }
            match nodes.get(&key_path).copied() {
                None => {
                    nodes.insert(key_path.clone(), NodeKind::ImplicitTable);
                }
                Some(NodeKind::ImplicitTable | NodeKind::ExplicitTable | NodeKind::DottedTable) => {
                }
                Some(NodeKind::Scalar | NodeKind::InlineTable | NodeKind::ArrayOfTables) => {
                    return Err(PatchError::new(
                        PatchErrorCode::DuplicateKey,
                        format!(
                            "TOML array table [[{}]] conflicts with existing value",
                            path.join(".")
                        ),
                    ));
                }
            }
            scope.push(ScopeSeg::Key(seg.clone()));
        } else {
            match nodes.get(&key_path).copied() {
                None | Some(NodeKind::ArrayOfTables) => {
                    nodes.insert(key_path.clone(), NodeKind::ArrayOfTables);
                }
                Some(_) => {
                    return Err(PatchError::new(
                        PatchErrorCode::DuplicateKey,
                        format!(
                            "TOML array table [[{}]] conflicts with existing table or key",
                            path.join(".")
                        ),
                    ));
                }
            }
            let next_gen = {
                let counter = active_array_gen.entry(key_path).or_insert(0);
                *counter += 1;
                *counter
            };
            scope.push(ScopeSeg::ArrayElem(seg.clone(), next_gen));
        }
    }
    Ok(scope)
}

fn insert_assignment_path(
    current_scope: &[ScopeSeg],
    assign_path: &[String],
    leaf_kind: NodeKind,
    nodes: &mut HashMap<Vec<ScopeSeg>, NodeKind>,
) -> Result<(), PatchError> {
    let mut path = current_scope.to_vec();
    for (idx, seg) in assign_path.iter().enumerate() {
        path.push(ScopeSeg::Key(seg.clone()));
        let is_last = idx + 1 == assign_path.len();
        if !is_last {
            match nodes.get(&path).copied() {
                None => {
                    nodes.insert(path.clone(), NodeKind::DottedTable);
                }
                Some(NodeKind::DottedTable | NodeKind::ImplicitTable) => {}
                Some(
                    NodeKind::Scalar
                    | NodeKind::InlineTable
                    | NodeKind::ExplicitTable
                    | NodeKind::ArrayOfTables,
                ) => {
                    return Err(PatchError::new(
                        PatchErrorCode::DuplicateKey,
                        format!("dotted TOML key '{seg}' conflicts with existing definition"),
                    ));
                }
            }
        } else {
            if nodes.contains_key(&path) {
                return Err(PatchError::new(
                    PatchErrorCode::DuplicateKey,
                    format!("duplicate TOML key '{seg}'"),
                ));
            }
            nodes.insert(path.clone(), leaf_kind);
        }
    }
    Ok(())
}

fn strip_value_trailing_comment(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    let mut quote: Option<u8> = None;
    let mut multi = false;
    let mut sq = 0usize;
    let mut cu = 0usize;
    while i < bytes.len() {
        if let Some(q) = quote {
            if multi {
                let delim: &[u8] = if q == b'"' { b"\"\"\"" } else { b"'''" };
                if bytes[i..].starts_with(delim) {
                    i += quote_run_len(bytes, i, q);
                    quote = None;
                    multi = false;
                } else if q == b'"' && bytes[i] == b'\\' {
                    i += if i + 1 < bytes.len() { 2 } else { 1 };
                } else {
                    i += 1;
                }
            } else if q == b'"' && bytes[i] == b'\\' {
                i += if i + 1 < bytes.len() { 2 } else { 1 };
            } else if bytes[i] == q {
                quote = None;
                i += 1;
            } else {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'#' {
            if sq == 0 && cu == 0 {
                return raw[..i].trim_end();
            }
            if sq > 0 {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
        }
        if bytes[i..].starts_with(b"\"\"\"") {
            quote = Some(b'"');
            multi = true;
            i += 3;
        } else if bytes[i..].starts_with(b"'''") {
            quote = Some(b'\'');
            multi = true;
            i += 3;
        } else if bytes[i] == b'"' || bytes[i] == b'\'' {
            quote = Some(bytes[i]);
            multi = false;
            i += 1;
        } else if bytes[i] == b'[' {
            sq += 1;
            i += 1;
        } else if bytes[i] == b']' {
            sq = sq.saturating_sub(1);
            i += 1;
        } else if bytes[i] == b'{' {
            cu += 1;
            i += 1;
        } else if bytes[i] == b'}' {
            cu = cu.saturating_sub(1);
            i += 1;
        } else {
            i += 1;
        }
    }
    raw.trim_end()
}

fn validate_toml_value_depth(raw: &str, depth: usize) -> Result<(), PatchError> {
    if depth > 64 {
        return Err(PatchError::new(
            PatchErrorCode::NestingLimitExceeded,
            "TOML value nesting limit exceeded",
        ));
    }
    let val = strip_value_trailing_comment(raw);
    if val.is_empty() {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "empty TOML value",
        ));
    }
    if val.starts_with("\"\"\"") {
        return validate_multiline_string(val, '"');
    }
    if val.starts_with("'''") {
        return validate_multiline_string(val, '\'');
    }
    if val.starts_with('"') {
        let (_, end) = parse_toml_basic_string(val, 0)?;
        if end != val.len() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "trailing characters after TOML basic string",
            ));
        }
        return Ok(());
    }
    if val.starts_with('\'') {
        let (_, end) = parse_toml_literal_string(val, 0)?;
        if end != val.len() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "trailing characters after TOML literal string",
            ));
        }
        return Ok(());
    }
    if val.starts_with('[') && val.ends_with(']') {
        return validate_toml_array(val, depth + 1);
    }
    if val.starts_with('{') && val.ends_with('}') {
        return validate_inline_table(val, depth + 1);
    }
    if matches!(
        val,
        "true" | "false" | "inf" | "+inf" | "-inf" | "nan" | "+nan" | "-nan"
    ) {
        return Ok(());
    }
    if is_valid_toml_integer(val) || is_valid_toml_float(val) || is_valid_toml_datetime(val) {
        return Ok(());
    }
    Err(PatchError::new(
        PatchErrorCode::InvalidSyntax,
        "invalid TOML scalar value",
    ))
}

fn validate_multiline_string(val: &str, quote: char) -> Result<(), PatchError> {
    let q = quote as u8;
    let delim: &[u8] = if quote == '"' { b"\"\"\"" } else { b"'''" };
    let bytes = val.as_bytes();
    let mut i = 3usize;
    while i < bytes.len() {
        if bytes[i..].starts_with(delim) {
            let run = quote_run_len(bytes, i, q);
            if i + run == bytes.len() {
                return Ok(());
            }
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "trailing characters after multiline TOML string",
            ));
        }
        if quote == '"' && bytes[i] == b'\\' {
            i += if i + 1 < bytes.len() { 2 } else { 1 };
        } else {
            i += 1;
        }
    }
    Err(PatchError::new(
        PatchErrorCode::InvalidSyntax,
        "unterminated multiline TOML string",
    ))
}

fn skip_array_trivia(text: &str, mut pos: usize) -> usize {
    let bytes = text.as_bytes();
    while pos < bytes.len() {
        match bytes[pos] {
            b' ' | b'\t' | b'\r' | b'\n' => pos += 1,
            b'#' => {
                while pos < bytes.len() && bytes[pos] != b'\n' {
                    pos += 1;
                }
            }
            _ => break,
        }
    }
    pos
}

fn find_array_elem_end(text: &str, start: usize) -> usize {
    let bytes = text.as_bytes();
    let mut i = start;
    let mut sq = 0usize;
    let mut cu = 0usize;
    let mut quote: Option<(u8, bool)> = None;
    while i < bytes.len() {
        if let Some((q, multi)) = quote {
            if multi {
                let delim: &[u8] = if q == b'"' { b"\"\"\"" } else { b"'''" };
                if bytes[i..].starts_with(delim) {
                    i += quote_run_len(bytes, i, q);
                    quote = None;
                } else if q == b'"' && bytes[i] == b'\\' {
                    i += if i + 1 < bytes.len() { 2 } else { 1 };
                } else {
                    i += 1;
                }
            } else if q == b'"' && bytes[i] == b'\\' {
                i += if i + 1 < bytes.len() { 2 } else { 1 };
            } else if bytes[i] == q {
                quote = None;
                i += 1;
            } else {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'#' {
            if sq == 0 && cu == 0 {
                return i;
            }
            if sq > 0 {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
        }
        if bytes[i..].starts_with(b"\"\"\"") {
            quote = Some((b'"', true));
            i += 3;
        } else if bytes[i..].starts_with(b"'''") {
            quote = Some((b'\'', true));
            i += 3;
        } else if bytes[i] == b'"' || bytes[i] == b'\'' {
            quote = Some((bytes[i], false));
            i += 1;
        } else if bytes[i] == b'[' {
            sq += 1;
            i += 1;
        } else if bytes[i] == b']' {
            sq = sq.saturating_sub(1);
            i += 1;
        } else if bytes[i] == b'{' {
            cu += 1;
            i += 1;
        } else if bytes[i] == b'}' {
            cu = cu.saturating_sub(1);
            i += 1;
        } else if bytes[i] == b',' && sq == 0 && cu == 0 {
            return i;
        } else {
            i += 1;
        }
    }
    bytes.len()
}

fn validate_toml_array(val: &str, depth: usize) -> Result<(), PatchError> {
    let inner = &val[1..val.len() - 1];
    let mut pos = skip_array_trivia(inner, 0);
    while pos < inner.len() {
        let end = find_array_elem_end(inner, pos);
        let elem = inner[pos..end].trim();
        if elem.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "empty element or unexpected comma in TOML array",
            ));
        }
        validate_toml_value_depth(elem, depth)?;
        pos = skip_array_trivia(inner, end);
        if pos < inner.len() {
            if inner.as_bytes()[pos] != b',' {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "expected ',' between TOML array elements",
                ));
            }
            pos = skip_array_trivia(inner, pos + 1);
        }
    }
    Ok(())
}

fn trim_inline_ws(text: &str) -> &str {
    text.trim_matches(|c| matches!(c, ' ' | '\t'))
}

fn validate_inline_table(val: &str, depth: usize) -> Result<(), PatchError> {
    let inner = trim_inline_ws(&val[1..val.len() - 1]);
    if inner.is_empty() {
        return Ok(());
    }
    let mut nodes: HashMap<Vec<ScopeSeg>, NodeKind> = HashMap::new();
    let mut pos = 0usize;
    while pos < inner.len() {
        let (path, next) = parse_dotted_key(inner, pos)?;
        let eq = skip_inline_ws(inner, next);
        if inner.as_bytes().get(eq) != Some(&b'=') {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "expected '=' inside TOML inline table",
            ));
        }
        let val_start = skip_inline_ws(inner, eq + 1);
        let val_end = find_inline_value_end(inner, val_start)?;
        let val_slice = trim_inline_ws(&inner[val_start..val_end]);
        validate_toml_value_depth(val_slice, depth)?;
        let leaf_kind = if val_slice.starts_with('{') {
            NodeKind::InlineTable
        } else {
            NodeKind::Scalar
        };
        insert_assignment_path(&[], &path, leaf_kind, &mut nodes)?;
        pos = skip_inline_ws(inner, val_end);
        if pos < inner.len() {
            if inner.as_bytes()[pos] != b',' {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "expected ',' inside TOML inline table",
                ));
            }
            pos = skip_inline_ws(inner, pos + 1);
            if pos >= inner.len() {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "trailing comma is not permitted in TOML 1.0 inline table",
                ));
            }
        }
    }
    Ok(())
}

fn find_inline_value_end(text: &str, start: usize) -> Result<usize, PatchError> {
    let bytes = text.as_bytes();
    let mut i = start;
    let mut sq = 0usize;
    let mut cu = 0usize;
    let mut quote: Option<(u8, bool)> = None;
    while i < bytes.len() {
        if let Some((q, multi)) = quote {
            if multi {
                let delim: &[u8] = if q == b'"' { b"\"\"\"" } else { b"'''" };
                if bytes[i..].starts_with(delim) {
                    i += quote_run_len(bytes, i, q);
                    quote = None;
                } else if q == b'"' && bytes[i] == b'\\' {
                    i += if i + 1 < bytes.len() { 2 } else { 1 };
                } else {
                    i += 1;
                }
            } else if q == b'"' && bytes[i] == b'\\' {
                i += if i + 1 < bytes.len() { 2 } else { 1 };
            } else if bytes[i] == q {
                quote = None;
                i += 1;
            } else {
                i += 1;
            }
            continue;
        }
        if bytes[i..].starts_with(b"\"\"\"") {
            quote = Some((b'"', true));
            i += 3;
            continue;
        }
        if bytes[i..].starts_with(b"'''") {
            quote = Some((b'\'', true));
            i += 3;
            continue;
        }
        match bytes[i] {
            b'"' | b'\'' => {
                quote = Some((bytes[i], false));
                i += 1;
            }
            b'#' if sq > 0 => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'#' if sq == 0 && cu == 0 => {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "comments are not permitted inside TOML 1.0 inline tables",
                ));
            }
            b'\n' | b'\r' if sq == 0 && cu == 0 => {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "TOML 1.0 inline table cannot contain newlines outside value tokens",
                ));
            }
            b'[' => {
                sq += 1;
                i += 1;
            }
            b']' => {
                sq = sq.saturating_sub(1);
                i += 1;
            }
            b'{' => {
                cu += 1;
                i += 1;
            }
            b'}' => {
                cu = cu.saturating_sub(1);
                i += 1;
            }
            b',' if sq == 0 && cu == 0 => return Ok(i),
            _ => i += 1,
        }
    }
    Ok(bytes.len())
}

fn has_valid_underscores(digits: &str, is_digit: impl Fn(u8) -> bool) -> bool {
    let bytes = digits.as_bytes();
    if bytes.is_empty() || bytes[0] == b'_' || bytes[bytes.len() - 1] == b'_' {
        return false;
    }
    let mut prev_underscore = false;
    for &b in bytes {
        if b == b'_' {
            if prev_underscore {
                return false;
            }
            prev_underscore = true;
        } else if is_digit(b) {
            prev_underscore = false;
        } else {
            return false;
        }
    }
    true
}

fn is_valid_toml_integer(val: &str) -> bool {
    if let Some(hex) = val.strip_prefix("0x") {
        return has_valid_underscores(hex, |b| b.is_ascii_hexdigit())
            && i64::from_str_radix(&hex.replace('_', ""), 16).is_ok();
    }
    if let Some(oct) = val.strip_prefix("0o") {
        return has_valid_underscores(oct, |b| (b'0'..=b'7').contains(&b))
            && i64::from_str_radix(&oct.replace('_', ""), 8).is_ok();
    }
    if let Some(bin) = val.strip_prefix("0b") {
        return has_valid_underscores(bin, |b| b == b'0' || b == b'1')
            && i64::from_str_radix(&bin.replace('_', ""), 2).is_ok();
    }
    let (sign, rest) = if let Some(r) = val.strip_prefix('-') {
        ("-", r)
    } else if let Some(r) = val.strip_prefix('+') {
        ("", r)
    } else {
        ("", val)
    };
    if !has_valid_underscores(rest, |b| b.is_ascii_digit()) {
        return false;
    }
    if rest.len() > 1 && rest.starts_with('0') {
        return false;
    }
    let cleaned = format!("{sign}{}", rest.replace('_', ""));
    cleaned.parse::<i64>().is_ok()
}

fn is_valid_toml_float(val: &str) -> bool {
    if !val.contains('.') && !val.contains('e') && !val.contains('E') {
        return false;
    }
    let rest = val
        .strip_prefix('+')
        .or_else(|| val.strip_prefix('-'))
        .unwrap_or(val);
    let (mantissa, exp) = match rest.find(['e', 'E']) {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
        None => (rest, None),
    };
    let (int_part, frac_part) = match mantissa.find('.') {
        Some(idx) => (&mantissa[..idx], Some(&mantissa[idx + 1..])),
        None => (mantissa, None),
    };
    if !has_valid_underscores(int_part, |b| b.is_ascii_digit()) {
        return false;
    }
    if int_part.len() > 1 && int_part.starts_with('0') {
        return false;
    }
    if let Some(frac) = frac_part
        && !has_valid_underscores(frac, |b| b.is_ascii_digit())
    {
        return false;
    }
    if let Some(e) = exp {
        let e_digits = e
            .strip_prefix('+')
            .or_else(|| e.strip_prefix('-'))
            .unwrap_or(e);
        if !has_valid_underscores(e_digits, |b| b.is_ascii_digit()) {
            return false;
        }
    }
    true
}

fn parse_two_digits(bytes: &[u8]) -> Option<u8> {
    if bytes.len() == 2 && bytes[0].is_ascii_digit() && bytes[1].is_ascii_digit() {
        Some((bytes[0] - b'0') * 10 + (bytes[1] - b'0'))
    } else {
        None
    }
}

fn is_valid_date_prefix(bytes: &[u8]) -> bool {
    bytes.len() == 10
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && parse_two_digits(&bytes[5..7]).is_some_and(|m| (1..=12).contains(&m))
        && bytes[7] == b'-'
        && parse_two_digits(&bytes[8..10]).is_some_and(|d| (1..=31).contains(&d))
}

fn parse_time_prefix(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 8
        || bytes[2] != b':'
        || bytes[5] != b':'
        || parse_two_digits(&bytes[0..2]).is_none_or(|h| h > 23)
        || parse_two_digits(&bytes[3..5]).is_none_or(|m| m > 59)
        || parse_two_digits(&bytes[6..8]).is_none_or(|s| s > 60)
    {
        return None;
    }
    let mut pos = 8usize;
    if bytes.get(pos) == Some(&b'.') {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }
    Some(pos)
}

fn is_valid_toml_datetime(val: &str) -> bool {
    let bytes = val.as_bytes();
    if bytes.len() == 10 && is_valid_date_prefix(bytes) {
        return true;
    }
    if let Some(time_end) = parse_time_prefix(bytes)
        && time_end == bytes.len()
    {
        return true;
    }
    if bytes.len() > 11
        && is_valid_date_prefix(&bytes[..10])
        && matches!(bytes[10], b'T' | b't' | b' ')
        && let Some(rel_end) = parse_time_prefix(&bytes[11..])
    {
        let rest = &bytes[11 + rel_end..];
        if rest.is_empty() || matches!(rest, b"Z" | b"z") {
            return true;
        }
        if rest.len() == 6
            && matches!(rest[0], b'+' | b'-')
            && rest[3] == b':'
            && parse_two_digits(&rest[1..3]).is_some_and(|h| h <= 23)
            && parse_two_digits(&rest[4..6]).is_some_and(|m| m <= 59)
        {
            return true;
        }
    }
    false
}

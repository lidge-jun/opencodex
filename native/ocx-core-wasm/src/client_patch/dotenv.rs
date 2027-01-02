//! Linear-time surgical `.env` parser and patcher preserving comments, blank lines,
//! quotes, `export` prefixes, BOM, line endings, and unrelated variables.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::{PatchError, PatchErrorCode, PatchResult, sha256_hex};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DotenvUpsert {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DotenvPatchRequest {
    pub before: String,
    #[serde(default)]
    pub remove: Vec<String>,
    #[serde(default)]
    pub upsert: Vec<DotenvUpsert>,
    #[serde(default)]
    pub restore_absent_trailing_newline_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DotenvEntry {
    key: String,
    value: String,
    /// Start of the line (excluding a file-leading UTF-8 BOM), and end of the value token.
    start: usize,
    end: usize,
}

pub fn patch_dotenv_request(request: &DotenvPatchRequest) -> Result<PatchResult, PatchError> {
    patch_dotenv(
        &request.before,
        &request.remove,
        &request.upsert,
        request
            .restore_absent_trailing_newline_fingerprint
            .as_deref(),
    )
}

pub fn parse_dotenv(text: &str) -> Result<BTreeMap<String, String>, PatchError> {
    let entries = scan_dotenv_entries(text)?;
    let mut out = BTreeMap::new();
    for entry in entries {
        out.insert(entry.key, entry.value);
    }
    Ok(out)
}

pub fn patch_dotenv(
    before: &str,
    remove: &[String],
    upsert: &[DotenvUpsert],
    restore_absent_trailing_newline_fingerprint: Option<&str>,
) -> Result<PatchResult, PatchError> {
    for key in remove {
        validate_dotenv_key(key)?;
    }
    let mut pending: Vec<(String, String)> = Vec::with_capacity(upsert.len());
    let mut pending_index: HashMap<String, usize> = HashMap::new();
    for item in upsert {
        validate_dotenv_key(&item.key)?;
        validate_dotenv_unquoted_value(&item.value)?;
        if let Some(&idx) = pending_index.get(&item.key) {
            pending[idx].1 = item.value.clone();
        } else {
            pending_index.insert(item.key.clone(), pending.len());
            pending.push((item.key.clone(), item.value.clone()));
        }
    }

    let entries = scan_dotenv_entries(before)?;
    let managed: HashSet<&str> = remove
        .iter()
        .map(String::as_str)
        .chain(pending.iter().map(|(k, _)| k.as_str()))
        .collect();

    let mut matched: Vec<DotenvEntry> = Vec::new();
    let mut seen_managed: HashSet<&str> = HashSet::new();
    for entry in &entries {
        if managed.contains(entry.key.as_str()) {
            if !seen_managed.insert(entry.key.as_str()) {
                return Err(PatchError::new(
                    PatchErrorCode::DuplicateKey,
                    format!("duplicate managed dotenv key '{}'", entry.key),
                ));
            }
            matched.push(entry.clone());
        }
    }

    let eol = if before.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut text = before.to_owned();
    let mut handled_upserts: HashSet<String> = HashSet::new();

    for entry in matched.into_iter().rev() {
        if let Some(&idx) = pending_index.get(&entry.key) {
            let line = format!("{}={}", entry.key, pending[idx].1);
            text.replace_range(entry.start..entry.end, &line);
            handled_upserts.insert(entry.key);
            continue;
        }
        // Remove the entry; if only inline whitespace and a line break follow, remove them too.
        // If a `# comment` follows on the same line, keep the comment intact.
        let rest = &text[entry.end..];
        let mut advance = 0usize;
        for ch in rest.chars() {
            if is_inline_ws(ch) {
                advance += ch.len_utf8();
            } else {
                break;
            }
        }
        if rest[advance..].starts_with("\r\n") {
            advance += 2;
        } else if rest[advance..].starts_with('\n') || rest[advance..].starts_with('\r') {
            advance += 1;
        }
        text.replace_range(entry.start..entry.end + advance, "");
    }

    let mut added = String::new();
    for (key, value) in &pending {
        if !handled_upserts.contains(key) {
            added.push_str(key);
            added.push('=');
            added.push_str(value);
            added.push_str(eol);
        }
    }

    if !added.is_empty() {
        if !text.is_empty() && !text.ends_with('\n') && !text.ends_with('\r') {
            text.push_str(eol);
        }
        text.push_str(&added);
    } else if let Some(expected_fp) = restore_absent_trailing_newline_fingerprint
        && pending.is_empty()
    {
        let candidate = text
            .strip_suffix("\r\n")
            .or_else(|| text.strip_suffix('\n'));
        if let Some(stripped) = candidate
            && sha256_hex(stripped) == expected_fp
        {
            text = stripped.to_owned();
        }
    }

    // Re-scan output to ensure valid dotenv syntax.
    let _ = scan_dotenv_entries(&text)?;
    Ok(PatchResult {
        text,
        retained: Vec::new(),
    })
}

fn validate_dotenv_key(key: &str) -> Result<(), PatchError> {
    if key.is_empty() || !key.bytes().all(is_key_byte) {
        return Err(PatchError::new(
            PatchErrorCode::InvalidKey,
            format!("invalid dotenv key '{key}'"),
        ));
    }
    Ok(())
}

fn validate_dotenv_unquoted_value(value: &str) -> Result<(), PatchError> {
    if value.is_empty()
        || value.chars().any(|ch| {
            ch.is_whitespace()
                || matches!(ch, '#' | '\'' | '"' | '`' | '\\')
                || (ch as u32) < 0x20
                || ch as u32 == 0x7F
        })
    {
        return Err(PatchError::new(
            PatchErrorCode::InvalidValue,
            "dotenv value requires quoting or contains forbidden characters",
        ));
    }
    Ok(())
}

fn is_key_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn is_line_break(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn is_inline_ws(ch: char) -> bool {
    ch.is_whitespace() && !is_line_break(ch) && ch != '\u{FEFF}'
}

fn char_at(text: &str, pos: usize) -> Option<char> {
    text.get(pos..)?.chars().next()
}

fn advance_to_next_line(text: &str, mut pos: usize) -> usize {
    while let Some(ch) = char_at(text, pos) {
        pos += ch.len_utf8();
        if ch == '\r' {
            if text[pos..].starts_with('\n') {
                pos += 1;
            }
            return pos;
        }
        if is_line_break(ch) {
            return pos;
        }
    }
    pos
}

fn scan_dotenv_entries(text: &str) -> Result<Vec<DotenvEntry>, PatchError> {
    let mut entries = Vec::new();
    let mut pos = 0usize;
    let bom_len = if text.starts_with('\u{FEFF}') {
        '\u{FEFF}'.len_utf8()
    } else {
        0
    };

    while pos < text.len() {
        let line_start = if pos == 0 { bom_len } else { pos };
        let mut cur = line_start;
        while let Some(ch) = char_at(text, cur) {
            if is_inline_ws(ch) {
                cur += ch.len_utf8();
            } else {
                break;
            }
        }
        let Some(first) = char_at(text, cur) else {
            break;
        };
        if is_line_break(first) || first == '#' {
            pos = advance_to_next_line(text, cur);
            continue;
        }

        // Optional `export <ws>` prefix, unless `export` itself is the key (`export = 1`).
        let mut key_pos = cur;
        if let Some(after_export) = text[cur..].strip_prefix("export") {
            let mut ws_end = cur + "export".len();
            while let Some(ch) = char_at(text, ws_end) {
                if is_inline_ws(ch) {
                    ws_end += ch.len_utf8();
                } else {
                    break;
                }
            }
            if ws_end > cur + "export".len()
                && !after_export.is_empty()
                && text
                    .as_bytes()
                    .get(ws_end)
                    .copied()
                    .is_some_and(is_key_byte)
            {
                key_pos = ws_end;
            }
        }

        let key_start = key_pos;
        let mut key_end = key_start;
        while key_end < text.len() && is_key_byte(text.as_bytes()[key_end]) {
            key_end += 1;
        }
        if key_end == key_start {
            pos = advance_to_next_line(text, cur);
            continue;
        }

        let mut sep = key_end;
        while let Some(ch) = char_at(text, sep) {
            if is_inline_ws(ch) {
                sep += ch.len_utf8();
            } else {
                break;
            }
        }
        let sep_end = if text[sep..].starts_with('=') {
            sep + 1
        } else if text[sep..].starts_with(':') {
            let mut after_colon = sep + 1;
            while let Some(ch) = char_at(text, after_colon) {
                if is_inline_ws(ch) {
                    after_colon += ch.len_utf8();
                } else {
                    break;
                }
            }
            if after_colon == sep + 1 {
                pos = advance_to_next_line(text, cur);
                continue;
            }
            after_colon
        } else {
            pos = advance_to_next_line(text, cur);
            continue;
        };

        let mut val_start = sep_end;
        while let Some(ch) = char_at(text, val_start) {
            if is_inline_ws(ch) {
                val_start += ch.len_utf8();
            } else {
                break;
            }
        }

        let key = text[key_start..key_end].to_owned();
        let (value, entry_end, next_pos) = match char_at(text, val_start) {
            Some(quote @ ('\'' | '"' | '`')) => {
                let (decoded, close_end) = scan_quoted_dotenv_value(text, val_start, quote)?;
                let mut after = close_end;
                while let Some(ch) = char_at(text, after) {
                    if is_inline_ws(ch) {
                        after += ch.len_utf8();
                    } else {
                        break;
                    }
                }
                match char_at(text, after) {
                    None => (decoded, close_end, after),
                    Some('#') => (decoded, close_end, advance_to_next_line(text, after)),
                    Some(ch) if is_line_break(ch) => {
                        (decoded, close_end, advance_to_next_line(text, after))
                    }
                    Some(_) => {
                        return Err(PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "unexpected trailing token after quoted dotenv value",
                        ));
                    }
                }
            }
            Some('#') => (
                String::new(),
                sep_end,
                advance_to_next_line(text, val_start),
            ),
            Some(ch) if is_line_break(ch) => (
                String::new(),
                sep_end,
                advance_to_next_line(text, val_start),
            ),
            None => (String::new(), sep_end, val_start),
            Some(_) => {
                let mut val_end = val_start;
                while let Some(ch) = char_at(text, val_end) {
                    if ch == '#' || is_line_break(ch) {
                        break;
                    }
                    val_end += ch.len_utf8();
                }
                let raw = &text[val_start..val_end];
                let trimmed = raw.trim_end_matches(is_inline_ws);
                let end_offset = val_start + trimmed.len();
                (
                    trimmed.to_owned(),
                    end_offset,
                    advance_to_next_line(text, val_end),
                )
            }
        };

        entries.push(DotenvEntry {
            key,
            value,
            start: line_start,
            end: entry_end,
        });
        pos = next_pos;
    }

    Ok(entries)
}

fn scan_quoted_dotenv_value(
    text: &str,
    start: usize,
    quote: char,
) -> Result<(String, usize), PatchError> {
    let mut cur = start + 1;
    let mut raw = String::new();
    while let Some(ch) = char_at(text, cur) {
        if ch == '\\' && text[cur + 1..].starts_with(quote) {
            raw.push('\\');
            raw.push(quote);
            cur += 2;
            continue;
        }
        if ch == quote {
            let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
            let decoded = if quote == '"' {
                normalized.replace("\\n", "\n").replace("\\r", "\r")
            } else {
                normalized
            };
            return Ok((decoded, cur + 1));
        }
        raw.push(ch);
        cur += ch.len_utf8();
    }
    Err(PatchError::new(
        PatchErrorCode::InvalidSyntax,
        "unterminated quoted value in dotenv file",
    ))
}

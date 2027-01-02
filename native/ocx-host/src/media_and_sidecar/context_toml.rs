//! Fail-closed TOML parser for Codex `features.context_management` opt-in (P14-48).
//!
//! Mirrors `contextExperimentalEnabled` in `src/codex/context-compat.ts`.

use std::collections::HashSet;

#[derive(Clone, Copy, PartialEq, Eq)]
enum MultilineQuote {
    None,
    Basic,
    Literal,
}

fn is_valid_toml_bare_key_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn normalize_toml_key_path(raw: &str) -> Option<String> {
    let mut parts = Vec::new();
    for seg in raw.split('.') {
        let s = seg.trim();
        if !is_valid_toml_bare_key_segment(s) {
            return None;
        }
        parts.push(s);
    }
    (!parts.is_empty()).then(|| parts.join("."))
}

fn parse_inline_table_entries(raw: &str) -> Option<Vec<(String, String)>> {
    let inner = raw.strip_prefix('{')?.strip_suffix('}')?.trim();
    if inner.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut depth = 0usize;
    let mut in_dq = false;
    let mut in_sq = false;
    let mut esc = false;
    let mut start = 0usize;
    let bytes = inner.as_bytes();
    for i in 0..=bytes.len() {
        let at_end = i == bytes.len();
        let ch = if at_end { b',' } else { bytes[i] };
        if !at_end {
            if esc {
                esc = false;
                continue;
            }
            if in_dq {
                if ch == b'\\' {
                    esc = true;
                } else if ch == b'"' {
                    in_dq = false;
                }
                continue;
            }
            if in_sq {
                if ch == b'\'' {
                    in_sq = false;
                }
                continue;
            }
            match ch {
                b'"' => {
                    in_dq = true;
                    continue;
                }
                b'\'' => {
                    in_sq = true;
                    continue;
                }
                b'{' | b'[' => {
                    depth += 1;
                    continue;
                }
                b'}' | b']' => {
                    depth = depth.checked_sub(1)?;
                    continue;
                }
                _ => {}
            }
        }
        if ch == b',' && depth == 0 {
            let item = inner[start..i].trim();
            if item.is_empty() {
                return None;
            }
            let (k_raw, v_raw) = item.split_once('=')?;
            let key = normalize_toml_key_path(k_raw.trim())?;
            let val = v_raw.trim();
            if val.is_empty() || !seen.insert(key.clone()) {
                return None;
            }
            out.push((key, val.to_string()));
            start = i + 1;
        }
    }
    if in_dq || in_sq || depth != 0 {
        return None;
    }
    Some(out)
}

fn scan_toml_line(raw: &str, ml: &mut MultilineQuote) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut in_dq = false;
    let mut in_sq = false;
    let mut esc = false;
    let mut code_start = if *ml == MultilineQuote::None {
        0
    } else {
        bytes.len()
    };
    let mut code_end = bytes.len();

    while i < bytes.len() {
        match *ml {
            MultilineQuote::Basic => {
                if esc {
                    esc = false;
                    i += 1;
                    continue;
                }
                if bytes[i] == b'\\' {
                    esc = true;
                    i += 1;
                } else if bytes[i..].starts_with(b"\"\"\"") {
                    *ml = MultilineQuote::None;
                    i += 3;
                    code_start = i;
                } else {
                    i += 1;
                }
                continue;
            }
            MultilineQuote::Literal => {
                if bytes[i..].starts_with(b"'''") {
                    *ml = MultilineQuote::None;
                    i += 3;
                    code_start = i;
                } else {
                    i += 1;
                }
                continue;
            }
            MultilineQuote::None => {}
        }
        if in_dq {
            if esc {
                esc = false;
            } else if bytes[i] == b'\\' {
                esc = true;
            } else if bytes[i] == b'"' {
                in_dq = false;
            }
            i += 1;
            continue;
        }
        if in_sq {
            if bytes[i] == b'\'' {
                in_sq = false;
            }
            i += 1;
            continue;
        }
        if bytes[i..].starts_with(b"\"\"\"") {
            *ml = MultilineQuote::Basic;
            i += 3;
        } else if bytes[i..].starts_with(b"'''") {
            *ml = MultilineQuote::Literal;
            i += 3;
        } else if bytes[i] == b'"' {
            in_dq = true;
            i += 1;
        } else if bytes[i] == b'\'' {
            in_sq = true;
            i += 1;
        } else if bytes[i] == b'#' {
            code_end = i;
            break;
        } else {
            i += 1;
        }
    }
    if in_dq || in_sq {
        return None;
    }
    if code_start >= code_end {
        return Some(String::new());
    }
    Some(raw[code_start..code_end].trim().to_string())
}

/// Fail-closed TOML parser for `features.context_management` matching `contextExperimentalEnabled`:
/// rejects syntax errors, unclosed multiline strings, and duplicate/conflicting keys across the file.
pub fn context_experimental_enabled(toml_content: &str) -> bool {
    let mut section = String::new();
    let mut ml = MultilineQuote::None;
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut seen_tables: HashSet<String> = HashSet::new();
    let mut enabled = false;

    for raw_line in toml_content.lines() {
        let was_multiline = ml != MultilineQuote::None;
        let Some(line) = scan_toml_line(raw_line, &mut ml) else {
            return false;
        };
        if was_multiline {
            if !line.is_empty() {
                return false;
            }
            continue;
        }
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            let (is_array, inner) =
                if let Some(arr) = line.strip_prefix("[[").and_then(|s| s.strip_suffix("]]")) {
                    (true, arr.trim())
                } else if let Some(tbl) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                    if tbl.starts_with('[') || tbl.ends_with(']') {
                        return false;
                    }
                    (false, tbl.trim())
                } else {
                    return false;
                };
            let Some(norm_sec) = normalize_toml_key_path(inner) else {
                return false;
            };
            if !is_array && (!seen_tables.insert(norm_sec.clone()) || seen_keys.contains(&norm_sec))
            {
                return false;
            }
            section = norm_sec;
            continue;
        }
        let Some((lhs, rhs)) = line.split_once('=') else {
            return false;
        };
        let Some(norm_key) = normalize_toml_key_path(lhs.trim()) else {
            return false;
        };
        let val = rhs.trim();
        if val.is_empty() {
            return false;
        }
        let full_path = if section.is_empty() {
            norm_key
        } else {
            format!("{section}.{norm_key}")
        };
        if !seen_keys.insert(full_path.clone()) || seen_tables.contains(&full_path) {
            return false;
        }
        if full_path == "features.context_management" {
            if val == "true" {
                enabled = true;
            } else if val.starts_with('{') {
                let Some(entries) = parse_inline_table_entries(val) else {
                    return false;
                };
                for (k, v) in entries {
                    let sub = format!("{full_path}.{k}");
                    if !seen_keys.insert(sub) {
                        return false;
                    }
                    if k == "experimental_mode" && v == "true" {
                        enabled = true;
                    }
                }
            }
        } else if full_path == "features.context_management.experimental_mode" && val == "true" {
            enabled = true;
        } else if val.starts_with('{') && parse_inline_table_entries(val).is_none() {
            return false;
        }
    }
    if ml != MultilineQuote::None {
        return false;
    }
    enabled
}

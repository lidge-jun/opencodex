use std::io::Read;
use std::path::Path;

use serde_json::Value;

use crate::ledgers::fs_io::{PrivateIoError, open_private_readonly};

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForwardFormatError {
    pub store_id: String,
    pub found: u64,
    pub supported: u64,
}

impl std::fmt::Display for ForwardFormatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} was written by a newer OpenCodex (data format {}, this build supports up to {}). It was left unchanged; update OpenCodex to use it.",
            self.store_id, self.found, self.supported
        )
    }
}

impl std::error::Error for ForwardFormatError {}

pub fn assert_version_supported(
    store_id: &str,
    found: u64,
    supported: u64,
) -> Result<(), ForwardFormatError> {
    if found > supported {
        return Err(ForwardFormatError {
            store_id: store_id.to_owned(),
            found,
            supported,
        });
    }
    Ok(())
}

/// Inspect `text` like `src/state/format-guard.ts:parseJsonStore`:
/// checks leading `version` and `minReader`, falls back to scanning any `"minReader": <digits>`
/// on truncated/unparseable JSON, and checks parsed root `version` and `minReader`.
pub fn parse_json_store_guarded(
    store_id: &str,
    text: &str,
    supported: u64,
) -> Result<Option<Value>, ForwardFormatError> {
    check_leading_members(store_id, text, supported)?;
    let parsed: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(_) => {
            scan_min_reader_anywhere(store_id, text, supported)?;
            return Ok(None);
        }
    };
    if let Some(obj) = parsed.as_object() {
        check_json_number_field(store_id, obj.get("version"), supported)?;
        check_json_number_field(store_id, obj.get("minReader"), supported)?;
    }
    Ok(Some(parsed))
}

fn check_json_number_field(
    store_id: &str,
    field: Option<&Value>,
    supported: u64,
) -> Result<(), ForwardFormatError> {
    let Some(val) = field else {
        return Ok(());
    };
    if let Some(n) = val.as_u64() {
        return assert_version_supported(store_id, n, supported);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f > (supported as f64)
    {
        return Err(ForwardFormatError {
            store_id: store_id.to_owned(),
            found: f.ceil() as u64,
            supported,
        });
    }
    Ok(())
}

fn check_leading_members(
    store_id: &str,
    text: &str,
    supported: u64,
) -> Result<(), ForwardFormatError> {
    let bytes = text.strip_prefix('\u{FEFF}').unwrap_or(text).as_bytes();
    let mut i = skip_ws(bytes, 0);
    if bytes.get(i) != Some(&b'{') {
        return Ok(());
    }
    i += 1;
    let limit = bytes.len().min(4096);
    while i < limit {
        i = skip_ws(bytes, i);
        let Some((key, next)) = read_json_string(bytes, i) else {
            break;
        };
        i = skip_ws(bytes, next);
        if bytes.get(i) != Some(&b':') {
            break;
        }
        i = skip_ws(bytes, i + 1);
        let Some((val_slice, after_val)) = read_scalar_token(bytes, i) else {
            break;
        };
        if (key == "version" || key == "minReader")
            && let Some(found) = parse_positive_number(val_slice)
        {
            assert_version_supported(store_id, found, supported)?;
        }
        i = skip_ws(bytes, after_val);
        match bytes.get(i) {
            Some(&b',') => i += 1,
            _ => break,
        }
    }
    Ok(())
}

fn scan_min_reader_anywhere(
    store_id: &str,
    text: &str,
    supported: u64,
) -> Result<(), ForwardFormatError> {
    const NEEDLE: &str = "\"minReader\"";
    let mut rest = text;
    while let Some(pos) = rest.find(NEEDLE) {
        let after = &rest[pos + NEEDLE.len()..];
        let trimmed = after.trim_start();
        if let Some(after_colon) = trimmed.strip_prefix(':') {
            let digits: String = after_colon
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(found) = digits.parse::<u64>() {
                assert_version_supported(store_id, found, supported)?;
            }
        }
        rest = after;
    }
    Ok(())
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while let Some(&b) = bytes.get(i) {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        } else {
            break;
        }
    }
    i
}

fn read_json_string(bytes: &[u8], start: usize) -> Option<(&str, usize)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => {
                let s = std::str::from_utf8(&bytes[start + 1..i]).ok()?;
                return Some((s, i + 1));
            }
            _ => i += 1,
        }
    }
    None
}

fn read_scalar_token(bytes: &[u8], start: usize) -> Option<(&str, usize)> {
    let first = *bytes.get(start)?;
    if first == b'"' {
        let (_, end) = read_json_string(bytes, start)?;
        let s = std::str::from_utf8(&bytes[start..end]).ok()?;
        return Some((s, end));
    }
    if first == b'{' || first == b'[' {
        return None;
    }
    let mut end = start;
    while let Some(&b) = bytes.get(end) {
        if matches!(b, b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n') {
            break;
        }
        end += 1;
    }
    if end == start {
        return None;
    }
    let s = std::str::from_utf8(&bytes[start..end]).ok()?;
    Some((s, end))
}

fn parse_positive_number(token: &str) -> Option<u64> {
    if let Ok(n) = token.parse::<u64>() {
        return Some(n);
    }
    let f: f64 = token.parse().ok()?;
    if f.is_finite() && f >= 0.0 {
        Some(f.ceil() as u64)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqliteHeaderProbe {
    Missing,
    Valid {
        user_version: u32,
        schema_cookie: u32,
    },
    ForeignOrCorrupt,
}

/// Read-only inspection of the first 100 bytes of a SQLite file without opening SQLite
/// or checkpointing any WAL sidecar.
pub fn probe_sqlite_header_readonly(path: &Path) -> Result<SqliteHeaderProbe, PrivateIoError> {
    let Some(mut file) = open_private_readonly(path)? else {
        return Ok(SqliteHeaderProbe::Missing);
    };
    let mut header = [0u8; 100];
    let mut read_total = 0usize;
    while read_total < header.len() {
        let n = file.read(&mut header[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    if read_total < 100 || &header[0..16] != SQLITE_MAGIC {
        return Ok(SqliteHeaderProbe::ForeignOrCorrupt);
    }
    let schema_cookie = u32::from_be_bytes([header[40], header[41], header[42], header[43]]);
    let user_version = u32::from_be_bytes([header[60], header[61], header[62], header[63]]);
    Ok(SqliteHeaderProbe::Valid {
        user_version,
        schema_cookie,
    })
}

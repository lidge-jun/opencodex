use std::fmt;
use std::fs;
use std::io;
use std::path::Path;

use serde_json::Value;

use super::private_fs::{SafeReadError, read_leading_nofollow, read_regular_nofollow};

const LEADING_FORMAT_CHECK_BYTES: u64 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForwardFormatError {
    pub store_id: String,
    pub found: u64,
    pub supported: u64,
}

impl fmt::Display for ForwardFormatError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} was written by a newer OpenCodex (data format {}, this build supports up to {}). It was left unchanged; update OpenCodex to use it.",
            self.store_id, self.found, self.supported
        )
    }
}

impl std::error::Error for ForwardFormatError {}

#[derive(Debug)]
pub enum StoreGuardError {
    ForwardFormat(ForwardFormatError),
    Unreadable,
}

impl From<ForwardFormatError> for StoreGuardError {
    fn from(err: ForwardFormatError) -> Self {
        Self::ForwardFormat(err)
    }
}

/// Check leading JSON scalar fields (`field` and `"minReader"`) against `max_supported`,
/// mirroring `assertLeadingJsonSupported` in `src/state/format-guard.ts`.
pub fn check_leading_json_supported(
    store_id: &str,
    text: &str,
    field: &str,
    max_supported: u64,
) -> Result<(), ForwardFormatError> {
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    let Some(mut rest) = trimmed.strip_prefix('{') else {
        return Ok(());
    };
    loop {
        rest = rest.trim_start();
        let Some((key, after_key)) = consume_json_string(rest) else {
            break;
        };
        let Some(after_colon) = after_key.trim_start().strip_prefix(':') else {
            break;
        };
        let val_start = after_colon.trim_start();
        let Some((raw_val, after_val)) = consume_json_scalar(val_start) else {
            break;
        };
        if (key == field || key == "minReader")
            && let Ok(num) = raw_val.parse::<f64>()
            && num.is_finite()
            && num > max_supported as f64
        {
            return Err(ForwardFormatError {
                store_id: store_id.to_owned(),
                found: num.trunc() as u64,
                supported: max_supported,
            });
        }
        let next = after_val.trim_start();
        if let Some(after_comma) = next.strip_prefix(',') {
            rest = after_comma;
        } else {
            break;
        }
    }
    Ok(())
}

fn consume_json_string(input: &str) -> Option<(String, &str)> {
    let bytes = input.as_bytes();
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut i = 1;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'"' {
            let slice = &input[..=i];
            let decoded: String = serde_json::from_str(slice).ok()?;
            return Some((decoded, &input[i + 1..]));
        }
        i += 1;
    }
    None
}

fn consume_json_scalar(input: &str) -> Option<(&str, &str)> {
    if input.starts_with('"') {
        let bytes = input.as_bytes();
        let mut i = 1;
        let mut escaped = false;
        while i < bytes.len() {
            let b = bytes[i];
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                return Some((&input[..=i], &input[i + 1..]));
            }
            i += 1;
        }
        return None;
    }
    let end = input
        .find(|c: char| c.is_whitespace() || matches!(c, ',' | '}'))
        .unwrap_or(input.len());
    if end == 0 {
        return None;
    }
    let token = &input[..end];
    if matches!(token, "true" | "false" | "null") || token.parse::<f64>().is_ok() {
        Some((token, &input[end..]))
    } else {
        None
    }
}

/// Parse a JSON store document while checking `field` and `minReader` forward-format limits.
pub fn parse_json_store_guarded(
    store_id: &str,
    text: &str,
    field: &str,
    max_supported: u64,
) -> Result<Option<Value>, ForwardFormatError> {
    check_leading_json_supported(store_id, text, field, max_supported)?;
    match serde_json::from_str::<Value>(text) {
        Ok(value) => {
            if let Some(obj) = value.as_object() {
                for key in [field, "minReader"] {
                    if let Some(num) = obj.get(key).and_then(Value::as_f64)
                        && num.is_finite()
                        && num > max_supported as f64
                    {
                        return Err(ForwardFormatError {
                            store_id: store_id.to_owned(),
                            found: num.trunc() as u64,
                            supported: max_supported,
                        });
                    }
                }
            }
            Ok(Some(value))
        }
        Err(_) => {
            scan_min_reader_in_corrupt_text(store_id, text, max_supported)?;
            Ok(None)
        }
    }
}

pub fn scan_min_reader_in_corrupt_text(
    store_id: &str,
    text: &str,
    max_supported: u64,
) -> Result<(), ForwardFormatError> {
    let needle = "\"minReader\"";
    let mut rest = text;
    while let Some(pos) = rest.find(needle) {
        rest = &rest[pos + needle.len()..];
        let after = rest.trim_start();
        let Some(after_colon) = after.strip_prefix(':') else {
            continue;
        };
        let digits: String = after_colon
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if !digits.is_empty() {
            let found = digits.parse::<u64>().unwrap_or(u64::MAX);
            if found > max_supported {
                return Err(ForwardFormatError {
                    store_id: store_id.to_owned(),
                    found,
                    supported: max_supported,
                });
            }
        }
    }
    Ok(())
}

/// Check an on-disk JSON store file for forward-format version/minReader before writing.
/// Missing files pass; unreadable or symlinked existing files fail closed (`Unreadable`).
pub fn assert_json_store_file_supported(
    store_id: &str,
    path: &Path,
    max_parse_bytes: usize,
    max_supported: u64,
) -> Result<(), StoreGuardError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(StoreGuardError::Unreadable),
    };
    if !meta.file_type().is_file() {
        return Err(StoreGuardError::Unreadable);
    }
    let leading = read_leading_nofollow(path, LEADING_FORMAT_CHECK_BYTES)
        .map_err(|_| StoreGuardError::Unreadable)?;
    let leading_text = String::from_utf8_lossy(&leading);
    check_leading_json_supported(store_id, &leading_text, "version", max_supported)?;
    if meta.len() <= max_parse_bytes as u64 {
        let bytes = match read_regular_nofollow(path, max_parse_bytes as u64, false) {
            Ok(b) => b,
            Err(SafeReadError::NotFound) => return Ok(()),
            Err(SafeReadError::TooLarge) => return Ok(()),
            Err(SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
                return Err(StoreGuardError::Unreadable);
            }
        };
        let text = String::from_utf8_lossy(&bytes);
        let _ = parse_json_store_guarded(store_id, &text, "version", max_supported)?;
    }
    Ok(())
}

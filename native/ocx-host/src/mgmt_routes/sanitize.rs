//! Secret-, path-, and email-free sanitization plus bounded non-symlink passive
//! file readers shared across Batch 1 management routes.

use std::fs;
use std::io::{self, Read};
use std::path::Path;

use serde_json::{Map, Value};

use crate::auth::session::open_readonly_nofollow;
use crate::secret::redact_text;

pub const MAX_PASSIVE_JSON_BYTES: u64 = 256 * 1024;
pub const MAX_FEATURE_SAFETY_BYTES: u64 = 64 * 1024;

#[derive(Debug)]
pub enum PassiveFileRead {
    Missing,
    Ok(String),
    Unreadable,
}

/// Read a bounded regular file under `home_dir` by verifying that every
/// intermediate directory component is a real non-symlink directory before
/// opening the leaf with `O_NOFOLLOW | O_NONBLOCK`.
pub fn read_bounded_home_file(
    home_dir: &Path,
    components: &[&str],
    max_bytes: u64,
) -> PassiveFileRead {
    if components.is_empty() {
        return PassiveFileRead::Unreadable;
    }
    let mut cur = home_dir.to_path_buf();
    for (idx, &part) in components.iter().enumerate() {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.contains('/')
            || part.contains('\\')
        {
            return PassiveFileRead::Unreadable;
        }
        cur.push(part);
        let is_last = idx + 1 == components.len();
        if !is_last {
            match fs::symlink_metadata(&cur) {
                Ok(meta) if meta.file_type().is_dir() => {}
                Ok(_) => return PassiveFileRead::Unreadable,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    return PassiveFileRead::Missing;
                }
                Err(_) => return PassiveFileRead::Unreadable,
            }
        }
    }
    read_bounded_regular_file(&cur, max_bytes)
}

/// Read a bounded regular file using `O_NOFOLLOW | O_NONBLOCK` without creating
/// or mutating any filesystem state.
pub fn read_bounded_regular_file(path: &Path, max_bytes: u64) -> PassiveFileRead {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return PassiveFileRead::Missing,
        Err(_) => return PassiveFileRead::Unreadable,
    };
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return PassiveFileRead::Unreadable;
    }
    let file = match open_readonly_nofollow(path) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return PassiveFileRead::Missing,
        Err(_) => return PassiveFileRead::Unreadable,
    };
    let Ok(fd_meta) = file.metadata() else {
        return PassiveFileRead::Unreadable;
    };
    if !fd_meta.file_type().is_file() || fd_meta.len() > max_bytes {
        return PassiveFileRead::Unreadable;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != fd_meta.dev() || meta.ino() != fd_meta.ino() {
            return PassiveFileRead::Unreadable;
        }
    }
    let mut buf = Vec::with_capacity((fd_meta.len() as usize).min(max_bytes as usize));
    let read_res = file.take(max_bytes.saturating_add(1)).read_to_end(&mut buf);
    match read_res {
        Ok(_) if (buf.len() as u64) <= max_bytes => match String::from_utf8(buf) {
            Ok(text) => PassiveFileRead::Ok(text),
            Err(_) => PassiveFileRead::Unreadable,
        },
        _ => PassiveFileRead::Unreadable,
    }
}

pub fn contains_path_like(value: &str) -> bool {
    let bytes = value.as_bytes();
    for i in 0..bytes.len() {
        if i + 2 < bytes.len()
            && bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && matches!(bytes[i + 2], b'\\' | b'/')
        {
            return true;
        }
    }
    const UNIX_ROOTS: [&str; 13] = [
        "/Users/",
        "/home/",
        "/tmp/",
        "/var/",
        "/etc/",
        "/opt/",
        "/mnt/",
        "/root/",
        "/private/",
        "/proc/",
        "/sys/",
        "/dev/",
        "/usr/",
    ];
    UNIX_ROOTS.iter().any(|prefix| value.contains(prefix))
}

pub fn contains_email_like(value: &str) -> bool {
    for token in value.split(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | '<' | '>' | '"' | '\'' | '(' | ')')
    }) {
        let Some((local, domain)) = token.split_once('@') else {
            continue;
        };
        if local.is_empty() || domain.is_empty() || domain.contains('@') {
            continue;
        }
        if let Some((host, tld)) = domain.rsplit_once('.')
            && !host.is_empty()
            && !tld.is_empty()
            && !host.starts_with('.')
            && !host.ends_with('.')
        {
            return true;
        }
    }
    false
}

pub fn is_secret_free(value: &str) -> bool {
    !contains_path_like(value)
        && !contains_email_like(value)
        && !contains_ocx_token_prefix(value)
        && redact_text(value) == value
}

fn contains_ocx_token_prefix(value: &str) -> bool {
    const PREFIXES: [&str; 10] = [
        "ocx_admin_",
        "ocx_session_",
        "ocx_device_",
        "ocx_proof_",
        "ocx_pair_",
        "ocx_catalog_",
        "ocx_data_",
        "ocx_hub_relay_",
        "ocx_gui_",
        "ocxrw_",
    ];
    PREFIXES.iter().any(|p| value.contains(p))
}

pub fn clean_semver(value: Option<&str>) -> Option<String> {
    let s = value?;
    if s.is_empty() || s.len() > 64 || !is_secret_free(s) {
        return None;
    }
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (s, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    if let Some(p) = pre
        && (p.is_empty()
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')))
    {
        return None;
    }
    Some(s.to_owned())
}

pub fn clean_ident(value: Option<&str>) -> Option<String> {
    let s = value?;
    let b = s.as_bytes();
    if b.is_empty()
        || b.len() > 32
        || !b[0].is_ascii_alphanumeric()
        || !b
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        || !is_secret_free(s)
    {
        return None;
    }
    Some(s.to_owned())
}

pub fn clean_reason(value: Option<&str>) -> Option<String> {
    let s = value?;
    let b = s.as_bytes();
    if b.is_empty()
        || b.len() > 64
        || !b
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b':' | b'-'))
        || !is_secret_free(s)
    {
        return None;
    }
    Some(s.to_owned())
}

pub fn clean_hex(value: Option<&str>, exact_len: usize) -> Option<String> {
    let s = value?;
    if s.len() != exact_len || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some(s.to_owned())
}

pub fn clean_iso_timestamp(value: Option<&str>) -> Option<String> {
    let s = value?;
    crate::usage_store::parse_iso8601_ms(s).map(|_| s.to_owned())
}

pub fn sanitize_output_tree(value: Value) -> Value {
    match value {
        Value::String(s) => {
            if is_secret_free(&s) {
                Value::String(s)
            } else {
                Value::String("unknown".to_owned())
            }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sanitize_output_tree).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k, sanitize_output_tree(v));
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// Sanitize a free-text unknown feature identifier (`printable` in `src/features/kill-switches.ts`).
pub fn printable_feature_id(raw: &str) -> String {
    raw.chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '?'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        clean_hex, clean_ident, clean_semver, contains_email_like, contains_path_like,
        is_secret_free, sanitize_output_tree,
    };

    #[test]
    fn detects_paths_emails_and_tokens() {
        assert!(contains_path_like("/Users/alice/.opencodex/config.json"));
        assert!(contains_path_like("/home/alice/secret"));
        assert!(contains_path_like(r"C:\Users\alice\AppData"));
        assert!(!contains_path_like("ocx.system-runtime/1"));

        assert!(contains_email_like("alice@example.com"));
        assert!(contains_email_like("err bob@example.org failed"));
        assert!(!contains_email_like("no-email-here"));

        assert!(!is_secret_free("sk-live-secret-999999"));
        assert!(!is_secret_free("ocx_admin_abcdef123456"));
        assert!(is_secret_free("ocx.system-runtime/1"));

        let sanitized = sanitize_output_tree(json!({
            "ok": "standalone",
            "leakedPath": "/home/alice/x",
            "leakedEmail": "alice@example.com",
            "leakedKey": concat!("sk-", "live-999999999"),
        }));
        assert_eq!(sanitized["ok"], "standalone");
        assert_eq!(sanitized["leakedPath"], "unknown");
        assert_eq!(sanitized["leakedEmail"], "unknown");
        assert_eq!(sanitized["leakedKey"], "unknown");

        assert_eq!(
            clean_semver(Some("2.100.0-beta.1")).as_deref(),
            Some("2.100.0-beta.1")
        );
        assert_eq!(clean_semver(Some("not-a-ver")), None);
        assert_eq!(
            clean_ident(Some("rust-engine")).as_deref(),
            Some("rust-engine")
        );
        assert_eq!(
            clean_hex(Some(&"a".repeat(40)), 40).as_deref(),
            Some("a".repeat(40).as_str())
        );
    }
}

//! Cross-platform storage path and SQLite URI helpers.
#![forbid(unsafe_code)]

use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};

pub const OCX_DB_FILENAME: &str = "ocx.db";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlatformPathError {
    NonUtf8Path,
    EmptyPath,
}

impl fmt::Display for PlatformPathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NonUtf8Path => write!(f, "storage path is not valid UTF-8"),
            Self::EmptyPath => write!(f, "storage path is empty"),
        }
    }
}

impl std::error::Error for PlatformPathError {}

pub fn ocx_db_path(home: &Path) -> PathBuf {
    home.join(OCX_DB_FILENAME)
}

pub fn ocx_db_backup_dir(home: &Path) -> PathBuf {
    home.join("backups").join("db")
}

pub fn ocx_db_conflicts_dir(home: &Path) -> PathBuf {
    home.join("backups").join("conflicts")
}

pub fn wal_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, "-wal")
}

pub fn shm_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, "-shm")
}

pub fn journal_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, "-journal")
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

/// Build an RFC-safe SQLite `file:` URI for POSIX, relative, Windows drive, and UNC paths.
pub fn sqlite_file_uri(path: &Path, query: &str) -> Result<String, PlatformPathError> {
    let raw = path.to_str().ok_or(PlatformPathError::NonUtf8Path)?;
    if raw.is_empty() {
        return Err(PlatformPathError::EmptyPath);
    }
    let base = build_file_uri_from_str(raw);
    if query.is_empty() {
        Ok(base)
    } else {
        Ok(format!("{base}?{query}"))
    }
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn build_file_uri_from_str(raw: &str) -> String {
    if let Some(unc) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        let encoded = encode_uri_segments(unc.replace('\\', "/").as_str(), false);
        return format!("file:////{encoded}");
    }
    let trimmed_extended = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    if let Some(unc) = trimmed_extended
        .strip_prefix(r"\\")
        .or_else(|| trimmed_extended.strip_prefix("//"))
    {
        let encoded = encode_uri_segments(unc.replace('\\', "/").as_str(), false);
        return format!("file:////{encoded}");
    }
    if is_windows_drive_path(trimmed_extended) {
        let slashed = trimmed_extended.replace('\\', "/");
        let encoded = encode_uri_segments(&slashed, true);
        return format!("file:///{encoded}");
    }
    let slashed = trimmed_extended.replace('\\', "/");
    let encoded = encode_uri_segments(&slashed, false);
    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        // SQLite relative URI form: `file:rel/path` (never `file:///rel/path`, which is root-anchored).
        format!("file:{encoded}")
    }
}

fn encode_uri_segments(path: &str, preserve_leading_drive_colon: bool) -> String {
    let mut out = String::with_capacity(path.len());
    for (idx, byte) in path.bytes().enumerate() {
        let keep_colon = preserve_leading_drive_colon && idx == 1 && byte == b':';
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char);
            }
            b':' if keep_colon => out.push(':'),
            _ => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "%{byte:02X}");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_paths_preserve_extension() {
        let db = Path::new("/tmp/state/ocx.db");
        assert_eq!(wal_path(db), PathBuf::from("/tmp/state/ocx.db-wal"));
        assert_eq!(shm_path(db), PathBuf::from("/tmp/state/ocx.db-shm"));
        assert_eq!(journal_path(db), PathBuf::from("/tmp/state/ocx.db-journal"));
    }

    #[test]
    fn sqlite_file_uri_encodes_special_characters_and_relative_paths() {
        let uri = sqlite_file_uri(Path::new("/tmp/a b/c#1?2%3/x:y.db"), "mode=ro").expect("uri");
        assert_eq!(uri, "file:///tmp/a%20b/c%231%3F2%253/x%3Ay.db?mode=ro");

        let rel = sqlite_file_uri(Path::new("sub/dir/ocx.db"), "mode=ro").expect("rel uri");
        assert_eq!(rel, "file:sub/dir/ocx.db?mode=ro");
    }

    #[test]
    fn sqlite_file_uri_handles_windows_drive_extended_and_unc() {
        assert_eq!(
            build_file_uri_from_str(r"C:\fixture\ocx.db"),
            "file:///C:/fixture/ocx.db"
        );
        assert_eq!(
            build_file_uri_from_str(r"\\?\C:\fixture\ocx.db"),
            "file:///C:/fixture/ocx.db"
        );
        assert_eq!(
            build_file_uri_from_str(r"\\server\share\ocx.db"),
            "file:////server/share/ocx.db"
        );
        assert_eq!(
            build_file_uri_from_str(r"\\?\UNC\server\share\ocx.db"),
            "file:////server/share/ocx.db"
        );
    }

    #[test]
    fn sqlite_file_uri_rejects_empty_path() {
        assert_eq!(
            sqlite_file_uri(Path::new(""), "mode=ro"),
            Err(PlatformPathError::EmptyPath)
        );
    }
}

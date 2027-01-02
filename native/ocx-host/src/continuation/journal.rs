use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::private_fs::{
    SafeReadError, append_private_nofollow, is_symlink_or_reparse, read_leading_nofollow,
    read_regular_nofollow, sha256_hex,
};
use super::snapshot::{
    ForwardFormatError, StoreGuardError, StoredResponseState, check_leading_json_supported,
    parse_json_store_guarded, serialize_snapshot_entry_state,
};

pub const DELTA_JOURNAL_VERSION: u32 = 1;
pub const DELTA_JOURNAL_FILE_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const DELTA_JOURNAL_DEFAULT_ENABLE_FROM_BYTES: usize = 1024 * 1024;
pub const DELTA_JOURNAL_DEFAULT_MIN_COMPACT_BYTES: usize = 2 * 1024 * 1024;
pub const DELTA_JOURNAL_DEFAULT_MAX_COMPACT_BYTES: usize = 4 * 1024 * 1024;
pub const DELTA_JOURNAL_DEFAULT_MAX_RECORDS: usize = 256;
pub const DELTA_JOURNAL_DEFAULT_MAX_AGE_MS: i64 = 30 * 60 * 1_000;
const LEADING_CHECK_BYTES: u64 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeltaCompactionThresholds {
    pub enable_from_bytes: usize,
    pub min_compact_bytes: usize,
    pub max_compact_bytes: usize,
    pub max_records: usize,
    pub max_age_ms: i64,
}

impl Default for DeltaCompactionThresholds {
    fn default() -> Self {
        Self {
            enable_from_bytes: DELTA_JOURNAL_DEFAULT_ENABLE_FROM_BYTES,
            min_compact_bytes: DELTA_JOURNAL_DEFAULT_MIN_COMPACT_BYTES,
            max_compact_bytes: DELTA_JOURNAL_DEFAULT_MAX_COMPACT_BYTES,
            max_records: DELTA_JOURNAL_DEFAULT_MAX_RECORDS,
            max_age_ms: DELTA_JOURNAL_DEFAULT_MAX_AGE_MS,
        }
    }
}

impl DeltaCompactionThresholds {
    pub fn compact_byte_threshold(self, base_snapshot_bytes: usize) -> usize {
        let scaled = base_snapshot_bytes / 2;
        scaled
            .max(self.min_compact_bytes)
            .min(self.max_compact_bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotDiskIdentity {
    #[cfg(unix)]
    pub dev: u64,
    #[cfg(unix)]
    pub ino: u64,
    pub size: usize,
    pub digest: String,
    pub target: PathBuf,
}

pub fn delta_journal_path(snapshot_path: &Path) -> PathBuf {
    let mut os = snapshot_path.as_os_str().to_os_string();
    os.push(".delta.jsonl");
    PathBuf::from(os)
}

pub fn capture_snapshot_disk_identity(
    snapshot_path: &Path,
    bytes: &[u8],
    digest: &str,
) -> Option<SnapshotDiskIdentity> {
    let meta = fs::symlink_metadata(snapshot_path).ok()?;
    if !meta.file_type().is_file() || is_symlink_or_reparse(&meta) {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (meta.mode() & 0o777) != 0o600 {
            return None;
        }
        if meta.len() as usize != bytes.len() {
            return None;
        }
        Some(SnapshotDiskIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
            size: bytes.len(),
            digest: digest.to_owned(),
            target: snapshot_path.to_path_buf(),
        })
    }
    #[cfg(not(unix))]
    {
        if meta.len() as usize != bytes.len() {
            return None;
        }
        Some(SnapshotDiskIdentity {
            size: bytes.len(),
            digest: digest.to_owned(),
            target: snapshot_path.to_path_buf(),
        })
    }
}

pub fn base_snapshot_identity_still_intact(
    snapshot_path: &Path,
    expected: &SnapshotDiskIdentity,
) -> bool {
    if snapshot_path != expected.target {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(snapshot_path) else {
        return false;
    };
    if !meta.file_type().is_file() || is_symlink_or_reparse(&meta) {
        return false;
    }
    if meta.len() as usize != expected.size {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != expected.dev
            || meta.ino() != expected.ino
            || (meta.mode() & 0o777) != 0o600
        {
            return false;
        }
    }
    true
}

/// Check every line (or leading bytes if oversized) of `<snapshot>.delta.jsonl` for forward formats.
/// Missing journals pass; unreadable or symlinked existing journals fail closed (`Unreadable`).
pub fn assert_delta_journal_supported(snapshot_path: &Path) -> Result<(), StoreGuardError> {
    let journal_path = delta_journal_path(snapshot_path);
    let meta = match fs::symlink_metadata(&journal_path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(StoreGuardError::Unreadable),
    };
    if !meta.file_type().is_file() || is_symlink_or_reparse(&meta) {
        return Err(StoreGuardError::Unreadable);
    }
    let raw = if meta.len() > DELTA_JOURNAL_FILE_MAX_BYTES as u64 {
        read_leading_nofollow(&journal_path, LEADING_CHECK_BYTES)
            .map_err(|_| StoreGuardError::Unreadable)?
    } else {
        match read_regular_nofollow(&journal_path, DELTA_JOURNAL_FILE_MAX_BYTES as u64, false) {
            Ok(b) => b,
            Err(SafeReadError::NotFound) => return Ok(()),
            Err(SafeReadError::TooLarge) => {
                read_leading_nofollow(&journal_path, LEADING_CHECK_BYTES)
                    .map_err(|_| StoreGuardError::Unreadable)?
            }
            Err(SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
                return Err(StoreGuardError::Unreadable);
            }
        }
    };
    let text = String::from_utf8_lossy(&raw);
    for line in text.split('\n') {
        if line.is_empty() {
            continue;
        }
        check_leading_json_supported(
            "responses-state-delta",
            line,
            "v",
            DELTA_JOURNAL_VERSION as u64,
        )?;
        let _ = parse_json_store_guarded(
            "responses-state-delta",
            line,
            "v",
            DELTA_JOURNAL_VERSION as u64,
        )?;
    }
    Ok(())
}

pub fn delta_journal_format_refusal(snapshot_path: &Path) -> Option<ForwardFormatError> {
    match assert_delta_journal_supported(snapshot_path) {
        Err(StoreGuardError::ForwardFormat(err)) => Some(err),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct BuiltDeltaChunk {
    pub bytes: Vec<u8>,
    pub record_count: usize,
    pub put_ids: Vec<String>,
    pub del_ids: Vec<String>,
}

pub fn build_delta_journal_chunk(
    dirty_ids: &HashSet<String>,
    deleted_ids: &HashSet<String>,
    persisted_ids: &HashSet<String>,
    states: &HashMap<String, StoredResponseState>,
    resident_entry_max_bytes: usize,
    include_base_header: Option<(&str, usize)>,
) -> BuiltDeltaChunk {
    let mut lines: Vec<String> = Vec::new();
    let mut put_ids = Vec::new();
    let mut del_ids = Vec::new();
    let mut record_count = 0usize;

    if let Some((digest, bytes)) = include_base_header {
        let encoded_digest = serde_json::to_string(digest).unwrap_or_else(|_| "\"\"".to_owned());
        lines.push(format!(
            "{{\"v\":{DELTA_JOURNAL_VERSION},\"op\":\"base\",\"digest\":{encoded_digest},\"bytes\":{bytes}}}"
        ));
    }

    let mut sorted_deleted: Vec<&String> = deleted_ids.iter().collect();
    sorted_deleted.sort();
    for id in sorted_deleted {
        if dirty_ids.contains(id) || !persisted_ids.contains(id) {
            continue;
        }
        let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
        lines.push(format!(
            "{{\"v\":{DELTA_JOURNAL_VERSION},\"op\":\"del\",\"id\":{encoded_id}}}"
        ));
        del_ids.push(id.clone());
        record_count += 1;
    }

    let mut sorted_dirty: Vec<&String> = dirty_ids.iter().collect();
    sorted_dirty.sort();
    for id in sorted_dirty {
        let Some(entry) = states.get(id) else {
            if persisted_ids.contains(id) {
                let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
                lines.push(format!(
                    "{{\"v\":{DELTA_JOURNAL_VERSION},\"op\":\"del\",\"id\":{encoded_id}}}"
                ));
                del_ids.push(id.clone());
                record_count += 1;
            }
            continue;
        };
        let Some(serialized) = serialize_snapshot_entry_state(entry, resident_entry_max_bytes)
        else {
            if persisted_ids.contains(id) {
                let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
                lines.push(format!(
                    "{{\"v\":{DELTA_JOURNAL_VERSION},\"op\":\"del\",\"id\":{encoded_id}}}"
                ));
                del_ids.push(id.clone());
                record_count += 1;
            }
            continue;
        };
        let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
        lines.push(format!(
            "{{\"v\":{DELTA_JOURNAL_VERSION},\"op\":\"put\",\"id\":{encoded_id},\"state\":{serialized}}}"
        ));
        put_ids.push(id.clone());
        record_count += 1;
    }

    let bytes = if record_count > 0 {
        let mut joined = lines.join("\n");
        joined.push('\n');
        joined.into_bytes()
    } else {
        Vec::new()
    };
    BuiltDeltaChunk {
        bytes,
        record_count,
        put_ids,
        del_ids,
    }
}

pub fn append_delta_journal(
    snapshot_path: &Path,
    chunk: &[u8],
    create_new: bool,
) -> io::Result<bool> {
    let journal_path = delta_journal_path(snapshot_path);
    append_private_nofollow(&journal_path, chunk, create_new)
}

pub fn unlink_delta_journal(snapshot_path: &Path) {
    let _ = fs::remove_file(delta_journal_path(snapshot_path));
}

#[derive(Debug, Clone)]
pub enum DeltaJournalOp {
    Put { id: String, state: Value },
    Delete { id: String },
}

#[derive(Debug, Clone, Default)]
pub struct DeltaJournalReplay {
    pub applied: bool,
    pub bytes: usize,
    pub records: usize,
    pub ops: Vec<DeltaJournalOp>,
}

fn parse_base_header(line: &str, expected_digest: &str, expected_bytes: usize) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.get("v").and_then(Value::as_u64) == Some(DELTA_JOURNAL_VERSION as u64)
        && obj.get("op").and_then(Value::as_str) == Some("base")
        && obj.get("digest").and_then(Value::as_str) == Some(expected_digest)
        && obj.get("bytes").and_then(Value::as_u64) == Some(expected_bytes as u64)
}

/// Replay a sibling `.delta.jsonl` iff its base header matches the loaded base snapshot's exact
/// SHA-256 digest and byte length. Crash-truncated trailing lines and malformed lines are ignored.
pub fn replay_matching_delta_journal(
    snapshot_path: &Path,
    expected_digest: &str,
    expected_bytes: usize,
) -> DeltaJournalReplay {
    let journal_path = delta_journal_path(snapshot_path);
    let bytes =
        match read_regular_nofollow(&journal_path, DELTA_JOURNAL_FILE_MAX_BYTES as u64, false) {
            Ok(b) if !b.is_empty() => b,
            Ok(_) | Err(SafeReadError::NotFound | SafeReadError::TooLarge) => {
                return DeltaJournalReplay::default();
            }
            Err(SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
                return DeltaJournalReplay::default();
            }
        };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return DeltaJournalReplay::default();
    };
    let Some(first_nl) = text.find('\n') else {
        return DeltaJournalReplay::default();
    };
    if !parse_base_header(&text[..first_nl], expected_digest, expected_bytes) {
        return DeltaJournalReplay::default();
    }
    let mut ops = Vec::new();
    let mut pos = first_nl + 1;
    while pos < text.len() {
        let Some(rel_nl) = text[pos..].find('\n') else {
            break;
        };
        let line = &text[pos..pos + rel_nl];
        pos += rel_nl + 1;
        if line.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(obj) = val.as_object() else {
            continue;
        };
        if obj.get("v").and_then(Value::as_u64) != Some(DELTA_JOURNAL_VERSION as u64) {
            continue;
        }
        let Some(id) = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match obj.get("op").and_then(Value::as_str) {
            Some("del") => ops.push(DeltaJournalOp::Delete { id: id.to_owned() }),
            Some("put") => {
                if let Some(state) = obj.get("state") {
                    ops.push(DeltaJournalOp::Put {
                        id: id.to_owned(),
                        state: state.clone(),
                    });
                }
            }
            _ => {}
        }
    }
    DeltaJournalReplay {
        applied: true,
        bytes: bytes.len(),
        records: ops.len(),
        ops,
    }
}

/// Apply spill references from a matching delta journal for read-only spill inspection.
pub fn apply_delta_journal_spill_references(
    snapshot_path: &Path,
    snapshot_bytes: &[u8],
    by_id: &mut HashMap<String, String>,
) {
    let digest = sha256_hex(snapshot_bytes);
    let replay = replay_matching_delta_journal(snapshot_path, &digest, snapshot_bytes.len());
    if !replay.applied {
        return;
    }
    for op in replay.ops {
        match op {
            DeltaJournalOp::Delete { id } => {
                by_id.remove(&id);
            }
            DeltaJournalOp::Put { id, state } => {
                let spill_name = state
                    .as_object()
                    .filter(|o| o.get("kind").and_then(Value::as_str) == Some("spill"))
                    .and_then(|o| o.get("spill"))
                    .and_then(Value::as_object)
                    .and_then(|s| s.get("fileName"))
                    .and_then(Value::as_str);
                if let Some(name) = spill_name {
                    by_id.insert(id, name.to_owned());
                } else {
                    by_id.remove(&id);
                }
            }
        }
    }
}

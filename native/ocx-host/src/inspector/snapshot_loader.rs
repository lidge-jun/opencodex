//! Bounded disk loader for legacy `.json` and V2 `.json` session snapshots.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::StoredSession;
use super::codec::{
    deserialize_session_bounded, repair_turn_numbers_and_tree, serialize_session_v2,
};
use super::memory_budget::{
    MemoryLimits, fit_captured_turn, is_safe_real_dir, is_safe_regular_file,
    read_private_file_bounded, trim_session_raw_bodies, write_private_file,
};
use super::retained_size::{MAX_RAW_BODY_TURNS_PER_SESSION, retained_session_bytes};

pub(crate) fn load_sessions_from_dir(
    dir: &Path,
    max_sessions: usize,
    max_disk_mb: usize,
    limits: MemoryLimits,
    sessions: &mut BTreeMap<String, StoredSession>,
    initial_total_bytes: usize,
) {
    if !is_safe_real_dir(dir) || dir.parent().is_some_and(|p| !is_safe_real_dir(p)) {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    let max_file = (max_disk_mb as u64)
        .saturating_mul(1024 * 1024)
        .min(limits.max_session_bytes as u64);
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = read_dir
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                return None;
            }
            let fmeta = fs::symlink_metadata(&path).ok()?;
            if !is_safe_regular_file(&fmeta) || fmeta.len() > max_file {
                return None;
            }
            Some((path, fmeta.modified().unwrap_or(std::time::UNIX_EPOCH)))
        })
        .collect();
    files.sort_by_key(|b| std::cmp::Reverse(b.1));

    let mut loaded_bytes = 0usize;
    let mut total_retained = initial_total_bytes;
    for (path, _) in files.into_iter().take(max_sessions) {
        if loaded_bytes >= limits.max_total_bytes {
            break;
        }
        let file_cap = (limits
            .max_session_bytes
            .min(limits.max_total_bytes - loaded_bytes) as u64)
            .min(max_file);
        let Ok(raw) = read_private_file_bounded(&path, file_cap) else {
            continue;
        };
        loaded_bytes = loaded_bytes.saturating_add(raw.len());
        let Ok(val) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let Some(mut session) = deserialize_session_bounded(&val, true, limits.max_session_bytes)
        else {
            continue;
        };
        if session.turns.is_empty() || sessions.contains_key(&session.id) {
            continue;
        }
        trim_session_raw_bodies(&mut session, MAX_RAW_BODY_TURNS_PER_SESSION);
        repair_turn_numbers_and_tree(&mut session.turns);
        if !session
            .turns
            .iter_mut()
            .all(|t| fit_captured_turn(t, limits.max_turn_bytes))
        {
            continue;
        }
        let sess_size = retained_session_bytes(&session, limits.max_session_bytes);
        if sess_size > limits.max_session_bytes
            || total_retained.saturating_add(sess_size).saturating_add(8) > limits.max_total_bytes
        {
            continue;
        }
        total_retained = total_retained.saturating_add(sess_size).saturating_add(8);
        sessions.insert(session.id.clone(), session);
    }
}

pub(crate) fn persist_session_file(
    inspector_root: &Path,
    path: &Path,
    session: &StoredSession,
) -> io::Result<()> {
    let payload = serialize_session_v2(session);
    let bytes = serde_json::to_vec(&payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    write_private_file(inspector_root, path, &bytes)
}

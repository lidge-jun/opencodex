//! Strict 16/64/128 MiB memory budget enforcement and private snapshot file I/O.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::advisor::budget::hex_encode;

use super::codec::sync_session_metadata;
use super::retained_size::{retained_session_bytes, retained_turn_bytes};
use super::{CapturedTurn, StoredSession};

/// Strict per-turn memory cap: 16 MiB.
pub const MAX_TURN_BYTES: usize = 16 * 1024 * 1024;
/// Strict per-session memory cap: 64 MiB.
pub const MAX_SESSION_BYTES: usize = 64 * 1024 * 1024;
/// Strict total store memory cap: 128 MiB.
pub const MAX_TOTAL_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryLimits {
    pub max_turn_bytes: usize,
    pub max_session_bytes: usize,
    pub max_total_bytes: usize,
}

impl Default for MemoryLimits {
    fn default() -> Self {
        Self {
            max_turn_bytes: MAX_TURN_BYTES,
            max_session_bytes: MAX_SESSION_BYTES,
            max_total_bytes: MAX_TOTAL_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreMemoryUsage {
    pub total_bytes: usize,
    pub session_bytes: BTreeMap<String, usize>,
}

pub(crate) fn has_raw_body(turn: &CapturedTurn) -> bool {
    turn.raw_body_json.is_some() || turn.raw_body_truncated.is_some()
}

pub(crate) fn strip_turn_raw_body(turn: &mut CapturedTurn) -> bool {
    if !has_raw_body(turn) {
        return false;
    }
    turn.raw_body_json = None;
    turn.raw_body_truncated = None;
    true
}

pub(crate) fn trim_session_raw_bodies(session: &mut StoredSession, keep_latest: usize) {
    let cutoff = session.turns.len().saturating_sub(keep_latest);
    for turn in &mut session.turns[..cutoff] {
        strip_turn_raw_body(turn);
    }
}

pub(crate) fn fit_captured_turn(turn: &mut CapturedTurn, max_turn_bytes: usize) -> bool {
    if retained_turn_bytes(turn, max_turn_bytes) <= max_turn_bytes {
        return true;
    }
    strip_turn_raw_body(turn);
    retained_turn_bytes(turn, max_turn_bytes) <= max_turn_bytes
}

pub(crate) fn fit_all_session_caps(
    sessions: &mut BTreeMap<String, StoredSession>,
    limits: MemoryLimits,
    protected_ids: &HashSet<String>,
) -> bool {
    let ids: Vec<String> = sessions.keys().cloned().collect();
    for id in ids {
        let Some(sess) = sessions.get_mut(&id) else {
            continue;
        };
        let mut idx = 0;
        while idx < sess.turns.len() {
            if retained_turn_bytes(&sess.turns[idx], limits.max_turn_bytes) <= limits.max_turn_bytes
            {
                idx += 1;
                continue;
            }
            strip_turn_raw_body(&mut sess.turns[idx]);
            if retained_turn_bytes(&sess.turns[idx], limits.max_turn_bytes) <= limits.max_turn_bytes
            {
                idx += 1;
                continue;
            }
            if sess.turns[idx].in_flight || protected_ids.contains(&sess.turns[idx].id) {
                return false;
            }
            sess.turns.remove(idx);
        }
        while !sess.turns.is_empty()
            && retained_session_bytes(sess, limits.max_session_bytes) > limits.max_session_bytes
        {
            if let Some(raw_idx) = pick_raw_body_victim(&sess.turns) {
                strip_turn_raw_body(&mut sess.turns[raw_idx]);
                continue;
            }
            let Some(victim_idx) = pick_turn_victim(&sess.turns, protected_ids) else {
                return false;
            };
            sess.turns.remove(victim_idx);
            sync_session_metadata(sess, false);
        }
        if sess.turns.is_empty() {
            sessions.remove(&id);
        }
    }
    true
}

fn pick_raw_body_victim(turns: &[CapturedTurn]) -> Option<usize> {
    turns
        .iter()
        .enumerate()
        .filter(|(_, t)| has_raw_body(t))
        .min_by_key(|(_, t)| (t.in_flight, t.timestamp))
        .map(|(i, _)| i)
}

fn pick_turn_victim(turns: &[CapturedTurn], protected_ids: &HashSet<String>) -> Option<usize> {
    turns
        .iter()
        .enumerate()
        .filter(|(_, t)| !t.in_flight && !protected_ids.contains(&t.id))
        .min_by_key(|(_, t)| t.timestamp)
        .map(|(i, _)| i)
}

pub(crate) fn virtual_store_bytes(
    sessions: &BTreeMap<String, StoredSession>,
    max_total: usize,
) -> usize {
    let mut total = 32usize.saturating_add(sessions.len().saturating_mul(8));
    if total > max_total {
        return max_total.saturating_add(1);
    }
    for sess in sessions.values() {
        total = total.saturating_add(retained_session_bytes(sess, max_total - total));
        if total > max_total {
            return max_total.saturating_add(1);
        }
    }
    total
}

pub(crate) fn evict_one_for_total_budget(
    sessions: &mut BTreeMap<String, StoredSession>,
    protected_ids: &HashSet<String>,
) -> bool {
    let mut order: Vec<(String, i64)> = sessions
        .iter()
        .map(|(id, s)| (id.clone(), s.last_activity_at))
        .collect();
    order.sort_by_key(|(_, ts)| *ts);

    let mut best_raw: Option<(String, usize, bool, i64)> = None;
    for (sid, _) in &order {
        if let Some(sess) = sessions.get(sid)
            && let Some(ti) = pick_raw_body_victim(&sess.turns)
        {
            let t = &sess.turns[ti];
            let cand = (sid.clone(), ti, t.in_flight, t.timestamp);
            if best_raw
                .as_ref()
                .is_none_or(|b| (cand.2, cand.3) < (b.2, b.3))
            {
                best_raw = Some(cand);
            }
        }
    }
    if let Some((sid, ti, _, _)) = best_raw
        && let Some(sess) = sessions.get_mut(&sid)
    {
        return strip_turn_raw_body(&mut sess.turns[ti]);
    }

    for (sid, _) in order {
        if let Some(sess) = sessions.get_mut(&sid)
            && let Some(ti) = pick_turn_victim(&sess.turns, protected_ids)
        {
            sess.turns.remove(ti);
            if sess.turns.is_empty() {
                sessions.remove(&sid);
            } else {
                sync_session_metadata(sess, false);
            }
            return true;
        }
    }
    false
}

pub(crate) fn read_private_file_bounded(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsafe or oversized file",
        ));
    }
    let file = File::open(path)?;
    let mut out = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut out)?;
    if out.len() as u64 > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file exceeded cap",
        ));
    }
    Ok(out)
}

pub(crate) fn write_private_file(path: &Path, data: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing parent dir"))?;
    fs::create_dir_all(parent)?;
    let dir_meta = fs::symlink_metadata(parent)?;
    if !dir_meta.file_type().is_dir() || dir_meta.file_type().is_symlink() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "unsafe dir"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce).map_err(|e| io::Error::other(e.to_string()))?;
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        hex_encode(&nonce)
    ));
    let tmp_path = PathBuf::from(tmp);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp_path)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp_path, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub(crate) fn measure_storage_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|e| fs::symlink_metadata(e.path()).ok())
        .filter(|m| m.file_type().is_file() && !m.file_type().is_symlink())
        .map(|m| m.len())
        .sum()
}

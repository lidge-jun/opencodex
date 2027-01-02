use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::fs_io::{
    PrivateFsError, StoreRevision, read_private_file_bounded, read_private_utf8_bounded,
    sha256_bytes, write_private_file_atomic,
};
use super::store::RemotePlatform;
use super::validation::{
    ExplicitRoute, MAX_LINK_ROUTES, is_valid_attempt_token, is_valid_host_key_fingerprint,
    is_valid_link_id, is_valid_ssh_alias, parse_iso8601_timestamp_ms, validate_explicit_route,
};

pub const TOMBSTONE_STORE_VERSION: u32 = 1;
pub const MAX_TOMBSTONES: usize = 256;
pub const MAX_EXT_BYTES: usize = 4096;
pub const MAX_TOMBSTONE_STORE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkTombstone {
    pub link_id: String,
    pub alias: String,
    pub host_key_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_platform: Option<RemotePlatform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_route: Option<ExplicitRoute>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
    pub revoked_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkTombstoneStore {
    pub version: u32,
    pub tombstones: Vec<LinkTombstone>,
}

impl Default for LinkTombstoneStore {
    fn default() -> Self {
        Self::empty()
    }
}

impl LinkTombstoneStore {
    pub fn empty() -> Self {
        Self {
            version: TOMBSTONE_STORE_VERSION,
            tombstones: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordTombstoneOutcome {
    Recorded,
    Kept,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgetTombstoneOutcome {
    Forgotten,
    NotFound,
    LinkPresent,
}

#[derive(Debug)]
pub enum TombstoneStoreError {
    InvalidSchema(String),
    LimitExceeded,
    Fs(PrivateFsError),
    RevisionConflict {
        expected: StoreRevision,
        actual: StoreRevision,
    },
}

impl fmt::Display for TombstoneStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSchema(msg) => write!(f, "invalid tombstones.json: {msg}"),
            Self::LimitExceeded => {
                write!(
                    f,
                    "at most {MAX_TOMBSTONES} link tombstones can wait for cleanup"
                )
            }
            Self::Fs(err) => write!(f, "tombstones.json I/O error: {err}"),
            Self::RevisionConflict { expected, actual } => write!(
                f,
                "tombstones.json revision conflict (expected seq {}, actual seq {})",
                expected.seq, actual.seq
            ),
        }
    }
}

impl std::error::Error for TombstoneStoreError {}

impl From<PrivateFsError> for TombstoneStoreError {
    fn from(err: PrivateFsError) -> Self {
        Self::Fs(err)
    }
}

pub fn validate_tombstone_store(store: &LinkTombstoneStore) -> Result<(), TombstoneStoreError> {
    if store.version != TOMBSTONE_STORE_VERSION {
        return Err(TombstoneStoreError::InvalidSchema(
            "tombstones.json has an invalid version".to_owned(),
        ));
    }
    if store.tombstones.len() > MAX_TOMBSTONES {
        return Err(TombstoneStoreError::InvalidSchema(
            "tombstones.json has too many entries".to_owned(),
        ));
    }
    let mut seen = HashSet::with_capacity(store.tombstones.len());
    for (idx, item) in store.tombstones.iter().enumerate() {
        validate_tombstone(item, idx)?;
        if !seen.insert(item.link_id.as_str()) {
            return Err(TombstoneStoreError::InvalidSchema(
                "tombstones.json has duplicate link ids".to_owned(),
            ));
        }
    }
    Ok(())
}

fn validate_tombstone(item: &LinkTombstone, idx: usize) -> Result<(), TombstoneStoreError> {
    let fail = || TombstoneStoreError::InvalidSchema(format!("tombstones[{idx}] is invalid"));

    if !is_valid_link_id(&item.link_id)
        || !is_valid_ssh_alias(&item.alias)
        || !is_valid_host_key_fingerprint(&item.host_key_fingerprint)
        || parse_iso8601_timestamp_ms(&item.revoked_at).is_none()
    {
        return Err(fail());
    }
    if let Some(routes) = &item.routes {
        if routes.len() < 2 || routes.len() > MAX_LINK_ROUTES {
            return Err(fail());
        }
        let mut seen = HashSet::with_capacity(routes.len());
        for route in routes {
            if !is_valid_ssh_alias(route) || !seen.insert(route.as_str()) {
                return Err(fail());
            }
        }
        if !seen.contains(item.alias.as_str()) {
            return Err(fail());
        }
    }
    if let Some(attempt) = &item.attempt
        && !is_valid_attempt_token(attempt)
    {
        return Err(fail());
    }
    if let Some(exclusive) = item.exclusive
        && (!exclusive || item.routes.is_some())
    {
        return Err(fail());
    }
    if let Some(route) = &item.explicit_route
        && (!validate_explicit_route(route) || item.exclusive != Some(true))
    {
        return Err(fail());
    }
    if let Some(ext) = &item.ext {
        let serialized = serde_json::to_vec(ext).map_err(|_| fail())?;
        if serialized.len() > MAX_EXT_BYTES {
            return Err(fail());
        }
    }
    Ok(())
}

pub fn parse_tombstones(text: &str) -> Result<LinkTombstoneStore, TombstoneStoreError> {
    let store: LinkTombstoneStore = serde_json::from_str(text)
        .map_err(|err| TombstoneStoreError::InvalidSchema(err.to_string()))?;
    validate_tombstone_store(&store)?;
    Ok(store)
}

pub fn serialize_tombstones(store: &LinkTombstoneStore) -> Result<String, TombstoneStoreError> {
    validate_tombstone_store(store)?;
    let mut json = serde_json::to_string_pretty(store)
        .map_err(|err| TombstoneStoreError::InvalidSchema(err.to_string()))?;
    json.push('\n');
    Ok(json)
}

pub fn read_tombstones(path: &Path) -> Result<LinkTombstoneStore, TombstoneStoreError> {
    match read_private_utf8_bounded(path, MAX_TOMBSTONE_STORE_BYTES)? {
        None => Ok(LinkTombstoneStore::empty()),
        Some((text, _)) => parse_tombstones(&text),
    }
}

pub fn write_tombstones(
    path: &Path,
    store: &LinkTombstoneStore,
) -> Result<[u8; 32], TombstoneStoreError> {
    let json = serialize_tombstones(store)?;
    Ok(write_private_file_atomic(path, json.as_bytes())?)
}

/// Fail-closed alias check: damaged `tombstones.json` answers `true` so callers take the alias lock.
pub fn tombstone_names_alias(path: &Path, alias: &str) -> bool {
    let Ok(store) = read_tombstones(path) else {
        return true;
    };
    store
        .tombstones
        .iter()
        .any(|t| t.alias.eq_ignore_ascii_case(alias))
}

#[derive(Debug, Clone)]
pub struct RevisionedTombstoneStore {
    pub revision: StoreRevision,
    pub store: LinkTombstoneStore,
}

pub struct TombstoneStoreHandle {
    path: PathBuf,
    state: Mutex<StoreRevision>,
}

impl TombstoneStoreHandle {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            state: Mutex::new(StoreRevision {
                seq: 0,
                content_sha256: None,
            }),
        }
    }

    pub fn load(&self) -> Result<RevisionedTombstoneStore, TombstoneStoreError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (store, disk_sha) =
            match read_private_utf8_bounded(&self.path, MAX_TOMBSTONE_STORE_BYTES)? {
                None => (LinkTombstoneStore::empty(), None),
                Some((text, digest)) => (parse_tombstones(&text)?, Some(digest)),
            };
        if guard.content_sha256 != disk_sha {
            guard.seq = guard.seq.saturating_add(1);
            guard.content_sha256 = disk_sha;
        }
        Ok(RevisionedTombstoneStore {
            revision: *guard,
            store,
        })
    }

    pub fn compare_and_swap(
        &self,
        expected: StoreRevision,
        next: &LinkTombstoneStore,
    ) -> Result<StoreRevision, TombstoneStoreError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let disk_sha = read_private_file_bounded(&self.path, MAX_TOMBSTONE_STORE_BYTES)?
            .map(|bytes| sha256_bytes(&bytes));
        if guard.content_sha256 != disk_sha {
            guard.seq = guard.seq.saturating_add(1);
            guard.content_sha256 = disk_sha;
        }
        if *guard != expected {
            return Err(TombstoneStoreError::RevisionConflict {
                expected,
                actual: *guard,
            });
        }
        let new_sha = write_tombstones(&self.path, next)?;
        guard.seq = guard.seq.saturating_add(1);
        guard.content_sha256 = Some(new_sha);
        Ok(*guard)
    }

    pub fn record_tombstone(
        &self,
        tombstone: LinkTombstone,
    ) -> Result<RecordTombstoneOutcome, TombstoneStoreError> {
        validate_tombstone(&tombstone, 0)?;
        let rev = self.load()?;
        if rev
            .store
            .tombstones
            .iter()
            .any(|t| t.link_id == tombstone.link_id)
        {
            return Ok(RecordTombstoneOutcome::Kept);
        }
        if rev.store.tombstones.len() >= MAX_TOMBSTONES {
            return Err(TombstoneStoreError::LimitExceeded);
        }
        let mut next = rev.store;
        next.tombstones.push(tombstone);
        self.compare_and_swap(rev.revision, &next)?;
        Ok(RecordTombstoneOutcome::Recorded)
    }

    pub fn remove_tombstone(&self, link_id: &str) -> Result<bool, TombstoneStoreError> {
        let rev = self.load()?;
        let before = rev.store.tombstones.len();
        let mut next = rev.store;
        next.tombstones.retain(|t| t.link_id != link_id);
        if next.tombstones.len() == before {
            return Ok(false);
        }
        self.compare_and_swap(rev.revision, &next)?;
        Ok(true)
    }

    pub fn remove_own_tombstone(
        &self,
        written: &LinkTombstone,
        link_exists: bool,
    ) -> Result<bool, TombstoneStoreError> {
        let Some(attempt) = written.attempt.as_deref() else {
            return Ok(false);
        };
        if !link_exists {
            return Ok(false);
        }
        let rev = self.load()?;
        let matches_own = rev
            .store
            .tombstones
            .iter()
            .any(|t| t.link_id == written.link_id && t.attempt.as_deref() == Some(attempt));
        if !matches_own {
            return Ok(false);
        }
        let mut next = rev.store;
        next.tombstones.retain(|t| t.link_id != written.link_id);
        self.compare_and_swap(rev.revision, &next)?;
        Ok(true)
    }

    pub fn forget_tombstone(
        &self,
        link_id: &str,
        link_exists: bool,
    ) -> Result<ForgetTombstoneOutcome, TombstoneStoreError> {
        if link_exists {
            return Ok(ForgetTombstoneOutcome::LinkPresent);
        }
        Ok(if self.remove_tombstone(link_id)? {
            ForgetTombstoneOutcome::Forgotten
        } else {
            ForgetTombstoneOutcome::NotFound
        })
    }
}

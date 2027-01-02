use std::collections::HashSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::fs_io::{
    PrivateFsError, StoreRevision, csprng_hex, read_private_file_bounded,
    read_private_utf8_bounded, sha256_bytes, write_private_file_atomic,
};
use super::validation::{
    ExplicitRoute, MAX_LINK_ROUTES, is_valid_api_key_id, is_valid_host_key_fingerprint,
    is_valid_instance_id, is_valid_link_id, is_valid_link_port, is_valid_listener_port,
    is_valid_sha256_hex, is_valid_ssh_alias, parse_iso8601_timestamp_ms, validate_explicit_route,
};

pub const LINK_STORE_VERSION: u32 = 1;
pub const MAX_LINK_STORE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_EPHEMERAL_LEASES: usize = 32;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LinkDirection {
    HubInitiated,
    ClientInitiated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LinkChildKind {
    Full,
    Ephemeral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RemotePlatform {
    Posix,
    Windows,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkLease {
    pub instance_id: String,
    pub generation: u64,
    pub expires_at: String,
    pub key_fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_desktop_authless: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkRecord {
    pub id: String,
    pub alias: String,
    pub direction: LinkDirection,
    pub host_key_fingerprint: Option<String>,
    pub tunnel_port: u16,
    pub api_key_id: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_platform: Option<RemotePlatform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_kind: Option<LinkChildKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_route: Option<ExplicitRoute>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease: Option<LinkLease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<LinkOverrides>,
}

impl LinkRecord {
    pub fn effective_routes(&self) -> Vec<String> {
        self.routes
            .clone()
            .unwrap_or_else(|| vec![self.alias.clone()])
    }

    pub fn is_lease_expired(&self, now_ms: i64) -> bool {
        self.lease.as_ref().is_some_and(|lease| {
            parse_iso8601_timestamp_ms(&lease.expires_at).is_none_or(|exp| exp <= now_ms)
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkStore {
    pub version: u32,
    pub listener_port: Option<u16>,
    pub links: Vec<LinkRecord>,
}

impl Default for LinkStore {
    fn default() -> Self {
        Self::empty()
    }
}

impl LinkStore {
    pub fn empty() -> Self {
        Self {
            version: LINK_STORE_VERSION,
            listener_port: None,
            links: Vec::new(),
        }
    }

    pub fn admissible(&self, now_ms: i64) -> Self {
        let links = self
            .links
            .iter()
            .filter(|link| !link.is_lease_expired(now_ms))
            .cloned()
            .collect();
        Self {
            version: self.version,
            listener_port: self.listener_port,
            links,
        }
    }
}

#[derive(Debug)]
pub enum LinkStoreError {
    InvalidSchema(String),
    Fs(PrivateFsError),
    RevisionConflict {
        expected: StoreRevision,
        actual: StoreRevision,
    },
}

impl fmt::Display for LinkStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSchema(msg) => write!(f, "invalid links.json: {msg}"),
            Self::Fs(err) => write!(f, "links.json I/O error: {err}"),
            Self::RevisionConflict { expected, actual } => write!(
                f,
                "links.json revision conflict (expected seq {}, actual seq {})",
                expected.seq, actual.seq
            ),
        }
    }
}

impl std::error::Error for LinkStoreError {}

impl From<PrivateFsError> for LinkStoreError {
    fn from(err: PrivateFsError) -> Self {
        Self::Fs(err)
    }
}

pub fn new_link_id() -> Result<String, LinkStoreError> {
    let hex = csprng_hex(8)?;
    Ok(format!("lnk_{hex}"))
}

pub fn validate_and_normalize_store(store: &LinkStore) -> Result<LinkStore, LinkStoreError> {
    if store.version != LINK_STORE_VERSION {
        return Err(LinkStoreError::InvalidSchema(
            "unsupported links.json version".to_owned(),
        ));
    }
    if let Some(port) = store.listener_port
        && !is_valid_listener_port(port)
    {
        return Err(LinkStoreError::InvalidSchema(
            "listenerPort is invalid".to_owned(),
        ));
    }

    let mut normalized_links = Vec::with_capacity(store.links.len());
    let mut seen_ids = HashSet::with_capacity(store.links.len());
    let mut seen_instances = HashSet::new();

    for (idx, record) in store.links.iter().enumerate() {
        let normalized = validate_and_normalize_record(record, idx)?;
        if !seen_ids.insert(normalized.id.clone()) {
            return Err(LinkStoreError::InvalidSchema(
                "links.json has duplicate link ids".to_owned(),
            ));
        }
        if let Some(lease) = &normalized.lease
            && !seen_instances.insert(lease.instance_id.clone())
        {
            return Err(LinkStoreError::InvalidSchema(
                "links.json has two leases for one instance".to_owned(),
            ));
        }
        normalized_links.push(normalized);
    }

    Ok(LinkStore {
        version: LINK_STORE_VERSION,
        listener_port: store.listener_port,
        links: normalized_links,
    })
}

fn validate_and_normalize_record(
    record: &LinkRecord,
    idx: usize,
) -> Result<LinkRecord, LinkStoreError> {
    let fail =
        |field: &str| LinkStoreError::InvalidSchema(format!("links[{idx}].{field} is invalid"));

    if !is_valid_link_id(&record.id) {
        return Err(fail("id"));
    }
    if !is_valid_ssh_alias(&record.alias) {
        return Err(fail("alias"));
    }
    match (&record.host_key_fingerprint, record.direction) {
        (None, LinkDirection::ClientInitiated) => {}
        (Some(fp), _) if is_valid_host_key_fingerprint(fp) => {}
        _ => return Err(fail("hostKeyFingerprint")),
    }
    if !is_valid_link_port(record.tunnel_port) {
        return Err(fail("tunnelPort"));
    }
    if !is_valid_api_key_id(&record.api_key_id) {
        return Err(fail("apiKeyId"));
    }
    if parse_iso8601_timestamp_ms(&record.created_at).is_none() {
        return Err(fail("createdAt"));
    }

    let normalized_routes = match &record.routes {
        None => None,
        Some(routes) => {
            if record.direction != LinkDirection::HubInitiated
                || routes.is_empty()
                || routes.len() > MAX_LINK_ROUTES
            {
                return Err(fail("routes"));
            }
            let mut seen = HashSet::with_capacity(routes.len());
            for r in routes {
                if !is_valid_ssh_alias(r) || !seen.insert(r.as_str()) {
                    return Err(fail("routes"));
                }
            }
            if !seen.contains(record.alias.as_str()) {
                return Err(fail("routes"));
            }
            if routes.len() == 1 {
                None
            } else {
                Some(routes.clone())
            }
        }
    };

    if let Some(exclusive) = record.exclusive {
        if !exclusive || record.direction != LinkDirection::HubInitiated {
            return Err(fail("exclusive"));
        }
        if record.routes.is_some() {
            return Err(fail("routes"));
        }
    }

    if let Some(route) = &record.explicit_route {
        if !validate_explicit_route(route) {
            return Err(fail("explicitRoute"));
        }
        if record.exclusive != Some(true) {
            return Err(fail("exclusive"));
        }
    }

    if let Some(lease) = &record.lease {
        if !is_valid_instance_id(&lease.instance_id)
            || lease.generation < 1
            || lease.generation > MAX_SAFE_INTEGER
            || parse_iso8601_timestamp_ms(&lease.expires_at).is_none()
            || !is_valid_sha256_hex(&lease.key_fingerprint)
        {
            return Err(fail("lease"));
        }
        if record.direction != LinkDirection::ClientInitiated
            || record.host_key_fingerprint.is_some()
            || record.alias != lease.instance_id
            || record.remote_platform.is_some()
            || record.child_kind != Some(LinkChildKind::Ephemeral)
        {
            return Err(fail("lease"));
        }
    }

    let normalized_overrides = match &record.overrides {
        None => None,
        Some(ov) => match ov.codex_desktop_authless {
            Some(true) => {
                if record.child_kind != Some(LinkChildKind::Ephemeral) {
                    return Err(fail("overrides"));
                }
                Some(LinkOverrides {
                    codex_desktop_authless: Some(true),
                })
            }
            Some(false) | None => None,
        },
    };

    Ok(LinkRecord {
        id: record.id.clone(),
        alias: record.alias.clone(),
        direction: record.direction,
        host_key_fingerprint: record.host_key_fingerprint.clone(),
        tunnel_port: record.tunnel_port,
        api_key_id: record.api_key_id.clone(),
        created_at: record.created_at.clone(),
        remote_platform: record.remote_platform,
        child_kind: record.child_kind,
        routes: normalized_routes,
        explicit_route: record.explicit_route.clone(),
        exclusive: record.exclusive,
        lease: record.lease.clone(),
        overrides: normalized_overrides,
    })
}

pub fn parse_link_store(text: &str) -> Result<LinkStore, LinkStoreError> {
    let raw: LinkStore =
        serde_json::from_str(text).map_err(|err| LinkStoreError::InvalidSchema(err.to_string()))?;
    validate_and_normalize_store(&raw)
}

pub fn serialize_link_store(store: &LinkStore) -> Result<String, LinkStoreError> {
    let normalized = validate_and_normalize_store(store)?;
    let mut json = serde_json::to_string_pretty(&normalized)
        .map_err(|err| LinkStoreError::InvalidSchema(err.to_string()))?;
    json.push('\n');
    Ok(json)
}

pub fn read_link_store(path: &Path) -> Result<LinkStore, LinkStoreError> {
    match read_private_utf8_bounded(path, MAX_LINK_STORE_BYTES)? {
        None => Ok(LinkStore::empty()),
        Some((text, _)) => parse_link_store(&text),
    }
}

pub fn write_link_store(path: &Path, store: &LinkStore) -> Result<[u8; 32], LinkStoreError> {
    let json = serialize_link_store(store)?;
    Ok(write_private_file_atomic(path, json.as_bytes())?)
}

pub fn has_links(path: &Path) -> bool {
    read_link_store(path).is_ok_and(|store| !store.links.is_empty())
}

#[derive(Debug, Clone)]
pub struct RevisionedLinkStore {
    pub revision: StoreRevision,
    pub store: LinkStore,
}

/// Monotonic revision CAS handle for `links.json` that preserves exact TS on-disk schema.
pub struct LinkStoreHandle {
    path: PathBuf,
    state: Mutex<StoreRevision>,
}

impl LinkStoreHandle {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            state: Mutex::new(StoreRevision {
                seq: 0,
                content_sha256: None,
            }),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<RevisionedLinkStore, LinkStoreError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (store, disk_sha) = match read_private_utf8_bounded(&self.path, MAX_LINK_STORE_BYTES)? {
            None => (LinkStore::empty(), None),
            Some((text, digest)) => (parse_link_store(&text)?, Some(digest)),
        };
        if guard.content_sha256 != disk_sha {
            guard.seq = guard.seq.saturating_add(1);
            guard.content_sha256 = disk_sha;
        }
        Ok(RevisionedLinkStore {
            revision: *guard,
            store,
        })
    }

    pub fn compare_and_swap(
        &self,
        expected: StoreRevision,
        next: &LinkStore,
    ) -> Result<StoreRevision, LinkStoreError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let disk_sha = read_private_file_bounded(&self.path, MAX_LINK_STORE_BYTES)?
            .map(|bytes| sha256_bytes(&bytes));
        if guard.content_sha256 != disk_sha {
            guard.seq = guard.seq.saturating_add(1);
            guard.content_sha256 = disk_sha;
        }
        if *guard != expected {
            return Err(LinkStoreError::RevisionConflict {
                expected,
                actual: *guard,
            });
        }
        let new_sha = write_link_store(&self.path, next)?;
        guard.seq = guard.seq.saturating_add(1);
        guard.content_sha256 = Some(new_sha);
        Ok(*guard)
    }
}

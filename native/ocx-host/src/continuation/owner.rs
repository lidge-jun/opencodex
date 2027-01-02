use std::collections::BTreeMap;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::private_fs::{csprng_hex, sha256_hex};

/// Maximum UTF-8 byte length of a stored response ID (`src/responses/id-limits.ts`).
pub const RESPONSE_ID_MAX_BYTES: usize = 256;
/// Per-connection-scope cap on retained continuation entries (`src/responses/state/connection-scope.ts`).
pub const MAX_CONNECTION_SCOPE_ENTRIES: usize = 64;
/// Lifetime of a connection-owned replay scope measured from handshake (24h).
pub const CONNECTION_REPLAY_SCOPE_TTL_MS: i64 = 24 * 60 * 60 * 1_000;

static NEXT_CONNECTION_SCOPE_ID: AtomicU64 = AtomicU64::new(1);

/// Three-state replay owner authority matching TypeScript `string | null | undefined`.
///
/// `Legacy` corresponds to TS `undefined` (legacy unscoped caller, matches only legacy entries).
/// `Missing` corresponds to TS `null` (request without an owner, always fails closed).
/// `Bound(key)` corresponds to a presented `replayOwnerKey` string (must be 64 lowercase hex).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayOwner {
    Legacy,
    Missing,
    Bound(String),
}

impl ReplayOwner {
    pub fn bound(key: impl Into<String>) -> Self {
        Self::Bound(key.into())
    }

    pub fn as_valid_bound(&self) -> Option<&str> {
        match self {
            Self::Bound(key) if valid_replay_owner_key(key) => Some(key.as_str()),
            _ => None,
        }
    }
}

/// Content-free owner binding derived from trusted admission principal and the request's own thread.
/// Matches `responseReplayOwnerKey` in `src/responses/state/replay-owner.ts`.
pub fn response_replay_owner_key(
    principal: Option<&str>,
    own_thread: Option<&str>,
) -> Option<String> {
    let principal = principal.filter(|p| !p.is_empty())?;
    let thread = normalized_client_thread_id(own_thread)?;
    let encoded = serde_json::to_string(&["ocx-response-owner-v1", principal, thread]).ok()?;
    Some(sha256_hex(encoded.as_bytes()))
}

/// Exact match for `/^[a-f0-9]{64}$/`.
pub fn valid_replay_owner_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Trim whitespace; returns `None` if absent or whitespace-only.
pub fn normalized_client_thread_id(value: Option<&str>) -> Option<&str> {
    let trimmed = value?.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Authorize a replay request against an entry's stored `(clientThreadId, replayOwnerKey)` metadata.
/// Matches `replayScopeMatches` in `src/responses/state/replay-owner.ts`.
pub fn replay_scope_matches(
    entry_thread: Option<&str>,
    entry_owner: Option<&str>,
    req_thread: Option<&str>,
    req_owner: &ReplayOwner,
) -> bool {
    let presented_owner = match req_owner {
        ReplayOwner::Missing => return false,
        ReplayOwner::Legacy => None,
        ReplayOwner::Bound(key) => {
            if !valid_replay_owner_key(key) {
                return false;
            }
            Some(key.as_str())
        }
    };
    presented_owner == entry_owner
        && normalized_client_thread_id(req_thread) == normalized_client_thread_id(entry_thread)
}

/// Opaque handle for an unidentified loopback WebSocket connection scope.
/// Never exposes its minted `owner_key` or thread publicly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionReplayScopeHandle {
    id: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct ConnectionReplayScopeRecord {
    pub(crate) owner_key: String,
    pub(crate) own_thread: String,
    pub(crate) expires_at: i64,
    pub(crate) entry_ids: Vec<String>,
}

/// Registry owning connection-scoped replay handles inside a `ContinuationStore`.
#[derive(Debug, Default)]
pub struct ConnectionScopeRegistry {
    records: BTreeMap<u64, ConnectionReplayScopeRecord>,
}

impl ConnectionScopeRegistry {
    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn prune_expired(&mut self, now_ms: i64) {
        self.records.retain(|_, rec| now_ms < rec.expires_at);
    }

    pub fn mint(
        &mut self,
        own_thread: Option<&str>,
        now_ms: i64,
    ) -> io::Result<Option<ConnectionReplayScopeHandle>> {
        self.prune_expired(now_ms);
        let Some(thread) = normalized_client_thread_id(own_thread) else {
            return Ok(None);
        };
        let id = NEXT_CONNECTION_SCOPE_ID.fetch_add(1, Ordering::Relaxed);
        let owner_key = csprng_hex(32)?;
        self.records.insert(
            id,
            ConnectionReplayScopeRecord {
                owner_key,
                own_thread: thread.to_owned(),
                expires_at: now_ms.saturating_add(CONNECTION_REPLAY_SCOPE_TTL_MS),
                entry_ids: Vec::new(),
            },
        );
        Ok(Some(ConnectionReplayScopeHandle { id }))
    }

    pub fn is_live(&self, handle: ConnectionReplayScopeHandle, now_ms: i64) -> bool {
        self.records
            .get(&handle.id)
            .is_some_and(|rec| now_ms < rec.expires_at)
    }

    pub fn scope_for_thread(
        &self,
        handle: ConnectionReplayScopeHandle,
        own_thread: Option<&str>,
        now_ms: i64,
    ) -> Option<ConnectionReplayScopeHandle> {
        let rec = self.records.get(&handle.id)?;
        if now_ms >= rec.expires_at {
            return None;
        }
        (normalized_client_thread_id(own_thread) == Some(rec.own_thread.as_str())).then_some(handle)
    }

    pub fn owner_key(&self, handle: ConnectionReplayScopeHandle) -> Option<&str> {
        self.records
            .get(&handle.id)
            .map(|rec| rec.owner_key.as_str())
    }

    pub fn accepts_entry(
        &self,
        handle: ConnectionReplayScopeHandle,
        response_id: &str,
        owner: &ReplayOwner,
        client_thread_id: Option<&str>,
        now_ms: i64,
    ) -> bool {
        let Some(rec) = self.records.get(&handle.id) else {
            return false;
        };
        if now_ms >= rec.expires_at {
            return false;
        }
        if response_id.is_empty() || response_id.len() > RESPONSE_ID_MAX_BYTES {
            return false;
        }
        let Some(thread) = normalized_client_thread_id(client_thread_id) else {
            return false;
        };
        thread == rec.own_thread && owner.as_valid_bound() == Some(rec.owner_key.as_str())
    }

    pub(crate) fn oldest_entry_if_full(
        &self,
        handle: ConnectionReplayScopeHandle,
        incoming_id: &str,
    ) -> Option<&str> {
        let rec = self.records.get(&handle.id)?;
        if rec.entry_ids.iter().any(|id| id == incoming_id)
            || rec.entry_ids.len() < MAX_CONNECTION_SCOPE_ENTRIES
        {
            return None;
        }
        rec.entry_ids.first().map(String::as_str)
    }

    pub(crate) fn note_entry(&mut self, handle: ConnectionReplayScopeHandle, id: &str) {
        if let Some(rec) = self.records.get_mut(&handle.id)
            && !rec.entry_ids.iter().any(|existing| existing == id)
        {
            rec.entry_ids.push(id.to_owned());
        }
    }

    pub(crate) fn forget_entry(&mut self, handle: ConnectionReplayScopeHandle, id: &str) {
        if let Some(rec) = self.records.get_mut(&handle.id) {
            rec.entry_ids.retain(|existing| existing != id);
        }
    }

    pub(crate) fn close_and_take_entries(
        &mut self,
        handle: ConnectionReplayScopeHandle,
    ) -> Vec<String> {
        self.records
            .remove(&handle.id)
            .map(|rec| rec.entry_ids)
            .unwrap_or_default()
    }
}

/// Proxy-authored continuation ownership metadata embedded inside `providers.__ocxOwner`.
/// Matches `OcxProviderContinuationOwner` in `src/responses/provider-continuation.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderContinuationOwner {
    pub version: u32,
    pub provider_name: String,
    pub provider_destination_identity: String,
    pub adapter_name: String,
    pub model_id: String,
    pub credential_identity: String,
}

fn is_bounded_str(value: &str, max_len: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= max_len
}

fn is_prefixed_hex64(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(valid_replay_owner_key)
}

pub fn is_valid_provider_continuation_owner_value(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    let Some(version) = obj.get("version").and_then(Value::as_u64) else {
        return false;
    };
    if version != 1 {
        return false;
    }
    let Some(provider_name) = obj.get("providerName").and_then(Value::as_str) else {
        return false;
    };
    let Some(dest) = obj
        .get("providerDestinationIdentity")
        .and_then(Value::as_str)
    else {
        return false;
    };
    let Some(adapter) = obj.get("adapterName").and_then(Value::as_str) else {
        return false;
    };
    let Some(model) = obj.get("modelId").and_then(Value::as_str) else {
        return false;
    };
    let Some(cred) = obj.get("credentialIdentity").and_then(Value::as_str) else {
        return false;
    };
    let cred_ok = is_prefixed_hex64(cred, "key:")
        || is_prefixed_hex64(cred, "oauth:")
        || is_prefixed_hex64(cred, "codex:");
    is_bounded_str(provider_name, 256)
        && is_prefixed_hex64(dest, "destination:")
        && is_bounded_str(adapter, 128)
        && is_bounded_str(model, 512)
        && cred_ok
}

pub fn validate_providers_object(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if let Some(owner) = obj.get("__ocxOwner")
        && !is_valid_provider_continuation_owner_value(owner)
    {
        return false;
    }
    for (key, provider_state) in obj {
        if key == "__ocxOwner" {
            continue;
        }
        if !provider_state.is_object() {
            return false;
        }
    }
    true
}

/// Recursively merge provider-owned plain objects; arrays and scalars replace prior values.
pub fn merge_provider_continuation_payload(
    inherited: &Map<String, Value>,
    emitted: &Map<String, Value>,
) -> Map<String, Value> {
    let mut merged = inherited.clone();
    for (key, value) in emitted {
        let next = match (merged.get(key), value) {
            (Some(Value::Object(prior)), Value::Object(incoming)) => {
                Value::Object(merge_provider_continuation_payload(prior, incoming))
            }
            _ => value.clone(),
        };
        merged.insert(key.clone(), next);
    }
    merged
}

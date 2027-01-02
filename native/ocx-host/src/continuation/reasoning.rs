use std::collections::{HashMap, HashSet};

use super::owner::valid_replay_owner_key;
pub use super::reasoning_identity::{
    CodexCredentialArgs, CredentialKind, NativeReasoningOwner, ReasoningIdentityHasher,
    ReasoningReplayIdentity, ReasoningReplayScope, bind_reasoning_replay_scope,
    durable_replay_credential_identity, durable_replay_destination_identity, native_reasoning_tag,
    native_reasoning_tag_matches, reasoning_ciphertext_fingerprint,
};
use super::reasoning_identity::{non_empty, tuple_for_identity, tuple_for_serving_identity};
use super::spill::now_unix_ms;

pub const MAX_ENTRIES: usize = 64;
pub const MAX_REPLAY_ENTRIES: usize = 512;
pub const MAX_REPLAY_KEY_BYTES: usize = 4096;
pub const REASONING_REPLAY_MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 256 * 1024;
pub const TTL_MS: i64 = 60 * 60 * 1_000;
pub const MAX_REPLAY_AGE_MS: i64 = 6 * 60 * 60 * 1_000;
pub const OPAQUE_BLOB_REJECTION_TTL_MS: i64 = 5 * 60 * 1_000;
pub const MAX_OPAQUE_BLOB_REJECTION_FINGERPRINTS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServingIdentityDiff {
    pub provider_changed: bool,
    pub destination_changed: bool,
    pub adapter_changed: bool,
    pub model_changed: bool,
    pub credential_changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpaqueBlobRejection {
    Blanket,
    Selective(HashSet<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpaqueBlobRejectionEvidence {
    SuccessfulRetry,
    Veto,
}

fn key_for(call_id: &str, scope: Option<&ReasoningReplayScope>) -> Option<(String, String)> {
    let scope = scope?;
    let principal = non_empty(scope.client_principal_id.as_deref())?;
    let thread = non_empty(scope.client_thread_id.as_deref())?;
    let call_id = non_empty(Some(call_id))?;
    let identity = tuple_for_identity(scope.current.as_ref()?)?;
    let fields = [
        principal,
        thread,
        identity[0],
        identity[1],
        identity[2],
        identity[3],
        identity[4],
    ];
    if call_id.encode_utf16().count() > MAX_REPLAY_KEY_BYTES
        || fields
            .iter()
            .any(|f| f.encode_utf16().count() > MAX_REPLAY_KEY_BYTES)
    {
        return None;
    }
    let key_fields = [
        fields[0], fields[1], fields[2], fields[3], fields[4], fields[5], fields[6], call_id,
    ];
    let key = serde_json::to_string(&key_fields).ok()?;
    if key.len() > MAX_REPLAY_KEY_BYTES {
        return None;
    }
    let scope_key = serde_json::to_string(&fields).ok()?;
    Some((key, scope_key))
}

fn serving_identity_for(scope: Option<&ReasoningReplayScope>) -> Option<(String, String)> {
    let scope = scope?;
    let thread = non_empty(scope.client_thread_id.as_deref())?;
    let tuple = tuple_for_serving_identity(scope.current.as_ref()?)?;
    let principal = non_empty(scope.client_principal_id.as_deref());
    let key = serde_json::to_string(&(principal, thread)).ok()?;
    let identity = serde_json::to_string(&tuple).ok()?;
    Some((key, identity))
}

#[derive(Debug, Clone)]
struct ReasoningBlob {
    bytes: usize,
    refs: usize,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    scope_key: String,
    text: String,
    created_at: i64,
    last_used_at: i64,
}

#[derive(Debug, Clone)]
struct ServingIdentityEntry {
    identity: String,
    bytes: usize,
    at: i64,
    seq: u64,
}

#[derive(Debug, Clone)]
struct OpaqueBlobRejectionEntry {
    bytes: usize,
    at: i64,
    seq: u64,
    fingerprints: Option<HashSet<String>>,
}

#[derive(Debug, Default)]
pub struct ReasoningReplayCache {
    order: Vec<String>,
    entries: HashMap<String, CacheEntry>,
    blobs_by_scope: HashMap<String, HashMap<String, ReasoningBlob>>,
    serving_identities: HashMap<String, ServingIdentityEntry>,
    opaque_blob_rejections: HashMap<String, OpaqueBlobRejectionEntry>,
    total_bytes: usize,
    serving_identity_total_bytes: usize,
    opaque_blob_rejection_total_bytes: usize,
    next_seq: u64,
    clock_override: Option<i64>,
}

impl ReasoningReplayCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_clock_for_tests(&mut self, now_ms: Option<i64>) {
        self.clock_override = now_ms;
    }

    fn now_ms(&self) -> i64 {
        self.clock_override.unwrap_or_else(now_unix_ms)
    }

    fn is_expired(entry: &CacheEntry, at: i64) -> bool {
        at.saturating_sub(entry.last_used_at) >= TTL_MS
            || at.saturating_sub(entry.created_at) >= MAX_REPLAY_AGE_MS
    }

    fn delete_entry(&mut self, key: &str) {
        let Some(entry) = self.entries.remove(key) else {
            return;
        };
        self.order.retain(|k| k != key);
        if let Some(blobs) = self.blobs_by_scope.get_mut(&entry.scope_key)
            && let Some(blob) = blobs.get_mut(&entry.text)
        {
            blob.refs = blob.refs.saturating_sub(1);
            if blob.refs == 0 {
                let bytes = blob.bytes;
                blobs.remove(&entry.text);
                if blobs.is_empty() {
                    self.blobs_by_scope.remove(&entry.scope_key);
                }
                self.total_bytes = self.total_bytes.saturating_sub(bytes);
            }
        }
    }

    pub fn remember_reasoning_for_call(
        &mut self,
        call_id: &str,
        text: &str,
        scope: Option<&ReasoningReplayScope>,
    ) -> Option<String> {
        if text.is_empty()
            || text.encode_utf16().count() > REASONING_REPLAY_MAX_TOTAL_BYTES
            || text.len() > REASONING_REPLAY_MAX_TOTAL_BYTES
        {
            return None;
        }
        let (key, scope_key) = key_for(call_id, scope)?;
        let at = self.now_ms();
        let expired_keys: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| Self::is_expired(e, at))
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired_keys {
            self.delete_entry(&k);
        }

        let blobs = self.blobs_by_scope.entry(scope_key.clone()).or_default();
        if let Some(blob) = blobs.get_mut(text) {
            blob.refs += 1;
        } else {
            let bytes = text.len();
            blobs.insert(text.to_owned(), ReasoningBlob { bytes, refs: 1 });
            self.total_bytes = self.total_bytes.saturating_add(bytes);
        }
        if self.entries.contains_key(&key) {
            self.delete_entry(&key);
        }
        self.entries.insert(
            key.clone(),
            CacheEntry {
                scope_key,
                text: text.to_owned(),
                created_at: at,
                last_used_at: at,
            },
        );
        self.order.push(key);
        while self.total_bytes > REASONING_REPLAY_MAX_TOTAL_BYTES
            || self.entries.len() > MAX_REPLAY_ENTRIES
        {
            let Some(oldest) = self.order.first().cloned() else {
                break;
            };
            self.delete_entry(&oldest);
        }
        Some(text.to_owned())
    }

    pub fn peek_reasoning_for_call(
        &mut self,
        call_id: &str,
        scope: Option<&ReasoningReplayScope>,
    ) -> Option<String> {
        let (key, _) = key_for(call_id, scope)?;
        let at = self.now_ms();
        if self
            .entries
            .get(&key)
            .is_some_and(|entry| Self::is_expired(entry, at))
        {
            self.delete_entry(&key);
            return None;
        }
        let text = {
            let entry = self.entries.get_mut(&key)?;
            entry.last_used_at = at;
            entry.text.clone()
        };
        self.order.retain(|k| k != &key);
        self.order.push(key);
        Some(text)
    }

    fn delete_serving_identity(&mut self, key: &str) {
        if let Some(entry) = self.serving_identities.remove(key) {
            self.serving_identity_total_bytes = self
                .serving_identity_total_bytes
                .saturating_sub(entry.bytes);
        }
    }

    fn sweep_expired_serving_identities(&mut self, at: i64) {
        let expired: Vec<String> = self
            .serving_identities
            .iter()
            .filter(|(_, e)| at.saturating_sub(e.at) >= TTL_MS)
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            self.delete_serving_identity(&k);
        }
    }

    pub fn serving_identity_change(
        &mut self,
        scope: Option<&ReasoningReplayScope>,
    ) -> Option<ServingIdentityDiff> {
        let (key, current_identity) = serving_identity_for(scope)?;
        let at = self.now_ms();
        self.sweep_expired_serving_identities(at);
        let prev = self.serving_identities.get(&key)?;
        if prev.identity == current_identity {
            return None;
        }
        let before: [String; 5] = serde_json::from_str(&prev.identity).ok()?;
        let after: [String; 5] = serde_json::from_str(&current_identity).ok()?;
        Some(ServingIdentityDiff {
            provider_changed: before[0] != after[0],
            destination_changed: before[1] != after[1],
            adapter_changed: before[2] != after[2],
            model_changed: before[3] != after[3],
            credential_changed: before[4] != after[4],
        })
    }

    pub fn serving_identity_changed(&mut self, scope: Option<&ReasoningReplayScope>) -> bool {
        self.serving_identity_change(scope).is_some()
    }

    pub fn item_store_changed(&mut self, scope: Option<&ReasoningReplayScope>) -> bool {
        self.serving_identity_change(scope)
            .is_some_and(|diff| diff.destination_changed || diff.credential_changed)
    }

    pub fn commit_serving_identity(&mut self, scope: Option<&ReasoningReplayScope>) {
        let Some((key, identity)) = serving_identity_for(scope) else {
            return;
        };
        let at = self.now_ms();
        self.sweep_expired_serving_identities(at);
        let bytes = serde_json::to_string(&[&key, &identity])
            .map(|s| s.len())
            .unwrap_or(usize::MAX);
        if bytes > MAX_TOTAL_BYTES {
            self.delete_serving_identity(&key);
            return;
        }
        self.delete_serving_identity(&key);
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.serving_identities.insert(
            key,
            ServingIdentityEntry {
                identity,
                bytes,
                at,
                seq,
            },
        );
        self.serving_identity_total_bytes = self.serving_identity_total_bytes.saturating_add(bytes);
        while (self.serving_identity_total_bytes > MAX_TOTAL_BYTES
            || self.serving_identities.len() > MAX_ENTRIES)
            && self.serving_identities.len() > 1
        {
            let Some(oldest) = self
                .serving_identities
                .iter()
                .min_by_key(|(_, e)| (e.at, e.seq))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.delete_serving_identity(&oldest);
        }
    }

    fn delete_opaque_blob_rejection(&mut self, key: &str) {
        if let Some(entry) = self.opaque_blob_rejections.remove(key) {
            self.opaque_blob_rejection_total_bytes = self
                .opaque_blob_rejection_total_bytes
                .saturating_sub(entry.bytes);
        }
    }

    fn sweep_expired_opaque_blob_rejections(&mut self, at: i64) {
        let expired: Vec<String> = self
            .opaque_blob_rejections
            .iter()
            .filter(|(_, e)| at.saturating_sub(e.at) >= OPAQUE_BLOB_REJECTION_TTL_MS)
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            self.delete_opaque_blob_rejection(&k);
        }
    }

    fn opaque_blob_rejection_key(scope: Option<&ReasoningReplayScope>) -> Option<String> {
        let (key, identity) = serving_identity_for(scope)?;
        serde_json::to_string(&[&key, &identity]).ok()
    }

    pub fn opaque_blob_rejection_memoized(&mut self, scope: Option<&ReasoningReplayScope>) -> bool {
        let Some(key) = Self::opaque_blob_rejection_key(scope) else {
            return false;
        };
        let at = self.now_ms();
        self.sweep_expired_opaque_blob_rejections(at);
        self.opaque_blob_rejections.contains_key(&key)
    }

    pub fn get_opaque_blob_rejection(
        &mut self,
        scope: Option<&ReasoningReplayScope>,
    ) -> Option<OpaqueBlobRejection> {
        let key = Self::opaque_blob_rejection_key(scope)?;
        let at = self.now_ms();
        self.sweep_expired_opaque_blob_rejections(at);
        let entry = self.opaque_blob_rejections.get(&key)?;
        Some(match &entry.fingerprints {
            None => OpaqueBlobRejection::Blanket,
            Some(fps) => OpaqueBlobRejection::Selective(fps.clone()),
        })
    }

    pub fn remember_opaque_blob_rejection(
        &mut self,
        scope: Option<&ReasoningReplayScope>,
        fingerprints: Option<&HashSet<String>>,
        evidence: OpaqueBlobRejectionEvidence,
    ) {
        let Some(key) = Self::opaque_blob_rejection_key(scope) else {
            return;
        };
        let key_bytes = key.len();
        if key_bytes > MAX_TOTAL_BYTES {
            return;
        }
        let at = self.now_ms();
        self.sweep_expired_opaque_blob_rejections(at);
        let previous = self.opaque_blob_rejections.get(&key).cloned();
        let mut merged = if previous.as_ref().is_some_and(|p| p.fingerprints.is_none()) {
            None
        } else {
            bounded_rejection_fingerprints(fingerprints)
        };
        if let (Some(merged_set), Some(prev_fps)) = (
            merged.as_mut(),
            previous.as_ref().and_then(|p| p.fingerprints.as_ref()),
        ) {
            for fp in prev_fps {
                merged_set.insert(fp.clone());
                if merged_set.len() > MAX_OPAQUE_BLOB_REJECTION_FINGERPRINTS {
                    merged = None;
                    break;
                }
            }
        }
        if let Some(ref set) = merged
            && key_bytes.saturating_add(set.len() * 64) > MAX_TOTAL_BYTES
        {
            merged = None;
        }
        if evidence == OpaqueBlobRejectionEvidence::Veto && merged.is_none() {
            return;
        }
        let bytes = key_bytes.saturating_add(merged.as_ref().map_or(0, HashSet::len) * 64);
        self.delete_opaque_blob_rejection(&key);
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.opaque_blob_rejections.insert(
            key,
            OpaqueBlobRejectionEntry {
                bytes,
                at,
                seq,
                fingerprints: merged,
            },
        );
        self.opaque_blob_rejection_total_bytes =
            self.opaque_blob_rejection_total_bytes.saturating_add(bytes);
        while (self.opaque_blob_rejection_total_bytes > MAX_TOTAL_BYTES
            || self.opaque_blob_rejections.len() > MAX_ENTRIES)
            && self.opaque_blob_rejections.len() > 1
        {
            let Some(oldest) = self
                .opaque_blob_rejections
                .iter()
                .min_by_key(|(_, e)| (e.at, e.seq))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.delete_opaque_blob_rejection(&oldest);
        }
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

fn bounded_rejection_fingerprints(
    fingerprints: Option<&HashSet<String>>,
) -> Option<HashSet<String>> {
    let fps = fingerprints?;
    let mut copy = HashSet::new();
    for fp in fps {
        if !valid_replay_owner_key(fp) || copy.len() >= MAX_OPAQUE_BLOB_REJECTION_FINGERPRINTS {
            return None;
        }
        copy.insert(fp.clone());
    }
    (!copy.is_empty()).then_some(copy)
}

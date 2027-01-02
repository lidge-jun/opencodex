use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::private_fs::{
    SafeReadError, csprng_bytes, read_leading_nofollow, read_regular_nofollow, write_private_atomic,
};
use super::reasoning::ReasoningReplayScope;
use super::snapshot::{
    ForwardFormatError, StoreGuardError, assert_json_store_file_supported,
    check_leading_json_supported, parse_json_store_guarded,
};
use super::spill::{now_unix_ms, parse_finite_timestamp_ms};

pub const THOUGHT_SIGNATURE_STORE_FILE_NAME: &str = "thought-signature-replay.json";
pub const THOUGHT_SIGNATURE_SALT_FILE_NAME: &str = "thought-signature-replay.salt";
pub const THOUGHT_SIGNATURE_STORE_VERSION: u32 = 4;
pub const THOUGHT_SIGNATURE_MAX_ENTRIES: usize = 16_384;
pub const THOUGHT_SIGNATURE_MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
pub const THOUGHT_SIGNATURE_MAX_SINGLE_BYTES: usize = 64 * 1024;
pub const THOUGHT_SIGNATURE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
const SALT_MIN_BYTES: usize = 16;
const SALT_MINT_BYTES: usize = 32;
const STORE_READ_MAX_BYTES: u64 = 64 * 1024 * 1024;
const SALT_READ_MAX_BYTES: u64 = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThoughtSignatureRememberResult {
    Stored,
    AlreadyEqual,
    Conflict,
    Unscoped,
    Ignored,
}

/// Validates opaque signature size cap (`isCarryableSignature` in `provider-opaque-metadata.ts`).
pub fn is_carryable_signature(sig: &str) -> bool {
    !sig.is_empty() && sig.len() <= THOUGHT_SIGNATURE_MAX_SINGLE_BYTES
}

/// Extract `extra_content.google.thought_signature` from an inbound Responses `function_call` item.
pub fn extract_thought_signature(item: &Value) -> Option<String> {
    let sig = item
        .as_object()?
        .get("extra_content")?
        .as_object()?
        .get("google")?
        .as_object()?
        .get("thought_signature")?
        .as_str()?;
    is_carryable_signature(sig).then(|| sig.to_owned())
}

/// Build wire `{"extra_content":{"google":{"thought_signature":...}}}` when carryable.
pub fn serialize_extra_content(signature: &str) -> Option<Value> {
    is_carryable_signature(signature).then(|| {
        json!({
            "extra_content": {
                "google": {
                    "thought_signature": signature
                }
            }
        })
    })
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    let s = value?;
    (!s.trim().is_empty()).then_some(s)
}

/// Durable key matching `keyFor` in `src/responses/thought-signature-replay.ts` (v4).
pub fn thought_signature_key_for(
    call_id: &str,
    scope: Option<&ReasoningReplayScope>,
) -> Option<String> {
    let scope = scope?;
    let identity = scope.current.as_ref()?;
    let call_id = non_empty(Some(call_id))?;
    let thread = non_empty(scope.client_thread_id.as_deref())?;
    let provider_name = non_empty(Some(&identity.provider_name))?;
    let adapter_name = non_empty(Some(&identity.adapter_name))?;
    let model_id = non_empty(Some(&identity.model_id))?;
    let credential_durable = non_empty(identity.credential_durable_identity.as_deref())?;
    let destination_durable = identity
        .provider_destination_durable_identity
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("destination:unknown");
    serde_json::to_string(&[
        thread,
        provider_name,
        destination_durable,
        credential_durable,
        adapter_name,
        model_id,
        call_id,
    ])
    .ok()
}

#[derive(Debug, Clone)]
struct StoredSignatureEntry {
    sig: String,
    utf16_len: usize,
    saved_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEntry {
    key: String,
    sig: String,
    saved_at: i64,
}

#[derive(Debug, Serialize)]
struct PersistedStore {
    version: u32,
    entries: Vec<PersistedEntry>,
}

pub struct ThoughtSignatureStore {
    home: PathBuf,
    entries: HashMap<String, StoredSignatureEntry>,
    total_utf16_units: usize,
    loaded: bool,
    refusal: Option<ForwardFormatError>,
    cached_salt: Option<Vec<u8>>,
    salt_loaded: bool,
    max_entries: usize,
    max_total_bytes: usize,
    ttl_ms: i64,
    clock_override: Option<i64>,
}

impl ThoughtSignatureStore {
    pub fn new(home: impl Into<PathBuf>) -> Self {
        Self {
            home: home.into(),
            entries: HashMap::new(),
            total_utf16_units: 0,
            loaded: false,
            refusal: None,
            cached_salt: None,
            salt_loaded: false,
            max_entries: THOUGHT_SIGNATURE_MAX_ENTRIES,
            max_total_bytes: THOUGHT_SIGNATURE_MAX_TOTAL_BYTES,
            ttl_ms: THOUGHT_SIGNATURE_TTL_MS,
            clock_override: None,
        }
    }

    pub fn set_clock_for_tests(&mut self, now_ms: Option<i64>) {
        self.clock_override = now_ms;
    }

    pub fn set_limits_for_tests(&mut self, max_entries: usize, max_total_bytes: usize) {
        self.max_entries = max_entries;
        self.max_total_bytes = max_total_bytes;
    }

    fn now_ms(&self) -> i64 {
        self.clock_override.unwrap_or_else(now_unix_ms)
    }

    pub fn store_path(&self) -> PathBuf {
        self.home.join(THOUGHT_SIGNATURE_STORE_FILE_NAME)
    }

    pub fn salt_path(&self) -> PathBuf {
        self.home.join(THOUGHT_SIGNATURE_SALT_FILE_NAME)
    }

    pub fn format_refusal(&self) -> Option<&ForwardFormatError> {
        self.refusal.as_ref()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Installation-local salt persisted beside the store (`0600`), matching
    /// `thoughtSignatureReplaySalt` in `src/responses/thought-signature-replay.ts`.
    pub fn salt(&mut self) -> Option<&[u8]> {
        if self.salt_loaded {
            return self.cached_salt.as_deref();
        }
        self.salt_loaded = true;
        let path = self.salt_path();
        if let Ok(raw) = read_regular_nofollow(&path, SALT_READ_MAX_BYTES, false)
            && raw.len() >= SALT_MIN_BYTES
        {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
            self.cached_salt = Some(raw);
            return self.cached_salt.as_deref();
        }
        let mut minted = vec![0u8; SALT_MINT_BYTES];
        if csprng_bytes(&mut minted).is_ok() && write_private_atomic(&path, &minted).is_ok() {
            self.cached_salt = Some(minted);
        } else {
            self.cached_salt = None;
        }
        self.cached_salt.as_deref()
    }

    fn ensure_loaded(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        let path = self.store_path();
        let bytes = match read_regular_nofollow(&path, STORE_READ_MAX_BYTES, false) {
            Ok(b) => b,
            Err(SafeReadError::TooLarge) => {
                if let Ok(leading) = read_leading_nofollow(&path, 4096) {
                    let text = String::from_utf8_lossy(&leading);
                    if let Err(refusal) = check_leading_json_supported(
                        "thought-signature-replay",
                        &text,
                        "version",
                        THOUGHT_SIGNATURE_STORE_VERSION as u64,
                    ) {
                        self.refusal = Some(refusal);
                    }
                }
                return;
            }
            Err(SafeReadError::NotFound | SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
                return;
            }
        };
        let lossy = String::from_utf8_lossy(&bytes);
        let parsed = match parse_json_store_guarded(
            "thought-signature-replay",
            &lossy,
            "version",
            THOUGHT_SIGNATURE_STORE_VERSION as u64,
        ) {
            Ok(Some(v)) => v,
            Ok(None) => return,
            Err(refusal) => {
                self.refusal = Some(refusal);
                return;
            }
        };
        if std::str::from_utf8(&bytes).is_err() {
            return;
        }
        if parsed.get("version").and_then(Value::as_u64)
            != Some(THOUGHT_SIGNATURE_STORE_VERSION as u64)
        {
            return;
        }
        let Some(entries) = parsed.get("entries").and_then(Value::as_array) else {
            return;
        };
        let now_ms = self.now_ms();
        let cutoff = now_ms.saturating_sub(self.ttl_ms);
        for item in entries {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(key) = obj.get("key").and_then(Value::as_str) else {
                continue;
            };
            let Some(sig) = obj.get("sig").and_then(Value::as_str) else {
                continue;
            };
            let Some(saved_at) = obj.get("savedAt").and_then(parse_finite_timestamp_ms) else {
                continue;
            };
            if saved_at <= cutoff || !is_carryable_signature(sig) {
                continue;
            }
            let utf16_len = sig.encode_utf16().count();
            if let Some(prev) = self.entries.insert(
                key.to_owned(),
                StoredSignatureEntry {
                    sig: sig.to_owned(),
                    utf16_len,
                    saved_at,
                },
            ) {
                self.total_utf16_units = self.total_utf16_units.saturating_sub(prev.utf16_len);
            }
            self.total_utf16_units = self.total_utf16_units.saturating_add(utf16_len);
        }
        self.prune(now_ms);
    }

    fn prune(&mut self, now_ms: i64) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| now_ms.saturating_sub(e.saved_at) > self.ttl_ms)
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            if let Some(removed) = self.entries.remove(&key) {
                self.total_utf16_units = self.total_utf16_units.saturating_sub(removed.utf16_len);
            }
        }
        if self.entries.len() <= self.max_entries && self.total_utf16_units <= self.max_total_bytes
        {
            return;
        }
        let mut by_age: Vec<(String, i64)> = self
            .entries
            .iter()
            .map(|(k, e)| (k.clone(), e.saved_at))
            .collect();
        by_age.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        for (key, _) in by_age {
            if self.entries.len() <= self.max_entries
                && self.total_utf16_units <= self.max_total_bytes
            {
                break;
            }
            if let Some(removed) = self.entries.remove(&key) {
                self.total_utf16_units = self.total_utf16_units.saturating_sub(removed.utf16_len);
            }
        }
    }

    pub fn flush(&mut self) -> io::Result<bool> {
        if self.refusal.is_some() {
            return Ok(false);
        }
        let path = self.store_path();
        match assert_json_store_file_supported(
            "thought-signature-replay",
            &path,
            STORE_READ_MAX_BYTES as usize,
            THOUGHT_SIGNATURE_STORE_VERSION as u64,
        ) {
            Ok(()) => {}
            Err(StoreGuardError::ForwardFormat(refusal)) => {
                self.refusal = Some(refusal);
                return Ok(false);
            }
            Err(StoreGuardError::Unreadable) => return Ok(false),
        }
        let mut persisted: Vec<PersistedEntry> = self
            .entries
            .iter()
            .map(|(key, entry)| PersistedEntry {
                key: key.clone(),
                sig: entry.sig.clone(),
                saved_at: entry.saved_at,
            })
            .collect();
        persisted.sort_by(|a, b| a.saved_at.cmp(&b.saved_at).then_with(|| a.key.cmp(&b.key)));
        let snapshot = PersistedStore {
            version: THOUGHT_SIGNATURE_STORE_VERSION,
            entries: persisted,
        };
        let bytes = serde_json::to_vec(&snapshot)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        write_private_atomic(&path, &bytes)?;
        Ok(true)
    }

    pub fn remember(
        &mut self,
        call_id: &str,
        signature: &str,
        scope: Option<&ReasoningReplayScope>,
    ) -> ThoughtSignatureRememberResult {
        if call_id.is_empty() || !is_carryable_signature(signature) {
            return ThoughtSignatureRememberResult::Ignored;
        }
        let Some(key) = thought_signature_key_for(call_id, scope) else {
            return ThoughtSignatureRememberResult::Unscoped;
        };
        self.ensure_loaded();
        if let Some(existing) = self.entries.get(&key) {
            if existing.sig == signature {
                return ThoughtSignatureRememberResult::AlreadyEqual;
            }
            return ThoughtSignatureRememberResult::Conflict;
        }
        let now_ms = self.now_ms();
        let utf16_len = signature.encode_utf16().count();
        self.entries.insert(
            key,
            StoredSignatureEntry {
                sig: signature.to_owned(),
                utf16_len,
                saved_at: now_ms,
            },
        );
        self.total_utf16_units = self.total_utf16_units.saturating_add(utf16_len);
        self.prune(now_ms);
        let _ = self.flush();
        ThoughtSignatureRememberResult::Stored
    }

    pub fn lookup(
        &mut self,
        call_id: &str,
        scope: Option<&ReasoningReplayScope>,
    ) -> Option<String> {
        let key = thought_signature_key_for(call_id, scope)?;
        self.ensure_loaded();
        let now_ms = self.now_ms();
        let expired = self
            .entries
            .get(&key)
            .is_some_and(|entry| now_ms.saturating_sub(entry.saved_at) > self.ttl_ms);
        if expired {
            if let Some(removed) = self.entries.remove(&key) {
                self.total_utf16_units = self.total_utf16_units.saturating_sub(removed.utf16_len);
            }
            return None;
        }
        self.entries.get(&key).map(|e| e.sig.clone())
    }

    pub fn forget(&mut self, call_id: &str, scope: Option<&ReasoningReplayScope>) -> bool {
        let Some(key) = thought_signature_key_for(call_id, scope) else {
            return false;
        };
        self.ensure_loaded();
        let Some(removed) = self.entries.remove(&key) else {
            return false;
        };
        self.total_utf16_units = self.total_utf16_units.saturating_sub(removed.utf16_len);
        let now_ms = self.now_ms();
        self.prune(now_ms);
        let _ = self.flush();
        true
    }

    pub fn home(&self) -> &Path {
        &self.home
    }
}

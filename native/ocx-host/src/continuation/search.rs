use std::collections::HashMap;

use super::reasoning::ReasoningReplayScope;
use super::spill::now_unix_ms;

pub const BRIDGE_SEARCH_MAX_ENTRIES: usize = 64;
pub const BRIDGE_SEARCH_MAX_TOTAL_BYTES: usize = 512 * 1024;
pub const BRIDGE_SEARCH_TTL_MS: i64 = 60 * 60 * 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeSearchReplayEntry {
    pub call_id: String,
    pub source_item_id: Option<String>,
    pub name: String,
    pub arguments_text: String,
    pub output: String,
}

#[derive(Debug, Clone)]
struct StoredSearchEntry {
    entry: BridgeSearchReplayEntry,
    bytes: usize,
    at: i64,
}

/// Exact 7-tuple conversation & upstream binding matching `bridgeSearchReplayScope`
/// in `src/responses/bridge-search-replay-cache.ts`.
pub fn bridge_search_replay_scope(scope: Option<&ReasoningReplayScope>) -> Option<String> {
    let scope = scope?;
    let principal = scope
        .client_principal_id
        .as_deref()
        .filter(|s| !s.is_empty())?;
    let thread = scope
        .client_thread_id
        .as_deref()
        .filter(|s| !s.is_empty())?;
    let identity = scope.current.as_ref()?;
    serde_json::to_string(&[
        principal,
        thread,
        identity.provider_name.as_str(),
        identity.provider_destination_identity.as_str(),
        identity.adapter_name.as_str(),
        identity.model_id.as_str(),
        identity.credential_identity.as_str(),
    ])
    .ok()
}

fn entry_key(scope: &str, cell_item_id: &str) -> String {
    let mut key = String::with_capacity(scope.len() + 1 + cell_item_id.len());
    key.push_str(scope);
    key.push('\0');
    key.push_str(cell_item_id);
    key
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

#[derive(Debug, Default)]
pub struct BridgeSearchReplayCache {
    order: Vec<String>,
    entries: HashMap<String, StoredSearchEntry>,
    total_bytes: usize,
    max_entries: usize,
    max_total_bytes: usize,
    ttl_ms: i64,
    clock_override: Option<i64>,
}

impl BridgeSearchReplayCache {
    pub fn new() -> Self {
        Self {
            order: Vec::new(),
            entries: HashMap::new(),
            total_bytes: 0,
            max_entries: BRIDGE_SEARCH_MAX_ENTRIES,
            max_total_bytes: BRIDGE_SEARCH_MAX_TOTAL_BYTES,
            ttl_ms: BRIDGE_SEARCH_TTL_MS,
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

    fn drop_key(&mut self, key: &str) {
        if let Some(removed) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            self.order.retain(|k| k != key);
        }
    }

    fn sweep(&mut self, at: i64) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, stored)| at.saturating_sub(stored.at) >= self.ttl_ms)
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            self.drop_key(&key);
        }
        while self.entries.len() > self.max_entries || self.total_bytes > self.max_total_bytes {
            let Some(oldest) = self.order.first().cloned() else {
                self.total_bytes = 0;
                return;
            };
            self.drop_key(&oldest);
        }
    }

    pub fn remember(
        &mut self,
        scope: Option<&str>,
        cell_item_id: &str,
        entry: BridgeSearchReplayEntry,
    ) {
        let Some(scope) = scope.filter(|s| !s.is_empty()) else {
            return;
        };
        if cell_item_id.is_empty() || entry.call_id.is_empty() {
            return;
        }
        let key = entry_key(scope, cell_item_id);
        self.drop_key(&key);
        let bytes = 2usize.saturating_mul(
            utf16_len(&key)
                + utf16_len(&entry.call_id)
                + entry.source_item_id.as_deref().map_or(0, utf16_len)
                + utf16_len(&entry.name)
                + utf16_len(&entry.arguments_text)
                + utf16_len(&entry.output),
        );
        if bytes > self.max_total_bytes {
            return;
        }
        let at = self.now_ms();
        self.entries
            .insert(key.clone(), StoredSearchEntry { entry, bytes, at });
        self.order.push(key);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.sweep(at);
    }

    /// Non-consuming lookup with absolute TTL (does not refresh insertion timestamp).
    pub fn peek(
        &mut self,
        scope: Option<&str>,
        cell_item_id: &str,
    ) -> Option<BridgeSearchReplayEntry> {
        let scope = scope.filter(|s| !s.is_empty())?;
        if cell_item_id.is_empty() {
            return None;
        }
        let key = entry_key(scope, cell_item_id);
        let at = self.now_ms();
        let expired = self
            .entries
            .get(&key)
            .is_some_and(|stored| at.saturating_sub(stored.at) >= self.ttl_ms);
        if expired {
            self.drop_key(&key);
            return None;
        }
        self.entries.get(&key).map(|stored| stored.entry.clone())
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

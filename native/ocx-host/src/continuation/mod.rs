pub mod expand;
mod format_guard;
pub mod journal;
pub mod owner;
mod persist;
mod private_fs;
pub mod reasoning;
mod reasoning_identity;
pub mod search;
pub mod snapshot;
pub mod spill;
mod store_budget;
pub mod thought_signature;

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use self::expand::{expand_stored_response_input, has_pending_client_tool_call, input_items};
use self::journal::{DeltaCompactionThresholds, SnapshotDiskIdentity};
use self::owner::{
    ConnectionReplayScopeHandle, ConnectionScopeRegistry, ReplayOwner, normalized_client_thread_id,
    replay_scope_matches, valid_replay_owner_key,
};
use self::snapshot::{
    ForwardFormatError, PreviousResponseReplayFailure, ReplayFailureReason, ResidentResponseState,
    SNAPSHOT_ENTRY_MAX_BYTES, SNAPSHOT_FILE_MAX_BYTES, SNAPSHOT_FILE_NAME,
    SNAPSHOT_TOTAL_MAX_BYTES, StoredResponseState, measure_resident_state,
};
use self::spill::{
    MAX_RESPONSE_SPILL_PAYLOAD_BYTES, RESPONSE_SPILL_CLEANUP_MAX, RESPONSE_SPILL_ORPHAN_GRACE_MS,
    RESPONSE_SPILL_SCAN_MAX, ResponseSpillCleanupResult, ResponseSpillDirInspection,
    ResponseSpillRef, inspect_response_spill_dir, now_unix_ms, recover_orphaned_response_spills,
};
use self::store_budget::OrderedStates;

pub const MAX_STORED_RESPONSES: usize = 1_000;
pub const RESPONSE_TTL_MS: i64 = 24 * 60 * 60 * 1_000;
pub const MAX_STORED_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_SPILLED_RESPONSE_BYTES: usize = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PersistenceMode {
    Disk,
    MemoryOnly,
}

impl PersistenceMode {
    pub fn resolve(value: Option<&str>) -> Self {
        match value {
            Some("memory-only") => Self::MemoryOnly,
            _ => Self::Disk,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ContinuationStoreConfig {
    pub persistence_mode: PersistenceMode,
    pub max_stored_responses: usize,
    pub response_ttl_ms: i64,
    pub max_stored_response_bytes: usize,
    pub max_spilled_response_bytes: usize,
    pub max_spill_payload_bytes: usize,
    pub snapshot_entry_max_bytes: usize,
    pub snapshot_total_max_bytes: usize,
    pub snapshot_file_max_bytes: usize,
    pub delta_thresholds: DeltaCompactionThresholds,
}

impl Default for ContinuationStoreConfig {
    fn default() -> Self {
        Self {
            persistence_mode: PersistenceMode::Disk,
            max_stored_responses: MAX_STORED_RESPONSES,
            response_ttl_ms: RESPONSE_TTL_MS,
            max_stored_response_bytes: MAX_STORED_RESPONSE_BYTES,
            max_spilled_response_bytes: MAX_SPILLED_RESPONSE_BYTES,
            max_spill_payload_bytes: MAX_RESPONSE_SPILL_PAYLOAD_BYTES,
            snapshot_entry_max_bytes: SNAPSHOT_ENTRY_MAX_BYTES,
            snapshot_total_max_bytes: SNAPSHOT_TOTAL_MAX_BYTES,
            snapshot_file_max_bytes: SNAPSHOT_FILE_MAX_BYTES,
            delta_thresholds: DeltaCompactionThresholds::default(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RememberOptions {
    pub force: bool,
    pub client_thread_id: Option<String>,
    pub retain_for_tool_continuation: bool,
    pub replay_owner: Option<ReplayOwner>,
    pub compiled_plaintext: bool,
    pub connection_scope: Option<ConnectionReplayScopeHandle>,
    pub lowered_agent_indices: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct ResponseSummary<'a> {
    pub id: &'a str,
    pub output: &'a [Value],
    pub status: Option<&'a str>,
    pub incomplete_reason: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExpandOutcome {
    Expanded {
        body: Map<String, Value>,
        prefix_length: usize,
        restored_prefix_length: usize,
        restored_bytes: usize,
        overlap: bool,
    },
    Unchanged {
        body: Map<String, Value>,
        failure: Option<PreviousResponseReplayFailure>,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ResponseStateMetrics {
    pub count: usize,
    pub resident_count: usize,
    pub spill_stub_count: usize,
    pub tombstone_count: usize,
    pub total_bytes: usize,
    pub spill_payload_bytes: usize,
    pub largest_bytes: usize,
    pub oldest_age_ms: i64,
    pub spill_writes: u64,
    pub spill_write_failures: u64,
    pub spill_read_failures: u64,
    pub replay_scope_mismatch_drops: u64,
    pub replay_overlap_skips: u64,
    pub oversized_drops: u64,
    pub direct_spills: u64,
}

pub struct ContinuationStore {
    pub(crate) home: PathBuf,
    pub(crate) config: ContinuationStoreConfig,
    pub(crate) states: OrderedStates,
    pub(crate) connection_scopes: ConnectionScopeRegistry,
    pub(crate) stored_response_bytes: usize,
    pub(crate) resident_response_bytes: usize,
    pub(crate) loaded: bool,
    pub(crate) format_refusal: Option<ForwardFormatError>,
    pub(crate) pending_spill_unlinks: VecDeque<ResponseSpillRef>,
    pub(crate) dirty_ids: HashSet<String>,
    pub(crate) deleted_ids: HashSet<String>,
    pub(crate) persisted_ids: HashSet<String>,
    pub(crate) base_identity: Option<SnapshotDiskIdentity>,
    pub(crate) journal_bytes: usize,
    pub(crate) journal_records: usize,
    pub(crate) last_compaction_at: i64,
    pub(crate) spill_writes: u64,
    pub(crate) spill_write_failures: u64,
    pub(crate) spill_read_failures: u64,
    replay_scope_mismatch_drops: u64,
    replay_overlap_skips: u64,
    pub(crate) oversized_drops: u64,
    pub(crate) direct_spills: u64,
    clock_override: Option<i64>,
}

impl ContinuationStore {
    pub fn new(home: impl Into<PathBuf>, config: ContinuationStoreConfig) -> Self {
        Self {
            home: home.into(),
            config,
            states: OrderedStates::default(),
            connection_scopes: ConnectionScopeRegistry::default(),
            stored_response_bytes: 0,
            resident_response_bytes: 0,
            loaded: false,
            format_refusal: None,
            pending_spill_unlinks: VecDeque::new(),
            dirty_ids: HashSet::new(),
            deleted_ids: HashSet::new(),
            persisted_ids: HashSet::new(),
            base_identity: None,
            journal_bytes: 0,
            journal_records: 0,
            last_compaction_at: 0,
            spill_writes: 0,
            spill_write_failures: 0,
            spill_read_failures: 0,
            replay_scope_mismatch_drops: 0,
            replay_overlap_skips: 0,
            oversized_drops: 0,
            direct_spills: 0,
            clock_override: None,
        }
    }

    pub fn set_clock_for_tests(&mut self, now_ms: Option<i64>) {
        self.clock_override = now_ms;
    }

    pub fn now_ms(&self) -> i64 {
        self.clock_override.unwrap_or_else(now_unix_ms)
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn snapshot_path(&self) -> PathBuf {
        self.home.join(SNAPSHOT_FILE_NAME)
    }

    pub fn is_memory_only(&self) -> bool {
        self.config.persistence_mode == PersistenceMode::MemoryOnly || self.format_refusal.is_some()
    }

    pub fn format_refusal(&self) -> Option<&ForwardFormatError> {
        self.format_refusal.as_ref()
    }

    pub fn connection_scopes(&self) -> &ConnectionScopeRegistry {
        &self.connection_scopes
    }

    pub fn connection_scopes_mut(&mut self) -> &mut ConnectionScopeRegistry {
        &mut self.connection_scopes
    }

    pub fn release_connection_scope(&mut self, handle: ConnectionReplayScopeHandle) {
        let ids = self.connection_scopes.close_and_take_entries(handle);
        for id in ids {
            let owned_by_scope = matches!(
                self.states.get(&id),
                Some(StoredResponseState::Resident(r))
                    if r.connection_owned && r.connection_scope == Some(handle)
            );
            if owned_by_scope {
                self.delete_entry(&id, false);
            }
        }
    }

    pub fn remember_response(
        &mut self,
        request_body: &Map<String, Value>,
        response: ResponseSummary<'_>,
        providers: Option<Value>,
        opts: RememberOptions,
    ) {
        let store_false = request_body.get("store").and_then(Value::as_bool) == Some(false);
        let unforced_store_false = store_false && !opts.force;
        if unforced_store_false
            && !(opts.retain_for_tool_continuation && has_pending_client_tool_call(response.output))
        {
            return;
        }
        match response.status {
            Some("incomplete") => {
                if response.incomplete_reason != Some("max_output_tokens") {
                    return;
                }
            }
            None | Some("completed") => {}
            _ => return,
        }
        let owner = opts.replay_owner.unwrap_or(ReplayOwner::Legacy);
        match &owner {
            ReplayOwner::Missing => return,
            ReplayOwner::Bound(k) if !valid_replay_owner_key(k) => return,
            ReplayOwner::Legacy if opts.compiled_plaintext => return,
            _ => {}
        }
        let now_ms = self.now_ms();
        let thread =
            normalized_client_thread_id(opts.client_thread_id.as_deref()).map(str::to_owned);
        if let Some(scope) = opts.connection_scope {
            if !self.connection_scopes.accepts_entry(
                scope,
                response.id,
                &owner,
                thread.as_deref(),
                now_ms,
            ) {
                return;
            }
        } else if !self.ensure_loaded() {
            return;
        }

        if let Some(existing) = self.states.get(response.id)
            && !matches!(existing, StoredResponseState::SpillFailed(_))
        {
            let scope_ok = replay_scope_matches(
                existing.client_thread_id(),
                existing.replay_owner_key(),
                thread.as_deref(),
                &owner,
            );
            let bound_overrides_connection = opts.connection_scope.is_none()
                && owner.as_valid_bound().is_some()
                && existing.is_connection_owned();
            if !scope_ok && !bound_overrides_connection {
                return;
            }
        }

        let normalized_providers = normalize_providers(providers, response.output);
        let req_items = input_items(request_body.get("input"));
        let provider_output_start = req_items.len();
        let mut combined = req_items;
        combined.extend_from_slice(response.output);
        let candidate = measure_resident_state(
            response.id,
            ResidentResponseState {
                created_at: now_ms,
                client_thread_id: thread,
                replay_owner_key: owner.as_valid_bound().map(str::to_owned),
                connection_owned: opts.connection_scope.is_some(),
                connection_scope: opts.connection_scope,
                items: combined,
                lowered_agent_indices: opts.lowered_agent_indices,
                provider_output_start: Some(provider_output_start),
                providers: normalized_providers,
                unforced_store_false,
                serialized_bytes: 0,
                size_bytes: 0,
            },
        );

        if let Some(scope) = opts.connection_scope {
            self.admit_connection_scoped(response.id, candidate, scope);
            return;
        }
        if self.is_memory_only() {
            if candidate.size_bytes > self.config.max_stored_response_bytes {
                self.oversized_drops += 1;
                self.delete_entry(response.id, false);
            } else {
                self.replace_map_entry(response.id, StoredResponseState::Resident(candidate));
            }
            self.prune_responses(now_ms);
            return;
        }
        if candidate.size_bytes > self.config.max_stored_response_bytes {
            self.admit_oversized_candidate(response.id, candidate);
            self.prune_responses(now_ms);
            return;
        }
        if matches!(
            self.states.get(response.id),
            Some(StoredResponseState::Spill(_))
        ) {
            self.replace_spill_entry_atomically(response.id, candidate);
            self.prune_responses(now_ms);
            return;
        }
        self.replace_map_entry(response.id, StoredResponseState::Resident(candidate));
        self.prune_responses(now_ms);
    }

    pub fn expand_previous_response(
        &mut self,
        request: &Map<String, Value>,
        client_thread_id: Option<&str>,
        replay_owner: &ReplayOwner,
    ) -> ExpandOutcome {
        let Some(prev_id) = request
            .get("previous_response_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return ExpandOutcome::Unchanged {
                body: request.clone(),
                failure: None,
            };
        };
        let strict_owner = !matches!(replay_owner, ReplayOwner::Legacy);
        if !self.ensure_loaded() {
            return ExpandOutcome::Unchanged {
                body: request.clone(),
                failure: strict_owner
                    .then(|| PreviousResponseReplayFailure::new(ReplayFailureReason::Missing)),
            };
        }
        self.prune_responses(self.now_ms());
        let Some(existing) = self.states.get(prev_id).cloned() else {
            return ExpandOutcome::Unchanged {
                body: request.clone(),
                failure: strict_owner
                    .then(|| PreviousResponseReplayFailure::new(ReplayFailureReason::Missing)),
            };
        };
        // Authorize metadata BEFORE opening any spill file or exposing provider state.
        if !matches!(existing, StoredResponseState::SpillFailed(_))
            && !replay_scope_matches(
                existing.client_thread_id(),
                existing.replay_owner_key(),
                client_thread_id,
                replay_owner,
            )
        {
            self.replay_scope_mismatch_drops += 1;
            return ExpandOutcome::Unchanged {
                body: request.clone(),
                failure: Some(PreviousResponseReplayFailure::new(
                    ReplayFailureReason::ScopeMismatch,
                )),
            };
        }
        let was_spill = matches!(existing, StoredResponseState::Spill(_));
        let materialized = match self.materialize_entry(prev_id, &existing) {
            Ok(state) => state,
            Err(failure) => {
                return ExpandOutcome::Unchanged {
                    body: request.clone(),
                    failure: Some(failure),
                };
            }
        };
        let client_input = input_items(request.get("input"));
        let expanded = expand_stored_response_input(
            request,
            &client_input,
            &materialized.items,
            materialized.provider_output_start,
            materialized.unforced_store_false,
        );
        if !expanded.modified {
            return ExpandOutcome::Unchanged {
                body: expanded.body,
                failure: None,
            };
        }
        if expanded.overlap {
            self.replay_overlap_skips += 1;
        }
        ExpandOutcome::Expanded {
            body: expanded.body,
            prefix_length: expanded.prefix_length,
            restored_prefix_length: if expanded.overlap {
                0
            } else {
                expanded.prefix_length
            },
            restored_bytes: if !expanded.overlap || was_spill {
                materialized.serialized_bytes
            } else {
                0
            },
            overlap: expanded.overlap,
        }
    }

    pub fn previous_response_provider_state(&mut self, response_id: &str) -> Option<Value> {
        if response_id.is_empty() || !self.ensure_loaded() {
            return None;
        }
        self.prune_responses(self.now_ms());
        self.states.get(response_id)?.providers().cloned()
    }

    pub fn sweep_expired(&mut self, now_ms: i64) -> usize {
        let removed = self.delete_expired_entries(now_ms);
        if !self.is_memory_only() {
            self.enforce_spilled_response_budget();
        }
        removed
    }

    pub fn sweep_orphaned_spills(&mut self) -> ResponseSpillCleanupResult {
        if !self.loaded || !self.disk_state_writable() {
            return ResponseSpillCleanupResult::default();
        }
        let referenced = self.owned_spill_file_names();
        recover_orphaned_response_spills(
            &self.home,
            &referenced,
            self.now_ms(),
            RESPONSE_SPILL_ORPHAN_GRACE_MS,
            RESPONSE_SPILL_SCAN_MAX,
            RESPONSE_SPILL_CLEANUP_MAX,
        )
    }

    pub fn inspect_spill_storage(&self) -> ResponseSpillDirInspection {
        let mut referenced = self.owned_spill_file_names();
        for name in self.snapshot_referenced_spill_file_names() {
            referenced.insert(name);
        }
        let mut report = inspect_response_spill_dir(
            &self.home,
            &referenced,
            self.now_ms(),
            RESPONSE_SPILL_ORPHAN_GRACE_MS,
        );
        if let Some(refusal) = self.current_disk_format_refusal() {
            report.format_refusal = Some(refusal.to_string());
        }
        report
    }

    pub fn metrics(&self) -> ResponseStateMetrics {
        let now_ms = self.now_ms();
        let mut largest_bytes = 0usize;
        let mut oldest_created_at = now_ms;
        let mut resident_count = 0usize;
        let mut spill_stub_count = 0usize;
        let mut tombstone_count = 0usize;
        let mut spill_payload_bytes = 0usize;
        for (_, state) in self.states.iter() {
            largest_bytes = largest_bytes.max(state.size_bytes());
            oldest_created_at = oldest_created_at.min(state.created_at());
            match state {
                StoredResponseState::Resident(_) => resident_count += 1,
                StoredResponseState::Spill(stub) => {
                    spill_stub_count += 1;
                    spill_payload_bytes =
                        spill_payload_bytes.saturating_add(stub.spill.payload_bytes);
                }
                StoredResponseState::SpillFailed(_) => tombstone_count += 1,
            }
        }
        ResponseStateMetrics {
            count: self.states.len(),
            resident_count,
            spill_stub_count,
            tombstone_count,
            total_bytes: self.stored_response_bytes,
            spill_payload_bytes,
            largest_bytes,
            oldest_age_ms: if self.states.len() > 0 {
                now_ms.saturating_sub(oldest_created_at)
            } else {
                0
            },
            spill_writes: self.spill_writes,
            spill_write_failures: self.spill_write_failures,
            spill_read_failures: self.spill_read_failures,
            replay_scope_mismatch_drops: self.replay_scope_mismatch_drops,
            replay_overlap_skips: self.replay_overlap_skips,
            oversized_drops: self.oversized_drops,
            direct_spills: self.direct_spills,
        }
    }
}

fn normalize_providers(providers: Option<Value>, output: &[Value]) -> Option<Value> {
    let mut map = match providers {
        Some(Value::Object(m)) => m,
        _ => return None,
    };
    if let Some(Value::Object(cursor)) = map.get_mut("cursor")
        && cursor
            .get("conversationId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        let has_function_call = output.iter().any(|item| {
            item.as_object()
                .and_then(|o| o.get("type"))
                .and_then(Value::as_str)
                == Some("function_call")
        });
        cursor.insert(
            "checkpointUsable".to_owned(),
            Value::Bool(!has_function_call),
        );
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

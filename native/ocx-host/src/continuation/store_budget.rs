use std::collections::{HashMap, HashSet};

use super::ContinuationStore;
use super::expand::{cmp_utf16, validate_lowered_agent_indices};
use super::journal::apply_delta_journal_spill_references;
use super::owner::ConnectionReplayScopeHandle;
use super::snapshot::{
    PreviousResponseReplayFailure, ReplayFailureReason, ResidentResponseState, SnapshotFileLoad,
    SpilledResponseState, StoredResponseState, load_snapshot_file, make_tombstone,
    measure_resident_state, measure_spill_stub_bytes,
};
use super::spill::{
    RESPONSE_SPILL_CLEANUP_MAX, RESPONSE_SPILL_ORPHAN_GRACE_MS, RESPONSE_SPILL_SCAN_MAX,
    RESPONSE_SPILL_VERSION, ResponseSpillPayload, ResponseSpillReadError, ResponseSpillRef,
    delete_response_spill, read_response_spill, recover_orphaned_response_spills,
    write_response_spill_durably,
};

const PENDING_SPILL_UNLINKS_MAX: usize = 128;

#[derive(Debug, Default)]
pub(crate) struct OrderedStates {
    order: Vec<String>,
    map: HashMap<String, StoredResponseState>,
}

impl OrderedStates {
    pub(crate) fn len(&self) -> usize {
        self.map.len()
    }

    pub(crate) fn get(&self, id: &str) -> Option<&StoredResponseState> {
        self.map.get(id)
    }

    pub(crate) fn map(&self) -> &HashMap<String, StoredResponseState> {
        &self.map
    }

    pub(crate) fn insert_at_back(
        &mut self,
        id: String,
        state: StoredResponseState,
    ) -> Option<StoredResponseState> {
        let prev = self.map.insert(id.clone(), state);
        if prev.is_some() {
            self.order.retain(|existing| existing != &id);
        }
        self.order.push(id);
        prev
    }

    pub(crate) fn remove(&mut self, id: &str) -> Option<StoredResponseState> {
        let removed = self.map.remove(id)?;
        self.order.retain(|existing| existing != id);
        Some(removed)
    }

    pub(crate) fn oldest_id(&self) -> Option<&str> {
        self.order.first().map(String::as_str)
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&str, &StoredResponseState)> {
        self.order
            .iter()
            .filter_map(|id| self.map.get(id).map(|s| (id.as_str(), s)))
    }
}

impl ContinuationStore {
    pub(crate) fn admit_loaded_entry(&mut self, id: String, entry: StoredResponseState) {
        match entry {
            StoredResponseState::Resident(res)
                if res.size_bytes > self.config.max_stored_response_bytes =>
            {
                self.admit_oversized_candidate(&id, res);
            }
            other => {
                self.replace_map_entry(&id, other);
            }
        }
    }

    pub(crate) fn admit_connection_scoped(
        &mut self,
        id: &str,
        candidate: ResidentResponseState,
        scope: ConnectionReplayScopeHandle,
    ) {
        if let Some(existing) = self.states.get(id)
            && !matches!(
                existing,
                StoredResponseState::Resident(r)
                    if r.connection_owned && r.connection_scope == Some(scope)
            )
        {
            return;
        }
        if candidate.size_bytes > self.config.max_stored_response_bytes {
            self.oversized_drops += 1;
            return;
        }
        if let Some(oldest) = self
            .connection_scopes
            .oldest_entry_if_full(scope, id)
            .map(str::to_owned)
        {
            self.delete_entry(&oldest, false);
        }
        self.replace_map_entry(id, StoredResponseState::Resident(candidate));
        self.connection_scopes.note_entry(scope, id);
        self.prune_responses(self.now_ms());
    }

    pub(crate) fn replace_map_entry(&mut self, id: &str, next: StoredResponseState) {
        let next_conn_owned = next.is_connection_owned();
        let next_size = next.size_bytes();
        let next_resident = matches!(next, StoredResponseState::Resident(_));
        let prev = self.states.insert_at_back(id.to_owned(), next);
        if let Some(existing) = prev {
            self.stored_response_bytes = self
                .stored_response_bytes
                .saturating_sub(existing.size_bytes());
            if let StoredResponseState::Resident(r) = &existing {
                self.resident_response_bytes =
                    self.resident_response_bytes.saturating_sub(r.size_bytes);
                if let Some(scope) = r.connection_scope {
                    self.connection_scopes.forget_entry(scope, id);
                }
            }
            if next_conn_owned && !existing.is_connection_owned() {
                self.deleted_ids.insert(id.to_owned());
                self.dirty_ids.remove(id);
            }
        }
        self.stored_response_bytes = self.stored_response_bytes.saturating_add(next_size);
        if next_resident {
            self.resident_response_bytes = self.resident_response_bytes.saturating_add(next_size);
        }
        if !next_conn_owned {
            self.dirty_ids.insert(id.to_owned());
            self.deleted_ids.remove(id);
        }
    }

    pub(crate) fn delete_entry(&mut self, id: &str, delete_spill: bool) {
        let Some(existing) = self.states.remove(id) else {
            return;
        };
        self.stored_response_bytes = self
            .stored_response_bytes
            .saturating_sub(existing.size_bytes());
        if let StoredResponseState::Resident(r) = &existing {
            self.resident_response_bytes =
                self.resident_response_bytes.saturating_sub(r.size_bytes);
            if let Some(scope) = r.connection_scope {
                self.connection_scopes.forget_entry(scope, id);
            }
        }
        if !existing.is_connection_owned() {
            self.deleted_ids.insert(id.to_owned());
            self.dirty_ids.remove(id);
        }
        if delete_spill
            && !self.is_memory_only()
            && let StoredResponseState::Spill(stub) = existing
        {
            delete_response_spill(&self.home, &stub.spill);
        }
    }

    pub(crate) fn defer_superseded_spill(&mut self, spill: ResponseSpillRef) {
        self.pending_spill_unlinks.push_back(spill);
        while self.pending_spill_unlinks.len() > PENDING_SPILL_UNLINKS_MAX {
            if let Some(old) = self.pending_spill_unlinks.pop_front()
                && !self.is_memory_only()
            {
                delete_response_spill(&self.home, &old);
            }
        }
    }

    pub(crate) fn drain_pending_spill_unlinks(&mut self) {
        while let Some(spill) = self.pending_spill_unlinks.pop_front() {
            if !self.is_memory_only() {
                delete_response_spill(&self.home, &spill);
            }
        }
    }

    pub(crate) fn admit_oversized_candidate(&mut self, id: &str, candidate: ResidentResponseState) {
        if self.is_memory_only() {
            self.oversized_drops += 1;
            self.delete_entry(id, false);
            return;
        }
        let payload = resident_to_spill_payload(id, &candidate);
        match write_response_spill_durably(
            &self.home,
            &payload,
            self.config.max_spill_payload_bytes,
        ) {
            Ok(spill_ref) => {
                let prev_spill = match self.states.get(id) {
                    Some(StoredResponseState::Spill(s)) => Some(s.spill.clone()),
                    _ => None,
                };
                let stub = make_spill_stub(id, &candidate, spill_ref);
                self.replace_map_entry(id, StoredResponseState::Spill(stub));
                self.spill_writes += 1;
                self.direct_spills += 1;
                if let Some(old) = prev_spill {
                    self.defer_superseded_spill(old);
                }
            }
            Err(_) => {
                self.oversized_drops += 1;
                self.spill_write_failures += 1;
                self.replace_with_tombstone(id, candidate.created_at, true);
            }
        }
    }

    pub(crate) fn replace_spill_entry_atomically(
        &mut self,
        id: &str,
        candidate: ResidentResponseState,
    ) {
        if candidate.connection_owned || self.is_memory_only() {
            return;
        }
        let old_spill = match self.states.get(id) {
            Some(StoredResponseState::Spill(s)) => s.spill.clone(),
            _ => return,
        };
        let payload = resident_to_spill_payload(id, &candidate);
        match write_response_spill_durably(
            &self.home,
            &payload,
            self.config.max_spill_payload_bytes,
        ) {
            Ok(spill_ref) => {
                let stub = make_spill_stub(id, &candidate, spill_ref);
                self.replace_map_entry(id, StoredResponseState::Spill(stub));
                self.spill_writes += 1;
                self.defer_superseded_spill(old_spill);
            }
            Err(_) => {
                self.spill_write_failures += 1;
                self.replace_with_tombstone(id, candidate.created_at, true);
            }
        }
    }

    pub(crate) fn replace_with_tombstone(
        &mut self,
        id: &str,
        created_at: i64,
        defer_spill_unlink: bool,
    ) {
        let prev_spill = match self.states.get(id) {
            Some(StoredResponseState::Spill(s)) => Some(s.spill.clone()),
            _ => None,
        };
        let tomb = make_tombstone(id, created_at);
        self.replace_map_entry(id, StoredResponseState::SpillFailed(tomb));
        if let Some(old) = prev_spill {
            if defer_spill_unlink {
                self.defer_superseded_spill(old);
            } else if !self.is_memory_only() {
                delete_response_spill(&self.home, &old);
            }
        }
    }

    pub(crate) fn delete_expired_entries(&mut self, now_ms: i64) -> usize {
        let cutoff = now_ms.saturating_sub(self.config.response_ttl_ms);
        let expired: Vec<String> = self
            .states
            .iter()
            .filter(|(_, state)| {
                let scope_expired = match state {
                    StoredResponseState::Resident(r) => r
                        .connection_scope
                        .is_some_and(|scope| !self.connection_scopes.is_live(scope, now_ms)),
                    _ => false,
                };
                state.created_at() < cutoff || scope_expired
            })
            .map(|(id, _)| id.to_owned())
            .collect();
        let count = expired.len();
        for id in expired {
            self.delete_entry(&id, true);
        }
        count
    }

    pub(crate) fn prune_responses(&mut self, now_ms: i64) {
        self.delete_expired_entries(now_ms);
        while self.states.len() > self.config.max_stored_responses {
            let victim = self
                .oldest_connection_scoped_id()
                .or_else(|| self.states.oldest_id().map(str::to_owned));
            let Some(id) = victim else { break };
            self.delete_entry(&id, true);
        }
        while self.stored_response_bytes > self.config.max_stored_response_bytes
            && self.states.len() > 0
        {
            if let Some(conn_id) = self.oldest_connection_scoped_id() {
                self.delete_entry(&conn_id, false);
                continue;
            }
            let oldest_resident = self
                .states
                .iter()
                .find(|(_, s)| matches!(s, StoredResponseState::Resident(_)))
                .map(|(id, _)| id.to_owned());
            let victim_id = oldest_resident.or_else(|| self.states.oldest_id().map(str::to_owned));
            let Some(id) = victim_id else { break };
            if self.is_memory_only() {
                self.delete_entry(&id, false);
                continue;
            }
            let Some(StoredResponseState::Resident(resident)) = self.states.get(&id).cloned()
            else {
                self.delete_entry(&id, true);
                continue;
            };
            let payload = resident_to_spill_payload(&id, &resident);
            match write_response_spill_durably(
                &self.home,
                &payload,
                self.config.max_spill_payload_bytes,
            ) {
                Ok(spill_ref) => {
                    let stub = make_spill_stub(&id, &resident, spill_ref);
                    self.replace_map_entry(&id, StoredResponseState::Spill(stub));
                    self.spill_writes += 1;
                }
                Err(_) => {
                    self.spill_write_failures += 1;
                    self.replace_with_tombstone(&id, resident.created_at, false);
                }
            }
        }
        if !self.is_memory_only() {
            self.enforce_spilled_response_budget();
        }
    }

    fn oldest_connection_scoped_id(&self) -> Option<String> {
        self.states
            .iter()
            .find(|(_, s)| s.is_connection_owned())
            .map(|(id, _)| id.to_owned())
    }

    fn spilled_response_bytes(&self) -> usize {
        let mut total = 0usize;
        for (_, state) in self.states.iter() {
            if let StoredResponseState::Spill(stub) = state {
                total = total.saturating_add(stub.spill.payload_bytes);
            }
        }
        for deferred in &self.pending_spill_unlinks {
            total = total.saturating_add(deferred.payload_bytes);
        }
        total
    }

    pub(crate) fn enforce_spilled_response_budget(&mut self) {
        let mut total = self.spilled_response_bytes();
        let cap = self.config.max_spilled_response_bytes;
        if total <= cap {
            return;
        }
        while total > cap {
            let Some(deferred) = self.pending_spill_unlinks.pop_front() else {
                break;
            };
            total = total.saturating_sub(deferred.payload_bytes);
            delete_response_spill(&self.home, &deferred);
        }
        if total <= cap {
            return;
        }
        let mut spilled: Vec<(String, i64, usize)> = self
            .states
            .iter()
            .filter_map(|(id, state)| match state {
                StoredResponseState::Spill(stub) => {
                    Some((id.to_owned(), stub.created_at, stub.spill.payload_bytes))
                }
                _ => None,
            })
            .collect();
        spilled.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| cmp_utf16(&a.0, &b.0)));
        for (id, _, bytes) in spilled {
            if total <= cap {
                break;
            }
            total = total.saturating_sub(bytes);
            self.delete_entry(&id, true);
        }
    }

    pub(crate) fn materialize_entry(
        &mut self,
        id: &str,
        entry: &StoredResponseState,
    ) -> Result<ResidentResponseState, PreviousResponseReplayFailure> {
        match entry {
            StoredResponseState::Resident(res) => Ok(res.clone()),
            StoredResponseState::SpillFailed(_) => Err(PreviousResponseReplayFailure::new(
                ReplayFailureReason::SpillFailed,
            )),
            StoredResponseState::Spill(stub) => {
                let payload = match read_response_spill(
                    &self.home,
                    id,
                    &stub.spill,
                    self.config.max_spill_payload_bytes,
                ) {
                    Ok(p) => p,
                    Err(err) => {
                        self.spill_read_failures += 1;
                        let reason = match err {
                            ResponseSpillReadError::Missing => ReplayFailureReason::SpillMissing,
                            ResponseSpillReadError::TooLarge => ReplayFailureReason::SpillTooLarge,
                            ResponseSpillReadError::Corrupt => ReplayFailureReason::SpillCorrupt,
                        };
                        self.replace_with_tombstone(id, stub.created_at, false);
                        return Err(PreviousResponseReplayFailure::new(reason));
                    }
                };
                if stub.replay_owner_key != payload.replay_owner_key
                    || stub.client_thread_id != payload.client_thread_id
                {
                    return Err(PreviousResponseReplayFailure::new(
                        ReplayFailureReason::SpillCorrupt,
                    ));
                }
                if stub.unforced_store_false
                    && (payload.unforced_store_false != Some(true)
                        || stub.provider_output_start.is_none()
                        || stub.provider_output_start != payload.provider_output_start
                        || stub
                            .provider_output_start
                            .is_some_and(|a| a > payload.items.len()))
                {
                    self.spill_read_failures += 1;
                    self.replace_with_tombstone(id, stub.created_at, false);
                    return Err(PreviousResponseReplayFailure::new(
                        ReplayFailureReason::SpillCorrupt,
                    ));
                }
                if payload.lowered_agent_indices.is_none()
                    && !validate_lowered_agent_indices(
                        &payload.items,
                        stub.lowered_agent_indices.as_ref(),
                    )
                {
                    self.spill_read_failures += 1;
                    return Err(PreviousResponseReplayFailure::new(
                        ReplayFailureReason::SpillCorrupt,
                    ));
                }
                let lowered = payload
                    .lowered_agent_indices
                    .or_else(|| stub.lowered_agent_indices.clone());
                Ok(measure_resident_state(
                    id,
                    ResidentResponseState {
                        created_at: payload.created_at,
                        client_thread_id: payload.client_thread_id,
                        replay_owner_key: payload.replay_owner_key,
                        connection_owned: false,
                        connection_scope: None,
                        items: payload.items,
                        lowered_agent_indices: lowered,
                        provider_output_start: payload.provider_output_start,
                        providers: payload.providers,
                        unforced_store_false: payload.unforced_store_false == Some(true),
                        serialized_bytes: 0,
                        size_bytes: 0,
                    },
                ))
            }
        }
    }

    pub(crate) fn owned_spill_file_names(&self) -> HashSet<String> {
        let mut names = HashSet::new();
        for (_, state) in self.states.iter() {
            if let StoredResponseState::Spill(stub) = state {
                names.insert(stub.spill.file_name.clone());
            }
        }
        for deferred in &self.pending_spill_unlinks {
            names.insert(deferred.file_name.clone());
        }
        names
    }

    pub(crate) fn snapshot_referenced_spill_file_names(&self) -> HashSet<String> {
        let path = self.snapshot_path();
        let SnapshotFileLoad::Loaded(file) =
            load_snapshot_file(&path, self.config.snapshot_file_max_bytes, i64::MIN)
        else {
            return HashSet::new();
        };
        if file.oversized {
            return HashSet::new();
        }
        let mut by_id = HashMap::new();
        for (id, entry) in file.entries {
            if let StoredResponseState::Spill(stub) = entry {
                by_id.insert(id, stub.spill.file_name);
            }
        }
        apply_delta_journal_spill_references(&path, &file.raw_bytes, &mut by_id);
        by_id.into_values().collect()
    }

    pub(crate) fn recover_orphaned_spills_best_effort(&self) {
        if self.is_memory_only() {
            return;
        }
        let referenced = self.owned_spill_file_names();
        let _ = recover_orphaned_response_spills(
            &self.home,
            &referenced,
            self.now_ms(),
            RESPONSE_SPILL_ORPHAN_GRACE_MS,
            RESPONSE_SPILL_SCAN_MAX,
            RESPONSE_SPILL_CLEANUP_MAX,
        );
    }
}

fn resident_to_spill_payload(id: &str, resident: &ResidentResponseState) -> ResponseSpillPayload {
    ResponseSpillPayload {
        version: RESPONSE_SPILL_VERSION,
        response_id: id.to_owned(),
        created_at: resident.created_at,
        client_thread_id: resident.client_thread_id.clone(),
        replay_owner_key: resident.replay_owner_key.clone(),
        items: resident.items.clone(),
        lowered_agent_indices: None,
        provider_output_start: resident.provider_output_start,
        providers: resident.providers.clone(),
        unforced_store_false: resident.unforced_store_false.then_some(true),
    }
}

fn make_spill_stub(
    id: &str,
    resident: &ResidentResponseState,
    spill: ResponseSpillRef,
) -> SpilledResponseState {
    let mut stub = SpilledResponseState {
        created_at: resident.created_at,
        client_thread_id: resident.client_thread_id.clone(),
        replay_owner_key: resident.replay_owner_key.clone(),
        provider_output_start: resident.provider_output_start,
        providers: resident.providers.clone(),
        unforced_store_false: resident.unforced_store_false,
        lowered_agent_indices: resident.lowered_agent_indices.clone(),
        spill,
        size_bytes: 0,
    };
    stub.size_bytes = measure_spill_stub_bytes(id, &stub);
    stub
}

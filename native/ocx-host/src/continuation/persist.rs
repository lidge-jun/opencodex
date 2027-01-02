use std::collections::HashMap;

use super::ContinuationStore;
use super::journal::{
    DeltaJournalOp, append_delta_journal, assert_delta_journal_supported,
    base_snapshot_identity_still_intact, build_delta_journal_chunk, capture_snapshot_disk_identity,
    replay_matching_delta_journal, unlink_delta_journal,
};
use super::owner::ConnectionReplayScopeHandle;
use super::private_fs::{sha256_hex, write_private_atomic};
use super::snapshot::{
    ForwardFormatError, ResidentResponseState, SNAPSHOT_VERSION, SnapshotFileLoad, StoreGuardError,
    StoredResponseState, assemble_snapshot, assert_json_store_file_supported,
    decode_snapshot_entry, load_snapshot_file,
};

pub(crate) struct StagedColdSnapshot {
    pub(crate) entries: Vec<(String, StoredResponseState)>,
    pub(crate) total_bytes: usize,
    pub(crate) count: usize,
    pub(crate) version: u32,
    pub(crate) raw_bytes: Vec<u8>,
    pub(crate) digest: String,
    pub(crate) oversized: bool,
    pub(crate) journal_bytes: usize,
    pub(crate) journal_records: usize,
}

pub(crate) enum ColdStageOutcome {
    Empty,
    Staged(StagedColdSnapshot),
    Refused(ForwardFormatError),
    Failed,
}

impl ContinuationStore {
    /// Whether on-disk snapshot/journal/spill files may be modified by this process.
    /// Re-verifies on-disk format guards so a newer build sharing this home is never clobbered.
    pub(crate) fn disk_state_writable(&mut self) -> bool {
        if self.is_memory_only() {
            return false;
        }
        let path = self.snapshot_path();
        match assert_json_store_file_supported(
            "responses-state",
            &path,
            self.config.snapshot_file_max_bytes,
            SNAPSHOT_VERSION as u64,
        ) {
            Ok(()) => {}
            Err(StoreGuardError::ForwardFormat(refusal)) => {
                self.format_refusal = Some(refusal);
                return false;
            }
            Err(StoreGuardError::Unreadable) => return false,
        }
        match assert_delta_journal_supported(&path) {
            Ok(()) => true,
            Err(StoreGuardError::ForwardFormat(refusal)) => {
                self.format_refusal = Some(refusal);
                false
            }
            Err(StoreGuardError::Unreadable) => false,
        }
    }

    pub(crate) fn current_disk_format_refusal(&self) -> Option<ForwardFormatError> {
        if let Some(refusal) = &self.format_refusal {
            return Some(refusal.clone());
        }
        let path = self.snapshot_path();
        if let Err(StoreGuardError::ForwardFormat(refusal)) = assert_json_store_file_supported(
            "responses-state",
            &path,
            self.config.snapshot_file_max_bytes,
            SNAPSHOT_VERSION as u64,
        ) {
            return Some(refusal);
        }
        if let Err(StoreGuardError::ForwardFormat(refusal)) = assert_delta_journal_supported(&path)
        {
            return Some(refusal);
        }
        None
    }

    pub(crate) fn stage_cold_snapshot(&self, cutoff: i64) -> ColdStageOutcome {
        let path = self.snapshot_path();
        match assert_delta_journal_supported(&path) {
            Ok(()) => {}
            Err(StoreGuardError::ForwardFormat(refusal)) => {
                return ColdStageOutcome::Refused(refusal);
            }
            Err(StoreGuardError::Unreadable) => return ColdStageOutcome::Failed,
        }
        match load_snapshot_file(&path, self.config.snapshot_file_max_bytes, cutoff) {
            SnapshotFileLoad::Refused(refusal) => ColdStageOutcome::Refused(refusal),
            SnapshotFileLoad::Failed => ColdStageOutcome::Failed,
            SnapshotFileLoad::Absent => ColdStageOutcome::Empty,
            SnapshotFileLoad::Loaded(file) => {
                let mut order: Vec<String> = Vec::new();
                let mut map: HashMap<String, StoredResponseState> = HashMap::new();
                for (id, entry) in file.entries {
                    if map.insert(id.clone(), entry).is_some() {
                        order.retain(|existing| existing != &id);
                    }
                    order.push(id);
                }
                let mut journal_bytes = 0usize;
                let mut journal_records = 0usize;
                if !file.oversized && !file.digest.is_empty() {
                    let replay =
                        replay_matching_delta_journal(&path, &file.digest, file.raw_bytes.len());
                    if replay.applied {
                        for op in replay.ops {
                            match op {
                                DeltaJournalOp::Delete { id } => {
                                    if map.remove(&id).is_some() {
                                        order.retain(|existing| existing != &id);
                                    }
                                }
                                DeltaJournalOp::Put { id, state } => {
                                    if let Some(decoded) =
                                        decode_snapshot_entry(&id, &state, cutoff)
                                    {
                                        if map.insert(id.clone(), decoded).is_some() {
                                            order.retain(|existing| existing != &id);
                                        }
                                        order.push(id);
                                    }
                                }
                            }
                        }
                        journal_bytes = replay.bytes;
                        journal_records = replay.records;
                    }
                }
                let mut entries = Vec::with_capacity(order.len());
                let mut total_bytes = 0usize;
                for id in order {
                    if let Some(entry) = map.remove(&id) {
                        total_bytes = total_bytes.saturating_add(entry.size_bytes());
                        entries.push((id, entry));
                    }
                }
                let count = entries.len();
                ColdStageOutcome::Staged(StagedColdSnapshot {
                    entries,
                    total_bytes,
                    count,
                    version: file.version,
                    raw_bytes: file.raw_bytes,
                    digest: file.digest,
                    oversized: file.oversized,
                    journal_bytes,
                    journal_records,
                })
            }
        }
    }

    pub(crate) fn install_staged_cold_snapshot(&mut self, staged: StagedColdSnapshot) {
        let path = self.snapshot_path();
        for (id, entry) in staged.entries {
            self.admit_loaded_entry(id, entry);
        }
        if !staged.oversized && staged.version == SNAPSHOT_VERSION {
            self.base_identity =
                capture_snapshot_disk_identity(&path, &staged.raw_bytes, &staged.digest);
        }
        self.journal_bytes = staged.journal_bytes;
        self.journal_records = staged.journal_records;
        self.dirty_ids.clear();
        self.deleted_ids.clear();
        self.persisted_ids = self
            .states
            .iter()
            .filter(|(_, s)| !s.is_connection_owned())
            .map(|(id, _)| id.to_owned())
            .collect();
        self.last_compaction_at = self.now_ms();
        self.loaded = true;
        self.recover_orphaned_spills_best_effort();
    }

    /// Plan connection-scoped evictions without mutating `states` (`planConnectionScopeEvictions`).
    /// Never evicts durable entries; returns `None` if headroom cannot be satisfied.
    fn plan_connection_scope_evictions(
        &self,
        scope: ConnectionReplayScopeHandle,
        id: &str,
        mut count_to_free: isize,
        mut bytes_to_free: isize,
    ) -> Option<Vec<String>> {
        let mut evictions = Vec::new();
        let oldest = self
            .connection_scopes
            .oldest_entry_if_full(scope, id)
            .map(str::to_owned);
        if let Some(ref oldest_id) = oldest {
            let entry = self.states.get(oldest_id)?;
            if !matches!(
                entry,
                StoredResponseState::Resident(r)
                    if r.connection_owned && r.connection_scope == Some(scope)
            ) {
                return None;
            }
            evictions.push(oldest_id.clone());
            count_to_free -= 1;
            bytes_to_free -= entry.size_bytes() as isize;
        }
        if count_to_free <= 0 && bytes_to_free <= 0 {
            return Some(evictions);
        }
        for (other_id, entry) in self.states.iter() {
            if other_id == id || oldest.as_deref() == Some(other_id) || !entry.is_connection_owned()
            {
                continue;
            }
            evictions.push(other_id.to_owned());
            count_to_free -= 1;
            bytes_to_free -= entry.size_bytes() as isize;
            if count_to_free <= 0 && bytes_to_free <= 0 {
                return Some(evictions);
            }
        }
        None
    }

    pub(crate) fn admit_connection_scoped(
        &mut self,
        id: &str,
        candidate: ResidentResponseState,
        scope: ConnectionReplayScopeHandle,
    ) {
        let existing_bytes = match self.states.get(id) {
            None => 0usize,
            Some(StoredResponseState::Resident(r))
                if r.connection_owned && r.connection_scope == Some(scope) =>
            {
                r.size_bytes
            }
            Some(_) => return,
        };
        if candidate.size_bytes > self.config.max_stored_response_bytes {
            self.oversized_drops += 1;
            return;
        }
        let existing_present = self.states.get(id).is_some();

        let mut staged_to_install = None;
        let (cold_bytes, cold_count) = if !self.loaded && !self.is_memory_only() {
            let cutoff = self.now_ms().saturating_sub(self.config.response_ttl_ms);
            match self.stage_cold_snapshot(cutoff) {
                ColdStageOutcome::Refused(refusal) => {
                    self.format_refusal = Some(refusal);
                    (0, 0)
                }
                ColdStageOutcome::Failed => return,
                ColdStageOutcome::Empty => (0, 0),
                ColdStageOutcome::Staged(staged) => {
                    if staged.entries.iter().any(|(row_id, _)| row_id == id) {
                        return;
                    }
                    let stats = (staged.total_bytes, staged.count);
                    staged_to_install = Some(staged);
                    stats
                }
            }
        } else {
            (0, 0)
        };

        let headroom = self.config.max_stored_response_bytes as isize
            - self.stored_response_bytes as isize
            - cold_bytes as isize;
        let delta_bytes = candidate.size_bytes as isize - existing_bytes as isize;
        let bytes_to_free = delta_bytes - headroom;
        let count_to_free = (self.states.len() + cold_count + usize::from(!existing_present))
            as isize
            - self.config.max_stored_responses as isize;

        let Some(evictions) =
            self.plan_connection_scope_evictions(scope, id, count_to_free, bytes_to_free)
        else {
            return;
        };
        if let Some(staged) = staged_to_install {
            self.install_staged_cold_snapshot(staged);
        }
        for evicted_id in evictions {
            self.delete_entry(&evicted_id, false);
        }
        self.replace_map_entry(id, StoredResponseState::Resident(candidate));
        self.connection_scopes.note_entry(scope, id);
    }

    pub fn ensure_loaded(&mut self) -> bool {
        if self.loaded {
            return true;
        }
        if self.is_memory_only() {
            self.loaded = true;
            return true;
        }
        let cutoff = self.now_ms().saturating_sub(self.config.response_ttl_ms);
        match self.stage_cold_snapshot(cutoff) {
            ColdStageOutcome::Refused(refusal) => {
                self.format_refusal = Some(refusal);
                self.loaded = true;
                true
            }
            ColdStageOutcome::Failed => false,
            ColdStageOutcome::Empty => {
                self.loaded = true;
                self.last_compaction_at = self.now_ms();
                self.recover_orphaned_spills_best_effort();
                true
            }
            ColdStageOutcome::Staged(staged) => {
                self.install_staged_cold_snapshot(staged);
                self.prune_responses(self.now_ms());
                true
            }
        }
    }

    pub fn persist_incremental(&mut self) -> std::io::Result<bool> {
        self.persist_inner(false)
    }

    pub fn flush(&mut self) -> std::io::Result<bool> {
        self.persist_inner(true)
    }

    fn persist_inner(&mut self, force_compact: bool) -> std::io::Result<bool> {
        // Never overwrite an unloaded snapshot (e.g. idle shutdown or connection-scope-only traffic).
        if !self.loaded || !self.disk_state_writable() {
            return Ok(false);
        }
        let has_pending_work = !self.dirty_ids.is_empty()
            || !self.deleted_ids.is_empty()
            || self.journal_records > 0
            || self.journal_bytes > 0
            || !self.pending_spill_unlinks.is_empty();
        if !has_pending_work {
            return Ok(false);
        }

        let path = self.snapshot_path();
        let has_durable = self.states.iter().any(|(_, s)| !s.is_connection_owned());
        let now_ms = self.now_ms();
        if !force_compact
            && has_durable
            && let Some(base) = self.base_identity.clone()
            && base.size >= self.config.delta_thresholds.enable_from_bytes
            && base_snapshot_identity_still_intact(&path, &base)
        {
            let create_new = self.journal_records == 0 && self.journal_bytes == 0;
            let chunk = build_delta_journal_chunk(
                &self.dirty_ids,
                &self.deleted_ids,
                &self.persisted_ids,
                self.states.map(),
                self.config.snapshot_entry_max_bytes,
                create_new.then_some((base.digest.as_str(), base.size)),
            );
            let age_exceeded = self.journal_records > 0
                && now_ms.saturating_sub(self.last_compaction_at)
                    >= self.config.delta_thresholds.max_age_ms;
            if chunk.record_count == 0 && !age_exceeded {
                self.dirty_ids.clear();
                self.deleted_ids.clear();
                self.drain_pending_spill_unlinks();
                return Ok(true);
            }
            let next_bytes = self.journal_bytes.saturating_add(chunk.bytes.len());
            let next_records = self.journal_records.saturating_add(chunk.record_count);
            let byte_ceiling = self
                .config
                .delta_thresholds
                .compact_byte_threshold(base.size)
                .min(self.config.snapshot_total_max_bytes);
            if chunk.record_count > 0
                && next_bytes <= byte_ceiling
                && next_records <= self.config.delta_thresholds.max_records
                && !age_exceeded
            {
                if matches!(
                    append_delta_journal(&path, &chunk.bytes, create_new),
                    Ok(true)
                ) {
                    self.journal_bytes = next_bytes;
                    self.journal_records = next_records;
                    for id in chunk.put_ids {
                        self.persisted_ids.insert(id);
                    }
                    for id in chunk.del_ids {
                        self.persisted_ids.remove(&id);
                    }
                    self.dirty_ids.clear();
                    self.deleted_ids.clear();
                    self.drain_pending_spill_unlinks();
                    return Ok(true);
                }
                self.base_identity = None;
            }
        }

        let ordered: Vec<(&str, &StoredResponseState)> = self.states.iter().collect();
        let (payload, ids) = assemble_snapshot(
            &ordered,
            self.config.snapshot_total_max_bytes,
            self.config.snapshot_entry_max_bytes,
        );
        write_private_atomic(&path, &payload)?;
        unlink_delta_journal(&path);
        let digest = sha256_hex(&payload);
        self.base_identity = capture_snapshot_disk_identity(&path, &payload, &digest);
        self.journal_bytes = 0;
        self.journal_records = 0;
        self.last_compaction_at = now_ms;
        self.persisted_ids = ids.into_iter().collect();
        self.dirty_ids.clear();
        self.deleted_ids.clear();
        self.drain_pending_spill_unlinks();
        Ok(true)
    }
}

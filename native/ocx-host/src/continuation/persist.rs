use super::ContinuationStore;
use super::journal::{
    DeltaJournalOp, append_delta_journal, assert_delta_journal_supported,
    base_snapshot_identity_still_intact, build_delta_journal_chunk, capture_snapshot_disk_identity,
    replay_matching_delta_journal, unlink_delta_journal,
};
use super::private_fs::{sha256_hex, write_private_atomic};
use super::snapshot::{
    SNAPSHOT_VERSION, SnapshotFileLoad, StoredResponseState, assemble_snapshot,
    assert_json_store_file_supported, decode_snapshot_entry, load_snapshot_file,
};

impl ContinuationStore {
    pub fn ensure_loaded(&mut self) -> bool {
        if self.loaded {
            return true;
        }
        if self.is_memory_only() {
            self.loaded = true;
            return true;
        }
        let path = self.snapshot_path();
        if let Err(refusal) = assert_delta_journal_supported(&path) {
            self.format_refusal = Some(refusal);
            self.loaded = true;
            return true;
        }
        let cutoff = self.now_ms().saturating_sub(self.config.response_ttl_ms);
        match load_snapshot_file(&path, self.config.snapshot_file_max_bytes, cutoff) {
            SnapshotFileLoad::Refused(refusal) => {
                self.format_refusal = Some(refusal);
                self.loaded = true;
                true
            }
            SnapshotFileLoad::Failed => false,
            SnapshotFileLoad::Absent => {
                self.loaded = true;
                self.last_compaction_at = self.now_ms();
                self.recover_orphaned_spills_best_effort();
                true
            }
            SnapshotFileLoad::Loaded(file) => {
                for (id, entry) in file.entries {
                    self.admit_loaded_entry(id, entry);
                }
                if !file.oversized && file.version == SNAPSHOT_VERSION {
                    self.base_identity =
                        capture_snapshot_disk_identity(&path, &file.raw_bytes, &file.digest);
                }
                if !file.oversized && !file.digest.is_empty() {
                    let replay =
                        replay_matching_delta_journal(&path, &file.digest, file.raw_bytes.len());
                    if replay.applied {
                        for op in replay.ops {
                            match op {
                                DeltaJournalOp::Delete { id } => self.delete_entry(&id, false),
                                DeltaJournalOp::Put { id, state } => {
                                    if let Some(decoded) =
                                        decode_snapshot_entry(&id, &state, cutoff)
                                    {
                                        self.admit_loaded_entry(id, decoded);
                                    }
                                }
                            }
                        }
                        self.journal_bytes = replay.bytes;
                        self.journal_records = replay.records;
                    }
                }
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
        if self.is_memory_only() {
            return Ok(false);
        }
        let path = self.snapshot_path();
        if let Err(refusal) = assert_json_store_file_supported(
            "responses-state",
            &path,
            self.config.snapshot_file_max_bytes,
            SNAPSHOT_VERSION as u64,
        ) {
            self.format_refusal = Some(refusal);
            return Ok(false);
        }
        if let Err(refusal) = assert_delta_journal_supported(&path) {
            self.format_refusal = Some(refusal);
            return Ok(false);
        }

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
                if append_delta_journal(&path, &chunk.bytes, create_new)? {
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

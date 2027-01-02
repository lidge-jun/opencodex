//! Opt-in local Session Inspector store with strict 16/64/128 MiB caps,
//! legacy `.json` session loading, and 0-byte body copying when disabled.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::path::PathBuf;

use serde_json::Value;

use super::capture_pipeline::{apply_finalize_turn, build_captured_turn};
use super::codec::{
    derive_session_title, is_session_active, repair_turn_numbers_and_tree, summarize_session,
    summarize_turn, sync_session_metadata,
};
use super::memory_budget::{
    clear_safe_session_files, evict_one_for_total_budget, fit_all_session_caps, fit_captured_turn,
    is_safe_real_dir, measure_storage_bytes, read_private_file_bounded, remove_safe_session_file,
    trim_session_raw_bodies, trim_session_turn_cap, virtual_store_bytes, write_private_file,
};
use super::parser::{ParsePromptOptions, parse_prompt_payload};
use super::retained_size::{
    MAX_RAW_BODY_TURNS_PER_SESSION, expanded_retained_bytes, retained_session_bytes,
    safe_session_stem,
};
use super::snapshot_loader::{load_sessions_from_dir, persist_session_file};
use super::{
    CapturedTurn, PromptBlock, SessionDetailResponse, SessionInspectorSettings,
    SessionInspectorSettingsState, SessionSummary, StoredSession, normalize_settings,
};

pub use super::capture_pipeline::{CaptureTurnBytesInput, FinalizeTurnInput};
pub use super::memory_budget::{
    MAX_SESSION_BYTES, MAX_TOTAL_BYTES, MAX_TURN_BYTES, MemoryLimits, StoreMemoryUsage,
};

/// Self-contained Session Inspector store bound to a config directory (`$OPENCODEX_HOME`).
pub struct SessionInspectorStore {
    config_dir: PathBuf,
    settings: SessionInspectorSettings,
    env_forced: bool,
    memory_limits: MemoryLimits,
    sessions: BTreeMap<String, StoredSession>,
    pending_by_request_id: HashMap<String, String>,
    turn_session_index: HashMap<String, String>,
    sessions_loaded: bool,
}

impl SessionInspectorStore {
    /// Construct a store with default OFF settings and ZERO disk I/O.
    pub fn new(config_dir: impl Into<PathBuf>, env_forced: bool) -> Self {
        Self {
            config_dir: config_dir.into(),
            settings: SessionInspectorSettings::default(),
            env_forced,
            memory_limits: MemoryLimits::default(),
            sessions: BTreeMap::new(),
            pending_by_request_id: HashMap::new(),
            turn_session_index: HashMap::new(),
            sessions_loaded: false,
        }
    }

    pub fn with_memory_limits(mut self, limits: MemoryLimits) -> Self {
        self.memory_limits = limits;
        self
    }

    pub fn set_memory_limits(&mut self, limits: MemoryLimits) {
        self.memory_limits = limits;
    }

    /// O(1) cached enable check with zero disk I/O.
    pub fn is_enabled(&self) -> bool {
        self.env_forced || self.settings.enabled
    }

    pub fn settings(&self) -> &SessionInspectorSettings {
        &self.settings
    }

    pub fn inspector_dir(&self) -> PathBuf {
        self.config_dir.join("session-inspector")
    }

    pub fn sessions_dir(&self) -> PathBuf {
        self.inspector_dir().join("sessions")
    }

    pub fn settings_path(&self) -> PathBuf {
        self.inspector_dir().join("settings.json")
    }

    pub fn session_json_path(&self, session_id: &str) -> PathBuf {
        self.sessions_dir()
            .join(format!("{}.json", safe_session_stem(session_id)))
    }

    pub fn load_settings(&mut self) {
        if !is_safe_real_dir(&self.inspector_dir()) {
            return;
        }
        let path = self.settings_path();
        if let Ok(raw) = read_private_file_bounded(&path, 64 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&raw)
        {
            self.settings = normalize_settings(Some(&val), &SessionInspectorSettings::default());
        }
    }

    /// Record a request payload from borrowed bytes.
    /// When disabled: returns `false` immediately with **0-byte body copying** and 0 disk I/O.
    pub fn capture_turn_bytes(&mut self, input: &CaptureTurnBytesInput<'_>) -> bool {
        if !self.is_enabled() {
            return false;
        }
        if input.body.len() > self.memory_limits.max_turn_bytes {
            return false;
        }
        self.load_from_disk_if_needed();

        let parsed_val: Value = match serde_json::from_slice(input.body) {
            Ok(v) => v,
            Err(_) => serde_json::json!({ "raw": String::from_utf8_lossy(input.body) }),
        };
        if expanded_retained_bytes(&parsed_val, self.memory_limits.max_turn_bytes)
            > self.memory_limits.max_turn_bytes
        {
            return false;
        }

        let parsed = parse_prompt_payload(
            &parsed_val,
            &ParsePromptOptions {
                wire_format_hint: input.wire_format_hint,
                model_id: Some(input.model),
                headers: input.headers,
                redact_secrets: self.settings.redact_secrets,
            },
        );

        let existing_sid = self.pending_by_request_id.get(input.request_id).cloned();
        if let Some(ref sid) = existing_sid
            && let Some(prev_sess) = self.sessions.get(sid)
            && let Some(old_turn) = prev_sess.turns.iter().find(|t| t.id == input.request_id)
            && old_turn.payload_source == "outbound"
            && input.payload_source == "inbound-fallback"
        {
            return false;
        }

        let session_id = input
            .conversation_id
            .map(|c| c.trim().chars().take(64).collect::<String>())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                parsed
                    .request_metadata
                    .get("conversationDigest")
                    .and_then(Value::as_str)
                    .map(|d| format!("conv-{d}"))
            })
            .or_else(|| existing_sid.clone())
            .unwrap_or_else(|| format!("anon-{}", input.request_id));

        let mut target_draft =
            self.sessions
                .get(&session_id)
                .cloned()
                .unwrap_or_else(|| StoredSession {
                    id: session_id.clone(),
                    conversation_id: input.conversation_id.map(str::to_owned),
                    parent_session_id: None,
                    subagent_thread_id: None,
                    title: String::new(),
                    client: input.client.map(str::to_owned),
                    started_at: input.now_ms,
                    last_activity_at: input.now_ms,
                    turns: Vec::new(),
                    lineage_resolved: Some(true),
                });

        let replace_idx = target_draft
            .turns
            .iter()
            .position(|t| t.id == input.request_id);
        let mut turn = build_captured_turn(
            input,
            parsed,
            &parsed_val,
            &target_draft,
            replace_idx,
            self.settings.redact_secrets,
        );

        if !fit_captured_turn(&mut turn, self.memory_limits.max_turn_bytes) {
            return false;
        }
        let protected = HashSet::from([turn.id.clone()]);
        if let Some(idx) = replace_idx {
            target_draft.turns[idx] = turn;
            if idx + 1 < target_draft.turns.len() {
                repair_turn_numbers_and_tree(&mut target_draft.turns);
            }
        } else {
            target_draft.turns.push(turn);
        }
        trim_session_turn_cap(
            &mut target_draft,
            self.settings.max_turns_per_session,
            &protected,
        );
        trim_session_raw_bodies(&mut target_draft, MAX_RAW_BODY_TURNS_PER_SESSION);
        target_draft.last_activity_at = input.now_ms;
        if let Some(c) = input.client
            && target_draft.client.is_none()
        {
            target_draft.client = Some(c.to_owned());
        }
        target_draft.title = derive_session_title(&target_draft.turns, &target_draft.id);

        // If relocating an in-flight turn from another session (e.g., anon -> conv), remove the
        // old copy atomically in the same admission plan so no stranded duplicate stays in_flight.
        let mut drafts = vec![target_draft];
        if let Some(ref prev_sid) = existing_sid
            && prev_sid != &session_id
            && let Some(mut source_draft) = self.sessions.get(prev_sid).cloned()
        {
            source_draft.turns.retain(|t| t.id != input.request_id);
            if !source_draft.turns.is_empty() {
                sync_session_metadata(&mut source_draft, true);
            }
            drafts.push(source_draft);
        }

        let admitted = self.admit_session_drafts(drafts, &protected);
        if admitted && self.settings.persist_to_disk {
            if let Some(sess) = self.sessions.get(&session_id).cloned() {
                let _ = self.persist_session(&sess);
            }
            if let Some(ref prev_sid) = existing_sid
                && prev_sid != &session_id
            {
                if let Some(prev) = self.sessions.get(prev_sid).cloned() {
                    let _ = self.persist_session(&prev);
                } else {
                    let dir = self.sessions_dir();
                    let _ = remove_safe_session_file(&dir, &self.session_json_path(prev_sid));
                }
            }
        }
        admitted
    }

    pub fn finalize_turn(&mut self, input: FinalizeTurnInput) -> bool {
        if !self.is_enabled() {
            return false;
        }
        let request_id = input.request_id.clone();
        let Some(session_id) = self.pending_by_request_id.get(&request_id).cloned() else {
            return false;
        };
        let Some(mut draft) = self.sessions.get(&session_id).cloned() else {
            return false;
        };
        if !apply_finalize_turn(&mut draft, input) {
            return false;
        }
        let protected = HashSet::from([request_id.clone()]);
        let admitted = self.admit_session_drafts(vec![draft], &protected);
        if !admitted
            && let Some(existing) = self.sessions.get_mut(&session_id)
            && let Some(existing_turn) = existing.turns.iter_mut().find(|t| t.id == request_id)
        {
            existing_turn.in_flight = false;
        }
        self.pending_by_request_id.remove(&request_id);
        if self.settings.persist_to_disk
            && let Some(sess) = self.sessions.get(&session_id).cloned()
        {
            let _ = self.persist_session(&sess);
        }
        admitted
    }

    pub fn attach_turn_response(
        &mut self,
        turn_id: &str,
        response_blocks: Vec<PromptBlock>,
        upstream_response_id: Option<String>,
        now_ms: i64,
    ) -> bool {
        if !self.is_enabled() || (response_blocks.is_empty() && upstream_response_id.is_none()) {
            return false;
        }
        self.load_from_disk_if_needed();
        let session_id = self
            .turn_session_index
            .get(turn_id)
            .or_else(|| self.pending_by_request_id.get(turn_id))
            .cloned()
            .or_else(|| {
                self.sessions
                    .values()
                    .find(|s| s.turns.iter().any(|t| t.id == turn_id))
                    .map(|s| s.id.clone())
            });
        let Some(session_id) = session_id else {
            return false;
        };
        let Some(session) = self.sessions.get(&session_id).cloned() else {
            return false;
        };
        let Some(turn_idx) = session.turns.iter().position(|t| t.id == turn_id) else {
            return false;
        };
        let base_turn = &session.turns[turn_idx];

        let mut full_turn = base_turn.clone();
        if let Some(ref uid) = upstream_response_id {
            full_turn.upstream_response_id = Some(uid.clone());
        }
        let has_response_blocks = !response_blocks.is_empty();
        if has_response_blocks {
            full_turn.response_blocks = Some(response_blocks);
            full_turn.response_capture_omitted = None;
        }
        let mut candidates = vec![full_turn];
        if has_response_blocks && base_turn.response_blocks.as_ref().is_none_or(Vec::is_empty) {
            let mut omitted_turn = base_turn.clone();
            if let Some(uid) = upstream_response_id {
                omitted_turn.upstream_response_id = Some(uid);
            }
            omitted_turn.response_capture_omitted = Some(true);
            candidates.push(omitted_turn);
        }

        let protected = HashSet::from([turn_id.to_owned()]);
        for mut candidate in candidates {
            if !fit_captured_turn(&mut candidate, self.memory_limits.max_turn_bytes) {
                continue;
            }
            let mut draft = session.clone();
            draft.turns[turn_idx] = candidate;
            draft.last_activity_at = draft.last_activity_at.max(now_ms);
            if self.admit_session_drafts(vec![draft], &protected) {
                if self.settings.persist_to_disk
                    && let Some(sess) = self.sessions.get(&session_id).cloned()
                {
                    let _ = self.persist_session(&sess);
                }
                return true;
            }
        }
        false
    }

    pub fn update_settings(&mut self, patch: &Value, now_ms: i64) -> SessionInspectorSettingsState {
        self.load_from_disk_if_needed();
        let next = normalize_settings(Some(patch), &self.settings);
        let disabling = !next.enabled && !self.env_forced;
        self.settings = next;
        if disabling {
            for session in self.sessions.values_mut() {
                for turn in &mut session.turns {
                    turn.in_flight = false;
                }
            }
            self.pending_by_request_id.clear();
        }
        if let Ok(encoded) = serde_json::to_vec(&self.settings) {
            let _ = write_private_file(&self.inspector_dir(), &self.settings_path(), &encoded);
        }
        let empty_protected = HashSet::new();
        for sess in self.sessions.values_mut() {
            trim_session_turn_cap(sess, self.settings.max_turns_per_session, &empty_protected);
        }
        self.sessions.retain(|_, s| !s.turns.is_empty());
        self.enforce_session_count_cap(&empty_protected);
        self.rebuild_indices();
        self.settings_state(now_ms)
    }

    pub fn settings_state(&mut self, now_ms: i64) -> SessionInspectorSettingsState {
        self.load_from_disk_if_needed();
        let active_session_count = self
            .sessions
            .values()
            .filter(|s| is_session_active(s, now_ms))
            .count();
        SessionInspectorSettingsState {
            settings: self.settings.clone(),
            effective_enabled: self.is_enabled(),
            env_forced: self.env_forced,
            session_count: self.sessions.len(),
            active_session_count,
            storage_bytes: measure_storage_bytes(&self.sessions_dir()),
        }
    }

    pub fn list_sessions(
        &mut self,
        query: Option<&str>,
        active_only: bool,
        now_ms: i64,
    ) -> Vec<SessionSummary> {
        self.load_from_disk_if_needed();
        let q = query
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let mut list: Vec<SessionSummary> = self
            .sessions
            .values()
            .map(|s| summarize_session(s, now_ms))
            .filter(|s| !active_only || s.active)
            .filter(|s| {
                q.is_empty()
                    || s.title.to_ascii_lowercase().contains(&q)
                    || s.id.to_ascii_lowercase().contains(&q)
                    || s.client
                        .as_deref()
                        .is_some_and(|c| c.to_ascii_lowercase().contains(&q))
                    || s.models.iter().any(|m| m.to_ascii_lowercase().contains(&q))
                    || s.providers
                        .iter()
                        .any(|p| p.to_ascii_lowercase().contains(&q))
            })
            .collect();
        list.sort_by(|a, b| {
            b.in_flight_count
                .cmp(&a.in_flight_count)
                .then_with(|| b.last_activity_at.cmp(&a.last_activity_at))
        });
        list
    }

    pub fn get_session_detail(
        &mut self,
        session_id: &str,
        requested_turn_id: Option<&str>,
        now_ms: i64,
    ) -> Option<SessionDetailResponse> {
        self.load_from_disk_if_needed();
        let session = self.find_session(session_id)?;
        let selected_turn = requested_turn_id
            .and_then(|tid| session.turns.iter().find(|t| t.id == tid))
            .or_else(|| session.turns.last())
            .cloned();
        Some(SessionDetailResponse {
            summary: summarize_session(session, now_ms),
            turns: session.turns.iter().map(summarize_turn).collect(),
            selected_turn,
        })
    }

    pub fn get_session_turn(&mut self, session_id: &str, turn_id: &str) -> Option<CapturedTurn> {
        self.load_from_disk_if_needed();
        self.find_session(session_id)?
            .turns
            .iter()
            .find(|t| t.id == turn_id)
            .cloned()
    }

    pub fn delete_session(&mut self, session_id: &str) -> bool {
        self.load_from_disk_if_needed();
        let removed_mem = self.sessions.remove(session_id).is_some();
        self.rebuild_indices();
        let dir = self.sessions_dir();
        let removed_disk = remove_safe_session_file(&dir, &self.session_json_path(session_id));
        removed_mem || removed_disk
    }

    pub fn clear_sessions(&mut self) -> usize {
        let count = self.sessions.len();
        self.sessions.clear();
        self.pending_by_request_id.clear();
        self.turn_session_index.clear();
        self.sessions_loaded = true;
        clear_safe_session_files(&self.sessions_dir());
        count
    }

    pub fn memory_usage(&self) -> StoreMemoryUsage {
        let mut session_bytes = BTreeMap::new();
        let mut total = 32usize.saturating_add(self.sessions.len().saturating_mul(8));
        for (id, sess) in &self.sessions {
            let sz = retained_session_bytes(sess, usize::MAX / 2);
            session_bytes.insert(id.clone(), sz);
            total = total.saturating_add(sz);
        }
        StoreMemoryUsage {
            total_bytes: total,
            session_bytes,
        }
    }

    /// Lazily load legacy `.json` and V2 `.json` session records from disk, enforcing
    /// per-turn (16 MiB), per-session (64 MiB), and total (128 MiB) caps.
    pub fn load_from_disk_if_needed(&mut self) {
        if self.sessions_loaded {
            return;
        }
        self.sessions_loaded = true;
        let initial_total = self.memory_usage().total_bytes;
        let dir = self.sessions_dir();
        load_sessions_from_dir(
            &dir,
            self.settings.max_sessions,
            self.settings.max_disk_mb,
            self.memory_limits,
            &mut self.sessions,
            initial_total,
        );
        self.rebuild_indices();
    }

    fn find_session(&self, session_id: &str) -> Option<&StoredSession> {
        self.sessions.get(session_id).or_else(|| {
            self.sessions
                .values()
                .find(|s| s.conversation_id.as_deref() == Some(session_id))
        })
    }

    fn admit_session_drafts(
        &mut self,
        drafts: Vec<StoredSession>,
        protected_ids: &HashSet<String>,
    ) -> bool {
        let mut virtual_sessions = self.sessions.clone();
        let mut protected_sessions = HashSet::new();
        for draft in drafts {
            if draft.turns.is_empty() {
                virtual_sessions.remove(&draft.id);
            } else {
                protected_sessions.insert(draft.id.clone());
                virtual_sessions.insert(draft.id.clone(), draft);
            }
        }
        if !fit_all_session_caps(&mut virtual_sessions, self.memory_limits, protected_ids) {
            return false;
        }
        while virtual_store_bytes(&virtual_sessions, self.memory_limits.max_total_bytes)
            > self.memory_limits.max_total_bytes
        {
            if !evict_one_for_total_budget(&mut virtual_sessions, protected_ids)
                || !fit_all_session_caps(&mut virtual_sessions, self.memory_limits, protected_ids)
            {
                return false;
            }
        }
        self.sessions = virtual_sessions;
        self.enforce_session_count_cap(&protected_sessions);
        self.rebuild_indices();
        true
    }

    fn enforce_session_count_cap(&mut self, protected_sessions: &HashSet<String>) {
        while self.sessions.len() > self.settings.max_sessions {
            let victim = self
                .sessions
                .values()
                .filter(|s| {
                    !protected_sessions.contains(&s.id) && !s.turns.iter().any(|t| t.in_flight)
                })
                .min_by_key(|s| s.last_activity_at)
                .map(|s| s.id.clone());
            let Some(id) = victim else { break };
            self.sessions.remove(&id);
        }
    }

    fn rebuild_indices(&mut self) {
        self.pending_by_request_id.clear();
        self.turn_session_index.clear();
        for session in self.sessions.values() {
            for turn in &session.turns {
                self.turn_session_index
                    .insert(turn.id.clone(), session.id.clone());
                if turn.in_flight {
                    self.pending_by_request_id
                        .insert(turn.id.clone(), session.id.clone());
                }
            }
        }
    }

    fn persist_session(&self, session: &StoredSession) -> io::Result<()> {
        persist_session_file(
            &self.inspector_dir(),
            &self.session_json_path(&session.id),
            session,
        )
    }
}

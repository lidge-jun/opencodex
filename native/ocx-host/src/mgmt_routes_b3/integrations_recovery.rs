//! P13-29 Crash Recovery & TS `journal.jsonl` / `records.json` Interoperability.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use hyper::{Response, StatusCode};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};
use tokio_util::sync::CancellationToken;

use crate::state::now_iso8601_utc;
use crate::worker_client::{WorkerExecutor, WorkerOp};

use super::integrations_journal::{
    FourStepError, HostIntentStep, IntegrationJournalCoordinator, JOURNAL_FILENAME,
    RECORDS_FILENAME, RecoveryAction, TsJournalEntry, TsJournalTombstone,
};
use super::safe_io::{
    MAX_PASSIVE_READ_BYTES, append_host_journal_line, is_valid_op_id, read_bounded_contained_file,
    sanitize_public_error,
};

impl IntegrationJournalCoordinator {
    /// Crash recovery across every step boundary (1->2->3->4) without blind-retrying
    /// uncertain or interrupted mutations. Uses read-only `client.prepare` inspection.
    pub async fn recover_interrupted_intents(
        &self,
        worker: &dyn WorkerExecutor,
        port: u16,
        home: Option<&str>,
        env: Option<&HashMap<String, String>>,
        store_root: &Path,
        cancel: CancellationToken,
    ) -> Result<Vec<RecoveryAction>, FourStepError> {
        let intents = self.list_intents()?;
        let target_store = store_root.to_string_lossy();
        let ts_rows = self.try_list_ts_journal_operations(None, usize::MAX, Some(store_root))?;
        let mut actions = Vec::new();

        for mut intent in intents {
            if let Some(ref intent_store) = intent.store_root
                && intent_store != target_store.as_ref()
            {
                continue;
            }
            match intent.step {
                HostIntentStep::Step4Completed | HostIntentStep::Aborted => continue,
                HostIntentStep::Step3WorkerApplied => {
                    // Worker already returned success; finalize host completion idempotently.
                    let prior = intent.step;
                    intent.step = HostIntentStep::Step4Completed;
                    intent.updated_at = now_iso8601_utc();
                    self.persist_intent(&intent)?;
                    actions.push(RecoveryAction {
                        intent_id: intent.intent_id,
                        client_id: intent.client_id,
                        prior_step: prior,
                        resolved_step: HostIntentStep::Step4Completed,
                        detail: "finalized host completion after Step 3 worker apply".to_owned(),
                    });
                }
                HostIntentStep::Step1Prepared
                | HostIntentStep::Step2IntentCommitted
                | HostIntentStep::Uncertain => {
                    // Inspect via read-only `client.prepare` + TS journal (NEVER blind-retry apply).
                    let prior = intent.step;
                    let found_in_journal = intent
                        .worker_op_id
                        .as_deref()
                        .is_some_and(|op_id| ts_rows.iter().any(|row| row.op_id == op_id));
                    if found_in_journal {
                        intent.step = HostIntentStep::Step4Completed;
                        intent.updated_at = now_iso8601_utc();
                        self.persist_intent(&intent)?;
                        actions.push(RecoveryAction {
                            intent_id: intent.intent_id,
                            client_id: intent.client_id,
                            prior_step: prior,
                            resolved_step: HostIntentStep::Step4Completed,
                            detail: "confirmed committed operation in TS journal".to_owned(),
                        });
                        continue;
                    }
                    let mut probe_map = serde_json::Map::new();
                    probe_map.insert("mode".to_owned(), Value::String("integration".to_owned()));
                    probe_map.insert(
                        "clientId".to_owned(),
                        Value::String(intent.client_id.clone()),
                    );
                    probe_map.insert(
                        "operation".to_owned(),
                        Value::String(intent.operation.clone()),
                    );
                    probe_map.insert("port".to_owned(), Value::from(port));
                    probe_map.insert("models".to_owned(), Value::Array(Vec::new()));
                    probe_map.insert(
                        "storeRoot".to_owned(),
                        Value::String(store_root.to_string_lossy().into_owned()),
                    );
                    if let Some(op_id) = &intent.requested_op_id {
                        probe_map.insert("opId".to_owned(), Value::String(op_id.clone()));
                    }
                    if let Some(h) = home {
                        probe_map.insert("home".to_owned(), Value::String(h.to_owned()));
                    }
                    if let Some(e) = env {
                        let env_obj = e
                            .iter()
                            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                            .collect();
                        probe_map.insert("env".to_owned(), Value::Object(env_obj));
                    }
                    let probe_params = Value::Object(probe_map);
                    let probe = worker
                        .call(WorkerOp::ClientPrepare, probe_params, None, cancel.clone())
                        .await;
                    let (resolved, detail) = match probe {
                        Ok(ok) => {
                            let cur_existed = ok
                                .result
                                .pointer("/preImage/existed")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let cur_sha = ok
                                .result
                                .pointer("/preImage/sha256")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                            if cur_existed == intent.backup_snapshot.existed
                                && cur_sha == intent.backup_snapshot.pre_image_sha256
                            {
                                (
                                    HostIntentStep::Aborted,
                                    "target pre-image unchanged; aborted interrupted intent safely"
                                        .to_owned(),
                                )
                            } else {
                                (
                                    HostIntentStep::Step4Completed,
                                    "target state diverged from pre-image; settled without blind retry"
                                        .to_owned(),
                                )
                            }
                        }
                        Err(e) => (
                            HostIntentStep::Uncertain,
                            format!(
                                "inspection unavailable ({}); kept uncertain without blind retry",
                                sanitize_public_error(e.message())
                            ),
                        ),
                    };
                    intent.step = resolved;
                    intent.updated_at = now_iso8601_utc();
                    intent.error_summary = Some(detail.clone());
                    self.persist_intent(&intent)?;
                    actions.push(RecoveryAction {
                        intent_id: intent.intent_id,
                        client_id: intent.client_id,
                        prior_step: prior,
                        resolved_step: resolved,
                        detail,
                    });
                }
            }
        }
        Ok(actions)
    }

    /// Read TS-compatible `<storeRoot>/journal.jsonl`, tolerating torn final lines
    /// and filtering out tombstoned operations, newest-first. Returns `Err` on I/O or
    /// symlink refusal so callers fail closed rather than treating unreadable logs as empty.
    pub fn try_list_ts_journal_operations(
        &self,
        client_id: Option<&str>,
        limit: usize,
        store_root: Option<&Path>,
    ) -> Result<Vec<TsJournalEntry>, FourStepError> {
        let root = store_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.integrations_dir());
        let raw_bytes =
            match read_bounded_contained_file(&root, &[JOURNAL_FILENAME], MAX_PASSIVE_READ_BYTES) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
                Err(e) => return Err(FourStepError::HostIo(sanitize_public_error(&e.to_string()))),
            };
        let raw = String::from_utf8_lossy(&raw_bytes);
        let mut entries = Vec::new();
        let mut tombstones = HashSet::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(entry) = serde_json::from_str::<TsJournalEntry>(trimmed) {
                entries.push(entry);
            } else if let Ok(tomb) = serde_json::from_str::<TsJournalTombstone>(trimmed) {
                tombstones.insert(tomb.tombstone);
            }
        }
        entries.reverse();
        Ok(entries
            .into_iter()
            .filter(|e| !tombstones.contains(&e.op_id))
            .filter(|e| client_id.is_none_or(|c| e.client_id == c))
            .take(limit)
            .collect())
    }

    pub fn list_ts_journal_operations(
        &self,
        client_id: Option<&str>,
        limit: usize,
        store_root: Option<&Path>,
    ) -> Vec<TsJournalEntry> {
        self.try_list_ts_journal_operations(client_id, limit, store_root)
            .unwrap_or_default()
    }

    /// Append a TS-compatible `JournalTombstone` line to `<storeRoot>/journal.jsonl`.
    pub fn retire_ts_journal_operation(
        &self,
        op_id: &str,
        principal: &str,
        store_root: Option<&Path>,
    ) -> Result<(), FourStepError> {
        if !is_valid_op_id(op_id) {
            return Err(FourStepError::InvalidInput("invalid opId".to_owned()));
        }
        let root = store_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.integrations_dir());
        let tombstone = TsJournalTombstone {
            tombstone: op_id.to_owned(),
            at: now_iso8601_utc(),
            by: sanitize_public_error(principal),
        };
        let serialized =
            serde_json::to_string(&tombstone).map_err(|e| FourStepError::HostIo(e.to_string()))?;
        append_host_journal_line(&root, &[JOURNAL_FILENAME], &serialized)
            .map_err(|e| FourStepError::HostIo(sanitize_public_error(&e.to_string())))?;
        Ok(())
    }

    /// Read TS `<storeRoot>/records.json` passively (no writes).
    pub fn read_ts_ownership_records(&self, store_root: Option<&Path>) -> Value {
        let root = store_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.integrations_dir());
        match read_bounded_contained_file(&root, &[RECORDS_FILENAME], MAX_PASSIVE_READ_BYTES) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({})),
            Err(_) => json!({}),
        }
    }
}

pub(super) fn four_step_error_response(client_id: &str, err: &FourStepError) -> Response<RespBody> {
    match err {
        FourStepError::InvalidInput(msg) => json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "clientId": client_id, "error": sanitize_public_error(msg) }),
        ),
        FourStepError::Refused {
            code,
            message,
            details,
        } => json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "clientId": client_id,
                "code": code,
                "error": sanitize_public_error(message),
                "details": details,
            }),
        ),
        FourStepError::Conflict { message, details } => json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "clientId": client_id,
                "code": "concurrent_edit_conflict",
                "error": sanitize_public_error(message),
                "retryable": true,
                "details": details,
            }),
        ),
        FourStepError::Uncertain {
            intent_id,
            message,
            details,
        } => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({
                "ok": false,
                "clientId": client_id,
                "code": "uncertain_write",
                "intentId": intent_id,
                "error": sanitize_public_error(message),
                "retryable": false,
                "requiresStatusInspection": true,
                "details": details,
            }),
        ),
        FourStepError::SimulatedCrash {
            boundary,
            intent_id,
        } => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({
                "ok": false,
                "clientId": client_id,
                "code": "simulated_crash",
                "boundary": format!("{boundary:?}"),
                "intentId": intent_id,
            }),
        ),
        FourStepError::HostIo(msg) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "ok": false, "clientId": client_id, "error": sanitize_public_error(msg) }),
        ),
    }
}

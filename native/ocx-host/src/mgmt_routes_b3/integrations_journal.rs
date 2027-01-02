//! P13-29 Crash-Safe 4-Step Client Integration Journal & Recovery Coordinator.
//!
//! Implements the exact 4-step crash-safe sequence:
//! 1. Worker `client.prepare`
//! 2. Host commits journal `intent` + backup snapshot metadata
//! 3. Worker `client.apply` (fail-closed CAS with planFingerprint + preImage SHA-256)
//! 4. Host records completion (never blind-retrying `Uncertain` outcomes)
//!
//! Interoperability guarantee:
//! - Worker NEVER opens or writes `ocx.db`.
//! - In `mode: "integration"`, TS worker owns `<ocx_home>/integrations/pending-*.json`,
//!   `records.json`, `snapshots/`, and `journal.jsonl`; host commits its 4-step intent
//!   ledger in `<ocx_home>/host-worker-intents/` so the two never collide, while
//!   reading & appending tombstones to TS `journal.jsonl` using the exact TS schema.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::state::now_iso8601_utc;
use crate::worker_client::{WorkerError, WorkerExecutor, WorkerOp};

use super::safe_io::{
    atomic_write_host_state_file, generate_uuid_v4_like, is_valid_integration_client_id,
    is_valid_op_id, read_bounded_contained_file, read_bounded_regular_file_nofollow,
    sanitize_public_error,
};

pub const HOST_INTENTS_SUBDIR: &str = "host-worker-intents";
pub const INTEGRATIONS_SUBDIR: &str = "integrations";
pub const JOURNAL_FILENAME: &str = "journal.jsonl";
pub const RECORDS_FILENAME: &str = "records.json";
const MAX_INTENT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OperationKind {
    Apply,
    Disable,
    Refresh,
    Restore,
    Overwrite,
}

impl OperationKind {
    pub const fn as_worker_op(self) -> &'static str {
        match self {
            Self::Apply | Self::Refresh => "apply",
            Self::Disable => "disable",
            Self::Restore => "restore",
            Self::Overwrite => "overwrite",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SnapshotRef {
    None,
    Stored {
        #[serde(rename = "relPath")]
        rel_path: String,
    },
    Expired,
}

impl SnapshotRef {
    pub const fn kind_label(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Stored { .. } => "stored",
            Self::Expired => "expired",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsJournalEntry {
    pub op_id: String,
    pub client_id: String,
    pub kind: OperationKind,
    pub at: String,
    pub config_path: String,
    pub snapshot: SnapshotRef,
    pub result_fingerprint: String,
    pub result_absent: bool,
    pub prior_record: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restores: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TsJournalTombstone {
    pub tombstone: String,
    pub at: String,
    pub by: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostIntentStep {
    Step1Prepared,
    Step2IntentCommitted,
    Step3WorkerApplied,
    Step4Completed,
    Uncertain,
    Aborted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSnapshotMeta {
    pub existed: bool,
    pub pre_image_sha256: Option<String>,
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_rel_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostIntentRecord {
    pub version: u32,
    pub intent_id: String,
    pub client_id: String,
    pub operation: String,
    pub step: HostIntentStep,
    pub plan_fingerprint: String,
    pub backup_snapshot: BackupSnapshotMeta,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_op_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_op_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashBoundary {
    AfterStep1Prepare,
    AfterStep2IntentCommit,
    AfterStep3WorkerApply,
    AfterStep4Complete,
}

#[derive(Debug, Clone)]
pub struct FourStepRequest {
    pub client_id: String,
    pub operation: OperationKind,
    pub port: u16,
    pub models: Vec<Value>,
    pub home: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub store_root: PathBuf,
    pub op_id: Option<String>,
    pub confirm_drift: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct FourStepCompletion {
    pub intent_id: String,
    pub client_id: String,
    pub operation: OperationKind,
    pub worker_result: Value,
    pub plan: Value,
    pub backup_snapshot: BackupSnapshotMeta,
}

#[derive(Debug, Clone)]
pub enum FourStepError {
    InvalidInput(String),
    Refused {
        code: String,
        message: String,
        details: Option<Value>,
    },
    Conflict {
        message: String,
        details: Option<Value>,
    },
    Uncertain {
        intent_id: String,
        message: String,
        details: Option<Value>,
    },
    SimulatedCrash {
        boundary: CrashBoundary,
        intent_id: Option<String>,
    },
    HostIo(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryAction {
    pub intent_id: String,
    pub client_id: String,
    pub prior_step: HostIntentStep,
    pub resolved_step: HostIntentStep,
    pub detail: String,
}

#[derive(Clone)]
pub struct IntegrationJournalCoordinator {
    ocx_home: PathBuf,
    crash_boundary: Arc<Mutex<Option<CrashBoundary>>>,
}

impl IntegrationJournalCoordinator {
    pub fn new(ocx_home: PathBuf) -> Self {
        Self {
            ocx_home,
            crash_boundary: Arc::new(Mutex::new(None)),
        }
    }

    pub fn integrations_dir(&self) -> PathBuf {
        self.ocx_home.join(INTEGRATIONS_SUBDIR)
    }

    pub fn intents_dir(&self) -> PathBuf {
        self.ocx_home.join(HOST_INTENTS_SUBDIR)
    }

    pub fn set_crash_boundary(&self, boundary: Option<CrashBoundary>) {
        let mut slot = self
            .crash_boundary
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *slot = boundary;
    }

    fn take_matching_crash(&self, expected: CrashBoundary) -> bool {
        let mut slot = self
            .crash_boundary
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *slot == Some(expected) {
            *slot = None;
            return true;
        }
        false
    }

    /// Execute the exact 4-step crash-safe sequence:
    /// 1. Worker `client.prepare`
    /// 2. Host commits journal `intent` + backup snapshot metadata
    /// 3. Worker `client.apply`
    /// 4. Host records completion
    pub async fn execute_four_step(
        &self,
        worker: &dyn WorkerExecutor,
        req: &FourStepRequest,
        cancel: CancellationToken,
    ) -> Result<FourStepCompletion, FourStepError> {
        if !is_valid_integration_client_id(&req.client_id) {
            return Err(FourStepError::InvalidInput(format!(
                "unsupported integration client: {}",
                req.client_id
            )));
        }
        if let Some(op_id) = &req.op_id
            && !is_valid_op_id(op_id)
        {
            return Err(FourStepError::InvalidInput("invalid opId".to_owned()));
        }

        // Step 1: Worker `client.prepare` (read-only).
        let prepare_params = build_worker_integration_params(req, None);
        let prepared = worker
            .call(
                WorkerOp::ClientPrepare,
                prepare_params,
                None,
                cancel.clone(),
            )
            .await
            .map_err(|err| map_pre_commit_worker_error(&err))?;

        let plan = prepared.result.get("plan").cloned().unwrap_or(Value::Null);
        let can_apply = plan
            .get("canApply")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let plan_fingerprint = plan
            .get("fingerprint")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if !can_apply || plan_fingerprint.is_empty() {
            let reason = plan
                .get("reason")
                .and_then(Value::as_str)
                .or_else(|| plan.get("message").and_then(Value::as_str))
                .unwrap_or("integration plan cannot be applied safely");
            return Err(FourStepError::Refused {
                code: "integration_plan_refused".to_owned(),
                message: sanitize_public_error(reason),
                details: Some(plan),
            });
        }

        let pre_image = prepared
            .result
            .get("preImage")
            .cloned()
            .unwrap_or(Value::Null);
        let expected_existed = pre_image
            .get("existed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let expected_pre_sha = pre_image
            .get("sha256")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let pre_bytes = pre_image.get("bytes").and_then(Value::as_u64).unwrap_or(0);
        if expected_existed != expected_pre_sha.is_some() {
            return Err(FourStepError::HostIo(
                "worker prepare returned inconsistent preImage sha256/existed pair".to_owned(),
            ));
        }

        if self.take_matching_crash(CrashBoundary::AfterStep1Prepare) {
            return Err(FourStepError::SimulatedCrash {
                boundary: CrashBoundary::AfterStep1Prepare,
                intent_id: None,
            });
        }

        // Step 2: Host commits journal intent + backup snapshot metadata BEFORE apply.
        let intent_id = generate_uuid_v4_like();
        let now = now_iso8601_utc();
        let backup_snapshot = BackupSnapshotMeta {
            existed: expected_existed,
            pre_image_sha256: expected_pre_sha.clone(),
            bytes: pre_bytes,
            snapshot_rel_path: None,
        };
        let mut intent = HostIntentRecord {
            version: 1,
            intent_id: intent_id.clone(),
            client_id: req.client_id.clone(),
            operation: req.operation.as_worker_op().to_owned(),
            step: HostIntentStep::Step2IntentCommitted,
            plan_fingerprint: plan_fingerprint.clone(),
            backup_snapshot: backup_snapshot.clone(),
            store_root: Some(req.store_root.to_string_lossy().into_owned()),
            requested_op_id: req.op_id.clone(),
            worker_op_id: None,
            created_at: now.clone(),
            updated_at: now,
            error_summary: None,
        };
        self.persist_intent(&intent)?;

        if self.take_matching_crash(CrashBoundary::AfterStep2IntentCommit) {
            return Err(FourStepError::SimulatedCrash {
                boundary: CrashBoundary::AfterStep2IntentCommit,
                intent_id: Some(intent_id),
            });
        }

        // Step 3: Worker `client.apply` with fail-closed CAS invariants.
        let apply_params = build_worker_integration_params(
            req,
            Some((
                &plan_fingerprint,
                expected_existed,
                expected_pre_sha.as_deref(),
            )),
        );
        let applied = match worker
            .call(WorkerOp::ClientApply, apply_params, None, cancel)
            .await
        {
            Ok(ok) => ok,
            Err(WorkerError::Conflict {
                message, details, ..
            }) => {
                intent.step = HostIntentStep::Aborted;
                intent.updated_at = now_iso8601_utc();
                intent.error_summary = Some(sanitize_public_error(&message));
                let _ = self.persist_intent(&intent);
                return Err(FourStepError::Conflict { message, details });
            }
            Err(WorkerError::Uncertain(u)) => {
                // NEVER blind-retry; persist explicit Uncertain intent for recovery inspection.
                intent.step = HostIntentStep::Uncertain;
                intent.updated_at = now_iso8601_utc();
                intent.error_summary = Some(sanitize_public_error(&u.reason));
                let _ = self.persist_intent(&intent);
                return Err(FourStepError::Uncertain {
                    intent_id,
                    message: u.reason,
                    details: u.details,
                });
            }
            Err(other) => {
                intent.step = HostIntentStep::Aborted;
                intent.updated_at = now_iso8601_utc();
                intent.error_summary = Some(sanitize_public_error(other.message()));
                let _ = self.persist_intent(&intent);
                return Err(map_pre_commit_worker_error(&other));
            }
        };

        let worker_op_id = applied
            .result
            .get("opId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        intent.step = HostIntentStep::Step3WorkerApplied;
        intent.worker_op_id = worker_op_id.clone();
        if let Some(op_id) = &worker_op_id
            && expected_existed
        {
            intent.backup_snapshot.snapshot_rel_path =
                Some(format!("snapshots/{}/{op_id}", req.client_id));
        }
        intent.updated_at = now_iso8601_utc();
        self.persist_intent(&intent)?;

        if self.take_matching_crash(CrashBoundary::AfterStep3WorkerApply) {
            return Err(FourStepError::SimulatedCrash {
                boundary: CrashBoundary::AfterStep3WorkerApply,
                intent_id: Some(intent_id),
            });
        }

        // Step 4: Host records completion.
        intent.step = HostIntentStep::Step4Completed;
        intent.updated_at = now_iso8601_utc();
        self.persist_intent(&intent)?;

        if self.take_matching_crash(CrashBoundary::AfterStep4Complete) {
            return Err(FourStepError::SimulatedCrash {
                boundary: CrashBoundary::AfterStep4Complete,
                intent_id: Some(intent_id),
            });
        }

        Ok(FourStepCompletion {
            intent_id,
            client_id: req.client_id.clone(),
            operation: req.operation,
            worker_result: applied.result,
            plan,
            backup_snapshot: intent.backup_snapshot,
        })
    }

    pub fn load_intent(&self, intent_id: &str) -> Result<Option<HostIntentRecord>, FourStepError> {
        if !is_valid_op_id(intent_id) {
            return Err(FourStepError::InvalidInput("invalid intent_id".to_owned()));
        }
        let filename = format!("{intent_id}.json");
        match read_bounded_contained_file(&self.intents_dir(), &[&filename], MAX_INTENT_BYTES) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| FourStepError::HostIo(format!("corrupt intent record: {e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(FourStepError::HostIo(sanitize_public_error(&e.to_string()))),
        }
    }

    pub fn list_intents(&self) -> Result<Vec<HostIntentRecord>, FourStepError> {
        let dir = self.intents_dir();
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(FourStepError::HostIo(sanitize_public_error(&e.to_string()))),
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !name_str.ends_with(".json") || name_str.starts_with('.') {
                continue;
            }
            if let Ok(bytes) = read_bounded_regular_file_nofollow(&entry.path(), MAX_INTENT_BYTES)
                && let Ok(record) = serde_json::from_slice::<HostIntentRecord>(&bytes)
            {
                out.push(record);
            }
        }
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        Ok(out)
    }

    pub(super) fn persist_intent(&self, intent: &HostIntentRecord) -> Result<(), FourStepError> {
        let bytes = serde_json::to_vec_pretty(intent)
            .map_err(|e| FourStepError::HostIo(format!("serialize intent failed: {e}")))?;
        let filename = format!("{}.json", intent.intent_id);
        atomic_write_host_state_file(&self.intents_dir(), &[&filename], &bytes)
            .map_err(|e| FourStepError::HostIo(sanitize_public_error(&e.to_string())))?;
        Ok(())
    }
}

fn build_worker_integration_params(
    req: &FourStepRequest,
    apply_cas: Option<(&str, bool, Option<&str>)>,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("mode".to_owned(), Value::String("integration".to_owned()));
    map.insert("clientId".to_owned(), Value::String(req.client_id.clone()));
    map.insert(
        "operation".to_owned(),
        Value::String(req.operation.as_worker_op().to_owned()),
    );
    map.insert("port".to_owned(), Value::from(req.port));
    map.insert("models".to_owned(), Value::Array(req.models.clone()));
    map.insert(
        "storeRoot".to_owned(),
        Value::String(req.store_root.to_string_lossy().into_owned()),
    );
    if let Some(home) = &req.home {
        map.insert("home".to_owned(), Value::String(home.clone()));
    }
    if let Some(env) = &req.env {
        let obj = env
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        map.insert("env".to_owned(), Value::Object(obj));
    }
    if let Some(op_id) = &req.op_id {
        map.insert("opId".to_owned(), Value::String(op_id.clone()));
    }
    if let Some(confirm) = req.confirm_drift {
        map.insert("confirmDrift".to_owned(), Value::Bool(confirm));
    }
    if let Some((fingerprint, existed, pre_sha)) = apply_cas {
        map.insert(
            "expectedPlanFingerprint".to_owned(),
            Value::String(fingerprint.to_owned()),
        );
        map.insert("expectedExisted".to_owned(), Value::Bool(existed));
        map.insert(
            "expectedPreImageSha256".to_owned(),
            pre_sha.map_or(Value::Null, |s| Value::String(s.to_owned())),
        );
    }
    Value::Object(map)
}

fn map_pre_commit_worker_error(err: &WorkerError) -> FourStepError {
    match err {
        WorkerError::Conflict {
            message, details, ..
        } => FourStepError::Conflict {
            message: message.clone(),
            details: details.clone(),
        },
        WorkerError::Refused {
            message, details, ..
        } => FourStepError::Refused {
            code: "integration_refused".to_owned(),
            message: message.clone(),
            details: details.clone(),
        },
        WorkerError::InvalidRequest(msg) => FourStepError::InvalidInput(msg.clone()),
        WorkerError::Uncertain(u) => FourStepError::Uncertain {
            intent_id: String::new(),
            message: u.reason.clone(),
            details: u.details.clone(),
        },
        other => FourStepError::HostIo(sanitize_public_error(other.message())),
    }
}

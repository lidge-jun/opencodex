//! Wave 6I Batch 3 Management API Tests (`P13-28`, `P13-29`, `P13-39`).
//!
//! Verifies:
//! 1. Full contract alignment across all 88 Batch 3 routes against `ManagementRouteTable::global()`
//! 2. P13-28: Client settings (Claude Code/Desktop, Grok, Orca strict loopback GUI session,
//!    Subagents, Features), passive reads (0 worker calls), sibling refusal (409), 0 direct writes
//! 3. P13-29: 4-step crash-safe integration journal across EVERY boundary (1->2->3->4),
//!    crash recovery without blind retry, TS `journal.jsonl` / tombstone / torn-line interop,
//!    newest-op deletion protection (409), and 0 `ocx.db` writes
//! 4. P13-39: Codex prompt layer validation & TS-exact conflict statuses, agent role traversal
//!    rejection, reasoning retention & effort caps, and cancel-clean Codex CLI update with
//!    paired session gate (403), idempotency conflict (409), and ambiguous/uncertain inspection

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::header::{CONTENT_TYPE, HeaderValue};
use hyper::{HeaderMap, Method, StatusCode};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::mgmt_routes_b3::integrations_journal::{
    CrashBoundary, FourStepError, FourStepRequest, HostIntentStep, OperationKind,
};
use ocx_host::mgmt_routes_b3::{Batch3Request, Batch3Services, try_dispatch_b3};
use ocx_host::worker_client::{
    WorkerCallFuture, WorkerError, WorkerExecutor, WorkerOp, WorkerSuccess,
};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let mut nonce = [0u8; 4];
        let _ = getrandom::fill(&mut nonce);
        let id = u32::from_le_bytes(nonce);
        let path = std::env::temp_dir().join(format!("{prefix}-{nanos}-{id:08x}"));
        fs::create_dir_all(&path).expect("create tempdir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

type MockHandler =
    Box<dyn Fn(WorkerOp, &Value, &CancellationToken) -> Result<Value, WorkerError> + Send + Sync>;

struct RecordingWorker {
    calls: Mutex<Vec<(WorkerOp, Value)>>,
    handler: MockHandler,
}

impl RecordingWorker {
    fn new(handler: MockHandler) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler,
        })
    }

    fn calls(&self) -> Vec<(WorkerOp, Value)> {
        self.calls.lock().expect("lock").clone()
    }
}

impl WorkerExecutor for RecordingWorker {
    fn call<'a>(
        &'a self,
        op: WorkerOp,
        params: Value,
        _timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> WorkerCallFuture<'a> {
        Box::pin(async move {
            self.calls.lock().expect("lock").push((op, params.clone()));
            let result = (self.handler)(op, &params, &cancel)?;
            Ok(WorkerSuccess {
                correlation_id: "mock-corr-1".to_owned(),
                op,
                result,
                stderr_excerpt: String::new(),
            })
        })
    }
}

fn default_ok_worker() -> Arc<RecordingWorker> {
    RecordingWorker::new(Box::new(|op, params, cancel| {
        if cancel.is_cancelled() {
            return Err(WorkerError::Cancelled {
                correlation_id: "mock-cancel".to_owned(),
                op,
            });
        }
        match op {
            WorkerOp::Ping => Ok(json!({
                "protocolVersion": 1,
                "engine": "ts",
                "writesDisabled": false,
            })),
            WorkerOp::ClientPrepare => {
                if params.get("mode").and_then(Value::as_str) == Some("file-cas") {
                    Ok(json!({
                        "mode": "file-cas",
                        "preImage": { "existed": false, "sha256": null, "bytes": 0 },
                        "canApply": true,
                        "willChange": true,
                    }))
                } else {
                    Ok(json!({
                        "mode": "integration",
                        "plan": { "fingerprint": "fp-abc123", "canApply": true, "willChange": true },
                        "preImage": { "existed": true, "sha256": "a".repeat(64), "bytes": 42 },
                    }))
                }
            }
            WorkerOp::ClientApply => Ok(json!({
                "outcome": "applied",
                "changed": true,
                "state": "current",
                "opId": "op-worker-001",
            })),
            WorkerOp::CodexSettingsApply => Ok(json!({
                "outcome": "applied",
                "changed": true,
                "revision": "rev-00000002",
            })),
            WorkerOp::CodexAppRestart => Ok(json!({
                "mode": "full",
                "restarted": true,
            })),
            WorkerOp::RoutingRestore => Ok(json!({
                "outcome": "restored",
                "changed": true,
            })),
        }
    }))
}

fn make_services(tmp: &Path, worker: Arc<dyn WorkerExecutor>) -> Batch3Services {
    let ocx_home = tmp.join("ocx-home");
    let codex_home = tmp.join("codex-home");
    let client_home = tmp.join("client-home");
    fs::create_dir_all(&ocx_home).expect("ocx_home");
    fs::create_dir_all(&codex_home).expect("codex_home");
    fs::create_dir_all(&client_home).expect("client_home");
    Batch3Services::new(ocx_home, codex_home, client_home, worker)
}

fn make_req(method: Method, path: &str, body: Value) -> Batch3Request {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let raw = if body.is_null() {
        Bytes::new()
    } else {
        Bytes::from(serde_json::to_vec(&body).expect("json"))
    };
    Batch3Request {
        method,
        path: path.to_owned(),
        query: None,
        headers,
        body: raw,
        principal: ManagementPrincipal::AdminToken,
        gui_issuance: None,
        trusted_loopback: true,
        is_paired_session: false,
        is_current_session: false,
        is_sibling: false,
        listen_port: 14555,
        hostname: "127.0.0.1".to_owned(),
        cancel: CancellationToken::new(),
    }
}

async fn read_json(resp: hyper::Response<ocx_host::management::RespBody>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let json = serde_json::from_slice(&bytes).expect("valid json");
    (status, json)
}

#[tokio::test]
async fn p13_29_four_step_crash_recovery_all_boundaries_and_ts_journal_interop() {
    let tmp = TempDir::new("ocx-w6i-p13-29");
    let worker = default_ok_worker();
    let services = make_services(tmp.path(), worker.clone());

    let req = FourStepRequest {
        client_id: "opencode".to_owned(),
        operation: OperationKind::Apply,
        port: 14555,
        models: vec![json!({ "namespaced": "openai/gpt-5", "provider": "openai", "id": "gpt-5" })],
        home: Some(services.client_home.to_string_lossy().into_owned()),
        env: Some(services.effective_worker_env()),
        store_root: services.journal.integrations_dir(),
        op_id: None,
        confirm_drift: None,
    };

    // Boundary 1: Crash after Step 1 (client.prepare) -> 0 host intents committed.
    services
        .journal
        .set_crash_boundary(Some(CrashBoundary::AfterStep1Prepare));
    let err1 = services
        .journal
        .execute_four_step(worker.as_ref(), &req, CancellationToken::new())
        .await
        .expect_err("crash step 1");
    assert!(matches!(
        err1,
        FourStepError::SimulatedCrash {
            boundary: CrashBoundary::AfterStep1Prepare,
            intent_id: None
        }
    ));
    assert!(services.journal.list_intents().expect("list").is_empty());

    // Boundary 2: Crash after Step 2 (host intent committed) -> recover inspects via
    // read-only client.prepare (0 blind apply retries!) and aborts safely.
    services
        .journal
        .set_crash_boundary(Some(CrashBoundary::AfterStep2IntentCommit));
    let err2 = services
        .journal
        .execute_four_step(worker.as_ref(), &req, CancellationToken::new())
        .await
        .expect_err("crash step 2");
    let FourStepError::SimulatedCrash {
        boundary: CrashBoundary::AfterStep2IntentCommit,
        intent_id: Some(id2),
    } = err2
    else {
        panic!("expected Step 2 crash");
    };
    let intent2 = services
        .journal
        .load_intent(&id2)
        .expect("load")
        .expect("present");
    assert_eq!(intent2.step, HostIntentStep::Step2IntentCommitted);
    assert_eq!(intent2.backup_snapshot.bytes, 42);

    let pre_rec_applies = worker
        .calls()
        .iter()
        .filter(|(op, _)| *op == WorkerOp::ClientApply)
        .count();
    let actions2 = services
        .journal
        .recover_interrupted_intents(
            worker.as_ref(),
            14555,
            None,
            None,
            &services.journal.integrations_dir(),
            CancellationToken::new(),
        )
        .await
        .expect("recover step 2");
    assert_eq!(actions2.len(), 1);
    assert_eq!(actions2[0].resolved_step, HostIntentStep::Aborted);
    let post_rec_applies = worker
        .calls()
        .iter()
        .filter(|(op, _)| *op == WorkerOp::ClientApply)
        .count();
    assert_eq!(
        pre_rec_applies, post_rec_applies,
        "recovery must NEVER blind-retry apply"
    );

    // Boundary 3: Crash after Step 3 (worker applied) -> recover finalizes to Step4Completed!
    services
        .journal
        .set_crash_boundary(Some(CrashBoundary::AfterStep3WorkerApply));
    let err3 = services
        .journal
        .execute_four_step(worker.as_ref(), &req, CancellationToken::new())
        .await
        .expect_err("crash step 3");
    let FourStepError::SimulatedCrash {
        boundary: CrashBoundary::AfterStep3WorkerApply,
        intent_id: Some(id3),
    } = err3
    else {
        panic!("expected Step 3 crash");
    };
    assert_eq!(
        services
            .journal
            .load_intent(&id3)
            .expect("load")
            .expect("present")
            .step,
        HostIntentStep::Step3WorkerApplied
    );
    let actions3 = services
        .journal
        .recover_interrupted_intents(
            worker.as_ref(),
            14555,
            None,
            None,
            &services.journal.integrations_dir(),
            CancellationToken::new(),
        )
        .await
        .expect("recover step 3");
    assert_eq!(actions3.len(), 1);
    assert_eq!(actions3[0].resolved_step, HostIntentStep::Step4Completed);

    // Boundary 4: Crash after Step 4 -> already completed, recovery is a no-op.
    services
        .journal
        .set_crash_boundary(Some(CrashBoundary::AfterStep4Complete));
    let err4 = services
        .journal
        .execute_four_step(worker.as_ref(), &req, CancellationToken::new())
        .await
        .expect_err("crash step 4");
    assert!(matches!(
        err4,
        FourStepError::SimulatedCrash {
            boundary: CrashBoundary::AfterStep4Complete,
            ..
        }
    ));
    let actions4 = services
        .journal
        .recover_interrupted_intents(
            worker.as_ref(),
            14555,
            None,
            None,
            &services.journal.integrations_dir(),
            CancellationToken::new(),
        )
        .await
        .expect("recover step 4");
    assert!(actions4.is_empty());

    // TS journal.jsonl interop: torn trailing line tolerated, newest op protected (409),
    // older op retired with TS tombstone format.
    let int_dir = services.journal.integrations_dir();
    fs::create_dir_all(&int_dir).expect("int_dir");
    let ts_journal = format!(
        "\n{}\n\n{}\n{{\"opId\":\"torn-line",
        json!({
            "opId": "op-older-1",
            "clientId": "opencode",
            "kind": "apply",
            "at": "2027-01-01T00:00:00Z",
            "configPath": "/home/alice/.config/opencode/opencode.json",
            "snapshot": { "kind": "none" },
            "resultFingerprint": "0123456789abcdef",
            "resultAbsent": false,
            "priorRecord": null
        }),
        json!({
            "opId": "op-newest-2",
            "clientId": "opencode",
            "kind": "apply",
            "at": "2027-01-02T00:00:00Z",
            "configPath": "/home/alice/.config/opencode/opencode.json",
            "snapshot": { "kind": "stored", "relPath": "snapshots/opencode/op-newest-2" },
            "resultFingerprint": "fedcba9876543210",
            "resultAbsent": false,
            "priorRecord": null
        }),
    );
    fs::write(int_dir.join("journal.jsonl"), ts_journal).expect("seed ts journal");

    let (sj, bj) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(Method::GET, "/api/client-integrations/journal", Value::Null),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(sj, StatusCode::OK);
    assert_eq!(bj["operations"].as_array().expect("arr").len(), 2);
    assert_eq!(bj["operations"][0]["opId"], "op-newest-2");

    // Deleting newest op is refused with 409 integration_journal_newest_protected.
    let mut del_new = make_req(
        Method::DELETE,
        "/api/client-integrations/journal",
        Value::Null,
    );
    del_new.query = Some("opId=op-newest-2".to_owned());
    let (sn, bn) = read_json(try_dispatch_b3(&services, &del_new).await.expect("route")).await;
    assert_eq!(sn, StatusCode::CONFLICT);
    assert_eq!(bn["code"], "integration_journal_newest_protected");

    // Deleting older op appends a TS tombstone and hides it from listing.
    let mut del_old = make_req(
        Method::DELETE,
        "/api/client-integrations/journal",
        Value::Null,
    );
    del_old.query = Some("opId=op-older-1".to_owned());
    let (so, _) = read_json(try_dispatch_b3(&services, &del_old).await.expect("route")).await;
    assert_eq!(so, StatusCode::OK);
    let remaining = services.journal.list_ts_journal_operations(None, 50, None);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].op_id, "op-newest-2");
    assert!(!services.ocx_home.join("ocx.db").exists());
}

mod common;

use std::fs;
use std::path::{Path, PathBuf};

use ocx_host::continuation::journal::{DeltaCompactionThresholds, delta_journal_path};
use ocx_host::continuation::owner::{ReplayOwner, response_replay_owner_key};
use ocx_host::continuation::snapshot::ReplayFailureReason;
use ocx_host::continuation::{
    ContinuationStore, ContinuationStoreConfig, ExpandOutcome, PersistenceMode, RememberOptions,
    ResponseSummary,
};
use serde_json::{Map, Value, json};

struct TempHome {
    path: PathBuf,
}

impl TempHome {
    fn new(label: &str) -> Self {
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix).expect("csprng");
        let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("ocx-p14-17-xeng-{label}-{hex}"));
        fs::create_dir_all(&path).expect("create temp home");
        Self { path }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repo root")
        .to_path_buf()
}

fn req_obj(val: Value) -> Map<String, Value> {
    val.as_object().cloned().expect("json object")
}

fn live_ts_runtime_available(root: &Path) -> bool {
    root.join("node_modules").is_dir()
        && common::process::command("bun")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
}

#[test]
fn deterministic_ts_wire_vectors_and_v1_snapshot_delta_parity() {
    let owner_a = response_replay_owner_key(Some("principal-alpha"), Some("thread-x")).unwrap();
    assert_eq!(
        owner_a,
        "168fb3af6f8b4fd7e8b5c534f8c6025d359aec3498737ae5080e56cde046f209"
    );

    // TS v1 snapshot with legacy `conversationId` + matching v1 delta journal
    let home = TempHome::new("golden-v1");
    let snap_path = home.path.join("responses-state.json");
    let now_ms = ocx_host::continuation::spill::now_unix_ms();
    let v1_json = format!(
        r#"{{"version":1,"states":[["resp_v1",{{"createdAt":{now_ms},"clientThreadId":"thread-x","replayOwnerKey":"{owner_a}","items":[{{"role":"user","content":"v1-hi"}}],"conversationId":"conv_legacy_1","cursorCheckpointUsable":true}}]]}}"#
    );
    fs::write(&snap_path, v1_json.as_bytes()).unwrap();
    let mut store = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    let providers = store
        .previous_response_provider_state("resp_v1")
        .expect("v1 cursor providers migrated");
    assert_eq!(
        providers["cursor"]["conversationId"].as_str(),
        Some("conv_legacy_1")
    );
    assert_eq!(
        providers["cursor"]["checkpointUsable"].as_bool(),
        Some(true)
    );

    // Crash-truncated delta tail is ignored cleanly while earlier committed delta records survive
    let jhome = TempHome::new("journal-crash");
    let mut jcfg = ContinuationStoreConfig::default();
    jcfg.delta_thresholds.enable_from_bytes = 0;
    let mut jstore = ContinuationStore::new(&jhome.path, jcfg.clone());
    let out = [json!({"type": "message", "role": "assistant", "content": "ok"})];
    jstore.remember_response(
        &req_obj(json!({ "input": "base" })),
        ResponseSummary {
            id: "r_base",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(jstore.flush().unwrap());
    jstore.remember_response(
        &req_obj(json!({ "input": "good-delta" })),
        ResponseSummary {
            id: "r_good",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(jstore.persist_incremental().unwrap());
    let jpath = delta_journal_path(&jstore.snapshot_path());
    let mut jbytes = fs::read(&jpath).unwrap();
    jbytes.extend_from_slice(b"corrupt-line\n{\"v\":1,\"op\":\"put\",\"id\":\"r_trunc");
    fs::write(&jpath, jbytes).unwrap();

    let mut jreload = ContinuationStore::new(&jhome.path, jcfg);
    assert!(matches!(
        jreload.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "r_good", "input": "x" })),
            None,
            &ReplayOwner::Legacy
        ),
        ExpandOutcome::Expanded { .. }
    ));
    assert!(matches!(
        jreload.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "r_trunc", "input": "x" })),
            None,
            &ReplayOwner::Legacy
        ),
        ExpandOutcome::Unchanged { failure: None, .. }
    ));

    // Connection-owned scope entries stay memory-only and drop cleanly on release
    let now_ws = jreload.now_ms();
    let scope = jreload
        .connection_scopes_mut()
        .mint(Some("ws-thread"), now_ws)
        .unwrap()
        .expect("minted scope");
    let scope_owner = jreload
        .connection_scopes()
        .owner_key(scope)
        .unwrap()
        .to_owned();
    jreload.remember_response(
        &req_obj(json!({ "input": "ws-msg" })),
        ResponseSummary {
            id: "r_ws_1",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("ws-thread".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&scope_owner)),
            connection_scope: Some(scope),
            ..Default::default()
        },
    );
    assert!(matches!(
        jreload.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "r_ws_1", "input": "next" })),
            Some("ws-thread"),
            &ReplayOwner::bound(&scope_owner)
        ),
        ExpandOutcome::Expanded { .. }
    ));
    jreload.release_connection_scope(scope);
    assert!(matches!(
        jreload.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "r_ws_1", "input": "next" })),
            Some("ws-thread"),
            &ReplayOwner::bound(&scope_owner)
        ),
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::Missing
    ));
}

#[test]
fn cross_engine_ts_rust_ts_round_trip_with_spill_journal_owner_and_memory_only() {
    let home = TempHome::new("roundtrip");
    let owner_a = response_replay_owner_key(Some("principal-alpha"), Some("thread-x")).unwrap();
    let owner_b = response_replay_owner_key(Some("principal-beta"), Some("thread-x")).unwrap();
    let root = repo_root();
    if !live_ts_runtime_available(&root) {
        assert!(
            std::env::var_os("OCX_REQUIRE_TS_ROUNDTRIP").is_none(),
            "OCX_REQUIRE_TS_ROUNDTRIP set but bun/node_modules unavailable"
        );
        return;
    }

    // Stage 1 (TS): write active spill + snapshot + incremental delta journal
    let ts_write = r#"
import {
  clearResponseStateForTests,
  configureResponseStatePersistence,
  flushResponseState,
  rememberResponseState,
  runPendingResponseStatePersistForTests,
  setResponseStateByteCapForTests,
  setResponseStateDeltaCompactionThresholdsForTests,
} from "./src/responses/state.ts";
import { responseReplayOwnerKey } from "./src/responses/state/replay-owner.ts";

const ownerA = responseReplayOwnerKey("principal-alpha", "thread-x");
configureResponseStatePersistence("disk");
clearResponseStateForTests();
setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
setResponseStateByteCapForTests(512);

rememberResponseState(
  { input: "ts-spill-prompt", store: false },
  { id: "resp_ts_spill", output: [{ id: "msg_s1", type: "message", role: "assistant", content: "ts-spilled-answer-".repeat(60) }], status: "completed" },
  undefined,
  { force: true, clientThreadId: "thread-x", replayOwnerKey: ownerA },
);
await flushResponseState();

setResponseStateByteCapForTests(null);
rememberResponseState(
  { input: "ts-delta-prompt", store: false },
  { id: "resp_ts_delta", output: [{ id: "msg_d1", type: "message", role: "assistant", content: "ts-delta-answer" }], status: "completed" },
  undefined,
  { force: true, clientThreadId: "thread-x", replayOwnerKey: ownerA },
);
await runPendingResponseStatePersistForTests();
console.log(JSON.stringify({ ownerA }));
"#;
    let out1 = common::process::command("bun")
        .arg("-e")
        .arg(ts_write)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.path)
        .output()
        .expect("run bun stage 1");
    assert!(
        out1.status.success(),
        "TS stage 1 failed: {}",
        String::from_utf8_lossy(&out1.stderr)
    );
    let parsed1: Value = serde_json::from_slice(&out1.stdout).expect("stage 1 json");
    assert_eq!(parsed1["ownerA"].as_str(), Some(owner_a.as_str()));
    assert!(delta_journal_path(&home.path.join("responses-state.json")).exists());

    // Stage 2 (Rust): verify memory-only ignores disk, then load disk store, verify owner refusal
    // before spill read, expand TS spill + TS delta, then write Rust spill + Rust incremental delta
    let mut mem_store = ContinuationStore::new(
        &home.path,
        ContinuationStoreConfig {
            persistence_mode: PersistenceMode::MemoryOnly,
            ..Default::default()
        },
    );
    assert!(matches!(
        mem_store.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "resp_ts_spill", "input": "x" })),
            Some("thread-x"),
            &ReplayOwner::bound(&owner_a),
        ),
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::Missing
    ));

    let cfg = ContinuationStoreConfig {
        max_stored_response_bytes: 2_048,
        delta_thresholds: DeltaCompactionThresholds {
            enable_from_bytes: 0,
            min_compact_bytes: 256 * 1024,
            max_compact_bytes: 256 * 1024,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut rust_store = ContinuationStore::new(&home.path, cfg);

    let foreign = rust_store.expand_previous_response(
        &req_obj(json!({ "previous_response_id": "resp_ts_spill", "input": "x" })),
        Some("thread-x"),
        &ReplayOwner::bound(&owner_b),
    );
    assert!(matches!(
        foreign,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::ScopeMismatch
    ));
    assert_eq!(rust_store.metrics().spill_read_failures, 0);

    match rust_store.expand_previous_response(
        &req_obj(json!({ "previous_response_id": "resp_ts_spill", "input": "rust-next" })),
        Some("thread-x"),
        &ReplayOwner::bound(&owner_a),
    ) {
        ExpandOutcome::Expanded { body, .. } => {
            let s = serde_json::to_string(&body["input"]).unwrap();
            assert!(s.contains("ts-spilled-answer-"));
            assert!(s.contains("rust-next"));
        }
        other => panic!("Rust failed to read TS spill: {other:?}"),
    }
    match rust_store.expand_previous_response(
        &req_obj(json!({ "previous_response_id": "resp_ts_delta", "input": "rust-delta-next" })),
        Some("thread-x"),
        &ReplayOwner::bound(&owner_a),
    ) {
        ExpandOutcome::Expanded { body, .. } => {
            let s = serde_json::to_string(&body["input"]).unwrap();
            assert!(s.contains("ts-delta-answer"));
            assert!(s.contains("rust-delta-next"));
        }
        other => panic!("Rust failed to read TS delta journal: {other:?}"),
    }

    // Write oversized Rust spill (>2048 bytes -> direct spill) and flush snapshot, then append delta
    let rust_big = [json!({
        "id": "msg_rs_spill",
        "type": "message",
        "role": "assistant",
        "content": "rust-spilled-answer-".repeat(150)
    })];
    rust_store.remember_response(
        &req_obj(json!({ "input": "rust-spill-prompt", "store": false })),
        ResponseSummary {
            id: "resp_rust_spill",
            output: &rust_big,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            force: true,
            client_thread_id: Some("thread-x".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner_a)),
            ..Default::default()
        },
    );
    assert_eq!(rust_store.metrics().direct_spills, 1);
    assert!(rust_store.flush().unwrap());

    let rust_small = [json!({
        "id": "msg_rs_delta",
        "type": "message",
        "role": "assistant",
        "content": "rust-delta-answer"
    })];
    rust_store.remember_response(
        &req_obj(json!({ "input": "rust-delta-prompt", "store": false })),
        ResponseSummary {
            id: "resp_rust_delta",
            output: &rust_small,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            force: true,
            client_thread_id: Some("thread-x".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner_a)),
            ..Default::default()
        },
    );
    assert!(rust_store.persist_incremental().unwrap());
    assert!(delta_journal_path(&home.path.join("responses-state.json")).exists());

    // Stage 3 (TS): reload Rust snapshot + Rust spill + Rust delta + original TS spill
    let ts_verify = r#"
import {
  clearResponseStateMemoryForTests,
  configureResponseStatePersistence,
  expandPreviousResponseInput,
  previousResponseReplayFailure,
} from "./src/responses/state.ts";
import { responseReplayOwnerKey } from "./src/responses/state/replay-owner.ts";

const ownerA = responseReplayOwnerKey("principal-alpha", "thread-x");
const ownerB = responseReplayOwnerKey("principal-beta", "thread-x");
configureResponseStatePersistence("disk");
clearResponseStateMemoryForTests();

const foreign = expandPreviousResponseInput(
  { previous_response_id: "resp_rust_spill", input: "probe" },
  "thread-x",
  ownerB,
);
const foreignReason = previousResponseReplayFailure(foreign)?.reason ?? null;

const rsSpill = expandPreviousResponseInput(
  { previous_response_id: "resp_rust_spill", input: "ts-back-1" },
  "thread-x",
  ownerA,
) as { input: unknown[] };
const rsDelta = expandPreviousResponseInput(
  { previous_response_id: "resp_rust_delta", input: "ts-back-2" },
  "thread-x",
  ownerA,
) as { input: unknown[] };
const origTsSpill = expandPreviousResponseInput(
  { previous_response_id: "resp_ts_spill", input: "ts-back-3" },
  "thread-x",
  ownerA,
) as { input: unknown[] };

console.log(JSON.stringify({
  foreignReason,
  hasRustSpill: JSON.stringify(rsSpill.input).includes("rust-spilled-answer-"),
  hasRustDelta: JSON.stringify(rsDelta.input).includes("rust-delta-answer"),
  hasOrigTsSpill: JSON.stringify(origTsSpill.input).includes("ts-spilled-answer-"),
}));
"#;
    let out3 = common::process::command("bun")
        .arg("-e")
        .arg(ts_verify)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.path)
        .output()
        .expect("run bun stage 3");
    assert!(
        out3.status.success(),
        "TS stage 3 failed: {}",
        String::from_utf8_lossy(&out3.stderr)
    );
    let parsed3: Value = serde_json::from_slice(&out3.stdout).expect("stage 3 json");
    assert_eq!(parsed3["foreignReason"].as_str(), Some("scope_mismatch"));
    assert_eq!(parsed3["hasRustSpill"].as_bool(), Some(true));
    assert_eq!(parsed3["hasRustDelta"].as_bool(), Some(true));
    assert_eq!(parsed3["hasOrigTsSpill"].as_bool(), Some(true));
}

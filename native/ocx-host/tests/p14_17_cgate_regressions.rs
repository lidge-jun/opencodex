mod common;

use std::fs;
use std::path::{Path, PathBuf};

use ocx_host::continuation::journal::delta_journal_path;
use ocx_host::continuation::owner::{ReplayOwner, response_replay_owner_key};
use ocx_host::continuation::snapshot::ReplayFailureReason;
use ocx_host::continuation::spill::{
    MAX_RESPONSE_SPILL_PAYLOAD_BYTES, RESPONSE_SPILL_DIR_NAME, RESPONSE_SPILL_VERSION,
    ResponseSpillReadError, ResponseSpillRef, read_response_spill,
};
use ocx_host::continuation::thought_signature::ThoughtSignatureStore;
use ocx_host::continuation::{
    ContinuationStore, ContinuationStoreConfig, ExpandOutcome, RememberOptions, ResponseSummary,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

struct TempHome {
    path: PathBuf,
}

impl TempHome {
    fn new(label: &str) -> Self {
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix).expect("csprng");
        let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("ocx-p14-cgate-{label}-{hex}"));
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

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn live_ts_runtime_available(root: &Path) -> bool {
    root.join("node_modules").is_dir()
        && common::process::command("bun")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
}

#[test]
fn unloaded_flush_and_persist_never_wipe_existing_snapshot_or_delta_journal() {
    let home = TempHome::new("unloaded-flush");
    let mut cfg = ContinuationStoreConfig::default();
    cfg.delta_thresholds.enable_from_bytes = 0;

    let mut writer = ContinuationStore::new(&home.path, cfg.clone());
    let out = [json!({"type": "message", "role": "assistant", "content": "keep-me"})];
    writer.remember_response(
        &req_obj(json!({ "input": "base-prompt" })),
        ResponseSummary {
            id: "resp_base",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(writer.flush().unwrap());
    writer.remember_response(
        &req_obj(json!({ "input": "delta-prompt" })),
        ResponseSummary {
            id: "resp_delta",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(writer.persist_incremental().unwrap());

    let snap_path = writer.snapshot_path();
    let jpath = delta_journal_path(&snap_path);
    let snap_before = fs::read(&snap_path).unwrap();
    let journal_before = fs::read(&jpath).unwrap();

    // Fresh unloaded store: flush() and persist_incremental() must be no-ops
    let mut idle = ContinuationStore::new(&home.path, cfg.clone());
    assert!(!idle.persist_incremental().unwrap());
    assert!(!idle.flush().unwrap());
    assert_eq!(fs::read(&snap_path).unwrap(), snap_before);
    assert_eq!(fs::read(&jpath).unwrap(), journal_before);

    // Reloading proves both base and delta survived intact
    let mut reloaded = ContinuationStore::new(&home.path, cfg);
    assert!(matches!(
        reloaded.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "resp_base", "input": "x" })),
            None,
            &ReplayOwner::Legacy,
        ),
        ExpandOutcome::Expanded { .. }
    ));
    assert!(matches!(
        reloaded.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "resp_delta", "input": "x" })),
            None,
            &ReplayOwner::Legacy,
        ),
        ExpandOutcome::Expanded { .. }
    ));
}

#[test]
fn zstd_compressed_spill_is_never_unlinked_or_tombstoned_and_survives_rollback_to_ts() {
    // Offline deterministic zstd/1 envelope check
    let home = TempHome::new("zstd-preserve");
    let spill_dir = home.path.join(RESPONSE_SPILL_DIR_NAME);
    fs::create_dir_all(&spill_dir).unwrap();
    let envelope = br#"{"ocxSpillCodec":"zstd/1","decodedBytes":144107,"data":"KLUv/QBYAAAAAAAA"}"#;
    let digest = sha256_hex(envelope);
    let id = "resp_zstd_offline";
    let id_digest = &sha256_hex(id.as_bytes())[..12];
    let file_name = format!(
        "{id}.{id_digest}.{}.1.{}.spill.json",
        &digest[..24],
        envelope.len()
    );
    let spill_path = spill_dir.join(&file_name);
    fs::write(&spill_path, envelope).unwrap();

    let spill_ref = ResponseSpillRef {
        version: RESPONSE_SPILL_VERSION,
        file_name: file_name.clone(),
        digest,
        payload_bytes: envelope.len(),
    };
    assert_eq!(
        read_response_spill(&home.path, id, &spill_ref, MAX_RESPONSE_SPILL_PAYLOAD_BYTES),
        Err(ResponseSpillReadError::UnsupportedCodec)
    );
    let snap = json!({
        "version": 2,
        "states": [[id, {
            "kind": "spill",
            "createdAt": ocx_host::continuation::spill::now_unix_ms(),
            "spill": spill_ref
        }]]
    });
    fs::write(
        home.path.join("responses-state.json"),
        serde_json::to_vec(&snap).unwrap(),
    )
    .unwrap();
    let mut store = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    let outcome = store.expand_previous_response(
        &req_obj(json!({ "previous_response_id": id, "input": "next" })),
        None,
        &ReplayOwner::Legacy,
    );
    assert!(matches!(
        outcome,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::SpillCorrupt
    ));
    // File and stub MUST remain intact on disk and in memory (not tombstoned/unlinked)
    assert!(spill_path.exists());
    assert_eq!(store.metrics().spill_stub_count, 1);
    assert_eq!(store.metrics().tombstone_count, 0);

    // Live TS -> Rust -> TS zstd/1 (>= 128 KiB) rollback survival test
    let root = repo_root();
    if !live_ts_runtime_available(&root) {
        assert!(std::env::var_os("OCX_REQUIRE_TS_ROUNDTRIP").is_none());
        return;
    }
    let ts_home = TempHome::new("zstd-live");
    let owner = response_replay_owner_key(Some("principal-z"), Some("thread-z")).unwrap();
    let ts_write = r#"
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  clearResponseStateForTests,
  configureResponseStatePersistence,
  flushResponseState,
  rememberResponseState,
  setResponseStateByteCapForTests,
} from "./src/responses/state.ts";
import { responseReplayOwnerKey } from "./src/responses/state/replay-owner.ts";

const owner = responseReplayOwnerKey("principal-z", "thread-z");
configureResponseStatePersistence("disk");
clearResponseStateForTests();
setResponseStateByteCapForTests(1024);
rememberResponseState(
  { input: "big-zstd-prompt", store: false },
  { id: "resp_ts_zstd", output: [{ id: "m1", type: "message", role: "assistant", content: "compressible-zstd-payload-".repeat(6000) }], status: "completed" },
  undefined,
  { force: true, clientThreadId: "thread-z", replayOwnerKey: owner },
);
await flushResponseState();
const snap = JSON.parse(readFileSync(join(process.env.OPENCODEX_HOME!, "responses-state.json"), "utf8"));
const spillName = snap.states[0][1].spill.fileName;
const spillRaw = readFileSync(join(process.env.OPENCODEX_HOME!, "responses-state-spill", spillName), "utf8");
console.log(JSON.stringify({ isZstd: spillRaw.includes('"ocxSpillCodec":"zstd/1"'), spillName }));
"#;
    let out1 = common::process::command("bun")
        .arg("-e")
        .arg(ts_write)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &ts_home.path)
        .output()
        .expect("run bun zstd write");
    assert!(
        out1.status.success(),
        "{}",
        String::from_utf8_lossy(&out1.stderr)
    );
    let parsed1: Value = serde_json::from_slice(&out1.stdout).unwrap();
    assert_eq!(parsed1["isZstd"].as_bool(), Some(true));

    // Rust attempts to read it -> returns failure WITHOUT unlinking or tombstoning
    let mut rs_store = ContinuationStore::new(&ts_home.path, ContinuationStoreConfig::default());
    let _ = rs_store.expand_previous_response(
        &req_obj(json!({ "previous_response_id": "resp_ts_zstd", "input": "x" })),
        Some("thread-z"),
        &ReplayOwner::bound(&owner),
    );
    let _ = rs_store.flush();
    assert_eq!(rs_store.metrics().spill_stub_count, 1);
    assert_eq!(rs_store.metrics().tombstone_count, 0);

    // Rollback to TS: TS MUST still read its compressed spill cleanly
    let ts_read = r#"
import { clearResponseStateMemoryForTests, expandPreviousResponseInput } from "./src/responses/state.ts";
import { responseReplayOwnerKey } from "./src/responses/state/replay-owner.ts";
const owner = responseReplayOwnerKey("principal-z", "thread-z");
clearResponseStateMemoryForTests();
const res = expandPreviousResponseInput({ previous_response_id: "resp_ts_zstd", input: "after-rollback" }, "thread-z", owner) as { input: unknown[] };
console.log(JSON.stringify({ ok: JSON.stringify(res.input).includes("compressible-zstd-payload-") }));
"#;
    let out2 = common::process::command("bun")
        .arg("-e")
        .arg(ts_read)
        .current_dir(&root)
        .env("OPENCODEX_HOME", &ts_home.path)
        .output()
        .expect("run bun zstd read");
    assert!(
        out2.status.success(),
        "{}",
        String::from_utf8_lossy(&out2.stderr)
    );
    let parsed2: Value = serde_json::from_slice(&out2.stdout).unwrap();
    assert_eq!(parsed2["ok"].as_bool(), Some(true));
}

#[test]
fn connection_scope_respects_cold_snapshot_ids_and_preserves_other_scopes_on_failed_headroom() {
    let home = TempHome::new("conn-scope-plan");
    let durable_owner = response_replay_owner_key(Some("auth-user"), Some("durable-t")).unwrap();
    let out = [json!({"type": "message", "role": "assistant", "content": "durable-data"})];

    // Seed durable entry on disk
    let mut seed = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    seed.remember_response(
        &req_obj(json!({ "input": "seed" })),
        ResponseSummary {
            id: "resp_durable_id",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("durable-t".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&durable_owner)),
            ..Default::default()
        },
    );
    assert!(seed.flush().unwrap());

    // Fresh unloaded store: unauthenticated WS connection scope cannot collide with cold durable ID
    let mut cold = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    let now_ms = cold.now_ms();
    let scope_a = cold
        .connection_scopes_mut()
        .mint(Some("ws-a"), now_ms)
        .unwrap()
        .unwrap();
    let key_a = cold
        .connection_scopes()
        .owner_key(scope_a)
        .unwrap()
        .to_owned();
    cold.remember_response(
        &req_obj(json!({ "input": "hijack" })),
        ResponseSummary {
            id: "resp_durable_id",
            output: &[json!({"type": "message", "role": "assistant", "content": "evil"})],
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("ws-a".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&key_a)),
            connection_scope: Some(scope_a),
            ..Default::default()
        },
    );
    // Durable entry must still expand with its original content for its real owner
    match cold.expand_previous_response(
        &req_obj(json!({ "previous_response_id": "resp_durable_id", "input": "next" })),
        Some("durable-t"),
        &ReplayOwner::bound(&durable_owner),
    ) {
        ExpandOutcome::Expanded { body, .. } => {
            let s = serde_json::to_string(&body["input"]).unwrap();
            assert!(s.contains("durable-data"));
            assert!(!s.contains("evil"));
        }
        other => panic!("expected durable entry intact, got {other:?}"),
    }

    // Failed headroom plan must NOT destroy another live WS scope's entries
    let home2 = TempHome::new("conn-scope-headroom");
    let cfg = ContinuationStoreConfig {
        max_stored_response_bytes: 900,
        ..Default::default()
    };
    let mut store = ContinuationStore::new(&home2.path, cfg);
    // Durable resident occupies ~550 bytes
    store.remember_response(
        &req_obj(json!({ "input": "d".repeat(350) })),
        ResponseSummary {
            id: "resp_dur",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    let now2 = store.now_ms();
    let s1 = store
        .connection_scopes_mut()
        .mint(Some("ws-1"), now2)
        .unwrap()
        .unwrap();
    let k1 = store.connection_scopes().owner_key(s1).unwrap().to_owned();
    let s2 = store
        .connection_scopes_mut()
        .mint(Some("ws-2"), now2)
        .unwrap()
        .unwrap();
    let k2 = store.connection_scopes().owner_key(s2).unwrap().to_owned();
    store.remember_response(
        &req_obj(json!({ "input": "small" })),
        ResponseSummary {
            id: "resp_ws_1",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("ws-1".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&k1)),
            connection_scope: Some(s1),
            ..Default::default()
        },
    );
    // Scope 2 tries to insert a 500-byte entry that cannot fit even if resp_ws_1 is dropped (550 + 500 > 900)
    store.remember_response(
        &req_obj(json!({ "input": "w".repeat(350) })),
        ResponseSummary {
            id: "resp_ws_2",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("ws-2".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&k2)),
            connection_scope: Some(s2),
            ..Default::default()
        },
    );
    // Scope 1's entry MUST remain untouched!
    assert!(matches!(
        store.expand_previous_response(
            &req_obj(json!({ "previous_response_id": "resp_ws_1", "input": "check" })),
            Some("ws-1"),
            &ReplayOwner::bound(&k1),
        ),
        ExpandOutcome::Expanded { .. }
    ));

    // Releasing a scope frees its registry record and clears owner_key; expiry prunes stale scopes
    assert_eq!(store.connection_scopes().len(), 2);
    store.release_connection_scope(s1);
    assert_eq!(store.connection_scopes().owner_key(s1), None);
    assert_eq!(store.connection_scopes().len(), 1);
    store.sweep_expired(now2 + ocx_host::continuation::owner::CONNECTION_REPLAY_SCOPE_TTL_MS + 1);
    assert!(store.connection_scopes().is_empty());
    assert_eq!(store.connection_scopes().owner_key(s2), None);
}

#[cfg(unix)]
#[test]
fn mid_process_forward_format_non_utf8_and_unreadable_stores_are_never_clobbered() {
    use std::os::unix::fs::PermissionsExt;

    // 1. Mid-process forward-format snapshot stops Rust from unlinking referenced spill files
    let home = TempHome::new("mid-forward");
    let cfg = ContinuationStoreConfig {
        max_stored_response_bytes: 512,
        ..Default::default()
    };
    let mut store = ContinuationStore::new(&home.path, cfg);
    let t0 = 1_700_000_000_000i64;
    store.set_clock_for_tests(Some(t0));
    store.remember_response(
        &req_obj(json!({ "input": "p" })),
        ResponseSummary {
            id: "resp_spill_live",
            output: &[json!({"type": "message", "role": "assistant", "content": "x".repeat(800)})],
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(store.flush().unwrap());
    let snap: Value = serde_json::from_slice(&fs::read(store.snapshot_path()).unwrap()).unwrap();
    let spill_name = snap["states"][0][1]["spill"]["fileName"]
        .as_str()
        .unwrap()
        .to_owned();
    let spill_file = home.path.join(RESPONSE_SPILL_DIR_NAME).join(&spill_name);
    assert!(spill_file.exists());

    // Newer build writes version 3 snapshot on disk while this process is running
    fs::write(store.snapshot_path(), br#"{"version":3,"states":[]}"#).unwrap();
    // TTL expiration + orphan sweep must NOT unlink the spill file now owned by the newer build
    store.sweep_expired(t0 + ocx_host::continuation::RESPONSE_TTL_MS + 10_000);
    let _ = store.sweep_orphaned_spills();
    assert!(spill_file.exists());
    assert!(store.format_refusal().is_some());

    // 2. Non-UTF-8 snapshot with leading version:99 triggers forward-format refusal
    let bin_home = TempHome::new("non-utf8");
    let mut non_utf8 = b"{\"version\":99,\"payload\":\"".to_vec();
    non_utf8.extend_from_slice(&[0xff, 0xfe, 0xfd]);
    fs::write(bin_home.path.join("responses-state.json"), &non_utf8).unwrap();
    let mut bin_store = ContinuationStore::new(&bin_home.path, ContinuationStoreConfig::default());
    assert!(bin_store.ensure_loaded());
    assert!(bin_store.format_refusal().is_some());
    assert!(!bin_store.flush().unwrap());
    assert_eq!(
        fs::read(bin_home.path.join("responses-state.json")).unwrap(),
        non_utf8
    );

    // 3. Unreadable thought-signature store (chmod 000) is not overwritten by flush()
    let tsig_home = TempHome::new("unreadable-tsig");
    let tsig_path = tsig_home.path.join("thought-signature-replay.json");
    let sentinel = br#"{"version":4,"entries":[]}"#;
    fs::write(&tsig_path, sentinel).unwrap();
    fs::set_permissions(&tsig_path, fs::Permissions::from_mode(0o000)).unwrap();
    let mut tsig = ThoughtSignatureStore::new(&tsig_home.path);
    assert!(!tsig.flush().unwrap());
    fs::set_permissions(&tsig_path, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(fs::read(&tsig_path).unwrap(), sentinel);
}

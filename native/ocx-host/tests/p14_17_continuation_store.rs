use std::fs;
use std::path::PathBuf;

use ocx_host::continuation::expand::{
    REPLAY_FINGERPRINT_MAX_BYTES, client_carried_prefix_length, replay_item_fingerprint,
};
use ocx_host::continuation::journal::delta_journal_path;
use ocx_host::continuation::owner::{
    ReplayOwner, replay_scope_matches, response_replay_owner_key, valid_replay_owner_key,
};
use ocx_host::continuation::snapshot::ReplayFailureReason;
use ocx_host::continuation::spill::{
    MAX_RESPONSE_SPILL_PAYLOAD_BYTES, RESPONSE_SPILL_DIR_NAME, RESPONSE_SPILL_VERSION,
    ResponseSpillPayload, read_response_spill, write_response_spill_durably,
};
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
        let path = std::env::temp_dir().join(format!("ocx-p14-17-{label}-{hex}"));
        fs::create_dir_all(&path).expect("create temp home");
        Self { path }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn req_obj(val: Value) -> Map<String, Value> {
    val.as_object().cloned().expect("json object")
}

fn owner_hex(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

#[test]
fn owner_key_validation_three_state_isolation_and_collision_protection() {
    let home = TempHome::new("owner");
    let owner_a = owner_hex('a');
    let owner_b = owner_hex('b');
    assert!(valid_replay_owner_key(&owner_a));
    assert!(!valid_replay_owner_key(&owner_a.to_uppercase()));
    assert!(!valid_replay_owner_key("short"));

    let derived = response_replay_owner_key(Some("principal-1"), Some("  thread-1  "))
        .expect("derived owner key");
    assert!(valid_replay_owner_key(&derived));
    assert_eq!(
        derived,
        response_replay_owner_key(Some("principal-1"), Some("thread-1")).unwrap()
    );
    assert_eq!(response_replay_owner_key(None, Some("thread-1")), None);
    assert_eq!(response_replay_owner_key(Some("p"), Some("   ")), None);

    assert!(!replay_scope_matches(
        None,
        None,
        None,
        &ReplayOwner::Missing
    ));
    assert!(replay_scope_matches(None, None, None, &ReplayOwner::Legacy));
    assert!(!replay_scope_matches(
        None,
        Some(&owner_a),
        None,
        &ReplayOwner::Legacy
    ));

    let mut store = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    let empty_req = req_obj(json!({ "input": [] }));
    let output_a = [json!({"type": "message", "role": "assistant", "content": "secret-a"})];

    for invalid_owner in [
        ReplayOwner::Legacy,
        ReplayOwner::Missing,
        ReplayOwner::bound("not-hex"),
    ] {
        store.remember_response(
            &empty_req,
            ResponseSummary {
                id: "resp-compiled",
                output: &output_a,
                status: Some("completed"),
                incomplete_reason: None,
            },
            None,
            RememberOptions {
                force: true,
                compiled_plaintext: true,
                replay_owner: Some(invalid_owner),
                ..Default::default()
            },
        );
    }
    let probe = req_obj(json!({ "previous_response_id": "resp-compiled", "input": [] }));
    assert!(matches!(
        store.expand_previous_response(&probe, None, &ReplayOwner::Legacy),
        ExpandOutcome::Unchanged { failure: None, .. }
    ));

    store.remember_response(
        &empty_req,
        ResponseSummary {
            id: "resp-1",
            output: &output_a,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("own-thread".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner_a)),
            ..Default::default()
        },
    );
    let output_b = [json!({"type": "message", "role": "assistant", "content": "foreign-b"})];
    store.remember_response(
        &empty_req,
        ResponseSummary {
            id: "resp-1",
            output: &output_b,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("own-thread".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner_b)),
            ..Default::default()
        },
    );

    let replay_req = req_obj(json!({ "previous_response_id": "resp-1", "input": [] }));
    let foreign = store.expand_previous_response(
        &replay_req,
        Some("own-thread"),
        &ReplayOwner::bound(&owner_b),
    );
    assert!(matches!(
        foreign,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::ScopeMismatch
    ));
    let own = store.expand_previous_response(
        &replay_req,
        Some("own-thread"),
        &ReplayOwner::bound(&owner_a),
    );
    match own {
        ExpandOutcome::Expanded { body, .. } => {
            let text = serde_json::to_string(&body["input"]).unwrap();
            assert!(text.contains("secret-a"));
            assert!(!text.contains("foreign-b"));
        }
        other => panic!("expected expansion for owner A, got {other:?}"),
    }
}

#[test]
fn owner_refusal_occurs_before_opening_corrupt_spill_and_malformed_snapshot_tombstones() {
    let home = TempHome::new("owner-before-spill");
    let owner_a = owner_hex('a');
    let owner_b = owner_hex('b');
    let cfg = ContinuationStoreConfig {
        max_stored_response_bytes: 512,
        ..Default::default()
    };

    let mut store = ContinuationStore::new(&home.path, cfg.clone());
    let big_output = [json!({
        "type": "message",
        "role": "assistant",
        "content": "private-spill-payload-".repeat(80)
    })];
    store.remember_response(
        &req_obj(json!({ "input": [] })),
        ResponseSummary {
            id: "resp-spill",
            output: &big_output,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("thread-1".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner_a)),
            ..Default::default()
        },
    );
    assert!(store.flush().unwrap());

    let snap: Value =
        serde_json::from_slice(&fs::read(home.path.join("responses-state.json")).unwrap()).unwrap();
    let spill_name = snap["states"][0][1]["spill"]["fileName"]
        .as_str()
        .expect("spill stub")
        .to_owned();
    let spill_path = home.path.join(RESPONSE_SPILL_DIR_NAME).join(&spill_name);
    fs::write(&spill_path, b"corrupt-bytes").unwrap();

    let mut reloaded = ContinuationStore::new(&home.path, cfg);
    let replay_req = req_obj(json!({ "previous_response_id": "resp-spill", "input": [] }));
    let foreign = reloaded.expand_previous_response(
        &replay_req,
        Some("thread-1"),
        &ReplayOwner::bound(&owner_b),
    );
    assert!(matches!(
        foreign,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::ScopeMismatch
    ));
    assert_eq!(reloaded.metrics().spill_read_failures, 0);

    let own = reloaded.expand_previous_response(
        &replay_req,
        Some("thread-1"),
        &ReplayOwner::bound(&owner_a),
    );
    assert!(matches!(
        own,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::SpillCorrupt
    ));
    assert_eq!(reloaded.metrics().spill_read_failures, 1);

    let mut mutated = snap;
    mutated["states"][0][1]["replayOwnerKey"] = json!("malformed-owner");
    fs::write(
        home.path.join("responses-state.json"),
        serde_json::to_vec(&mutated).unwrap(),
    )
    .unwrap();
    let mut reload_bad = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());
    let res =
        reload_bad.expand_previous_response(&replay_req, Some("thread-1"), &ReplayOwner::Legacy);
    assert!(matches!(
        res,
        ExpandOutcome::Unchanged {
            failure: Some(f),
            ..
        } if f.reason == ReplayFailureReason::SpillFailed
    ));
}

#[test]
fn history_expansion_skips_client_resent_overlap_and_gates_unforced_store_false() {
    let home = TempHome::new("expand");
    let owner = owner_hex('c');
    let mut store = ContinuationStore::new(&home.path, ContinuationStoreConfig::default());

    let a = json!({"b": 1, "a": 2.0});
    let b = json!({"a": 2, "b": 1});
    assert_eq!(replay_item_fingerprint(&a), replay_item_fingerprint(&b));
    let huge = json!({"content": "x".repeat(REPLAY_FINGERPRINT_MAX_BYTES + 16)});
    assert_eq!(replay_item_fingerprint(&huge), None);
    assert_eq!(
        client_carried_prefix_length(std::slice::from_ref(&a), &[b]),
        1
    );

    let out = [json!({
        "id": "msg_provider_1",
        "type": "message",
        "role": "assistant",
        "content": "stored reply"
    })];
    store.remember_response(
        &req_obj(json!({ "input": [{"role": "user", "content": "hi"}] })),
        ResponseSummary {
            id: "resp-overlap",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            client_thread_id: Some("t1".to_owned()),
            replay_owner: Some(ReplayOwner::bound(&owner)),
            ..Default::default()
        },
    );

    let resent = req_obj(json!({
        "previous_response_id": "resp-overlap",
        "input": [
            {"content": "hi", "role": "user"},
            {"id": "msg_provider_1", "type": "message", "role": "assistant", "content": "stored reply"},
            {"role": "user", "content": "follow up"}
        ]
    }));
    match store.expand_previous_response(&resent, Some("t1"), &ReplayOwner::bound(&owner)) {
        ExpandOutcome::Expanded {
            body,
            prefix_length,
            restored_prefix_length,
            overlap,
            ..
        } => {
            assert!(overlap);
            assert_eq!(prefix_length, 2);
            assert_eq!(restored_prefix_length, 0);
            assert_eq!(body["input"].as_array().unwrap().len(), 3);
        }
        other => panic!("expected overlap skip, got {other:?}"),
    }

    let call_out = [json!({
        "type": "function_call",
        "call_id": "call_42",
        "name": "lookup",
        "arguments": "{}"
    })];
    store.remember_response(
        &req_obj(json!({ "store": false, "input": "run tool" })),
        ResponseSummary {
            id: "resp-tool",
            output: &call_out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            force: false,
            retain_for_tool_continuation: true,
            ..Default::default()
        },
    );
    let plain_next = req_obj(json!({ "previous_response_id": "resp-tool", "input": "plain text" }));
    assert!(matches!(
        store.expand_previous_response(&plain_next, None, &ReplayOwner::Legacy),
        ExpandOutcome::Unchanged { failure: None, .. }
    ));
    let tool_next = req_obj(json!({
        "previous_response_id": "resp-tool",
        "input": [{"type": "function_call_output", "call_id": "call_42", "output": "ok"}]
    }));
    assert!(matches!(
        store.expand_previous_response(&tool_next, None, &ReplayOwner::Legacy),
        ExpandOutcome::Expanded {
            overlap: false,
            prefix_length: 2,
            ..
        }
    ));
}

#[test]
fn memory_only_mode_performs_zero_disk_writes_and_preserves_existing_files() {
    let home = TempHome::new("memonly");
    let snap_path = home.path.join("responses-state.json");
    let seeded = br#"{"version":2,"states":[["resp-seed",{"createdAt":9999999999999,"items":[{"role":"user","content":"seeded"}]}]]}"#;
    fs::write(&snap_path, seeded).unwrap();

    let mut cfg = ContinuationStoreConfig {
        persistence_mode: PersistenceMode::MemoryOnly,
        max_stored_response_bytes: 256,
        ..Default::default()
    };
    cfg.delta_thresholds.enable_from_bytes = 0;

    let mut store = ContinuationStore::new(&home.path, cfg);
    assert!(store.is_memory_only());
    let probe_seed = req_obj(json!({ "previous_response_id": "resp-seed", "input": "next" }));
    assert!(matches!(
        store.expand_previous_response(&probe_seed, None, &ReplayOwner::Legacy),
        ExpandOutcome::Unchanged { failure: None, .. }
    ));

    let out = [json!({"type": "message", "role": "assistant", "content": "x".repeat(400)})];
    store.remember_response(
        &req_obj(json!({ "input": "prompt" })),
        ResponseSummary {
            id: "resp-oversize",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions {
            force: true,
            ..Default::default()
        },
    );
    assert!(!store.persist_incremental().unwrap());
    assert!(!store.flush().unwrap());
    assert_eq!(store.sweep_orphaned_spills().removed, 0);
    assert_eq!(fs::read(&snap_path).unwrap(), seeded);
    assert!(!home.path.join(RESPONSE_SPILL_DIR_NAME).exists());
    assert!(!delta_journal_path(&snap_path).exists());
}

#[cfg(unix)]
#[test]
fn private_permissions_0600_and_symlink_nofollow_defense() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let home = TempHome::new("security");
    let mut cfg = ContinuationStoreConfig::default();
    cfg.delta_thresholds.enable_from_bytes = 0;
    let mut store = ContinuationStore::new(&home.path, cfg);
    let out = [json!({"type": "message", "role": "assistant", "content": "ok"})];
    store.remember_response(
        &req_obj(json!({ "input": "hello" })),
        ResponseSummary {
            id: "resp-base",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(store.flush().unwrap());
    let snap_mode = fs::symlink_metadata(store.snapshot_path())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(snap_mode, 0o600);

    store.remember_response(
        &req_obj(json!({ "input": "delta" })),
        ResponseSummary {
            id: "resp-delta",
            output: &out,
            status: Some("completed"),
            incomplete_reason: None,
        },
        None,
        RememberOptions::default(),
    );
    assert!(store.persist_incremental().unwrap());
    let jpath = delta_journal_path(&store.snapshot_path());
    assert_eq!(
        fs::symlink_metadata(&jpath).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let payload = ResponseSpillPayload {
        version: RESPONSE_SPILL_VERSION,
        response_id: "resp-sym".to_owned(),
        created_at: 1_700_000_000_000,
        client_thread_id: None,
        replay_owner_key: None,
        items: vec![json!({"role": "user", "content": "real"})],
        lowered_agent_indices: None,
        provider_output_start: Some(0),
        providers: None,
        unforced_store_false: None,
    };
    let spill_ref =
        write_response_spill_durably(&home.path, &payload, MAX_RESPONSE_SPILL_PAYLOAD_BYTES)
            .unwrap();
    let spill_file = home
        .path
        .join(RESPONSE_SPILL_DIR_NAME)
        .join(&spill_ref.file_name);
    assert_eq!(
        fs::symlink_metadata(&spill_file)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let decoy = home.path.join("decoy.json");
    fs::rename(&spill_file, &decoy).unwrap();
    symlink(&decoy, &spill_file).unwrap();
    assert!(
        read_response_spill(
            &home.path,
            "resp-sym",
            &spill_ref,
            MAX_RESPONSE_SPILL_PAYLOAD_BYTES
        )
        .is_err()
    );

    let future_home = TempHome::new("forward");
    let future_snap = future_home.path.join("responses-state.json");
    let future_bytes = br#"{"version":99,"states":[]}"#;
    fs::write(&future_snap, future_bytes).unwrap();
    let mut fstore = ContinuationStore::new(&future_home.path, ContinuationStoreConfig::default());
    assert!(fstore.ensure_loaded());
    assert!(fstore.format_refusal().is_some());
    assert!(fstore.is_memory_only());
    assert!(!fstore.flush().unwrap());
    assert_eq!(fs::read(&future_snap).unwrap(), future_bytes);
}

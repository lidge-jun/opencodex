use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use ocx_host::continuation::reasoning::{
    CodexCredentialArgs, CredentialKind, MAX_REPLAY_AGE_MS, MAX_REPLAY_ENTRIES,
    OPAQUE_BLOB_REJECTION_TTL_MS, OpaqueBlobRejection, OpaqueBlobRejectionEvidence,
    ReasoningIdentityHasher, ReasoningReplayCache, ReasoningReplayIdentity, ReasoningReplayScope,
    TTL_MS, durable_replay_credential_identity, durable_replay_destination_identity,
    reasoning_ciphertext_fingerprint,
};
use ocx_host::continuation::search::{
    BRIDGE_SEARCH_TTL_MS, BridgeSearchReplayCache, BridgeSearchReplayEntry,
    bridge_search_replay_scope,
};
use ocx_host::continuation::thought_signature::{
    THOUGHT_SIGNATURE_MAX_SINGLE_BYTES, THOUGHT_SIGNATURE_TTL_MS, ThoughtSignatureRememberResult,
    ThoughtSignatureStore, extract_thought_signature, is_carryable_signature,
    serialize_extra_content,
};
use serde_json::{Value, json};

struct TempHome {
    path: PathBuf,
}

impl TempHome {
    fn new(label: &str) -> Self {
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix).expect("csprng");
        let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("ocx-p14-18-{label}-{hex}"));
        fs::create_dir_all(&path).expect("create temp home");
        Self { path }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn make_scope(
    principal: Option<&str>,
    thread: &str,
    dest_durable: Option<&str>,
    cred_durable: Option<&str>,
    model: &str,
) -> ReasoningReplayScope {
    ReasoningReplayScope {
        client_principal_id: principal.map(str::to_owned),
        client_thread_id: Some(thread.to_owned()),
        current: Some(ReasoningReplayIdentity {
            provider_name: "google".to_owned(),
            provider_destination_identity: format!("dest:{}", dest_durable.unwrap_or("default")),
            provider_destination_durable_identity: dest_durable.map(str::to_owned),
            adapter_name: "google".to_owned(),
            model_id: model.to_owned(),
            credential_identity: format!("cred:{}", cred_durable.unwrap_or("default")),
            credential_durable_identity: cred_durable.map(str::to_owned),
        }),
    }
}

#[test]
fn reasoning_replay_cache_lru_ttl_dedup_scoping_and_opaque_rejections() {
    let mut cache = ReasoningReplayCache::new();
    let t0 = 1_700_000_000_000i64;
    cache.set_clock_for_tests(Some(t0));

    let scope_a = make_scope(
        Some("p1"),
        "thread-1",
        Some("destination:aaa"),
        Some("credential:111"),
        "deepseek-reasoner",
    );
    let scope_b = make_scope(
        Some("p1"),
        "thread-1",
        Some("destination:aaa"),
        Some("credential:222"),
        "deepseek-reasoner",
    );
    let scope_model_b = make_scope(
        Some("p1"),
        "thread-1",
        Some("destination:aaa"),
        Some("credential:111"),
        "deepseek-v4",
    );

    let blob = "step 1: analyze carefully";
    assert_eq!(
        cache.remember_reasoning_for_call("call_1", blob, Some(&scope_a)),
        Some(blob.to_owned())
    );
    let bytes_after_one = cache.total_bytes();
    assert_eq!(
        cache.remember_reasoning_for_call("call_2", blob, Some(&scope_a)),
        Some(blob.to_owned())
    );
    assert_eq!(cache.total_bytes(), bytes_after_one);
    assert_eq!(cache.entry_count(), 2);

    assert_eq!(
        cache.peek_reasoning_for_call("call_1", Some(&scope_b)),
        None
    );
    assert_eq!(
        cache.peek_reasoning_for_call("call_1", Some(&scope_model_b)),
        None
    );
    assert_eq!(
        cache
            .peek_reasoning_for_call("call_1", Some(&scope_a))
            .as_deref(),
        Some(blob)
    );

    cache.set_clock_for_tests(Some(t0 + TTL_MS - 1_000));
    assert_eq!(
        cache
            .peek_reasoning_for_call("call_1", Some(&scope_a))
            .as_deref(),
        Some(blob)
    );
    cache.set_clock_for_tests(Some(t0 + TTL_MS + 1_000));
    assert_eq!(
        cache
            .peek_reasoning_for_call("call_1", Some(&scope_a))
            .as_deref(),
        Some(blob)
    );
    assert_eq!(
        cache.peek_reasoning_for_call("call_2", Some(&scope_a)),
        None
    );
    cache.set_clock_for_tests(Some(t0 + MAX_REPLAY_AGE_MS));
    assert_eq!(
        cache.peek_reasoning_for_call("call_1", Some(&scope_a)),
        None
    );

    cache.set_clock_for_tests(Some(t0 + MAX_REPLAY_AGE_MS + 1_000));
    for i in 0..(MAX_REPLAY_ENTRIES + 5) {
        cache.remember_reasoning_for_call(&format!("c_{i}"), &format!("r_{i}"), Some(&scope_a));
    }
    assert_eq!(cache.entry_count(), MAX_REPLAY_ENTRIES);
    assert_eq!(cache.peek_reasoning_for_call("c_0", Some(&scope_a)), None);
    assert!(
        cache
            .peek_reasoning_for_call(&format!("c_{}", MAX_REPLAY_ENTRIES + 4), Some(&scope_a))
            .is_some()
    );

    cache.commit_serving_identity(Some(&scope_a));
    assert!(!cache.serving_identity_changed(Some(&scope_a)));
    let model_diff = cache.serving_identity_change(Some(&scope_model_b)).unwrap();
    assert!(model_diff.model_changed);
    assert!(!model_diff.credential_changed);
    assert!(!cache.item_store_changed(Some(&scope_model_b)));
    assert!(cache.item_store_changed(Some(&scope_b)));

    let fp = reasoning_ciphertext_fingerprint("opaque-ciphertext-1");
    cache.remember_opaque_blob_rejection(Some(&scope_a), None, OpaqueBlobRejectionEvidence::Veto);
    assert!(!cache.opaque_blob_rejection_memoized(Some(&scope_a)));

    let mut set = HashSet::new();
    set.insert(fp);
    cache.remember_opaque_blob_rejection(
        Some(&scope_a),
        Some(&set),
        OpaqueBlobRejectionEvidence::Veto,
    );
    assert_eq!(
        cache.get_opaque_blob_rejection(Some(&scope_a)),
        Some(OpaqueBlobRejection::Selective(set))
    );
    cache.remember_opaque_blob_rejection(
        Some(&scope_a),
        None,
        OpaqueBlobRejectionEvidence::SuccessfulRetry,
    );
    assert_eq!(
        cache.get_opaque_blob_rejection(Some(&scope_a)),
        Some(OpaqueBlobRejection::Blanket)
    );
    cache.set_clock_for_tests(Some(
        t0 + MAX_REPLAY_AGE_MS + 1_000 + OPAQUE_BLOB_REJECTION_TTL_MS,
    ));
    assert!(!cache.opaque_blob_rejection_memoized(Some(&scope_a)));

    // Pinned-clock >64-entry tie-eviction must deterministically evict oldest, never newest
    let pinned = t0 + MAX_REPLAY_AGE_MS + 10_000 + OPAQUE_BLOB_REJECTION_TTL_MS;
    cache.set_clock_for_tests(Some(pinned));
    for i in 0..70 {
        let s = make_scope(
            Some("p1"),
            &format!("tie-thread-{i}"),
            Some("destination:aaa"),
            Some("credential:111"),
            "deepseek-reasoner",
        );
        cache.commit_serving_identity(Some(&s));
        cache.remember_opaque_blob_rejection(
            Some(&s),
            None,
            OpaqueBlobRejectionEvidence::SuccessfulRetry,
        );
    }
    let newest_s = make_scope(
        Some("p1"),
        "tie-thread-69",
        Some("destination:aaa"),
        Some("credential:111"),
        "deepseek-reasoner",
    );
    let newest_diff = make_scope(
        Some("p1"),
        "tie-thread-69",
        Some("destination:bbb"),
        Some("credential:111"),
        "deepseek-reasoner",
    );
    let oldest_s = make_scope(
        Some("p1"),
        "tie-thread-0",
        Some("destination:aaa"),
        Some("credential:111"),
        "deepseek-reasoner",
    );
    let oldest_diff = make_scope(
        Some("p1"),
        "tie-thread-0",
        Some("destination:bbb"),
        Some("credential:111"),
        "deepseek-reasoner",
    );
    assert!(cache.serving_identity_changed(Some(&newest_diff)));
    assert!(cache.opaque_blob_rejection_memoized(Some(&newest_s)));
    assert!(!cache.serving_identity_changed(Some(&oldest_diff)));
    assert!(!cache.opaque_blob_rejection_memoized(Some(&oldest_s)));
}

#[test]
fn thought_signature_scoping_conflict_v3_drop_forward_refusal_and_bounds() {
    let home = TempHome::new("tsig");
    let mut store = ThoughtSignatureStore::new(&home.path);
    let t0 = 1_700_000_000_000i64;
    store.set_clock_for_tests(Some(t0));

    let salt = store.salt().expect("minted salt").to_vec();
    assert_eq!(salt.len(), 32);
    assert_eq!(store.salt().unwrap(), salt.as_slice());

    let dest_a =
        durable_replay_destination_identity(Some("https://generativelanguage.googleapis.com/"))
            .unwrap();
    let dest_b = durable_replay_destination_identity(Some("https://vertex.example.test")).unwrap();
    let cred_a = durable_replay_credential_identity(
        CredentialKind::Key,
        Some("sk-key-a"),
        None,
        Some(&salt),
    )
    .unwrap();
    let cred_b = durable_replay_credential_identity(
        CredentialKind::Key,
        Some("sk-key-b"),
        None,
        Some(&salt),
    )
    .unwrap();

    let scope_a = make_scope(
        None,
        "thread-a",
        Some(&dest_a),
        Some(&cred_a),
        "gemini-3.6-flash",
    );
    let scope_diff_cred = make_scope(
        None,
        "thread-a",
        Some(&dest_a),
        Some(&cred_b),
        "gemini-3.6-flash",
    );
    let scope_diff_dest = make_scope(
        None,
        "thread-a",
        Some(&dest_b),
        Some(&cred_a),
        "gemini-3.6-flash",
    );
    let scope_diff_model = make_scope(
        None,
        "thread-a",
        Some(&dest_a),
        Some(&cred_a),
        "gemini-3.6-pro",
    );
    let scope_unscoped = make_scope(None, "thread-a", Some(&dest_a), None, "gemini-3.6-flash");

    let sig = "CiQAx-thought-sig-0123456789";
    assert!(is_carryable_signature(sig));
    assert!(!is_carryable_signature(
        &"x".repeat(THOUGHT_SIGNATURE_MAX_SINGLE_BYTES + 1)
    ));
    let extra = serialize_extra_content(sig).unwrap();
    assert_eq!(extract_thought_signature(&extra).as_deref(), Some(sig));

    assert_eq!(
        store.remember("call_1", sig, Some(&scope_unscoped)),
        ThoughtSignatureRememberResult::Unscoped
    );
    assert_eq!(
        store.remember("call_1", sig, Some(&scope_a)),
        ThoughtSignatureRememberResult::Stored
    );
    assert_eq!(
        store.remember("call_1", sig, Some(&scope_a)),
        ThoughtSignatureRememberResult::AlreadyEqual
    );
    assert_eq!(
        store.remember("call_1", "CiQAx-different-sig", Some(&scope_a)),
        ThoughtSignatureRememberResult::Conflict
    );

    assert_eq!(store.lookup("call_1", Some(&scope_a)).as_deref(), Some(sig));
    assert_eq!(store.lookup("call_1", Some(&scope_diff_cred)), None);
    assert_eq!(store.lookup("call_1", Some(&scope_diff_dest)), None);
    assert_eq!(store.lookup("call_1", Some(&scope_diff_model)), None);

    let mut reloaded = ThoughtSignatureStore::new(&home.path);
    reloaded.set_clock_for_tests(Some(t0 + 1_000));
    assert_eq!(
        reloaded.lookup("call_1", Some(&scope_a)).as_deref(),
        Some(sig)
    );
    reloaded.set_clock_for_tests(Some(t0 + THOUGHT_SIGNATURE_TTL_MS + 1));
    assert_eq!(reloaded.lookup("call_1", Some(&scope_a)), None);

    let store_file = home.path.join("thought-signature-replay.json");
    let mut parsed: Value = serde_json::from_slice(&fs::read(&store_file).unwrap()).unwrap();
    parsed["version"] = json!(3);
    fs::write(&store_file, serde_json::to_vec(&parsed).unwrap()).unwrap();
    let mut v3_reload = ThoughtSignatureStore::new(&home.path);
    v3_reload.set_clock_for_tests(Some(t0 + 1_000));
    assert_eq!(v3_reload.lookup("call_1", Some(&scope_a)), None);
    assert!(v3_reload.format_refusal().is_none());

    let future_bytes = br#"{"version":5,"entries":[]}"#;
    fs::write(&store_file, future_bytes).unwrap();
    let mut v5_reload = ThoughtSignatureStore::new(&home.path);
    v5_reload.set_clock_for_tests(Some(t0 + 1_000));
    assert_eq!(
        v5_reload.remember("call_new", sig, Some(&scope_a)),
        ThoughtSignatureRememberResult::Stored
    );
    assert!(v5_reload.format_refusal().is_some());
    assert_eq!(fs::read(&store_file).unwrap(), future_bytes);
}

#[test]
fn bridge_search_replay_cache_scoping_absolute_ttl_and_bounds() {
    let mut cache = BridgeSearchReplayCache::new();
    let t0 = 1_700_000_000_000i64;
    cache.set_clock_for_tests(Some(t0));

    let scope_a = bridge_search_replay_scope(Some(&make_scope(
        Some("p1"),
        "t1",
        Some("d1"),
        Some("c1"),
        "m1",
    )));
    let scope_b = bridge_search_replay_scope(Some(&make_scope(
        Some("p1"),
        "t1",
        Some("d1"),
        Some("c2"),
        "m1",
    )));
    assert!(scope_a.is_some());
    assert_ne!(scope_a, scope_b);

    let entry = BridgeSearchReplayEntry {
        call_id: "call_ws_1".to_owned(),
        source_item_id: Some("fc_1".to_owned()),
        name: "web_search".to_owned(),
        arguments_text: r#"{"query":"rust"}"#.to_owned(),
        output: "result text".to_owned(),
    };
    cache.remember(scope_a.as_deref(), "ws_cell_1", entry.clone());
    assert_eq!(cache.peek(scope_b.as_deref(), "ws_cell_1"), None);
    assert_eq!(
        cache.peek(scope_a.as_deref(), "ws_cell_1"),
        Some(entry.clone())
    );

    cache.set_clock_for_tests(Some(t0 + BRIDGE_SEARCH_TTL_MS - 1_000));
    assert!(cache.peek(scope_a.as_deref(), "ws_cell_1").is_some());
    cache.set_clock_for_tests(Some(t0 + BRIDGE_SEARCH_TTL_MS));
    assert_eq!(cache.peek(scope_a.as_deref(), "ws_cell_1"), None);

    cache.set_limits_for_tests(2, 512);
    cache.remember(scope_a.as_deref(), "ws_keep", entry.clone());
    let huge = BridgeSearchReplayEntry {
        output: "z".repeat(400),
        ..entry
    };
    cache.remember(scope_a.as_deref(), "ws_huge", huge);
    assert_eq!(cache.len(), 1);
    assert!(cache.peek(scope_a.as_deref(), "ws_keep").is_some());

    let hasher = ReasoningIdentityHasher::new().unwrap();
    let mut headers = HashMap::new();
    headers.insert("Authorization".to_owned(), "Bearer tok-1".to_owned());
    let codex_id = hasher
        .codex_credential_identity(&CodexCredentialArgs {
            headers: Some(&headers),
            account_id: Some("acct-1"),
            ..Default::default()
        })
        .unwrap();
    assert!(codex_id.starts_with("codex:"));
}

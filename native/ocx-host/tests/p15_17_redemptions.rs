use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use ocx_host::ledgers::fs_io::random_hex;
use ocx_host::ledgers::redemptions::{
    ANTHROPIC_RESET_LEASE_MS, ANTHROPIC_RESET_RETRY_WINDOW_MS, AnthropicBeginDecision,
    AnthropicIdentity, CodexAutoRedeemReserveResult, GrokOpenDecision, GrokSettlementInput,
    MAX_GROK_OPERATIONS, RedemptionError, RedemptionLedger, RedemptionRank, merge_anthropic_record,
    merge_codex_auto_redeem_entry, merge_grok_record,
};
use ocx_host::ledgers::redemptions_legacy::{
    AnthropicOperationRecord, AnthropicResetJournal, AnthropicResetStatus,
    CODEX_AUTO_REDEEM_FILENAME, CodexAutoRedeemEntry, CodexAutoRedeemState,
    GROK_COUPON_LEDGER_FILENAME, GROK_RETENTION_MS, GrokCouponOperationRecord, GrokCouponStatus,
    anthropic_org_digest, hash_codex_auto_redeem_account_key, read_anthropic_reset_journal,
    read_codex_auto_redeem_journal, read_grok_coupon_ledger,
};
use serde_json::{Value, json};

fn temp_home(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ocx-p15-17-{prefix}-{}-{}",
        std::process::id(),
        random_hex(6).unwrap()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn p10_41_anthropic_open_maps_to_dispatched_rank_1_and_blocks_duplicate_redemption() {
    assert_eq!(
        RedemptionRank::from_anthropic_status(AnthropicResetStatus::Open).as_u8(),
        1,
        "Anthropic open MUST map to rank 1 (dispatched), never 0"
    );
    assert_eq!(
        RedemptionRank::from_anthropic_status(AnthropicResetStatus::Settled).as_u8(),
        2
    );
    assert_eq!(
        RedemptionRank::from_grok_v2_status(GrokCouponStatus::Open).as_u8(),
        0
    );
    assert_eq!(
        RedemptionRank::from_grok_v2_status(GrokCouponStatus::Attempted).as_u8(),
        1
    );
    assert_eq!(
        RedemptionRank::from_grok_v2_status(GrokCouponStatus::Settled).as_u8(),
        2
    );
    assert_eq!(
        RedemptionRank::from_grok_v2_status(GrokCouponStatus::Failed).as_u8(),
        2
    );
    assert_eq!(
        RedemptionRank::from_codex_auto_redeem_state(CodexAutoRedeemState::Dispatched).as_u8(),
        1
    );
    assert_eq!(
        RedemptionRank::from_codex_auto_redeem_state(CodexAutoRedeemState::Settled).as_u8(),
        2
    );

    let home = temp_home("anthropic-open");
    let now = 1_798_000_000_000i64;
    let org_digest = anthropic_org_digest("Org-UUID-1234");
    assert_eq!(
        org_digest,
        "26ec1c863e6f4eb4062abea3907d6b55b96089200b9a694e4cc0168c2c1fff05"
    );
    // Simulate a TS-written Anthropic ledger containing an `open` operation.
    let ts_legacy = json!({
        "version": 1,
        "operations": {
            "op-existing": {
                "accountId": "acct-1",
                "grantId": "grant-a",
                "orgDigest": org_digest,
                "status": "open",
                "attempts": 1,
                "leaseUntil": now + ANTHROPIC_RESET_LEASE_MS,
                "createdAt": now - 1_000,
                "updatedAt": now - 1_000
            }
        }
    });
    fs::write(
        home.join("anthropic-reset-grant-ledger.json"),
        serde_json::to_string_pretty(&ts_legacy).unwrap(),
    )
    .unwrap();

    let ledger = RedemptionLedger::new(&home);
    // Same operation while lease active -> InFlight (blocked).
    let same = ledger
        .begin_anthropic_reset(
            "anthropic",
            &AnthropicIdentity {
                operation_id: "op-existing".to_owned(),
                account_id: "acct-1".to_owned(),
                grant_id: "grant-a".to_owned(),
                org_digest: org_digest.clone(),
            },
            now,
        )
        .unwrap();
    assert_eq!(same, AnthropicBeginDecision::InFlight);

    // New operation ID on a different grant for the same account -> UnresolvedPrior (blocked).
    let duplicate = ledger
        .begin_anthropic_reset(
            "anthropic",
            &AnthropicIdentity {
                operation_id: "op-second".to_owned(),
                account_id: "acct-1".to_owned(),
                grant_id: "grant-b".to_owned(),
                org_digest,
            },
            now,
        )
        .unwrap();
    assert_eq!(
        duplicate,
        AnthropicBeginDecision::UnresolvedPrior {
            operation_id: "op-existing".to_owned()
        }
    );

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn p10_41_completed_state_never_recedes_on_merge_or_sync() {
    let org = anthropic_org_digest("org-mono");
    let open_rec = AnthropicOperationRecord {
        account_id: "acct-1".to_owned(),
        grant_id: "grant-1".to_owned(),
        org_digest: org.clone(),
        status: AnthropicResetStatus::Open,
        code: None,
        resets_left: None,
        cleared: None,
        attempts: 3,
        lease_until: 500_000,
        created_at: 1_000,
        updated_at: 9_000,
        extra: BTreeMap::new(),
    };
    let settled_rec = AnthropicOperationRecord {
        account_id: "acct-1".to_owned(),
        grant_id: "grant-1".to_owned(),
        org_digest: org.clone(),
        status: AnthropicResetStatus::Settled,
        code: Some("reset".to_owned()),
        resets_left: Some(Some(1)),
        cleared: Some(vec!["5h".to_owned()]),
        attempts: 1,
        lease_until: 0,
        created_at: 1_000,
        updated_at: 2_000,
        extra: BTreeMap::new(),
    };
    assert_eq!(
        merge_anthropic_record(&settled_rec, &open_rec).status,
        AnthropicResetStatus::Settled
    );
    assert_eq!(
        merge_anthropic_record(&open_rec, &settled_rec).status,
        AnthropicResetStatus::Settled
    );

    let grok_open = GrokCouponOperationRecord {
        account_id: "xai-1".to_owned(),
        token_id: Some("tok-1".to_owned()),
        status: GrokCouponStatus::Open,
        code: None,
        token_validity_end: None,
        created_at: 100,
        updated_at: 999,
        extra: BTreeMap::new(),
    };
    let grok_attempted = GrokCouponOperationRecord {
        status: GrokCouponStatus::Attempted,
        updated_at: 500,
        ..grok_open.clone()
    };
    let grok_settled = GrokCouponOperationRecord {
        status: GrokCouponStatus::Settled,
        code: Some("redeemed".to_owned()),
        updated_at: 200,
        ..grok_open.clone()
    };
    assert_eq!(
        merge_grok_record(&grok_settled, &grok_open).status,
        GrokCouponStatus::Settled
    );
    assert_eq!(
        merge_grok_record(&grok_settled, &grok_attempted).status,
        GrokCouponStatus::Settled
    );
    assert_eq!(
        merge_grok_record(&grok_attempted, &grok_open).status,
        GrokCouponStatus::Attempted
    );

    let codex_dispatched = CodexAutoRedeemEntry {
        account_key: hash_codex_auto_redeem_account_key("acct-1"),
        granted_at: "2027-01-01T00:00:00Z".to_owned(),
        expires_at: "2027-01-02T00:00:00Z".to_owned(),
        credit_id: Some("cred-1".to_owned()),
        redeem_request_id: "req-1".to_owned(),
        state: CodexAutoRedeemState::Dispatched,
        updated_at: 9_000,
        extra: BTreeMap::new(),
    };
    let codex_settled = CodexAutoRedeemEntry {
        state: CodexAutoRedeemState::Settled,
        updated_at: 2_000,
        ..codex_dispatched.clone()
    };
    assert_eq!(
        merge_codex_auto_redeem_entry(&codex_settled, &codex_dispatched).state,
        CodexAutoRedeemState::Settled
    );
    assert_eq!(
        merge_codex_auto_redeem_entry(&codex_dispatched, &codex_settled).state,
        CodexAutoRedeemState::Settled
    );

    // Syncing canonical settled with stale legacy open upgrades legacy mirror to settled.
    let home = temp_home("sync-monotonic");
    let now = 1_798_000_000_000i64;
    let ledger = RedemptionLedger::new(&home);
    let id = AnthropicIdentity {
        operation_id: "op-sync-1".to_owned(),
        account_id: "acct-1".to_owned(),
        grant_id: "grant-1".to_owned(),
        org_digest: org.clone(),
    };
    assert_eq!(
        ledger.begin_anthropic_reset("anthropic", &id, now).unwrap(),
        AnthropicBeginDecision::Execute { attempt: 1 }
    );
    ledger
        .settle_anthropic_reset(
            "anthropic",
            "op-sync-1",
            "reset",
            None,
            vec!["5h".to_owned()],
            now + 50,
        )
        .unwrap();

    // Overwrite legacy mirror with an older `open` state (simulating stale TS mirror).
    let stale_legacy = json!({
        "version": 1,
        "operations": {
            "op-sync-1": {
                "accountId": "acct-1",
                "grantId": "grant-1",
                "orgDigest": org,
                "status": "open",
                "attempts": 1,
                "leaseUntil": now + 90_000,
                "createdAt": now,
                "updatedAt": now + 100
            }
        }
    });
    fs::write(
        ledger.anthropic_path("anthropic").unwrap(),
        serde_json::to_string_pretty(&stale_legacy).unwrap(),
    )
    .unwrap();

    let synced = ledger.sync_anthropic("anthropic", now + 200).unwrap();
    assert_eq!(
        synced.operations["op-sync-1"].status,
        AnthropicResetStatus::Settled
    );
    let legacy_after =
        read_anthropic_reset_journal(&ledger.anthropic_path("anthropic").unwrap()).unwrap();
    assert_eq!(
        legacy_after.operations["op-sync-1"].status,
        AnthropicResetStatus::Settled
    );
    // Verify `resetsLeft: null` survived exact round-trip in legacy mirror JSON.
    let raw_legacy: Value = serde_json::from_str(
        &fs::read_to_string(ledger.anthropic_path("anthropic").unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        raw_legacy["operations"]["op-sync-1"]["resetsLeft"],
        Value::Null
    );

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn grok_v1_legacy_conversion_applies_before_merge_and_blocks_reexecution() {
    let home = temp_home("grok-v1");
    let now = 1_798_000_000_000i64;
    let legacy_v1 = json!({
        "version": 1,
        "operations": {
            "op-v1-open": {
                "accountId": "xai-acct",
                "tokenId": "tok-a",
                "status": "open",
                "createdAt": now - 10_000,
                "updatedAt": now - 5_000
            },
            "op-v1-redeem-failed": {
                "accountId": "xai-acct",
                "tokenId": "tok-b",
                "status": "failed",
                "code": "redeem_failed",
                "createdAt": now - 10_000,
                "updatedAt": now - 4_000
            },
            "op-v1-terminal-failed": {
                "accountId": "xai-acct",
                "tokenId": "tok-c",
                "status": "failed",
                "code": "coupon_expired",
                "createdAt": now - 10_000,
                "updatedAt": now - 3_000
            }
        }
    });
    fs::write(
        home.join(GROK_COUPON_LEDGER_FILENAME),
        serde_json::to_string_pretty(&legacy_v1).unwrap(),
    )
    .unwrap();

    let ledger = RedemptionLedger::new(&home);
    let synced = ledger.sync_grok(now).unwrap();
    assert_eq!(synced.version, 2);
    assert_eq!(
        synced.operations["op-v1-open"].status,
        GrokCouponStatus::Attempted
    );
    assert_eq!(synced.operations["op-v1-open"].code, None);
    assert_eq!(
        synced.operations["op-v1-redeem-failed"].status,
        GrokCouponStatus::Attempted
    );
    assert_eq!(synced.operations["op-v1-redeem-failed"].code, None);
    assert_eq!(
        synced.operations["op-v1-terminal-failed"].status,
        GrokCouponStatus::Failed
    );
    assert_eq!(
        synced.operations["op-v1-terminal-failed"].code.as_deref(),
        Some("coupon_expired")
    );

    // Re-opening quarantined v1 `open` MUST replay as Attempted (never Execute).
    let replay = ledger
        .open_grok_coupon("op-v1-open", "xai-acct", Some("tok-a"), now + 100)
        .unwrap();
    assert!(matches!(
        replay,
        GrokOpenDecision::Replay {
            status: GrokCouponStatus::Attempted,
            code: None,
            terminal: false,
            ..
        }
    ));

    // Legacy mirror file was atomically upgraded to v2 on disk.
    let reread = read_grok_coupon_ledger(&home.join(GROK_COUPON_LEDGER_FILENAME)).unwrap();
    assert_eq!(reread.version, 2);
    assert_eq!(
        reread.operations["op-v1-open"].status,
        GrokCouponStatus::Attempted
    );

    // Corrupt v2 ledger where `open` carries a `code` fails closed.
    let bad_home = temp_home("grok-bad-code");
    let bad_json = json!({
        "version": 2,
        "operations": {
            "op-bad": {
                "accountId": "xai-acct",
                "status": "open",
                "code": "redeemed",
                "createdAt": now,
                "updatedAt": now
            }
        }
    });
    fs::write(
        bad_home.join(GROK_COUPON_LEDGER_FILENAME),
        bad_json.to_string(),
    )
    .unwrap();
    assert!(matches!(
        RedemptionLedger::new(&bad_home).sync_grok(now),
        Err(RedemptionError::Corrupt(_))
    ));

    let _ = fs::remove_dir_all(&home);
    let _ = fs::remove_dir_all(&bad_home);
}

#[test]
fn unknown_or_future_format_version_refuses_redemption_without_modifying_files() {
    let now = 1_798_000_000_000i64;

    // 1. Future Anthropic legacy version (v2).
    let h1 = temp_home("fwd-anthropic");
    let anth_path = h1.join("anthropic-reset-grant-ledger.json");
    let anth_bytes = r#"{"version": 2, "operations": {}}"#;
    fs::write(&anth_path, anth_bytes).unwrap();
    let err = RedemptionLedger::new(&h1)
        .begin_anthropic_reset(
            "anthropic",
            &AnthropicIdentity {
                operation_id: "op-1".to_owned(),
                account_id: "acct-1".to_owned(),
                grant_id: "g-1".to_owned(),
                org_digest: anthropic_org_digest("org-1"),
            },
            now,
        )
        .unwrap_err();
    assert!(matches!(err, RedemptionError::ForwardFormat(_)));
    assert_eq!(fs::read_to_string(&anth_path).unwrap(), anth_bytes);

    // 2. Future Grok legacy version (v3).
    let h2 = temp_home("fwd-grok");
    let grok_path = h2.join(GROK_COUPON_LEDGER_FILENAME);
    let grok_bytes = r#"{"version": 3, "operations": {}}"#;
    fs::write(&grok_path, grok_bytes).unwrap();
    let err = RedemptionLedger::new(&h2)
        .open_grok_coupon("op-1", "acct-1", Some("tok-1"), now)
        .unwrap_err();
    assert!(matches!(err, RedemptionError::ForwardFormat(_)));
    assert_eq!(fs::read_to_string(&grok_path).unwrap(), grok_bytes);

    // 3. Future Codex auto-redeem minReader (minReader: 2 with version: 1).
    let h3 = temp_home("fwd-codex");
    let codex_path = h3.join(CODEX_AUTO_REDEEM_FILENAME);
    let codex_bytes = r#"{"version": 1, "minReader": 2, "entries": []}"#;
    fs::write(&codex_path, codex_bytes).unwrap();
    let err = RedemptionLedger::new(&h3)
        .reserve_codex_auto_redeem(
            "aabbccddeeff",
            "2027-01-01T00:00:00Z",
            "2027-01-02T00:00:00Z",
            Some("cred-1"),
            "req-1",
            now,
        )
        .unwrap_err();
    assert!(matches!(err, RedemptionError::ForwardFormat(_)));
    assert_eq!(fs::read_to_string(&codex_path).unwrap(), codex_bytes);

    // 4. Future canonical file version (v2).
    let h4 = temp_home("fwd-canonical");
    let canon_path = RedemptionLedger::new(&h4).canonical_path();
    let canon_bytes = r#"{"version": 2, "grok": {}}"#;
    fs::write(&canon_path, canon_bytes).unwrap();
    let err = RedemptionLedger::new(&h4).sync_grok(now).unwrap_err();
    assert!(matches!(err, RedemptionError::ForwardFormat(_)));
    assert_eq!(fs::read_to_string(&canon_path).unwrap(), canon_bytes);

    for h in [h1, h2, h3, h4] {
        let _ = fs::remove_dir_all(h);
    }
}

#[test]
fn cross_engine_ts_rust_roundtrip_and_grok_retention_before_capacity() {
    let home = temp_home("roundtrip");
    let now = 1_798_000_000_000i64;
    let ledger = RedemptionLedger::new(&home);

    // ChatGPT auto-redeem: TS-format unnamed reservation blocks relabeling & round-trips.
    let acct_key = hash_codex_auto_redeem_account_key("acct-main");
    assert_eq!(acct_key, "31dfab0224b2");
    let ts_codex = json!({
        "version": 1,
        "entries": [{
            "accountKey": acct_key,
            "grantedAt": "2027-01-01T00:00:00Z",
            "expiresAt": "2027-01-02T00:00:00Z",
            "redeemRequestId": "ts-req-1",
            "state": "dispatched",
            "updatedAt": now - 1_000
        }]
    });
    fs::write(
        home.join(CODEX_AUTO_REDEEM_FILENAME),
        serde_json::to_string_pretty(&ts_codex).unwrap(),
    )
    .unwrap();
    let res = ledger
        .reserve_codex_auto_redeem(
            &acct_key,
            "2027-01-01T00:00:00Z",
            "2027-01-02T00:00:00Z",
            Some("cred-later"),
            "rust-req-2",
            now,
        )
        .unwrap();
    match res {
        CodexAutoRedeemReserveResult::Execute(entry) => {
            assert_eq!(entry.redeem_request_id, "ts-req-1");
            assert_eq!(entry.credit_id, None);
        }
        other => panic!("expected legacy unnamed reuse, got {other:?}"),
    }
    assert!(
        ledger
            .settle_codex_auto_redeem(&acct_key, "ts-req-1", now + 500)
            .unwrap()
    );
    let codex_disk =
        read_codex_auto_redeem_journal(&home.join(CODEX_AUTO_REDEEM_FILENAME)).unwrap();
    assert_eq!(codex_disk.entries.len(), 1);
    assert_eq!(codex_disk.entries[0].state, CodexAutoRedeemState::Settled);

    // Grok: fill 256 stale entries (> 30 days old); opening a new op prunes BEFORE capacity check.
    let mut stale_ops = serde_json::Map::new();
    for i in 0..MAX_GROK_OPERATIONS {
        stale_ops.insert(
            format!("stale-{i}"),
            json!({
                "accountId": "xai-1",
                "status": "settled",
                "code": "redeemed",
                "createdAt": now - GROK_RETENTION_MS - 10_000,
                "updatedAt": now - GROK_RETENTION_MS - 1
            }),
        );
    }
    fs::write(
        home.join(GROK_COUPON_LEDGER_FILENAME),
        json!({"version": 2, "operations": stale_ops}).to_string(),
    )
    .unwrap();
    assert!(matches!(
        ledger
            .open_grok_coupon("fresh-op", "xai-1", Some("tok-9"), now)
            .unwrap(),
        GrokOpenDecision::Execute { .. }
    ));
    assert!(
        ledger
            .mark_grok_attempt("fresh-op", "tok-9", Some(now + 86_400_000), now + 10)
            .unwrap()
    );
    assert!(
        ledger
            .settle_grok_coupon(
                &GrokSettlementInput {
                    operation_id: "fresh-op",
                    account_id: "xai-1",
                    token_id: Some("tok-9"),
                    expected_status: GrokCouponStatus::Attempted,
                    final_status: GrokCouponStatus::Settled,
                    code: "redeemed",
                },
                now + 20,
            )
            .unwrap()
    );
    let grok_raw: Value =
        serde_json::from_str(&fs::read_to_string(home.join(GROK_COUPON_LEDGER_FILENAME)).unwrap())
            .unwrap();
    assert_eq!(grok_raw["version"], 2);
    assert_eq!(grok_raw["operations"]["fresh-op"]["status"], "settled");
    assert_eq!(grok_raw["operations"]["fresh-op"]["code"], "redeemed");

    // Terminal Grok records are immutable and illegal transitions are rejected.
    assert!(
        !ledger
            .settle_grok_coupon(
                &GrokSettlementInput {
                    operation_id: "fresh-op",
                    account_id: "xai-1",
                    token_id: Some("tok-9"),
                    expected_status: GrokCouponStatus::Settled,
                    final_status: GrokCouponStatus::Failed,
                    code: "tampered",
                },
                now + 30,
            )
            .unwrap()
    );
    assert!(matches!(
        ledger
            .open_grok_coupon("open-no-tok", "xai-1", None, now + 31)
            .unwrap(),
        GrokOpenDecision::Execute { .. }
    ));
    assert!(
        !ledger
            .settle_grok_coupon(
                &GrokSettlementInput {
                    operation_id: "open-no-tok",
                    account_id: "xai-1",
                    token_id: None,
                    expected_status: GrokCouponStatus::Open,
                    final_status: GrokCouponStatus::Settled,
                    code: "redeemed",
                },
                now + 32,
            )
            .unwrap()
    );
    assert!(
        ledger
            .settle_grok_coupon(
                &GrokSettlementInput {
                    operation_id: "open-no-tok",
                    account_id: "xai-1",
                    token_id: None,
                    expected_status: GrokCouponStatus::Open,
                    final_status: GrokCouponStatus::Failed,
                    code: "no_coupon",
                },
                now + 33,
            )
            .unwrap()
    );

    // Anthropic retry window & lease release round-trip.
    let anth_id = AnthropicIdentity {
        operation_id: "anth-op-1".to_owned(),
        account_id: "acct-a".to_owned(),
        grant_id: "grant-1".to_owned(),
        org_digest: anthropic_org_digest("org-roundtrip"),
    };
    assert_eq!(
        ledger
            .begin_anthropic_reset("anthropic", &anth_id, now)
            .unwrap(),
        AnthropicBeginDecision::Execute { attempt: 1 }
    );
    ledger
        .release_anthropic_lease("anthropic", "anth-op-1", now + 1_000)
        .unwrap();
    assert_eq!(
        ledger
            .begin_anthropic_reset("anthropic", &anth_id, now + 1_000)
            .unwrap(),
        AnthropicBeginDecision::Execute { attempt: 2 }
    );
    assert_eq!(
        ledger
            .begin_anthropic_reset(
                "anthropic",
                &anth_id,
                now + ANTHROPIC_RESET_RETRY_WINDOW_MS + 1
            )
            .unwrap(),
        AnthropicBeginDecision::Expired
    );
    let anth_disk: AnthropicResetJournal =
        read_anthropic_reset_journal(&ledger.anthropic_path("anthropic").unwrap()).unwrap();
    assert_eq!(anth_disk.operations["anth-op-1"].attempts, 2);

    // Path traversal / unknown Anthropic instance ids are rejected before touching disk.
    for bad in ["../escape", "a/b", "", "anthropic3"] {
        assert!(matches!(
            ledger.sync_anthropic(bad, now),
            Err(RedemptionError::Corrupt(_))
        ));
    }

    let _ = fs::remove_dir_all(&home);
}

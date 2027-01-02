use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use ocx_host::ledgers::fs_io::{PrivateIoError, random_hex};
use ocx_host::ledgers::spend::{
    SpendDenial, SpendReservationDecision, SpendReservationLedger, SpendReservationPolicy,
    SpendReservationRequest, SpendScopeLimit, SpendScopes, SpendUsage,
};
use ocx_host::ledgers::spend_journal::{
    OwnedFileSpendJournal, SPEND_LEDGER_JOURNAL_FILENAME, SPEND_LEDGER_SALT_FILENAME, SpendJournal,
    SpendJournalError, SpendScope, UnparsedLineClass, classify_unparsed_line, hash_spend_alias,
    is_ignorable_spend_journal_record, load_or_create_spend_ledger_salt,
    parse_spend_journal_record,
};
use ocx_host::ledgers::spend_owner::{SpendLedgerOwnerErrorCode, SpendLedgerOwnerRegistry};
use serde_json::Value;

fn temp_home(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ocx-p15-19-{prefix}-{}-{}",
        std::process::id(),
        random_hex(6).unwrap()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn open_file_ledger(
    registry: &SpendLedgerOwnerRegistry,
    policy: SpendReservationPolicy,
    now_ms: u64,
) -> SpendReservationLedger<OwnedFileSpendJournal> {
    let journal_storage = registry
        .mint_storage(SPEND_LEDGER_JOURNAL_FILENAME)
        .unwrap();
    let salt_storage = registry.mint_storage(SPEND_LEDGER_SALT_FILENAME).unwrap();
    let salt = load_or_create_spend_ledger_salt(&salt_storage).unwrap();
    let journal = OwnedFileSpendJournal::new(journal_storage).unwrap();
    SpendReservationLedger::open(journal, salt, policy, now_ms).unwrap()
}

fn policy_with_root(max_tokens: u64) -> SpendReservationPolicy {
    SpendReservationPolicy {
        root: SpendScopeLimit {
            max_tokens: Some(max_tokens),
        },
        ..SpendReservationPolicy::default()
    }
}

#[test]
fn zero_overspend_across_crash_at_every_persistence_checkpoint() {
    let home = temp_home("crash-checkpoints");
    let now = 1_798_500_000_000u64;
    let policy = policy_with_root(1_000);

    // Checkpoint 1: crash right after `reserve` (before dispatch) -> replay moves to `lost`.
    {
        let reg = SpendLedgerOwnerRegistry::new();
        let _lease = reg.acquire(&home).unwrap();
        let mut ledger = open_file_ledger(&reg, policy.clone(), now);
        let d = ledger
            .reserve(&SpendReservationRequest {
                send_id: "s1".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("root-1".to_owned()),
                    ..Default::default()
                },
                input_tokens: 400,
                output_ceiling_tokens: 200,
                at: now,
                already_sent: false,
            })
            .unwrap();
        assert!(matches!(
            d,
            SpendReservationDecision::Reserved {
                tokens: 600,
                durable: true,
                ..
            }
        ));
    }

    // Restart after checkpoint 1: 600 tokens MUST remain accounted as `unresolved`; 500 more denied!
    {
        let reg = SpendLedgerOwnerRegistry::new();
        let _lease = reg.acquire(&home).unwrap();
        let mut ledger = open_file_ledger(&reg, policy.clone(), now + 10);
        let snap = ledger.snapshot(SpendScope::Root, "root-1").unwrap();
        assert_eq!(snap.settled, 0);
        assert_eq!(snap.reserved, 0);
        assert_eq!(snap.unresolved, 600);

        let denied = ledger
            .reserve(&SpendReservationRequest {
                send_id: "s2".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("root-1".to_owned()),
                    ..Default::default()
                },
                input_tokens: 300,
                output_ceiling_tokens: 200,
                at: now + 20,
                already_sent: false,
            })
            .unwrap();
        assert!(matches!(
            denied,
            SpendReservationDecision::Denied(SpendDenial::SpendLimitExceeded {
                projected: 1_100,
                limit: 1_000,
                ..
            })
        ));

        // Checkpoint 2: reserve 300, dispatch, then crash before settle -> 300 becomes unresolved.
        assert!(matches!(
            ledger
                .reserve(&SpendReservationRequest {
                    send_id: "s3".to_owned(),
                    scopes: SpendScopes {
                        root_id: Some("root-1".to_owned()),
                        ..Default::default()
                    },
                    input_tokens: 200,
                    output_ceiling_tokens: 100,
                    at: now + 30,
                    already_sent: false,
                })
                .unwrap(),
            SpendReservationDecision::Reserved { tokens: 300, .. }
        ));
        assert!(ledger.mark_dispatched("s3", now + 31).unwrap());
        // Cannot abandon after dispatch.
        assert!(!ledger.abandon("s3", now + 32).unwrap());
    }

    // Restart after checkpoint 2: unresolved is 600 + 300 = 900.
    // Checkpoint 3 & 4: reserve 100 -> settle 80; reserve 20 -> abandon -> compact -> restart.
    {
        let reg = SpendLedgerOwnerRegistry::new();
        let _lease = reg.acquire(&home).unwrap();
        let mut ledger = open_file_ledger(&reg, policy.clone(), now + 100);
        let snap = ledger.snapshot(SpendScope::Root, "root-1").unwrap();
        assert_eq!(snap.unresolved, 900);

        assert!(matches!(
            ledger
                .reserve(&SpendReservationRequest {
                    send_id: "s4".to_owned(),
                    scopes: SpendScopes {
                        root_id: Some("root-1".to_owned()),
                        ..Default::default()
                    },
                    input_tokens: 50,
                    output_ceiling_tokens: 50,
                    at: now + 110,
                    already_sent: false,
                })
                .unwrap(),
            SpendReservationDecision::Reserved { tokens: 100, .. }
        ));
        assert!(ledger.mark_dispatched("s4", now + 111).unwrap());
        assert!(
            ledger
                .settle(
                    "s4",
                    SpendUsage {
                        input_tokens: 50,
                        output_tokens: 30,
                    },
                    now + 112,
                )
                .unwrap()
        );
        // Reserve 20 and abandon before dispatch -> released.
        assert!(matches!(
            ledger
                .reserve(&SpendReservationRequest {
                    send_id: "s5".to_owned(),
                    scopes: SpendScopes {
                        root_id: Some("root-1".to_owned()),
                        ..Default::default()
                    },
                    input_tokens: 20,
                    output_ceiling_tokens: 0,
                    at: now + 113,
                    already_sent: false,
                })
                .unwrap(),
            SpendReservationDecision::Reserved { .. }
        ));
        assert!(ledger.abandon("s5", now + 114).unwrap());
        assert!(ledger.compact_now(now + 115).unwrap());

        // Verify checkpoint JSONL omits `poolContinuity` (TS Contract C).
        let compacted = fs::read_to_string(home.join(SPEND_LEDGER_JOURNAL_FILENAME)).unwrap();
        let cp: Value = serde_json::from_str(compacted.trim()).unwrap();
        assert_eq!(cp["kind"], "checkpoint");
        assert!(cp.get("poolContinuity").is_none());
    }

    // Restart after compaction: settled=80, unresolved=900, total=980. Only <= 20 admitted!
    {
        let reg = SpendLedgerOwnerRegistry::new();
        let _lease = reg.acquire(&home).unwrap();
        let mut ledger = open_file_ledger(&reg, policy, now + 200);
        let snap = ledger.snapshot(SpendScope::Root, "root-1").unwrap();
        assert_eq!(snap.settled, 80);
        assert_eq!(snap.unresolved, 900);
        assert_eq!(snap.reserved, 0);
        let denied = ledger
            .reserve(&SpendReservationRequest {
                send_id: "s6".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("root-1".to_owned()),
                    ..Default::default()
                },
                input_tokens: 21,
                output_ceiling_tokens: 0,
                at: now + 210,
                already_sent: false,
            })
            .unwrap();
        assert!(matches!(
            denied,
            SpendReservationDecision::Denied(SpendDenial::SpendLimitExceeded { .. })
        ));
    }

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn single_engine_owner_claim_contention_conflict_and_generation_fencing() {
    let home1 = temp_home("owner-1");
    let home2 = temp_home("owner-2");

    let engine_a = SpendLedgerOwnerRegistry::new();
    let engine_b = SpendLedgerOwnerRegistry::new();

    let lease_a = engine_a.acquire(&home1).unwrap();
    // Second engine trying to own the same home gets BUSY via OS `File::try_lock()`.
    let busy = engine_b.acquire(&home1).err().expect("expected BUSY");
    assert_eq!(busy.code, SpendLedgerOwnerErrorCode::Busy);

    // Same engine trying to acquire a different home gets HOME_CONFLICT.
    let conflict = engine_a.acquire(&home2).err().expect("expected conflict");
    assert_eq!(conflict.code, SpendLedgerOwnerErrorCode::HomeConflict);

    // Path traversal refused in mint_storage.
    let bad = engine_a
        .mint_storage("../escape.jsonl")
        .err()
        .expect("expected traversal refusal");
    assert_eq!(bad.code, SpendLedgerOwnerErrorCode::Unavailable);

    // Mint storage token under generation 1, then release & reacquire (generation 2).
    let stale_storage = engine_a
        .mint_storage(SPEND_LEDGER_JOURNAL_FILENAME)
        .unwrap();
    assert!(stale_storage.assert_owned().is_ok());
    lease_a.release();

    // Now engine_b can acquire; engine_a's stale storage token is refused.
    let lease_b = engine_b.acquire(&home1).unwrap();
    assert_eq!(
        stale_storage.assert_owned().unwrap_err().code,
        SpendLedgerOwnerErrorCode::NotHeld
    );
    lease_b.release();

    // Even after engine_a reacquires the SAME home, generation 1 token stays stale!
    let _lease_a2 = engine_a.acquire(&home1).unwrap();
    assert_eq!(
        stale_storage.assert_owned().unwrap_err().code,
        SpendLedgerOwnerErrorCode::NotHeld
    );

    #[cfg(unix)]
    {
        use ocx_host::ledgers::spend_owner::SPEND_LEDGER_OWNER_LOCK_FILENAME;
        let sym_home = temp_home("owner-symlink");
        let target = sym_home.join("real.txt");
        fs::write(&target, b"x").unwrap();
        std::os::unix::fs::symlink(&target, sym_home.join(SPEND_LEDGER_OWNER_LOCK_FILENAME))
            .unwrap();
        let sym_engine = SpendLedgerOwnerRegistry::new();
        let err = sym_engine
            .acquire(&sym_home)
            .err()
            .expect("symlink refused");
        assert_eq!(err.code, SpendLedgerOwnerErrorCode::Unavailable);
        let _ = fs::remove_dir_all(&sym_home);
    }

    let _ = fs::remove_dir_all(&home1);
    let _ = fs::remove_dir_all(&home2);
}

struct MemoryJournal {
    lines: Vec<String>,
    fail_appends: bool,
}

impl SpendJournal for MemoryJournal {
    fn read_lines(&mut self) -> Result<Vec<String>, SpendJournalError> {
        Ok(self.lines.clone())
    }
    fn append_line(&mut self, line: &str) -> Result<(), SpendJournalError> {
        if self.fail_appends {
            return Err(SpendJournalError::Io(PrivateIoError::Io(io::Error::other(
                "disk full",
            ))));
        }
        self.lines.push(line.to_owned());
        Ok(())
    }
    fn rewrite_lines(&mut self, lines: &[String]) -> Result<(), SpendJournalError> {
        self.lines = lines.to_vec();
        Ok(())
    }
}

#[test]
fn distinguishes_truncated_final_line_from_complete_unknown_record_and_ignorable() {
    // 1. Truncated final JSON line -> TornTail (dropped quietly).
    assert_eq!(
        classify_unparsed_line(r#"{"v":1,"kind":"reserve","send":"abc"#, true),
        UnparsedLineClass::TornTail
    );
    // Same malformed JSON in the middle -> Corrupt!
    assert_eq!(
        classify_unparsed_line(r#"{"v":1,"kind":"reserve","send":"abc"#, false),
        UnparsedLineClass::Corrupt
    );
    // 2. Complete JSON unknown/invalid final line -> Corrupt (NEVER silently dropped!).
    assert_eq!(
        classify_unparsed_line(
            r#"{"v":2,"kind":"future_charge","tokens":500,"at":1}"#,
            true
        ),
        UnparsedLineClass::Corrupt
    );
    assert_eq!(
        classify_unparsed_line("null", true),
        UnparsedLineClass::Corrupt
    );
    // 3. `ignorable: true` non-accounting record -> Ignorable.
    assert!(is_ignorable_spend_journal_record(
        r#"{"v":2,"kind":"telemetry_marker","ignorable":true}"#
    ));
    // 4. `ignorable: true` on ANY accounting kind MUST NOT be ignored!
    assert!(!is_ignorable_spend_journal_record(
        r#"{"v":2,"kind":"reserve","ignorable":true,"send":"a","targets":[],"tokens":10,"at":1}"#
    ));
    assert_eq!(
        classify_unparsed_line(
            r#"{"v":2,"kind":"reserve","ignorable":true,"send":"a","targets":[],"tokens":10,"at":1}"#,
            true
        ),
        UnparsedLineClass::Corrupt
    );

    let salt = "a".repeat(64);
    let valid_line = r#"{"v":1,"kind":"reserve","send":"s1","targets":[{"scope":"root","alias":"r1"}],"tokens":50,"at":10}"#;

    // Torn tail only -> corrupt_records == 0, admission works.
    let mut torn_ledger = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![valid_line.to_owned(), r#"{"v":1,"kind":"set"#.to_owned()],
            fail_appends: false,
        },
        salt.clone(),
        policy_with_root(100),
        100,
    )
    .unwrap();
    assert_eq!(torn_ledger.corrupt_records(), 0);
    assert!(matches!(
        torn_ledger
            .reserve(&SpendReservationRequest {
                send_id: "new-ok".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("other".to_owned()),
                    ..Default::default()
                },
                input_tokens: 10,
                output_ceiling_tokens: 0,
                at: 110,
                already_sent: false,
            })
            .unwrap(),
        SpendReservationDecision::Reserved { .. }
    ));

    // Complete unknown final record -> corrupt_records == 1, enforced ceiling refuses closed!
    let mut unknown_final = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![
                valid_line.to_owned(),
                r#"{"v":2,"kind":"future_spend","tokens":999,"at":11}"#.to_owned(),
            ],
            fail_appends: false,
        },
        salt.clone(),
        policy_with_root(100),
        100,
    )
    .unwrap();
    assert_eq!(unknown_final.corrupt_records(), 1);
    assert!(unknown_final.degraded());
    assert!(matches!(
        unknown_final
            .reserve(&SpendReservationRequest {
                send_id: "blocked".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("other".to_owned()),
                    ..Default::default()
                },
                input_tokens: 10,
                output_ceiling_tokens: 0,
                at: 110,
                already_sent: false,
            })
            .unwrap(),
        SpendReservationDecision::Denied(SpendDenial::JournalCorrupt { corrupt_records: 1 })
    ));

    // Durability BEFORE admission: failed append refuses enforced reserve.
    let mut disk_full = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![],
            fail_appends: true,
        },
        salt,
        policy_with_root(100),
        100,
    )
    .unwrap();
    assert!(matches!(
        disk_full
            .reserve(&SpendReservationRequest {
                send_id: "no-disk".to_owned(),
                scopes: SpendScopes {
                    root_id: Some("r".to_owned()),
                    ..Default::default()
                },
                input_tokens: 10,
                output_ceiling_tokens: 0,
                at: 110,
                already_sent: false,
            })
            .unwrap(),
        SpendReservationDecision::Denied(SpendDenial::ReserveNotDurable { .. })
    ));
    assert!(!disk_full.knows("no-disk"));
}

#[test]
fn ts_spend_ledger_jsonl_fixtures_and_pool_continuity_parity() {
    // Load the real checked-in TS fixture from `tests/fixtures/homes/v2.100.38/linux-x64/clean/`.
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let fixture_dir = repo_root.join("tests/fixtures/homes/v2.100.38/linux-x64/clean");
    let raw_jsonl = fs::read_to_string(fixture_dir.join(SPEND_LEDGER_JOURNAL_FILENAME)).unwrap();
    let salt = fs::read_to_string(fixture_dir.join(SPEND_LEDGER_SALT_FILENAME))
        .unwrap()
        .trim()
        .to_owned();
    let lines: Vec<String> = raw_jsonl
        .lines()
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect();
    assert!(!lines.is_empty());
    for line in &lines {
        assert!(
            parse_spend_journal_record(line).is_some(),
            "failed to parse TS fixture line: {line}"
        );
    }

    // Open fixture in Rust with observe-only policy -> zero corrupt records!
    let ledger = SpendReservationLedger::open(
        MemoryJournal {
            lines: lines.clone(),
            fail_appends: false,
        },
        salt.clone(),
        SpendReservationPolicy::default(),
        1_798_400_000_000,
    )
    .unwrap();
    assert_eq!(ledger.corrupt_records(), 0);
    assert!(ledger.has_unbound_positive_pool_history());

    // Unbound positive pool history overlays any candidate provider when pool ceiling is enforced.
    let mut bounded = SpendReservationLedger::open(
        MemoryJournal {
            lines,
            fail_appends: false,
        },
        salt.clone(),
        SpendReservationPolicy {
            canonical_provider_ids: Some(vec!["openai".to_owned()]),
            pool: SpendScopeLimit {
                max_tokens: Some(30),
            },
            ..SpendReservationPolicy::default()
        },
        1_798_400_000_000,
    )
    .unwrap();
    // Fixture settled 14 + 14 = 28 tokens under unbound pool alias `1f097c...`.
    // Adding 5 tokens to `openai` projects 28 + 5 = 33 > 30 with `includes_unbound_pool_history = true`.
    let denied = bounded
        .reserve(&SpendReservationRequest {
            send_id: "over-pool".to_owned(),
            scopes: SpendScopes {
                pool_id: Some("openai".to_owned()),
                ..Default::default()
            },
            input_tokens: 5,
            output_ceiling_tokens: 0,
            at: 1_798_400_000_100,
            already_sent: false,
        })
        .unwrap();
    assert!(matches!(
        denied,
        SpendReservationDecision::Denied(SpendDenial::SpendLimitExceeded {
            scope: SpendScope::Pool,
            projected: 33,
            limit: 30,
            includes_unbound_pool_history: true,
            ..
        })
    ));

    // Pool aliases without `canonical_provider_ids` must NOT falsely fail pool continuity.
    let mut valid_aliases = BTreeMap::new();
    valid_aliases.insert(
        "0123456789abcdef0123456789abcdef".to_owned(),
        "openai".to_owned(),
    );
    let mut unrostered = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![],
            fail_appends: false,
        },
        salt.clone(),
        SpendReservationPolicy {
            pool_aliases: Some(valid_aliases),
            canonical_provider_ids: None,
            pool: SpendScopeLimit {
                max_tokens: Some(100),
            },
            ..SpendReservationPolicy::default()
        },
        1_798_400_000_000,
    )
    .unwrap();
    assert_eq!(unrostered.check_pool_continuity(), None);
    assert!(matches!(
        unrostered
            .reserve(&SpendReservationRequest {
                send_id: "unrostered-ok".to_owned(),
                scopes: SpendScopes {
                    pool_id: Some("anthropic".to_owned()),
                    ..Default::default()
                },
                input_tokens: 10,
                output_ceiling_tokens: 10,
                at: 1_798_400_000_001,
                already_sent: false,
            })
            .unwrap(),
        SpendReservationDecision::Reserved { .. }
    ));

    // Owned pool alias conflict fails closed (`PoolHistoryUnresolved`).
    assert_eq!(
        hash_spend_alias(&"a".repeat(64), "pool", "openai"),
        "44f5732dcabd2e34cb9098ef9e5b6ee2"
    );
    let owned_alias = hash_spend_alias(&salt, "pool", "openai");
    let mut bad_aliases = BTreeMap::new();
    bad_aliases.insert(owned_alias, "anthropic".to_owned());
    let conflict_ledger = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![],
            fail_appends: false,
        },
        salt,
        SpendReservationPolicy {
            pool_aliases: Some(bad_aliases),
            canonical_provider_ids: Some(vec!["openai".to_owned(), "anthropic".to_owned()]),
            pool: SpendScopeLimit {
                max_tokens: Some(100),
            },
            ..SpendReservationPolicy::default()
        },
        1_798_400_000_000,
    )
    .unwrap();
    assert_eq!(
        conflict_ledger.check_pool_continuity(),
        Some(SpendDenial::PoolHistoryUnresolved)
    );

    // Active 0-token pool reservation pins its entire resolved pool group against forced eviction.
    let old_alias = "fedcba9876543210fedcba9876543210".to_owned();
    let mut group_aliases = BTreeMap::new();
    group_aliases.insert(old_alias.clone(), "openai".to_owned());
    let seed_line = format!(
        r#"{{"v":1,"kind":"checkpoint","at":10,"scopes":[{{"scope":"pool","alias":"{old_alias}","settled":40,"unresolved":0,"seenAt":10}}],"sends":[]}}"#
    );
    let mut pinned = SpendReservationLedger::open(
        MemoryJournal {
            lines: vec![seed_line],
            fail_appends: false,
        },
        "b".repeat(64),
        SpendReservationPolicy {
            pool_aliases: Some(group_aliases),
            canonical_provider_ids: Some(vec!["openai".to_owned()]),
            pool: SpendScopeLimit {
                max_tokens: Some(100),
            },
            max_tracked_scopes: Some(2),
            ..SpendReservationPolicy::default()
        },
        20,
    )
    .unwrap();
    // Open a live 0-token reservation on `openai`, pinning its group (including `old_alias`).
    assert!(matches!(
        pinned
            .reserve(&SpendReservationRequest {
                send_id: "zero-pin".to_owned(),
                scopes: SpendScopes {
                    pool_id: Some("openai".to_owned()),
                    ..Default::default()
                },
                input_tokens: 0,
                output_ceiling_tokens: 0,
                at: 25,
                already_sent: false,
            })
            .unwrap(),
        SpendReservationDecision::Reserved { .. }
    ));
    // Adding a 3rd scope exceeds max_tracked_scopes=2; `old_alias` is pinned so capacity fails closed!
    let cap = pinned
        .reserve(&SpendReservationRequest {
            send_id: "pressure".to_owned(),
            scopes: SpendScopes {
                root_id: Some("new-root".to_owned()),
                ..Default::default()
            },
            input_tokens: 1,
            output_ceiling_tokens: 0,
            at: 30,
            already_sent: false,
        })
        .unwrap();
    assert!(matches!(
        cap,
        SpendReservationDecision::Denied(SpendDenial::TrackingCapacityExhausted { .. })
    ));
    assert_eq!(
        pinned.snapshot(SpendScope::Pool, "openai").unwrap().settled,
        40
    );
}

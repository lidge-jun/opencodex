use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use ocx_host::ledgers::fs_io::random_hex;
use ocx_host::ledgers::key_budgets::{
    API_KEY_BUDGETS_JSON_FILENAME, API_KEY_BUDGETS_MIGRATION_FILENAME,
    API_KEY_BUDGETS_SQLITE_FILENAME, API_KEY_BUDGETS_UNWRITTEN_FILENAME, ApiKeyBudgetRule,
    ApiKeyBudgetRuntime, ApiKeyBudgetStore, ApiKeyStatus, BucketShare, BucketTable, BudgetMetric,
    BudgetPeriod, BudgetTarget, BudgetUnavailableReason, KeyBudgetStoreError, KeyUsageAlias,
    KeyUsageBucket, KeyUsageIncrement, MigratedBudget, MigrationIntentFile, SavedUnwrittenRequest,
    UnwrittenBudgetFile, api_key_status, bucket_share, budget_covers_destination,
    budget_period_bounds, budget_provider_key, cost_usd_to_micro_usd, format_iso8601_utc_ms,
    intent_reaches, parse_iso8601_instant_ms, same_budget_provider, usd_to_micro_usd, utc_day_key,
    write_migration_intent_file, write_unwritten_file,
};
use serde_json::{Value, json};

fn temp_home(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ocx-p15-18-{prefix}-{}-{}",
        std::process::id(),
        random_hex(6).unwrap()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn microdollar_exact_arithmetic_has_zero_float_drift() {
    assert_eq!(usd_to_micro_usd(0.000_001), Some(1));
    assert_eq!(cost_usd_to_micro_usd(0.1), 100_000);
    assert_eq!(cost_usd_to_micro_usd(0.2), 200_000);
    assert_eq!(cost_usd_to_micro_usd(-1.0), 0);
    assert_eq!(cost_usd_to_micro_usd(f64::NAN), 0);

    let home = temp_home("microusd");
    let mut rt = ApiKeyBudgetRuntime::new(&home);
    let now = parse_iso8601_instant_ms("2027-01-02T12:00:00.000Z").unwrap();
    let day = utc_day_key(now);

    // 0.1 + 0.2 == 0.3 exact (300_000 microdollars).
    for (req_id, cost) in [("r1", 0.1), ("r2", 0.2)] {
        rt.record_increments(
            req_id,
            "key-1",
            &[KeyUsageIncrement {
                key_id: "key-1".to_owned(),
                day: day.clone(),
                provider: "openai".to_owned(),
                model: "gpt-5".to_owned(),
                ambiguous: false,
                requests: 1,
                tokens: 100,
                cost_micro_usd: cost_usd_to_micro_usd(cost),
                unpriced_requests: 0,
            }],
            now,
        );
    }
    let rule = ApiKeyBudgetRule {
        id: "b-usd".to_owned(),
        metric: BudgetMetric::Usd,
        limit: 0.3,
        period: BudgetPeriod::Day,
        provider: None,
        model: None,
    };
    let statuses = rt.budget_statuses("key-1", &[rule], now);
    assert_eq!(statuses[0].used_micro_usd, 300_000);
    assert_eq!(statuses[0].used, 0.3);
    assert!(statuses[0].exhausted);

    // 1 microdollar below $1.00 is NOT exhausted; +1 microdollar exhausts it.
    let home2 = temp_home("microusd-1u");
    let mut rt2 = ApiKeyBudgetRuntime::new(&home2);
    rt2.record_increments(
        "r-under",
        "key-2",
        &[KeyUsageIncrement {
            key_id: "key-2".to_owned(),
            day: day.clone(),
            provider: "openai".to_owned(),
            model: "gpt-5".to_owned(),
            ambiguous: false,
            requests: 1,
            tokens: 10,
            cost_micro_usd: 999_999,
            unpriced_requests: 0,
        }],
        now,
    );
    let one_dollar = ApiKeyBudgetRule {
        id: "b-1".to_owned(),
        metric: BudgetMetric::Usd,
        limit: 1.0,
        period: BudgetPeriod::Total,
        provider: None,
        model: None,
    };
    let s1 = rt2.budget_statuses("key-2", std::slice::from_ref(&one_dollar), now);
    assert_eq!(s1[0].used_micro_usd, 999_999);
    assert!(!s1[0].exhausted);

    rt2.record_increments(
        "r-exact",
        "key-2",
        &[KeyUsageIncrement {
            key_id: "key-2".to_owned(),
            day,
            provider: "openai".to_owned(),
            model: "gpt-5".to_owned(),
            ambiguous: false,
            requests: 1,
            tokens: 1,
            cost_micro_usd: 1,
            unpriced_requests: 0,
        }],
        now,
    );
    let s2 = rt2.budget_statuses("key-2", &[one_dollar], now);
    assert_eq!(s2[0].used_micro_usd, 1_000_000);
    assert!(s2[0].exhausted);

    let _ = fs::remove_dir_all(&home);
    let _ = fs::remove_dir_all(&home2);
}

#[test]
fn utc_period_bounds_key_lifecycle_provider_matching_and_xai_fast_lane() {
    // 2027-01-03 is a Sunday; ISO week starts Monday 2026-12-28T00:00:00.000Z.
    let sunday = parse_iso8601_instant_ms("2027-01-03T15:30:00.000Z").unwrap();
    let day = budget_period_bounds(BudgetPeriod::Day, sunday);
    assert_eq!(
        format_iso8601_utc_ms(day.start_ms.unwrap()),
        "2027-01-03T00:00:00.000Z"
    );
    assert_eq!(
        format_iso8601_utc_ms(day.resets_at_ms.unwrap()),
        "2027-01-04T00:00:00.000Z"
    );
    let week = budget_period_bounds(BudgetPeriod::Week, sunday);
    assert_eq!(
        format_iso8601_utc_ms(week.start_ms.unwrap()),
        "2026-12-28T00:00:00.000Z"
    );
    assert_eq!(
        format_iso8601_utc_ms(week.resets_at_ms.unwrap()),
        "2027-01-04T00:00:00.000Z"
    );
    // December -> January rollover.
    let dec = parse_iso8601_instant_ms("2026-12-20T05:00:00.000Z").unwrap();
    let month = budget_period_bounds(BudgetPeriod::Month, dec);
    assert_eq!(
        format_iso8601_utc_ms(month.start_ms.unwrap()),
        "2026-12-01T00:00:00.000Z"
    );
    assert_eq!(
        format_iso8601_utc_ms(month.resets_at_ms.unwrap()),
        "2027-01-01T00:00:00.000Z"
    );
    let total = budget_period_bounds(BudgetPeriod::Total, dec);
    assert_eq!(total.start_ms, None);
    assert_eq!(total.resets_at_ms, None);

    // Lifecycle status + unparseable expiry fails closed.
    assert_eq!(
        api_key_status(Some(true), None, sunday),
        ApiKeyStatus::Disabled
    );
    assert_eq!(
        api_key_status(None, Some("2027-01-03T15:30:00Z"), sunday),
        ApiKeyStatus::Expired
    );
    assert_eq!(
        api_key_status(None, Some("not-a-date"), sunday),
        ApiKeyStatus::Expired
    );
    assert_eq!(
        api_key_status(None, Some("2027-01-04T00:30:00+09:00"), sunday),
        ApiKeyStatus::Expired
    );
    assert_eq!(
        api_key_status(None, Some("2027-01-04T01:00:00+09:00"), sunday),
        ApiKeyStatus::Active
    );

    // Provider key normalization & xAI fast lane.
    assert_eq!(budget_provider_key("chatgpt"), "openai");
    assert_eq!(budget_provider_key("openai-p1a2b3c"), "openai");
    assert_eq!(budget_provider_key("work-PABCDEF"), "work-PABCDEF");
    assert!(!same_budget_provider("work", "work-PABCDEF"));
    assert!(budget_covers_destination(
        Some("xai"),
        Some("grok-4.7-build-fast"),
        "xai",
        Some("grok-4.7")
    ));
    assert!(!budget_covers_destination(
        Some("openai"),
        Some("grok-4.7-build-fast"),
        "openai",
        Some("grok-4.7")
    ));
    // Unnamed destination fails closed under a model budget.
    assert!(budget_covers_destination(
        None,
        Some("gpt-5"),
        "openai",
        None
    ));
}

#[test]
fn alias_chaining_ambiguous_namespaces_and_unrecovered_recovery() {
    let home = temp_home("aliases");
    let now = parse_iso8601_instant_ms("2027-01-02T12:00:00.000Z").unwrap();
    let day = utc_day_key(now);
    let store = ApiKeyBudgetStore::open(&home, true).unwrap().unwrap();
    store
        .add(
            &[
                KeyUsageIncrement {
                    key_id: "key-1".to_owned(),
                    day: day.clone(),
                    provider: "old-prov".to_owned(),
                    model: "old-model".to_owned(),
                    ambiguous: false,
                    requests: 3,
                    tokens: 500,
                    cost_micro_usd: 250_000,
                    unpriced_requests: 0,
                },
                KeyUsageIncrement {
                    key_id: "key-1".to_owned(),
                    day: day.clone(),
                    provider: "openai-team".to_owned(),
                    model: "team/gpt-5".to_owned(),
                    ambiguous: true,
                    requests: 2,
                    tokens: 200,
                    cost_micro_usd: 100_000,
                    unpriced_requests: 0,
                },
            ],
            BucketTable::UsageDays,
            &[],
            now,
        )
        .unwrap();

    // Chain: old-prov -> new-prov, then (new-prov, old-model) -> new-model for budget b1 only.
    store
        .add_aliases(&[
            KeyUsageAlias {
                key_id: "key-1".to_owned(),
                budget_id: "b1".to_owned(),
                from: BudgetTarget {
                    provider: Some("old-prov".to_owned()),
                    model: None,
                },
                to: BudgetTarget {
                    provider: Some("new-prov".to_owned()),
                    model: None,
                },
            },
            KeyUsageAlias {
                key_id: "key-1".to_owned(),
                budget_id: "b1".to_owned(),
                from: BudgetTarget {
                    provider: Some("new-prov".to_owned()),
                    model: Some("old-model".to_owned()),
                },
                to: BudgetTarget {
                    provider: None,
                    model: Some("new-model".to_owned()),
                },
            },
        ])
        .unwrap();

    let mut rt = ApiKeyBudgetRuntime::new(&home);
    let b1 = ApiKeyBudgetRule {
        id: "b1".to_owned(),
        metric: BudgetMetric::Usd,
        limit: 0.25,
        period: BudgetPeriod::Total,
        provider: Some("new-prov".to_owned()),
        model: Some("new-model".to_owned()),
    };
    let b_sibling = ApiKeyBudgetRule {
        id: "b2".to_owned(),
        metric: BudgetMetric::Usd,
        limit: 0.25,
        period: BudgetPeriod::Total,
        provider: Some("new-prov".to_owned()),
        model: Some("new-model".to_owned()),
    };
    let b_openai = ApiKeyBudgetRule {
        id: "b-openai".to_owned(),
        metric: BudgetMetric::Requests,
        limit: 5.0,
        period: BudgetPeriod::Total,
        provider: Some("openai".to_owned()),
        model: None,
    };
    let b_all = ApiKeyBudgetRule {
        id: "b-all".to_owned(),
        metric: BudgetMetric::Requests,
        limit: 10.0,
        period: BudgetPeriod::Total,
        provider: None,
        model: None,
    };
    let statuses = rt.budget_statuses("key-1", &[b1, b_sibling, b_openai, b_all], now);
    assert_eq!(statuses[0].used_micro_usd, 250_000);
    assert!(statuses[0].exhausted);
    assert_eq!(statuses[1].used_micro_usd, 0);
    assert!(!statuses[1].exhausted);
    // Ambiguous `openai-team` bucket matches namespace view (`openai`) but not logged (`openai-team`) -> ambiguous!
    assert_eq!(statuses[2].used, 0.0);
    assert_eq!(statuses[2].ambiguous, Some(2.0));
    // Whole-key budget matches both readings -> counted in `used`.
    assert_eq!(statuses[3].used, 5.0);
    assert_eq!(statuses[3].ambiguous, None);

    // Chained migration intentReach check.
    let intents = vec![
        MigratedBudget {
            key_id: "key-1".to_owned(),
            budget_id: "b1".to_owned(),
            from: BudgetTarget {
                provider: Some("a".to_owned()),
                model: Some("m1".to_owned()),
            },
            provider: Some("b".to_owned()),
            model: Some("m1".to_owned()),
            aliases: vec![],
        },
        MigratedBudget {
            key_id: "key-1".to_owned(),
            budget_id: "b1".to_owned(),
            from: BudgetTarget {
                provider: Some("b".to_owned()),
                model: Some("m1".to_owned()),
            },
            provider: Some("b".to_owned()),
            model: Some("m2".to_owned()),
            aliases: vec![],
        },
    ];
    assert!(intent_reaches(
        &intents[0],
        &intents,
        &BudgetTarget {
            provider: Some("b".to_owned()),
            model: Some("m2".to_owned()),
        }
    ));

    // Unrecovered missing request blocks key until operator accepts gap.
    write_unwritten_file(
        &home,
        &UnwrittenBudgetFile {
            requests: vec![SavedUnwrittenRequest {
                request_id: "lost-req-1".to_owned(),
                key_id: "key-1".to_owned(),
                missing: Some(true),
            }],
            aliases: vec![],
        },
    )
    .unwrap();
    let mut rt2 = ApiKeyBudgetRuntime::new(&home);
    let blocked = rt2.budget_statuses(
        "key-1",
        &[ApiKeyBudgetRule {
            id: "b-all".to_owned(),
            metric: BudgetMetric::Requests,
            limit: 10.0,
            period: BudgetPeriod::Total,
            provider: None,
            model: None,
        }],
        now,
    );
    assert_eq!(
        blocked[0].unavailable,
        Some(BudgetUnavailableReason::Unrecovered)
    );
    assert!(rt2.accept_missing_usage("key-1").unwrap());
    assert!(!home.join(API_KEY_BUDGETS_UNWRITTEN_FILENAME).exists());

    // UTF-8 multi-byte case folding (Kelvin sign `\u{212A}` -> "k") must not panic in bucket_share.
    let utf8_bucket = KeyUsageBucket {
        provider: "openai-k".to_owned(),
        model: "\u{212A}/gpt-5".to_owned(),
        ambiguous: true,
        requests: 1,
        tokens: 10,
        cost_micro_usd: 1_000,
        unpriced_requests: 0,
    };
    let gpt5_budget = ApiKeyBudgetRule {
        id: "b-utf8".to_owned(),
        metric: BudgetMetric::Requests,
        limit: 5.0,
        period: BudgetPeriod::Total,
        provider: Some("openai".to_owned()),
        model: Some("gpt-5".to_owned()),
    };
    assert_eq!(
        bucket_share(&gpt5_budget, &[], &utf8_bucket),
        Some(BucketShare::Ambiguous)
    );

    // Non-empty pending `api-key-budgets.migration.json` fails closed until resolved against live config.
    write_migration_intent_file(
        &home,
        &MigrationIntentFile {
            budgets: vec![MigratedBudget {
                key_id: "key-1".to_owned(),
                budget_id: "b-mig".to_owned(),
                from: BudgetTarget {
                    provider: Some("old-p".to_owned()),
                    model: None,
                },
                provider: Some("new-p".to_owned()),
                model: None,
                aliases: vec![KeyUsageAlias {
                    key_id: "key-1".to_owned(),
                    budget_id: "b-mig".to_owned(),
                    from: BudgetTarget {
                        provider: Some("old-p".to_owned()),
                        model: None,
                    },
                    to: BudgetTarget {
                        provider: Some("new-p".to_owned()),
                        model: None,
                    },
                }],
            }],
        },
    )
    .unwrap();
    let mut rt3 = ApiKeyBudgetRuntime::new(&home);
    let mig_rule = ApiKeyBudgetRule {
        id: "b-mig".to_owned(),
        metric: BudgetMetric::Requests,
        limit: 5.0,
        period: BudgetPeriod::Total,
        provider: Some("new-p".to_owned()),
        model: None,
    };
    let closed = rt3.budget_statuses("key-1", std::slice::from_ref(&mig_rule), now);
    assert_eq!(
        closed[0].unavailable,
        Some(BudgetUnavailableReason::Storage)
    );
    let mut current_targets = BTreeMap::new();
    current_targets.insert(
        ("key-1".to_owned(), "b-mig".to_owned()),
        BudgetTarget {
            provider: Some("new-p".to_owned()),
            model: None,
        },
    );
    assert_eq!(rt3.resolve_migration_intent(&current_targets).unwrap(), 1);
    assert!(!home.join(API_KEY_BUDGETS_MIGRATION_FILENAME).exists());
    let opened = rt3.budget_statuses("key-1", &[mig_rule], now);
    assert_eq!(opened[0].unavailable, None);

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn newer_version_file_never_drops_tables_and_forward_fields_are_preserved() {
    let now = parse_iso8601_instant_ms("2027-01-02T12:00:00.000Z").unwrap();

    // 1. Newer JSON version (version: 2) MUST fail closed and leave bytes untouched.
    let h1 = temp_home("newer-json");
    let json_path = h1.join(API_KEY_BUDGETS_JSON_FILENAME);
    let future_payload = serde_json::to_string_pretty(&json!({
        "version": 2,
        "meta": { "schema_version": "2" },
        "usageDays": [],
        "futureTable": [{ "keyId": "k1", "quota": 42 }]
    }))
    .unwrap();
    fs::write(&json_path, &future_payload).unwrap();
    assert!(matches!(
        ApiKeyBudgetStore::open(&h1, true),
        Err(KeyBudgetStoreError::ForwardFormat(_))
    ));
    assert_eq!(fs::read_to_string(&json_path).unwrap(), future_payload);

    let mut rt = ApiKeyBudgetRuntime::new(&h1);
    let statuses = rt.budget_statuses(
        "k1",
        &[ApiKeyBudgetRule {
            id: "b1".to_owned(),
            metric: BudgetMetric::Usd,
            limit: 5.0,
            period: BudgetPeriod::Day,
            provider: None,
            model: None,
        }],
        now,
    );
    assert_eq!(
        statuses[0].unavailable,
        Some(BudgetUnavailableReason::Storage)
    );
    assert_eq!(fs::read_to_string(&json_path).unwrap(), future_payload);

    // 2. Compatible v1 file with unknown forward table/fields MUST preserve them across writes!
    let h2 = temp_home("preserve-extra");
    let p2 = h2.join(API_KEY_BUDGETS_JSON_FILENAME);
    let with_extra = json!({
        "version": 1,
        "meta": { "schema_version": "1", "import_state": "complete" },
        "usageDays": [],
        "importDays": [],
        "heldWritten": {},
        "usageAliases": [],
        "futureBudgetTable": [{ "id": "preserved-row", "limitMicroUsd": 123456 }]
    });
    fs::write(&p2, serde_json::to_string_pretty(&with_extra).unwrap()).unwrap();
    let store = ApiKeyBudgetStore::open(&h2, true).unwrap().unwrap();
    store
        .add(
            &[KeyUsageIncrement {
                key_id: "k1".to_owned(),
                day: utc_day_key(now),
                provider: "openai".to_owned(),
                model: "gpt-5".to_owned(),
                ambiguous: false,
                requests: 1,
                tokens: 50,
                cost_micro_usd: 10_000,
                unpriced_requests: 0,
            }],
            BucketTable::UsageDays,
            &[],
            now,
        )
        .unwrap();
    let after: Value = serde_json::from_str(&fs::read_to_string(&p2).unwrap()).unwrap();
    assert_eq!(after["futureBudgetTable"][0]["id"], json!("preserved-row"));
    assert_eq!(after["usageDays"][0]["costMicroUsd"], json!(10_000));

    // 3. Companion newer-version SQLite header (`user_version = 2`) refuses without touching bytes.
    let h3 = temp_home("newer-sqlite");
    let sqlite_path = h3.join(API_KEY_BUDGETS_SQLITE_FILENAME);
    let mut hdr = [0u8; 100];
    hdr[..16].copy_from_slice(b"SQLite format 3\0");
    hdr[60..64].copy_from_slice(&2u32.to_be_bytes());
    fs::write(&sqlite_path, hdr).unwrap();
    assert!(matches!(
        ApiKeyBudgetStore::open(&h3, true),
        Err(KeyBudgetStoreError::ForwardFormat(_))
    ));
    assert_eq!(fs::read(&sqlite_path).unwrap(), hdr);

    // 4. Real TS SQLite store (`user_version == 0`) fails closed without creating empty JSON.
    let h4 = temp_home("ts-sqlite-v0");
    let ts_sqlite_path = h4.join(API_KEY_BUDGETS_SQLITE_FILENAME);
    let mut ts_hdr = [0u8; 100];
    ts_hdr[..16].copy_from_slice(b"SQLite format 3\0");
    ts_hdr[40..44].copy_from_slice(&7u32.to_be_bytes());
    fs::write(&ts_sqlite_path, ts_hdr).unwrap();
    assert!(matches!(
        ApiKeyBudgetStore::open(&h4, true),
        Err(KeyBudgetStoreError::UnmigratedSqliteCompanion)
    ));
    assert!(!h4.join(API_KEY_BUDGETS_JSON_FILENAME).exists());
    assert_eq!(fs::read(&ts_sqlite_path).unwrap(), ts_hdr);
    let mut rt4 = ApiKeyBudgetRuntime::new(&h4);
    let s4 = rt4.budget_statuses(
        "k1",
        &[ApiKeyBudgetRule {
            id: "b1".to_owned(),
            metric: BudgetMetric::Usd,
            limit: 5.0,
            period: BudgetPeriod::Day,
            provider: None,
            model: None,
        }],
        now,
    );
    assert_eq!(s4[0].unavailable, Some(BudgetUnavailableReason::Storage));
    assert!(!h4.join(API_KEY_BUDGETS_JSON_FILENAME).exists());

    for h in [h1, h2, h3, h4] {
        let _ = fs::remove_dir_all(h);
    }
}

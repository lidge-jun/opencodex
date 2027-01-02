//! Account pool selection: strategies, pre-flight skips, same-turn failover, and parity with `ocx-core-wasm`.

use ocx_acp::ocx_core_wasm::circuit_breaker::{
    CircuitBreakerConfig, CircuitBreakerSnapshot, CircuitState,
};
use ocx_acp::{
    AccountRefusal, DEFAULT_MAX_FAILOVERS, ModelFamily, PoolAccount, PoolRequestError,
    PoolSelectionDecision, PoolSelectionRequest, QuotaGroup, QuotaTarget, QuotaWindow,
    SIGN_IN_VERDICT_TTL_MS, SelectionReason, SelectionStrategy, SkipReason, UnifiedAccountQuota,
    fail_over_after_429, select_account,
};
use serde_json::{Value, json};

const NOW: u64 = 1_796_000_000_000;

/// An account with `(five-hour, weekly)` Gemini fractions and an untouched Claude group.
fn account(id: &str, five_hour: f64, weekly: f64) -> PoolAccount {
    serde_json::from_value(json!({
        "id": id,
        "quota": {
            "provider": "antigravity",
            "status": "ok",
            "checkedAtMs": NOW - 1_000,
            "groups": [
                { "family": "gemini", "name": "Gemini Models", "buckets": [
                    { "id": "gemini-5h", "window": "five_hour",
                      "remainingFraction": five_hour, "resetAtMs": NOW + 5_000 },
                    { "id": "gemini-weekly", "window": "weekly",
                      "remainingFraction": weekly, "resetAtMs": NOW + 70_000 }
                ]},
                { "family": "claude_gpt", "name": "Claude and GPT models", "buckets": [
                    { "id": "3p-5h", "window": "five_hour", "remainingFraction": 1.0 }
                ]}
            ]
        }
    }))
    .unwrap()
}

fn with_status(id: &str, status: &str) -> PoolAccount {
    serde_json::from_value(json!({
        "id": id,
        "quota": { "provider": "antigravity", "status": status, "checkedAtMs": NOW, "groups": [] }
    }))
    .unwrap()
}

fn unknown(id: &str) -> PoolAccount {
    PoolAccount {
        id: id.to_string(),
        quota: None,
        cooldown_until_ms: None,
        circuit: None,
    }
}

fn cooling(mut account: PoolAccount, until: u64) -> PoolAccount {
    account.cooldown_until_ms = Some(until);
    account
}

fn request(strategy: SelectionStrategy, accounts: Vec<PoolAccount>) -> PoolSelectionRequest {
    let mut request: PoolSelectionRequest = serde_json::from_value(json!({
        "nowMs": NOW, "target": { "family": "gemini" }, "accounts": []
    }))
    .unwrap();
    assert_eq!(request.strategy, SelectionStrategy::StickyCache);
    assert_eq!(request.max_failovers, DEFAULT_MAX_FAILOVERS);
    request.strategy = strategy;
    request.accounts = accounts;
    request
}

fn picked(request: &PoolSelectionRequest) -> (Option<String>, SelectionReason) {
    let decision = select_account(request).unwrap();
    (decision.account_id, decision.reason)
}

fn some(id: &str, reason: SelectionReason) -> (Option<String>, SelectionReason) {
    (Some(id.to_string()), reason)
}

fn skips(decision: &PoolSelectionDecision) -> Vec<(&str, SkipReason, Option<u64>)> {
    decision
        .skipped
        .iter()
        .map(|s| (s.account_id.as_str(), s.reason, s.retry_at_ms))
        .collect()
}

#[test]
fn sticky_keeps_its_account_until_it_is_unusable_then_advances_in_stored_order() {
    let accounts = vec![account("a", 0.9, 0.9), account("b", 0.1, 0.1)];
    let mut req = request(SelectionStrategy::StickyCache, accounts);
    assert_eq!(picked(&req), some("a", SelectionReason::NextInOrder));
    req.sticky_account_id = Some("b".to_string());
    assert_eq!(picked(&req), some("b", SelectionReason::Sticky));
    req.accounts[1] = account("b", 0.0, 0.1);
    assert_eq!(picked(&req), some("a", SelectionReason::NextInOrder));
    req.sticky_account_id = Some("removed".to_string());
    assert_eq!(picked(&req), some("a", SelectionReason::NextInOrder));
}

#[test]
fn round_robin_rotates_in_stored_order_and_skips_unusable_accounts() {
    let accounts = vec![unknown("c"), unknown("a"), unknown("b")];
    let mut req = request(SelectionStrategy::RoundRobin, accounts);
    let mut order = Vec::new();
    for _ in 0..4 {
        let (id, reason) = picked(&req);
        assert_eq!(reason, SelectionReason::RoundRobin);
        order.extend(id.clone());
        req.last_account_id = id;
    }
    assert_eq!(order, ["c", "a", "b", "c"]);
    req.accounts[1] = cooling(unknown("a"), NOW + 1);
    req.last_account_id = Some("c".to_string());
    assert_eq!(picked(&req).0.as_deref(), Some("b"));
    req.last_account_id = Some("removed".to_string());
    assert_eq!(picked(&req).0.as_deref(), Some("c"));
}

#[test]
fn least_used_compares_the_tightest_target_window() {
    let accounts = vec![
        account("a", 1.0, 0.2),
        account("b", 0.5, 0.6),
        unknown("0-unknown"),
    ];
    let mut req = request(SelectionStrategy::LeastUsed, accounts);
    assert_eq!(picked(&req), some("b", SelectionReason::LeastUsed));
    req.target.window = Some(QuotaWindow::FiveHour);
    assert_eq!(picked(&req), some("a", SelectionReason::LeastUsed));
    req.accounts.truncate(0);
    req.accounts.push(unknown("only"));
    assert_eq!(picked(&req), some("only", SelectionReason::LeastUsed));
}

#[test]
fn ties_follow_stored_order_for_sticky_and_least_used() {
    for ids in [["a", "b", "c"], ["c", "b", "a"], ["b", "c", "a"]] {
        for strategy in [SelectionStrategy::StickyCache, SelectionStrategy::LeastUsed] {
            let known = ids.iter().map(|id| account(id, 0.5, 0.5)).collect();
            assert_eq!(picked(&request(strategy, known)).0.as_deref(), Some(ids[0]));
            let blank = ids.iter().map(|id| unknown(id)).collect();
            assert_eq!(picked(&request(strategy, blank)).0.as_deref(), Some(ids[0]));
        }
    }
}

#[test]
fn pinned_never_moves_to_another_account() {
    let accounts = vec![account("a", 1.0, 1.0), account("b", 0.4, 0.4)];
    let mut req = request(SelectionStrategy::Pinned, accounts);
    assert_eq!(
        select_account(&req),
        Err(PoolRequestError::MissingPinnedAccountId)
    );
    req.pinned_account_id = Some("x".to_string());
    assert_eq!(
        select_account(&req),
        Err(PoolRequestError::UnknownPinnedAccountId)
    );
    req.pinned_account_id = Some("b".to_string());
    assert_eq!(picked(&req), some("b", SelectionReason::Pinned));

    let decision = fail_over_after_429(&mut req, "b", NOW + 30_000).unwrap();
    assert_eq!(decision.account_id, None);
    assert_eq!(decision.reason, SelectionReason::NoUsableAccount);
    assert_eq!(
        skips(&decision),
        [("b", SkipReason::Attempted, Some(NOW + 30_000))]
    );
    assert_eq!(decision.retry_at_ms, Some(NOW + 30_000));
}

#[test]
fn preflight_reports_each_skip_in_stored_order_and_earliest_retry() {
    let req = request(
        SelectionStrategy::LeastUsed,
        vec![
            with_status("login", "needs_login"),
            with_status("eligible", "not_eligible"),
            cooling(account("cooldown", 1.0, 1.0), NOW + 9_000),
            account("empty-5h", 0.0, 0.5),
            account("empty-both", 0.0, 0.0),
            cooling(account("empty-cooling", 0.0, 0.5), NOW + 8_000),
        ],
    );
    let decision = select_account(&req).unwrap();
    assert_eq!(decision.account_id, None);
    assert_eq!(decision.reason, SelectionReason::NoUsableAccount);
    assert_eq!(
        skips(&decision),
        [
            ("login", SkipReason::NeedsLogin, None),
            ("eligible", SkipReason::NotEligible, None),
            ("cooldown", SkipReason::Cooldown, Some(NOW + 9_000)),
            ("empty-5h", SkipReason::QuotaExhausted, Some(NOW + 5_000)),
            ("empty-both", SkipReason::QuotaExhausted, Some(NOW + 70_000)),
            ("empty-cooling", SkipReason::Cooldown, Some(NOW + 8_000)),
        ]
    );
    assert_eq!(decision.retry_at_ms, Some(NOW + 5_000));
    let empty = select_account(&request(SelectionStrategy::LeastUsed, vec![])).unwrap();
    assert_eq!(empty.reason, SelectionReason::NoUsableAccount);
    assert_eq!(empty.retry_at_ms, None);
}

#[test]
fn exhaustion_counts_only_for_the_target_and_until_the_reset() {
    let mut req = request(
        SelectionStrategy::StickyCache,
        vec![account("a", 0.0, 0.5), unknown("b")],
    );
    req.sticky_account_id = Some("a".to_string());
    assert_eq!(picked(&req).0.as_deref(), Some("b"));
    req.target.window = Some(QuotaWindow::Weekly);
    assert_eq!(picked(&req).0.as_deref(), Some("a"));
    req.target = QuotaTarget {
        family: ModelFamily::ClaudeGpt,
        window: None,
    };
    assert_eq!(picked(&req).0.as_deref(), Some("a"));
    req.target = QuotaTarget {
        family: ModelFamily::Gemini,
        window: None,
    };
    req.now_ms = NOW + 4_999;
    assert_eq!(picked(&req).0.as_deref(), Some("b"));
    req.now_ms = NOW + 5_000;
    assert_eq!(picked(&req).0.as_deref(), Some("a"));
}

#[test]
fn an_exhausted_bucket_without_a_reset_has_no_retry_time() {
    let mut empty = account("a", 0.0, 0.0);
    empty.quota.as_mut().unwrap().groups[0].buckets[0].reset_at_ms = None;
    let req = request(
        SelectionStrategy::LeastUsed,
        vec![cooling(empty, NOW + 100), cooling(unknown("b"), NOW + 200)],
    );
    let decision = select_account(&req).unwrap();
    assert_eq!(
        skips(&decision),
        [
            ("a", SkipReason::Cooldown, None),
            ("b", SkipReason::Cooldown, Some(NOW + 200)),
        ]
    );
}

#[test]
fn cooldown_ends_exactly_at_its_deadline() {
    let mut req = request(
        SelectionStrategy::StickyCache,
        vec![cooling(unknown("a"), NOW), unknown("b")],
    );
    req.sticky_account_id = Some("a".to_string());
    assert_eq!(picked(&req).0.as_deref(), Some("a"));
    req.now_ms = NOW - 1;
    assert_eq!(picked(&req).0.as_deref(), Some("b"));
}

#[test]
fn a_failed_check_does_not_block_an_account() {
    for status in ["unavailable", "error"] {
        let req = request(
            SelectionStrategy::LeastUsed,
            vec![with_status("a", status), account("b", 0.1, 0.1)],
        );
        let decision = select_account(&req).unwrap();
        // Usable, but behind an account with a known quota.
        assert_eq!(decision.account_id.as_deref(), Some("b"), "{status}");
        assert!(decision.skipped.is_empty(), "{status}");
    }
}

#[test]
fn failover_is_bounded_for_every_strategy() {
    for strategy in [
        SelectionStrategy::StickyCache,
        SelectionStrategy::RoundRobin,
        SelectionStrategy::LeastUsed,
    ] {
        for max_failovers in 0..=3_u32 {
            let accounts = ["a", "b", "c", "d", "e"].map(unknown).to_vec();
            let mut req = request(strategy, accounts);
            req.max_failovers = max_failovers;
            req.sticky_account_id = Some("a".to_string());
            let mut tried = Vec::new();
            let mut decision = select_account(&req).unwrap();
            while let Some(id) = decision.account_id.clone() {
                assert!(!tried.contains(&id), "{strategy:?} tried {id} twice");
                tried.push(id.clone());
                req.last_account_id = Some(id.clone());
                decision = fail_over_after_429(&mut req, &id, NOW + 60_000).unwrap();
            }
            assert_eq!(tried.len() as u32, max_failovers + 1, "{strategy:?}");
            assert_eq!(decision.reason, SelectionReason::FailoverLimit);
            assert_eq!(decision.retry_at_ms, Some(NOW + 60_000));
        }
    }
}

#[test]
fn failover_keeps_the_longer_cooldown_and_counts_an_account_once() {
    let mut req = request(
        SelectionStrategy::StickyCache,
        vec![cooling(unknown("a"), NOW + 90_000), unknown("b")],
    );
    req.max_failovers = 1;
    for _ in 0..3 {
        let decision = fail_over_after_429(&mut req, "a", NOW + 10).unwrap();
        assert_eq!(decision.account_id.as_deref(), Some("b"));
    }
    assert_eq!(req.attempted_account_ids, ["a"]);
    assert_eq!(req.accounts[0].cooldown_until_ms, Some(NOW + 90_000));
    let before = req.clone();
    assert_eq!(
        fail_over_after_429(&mut req, "x", NOW),
        Err(PoolRequestError::UnknownFailedAccountId)
    );
    assert_eq!(req, before);
}

#[test]
fn malformed_requests_are_rejected() {
    let twice = request(
        SelectionStrategy::LeastUsed,
        vec![unknown("a"), unknown("b"), unknown("a")],
    );
    assert_eq!(
        select_account(&twice),
        Err(PoolRequestError::DuplicateAccountId)
    );
    let blank = request(SelectionStrategy::LeastUsed, vec![unknown("")]);
    assert_eq!(
        select_account(&blank),
        Err(PoolRequestError::EmptyAccountId)
    );
    let typo: Result<PoolSelectionRequest, _> = serde_json::from_value(json!({
        "nowMs": NOW, "target": { "family": "gemini" }, "accounts": [], "pinnedAccount": "a"
    }));
    assert!(typo.is_err(), "a misspelled field must not be ignored");
}

#[test]
fn decision_wire_format_is_stable() {
    let mut req = request(
        SelectionStrategy::StickyCache,
        vec![unknown("a"), cooling(unknown("b"), NOW + 1)],
    );
    let wire = |req: &PoolSelectionRequest| -> Value {
        serde_json::to_value(select_account(req).unwrap()).unwrap()
    };
    let skipped = json!([{ "accountId": "b", "reason": "cooldown", "retryAtMs": NOW + 1 }]);
    assert_eq!(
        wire(&req),
        json!({ "accountId": "a", "reason": "next_in_order", "skipped": skipped })
    );
    req.accounts.push(cooling(unknown("c"), NOW + 2));
    req.accounts.remove(0);
    assert_eq!(
        wire(&req),
        json!({
            "accountId": null,
            "reason": "no_usable_account",
            "skipped": [
                { "accountId": "b", "reason": "cooldown", "retryAtMs": NOW + 1 },
                { "accountId": "c", "reason": "cooldown", "retryAtMs": NOW + 2 }
            ],
            "retryAtMs": NOW + 1
        })
    );
    for (strategy, text) in [
        (SelectionStrategy::StickyCache, "sticky_cache"),
        (SelectionStrategy::RoundRobin, "round_robin"),
        (SelectionStrategy::LeastUsed, "least_used"),
        (SelectionStrategy::Pinned, "pinned"),
    ] {
        assert_eq!(serde_json::to_value(strategy).unwrap(), json!(text));
    }
}

#[test]
fn unified_pool_enforces_circuit_refusal_informational_ttl_and_failover_boundaries() {
    let mut open_acct = account("open-circuit", 1.0, 1.0);
    open_acct.circuit = Some(CircuitBreakerSnapshot {
        state: CircuitState::Open,
        consecutive_failures: 5,
        half_open_successes: 0,
        half_open_in_flight: 0,
        generation: 2,
        opened_at_ms: Some(NOW - 1_000),
        open_until_ms: Some(NOW + 15_000),
        last_transition_at_ms: Some(NOW - 1_000),
    });

    let mut refused_acct = account("refused", 0.9, 0.9);
    refused_acct.quota.as_mut().unwrap().refused = Some(AccountRefusal {
        until_ms: Some(NOW + 25_000),
    });

    let info_only_acct = PoolAccount {
        id: "info-only".to_string(),
        quota: Some(UnifiedAccountQuota {
            provider: "claude".to_string(),
            status: ocx_acp::QuotaStatus::Ok,
            source: Some(ocx_acp::QuotaSource::ClaudeGetUsage),
            checked_at_ms: NOW - 500,
            groups: vec![QuotaGroup {
                family: ModelFamily::Gemini,
                name: "Informational".to_string(),
                informational: true,
                buckets: vec![ocx_acp::QuotaBucket {
                    id: "info-5h".to_string(),
                    window: QuotaWindow::FiveHour,
                    remaining_fraction: 0.0,
                    reset_at_ms: Some(NOW + 10_000),
                }],
            }],
            refused: None,
            detail: None,
            stale: false,
        }),
        cooldown_until_ms: None,
        circuit: None,
    };

    let mut expired_login = with_status("expired-login", "needs_login");
    expired_login.quota.as_mut().unwrap().checked_at_ms = NOW - SIGN_IN_VERDICT_TTL_MS;

    let base_accounts = vec![
        open_acct,
        refused_acct,
        info_only_acct,
        expired_login,
        account("healthy-high", 0.8, 0.9),
        account("healthy-low", 0.2, 0.3),
    ];

    let base_skips = [
        ("open-circuit", SkipReason::CircuitOpen, Some(NOW + 15_000)),
        ("refused", SkipReason::QuotaExhausted, Some(NOW + 25_000)),
    ];

    let make_req = |strategy| PoolSelectionRequest {
        strategy,
        now_ms: NOW,
        target: QuotaTarget {
            family: ModelFamily::Gemini,
            window: None,
        },
        accounts: base_accounts.clone(),
        sticky_account_id: Some("refused".to_string()),
        last_account_id: Some("info-only".to_string()),
        pinned_account_id: Some("healthy-low".to_string()),
        conversation_account_id: Some("expired-login".to_string()),
        attempted_account_ids: vec![],
        max_failovers: DEFAULT_MAX_FAILOVERS,
        circuit_config: Some(CircuitBreakerConfig::default()),
    };

    // StickyCache: refused sticky advances in stored order to info-only (informational 0.0 is ignored).
    let mut sticky = make_req(SelectionStrategy::StickyCache);
    let d_sticky = select_account(&sticky).unwrap();
    assert_eq!(d_sticky.account_id.as_deref(), Some("info-only"));
    assert_eq!(d_sticky.reason, SelectionReason::NextInOrder);
    assert_eq!(skips(&d_sticky), base_skips);
    let fo_sticky = fail_over_after_429(&mut sticky, "info-only", NOW + 30_000).unwrap();
    assert_eq!(fo_sticky.account_id.as_deref(), Some("expired-login"));
    assert_eq!(fo_sticky.reason, SelectionReason::NextInOrder);
    assert_eq!(
        skips(&fo_sticky),
        [
            ("open-circuit", SkipReason::CircuitOpen, Some(NOW + 15_000)),
            ("refused", SkipReason::QuotaExhausted, Some(NOW + 25_000)),
            ("info-only", SkipReason::Attempted, Some(NOW + 30_000)),
        ]
    );
    assert_eq!(sticky.attempted_account_ids, ["info-only"]);
    assert_eq!(sticky.accounts[2].cooldown_until_ms, Some(NOW + 30_000));

    // RoundRobin: keeps conversation_account_id (expired-login is usable at exact TTL boundary),
    // then after 429 advances after last_account_id ("info-only") to healthy-high.
    let mut rr = make_req(SelectionStrategy::RoundRobin);
    let d_rr = select_account(&rr).unwrap();
    assert_eq!(d_rr.account_id.as_deref(), Some("expired-login"));
    assert_eq!(d_rr.reason, SelectionReason::Conversation);
    assert_eq!(skips(&d_rr), base_skips);
    let fo_rr = fail_over_after_429(&mut rr, "expired-login", NOW + 30_000).unwrap();
    assert_eq!(fo_rr.account_id.as_deref(), Some("healthy-high"));
    assert_eq!(fo_rr.reason, SelectionReason::RoundRobin);
    assert_eq!(rr.attempted_account_ids, ["expired-login"]);
    assert_eq!(rr.accounts[3].cooldown_until_ms, Some(NOW + 30_000));

    // LeastUsed: keeps conversation_account_id first, then after 429 chooses healthy-high (0.8 > 0.2 > unknown).
    let mut lu = make_req(SelectionStrategy::LeastUsed);
    let d_lu = select_account(&lu).unwrap();
    assert_eq!(d_lu.account_id.as_deref(), Some("expired-login"));
    assert_eq!(d_lu.reason, SelectionReason::Conversation);
    assert_eq!(skips(&d_lu), base_skips);
    let fo_lu = fail_over_after_429(&mut lu, "expired-login", NOW + 30_000).unwrap();
    assert_eq!(fo_lu.account_id.as_deref(), Some("healthy-high"));
    assert_eq!(fo_lu.reason, SelectionReason::LeastUsed);
    assert_eq!(lu.attempted_account_ids, ["expired-login"]);

    // Pinned: selects pinned_account_id only and returns NoUsableAccount with retry deadline after 429.
    let mut pinned = make_req(SelectionStrategy::Pinned);
    let d_pin = select_account(&pinned).unwrap();
    assert_eq!(d_pin.account_id.as_deref(), Some("healthy-low"));
    assert_eq!(d_pin.reason, SelectionReason::Pinned);
    assert!(d_pin.skipped.is_empty());
    let fo_pin = fail_over_after_429(&mut pinned, "healthy-low", NOW + 30_000).unwrap();
    assert_eq!(fo_pin.account_id, None);
    assert_eq!(fo_pin.reason, SelectionReason::NoUsableAccount);
    assert_eq!(fo_pin.retry_at_ms, Some(NOW + 30_000));
    assert_eq!(
        skips(&fo_pin),
        [("healthy-low", SkipReason::Attempted, Some(NOW + 30_000))]
    );
    assert_eq!(pinned.attempted_account_ids, ["healthy-low"]);
    assert_eq!(pinned.accounts[5].cooldown_until_ms, Some(NOW + 30_000));
}

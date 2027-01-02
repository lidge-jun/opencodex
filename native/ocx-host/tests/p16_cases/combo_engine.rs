#![forbid(unsafe_code)]

use ocx_host::combo_engine::{
    CallerMeteredPolicy, ComboEngine, ComboSpec, ComboStrategy, ComboTargetSpec, CoolTargetOptions,
    CooldownScope, CooldownWaitPolicy, FailoverDecision, FailoverFailure, MeteredAdmissionKind,
    MeteredPolicyContext, PickOptions, StrictCooldownKind, TargetKey, UnsealedTurn,
    admission_may_use_metered_combo_targets,
};
use ocx_protocol::{
    CommitDecision, DispatchIntent, SealReason, SendClass, TurnCoordinatorState, TurnReplaySeal,
};

#[test]
fn combo_engine_strategies_metered_policy_and_exhaustion_only_filtering() {
    let loopback_open = MeteredPolicyContext {
        admission: Some(MeteredAdmissionKind::Loopback),
        caller_policy: None,
        api_auth_required: false,
    };
    let loopback_auth = MeteredPolicyContext {
        api_auth_required: true,
        ..loopback_open
    };
    let key_denied = MeteredPolicyContext {
        admission: Some(MeteredAdmissionKind::ConfiguredKey {
            allow_metered_combo_targets: false,
        }),
        caller_policy: None,
        api_auth_required: true,
    };
    let key_allowed = MeteredPolicyContext {
        admission: Some(MeteredAdmissionKind::ConfiguredKey {
            allow_metered_combo_targets: true,
        }),
        caller_policy: None,
        api_auth_required: true,
    };
    let caller_blocks = MeteredPolicyContext {
        caller_policy: Some(CallerMeteredPolicy {
            allow_metered_combo_targets: false,
            metered_requires_combo_opt_in: false,
        }),
        ..key_allowed
    };
    assert!(!admission_may_use_metered_combo_targets(
        &loopback_open,
        false
    ));
    assert!(admission_may_use_metered_combo_targets(
        &loopback_open,
        true
    ));
    assert!(!admission_may_use_metered_combo_targets(
        &loopback_auth,
        true
    ));
    assert!(!admission_may_use_metered_combo_targets(&key_denied, true));
    assert!(admission_may_use_metered_combo_targets(&key_allowed, false));
    assert!(!admission_may_use_metered_combo_targets(
        &caller_blocks,
        true
    ));

    let mut engine = ComboEngine::new();

    // RoundRobin (sticky=2), Weighted, Random, LeastUsed, ResetWindow.
    let mut t1 = ComboTargetSpec::new("p1", "m1");
    t1.weight = 2;
    let mut rr = ComboSpec::new(
        "rr",
        ComboStrategy::RoundRobin,
        vec![t1.clone(), ComboTargetSpec::new("p2", "m2")],
    );
    rr.sticky_limit = 2;
    let rr_picks: Vec<String> = (0..6)
        .map(|_| {
            let p = engine
                .pick_target(&rr, &loopback_open, &PickOptions::default())
                .unwrap();
            engine.note_success(&rr, &p.target);
            p.target.provider
        })
        .collect();
    assert_eq!(rr_picks, vec!["p1", "p1", "p2", "p2", "p1", "p1"]);

    let weighted = ComboSpec::new(
        "w",
        ComboStrategy::Weighted,
        vec![t1.clone(), ComboTargetSpec::new("p2", "m2")],
    );
    let w_picks: Vec<String> = (0..3)
        .map(|_| {
            engine
                .pick_target(&weighted, &loopback_open, &PickOptions::default())
                .unwrap()
                .target
                .provider
        })
        .collect();
    assert_eq!(w_picks, vec!["p1", "p2", "p1"]);

    let rand = ComboSpec::new(
        "rnd",
        ComboStrategy::Random,
        vec![t1, ComboTargetSpec::new("p2", "m2")],
    );
    assert_eq!(
        engine
            .pick_target(
                &rand,
                &loopback_open,
                &PickOptions {
                    random_unit: Some(0.1),
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "p1"
    );
    assert_eq!(
        engine
            .pick_target(
                &rand,
                &loopback_open,
                &PickOptions {
                    random_unit: Some(0.9),
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "p2"
    );

    let lu = ComboSpec::new(
        "lu",
        ComboStrategy::LeastUsed,
        vec![
            ComboTargetSpec::new("p1", "m1"),
            ComboTargetSpec::new("p2", "m2"),
        ],
    );
    let lp1 = engine
        .pick_target(&lu, &loopback_open, &PickOptions::default())
        .unwrap();
    assert_eq!(lp1.target.provider, "p1");
    engine.note_success(&lu, &lp1.target);
    assert_eq!(
        engine
            .pick_target(&lu, &loopback_open, &PickOptions::default())
            .unwrap()
            .target
            .provider,
        "p2"
    );

    let mut rw1 = ComboTargetSpec::new("p1", "m1");
    rw1.reset_remaining_ms = Some(90_000);
    let mut rw2 = ComboTargetSpec::new("p2", "m2");
    rw2.reset_remaining_ms = Some(15_000);
    let rw = ComboSpec::new("rw", ComboStrategy::ResetWindow, vec![rw1, rw2]);
    assert_eq!(
        engine
            .pick_target(&rw, &loopback_open, &PickOptions::default())
            .unwrap()
            .target
            .provider,
        "p2"
    );

    // Metered target filtering.
    let mut m_t1 = ComboTargetSpec::new("paid", "m-paid");
    m_t1.metered = true;
    let metered = ComboSpec::new(
        "metered",
        ComboStrategy::Failover,
        vec![m_t1, ComboTargetSpec::new("free", "m-free")],
    );
    assert_eq!(
        engine
            .pick_target(&metered, &key_denied, &PickOptions::default())
            .unwrap()
            .target
            .provider,
        "free"
    );
    assert_eq!(
        engine
            .pick_target(&metered, &key_allowed, &PickOptions::default())
            .unwrap()
            .target
            .provider,
        "paid"
    );

    // Exhaustion-only cooldown recovery requires ComboStrategy::Jev AND only lifts the picked target.
    let mut j1 = ComboTargetSpec::new("sub", "m1");
    j1.exhaustion_recovery_eligible = true;
    let mut j2 = ComboTargetSpec::new("sub2", "m2");
    j2.exhaustion_recovery_eligible = true;
    let mut non_jev = ComboSpec::new(
        "non-jev",
        ComboStrategy::Failover,
        vec![j1.clone(), ComboTargetSpec::new("alt", "m2")],
    );
    non_jev.jev_subscription_fallback = true;
    let k1 = TargetKey::new("sub", "m1");
    let k2 = TargetKey::new("sub2", "m2");
    let ex_opts = CoolTargetOptions {
        status: Some(429),
        exhaustion_only: true,
        ..CoolTargetOptions::default()
    };
    engine.cooldowns_mut().cool("non-jev", &k1, 1_000, &ex_opts);
    assert_eq!(
        engine
            .pick_target(
                &non_jev,
                &loopback_open,
                &PickOptions {
                    now_ms: 1_500,
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "alt"
    );

    let mut jev = ComboSpec::new("jev", ComboStrategy::Jev, vec![j1, j2]);
    jev.jev_subscription_fallback = true;
    engine.cooldowns_mut().cool("jev", &k2, 1_000, &ex_opts);
    assert_eq!(
        engine
            .pick_target(
                &jev,
                &loopback_open,
                &PickOptions {
                    now_ms: 1_500,
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "sub"
    );
    assert!(engine.cooldowns().is_in_cooldown("jev", &k2, 1_500));

    engine.cooldowns_mut().cool("jev", &k1, 1_000, &ex_opts);
    assert_eq!(
        engine
            .pick_target(
                &jev,
                &loopback_open,
                &PickOptions {
                    now_ms: 1_500,
                    preview: true,
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "sub"
    );
    assert!(engine.cooldowns().is_in_cooldown("jev", &k1, 1_500));
    assert_eq!(
        engine
            .pick_target(
                &jev,
                &loopback_open,
                &PickOptions {
                    now_ms: 1_500,
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "sub"
    );
    assert!(!engine.cooldowns().is_in_cooldown("jev", &k1, 1_500));
    assert!(engine.cooldowns().is_in_cooldown("jev", &k2, 1_500));

    // Strict quota_only_fallback cooldown checks quota_binding.
    let mut q1 = ComboTargetSpec::new("p1", "m1");
    q1.quota_binding = Some("key-v1".to_owned());
    let mut strict = ComboSpec::new(
        "strict",
        ComboStrategy::Failover,
        vec![q1, ComboTargetSpec::new("p2", "m2")],
    );
    strict.quota_only_fallback = true;
    let qk1 = TargetKey::new("p1", "m1");
    engine.cooldowns_mut().cool(
        "strict",
        &qk1,
        2_000,
        &CoolTargetOptions {
            status: Some(429),
            quota_binding: Some("key-v1"),
            ..CoolTargetOptions::default()
        },
    );
    assert_eq!(
        engine
            .cooldowns()
            .strict_cooldown("strict", &qk1, Some("key-v1"), 2_500),
        Some(StrictCooldownKind::QuotaExhausted)
    );
    assert_eq!(
        engine
            .cooldowns()
            .strict_cooldown("strict", &qk1, Some("key-v2"), 2_500),
        None
    );
    assert_eq!(
        engine
            .pick_target(
                &strict,
                &loopback_open,
                &PickOptions {
                    now_ms: 2_500,
                    ..PickOptions::default()
                }
            )
            .unwrap()
            .target
            .provider,
        "p2"
    );
}

#[test]
fn combo_failover_seal_scopes_and_before_last_resort_fallthrough() {
    let ctx = MeteredPolicyContext::default();
    let combo = ComboSpec::new(
        "fast",
        ComboStrategy::Failover,
        vec![
            ComboTargetSpec::new("p1", "m1"),
            ComboTargetSpec::new("p1", "m2"),
            ComboTargetSpec::new("p2", "m3"),
        ],
    );
    let mut engine = ComboEngine::new();
    let first = engine
        .pick_target(
            &combo,
            &ctx,
            &PickOptions {
                now_ms: 1_000,
                ..PickOptions::default()
            },
        )
        .unwrap();

    for reason in [
        SealReason::HeaderVeto,
        SealReason::BodyVeto,
        SealReason::NonReplayable,
        SealReason::CommittedOutput,
    ] {
        let mut seal = TurnReplaySeal::new();
        seal.seal(reason);
        assert_eq!(UnsealedTurn::try_from_seal(&seal), Err(reason));
        let dec = engine.evaluate_failover(
            &seal,
            &combo,
            &ctx,
            &first,
            &FailoverFailure {
                now_ms: 1_100,
                status: Some(503),
                ..FailoverFailure::default()
            },
        );
        assert_eq!(dec, FailoverDecision::BlockedBySeal(reason));
        assert!(
            !engine
                .cooldowns()
                .is_in_cooldown("fast", &first.target, 1_100)
        );
    }

    let mut coord = TurnCoordinatorState::new();
    let permit = coord
        .reserve_dispatch(&DispatchIntent::new(SendClass::Initial, "p1/m1"))
        .unwrap();
    assert!(coord.confirm_dispatch(&permit));
    assert!(matches!(
        coord.observe_sse_event(
            Some("response.output_text.delta"),
            r#"{"type":"response.output_text.delta","delta":"hi"}"#,
            52,
        ),
        CommitDecision::Committed(_)
    ));
    assert_eq!(
        engine.evaluate_failover_with_coordinator(
            &coord,
            &combo,
            &ctx,
            &first,
            &FailoverFailure {
                now_ms: 1_200,
                status: Some(502),
                ..FailoverFailure::default()
            },
        ),
        FailoverDecision::BlockedBySeal(SealReason::CommittedOutput)
    );

    // CooldownScope::None, AccountScoped, and record_failure=false advance without cooling p1.
    let unsealed = TurnCoordinatorState::new();
    for (scope, record) in [
        (CooldownScope::None, true),
        (CooldownScope::AccountScoped, true),
        (CooldownScope::Target, false),
    ] {
        let dec = engine.evaluate_failover_with_coordinator(
            &unsealed,
            &combo,
            &ctx,
            &first,
            &FailoverFailure {
                now_ms: 1_300,
                cooldown_scope: scope,
                record_failure: record,
                status: Some(429),
                ..FailoverFailure::default()
            },
        );
        assert!(matches!(
            dec,
            FailoverDecision::NextTarget {
                ref pick,
                ref cooled_targets
            } if pick.target == TargetKey::new("p1", "m2") && cooled_targets.is_empty()
        ));
        assert!(
            !engine
                .cooldowns()
                .is_in_cooldown("fast", &first.target, 1_300)
        );
    }

    // CooldownScope::Provider cools ALL p1 targets and hops straight to p2/m3.
    let prov = engine.evaluate_failover_with_coordinator(
        &unsealed,
        &combo,
        &ctx,
        &first,
        &FailoverFailure {
            now_ms: 1_300,
            cooldown_scope: CooldownScope::Provider,
            retry_after: Some("10"),
            status: Some(402),
            ..FailoverFailure::default()
        },
    );
    match prov {
        FailoverDecision::NextTarget {
            pick,
            cooled_targets,
        } => {
            assert_eq!(pick.target, TargetKey::new("p2", "m3"));
            assert_eq!(
                cooled_targets,
                vec![TargetKey::new("p1", "m1"), TargetKey::new("p1", "m2")]
            );
        }
        other => panic!("expected NextTarget, got {other:?}"),
    }
    assert!(
        engine
            .cooldowns()
            .is_in_cooldown("fast", &TargetKey::new("p1", "m2"), 11_299)
    );
    assert!(
        !engine
            .cooldowns()
            .is_in_cooldown("fast", &TargetKey::new("p1", "m2"), 11_300)
    );

    // BeforeLastResort: falls through to last_resort when NO normal target is waitable.
    let mut t_lr = ComboTargetSpec::new("emerg", "m3");
    t_lr.last_resort = true;
    let mut lr_ft = ComboSpec::new(
        "lr-fallthrough",
        ComboStrategy::Failover,
        vec![ComboTargetSpec::new("norm1", "m1"), t_lr.clone()],
    );
    lr_ft.cooldown_wait_policy = CooldownWaitPolicy::BeforeLastResort;
    let p_norm = engine
        .pick_target(
            &lr_ft,
            &ctx,
            &PickOptions {
                now_ms: 2_000,
                ..PickOptions::default()
            },
        )
        .unwrap();
    let ft_dec = engine.evaluate_failover(
        &TurnReplaySeal::new(),
        &lr_ft,
        &ctx,
        &p_norm,
        &FailoverFailure {
            now_ms: 2_000,
            retry_after: Some("5"),
            status: Some(503),
            ..FailoverFailure::default()
        },
    );
    assert!(matches!(
        ft_dec,
        FailoverDecision::NextTarget { ref pick, .. } if pick.target == TargetKey::new("emerg", "m3")
    ));

    // BeforeLastResort: defers last_resort when another normal target IS cooling and waitable.
    let mut wait2 = ComboSpec::new(
        "wait-lr-2",
        ComboStrategy::Failover,
        vec![
            ComboTargetSpec::new("norm1", "m1"),
            ComboTargetSpec::new("norm2", "m2"),
            t_lr,
        ],
    );
    wait2.cooldown_wait_policy = CooldownWaitPolicy::BeforeLastResort;
    engine.cooldowns_mut().cool(
        "wait-lr-2",
        &TargetKey::new("norm2", "m2"),
        3_000,
        &CoolTargetOptions {
            retry_after: Some("4"),
            status: Some(429),
            ..CoolTargetOptions::default()
        },
    );
    let pick1 = engine
        .pick_target(
            &wait2,
            &ctx,
            &PickOptions {
                now_ms: 3_000,
                ..PickOptions::default()
            },
        )
        .unwrap();
    let def = engine.evaluate_failover(
        &TurnReplaySeal::new(),
        &wait2,
        &ctx,
        &pick1,
        &FailoverFailure {
            now_ms: 3_000,
            retry_after: Some("10"),
            status: Some(503),
            ..FailoverFailure::default()
        },
    );
    assert_eq!(
        def,
        FailoverDecision::DeferredForCooldownWait {
            earliest_normal_wait_ms: 4_000,
            cooled_targets: vec![TargetKey::new("norm1", "m1")],
        }
    );
}

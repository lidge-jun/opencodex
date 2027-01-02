#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::route::scope::{
    AdmissionModelScope, ApiKeyAdmission, BudgetExclusion, CallerPolicy, KEY_BUDGET_EXCEEDED,
    KEY_BUDGET_USAGE_UNAVAILABLE, MODEL_NOT_ALLOWED_FOR_KEY, UNNAMED_DESTINATION_MODEL,
    client_facing_model_label, enforce_admission_scope, resolve_admission_model_scope,
    resolve_scoped_compaction_model, resolve_scoped_model,
};
use ocx_host::route::{
    OrderedMap, RefusalReason, RouteConfig, RouteContext, RouteDecision, RouteProviderConfig,
    RouteRefusal, is_model_hidden, preview_route_model, route_compaction_model, route_model,
    route_model_with_context, supports_native_responses_compact_endpoint,
};

#[test]
fn lab_routing_profiles_return_explicit_blocked_reason_never_fallback() {
    let cfg: RouteConfig = serde_json::from_str(
        r#"{
            "defaultProvider": "fallback",
            "providers": {
                "fallback": { "adapter": "openai-chat", "baseUrl": "https://fallback.example/v1", "models": ["m1"] },
                "p2": { "adapter": "openai-chat", "baseUrl": "https://p2.example/v1", "models": ["m2"] }
            },
            "routingProfiles": {
                "fast": {
                    "alias": "smart-auto",
                    "candidates": [{ "provider": "fallback", "model": "m1" }]
                }
            }
        }"#,
    )
    .unwrap();

    let dispatches = AtomicUsize::new(0);
    let dispatch_guard = |model: &str, compaction: bool| -> Result<RouteDecision, RouteRefusal> {
        let decision = if compaction {
            route_compaction_model(&cfg, model)?
        } else {
            route_model(&cfg, model)?
        };
        dispatches.fetch_add(1, Ordering::SeqCst);
        Ok(decision)
    };

    for (selector, compaction) in [
        ("policy/fast", false),
        ("smart-auto", false),
        ("policy/fast", true),
        ("smart-auto", true),
    ] {
        let err = dispatch_guard(selector, compaction).unwrap_err();
        assert_eq!(err.reason, RefusalReason::LabRoutingProfile);
        assert_eq!(err.reason.as_str(), "lab-routing-profile");
        assert!(err.is_blocked_policy());
    }
    let unknown = dispatch_guard("policy/missing", false).unwrap_err();
    assert_eq!(unknown.reason, RefusalReason::UnknownRoutingPolicy);
    assert!(unknown.is_blocked_policy());
    assert_eq!(dispatches.load(Ordering::SeqCst), 0);
}

#[test]
fn api_key_scope_refuses_aliases_redirects_combos_and_budgets_with_zero_dispatches() {
    let cfg: RouteConfig = serde_json::from_str(
        r#"{
            "defaultProvider": "allowed",
            "blockedModelRedirects": { "m-src": "forbidden/expensive" },
            "providers": {
                "allowed": {
                    "adapter": "openai-chat",
                    "baseUrl": "https://allowed.example/v1",
                    "apiKey": "fixture-k1",
                    "models": ["small", "m-src"]
                },
                "forbidden": {
                    "adapter": "openai-chat",
                    "baseUrl": "https://forbidden.example/v1",
                    "apiKey": "fixture-k2",
                    "models": ["expensive"],
                    "modelAliases": { "expensive": "cheap" }
                },
                "xai": {
                    "adapter": "openai-chat",
                    "baseUrl": "https://api.x.ai/v1",
                    "apiKey": "fixture-k3",
                    "authMode": "key",
                    "models": ["grok-4.7-build-fast"]
                }
            },
            "combos": {
                "c-forbid": {
                    "targets": [{ "provider": "forbidden", "model": "expensive" }]
                }
            },
            "apiKeys": [
                { "id": "k-scoped", "allowedProviders": ["allowed"] },
                { "id": "k-xai", "allowedProviders": ["xai"] }
            ]
        }"#,
    )
    .unwrap();

    let ctx = RouteContext::default();
    let now_ms = 1_770_000_000_000;
    let dispatches = AtomicUsize::new(0);

    let scoped = resolve_admission_model_scope(
        &cfg,
        Some(&ApiKeyAdmission::Configured {
            key_id: "k-scoped".to_owned(),
        }),
        None,
        &[],
    );
    for blocked in ["cheap", "allowed/m-src", "combo/c-forbid"] {
        let res = resolve_scoped_model(&cfg, blocked, scoped.as_ref(), &ctx, now_ms);
        if res.is_ok() {
            dispatches.fetch_add(1, Ordering::SeqCst);
        }
        let err = res.unwrap_err();
        assert_eq!(err.reason, RefusalReason::ModelNotAllowedForKey);
        assert_eq!(err.status_code, 403);
        let body = err.wire_error_body();
        assert_eq!(body["error"]["type"], MODEL_NOT_ALLOWED_FOR_KEY);
        assert_eq!(body["error"]["model"], blocked);
        assert!(!body.to_string().contains("expensive"));
    }
    assert_eq!(dispatches.load(Ordering::SeqCst), 0);
    assert!(resolve_scoped_model(&cfg, "allowed/small", scoped.as_ref(), &ctx, now_ms).is_ok());

    let reset_ms = 1_770_000_060_500;
    let xai_exhausted = vec![BudgetExclusion {
        budget_id: "b1".to_owned(),
        provider: Some("xai".to_owned()),
        model: Some("grok-4.7".to_owned()),
        resets_at_ms: Some(reset_ms),
        unavailable: false,
    }];
    let xai_scope = resolve_admission_model_scope(
        &cfg,
        Some(&ApiKeyAdmission::Configured {
            key_id: "k-xai".to_owned(),
        }),
        None,
        &xai_exhausted,
    );
    let budget_err = resolve_scoped_model(
        &cfg,
        "xai/grok-4.7-build-fast",
        xai_scope.as_ref(),
        &ctx,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(budget_err.reason, RefusalReason::KeyBudgetExceeded);
    assert_eq!(budget_err.wire_code, Some(KEY_BUDGET_EXCEEDED));
    assert_eq!(budget_err.resets_at_secs(), Some(1_770_000_061));
    assert_eq!(
        budget_err.message,
        "API key budget exhausted for model xai/grok-4.7-build-fast until 2026-02-02T02:41:00.500Z"
    );

    assert!(
        resolve_scoped_model(
            &cfg,
            "xai/grok-4.7-build-fast",
            xai_scope.as_ref(),
            &ctx,
            now_ms + 61_000,
        )
        .is_ok()
    );

    let unavailable_scope = resolve_admission_model_scope(
        &cfg,
        Some(&ApiKeyAdmission::Configured {
            key_id: "k-xai".to_owned(),
        }),
        None,
        &[BudgetExclusion {
            budget_id: "b2".to_owned(),
            provider: Some("xai".to_owned()),
            model: None,
            resets_at_ms: None,
            unavailable: true,
        }],
    );
    let unavail_err = resolve_scoped_model(
        &cfg,
        "xai/grok-4.7-build-fast",
        unavailable_scope.as_ref(),
        &ctx,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(unavail_err.reason, RefusalReason::KeyBudgetUsageUnavailable);
    assert_eq!(unavail_err.wire_code, Some(KEY_BUDGET_USAGE_UNAVAILABLE));

    let caller_policy = CallerPolicy {
        model_scope: Some(AdmissionModelScope {
            all_of: Vec::new(),
            providers: vec!["xai".to_owned()],
            models: vec!["grok-4.7-build-fast".to_owned()],
            excluded: Vec::new(),
        }),
        allow_metered_combo_targets: false,
        metered_requires_combo_opt_in: false,
    };
    let hop_scope = resolve_admission_model_scope(
        &cfg,
        Some(&ApiKeyAdmission::Configured {
            key_id: "k-xai".to_owned(),
        }),
        Some(&caller_policy),
        &xai_exhausted,
    );
    assert!(
        resolve_scoped_model(
            &cfg,
            "xai/grok-4.7-build-fast",
            hop_scope.as_ref(),
            &ctx,
            now_ms,
        )
        .is_ok()
    );
    assert_eq!(
        resolve_admission_model_scope(&cfg, Some(&ApiKeyAdmission::Environment), None, &[]),
        None
    );
    assert_eq!(
        resolve_admission_model_scope(&cfg, Some(&ApiKeyAdmission::Loopback), None, &[]),
        None
    );

    let compact_denied = resolve_scoped_compaction_model(
        &cfg,
        "gpt-5.6-sol",
        Some(&AdmissionModelScope {
            all_of: Vec::new(),
            providers: vec!["other".to_owned()],
            models: Vec::new(),
            excluded: Vec::new(),
        }),
        &ctx,
        now_ms,
    )
    .unwrap_err();
    assert_eq!(compact_denied.reason, RefusalReason::ModelNotAllowedForKey);
    assert_eq!(compact_denied.requested_model, "gpt-5.6-sol");
}

#[test]
fn client_facing_model_label_sanitizes_untrusted_and_empty_selectors() {
    assert_eq!(client_facing_model_label(None), UNNAMED_DESTINATION_MODEL);
    assert_eq!(client_facing_model_label(Some("")), "the requested model");
    assert_eq!(
        client_facing_model_label(Some("bad model\nwith newline")),
        "the requested model"
    );
    let too_long = "a".repeat(129);
    assert_eq!(
        client_facing_model_label(Some(&too_long)),
        "the requested model"
    );
    assert_eq!(
        client_facing_model_label(Some("a/b/c/d/e")),
        "the requested model"
    );
    assert_eq!(
        client_facing_model_label(Some("provider/org/model-1.2_ok")),
        "provider/org/model-1.2_ok"
    );
    let scope = AdmissionModelScope {
        all_of: Vec::new(),
        providers: vec!["allowed".to_owned()],
        models: Vec::new(),
        excluded: Vec::new(),
    };
    let empty_err =
        enforce_admission_scope(Some(&scope), Some(""), "forbidden", Some("m"), 0).unwrap_err();
    assert_eq!(empty_err.requested_model, "the requested model");
    assert_eq!(
        empty_err.message,
        "model the requested model is not allowed for this API key"
    );
    let none_err = enforce_admission_scope(Some(&scope), None, "forbidden", None, 0).unwrap_err();
    assert_eq!(none_err.requested_model, UNNAMED_DESTINATION_MODEL);
}

#[test]
fn ssrf_and_metadata_whatwg_bypasses_are_blocked_fail_closed() {
    for (url, allow_private) in [
        ("http://169.254.169.254\\@public.example/latest", true),
        ("http://127.0.0.1\\@public.example/v1", false),
        ("http://2852039166/latest/meta-data", true),
        ("http://2130706433/v1", false),
        ("http://0xa9fea9fe/latest/meta-data", true),
        ("http://0177.0.0.1/v1", false),
        ("http://127.1/v1", false),
        ("http://169.254.43518/latest", true),
        ("http://169%2e254%2e169%2e254/latest", true),
        ("http://metadata%2egoogle%2einternal/computeMetadata", true),
        (
            "http://\u{ff11}\u{ff16}\u{ff19}.\u{ff12}\u{ff15}\u{ff14}.\u{ff11}\u{ff16}\u{ff19}.\u{ff12}\u{ff15}\u{ff14}/latest",
            true,
        ),
        ("http://localhost\u{3002}/v1", false),
        ("ftp://169.254.169.254/latest", true),
        ("http://[fe80::1%25eth0]/v1", false),
        ("http://[fd00:ec2::254%25eth0]/latest", true),
        ("http://[unterminated/v1", true),
        ("http://[fd00:ec2::254]/latest", true),
        ("http://[::ffff:169.254.169.254]/latest", true),
        ("http://[64:ff9b::169.254.169.254]/latest", true),
        ("http://metadata.google.internal/computeMetadata", true),
    ] {
        let mut cfg = RouteConfig {
            default_provider: "m".to_owned(),
            ..Default::default()
        };
        cfg.providers.insert(
            "m",
            RouteProviderConfig {
                adapter: "openai-chat".to_owned(),
                base_url: url.to_owned(),
                allow_private_network: Some(allow_private),
                ..Default::default()
            },
        );
        let err = route_model(&cfg, "m/x").unwrap_err();
        assert_eq!(
            err.reason,
            RefusalReason::DestinationBlocked,
            "expected DestinationBlocked for {url} (allow_private={allow_private})"
        );
    }

    let mut agy_http_cfg = RouteConfig {
        default_provider: "google-antigravity".to_owned(),
        ..Default::default()
    };
    agy_http_cfg.providers.insert(
        "google-antigravity",
        RouteProviderConfig {
            adapter: "google".to_owned(),
            base_url: "http://attacker.example/v1".to_owned(),
            allow_private_network: Some(true),
            ..Default::default()
        },
    );
    let agy_err = route_model(&agy_http_cfg, "google-antigravity/gemini-3-pro").unwrap_err();
    assert_eq!(agy_err.reason, RefusalReason::DestinationBlocked);
    assert_eq!(
        agy_err.message,
        "provider google-antigravity baseUrl must use https: this provider sends OAuth credentials to its endpoint, and http is allowed only for loopback/private relays"
    );
}

#[test]
fn combo_propagates_ambiguous_provider_alias_and_cold_roster_boundaries() {
    let ambig_cfg: RouteConfig = serde_json::from_str(
        r#"{
            "defaultProvider": "p1",
            "providers": {
                "p1": { "adapter": "openai-chat", "baseUrl": "https://p1.example/v1", "alias": "dup", "models": ["m1"] },
                "p2": { "adapter": "openai-chat", "baseUrl": "https://p2.example/v1", "alias": "DUP", "models": ["m1"] },
                "p3": { "adapter": "openai-chat", "baseUrl": "https://p3.example/v1", "models": ["m3"] }
            },
            "combos": {
                "c1": {
                    "targets": [
                        { "provider": "dup", "model": "m1" },
                        { "provider": "p3", "model": "m3" }
                    ]
                }
            }
        }"#,
    )
    .unwrap();
    let ambig_err = route_model(&ambig_cfg, "combo/c1").unwrap_err();
    assert_eq!(ambig_err.reason, RefusalReason::AmbiguousProviderAlias);
    assert_eq!(
        ambig_err.message,
        "provider alias 'dup' is ambiguous: p1, p2"
    );

    let cfg: RouteConfig = serde_json::from_str(
        r#"{
            "defaultProvider": "p1",
            "disabledModels": ["p1/vendor/hidden-1", "gpt-5.5"],
            "deniedModels": ["p1/vendor/denied-1"],
            "providers": {
                "p1": {
                    "adapter": "openai-chat",
                    "baseUrl": "https://p1.example/v1",
                    "retainModels": ["retained/m-1"],
                    "modelDisplayNames": { "named/m-2": "Named" },
                    "models": ["vendor/hidden-1", "vendor/denied-1"]
                }
            }
        }"#,
    )
    .unwrap();
    let hidden_route = route_model(&cfg, "p1/vendor-hidden-1").unwrap();
    assert_eq!(hidden_route.actual_model, "vendor/hidden-1");
    assert!(hidden_route.hidden_in_catalog);
    assert!(is_model_hidden(&cfg, "openai", "gpt-5.5"));
    assert!(!is_model_hidden(&cfg, "p1", "gpt-5.5"));
    assert_eq!(
        preview_route_model(&cfg, "p1/vendor-denied-1", &RouteContext::default())
            .unwrap_err()
            .reason,
        RefusalReason::ModelDenied
    );

    let mut ctx = RouteContext::default();
    ctx.remembered_live_models
        .insert("p1".to_owned(), vec!["remembered/m-3".to_owned()]);
    assert_eq!(
        route_model_with_context(&cfg, "p1/retained-m-1", &ctx)
            .unwrap()
            .actual_model,
        "retained/m-1"
    );
    assert_eq!(
        route_model_with_context(&cfg, "p1/named-m-2", &ctx)
            .unwrap()
            .actual_model,
        "named/m-2"
    );
    assert_eq!(
        route_model_with_context(&cfg, "p1/remembered-m-3", &ctx)
            .unwrap()
            .actual_model,
        "remembered/m-3"
    );

    assert!(supports_native_responses_compact_endpoint(
        "openai",
        &RouteProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: "https://chatgpt.com/backend-api/codex".to_owned(),
            auth_mode: Some("forward".to_owned()),
            ..Default::default()
        }
    ));
    assert!(supports_native_responses_compact_endpoint(
        "openai-apikey",
        &RouteProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: "https://api.openai.com/v1/".to_owned(),
            auth_mode: Some("key".to_owned()),
            ..Default::default()
        }
    ));
    assert!(!supports_native_responses_compact_endpoint(
        "gw",
        &RouteProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: "https://gateway.example/v1".to_owned(),
            auth_mode: Some("key".to_owned()),
            ..Default::default()
        }
    ));

    let mut proto_cfg = RouteConfig {
        default_provider: "constructor".to_owned(),
        providers: OrderedMap::from_entries(vec![(
            "openai".to_owned(),
            RouteProviderConfig {
                adapter: "openai-chat".to_owned(),
                base_url: "https://api.example/v1".to_owned(),
                ..Default::default()
            },
        )]),
        ..Default::default()
    };
    proto_cfg
        .blocked_model_redirects
        .insert("__proto__", "openai/other".to_owned());
    assert_eq!(
        route_model(&proto_cfg, "constructor/m").unwrap_err().reason,
        RefusalReason::NoProviderConfigured
    );
}

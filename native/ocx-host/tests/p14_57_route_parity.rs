#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::route::scope::{
    AdmissionModelScope, ApiKeyAdmission, BudgetExclusion, CallerPolicy, KEY_BUDGET_EXCEEDED,
    KEY_BUDGET_USAGE_UNAVAILABLE, MODEL_NOT_ALLOWED_FOR_KEY, admission_model_scope_of,
    destination_allowed_by_scope, enforce_admission_scope, intersect_admission_model_scopes,
    resolve_admission_model_scope, resolve_scoped_compaction_model, resolve_scoped_model,
    route_allowed_by_scope,
};
use ocx_host::route::{
    OrderedMap, RefusalReason, RouteApiKeyEntry, RouteConfig, RouteContext, RouteDecision,
    RouteProviderConfig, RouteRefusal, has_brace_template, is_model_hidden, preview_route_model,
    registry_catalog, route_compaction_model, route_model, route_model_with_context,
    supports_native_responses_compact_endpoint,
};
use serde::Deserialize;

const PARITY_FIXTURE_JSON: &str = include_str!("fixtures/p14_57_route_parity.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParityFixture {
    registry_provider_count: usize,
    registry_checks: Vec<RegistryCheck>,
    cases: Vec<RouteParityCase>,
    scope_cases: Vec<ScopeGroup>,
    intersected_checks: Vec<IntersectedCheck>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryCheck {
    id: String,
    model: String,
    alias: Option<String>,
    expected_provider_id: String,
    expected_actual_model: String,
    expected_adapter: String,
    expected_base_url: String,
    expected_auth_mode: Option<String>,
    expected_google_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouteParityCase {
    name: String,
    mode: String,
    config: RouteConfig,
    model: String,
    expected: ExpectedOutcome,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedOk {
    provider_id: String,
    actual_model: String,
    route_kind: String,
    route_reason: String,
    effective_adapter: String,
    effective_base_url: String,
    effective_auth_mode: Option<String>,
    effective_google_mode: Option<String>,
    codex_account_id: Option<String>,
    codex_account_namespace: Option<String>,
    credential_domain_rewrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ExpectedOutcome {
    Ok(Box<ExpectedOk>),
    Err {
        #[serde(rename = "tsErrorName")]
        ts_error_name: String,
        #[serde(rename = "tsErrorMessage")]
        ts_error_message: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeGroup {
    name: String,
    entry: ScopeEntrySpec,
    checks: Vec<ScopeCheck>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeEntrySpec {
    allowed_providers: Option<Vec<String>>,
    allowed_models: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeCheck {
    provider: String,
    model: String,
    allowed: bool,
    refusal_body: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntersectedCheck {
    provider: String,
    model: String,
    allowed: bool,
    unnamed_allowed: bool,
}

fn load_fixture() -> ParityFixture {
    serde_json::from_str(PARITY_FIXTURE_JSON).expect("parity fixture must parse")
}

#[test]
fn differential_parity_all_132_registry_providers() {
    let fixture = load_fixture();
    let catalog = registry_catalog();
    assert_eq!(catalog.len(), 132);
    assert_eq!(fixture.registry_provider_count, 132);
    assert_eq!(fixture.registry_checks.len(), 132);

    for check in &fixture.registry_checks {
        let entry = catalog
            .find(&check.id)
            .unwrap_or_else(|| panic!("registry missing provider {}", check.id));
        assert_eq!(entry.alias.as_deref(), check.alias.as_deref());
        let base_url = if has_brace_template(&entry.base_url) {
            replace_templates(&entry.base_url, "test-val")
        } else {
            entry.base_url.clone()
        };
        let mut provider = RouteProviderConfig {
            adapter: entry.adapter.clone(),
            base_url,
            ..Default::default()
        };
        if entry.auth_kind == "key" {
            provider.auth_mode = Some("key".to_owned());
            provider.api_key = Some("test-key-placeholder".to_owned());
        }
        if entry.id == "anthropic2" {
            provider.auth_mode = Some("oauth".to_owned());
            provider.anthropic_oauth_instance = Some("anthropic2".to_owned());
        }
        let mut cfg = RouteConfig {
            default_provider: entry.id.clone(),
            ..Default::default()
        };
        cfg.providers.insert(entry.id.clone(), provider);
        let selector = format!("{}/{}", entry.id, check.model);
        let decision = route_model(&cfg, &selector)
            .unwrap_or_else(|err| panic!("provider {} failed: {}", entry.id, err));
        assert_eq!(
            decision.provider_id, check.expected_provider_id,
            "provider_id mismatch for {}",
            check.id
        );
        assert_eq!(
            decision.actual_model, check.expected_actual_model,
            "actual_model mismatch for {}",
            check.id
        );
        assert_eq!(
            decision.effective_adapter, check.expected_adapter,
            "adapter mismatch for {}",
            check.id
        );
        assert_eq!(
            decision.effective_base_url, check.expected_base_url,
            "baseUrl mismatch for {}",
            check.id
        );
        assert_eq!(
            decision.effective_auth_mode, check.expected_auth_mode,
            "authMode mismatch for {}",
            check.id
        );
        assert_eq!(
            decision.effective_google_mode, check.expected_google_mode,
            "googleMode mismatch for {}",
            check.id
        );
        if let Some(alias) = &check.alias {
            let alias_selector = format!("{alias}/{}", check.model);
            let aliased = route_model(&cfg, &alias_selector)
                .unwrap_or_else(|err| panic!("alias {alias} for {} failed: {}", entry.id, err));
            assert_eq!(aliased.provider_id, check.expected_provider_id);
            assert_eq!(aliased.actual_model, check.expected_actual_model);
        }
    }
}

fn replace_templates(raw: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        if let Some(close) = after.find('}') {
            out.push_str(replacement);
            rest = &after[close + 1..];
        } else {
            out.push_str(&rest[open..]);
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

#[test]
fn differential_parity_route_and_compaction_cases_match_ts() {
    let fixture = load_fixture();
    for case in &fixture.cases {
        let actual = if case.mode == "compaction" {
            route_compaction_model(&case.config, &case.model)
        } else {
            route_model(&case.config, &case.model)
        };
        match (&case.expected, actual) {
            (ExpectedOutcome::Ok(exp), Ok(got)) => {
                assert_eq!(got.provider_id, exp.provider_id, "case {}", case.name);
                assert_eq!(got.actual_model, exp.actual_model, "case {}", case.name);
                assert_eq!(
                    got.route_kind.as_str(),
                    exp.route_kind,
                    "case {}",
                    case.name
                );
                assert_eq!(got.route_reason, exp.route_reason, "case {}", case.name);
                assert_eq!(
                    got.effective_adapter, exp.effective_adapter,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.effective_base_url, exp.effective_base_url,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.effective_auth_mode, exp.effective_auth_mode,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.effective_google_mode, exp.effective_google_mode,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.codex_account_id, exp.codex_account_id,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.codex_account_namespace, exp.codex_account_namespace,
                    "case {}",
                    case.name
                );
                assert_eq!(
                    got.credential_domain_rewrite, exp.credential_domain_rewrite,
                    "case {}",
                    case.name
                );
            }
            (
                ExpectedOutcome::Err {
                    ts_error_name,
                    ts_error_message,
                },
                Err(refusal),
            ) => {
                assert_refusal_matches_ts(&case.name, ts_error_name, ts_error_message, &refusal);
            }
            (ExpectedOutcome::Ok(_), Err(refusal)) => {
                panic!("case {} expected Ok, got Err({:?})", case.name, refusal);
            }
            (
                ExpectedOutcome::Err {
                    ts_error_message, ..
                },
                Ok(got),
            ) => {
                panic!(
                    "case {} expected Err({}), got Ok({:?})",
                    case.name, ts_error_message, got
                );
            }
        }
    }
}

fn assert_refusal_matches_ts(
    name: &str,
    ts_error_name: &str,
    ts_error_message: &str,
    refusal: &RouteRefusal,
) {
    match ts_error_name {
        "ModelDeniedError" => {
            assert_eq!(refusal.reason, RefusalReason::ModelDenied, "case {name}");
            assert_eq!(refusal.status_code, 403, "case {name}");
            assert_eq!(refusal.wire_type, "model_denied", "case {name}");
        }
        "NoEnabledOpenAiProviderError" => {
            assert_eq!(
                refusal.reason,
                RefusalReason::NoEnabledOpenAiProvider,
                "case {name}"
            );
        }
        "AnthropicSecondaryInstanceUnavailableError" => {
            assert_eq!(
                refusal.reason,
                RefusalReason::AnthropicSecondaryInstanceUnavailable,
                "case {name}"
            );
            assert_eq!(refusal.status_code, 401, "case {name}");
        }
        "UnknownRoutingPolicyError" => {
            assert_eq!(
                refusal.reason,
                RefusalReason::UnknownRoutingPolicy,
                "case {name}"
            );
            assert!(refusal.is_blocked_policy(), "case {name}");
        }
        _ => {
            assert!(
                !refusal.message.is_empty(),
                "case {name} expected non-empty refusal matching TS '{ts_error_message}'"
            );
        }
    }
}

#[test]
fn differential_parity_admission_scope_and_intersection() {
    let fixture = load_fixture();
    let now_ms = 1_770_000_000_000;
    for group in &fixture.scope_cases {
        let entry = RouteApiKeyEntry {
            id: "scoped".to_owned(),
            allowed_providers: group.entry.allowed_providers.clone(),
            allowed_models: group.entry.allowed_models.clone(),
            allow_metered_combo_targets: None,
        };
        let scope = admission_model_scope_of(&entry, Vec::new());
        for check in &group.checks {
            let allowed =
                route_allowed_by_scope(scope.as_ref(), &check.provider, &check.model, now_ms);
            assert_eq!(
                allowed, check.allowed,
                "scope group {} ({}/{})",
                group.name, check.provider, check.model
            );
            if !allowed {
                let err = enforce_admission_scope(
                    scope.as_ref(),
                    Some("caller-sel"),
                    &check.provider,
                    Some(&check.model),
                    now_ms,
                )
                .unwrap_err();
                assert_eq!(err.status_code, 403);
                assert_eq!(err.wire_type, MODEL_NOT_ALLOWED_FOR_KEY);
                assert_eq!(Some(err.wire_error_body()), check.refusal_body);
            }
        }
    }

    let scope_a = admission_model_scope_of(
        &RouteApiKeyEntry {
            id: "a".to_owned(),
            allowed_providers: Some(vec!["p1".to_owned(), "p2".to_owned()]),
            allowed_models: None,
            allow_metered_combo_targets: None,
        },
        Vec::new(),
    );
    let scope_b = admission_model_scope_of(
        &RouteApiKeyEntry {
            id: "b".to_owned(),
            allowed_providers: None,
            allowed_models: Some(vec!["p2/m2".to_owned()]),
            allow_metered_combo_targets: None,
        },
        Vec::new(),
    );
    let intersected = intersect_admission_model_scopes(scope_a, scope_b);
    for check in &fixture.intersected_checks {
        assert_eq!(
            route_allowed_by_scope(intersected.as_ref(), &check.provider, &check.model, now_ms),
            check.allowed
        );
        assert_eq!(
            destination_allowed_by_scope(intersected.as_ref(), &check.provider, None, now_ms),
            check.unnamed_allowed
        );
    }
}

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
fn api_key_scope_refuses_aliases_redirects_and_budgets_with_zero_dispatches() {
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
    for blocked in ["cheap", "allowed/m-src"] {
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

    let permitted = resolve_scoped_model(&cfg, "allowed/small", scoped.as_ref(), &ctx, now_ms);
    assert!(permitted.is_ok());

    let xai_exhausted = vec![BudgetExclusion {
        budget_id: "b1".to_owned(),
        provider: Some("xai".to_owned()),
        model: Some("grok-4.7".to_owned()),
        resets_at_ms: Some(now_ms + 60_500),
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
    assert_eq!(
        budget_err.resets_at_secs(),
        Some((now_ms + 60_500 + 999) / 1000)
    );

    let after_reset = resolve_scoped_model(
        &cfg,
        "xai/grok-4.7-build-fast",
        xai_scope.as_ref(),
        &ctx,
        now_ms + 61_000,
    );
    assert!(after_reset.is_ok());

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
            now_ms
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
fn hidden_models_cold_roster_ssrf_and_compact_endpoint_boundaries() {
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

    for meta_url in [
        "http://[fd00:ec2::254]/latest",
        "http://[::ffff:169.254.169.254]/latest",
        "http://[64:ff9b::169.254.169.254]/latest",
        "http://metadata.google.internal/computeMetadata",
    ] {
        let mut meta_cfg = RouteConfig {
            default_provider: "m".to_owned(),
            ..Default::default()
        };
        meta_cfg.providers.insert(
            "m",
            RouteProviderConfig {
                adapter: "openai-chat".to_owned(),
                base_url: meta_url.to_owned(),
                allow_private_network: Some(true),
                ..Default::default()
            },
        );
        let err = route_model(&meta_cfg, "m/x").unwrap_err();
        assert_eq!(
            err.reason,
            RefusalReason::DestinationBlocked,
            "url={meta_url}"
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
    assert_eq!(
        route_model(&agy_http_cfg, "google-antigravity/gemini-3-pro")
            .unwrap_err()
            .reason,
        RefusalReason::DestinationBlocked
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

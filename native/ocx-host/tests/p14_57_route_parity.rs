#![forbid(unsafe_code)]

use ocx_host::route::scope::{
    MODEL_NOT_ALLOWED_FOR_KEY, admission_model_scope_of, destination_allowed_by_scope,
    enforce_admission_scope, intersect_admission_model_scopes, route_allowed_by_scope,
};
use ocx_host::route::{
    RefusalReason, RouteApiKeyEntry, RouteConfig, RouteProviderConfig, RouteRefusal,
    has_brace_template, registry_catalog, route_compaction_model, route_model,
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
            "{}",
            check.id
        );
        assert_eq!(
            decision.actual_model, check.expected_actual_model,
            "{}",
            check.id
        );
        assert_eq!(
            decision.effective_adapter, check.expected_adapter,
            "{}",
            check.id
        );
        assert_eq!(
            decision.effective_base_url, check.expected_base_url,
            "{}",
            check.id
        );
        assert_eq!(
            decision.effective_auth_mode, check.expected_auth_mode,
            "{}",
            check.id
        );
        assert_eq!(
            decision.effective_google_mode, check.expected_google_mode,
            "{}",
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

fn expected_refusal_contract(case_name: &str) -> (RefusalReason, u16) {
    match case_name {
        "ambiguous_provider_alias_refused" => (RefusalReason::AmbiguousProviderAlias, 404),
        "template_model_alias_ambiguous_bare_refused" => (RefusalReason::AmbiguousModelAlias, 404),
        "ambiguous_slug_refused" => (RefusalReason::AmbiguousModelId, 404),
        "denied_model_encoded_slug_refused" | "combo_all_denied_refuses_with_model_denied" => {
            (RefusalReason::ModelDenied, 403)
        }
        "bare_openai_without_canonical_openai_refused_in_route_model"
        | "account_qualified_openai_stays_fail_closed_in_compaction"
        | "compaction_with_disabled_default_refused" => {
            (RefusalReason::NoEnabledOpenAiProvider, 404)
        }
        "account_namespace_rejects_non_openai_model" => {
            (RefusalReason::InvalidAccountNamespaceModel, 404)
        }
        "blocked_redirect_cycle_refused" => (RefusalReason::RedirectCycle, 400),
        "blocked_redirect_max_depth_6_refused" => (RefusalReason::RedirectMaxDepth, 400),
        "blocked_redirect_pinned_account_cross_provider_refused" => {
            (RefusalReason::RedirectPinnedAccountEscape, 400)
        }
        "anthropic2_missing_refused" => (RefusalReason::AnthropicSecondaryInstanceUnavailable, 401),
        "legacy_chatgpt_rejected" | "legacy_openai_multi_rejected" => {
            (RefusalReason::NoProviderConfigured, 404)
        }
        "ssrf_private_network_blocked_without_opt_in"
        | "ssrf_metadata_blocked_even_with_allow_private" => {
            (RefusalReason::DestinationBlocked, 403)
        }
        "vertex_forward_auth_refused" => (RefusalReason::VertexForwardUnsupported, 400),
        "unknown_policy_refused_never_falls_back" => (RefusalReason::UnknownRoutingPolicy, 404),
        other => panic!("unmapped error parity case: {other}"),
    }
}

fn assert_refusal_matches_ts(
    name: &str,
    ts_error_name: &str,
    ts_error_message: &str,
    refusal: &RouteRefusal,
) {
    let (expected_reason, expected_status) = expected_refusal_contract(name);
    assert_eq!(
        refusal.reason, expected_reason,
        "reason mismatch for {name}"
    );
    assert_eq!(
        refusal.status_code, expected_status,
        "status mismatch for {name}"
    );
    assert_eq!(
        refusal.message, ts_error_message,
        "exact TS message mismatch for {name} ({ts_error_name})"
    );
    if ts_error_name == "ModelDeniedError" {
        assert_eq!(refusal.wire_type, "model_denied", "case {name}");
        assert_eq!(refusal.wire_code, Some("model_denied"), "case {name}");
    }
    if ts_error_name == "UnknownRoutingPolicyError" {
        assert!(refusal.is_blocked_policy(), "case {name}");
    }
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

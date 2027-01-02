//! P15-28 integration tests: provider definitions, all 132 registry rows, policy resolution,
//! aliases, renamed custom rows, lookalike URLs, non-default ports, custom paths,
//! unknown-capability fail-closed isolation, and engine-state.v1.json defaults.
#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;

use ocx_providers::{
    EngineKind, InboundWire, ModelCapabilities, ObservedModelLimits, OrderedMap, ProviderAuthKind,
    ProviderCatalog, ProviderConfig, ResolveModelPolicyInput, StaticPolicySource,
    clamp_observed_model_limits, resolve_model_policy,
};
use ocx_wire::{JsonDoc, JsonValue};

fn repo_data_path(file: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../data/providers")
        .join(file)
}

fn load_shipped_catalog() -> ProviderCatalog {
    let reg = fs::read_to_string(repo_data_path("registry.v1.json")).expect("read registry");
    let cap = fs::read_to_string(repo_data_path("capability-map.json")).expect("read cap map");
    let eng =
        fs::read_to_string(repo_data_path("engine-state.v1.json")).expect("read engine state");
    ProviderCatalog::load(&reg, &cap, Some(&eng)).expect("load shipped catalog")
}

#[test]
fn loads_all_132_providers_and_engine_state_defaults_to_ts() {
    let catalog = load_shipped_catalog();
    assert_eq!(catalog.ordered.len(), 132);
    assert_eq!(catalog.entries.len(), 132);
    assert!(catalog.unavailable.is_empty());
    assert_eq!(catalog.registry_sha256.len(), 64);

    let engine_state = catalog.engine_state.as_ref().expect("engine state loaded");
    assert_eq!(engine_state.schema_version, 1);
    assert_eq!(engine_state.default_engine, EngineKind::Ts);
    assert_eq!(engine_state.providers.len(), 132);

    for entry in &catalog.entries {
        assert_eq!(
            catalog.engine_for_provider(&entry.id),
            EngineKind::Ts,
            "provider {} must default to ts",
            entry.id
        );
        let model_id = entry
            .default_model
            .as_deref()
            .or_else(|| {
                entry
                    .models
                    .as_deref()
                    .and_then(|m| m.first().map(String::as_str))
            })
            .unwrap_or("test-model");
        let base_url = if entry.base_url.contains('{') {
            "https://example-resource.openai.azure.com/openai".to_owned()
        } else {
            entry.base_url.clone()
        };
        let provider = ProviderConfig {
            adapter: entry.adapter.clone(),
            base_url,
            auth_mode: Some(entry.auth_kind),
            ..Default::default()
        };
        let resolved = resolve_model_policy(&ResolveModelPolicyInput {
            provider_name: &entry.id,
            model_id,
            provider: &provider,
            registry_entry: Some(entry),
            transport_matched_registry: true,
            inbound_wire: Some(InboundWire::Responses),
            model_capabilities: None,
            effective_auth: None,
            effective_alias: None,
            effective_alias_source: None,
        })
        .unwrap_or_else(|e| panic!("failed to resolve {}: {e}", entry.id));
        assert_eq!(resolved.version, 1);
        assert_eq!(resolved.provider_name, entry.id);
        assert!(resolved.transport_matched_registry);
        assert!(!resolved.model.adapter.is_empty());
    }
}

#[test]
fn alias_renamed_custom_row_lookalike_port_and_path_resolution() {
    let catalog = load_shipped_catalog();

    // Alias lookup: agy -> google-antigravity
    let agy = catalog.get_entry("agy").expect("agy alias must resolve");
    assert_eq!(agy.id, "google-antigravity");

    // Renamed custom row pointing at canonical DeepSeek endpoint resolves registry metadata
    let renamed_ds = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com/".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    let ds_entry = catalog
        .registry_entry_for_provider_destination(&renamed_ds)
        .expect("renamed custom row with canonical DeepSeek URL must match");
    assert_eq!(ds_entry.id, "deepseek");

    // Lookalike URL must NOT match registry destination
    let lookalike = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com.evil.test".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert!(
        catalog
            .registry_entry_for_provider_destination(&lookalike)
            .is_none()
    );

    // Non-default port must NOT match registry destination
    let wrong_port = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com:8443".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert!(
        catalog
            .registry_entry_for_provider_destination(&wrong_port)
            .is_none()
    );

    // Custom path must NOT match registry destination
    let custom_path = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com/custom/v2".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert!(
        catalog
            .registry_entry_for_provider_destination(&custom_path)
            .is_none()
    );

    // Default HTTPS port :443 normalizes cleanly to canonical endpoint
    let default_port = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com:443".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert_eq!(
        catalog
            .registry_entry_for_provider_destination(&default_port)
            .map(|e| e.id.as_str()),
        Some("deepseek")
    );
}

#[test]
fn unknown_capability_refusal_blocks_only_that_provider_row() {
    let reg_raw = fs::read_to_string(repo_data_path("registry.v1.json")).expect("read registry");
    let cap_raw = fs::read_to_string(repo_data_path("capability-map.json")).expect("read cap map");
    let mut doc = JsonDoc::parse_str(&reg_raw).expect("parse registry");

    // Inject an unknown capability into ONLY the `deepseek` row.
    let providers = doc
        .get_mut("providers")
        .and_then(JsonValue::as_array_mut)
        .expect("providers array");
    let mut injected = false;
    for row in providers.iter_mut() {
        let Some(obj) = row.as_object_mut() else {
            continue;
        };
        if obj.get("id").and_then(JsonValue::as_str) == Some("deepseek") {
            let reqs = obj
                .get_mut("requires")
                .and_then(JsonValue::as_array_mut)
                .expect("requires array");
            reqs.push(JsonValue::from("provider.futureUnknownCapabilityV99"));
            injected = true;
            break;
        }
    }
    assert!(injected);

    let catalog = ProviderCatalog::load(&doc.to_json_string(), &cap_raw, None)
        .expect("unknown capability must isolate row, not crash entire catalog");
    assert_eq!(catalog.ordered.len(), 132);
    assert_eq!(catalog.entries.len(), 131);
    assert_eq!(catalog.unavailable.len(), 1);
    assert!(catalog.get_entry("deepseek").is_none());

    // Direct selector blocked (fail-closed)
    let err = catalog
        .assert_provider_available("deepseek", None)
        .expect_err("deepseek must be refused");
    assert_eq!(err.code, "provider_capability_unsupported");
    assert_eq!(err.provider_id, "deepseek");
    assert_eq!(err.missing, "provider.futureUnknownCapabilityV99");

    // Renamed custom row pointing at deepseek's destination is ALSO blocked
    let renamed = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    let dest_err = catalog
        .assert_provider_available("my-renamed-ds", Some(&renamed))
        .expect_err("renamed row pointing at unavailable destination must be refused");
    assert_eq!(dest_err.provider_id, "deepseek");
    assert!(
        catalog
            .registry_entry_for_provider_destination(&renamed)
            .is_none()
    );

    // Other rows remain 100% operational
    assert!(catalog.assert_provider_available("mistral", None).is_ok());
    assert!(
        catalog
            .assert_provider_available("openrouter", None)
            .is_ok()
    );
    assert!(catalog.get_entry("mistral").is_some());
    let mistral_cfg = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.mistral.ai/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert_eq!(
        catalog
            .registry_entry_for_provider_destination(&mistral_cfg)
            .map(|e| e.id.as_str()),
        Some("mistral")
    );
}

#[test]
fn policy_edge_cases_openrouter_guard_caps_fast_opt_in_and_clamp() {
    let catalog = load_shipped_catalog();

    // OpenRouter service-tier guard rejects non-canonical URL
    let or_entry = catalog.get_entry("openrouter").expect("openrouter");
    let non_canon_or = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://openrouter.ai.evil.test/api/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    let res = resolve_model_policy(&ResolveModelPolicyInput {
        provider_name: "openrouter",
        model_id: "anthropic/claude-opus-4.6",
        provider: &non_canon_or,
        registry_entry: Some(or_entry),
        transport_matched_registry: true,
        inbound_wire: Some(InboundWire::Responses),
        model_capabilities: None,
        effective_auth: None,
        effective_alias: None,
        effective_alias_source: None,
    })
    .expect("resolve openrouter");
    assert!(res.provider.model_supports_service_tier.is_none());

    // Anthropic fastOptIn disables supportsServiceTier unless fastEnabled == true,
    // even when transport_matched_registry == false.
    let anth_entry = catalog.get_entry("anthropic").expect("anthropic");
    let anth_cfg = ProviderConfig {
        adapter: "anthropic".to_owned(),
        base_url: "https://api.anthropic.com".to_owned(),
        auth_mode: Some(ProviderAuthKind::Oauth),
        ..Default::default()
    };
    let anth_off = resolve_model_policy(&ResolveModelPolicyInput {
        provider_name: "anthropic",
        model_id: "claude-opus-4-6-20260101",
        provider: &anth_cfg,
        registry_entry: Some(anth_entry),
        transport_matched_registry: true,
        inbound_wire: Some(InboundWire::Responses),
        model_capabilities: None,
        effective_auth: None,
        effective_alias: None,
        effective_alias_source: None,
    })
    .expect("resolve anthropic");
    assert_eq!(anth_off.model.supports_service_tier, Some(false));
    assert_eq!(anth_off.model.context_window, Some(1_000_000.0));
    assert_eq!(
        anth_off.provenance.model.get("contextWindow"),
        Some(&StaticPolicySource::Registry)
    );

    // openai-apikey positiveCapMap prevents operator widening registry context window cap
    let oai_entry = catalog.get_entry("openai-apikey").expect("openai-apikey");
    let mut caps_map = OrderedMap::new();
    caps_map.insert("gpt-5.6", 999_999_999.0);
    let oai_cfg = ProviderConfig {
        adapter: "openai-responses".to_owned(),
        base_url: "https://api.openai.com/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        model_context_windows: Some(caps_map),
        ..Default::default()
    };
    let oai_res = resolve_model_policy(&ResolveModelPolicyInput {
        provider_name: "openai-apikey",
        model_id: "gpt-5.6",
        provider: &oai_cfg,
        registry_entry: Some(oai_entry),
        transport_matched_registry: true,
        inbound_wire: Some(InboundWire::Responses),
        model_capabilities: Some(&ModelCapabilities {
            responses_output_encrypted_content: Some(true),
            ..Default::default()
        }),
        effective_auth: None,
        effective_alias: None,
        effective_alias_source: None,
    })
    .expect("resolve openai-apikey");
    let reg_cap = oai_entry
        .model_context_windows
        .as_ref()
        .and_then(|m| m.get("gpt-5.6"))
        .copied()
        .expect("gpt-5.6 registry cap");
    assert_eq!(oai_res.model.context_window, Some(reg_cap));
    assert_eq!(oai_res.model.responses_output_encrypted_content, Some(true));
    assert_eq!(
        oai_res
            .provenance
            .model
            .get("responsesOutputEncryptedContent"),
        Some(&StaticPolicySource::OperatorCapability)
    );

    // clamp_observed_model_limits only narrows caps and enforces maxInputTokens <= contextWindow
    let clamped = clamp_observed_model_limits(
        Some(128_000.0),
        Some(200_000.0),
        Some(16_384.0),
        &ObservedModelLimits {
            context_window: Some(64_000.0),
            max_input_tokens: Some(100_000.0),
            max_output_tokens: Some(32_000.0),
        },
    );
    assert_eq!(clamped.context_window, Some(64_000.0));
    assert_eq!(clamped.max_input_tokens, Some(64_000.0));
    assert_eq!(clamped.max_output_tokens, Some(16_384.0));
}

//! Pure zero-I/O model catalog calculation unit and JSON ABI tests.

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use ocx_core_wasm::catalog::{
    CatalogEnv, MultiAgentMode, compare_codex_versions, discovered_pricing_status,
    is_dated_variant_id, native_effort_clamp, neutralize_identity, pinned_native_model_rows,
    upstream_native_entry,
};
use serde_json::{Value, json};
use std::cmp::Ordering;

fn call(op: &str, payload: Value) -> Value {
    let raw = dispatch_json(&json!({ "op": op, "payload": payload }).to_string());
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn pinned_builtin_data_and_identity_neutralization_are_deterministic() {
    let rows = pinned_native_model_rows();
    let slugs: Vec<&str> = rows
        .iter()
        .filter_map(|r| r.get("slug").and_then(Value::as_str))
        .collect();
    assert!(slugs.contains(&"gpt-6-astra"));
    assert!(slugs.contains(&"gpt-5.6-luna"));
    assert!(slugs.contains(&"gpt-6.2-sol"));
    assert!(slugs.contains(&"gpt-6.3-astra"));
    assert!(slugs.contains(&"codex-auto-review"));

    let env = CatalogEnv::default();
    let astra = upstream_native_entry("gpt-6.3-astra", &env).unwrap();
    assert!(
        astra
            .get("base_instructions")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    );
    assert!(!astra.contains_key("minimal_client_version"));

    let daybreak = upstream_native_entry("gpt-daybreak-blue-latest", &env).unwrap();
    assert_eq!(daybreak.get("display_name"), Some(&json!("Daybreak Blue")));
    assert!(!daybreak.contains_key("availability_nux"));

    let neutralized = neutralize_identity(
        "You are Codex, an agent based on GPT-6.2. Keep coding. You are Codex, a coding agent based on GPT-5.",
    );
    assert!(!neutralized.contains("based on GPT-"));
    assert!(neutralized.contains("Do not claim to be GPT-5 or to be made by OpenAI."));
}

#[test]
fn native_metadata_and_entitlement_rows_respect_gating_aliases_and_limits() {
    let res = call(
        "catalog_native_metadata",
        json!({
            "action": "native_model_rows",
            "disabledModels": ["gpt-5.5", "openai/ignored-routed"],
            "shadowedNativeAliases": ["gpt-6-sol"],
            "availableGated": ["gpt-daybreak-blue-latest"],
            "limits": {
                "cap": 400000,
                "modelWindows": { "gpt-6.3-astra": 600000 },
                "modelAutoCompactTokenLimits": { "gpt-6.3-astra": 200000 }
            }
        }),
    );
    assert_eq!(res["ok"], json!(true));
    let rows = res["data"]["rows"].as_array().unwrap();
    let slugs: Vec<&str> = rows.iter().filter_map(|r| r["slug"].as_str()).collect();
    assert!(slugs.contains(&"gpt-daybreak-blue-latest"));
    assert!(!slugs.contains(&"gpt-6-astra-minor"));
    assert!(!slugs.contains(&"gpt-6-sol"));

    let gpt55 = rows.iter().find(|r| r["slug"] == "gpt-5.5").unwrap();
    assert_eq!(gpt55["disabled"], json!(true));
    assert_eq!(gpt55["contextWindow"], json!(272000));

    let astra63 = rows.iter().find(|r| r["slug"] == "gpt-6.3-astra").unwrap();
    assert_eq!(astra63["contextWindow"], json!(400000));
    assert_eq!(astra63["autoCompactTokenLimit"], json!(200000));

    let free_item = json!({
        "pricing": { "prompt": "0", "completion": 0, "currency": "USD", "unit": "per_token" }
    });
    assert_eq!(
        discovered_pricing_status(free_item.as_object().unwrap(), None),
        "free"
    );
    let paid_item = json!({
        "cost": { "text": { "input": { "price": 0 }, "output": { "price": 0.01 } } }
    });
    assert_eq!(
        discovered_pricing_status(paid_item.as_object().unwrap(), Some("opencode-go")),
        "paid"
    );
}

#[test]
fn effort_resolution_version_gating_and_catalog_clamping_match_contract() {
    let env = CatalogEnv::default();
    assert_eq!(
        native_effort_clamp("gpt-6.3-astra", Some("persistent"), &env).as_deref(),
        Some("disabled")
    );
    assert_eq!(
        native_effort_clamp("gpt-5.6-luna", Some("ultra"), &env).as_deref(),
        Some("max")
    );
    assert_eq!(
        native_effort_clamp("gpt-5.5", Some("max"), &env).as_deref(),
        Some("xhigh")
    );
    assert_eq!(
        compare_codex_versions(Some("0.177.0-alpha.1"), Some("0.177.0")),
        Ordering::Less
    );
    assert_eq!(
        compare_codex_versions(Some("0.177.0"), Some("0.177.0")),
        Ordering::Equal
    );

    let clamped = call(
        "catalog_resolve_effort",
        json!({
            "action": "clamp_catalog",
            "version": "0.137.0",
            "supportedEfforts": ["low", "medium", "high"],
            "models": [
                {
                    "slug": "anthropic/claude-opus-4",
                    "supported_reasoning_levels": [
                        { "effort": "low", "description": "low" },
                        { "effort": "xhigh", "description": "xhigh" },
                        { "effort": "superdeep", "description": "custom" },
                        { "effort": "max", "description": "max" }
                    ],
                    "default_reasoning_level": "xhigh"
                },
                {
                    "slug": "codex-auto-review",
                    "supported_reasoning_levels": [
                        { "effort": "low", "description": "low" }
                    ],
                    "default_reasoning_level": "low"
                }
            ]
        }),
    );
    assert_eq!(clamped["ok"], json!(true));
    let models = clamped["data"]["models"].as_array().unwrap();
    // Orphan codex-auto-review is removed when no ordinary native exists.
    assert_eq!(models.len(), 1);
    let efforts: Vec<&str> = models[0]["supported_reasoning_levels"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|l| l["effort"].as_str())
        .collect();
    assert_eq!(efforts, vec!["low", "max"]);
    assert_eq!(models[0]["default_reasoning_level"], json!("low"));
    assert_eq!(
        clamped["data"]["removedEfforts"],
        json!(["superdeep", "xhigh"])
    );
}

#[test]
fn visibility_filtering_handles_dated_variants_antigravity_and_codex_rules() {
    assert!(is_dated_variant_id(
        "claude-opus-4-20260228",
        "claude-opus-4"
    ));
    assert!(!is_dated_variant_id(
        "claude-opus-4-20260229",
        "claude-opus-4"
    ));
    assert!(is_dated_variant_id(
        "claude-opus-4-20240229",
        "claude-opus-4"
    ));
    assert!(is_dated_variant_id("grok-4-260806", "grok-4"));
    assert!(is_dated_variant_id("gpt-4o-0813", "gpt-4o"));
    assert!(is_dated_variant_id("glm-4-2512", "glm-4"));

    let vis = call(
        "catalog_filter_visibility",
        json!({
            "action": "filter_catalog_visible",
            "codexClient": true,
            "models": [
                {
                    "id": "gemini-4-argon",
                    "provider": "google-antigravity",
                    "antigravityEffortWireModelIds": {
                        "low": "gemini-4-argon-low",
                        "medium": "gemini-4-argon-medium",
                        "high": "gemini-4-argon-high"
                    }
                },
                { "id": "gemini-4-argon-low", "provider": "google-antigravity" },
                { "id": "claude-opus-4", "provider": "anthropic" },
                { "id": "fast-combo", "provider": "combo", "alias": "my-combo" }
            ],
            "config": {
                "disabledModels": ["anthropic/claude-opus-4"],
                "providers": {
                    "google-antigravity": { "selectedModels": ["gemini-4-argon-low"] }
                },
                "codexModelVisibility": {
                    "mode": "include",
                    "routes": ["google-antigravity/gemini-4-argon", "combo/fast-combo"]
                }
            }
        }),
    );
    assert_eq!(vis["ok"], json!(true));
    let kept: Vec<&str> = vis["data"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(kept, vec!["gemini-4-argon", "fast-combo"]);

    // Invalid bare route in codexModelVisibility is dropped like TS readCodexModelVisibility.
    let invalid_vis = call(
        "catalog_filter_visibility",
        json!({
            "action": "filter_catalog_visible",
            "codexClient": true,
            "models": [
                { "id": "claude-sonnet-4", "provider": "anthropic" },
                { "id": "fast-combo", "provider": "combo", "alias": "my-combo" }
            ],
            "config": {
                "codexModelVisibility": {
                    "mode": "include",
                    "routes": ["my-combo"]
                }
            }
        }),
    );
    assert_eq!(invalid_vis["ok"], json!(true));
    assert_eq!(invalid_vis["data"]["models"].as_array().unwrap().len(), 2);

    // Unknown fields on tagged enum variants fail closed.
    let rejected = call(
        "catalog_filter_visibility",
        json!({
            "action": "is_dated_variant",
            "liveId": "claude-opus-4-20260228",
            "configuredId": "claude-opus-4",
            "unexpectedField": true
        }),
    );
    assert_eq!(rejected["ok"], json!(false));
    assert_eq!(rejected["error"]["code"], json!("invalid_json"));
}

#[test]
fn build_and_merge_entries_project_combos_aliases_accounts_and_hidden_models() {
    let built = call(
        "catalog_build_entries",
        json!({
            "gptSlugs": ["gpt-6.3-astra", "gpt-6.2-sol"],
            "goModels": [
                {
                    "id": "combo-sol",
                    "provider": "combo",
                    "alias": "gpt-6.2-sol",
                    "nativeAlias": true,
                    "description": "Custom combo alias",
                    "inputModalities": ["text", "image"],
                    "reasoningEfforts": ["low", "high"],
                    "defaultReasoningEffort": "high",
                    "supportsServiceTier": true
                },
                {
                    "id": "vendor/model-a",
                    "provider": "openrouter",
                    "contextWindow": 200000,
                    "inputModalities": ["text", "image", "video"],
                    "supportsServiceTier": true,
                    "supportsUltraFastTier": true
                }
            ],
            "exactComboSlugs": ["gpt-6.2-sol"],
            "featured": ["gpt-6.3-astra", "openrouter/vendor-model-a"],
            "accountSelectors": ["work"],
            "multiAgentMode": MultiAgentMode::V2,
            "keepNativeChatGptOnV1": true,
            "wsEnabled": true,
            "applyLivePostPasses": true
        }),
    );
    assert_eq!(built["ok"], json!(true));
    let entries = built["data"]["entries"].as_array().unwrap();
    let slugs: Vec<&str> = entries.iter().filter_map(|e| e["slug"].as_str()).collect();
    assert!(slugs.contains(&"gpt-6.3-astra"));
    assert!(slugs.contains(&"gpt-6.2-sol"));
    assert!(slugs.contains(&"work/gpt-6.3-astra"));
    assert!(slugs.contains(&"openrouter/vendor-model-a"));
    assert!(slugs.contains(&"codex-auto-review"));

    let alias_row = entries.iter().find(|e| e["slug"] == "gpt-6.2-sol").unwrap();
    assert_eq!(
        alias_row["opencodex_catalog_kind"],
        json!("combo-native-alias-v1")
    );
    assert_eq!(alias_row["multi_agent_version"], json!("v2"));
    assert_eq!(alias_row["description"], json!("Custom combo alias"));

    let routed = entries
        .iter()
        .find(|e| e["slug"] == "openrouter/vendor-model-a")
        .unwrap();
    assert_eq!(routed["input_modalities"], json!(["text", "image"]));
    assert_eq!(
        routed["additional_speed_tiers"],
        json!(["fast", "ultrafast"])
    );

    let astra = entries
        .iter()
        .find(|e| e["slug"] == "gpt-6.3-astra")
        .unwrap();
    assert_eq!(astra["multi_agent_version"], json!("v1"));

    let merged = call(
        "catalog_merge_entries",
        json!({
            "catalogModels": entries,
            "routedEntries": [routed],
            "featured": ["gpt-6.3-astra"],
            "disabledModels": ["gpt-6.3-astra"],
            "gatheredProviderNames": ["openrouter"],
            "exactComboSlugs": ["gpt-6.2-sol"],
            "includeNativeOpenai": true,
            "accountBoundEntries": entries.iter().filter(|e| e["slug"] == "work/gpt-6.3-astra").cloned().collect::<Vec<_>>(),
            "policy": {
                "nativeBackfillSlugs": ["gpt-6.3-astra"],
                "unsupportedNativeEntries": "drop"
            }
        }),
    );
    assert_eq!(merged["ok"], json!(true));
    let merged_rows = merged["data"]["entries"].as_array().unwrap();
    let hidden_astra = merged_rows
        .iter()
        .find(|e| e["slug"] == "gpt-6.3-astra")
        .unwrap();
    assert_eq!(hidden_astra["visibility"], json!("hide"));
    let hidden_clone = merged_rows
        .iter()
        .find(|e| e["slug"] == "work/gpt-6.3-astra")
        .unwrap();
    assert_eq!(hidden_clone["visibility"], json!("hide"));

    let bad = call("catalog_derive_entry", json!({ "slug": 123 }));
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["abiVersion"], json!(ABI_VERSION));
    assert_eq!(bad["error"]["code"], json!("invalid_json"));
}

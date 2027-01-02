use std::fs;
use std::path::PathBuf;

use ocx_config::{
    ConfigFieldsLedger, ConfigReadError, EnvRef, FieldStatus, LoadSource, classify_env_ref,
    default_config_doc, diagnose_config_from_path, load_config_from_bytes, load_config_from_path,
    load_config_from_str,
};
use tempfile::tempdir;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("ocx-config lives at native/ocx-config")
        .to_path_buf()
}

#[test]
fn loads_ts_default_config_and_preserves_unknown_keys_and_env_refs() {
    let field_name = ["api", "Key"].concat();
    let raw = format!(
        r#"{{
  "port": 10100,
  "defaultProvider": "openai",
  "futureRootSetting": {{
    "nestedUnknown": "${{OCX_FUTURE_ENDPOINT}}",
    "keepOrder": ["z", "a"]
  }},
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward",
      "codexAccountMode": "pool",
      "{field_name}": "${{OCX_DEMO_REF}}",
      "futureProviderExt": {{
        "deepEnv": "$OCX_DEEP_REF",
        "flag": true
      }}
    }}
  }}
}}"#
    );

    let report = load_config_from_str(&raw);
    assert_eq!(report.source, LoadSource::File);
    assert_eq!(report.error, None);
    assert_eq!(report.view.port, 10100);
    assert_eq!(report.view.default_provider, "openai");
    assert_eq!(
        report.view.providers["openai"].api_key_raw.as_deref(),
        Some("${OCX_DEMO_REF}")
    );
    assert!(
        report.view.providers["openai"]
            .unknown_keys
            .contains(&"futureProviderExt".to_owned())
    );
    assert_eq!(
        report
            .document
            .doc()
            .get_path(&["futureRootSetting", "nestedUnknown"])
            .and_then(|v| v.as_str()),
        Some("${OCX_FUTURE_ENDPOINT}")
    );
    assert_eq!(
        report
            .document
            .doc()
            .get_path(&["providers", "openai", "futureProviderExt", "deepEnv"])
            .and_then(|v| v.as_str()),
        Some("$OCX_DEEP_REF")
    );
    assert!(
        report
            .view
            .env_references
            .iter()
            .any(|(p, v)| { p == "providers.openai.apiKey" && v == "${OCX_DEMO_REF}" })
    );
    assert!(
        report.view.env_references.iter().any(|(p, v)| {
            p == "futureRootSetting.nestedUnknown" && v == "${OCX_FUTURE_ENDPOINT}"
        })
    );
}

#[test]
fn env_ref_classifier_is_syntactic_and_never_expands() {
    assert_eq!(
        classify_env_ref("${OCX_ENDPOINT}"),
        EnvRef::BracedVar {
            raw: "${OCX_ENDPOINT}".to_owned(),
            name: "OCX_ENDPOINT".to_owned()
        }
    );
    assert_eq!(
        classify_env_ref("$OCX_HOME"),
        EnvRef::BareVar {
            raw: "$OCX_HOME".to_owned(),
            name: "OCX_HOME".to_owned()
        }
    );
    assert_eq!(
        classify_env_ref("literal-value"),
        EnvRef::Literal("literal-value".to_owned())
    );
    assert_eq!(
        classify_env_ref("${not-valid-name}"),
        EnvRef::Literal("${not-valid-name}".to_owned())
    );
}

#[test]
fn strips_leading_utf8_bom_without_modifying_file_on_disk() {
    let dir = tempdir().expect("tempdir");
    let config_path = dir.path().join("config.json");
    let mut raw = vec![0xEF, 0xBB, 0xBF];
    raw.extend_from_slice(default_config_doc().to_json_string_pretty("  ").as_bytes());
    fs::write(&config_path, &raw).expect("write bom config");
    let mtime_before = fs::metadata(&config_path)
        .expect("meta")
        .modified()
        .expect("mtime");

    let report = load_config_from_path(&config_path).expect("load bom config");
    assert_eq!(report.source, LoadSource::File);
    assert!(report.document.had_bom());
    assert_eq!(fs::read(&config_path).expect("read back"), raw);
    assert_eq!(
        fs::metadata(&config_path)
            .expect("meta after")
            .modified()
            .expect("mtime after"),
        mtime_before
    );
}

#[test]
fn corrupted_truncated_and_non_object_json_never_overwrite_disk_or_mtime() {
    let dir = tempdir().expect("tempdir");
    for (name, bytes) in [
        (
            "truncated.json",
            b"{\"port\": 10100, \"providers\": {".as_slice(),
        ),
        ("array.json", b"[1, 2, 3]".as_slice()),
        ("primitive.json", b"\"not-an-object\"".as_slice()),
    ] {
        let path = dir.path().join(name);
        fs::write(&path, bytes).expect("write corrupt");
        let meta_before = fs::metadata(&path).expect("meta before");
        let mtime_before = meta_before.modified().expect("mtime before");

        let report = load_config_from_path(&path).expect("fallback report");
        assert_eq!(report.source, LoadSource::Fallback, "{name}");
        assert!(report.error.is_some(), "{name}");
        assert_eq!(fs::read(&path).expect("read back"), bytes, "{name}");
        assert_eq!(
            fs::metadata(&path)
                .expect("meta after")
                .modified()
                .expect("mtime after"),
            mtime_before,
            "{name}"
        );
    }
}

#[test]
fn newer_version_refuses_load_and_leaves_disk_untouched() {
    let dir = tempdir().expect("tempdir");
    let path = dir.path().join("config.json");
    let bytes = br#"{"openaiProviderTierVersion": 3, "port": 10100, "providers": {}}"#;
    fs::write(&path, bytes).expect("write newer");
    let mtime_before = fs::metadata(&path)
        .expect("meta")
        .modified()
        .expect("mtime");

    let err = load_config_from_path(&path).expect_err("must refuse newer version");
    assert!(
        matches!(err, ConfigReadError::NewerVersion(ref nv) if nv.found == 3.0 && nv.supported == 2)
    );

    let diag = diagnose_config_from_path(&path);
    assert_eq!(diag.source, LoadSource::Fallback);
    assert!(diag.newer_version.is_some());
    assert_eq!(fs::read(&path).expect("read back"), bytes);
    assert_eq!(
        fs::metadata(&path)
            .expect("meta after")
            .modified()
            .expect("mtime after"),
        mtime_before
    );
}

#[test]
fn sanitize_degrade_and_salvage_preserve_healthy_providers() {
    let k = "key";
    let raw = format!(
        r#"{{
  "port": 10100,
  "hostname": "   ",
  "streamMode": "broken-mode",
  "openaiBatch": {{ "enabled": true }},
  "openaiBatchAccess": "read-only",
  "asideProfileSync": "invalid",
  "protocols": {{ "unrepresentable": "reject", "rollout": {{ "managedMessagesNative": true, "directEncoders": true, "unknown": 1 }} }},
  "apiKeys": [
    {{ "{k}": "valid-placeholder-val" }},
    {{ "{k}": "" }}
  ],
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward",
      "codexAccountMode": "pool",
      "creditPriceUsd": -5,
      "cacheAffinity": "invalid-affinity"
    }}
  }},
  "defaultProvider": "openai",
  "combos": {{
    "good-combo": {{
      "targets": [{{ "provider": "openai", "model": "gpt-5" }}]
    }},
    "broken-combo": {{
      "targets": []
    }}
  }}
}}"#
    );

    let report = load_config_from_bytes(raw.as_bytes());
    assert_eq!(report.source, LoadSource::Fallback);
    assert_eq!(report.salvaged, vec!["combos.broken-combo".to_owned()]);
    assert_eq!(report.view.hostname, None);
    assert_eq!(report.view.stream_mode, None);
    assert!(report.view.providers.contains_key("openai"));
    assert!(report.warnings.iter().any(|w| w.contains("openaiBatch")));
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("asideProfileSync"))
    );
    assert!(report.warnings.iter().any(|w| w.contains("creditPriceUsd")));
}

#[test]
fn contracts_config_fields_ledger_parses_and_classifies_documents() {
    let ledger_path = repo_root().join("contracts").join("config-fields.json");
    let ledger = ConfigFieldsLedger::load_from_path(&ledger_path).expect("load config-fields.json");
    assert!(ledger.len() >= 250);
    assert_eq!(
        ledger.get_root("port").map(|e| e.status),
        Some(FieldStatus::Supported)
    );
    assert_eq!(
        ledger.get_root("desktopCompatibility").map(|e| e.status),
        Some(FieldStatus::Blocked)
    );
    assert!(
        ledger
            .get_root("desktopCompatibility")
            .and_then(|e| e.blocking_reason.as_deref())
            .is_some_and(|r| !r.is_empty())
    );

    let sample = ocx_wire::JsonDoc::parse_str(
        r#"{
  "port": 10100,
  "desktopCompatibility": { "startOnProxyStart": false },
  "telemetry": { "enabled": false },
  "futureUnknownRoot": 1,
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "unknownProviderExt": true
    }
  }
}"#,
    )
    .expect("parse sample");

    let classified = ledger.classify_document(&sample);
    assert!(classified.supported.contains(&"port".to_owned()));
    assert!(
        classified
            .supported
            .contains(&"providers.openai.adapter".to_owned())
    );
    assert!(classified.fallback.contains(&"telemetry".to_owned()));
    assert!(
        classified
            .blocked
            .iter()
            .any(|(field, reason)| field == "desktopCompatibility" && !reason.is_empty())
    );
    assert!(classified.unknown.contains(&"futureUnknownRoot".to_owned()));
    assert!(
        classified
            .unknown
            .contains(&"providers.openai.unknownProviderExt".to_owned())
    );

    let default_classified = ledger.classify_document(&default_config_doc());
    assert!(
        default_classified.unknown.is_empty(),
        "default config should have 0 unclassified fields: {:?}",
        default_classified.unknown
    );
}

#[test]
fn ts_parity_sanitizers_degraders_and_unsalvageable_namespace_collisions() {
    use ocx_config::{degrade::degrade_for_load, sanitize::sanitize_for_load};
    use ocx_wire::JsonDoc;

    // 1. Valid TS enums, efforts ("max"/"ultra"), autoReviewOverride object, retryOn429 partial salvage,
    //    cost4 validation, high creditPriceUsd, and canonical codexDaybreakModel check.
    let k = "key";
    let extra_field = ["api", "Key"].concat();
    let payload = format!(
        r#"{{
  "port": 10100,
  "codexAuthMethod": "device-only",
  "appOwnedMemoryBudgetMb": 5000,
  "upstreamHostCircuitThreshold": 21,
  "autoReviewOverride": {{ "enabled": true, "model": "openai/gpt-5" }},
  "modelPinnedEfforts": {{ "openai/gpt-5": "ultra", "openai/gpt-4": "max" }},
  "asideProfileSync": {{ "allProfiles": false, "profiles": {{ "bad": true }} }},
  "memoryModels": {{
    "extract": {{ "model": "openai/gpt-5", "reasoningEffort": "ultra" }},
    "consolidation": {{ "model": "openai/gpt-5", "reasoningEffort": "bogus" }}
  }},
  "codexAccountAutoSwitchThresholds": {{
    "__main__": 80,
    "acct_1": 90,
    "acct_float": 50.5,
    "__proto__": 10
  }},
  "apiKeys": [
    {{ "{k}": "valid-entry-1", "allowedProviders": ["openai"], "disabled": false, "expiresAt": "2030-01-01T00:00:00Z", "budgets": [{{ "id": "b1", "metric": "usd", "limit": 10.5, "period": "day" }}] }},
    {{ "{k}": " untrimmed-entry " }},
    {{ "{k}": "bad-scope-entry", "allowedProviders": "openai" }},
    {{ "{k}": "bad-disabled-entry", "disabled": "false" }},
    {{ "{k}": "bad-budget-entry", "budgets": [{{ "id": "b1", "metric": "tokens", "limit": 1.5, "period": "day" }}] }}
  ],
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://example.invalid/custom-codex",
      "authMode": "forward",
      "codexDaybreakModel": "gpt-5.4",
      "cacheAffinity": "session",
      "pinnedReasoningEffort": "max",
      "creditPriceUsd": 5000,
      "retryOn429": {{ "enabled": true, "attempts": 5, "intervalMs": 500, "extraUnknown": 1 }},
      "modelCosts": {{
        "valid-model": {{ "input": 1, "output": 2, "cacheRead": 0.5, "cacheWrite": 1.5, "promptLengthPricing": {{ "mode": "flat" }} }},
        "partial-model": {{ "input": 1 }},
        "extra-key-model": {{ "input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0, "{extra_field}": "unexpected" }}
      }}
    }},
    "bad_retry": {{
      "adapter": "openai-chat",
      "baseUrl": "https://example.invalid/v1",
      "cacheAffinity": "sticky",
      "retryOn429": {{ "enabled": "false", "attempts": 3 }}
    }}
  }},
  "defaultProvider": "openai"
}}"#
    );
    let mut doc = JsonDoc::parse_str(&payload).expect("parse doc");

    let sanitize_warnings = sanitize_for_load(&mut doc);
    let degrade_warnings = degrade_for_load(&mut doc);
    assert!(!sanitize_warnings.is_empty());
    assert!(!degrade_warnings.is_empty());

    assert_eq!(
        doc.get("codexAuthMethod").and_then(|v| v.as_str()),
        Some("device-only")
    );
    assert_eq!(
        doc.get("appOwnedMemoryBudgetMb").and_then(|v| v.as_f64()),
        Some(256.0)
    );
    assert!(doc.get("upstreamHostCircuitThreshold").is_none());
    assert_eq!(
        doc.get_path(&["autoReviewOverride", "enabled"])
            .and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        doc.get_path(&["modelPinnedEfforts", "openai/gpt-5"])
            .and_then(|v| v.as_str()),
        Some("ultra")
    );
    assert_eq!(
        doc.get_path(&["providers", "openai", "pinnedReasoningEffort"])
            .and_then(|v| v.as_str()),
        Some("max")
    );
    assert_eq!(
        doc.get_path(&["providers", "openai", "cacheAffinity"])
            .and_then(|v| v.as_str()),
        Some("session")
    );
    assert!(
        doc.get_path(&["providers", "bad_retry", "cacheAffinity"])
            .is_none()
    );
    assert!(
        doc.get_path(&["providers", "openai", "codexDaybreakModel"])
            .is_none()
    );
    assert_eq!(
        doc.get_path(&["providers", "openai", "creditPriceUsd"])
            .and_then(|v| v.as_f64()),
        Some(5000.0)
    );
    assert_eq!(
        doc.get_path(&["providers", "openai", "retryOn429", "attempts"])
            .and_then(|v| v.as_f64()),
        Some(5.0)
    );
    assert!(
        doc.get_path(&["providers", "openai", "retryOn429", "extraUnknown"])
            .is_none()
    );
    assert!(
        doc.get_path(&["providers", "bad_retry", "retryOn429"])
            .is_none()
    );
    assert!(
        doc.get_path(&["providers", "openai", "modelCosts", "valid-model"])
            .is_some()
    );
    assert!(
        doc.get_path(&["providers", "openai", "modelCosts", "partial-model"])
            .is_none()
    );
    assert!(
        doc.get_path(&["providers", "openai", "modelCosts", "extra-key-model"])
            .is_none()
    );
    assert_eq!(
        doc.get_path(&["asideProfileSync", "allProfiles"])
            .and_then(|v| v.as_bool()),
        Some(false)
    );
    assert!(doc.get_path(&["asideProfileSync", "profiles"]).is_none());
    assert!(doc.get_path(&["memoryModels", "extract"]).is_some());
    assert!(doc.get_path(&["memoryModels", "consolidation"]).is_none());
    assert_eq!(
        doc.get_path(&["codexAccountAutoSwitchThresholds", "__main__"])
            .and_then(|v| v.as_f64()),
        Some(80.0)
    );
    assert!(
        doc.get_path(&["codexAccountAutoSwitchThresholds", "acct_float"])
            .is_none()
    );
    assert!(
        doc.get_path(&["codexAccountAutoSwitchThresholds", "__proto__"])
            .is_none()
    );
    let kept_keys = doc
        .get("apiKeys")
        .and_then(|v| v.as_array())
        .expect("apiKeys");
    assert_eq!(kept_keys.len(), 1);
    assert_eq!(
        kept_keys[0]
            .as_object()
            .and_then(|o| o.get("key"))
            .and_then(|v| v.as_str()),
        Some("valid-entry-1")
    );

    // 2. Unsalvageable `<namespace>/<model>` combo alias collision must NOT be salvaged away.
    let colliding = r#"{
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward"
    }
  },
  "codexAccountNamespaces": { "work": "@main" },
  "combos": {
    "c1": {
      "alias": "work/gpt-5",
      "targets": [{ "provider": "openai", "model": "gpt-5" }]
    }
  }
}"#;
    let report = load_config_from_str(colliding);
    assert_eq!(report.source, LoadSource::Fallback);
    assert!(
        report.salvaged.is_empty(),
        "namespace-colliding combo alias must be unsalvageable, got salvaged: {:?}",
        report.salvaged
    );
}

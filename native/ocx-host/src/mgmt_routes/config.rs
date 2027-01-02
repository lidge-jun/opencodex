//! Batch 1 Config & Diagnostics management routes:
//! - `GET /api/config` (redacted keys/secrets matching `safeConfigDTO`)
//! - `GET /api/config/schema-version`
//! - `GET /api/diagnostics/summary` (passive read-only, 0 outbound calls)

use hyper::{Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::config::{ProviderConfig, ProviderModelSpec};
use crate::dashboard::public_provider_base_url;
use crate::health::read_process_memory_metrics;
use crate::management::{RespBody, json_response};
use crate::mgmt_routes::feature_safety::read_feature_safety_file;
use crate::mgmt_routes::sanitize::{
    MAX_PASSIVE_JSON_BYTES, PassiveFileRead, read_bounded_regular_file, sanitize_output_tree,
};
use crate::mgmt_routes::system::{
    CONFIG_SCHEMA_VERSION, KNOWN_STORE_FORMATS, STATE_MANIFEST_SCHEMA, package_status_str,
    read_state_manifest_summary,
};
use crate::router::ManagementRouteTable;
use crate::secret::SecretString;
use crate::state::{HostState, unix_now_ms};

fn has_api_key(p: &ProviderConfig) -> bool {
    p.api_key
        .as_ref()
        .and_then(SecretString::trim_non_empty)
        .is_some()
}

fn models_json(models: &[ProviderModelSpec]) -> Value {
    Value::Array(
        models
            .iter()
            .map(|spec| match spec {
                ProviderModelSpec::Id(id) => json!(id),
                ProviderModelSpec::Entry(entry) => {
                    let mut row = Map::new();
                    row.insert("id".into(), json!(entry.id));
                    if let Some(name) = &entry.name {
                        row.insert("name".into(), json!(name));
                    }
                    if let Some(window) = entry.context_window {
                        row.insert("contextWindow".into(), json!(window));
                    }
                    Value::Object(row)
                }
            })
            .collect(),
    )
}

/// Allowlist-built provider DTO for `GET /api/config` (`safeConfigDTO`).
/// Never serializes `apiKey`, `apiKeyPool`, `headers`, `proxy`, or URL credentials.
fn safe_provider_dto(p: &ProviderConfig) -> Map<String, Value> {
    let mut dto = Map::new();
    dto.insert("adapter".into(), json!(p.adapter));
    dto.insert(
        "baseUrl".into(),
        json!(public_provider_base_url(&p.base_url)),
    );
    dto.insert("hasApiKey".into(), json!(has_api_key(p)));
    dto.insert("hasHeaders".into(), json!(false));
    dto.insert(
        "allowPrivateNetwork".into(),
        json!(p.allow_private_network == Some(true)),
    );
    if let Some(mode) = &p.auth_mode {
        dto.insert("authMode".into(), json!(mode));
    }
    if let Some(ws) = p.upstream_websocket {
        dto.insert("upstreamWebsocket".into(), json!(ws));
    }
    if let Some(retry) = &p.transient_retry_on_5xx {
        dto.insert(
            "transientRetryOn5xx".into(),
            json!({ "enabled": retry.enabled, "attempts": retry.attempts }),
        );
    }
    if let Some(models) = &p.models {
        dto.insert("models".into(), models_json(models));
    }
    dto
}

/// `GET /api/config` — redacted config DTO (`src/server/auth-cors-provider-editor.ts` `safeConfigDTO`).
/// Never includes `combos`, `apiKeys`, raw `apiKey`, `headers`, or `dashboardTrustedProxy` secrets.
pub fn handle_config(state: &HostState) -> Response<RespBody> {
    let cfg = &state.config;
    let providers: Map<String, Value> = cfg
        .providers
        .iter()
        .map(|(name, p)| (name.clone(), Value::Object(safe_provider_dto(p))))
        .collect();
    let mut body = Map::new();
    if let Some(port) = cfg.port {
        body.insert("port".into(), json!(port));
    }
    body.insert("hostname".into(), json!(cfg.hostname));
    if let Some(default_provider) = &cfg.default_provider {
        body.insert("defaultProvider".into(), json!(default_provider));
    }
    body.insert("codexAutoStart".into(), json!(true));
    if let Some(ws) = cfg.websockets {
        body.insert("websockets".into(), json!(ws));
    }
    body.insert("oauthOpenBrowser".into(), json!(true));
    body.insert("showCodexCredits".into(), json!(false));
    body.insert("providers".into(), Value::Object(providers));
    json_response(StatusCode::OK, &Value::Object(body))
}

/// `GET /api/config/schema-version` — passive schema version report.
pub fn handle_config_schema_version(state: &HostState) -> Response<RespBody> {
    let manifest = read_state_manifest_summary(&state.home_dir);
    let body = json!({
        "configSchemaVersion": CONFIG_SCHEMA_VERSION,
        "stateManifestSchema": STATE_MANIFEST_SCHEMA,
        "managementRoutesSchemaVersion": ManagementRouteTable::global().schema_version(),
        "manifestStatus": manifest.status,
        "recordedConfigFormat": manifest.recorded_config_format,
        "knownStoreCount": KNOWN_STORE_FORMATS.len(),
    });
    json_response(StatusCode::OK, &body)
}

fn inspect_config_file_source(state: &HostState) -> (&'static str, bool) {
    let path = state.home_dir.join("config.json");
    match read_bounded_regular_file(&path, MAX_PASSIVE_JSON_BYTES) {
        PassiveFileRead::Missing => ("default", true),
        PassiveFileRead::Unreadable => ("fallback", false),
        PassiveFileRead::Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(_)) => ("file", true),
            _ => ("fallback", false),
        },
    }
}

/// `GET /api/diagnostics/summary` — strictly passive, read-only, 0 outbound calls,
/// scalar-only diagnostics summary with zero secret/path/email leakage.
pub fn handle_diagnostics_summary(state: &HostState) -> Response<RespBody> {
    let (config_source, config_valid) = inspect_config_file_source(state);
    let invalid_url_count = state
        .config
        .providers
        .values()
        .filter(|p| public_provider_base_url(&p.base_url) == "(invalid URL)")
        .count();
    let safety_file = read_feature_safety_file(&state.home_dir);
    let env_raw = crate::config::disable_features_from_env();
    let (env_disabled, _) =
        crate::mgmt_routes::feature_safety::parse_disable_features_env(env_raw.as_deref());
    let mut disabled_ids: Vec<String> =
        safety_file.disabled.union(&env_disabled).cloned().collect();
    disabled_ids.sort();

    let usage_stats = state.usage_load_stats();
    let pkg = state.package_guard().status();
    let mem = read_process_memory_metrics();
    let budget_total = crate::config::request_body_budget();
    let budget_in_use = budget_total.saturating_sub(state.request_body_available_bytes()) as u64;
    let observed_bytes = mem.rss.max(budget_in_use);
    let observed_metric = if mem.rss >= budget_in_use {
        "rss"
    } else {
        "external"
    };

    let role = match state.config.runtime_role.as_deref() {
        None | Some("standalone") => "standalone",
        Some("hub") => "hub",
        Some("client") => "client",
        Some(_) => "unknown",
    };

    let degraded = !config_valid
        || !pkg.is_ok()
        || usage_stats.had_read_error
        || state.usage_write_failures() > 0
        || safety_file.status == "invalid"
        || safety_file.status == "unreadable";

    let body = json!({
        "status": if degraded { "degraded" } else { "ok" },
        "generatedAt": unix_now_ms(),
        "outboundCalls": 0,
        "config": {
            "source": config_source,
            "valid": config_valid,
            "providerCount": state.config.providers.len(),
            "invalidProviderUrlCount": invalid_url_count,
            "comboCount": state.config.combos.len(),
            "runtimeRole": role,
        },
        "featureSafety": {
            "fileStatus": safety_file.status,
            "disabledCount": disabled_ids.len(),
            "disabledFeatureIds": disabled_ids,
        },
        "usage": {
            "loadedLines": usage_stats.loaded_lines,
            "skippedLines": usage_stats.skipped_lines,
            "malformedLines": usage_stats.malformed_lines,
            "oversizedLines": usage_stats.oversized_lines,
            "hadReadError": usage_stats.had_read_error,
            "writeFailures": state.usage_write_failures(),
            "inMemoryLogCount": state.in_memory_log_count(),
        },
        "runtime": {
            "isDraining": state.is_draining(),
            "activeTurnCount": state.active_turn_count(),
            "packageStatus": package_status_str(pkg),
            "siblingMode": state.is_sibling(),
            "uptimeSeconds": state.uptime_secs(),
            "memory": {
                "rss": mem.rss,
                "observedBytes": observed_bytes,
                "observedMetric": observed_metric,
            },
        },
    });
    json_response(StatusCode::OK, &sanitize_output_tree(body))
}

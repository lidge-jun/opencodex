//! Authenticated dashboard read API (Tier 1 of the Wave 2B contract): `/api/system/health`,
//! `/api/config`, `/api/providers`, `/api/models`, `/api/combos`, `/api/settings`.
//!
//! Every body is built from an allowlist of known fields, so a credential can only
//! leave the process by being added here on purpose. `apiKey` is never serialized
//! (only `hasApiKey`), and `baseUrl` loses userinfo, query and fragment like
//! `publicProviderBaseUrl` (`src/lib/provider-url.ts`).

use hyper::{Response, StatusCode};
use ocx_contracts::{HealthStatus, SystemHealthResponse};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::config::{ComboConfig, ProviderConfig, ProviderModelSpec};
use crate::management::{RespBody, VERSION, contract_json_response, json_response};
use crate::secret::SecretString;
use crate::state::HostState;

/// `publicProviderBaseUrl`: http(s) only, without credentials, query or fragment.
pub fn public_provider_base_url(base_url: &str) -> String {
    const INVALID: &str = "(invalid URL)";
    let trimmed = base_url.trim();
    let Some(sep) = trimmed.find("://") else {
        return INVALID.to_owned();
    };
    let scheme = trimmed[..sep].to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return INVALID.to_owned();
    }
    let rest = &trimmed[sep + 3..];
    let before_fragment = rest.split('#').next().unwrap_or("");
    let before_query = before_fragment.split('?').next().unwrap_or("");
    let (authority, path) = match before_query.find('/') {
        Some(i) => (&before_query[..i], &before_query[i..]),
        None => (before_query, ""),
    };
    // Userinfo ends at the last '@' of the authority.
    let host_port = authority.rsplit('@').next().unwrap_or("");
    // Anything that is not a plain host[:port] (a percent-encoded '@' left userinfo in
    // place, a non-numeric port, ...) is reported as invalid: `new URL` throws there,
    // and echoing it could publish a credential.
    let Some((host, port)) = split_public_host_port(host_port) else {
        return INVALID.to_owned();
    };
    let default_port = if scheme == "http" { 80 } else { 443 };
    let host_port = match port {
        Some(p) if p != default_port => format!("{host}:{p}"),
        _ => host,
    };
    // URL serialization always has a path; the trailing slash is dropped unless the input had one.
    let mut out = format!(
        "{scheme}://{host_port}{}",
        if path.is_empty() { "/" } else { path }
    );
    if out.ends_with('/') && !base_url.ends_with('/') {
        out.pop();
    }
    out
}

/// A lowercased host (DNS-style name, IPv4, or bracketed IPv6) and optional numeric port.
/// Fails closed on percent-encoding and any character outside a plain host name.
fn split_public_host_port(authority: &str) -> Option<(String, Option<u16>)> {
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        authority[1..end].parse::<std::net::Ipv6Addr>().ok()?;
        (&authority[..=end], &authority[end + 1..])
    } else {
        match authority.rfind(':') {
            Some(i) => (&authority[..i], &authority[i..]),
            None => (authority, ""),
        }
    };
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    if host.is_empty() || (!host.starts_with('[') && !host.chars().all(plain)) {
        return None;
    }
    let port = match port {
        "" | ":" => None,
        p => {
            let digits = p.strip_prefix(':')?;
            if !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(digits.parse::<u16>().ok()?)
        }
    };
    Some((host.to_ascii_lowercase(), port))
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

fn has_api_key(p: &ProviderConfig) -> bool {
    p.api_key
        .as_ref()
        .and_then(SecretString::trim_non_empty)
        .is_some()
}

/// The public provider row shared by `/api/config` and `/api/providers`.
fn provider_dto(p: &ProviderConfig) -> Map<String, Value> {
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
    dto
}

fn combo_dto(id: &str, combo: &ComboConfig) -> Map<String, Value> {
    let alias = combo.normalized_alias();
    let mut dto = Map::new();
    dto.insert("id".into(), json!(id));
    dto.insert(
        "model".into(),
        json!(alias.map_or_else(|| format!("combo/{id}"), str::to_owned)),
    );
    if let Some(alias) = alias {
        dto.insert("alias".into(), json!(alias));
    }
    if let Some(strategy) = &combo.strategy {
        dto.insert("strategy".into(), json!(strategy));
    }
    dto.insert(
        "targets".into(),
        Value::Array(
            combo
                .targets
                .iter()
                .map(|t| json!({ "provider": t.provider, "model": t.model }))
                .collect(),
        ),
    );
    dto
}

pub fn handle_system_health(state: &HostState) -> Response<RespBody> {
    let payload = SystemHealthResponse {
        status: HealthStatus::Ok,
        service: "opencodex".to_owned(),
        version: VERSION.to_owned(),
        uptime: state.uptime_secs(),
        pid: std::process::id(),
        engine_selection: None,
        engine_selection_unavailable: None,
    };
    contract_json_response(StatusCode::OK, &payload)
}

pub fn handle_config(state: &HostState) -> Response<RespBody> {
    let cfg = &state.config;
    // `safeConfigDTO` echoes the stored provider fields as written, so `models` appears
    // exactly when the config sets it (an explicit `[]` included); combos are read
    // through `/api/combos`, never through this DTO.
    let providers: Map<String, Value> = cfg
        .providers
        .iter()
        .map(|(name, p)| {
            let mut dto = provider_dto(p);
            if let Some(models) = &p.models {
                dto.insert("models".into(), models_json(models));
            }
            (name.clone(), Value::Object(dto))
        })
        .collect();
    let mut body = Map::new();
    if let Some(port) = cfg.port {
        body.insert("port".into(), json!(port));
    }
    body.insert("hostname".into(), json!(cfg.hostname));
    if let Some(default_provider) = &cfg.default_provider {
        body.insert("defaultProvider".into(), json!(default_provider));
    }
    body.insert("providers".into(), Value::Object(providers));
    json_response(StatusCode::OK, &Value::Object(body))
}

pub fn handle_providers(state: &HostState) -> Response<RespBody> {
    let rows: Vec<Value> = state
        .config
        .providers
        .iter()
        .map(|(name, p)| {
            let mut row = Map::new();
            row.insert("name".into(), json!(name));
            row.extend(provider_dto(p));
            row.insert(
                "models".into(),
                models_json(p.models.as_deref().unwrap_or_default()),
            );
            row.insert("disabled".into(), json!(false));
            Value::Object(row)
        })
        .collect();
    json_response(StatusCode::OK, &Value::Array(rows))
}

/// Bare array of configured model rows in the `/api/models` shape: `id` is the provider's
/// native model id, `namespaced` the Codex-facing `routedSlug` (an inner `/` encoded, as
/// `resolve_model` decodes it back), and `displayName` falls back to that slug
/// (`catalogModelSlug` / `effectiveManagementDisplayName` in `model-rows.ts`).
pub fn handle_models(state: &HostState) -> Response<RespBody> {
    let mut rows = Vec::new();
    for (provider, p) in &state.config.providers {
        for spec in p.models.iter().flatten() {
            let (model, name, window) = match spec {
                ProviderModelSpec::Id(id) => (id.as_str(), None, None),
                ProviderModelSpec::Entry(e) => (e.id.as_str(), e.name.as_deref(), e.context_window),
            };
            let mut row = Map::new();
            let namespaced = crate::slug_codec::routed_slug(provider, model);
            row.insert("id".into(), json!(model));
            row.insert("provider".into(), json!(provider));
            match name.map(str::trim).filter(|n| !n.is_empty()) {
                Some(name) => {
                    row.insert("displayName".into(), json!(name));
                    row.insert("displayNameSource".into(), json!("provider"));
                }
                None => {
                    row.insert("displayName".into(), json!(namespaced));
                    row.insert("displayNameSource".into(), json!("fallback"));
                }
            }
            row.insert("namespaced".into(), json!(namespaced));
            row.insert("disabled".into(), json!(false));
            if let Some(window) = window {
                row.insert("contextWindow".into(), json!(window));
            }
            rows.push(Value::Object(row));
        }
    }
    json_response(StatusCode::OK, &Value::Array(rows))
}

/// A struct, because `json!` sorts its keys and TypeScript writes the fence first.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ComboList<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    write_fence: Option<&'a str>,
    combos: Vec<Value>,
}

pub fn handle_combos(state: &HostState) -> Response<RespBody> {
    let combos = state
        .config
        .combos
        .iter()
        .map(|(id, c)| Value::Object(combo_dto(id, c)))
        .collect();
    let body = ComboList {
        write_fence: state.combo_write_fence(),
        combos,
    };
    json_response(StatusCode::OK, &body)
}

pub fn handle_settings(state: &HostState) -> Response<RespBody> {
    let cfg = &state.config;
    let mut body = Map::new();
    body.insert("timeZone".into(), json!("UTC"));
    if let Some(port) = cfg.port {
        body.insert("port".into(), json!(port));
    }
    body.insert("hostname".into(), json!(cfg.hostname));
    json_response(StatusCode::OK, &Value::Object(body))
}

#[cfg(test)]
mod tests {
    use super::public_provider_base_url;

    #[test]
    fn strips_credentials_query_and_fragment() {
        let cases = [
            (
                "http://user:pa%40ss@127.0.0.1:8080/v1?key=s3cr3t#frag",
                "http://127.0.0.1:8080/v1",
            ),
            ("https://u@api.example.com/", "https://api.example.com/"),
            (
                "https://API.example.com:443/v1/",
                "https://api.example.com/v1/",
            ),
            ("http://127.0.0.1:80", "http://127.0.0.1"),
            ("http://a@b@127.0.0.1:9/x", "http://127.0.0.1:9/x"),
            ("ftp://host/x", "(invalid URL)"),
            ("not a url", "(invalid URL)"),
            ("http://user:secret@/x", "(invalid URL)"),
            // Percent-encoded '@' is not a userinfo delimiter: the authority is then not a
            // valid host:port, and `new URL` throws, so nothing of it may be echoed.
            (
                "http://user:sk-live-SECRET%40example.com:8080/v1",
                "(invalid URL)",
            ),
            ("http://sk-SECRET%40h:1/v1", "(invalid URL)"),
            ("http://h:99999/v1", "(invalid URL)"),
            ("http://[::1]:9/v1", "http://[::1]:9/v1"),
            ("http://h:/v1", "http://h/v1"),
            ("http://a_b.example/x", "http://a_b.example/x"),
            ("http://127.0.0.1:0080/v1", "http://127.0.0.1/v1"),
        ];
        for (input, expected) in cases {
            assert_eq!(public_provider_base_url(input), expected, "{input}");
        }
    }
}

//! Authenticated dashboard read API (Tier 1 of the Wave 2B contract): `/api/system/health`,
//! `/api/config`, `/api/providers`, `/api/models`, `/api/combos`, `/api/settings`.
//!
//! Every body is built from an allowlist of known fields, so a credential can only
//! leave the process by being added here on purpose. `apiKey` is never serialized
//! (only `hasApiKey`), and `baseUrl` loses userinfo, query and fragment like
//! `publicProviderBaseUrl` (`src/lib/provider-url.ts`).

use hyper::{Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::config::{ComboConfig, ProviderConfig, ProviderModelSpec};
use crate::management::{RespBody, VERSION, json_response};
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
    if host_port.is_empty() {
        return INVALID.to_owned();
    }
    let host_port = host_port.to_ascii_lowercase();
    let default_port = if scheme == "http" { ":80" } else { ":443" };
    let host_port = host_port.strip_suffix(default_port).unwrap_or(&host_port);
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
    p.api_key.as_deref().is_some_and(|k| !k.trim().is_empty())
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
    dto.insert("models".into(), models_json(&p.models));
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
    let alias = combo
        .alias
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty());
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
    json_response(
        StatusCode::OK,
        &json!({
            "status": "ok",
            "service": "opencodex",
            "version": VERSION,
            "uptime": state.uptime_secs(),
            "pid": std::process::id(),
        }),
    )
}

pub fn handle_config(state: &HostState) -> Response<RespBody> {
    let cfg = &state.config;
    let providers: Map<String, Value> = cfg
        .providers
        .iter()
        .map(|(name, p)| (name.clone(), Value::Object(provider_dto(p))))
        .collect();
    let combos: Map<String, Value> = cfg
        .combos
        .iter()
        .map(|(id, c)| (id.clone(), Value::Object(combo_dto(id, c))))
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
    body.insert("combos".into(), Value::Object(combos));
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
            row.insert("disabled".into(), json!(false));
            Value::Object(row)
        })
        .collect();
    json_response(StatusCode::OK, &Value::Array(rows))
}

/// Bare array of routable `provider/model` rows.
pub fn handle_models(state: &HostState) -> Response<RespBody> {
    let mut rows = Vec::new();
    for (provider, p) in &state.config.providers {
        for spec in &p.models {
            let (model, name, window) = match spec {
                ProviderModelSpec::Id(id) => (id.as_str(), None, None),
                ProviderModelSpec::Entry(e) => (e.id.as_str(), e.name.as_deref(), e.context_window),
            };
            let mut row = Map::new();
            row.insert("id".into(), json!(format!("{provider}/{model}")));
            row.insert("provider".into(), json!(provider));
            row.insert("model".into(), json!(model));
            if let Some(name) = name {
                row.insert("name".into(), json!(name));
            }
            if let Some(window) = window {
                row.insert("contextWindow".into(), json!(window));
            }
            rows.push(Value::Object(row));
        }
    }
    json_response(StatusCode::OK, &Value::Array(rows))
}

pub fn handle_combos(state: &HostState) -> Response<RespBody> {
    let combos: Vec<Value> = state
        .config
        .combos
        .iter()
        .map(|(id, c)| Value::Object(combo_dto(id, c)))
        .collect();
    json_response(StatusCode::OK, &json!({ "combos": combos }))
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
        ];
        for (input, expected) in cases {
            assert_eq!(public_provider_base_url(input), expected, "{input}");
        }
    }
}

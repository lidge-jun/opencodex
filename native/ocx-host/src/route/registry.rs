use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use serde::Deserialize;

use crate::route::{OPENAI_CODEX_PROVIDER_ID, OrderedMap, RouteConfig, RouteProviderConfig};
use crate::slug_codec::{decode_routed_model_id, encode_routed_model_id};

const REGISTRY_V1_JSON: &str = include_str!("../../../../data/providers/registry.v1.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryKeyAuthServiceTier {
    #[serde(default)]
    pub model_supports_service_tier: OrderedMap<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryProvider {
    pub id: String,
    pub adapter: String,
    pub base_url: String,
    pub auth_kind: String,
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub codex_account_mode: Option<String>,
    #[serde(default)]
    pub allow_key_auth_override: bool,
    #[serde(default)]
    pub allow_private_network_by_default: bool,
    #[serde(default)]
    pub key_optional: bool,
    #[serde(default)]
    pub allow_base_url_override: bool,
    #[serde(default)]
    pub preserve_custom_destination: bool,
    #[serde(default)]
    pub google_mode: Option<String>,
    #[serde(default)]
    pub oauth_id: Option<String>,
    #[serde(default)]
    pub oauth_family: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub model_wire_defaults: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_responses_upstream_streaming: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_responses_terminal_repair: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_supports_service_tier: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub key_auth_service_tier: Option<RegistryKeyAuthServiceTier>,
    #[serde(default)]
    pub model_supports_reasoning_summaries: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_supports_verbosity: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_context_windows: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_display_names: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_input_modalities: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_capabilities: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_max_output_tokens: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_reasoning_efforts: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_default_reasoning_efforts: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_reasoning_effort_map: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub virtual_models: OrderedMap<serde_json::Value>,
    #[serde(default)]
    pub model_max_input_tokens: OrderedMap<serde_json::Value>,
}

impl RegistryProvider {
    pub fn model_id_keys(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut add_map = |map: &OrderedMap<serde_json::Value>| {
            for key in map.keys() {
                if !key.is_empty() && seen.insert(key.to_owned()) {
                    out.push(key.to_owned());
                }
            }
        };
        add_map(&self.model_wire_defaults);
        add_map(&self.model_responses_upstream_streaming);
        add_map(&self.model_responses_terminal_repair);
        add_map(&self.model_supports_service_tier);
        if let Some(nested) = &self.key_auth_service_tier {
            add_map(&nested.model_supports_service_tier);
        }
        add_map(&self.model_supports_reasoning_summaries);
        add_map(&self.model_supports_verbosity);
        add_map(&self.model_context_windows);
        add_map(&self.model_display_names);
        add_map(&self.model_input_modalities);
        add_map(&self.model_capabilities);
        add_map(&self.model_max_output_tokens);
        add_map(&self.model_reasoning_efforts);
        add_map(&self.model_default_reasoning_efforts);
        add_map(&self.model_reasoning_effort_map);
        add_map(&self.virtual_models);
        add_map(&self.model_max_input_tokens);
        out
    }

    pub fn has_template_base_url(&self) -> bool {
        has_brace_template(&self.base_url)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRegistryDocument {
    providers: Vec<RegistryProvider>,
}

#[derive(Debug)]
pub struct RegistryCatalog {
    providers: Vec<RegistryProvider>,
    by_id: HashMap<String, usize>,
}

impl RegistryCatalog {
    pub fn providers(&self) -> &[RegistryProvider] {
        &self.providers
    }

    pub fn len(&self) -> usize {
        self.providers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
    }

    pub fn find(&self, id: &str) -> Option<&RegistryProvider> {
        self.by_id.get(id).map(|&idx| &self.providers[idx])
    }

    pub fn provider_ids(&self) -> BTreeMap<&str, &RegistryProvider> {
        self.providers.iter().map(|p| (p.id.as_str(), p)).collect()
    }
}

static REGISTRY_CATALOG: OnceLock<RegistryCatalog> = OnceLock::new();

pub fn registry_catalog() -> &'static RegistryCatalog {
    REGISTRY_CATALOG.get_or_init(|| {
        let raw: RawRegistryDocument = serde_json::from_str(REGISTRY_V1_JSON)
            .expect("embedded data/providers/registry.v1.json must parse");
        let by_id = raw
            .providers
            .iter()
            .enumerate()
            .map(|(idx, entry)| (entry.id.clone(), idx))
            .collect();
        RegistryCatalog {
            providers: raw.providers,
            by_id,
        }
    })
}

pub fn has_brace_template(value: &str) -> bool {
    let mut rest = value;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        if after.contains('}') {
            return true;
        }
        rest = after;
    }
    false
}

pub fn anthropic_instance_row_shape_matches(name: &str, row: &RouteProviderConfig) -> bool {
    if name == "anthropic" {
        return true;
    }
    if name != "anthropic2" {
        return false;
    }
    row.anthropic_oauth_instance.as_deref() == Some("anthropic2")
        && row.adapter == "anthropic"
        && row.auth_mode.as_deref() == Some("oauth")
}

pub fn split_http_scheme(value: &str) -> Option<(&'static str, &str)> {
    let colon = value.find("://")?;
    let scheme = &value[..colon];
    let rest = &value[colon + 3..];
    if scheme.eq_ignore_ascii_case("https") {
        Some(("https", rest))
    } else if scheme.eq_ignore_ascii_case("http") {
        Some(("http", rest))
    } else {
        None
    }
}

pub fn normalized_provider_endpoint(value: &str) -> String {
    let trimmed = value.trim();
    if let Some((scheme, rest)) = split_http_scheme(trimmed) {
        let (authority, path_and_more) = match rest.find(['/', '?', '#']) {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let (path_only, suffix) = match path_and_more.find(['?', '#']) {
            Some(idx) => (&path_and_more[..idx], &path_and_more[idx..]),
            None => (path_and_more, ""),
        };
        let lower_auth = normalize_authority(scheme, authority);
        let stripped_path = path_only.trim_end_matches('/');
        if suffix.is_empty() {
            return if stripped_path.is_empty() {
                format!("{scheme}://{lower_auth}")
            } else {
                format!("{scheme}://{lower_auth}{stripped_path}")
            };
        }
        let path_part = if stripped_path.is_empty() {
            "/"
        } else {
            stripped_path
        };
        return format!("{scheme}://{lower_auth}{path_part}{suffix}");
    }
    trimmed.trim_end_matches('/').to_owned()
}

fn normalize_authority(scheme: &str, authority: &str) -> String {
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        match rest.find(']') {
            Some(end) => {
                let h = &hostport[..=end + 1];
                let after = &rest[end + 1..];
                (h.to_ascii_lowercase(), after.strip_prefix(':'))
            }
            None => (hostport.to_ascii_lowercase(), None),
        }
    } else if let Some((h, p)) = hostport.rsplit_once(':')
        && !p.is_empty()
        && p.bytes().all(|b| b.is_ascii_digit())
    {
        (h.to_ascii_lowercase(), Some(p))
    } else {
        (hostport.to_ascii_lowercase(), None)
    };
    let default_port =
        (scheme == "https" && port == Some("443")) || (scheme == "http" && port == Some("80"));
    let mut out = String::new();
    if let Some(u) = userinfo {
        out.push_str(u);
        out.push('@');
    }
    out.push_str(&host);
    if let Some(p) = port
        && !default_port
    {
        out.push(':');
        out.push_str(p);
    }
    out
}

pub fn exact_registry_transport_match(
    entry: &RegistryProvider,
    provider: &RouteProviderConfig,
    allow_legacy_mimo_local: bool,
) -> bool {
    if entry.allow_base_url_override || entry.has_template_base_url() {
        return false;
    }
    if provider.adapter != entry.adapter {
        return false;
    }
    let legacy_mimo_local = allow_legacy_mimo_local
        && entry.id == "mimo-free"
        && provider.auth_mode.as_deref() == Some("local");
    if let Some(mode) = provider.auth_mode.as_deref()
        && mode != "key"
        && !legacy_mimo_local
    {
        return false;
    }
    normalized_provider_endpoint(&provider.base_url)
        == normalized_provider_endpoint(&entry.base_url)
}

pub fn registry_owns_transport(entry: &RegistryProvider, provider: &RouteProviderConfig) -> bool {
    if entry.id == "anthropic2" {
        return entry.auth_kind == "oauth"
            && entry.oauth_id.as_deref() == Some(entry.id.as_str())
            && entry.oauth_family.as_deref() == Some("anthropic")
            && anthropic_instance_row_shape_matches(&entry.id, provider);
    }
    entry.auth_kind != "key"
        || !entry.preserve_custom_destination
        || exact_registry_transport_match(entry, provider, false)
}

pub fn provider_matches_registry_transport_with_static_guards(
    name: &str,
    provider: &RouteProviderConfig,
    registry: &RegistryCatalog,
) -> bool {
    let Some(entry) = registry.find(name) else {
        return false;
    };
    if entry.id == "mimo-free" {
        exact_registry_transport_match(entry, provider, true)
    } else {
        registry_owns_transport(entry, provider)
    }
}

pub fn provider_codex_account_mode(
    id: &str,
    provider: &RouteProviderConfig,
    registry: &RegistryCatalog,
) -> Option<String> {
    let registry_mode = registry
        .find(id)
        .and_then(|e| e.codex_account_mode.as_deref());
    if id != OPENAI_CODEX_PROVIDER_ID {
        return registry_mode.map(str::to_owned);
    }
    match provider.codex_account_mode.as_deref() {
        Some("pool") => Some("pool".to_owned()),
        Some("direct") => Some("direct".to_owned()),
        _ => Some(registry_mode.unwrap_or("pool").to_owned()),
    }
}

pub fn known_model_ids_for_provider(
    provider_name: &str,
    provider: &RouteProviderConfig,
    config: &RouteConfig,
    registry: &RegistryCatalog,
    live_cached_ids: Option<&[String]>,
) -> Vec<String> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |id: &str| {
        if seen.insert(id.to_owned()) {
            ids.push(id.to_owned());
        }
    };
    if let Some(models) = &provider.models {
        for spec in models {
            push(spec.id());
        }
    }
    if let Some(default_model) = provider.default_model.as_deref()
        && !default_model.is_empty()
    {
        push(default_model);
    }
    if provider_matches_registry_transport_with_static_guards(provider_name, provider, registry)
        && let Some(entry) = registry.find(provider_name)
    {
        for id in &entry.models {
            push(id);
        }
        for id in entry.model_id_keys() {
            push(&id);
        }
    }
    if let Some(cached) = live_cached_ids {
        for id in cached {
            push(id);
        }
    }
    for custom in &config.custom_models {
        if custom.provider == provider_name && !custom.model_id.is_empty() {
            push(&custom.model_id);
        }
    }
    ids
}

fn decode_non_throwing(decoded: &str, candidates: &[&str]) -> String {
    decode_routed_model_id(decoded, candidates.iter().copied())
        .unwrap_or_else(|_| decoded.to_owned())
}

pub fn decode_cold_roster_fallback(
    provider: &RouteProviderConfig,
    decoded: &str,
    selector: &str,
    remembered_live_ids: Option<&[String]>,
    has_live_cache: bool,
) -> String {
    if let Some(retained) = &provider.retain_models {
        let refs: Vec<&str> = retained.iter().map(String::as_str).collect();
        if refs
            .iter()
            .any(|id| *id == decoded || encode_routed_model_id(id) == decoded)
        {
            return decode_non_throwing(decoded, &refs);
        }
    }
    if let Some(display_names) = &provider.model_display_names {
        let keys: Vec<&str> = display_names.keys().collect();
        if keys
            .iter()
            .any(|id| *id == decoded || encode_routed_model_id(id) == decoded)
        {
            return decode_non_throwing(decoded, &keys);
        }
    }
    if provider.live_models == Some(false) || has_live_cache {
        return decoded.to_owned();
    }
    if let Some(remembered) = remembered_live_ids {
        if remembered.iter().any(|id| id == selector) {
            return selector.to_owned();
        }
        let refs: Vec<&str> = remembered.iter().map(String::as_str).collect();
        return decode_non_throwing(decoded, &refs);
    }
    decoded.to_owned()
}

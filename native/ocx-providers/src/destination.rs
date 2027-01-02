//! Destination URL normalization, transport ownership, and canonical target matching.
//! Mirrors `src/providers/registry/transport.ts`, `src/config/provider-base-url.ts`,
//! `src/config/provider-name.ts`, `src/providers/openrouter-routing-contract.ts`,
//! `src/providers/openai-forward-destination.ts`, `src/types/opencode-go.ts`,
//! `src/types/opencode-zen.ts`, and `src/providers/anthropic-instance-id.ts`.

use url::Url;

use crate::definition::{ProviderAuthKind, ProviderConfig, ProviderRegistryEntry};

pub const CODEX_FORWARD_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";
pub const OPENCODE_GO_BASE_URL: &str = "https://opencode.ai/zen/go/v1";

const RESERVED_PROVIDER_NAMES: &[&str] = &["__proto__", "prototype", "constructor", "policy"];

pub fn is_valid_provider_name(name: &str) -> bool {
    if name.trim() != name || name.is_empty() || name.len() > 64 {
        return false;
    }
    let bytes = name.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    if bytes.len() > 1 && !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    !RESERVED_PROVIDER_NAMES.contains(&name.to_ascii_lowercase().as_str())
}

pub fn has_unresolved_placeholder(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if let Some(rel) = bytes[i + 1..].iter().position(|&b| b == b'}') {
                let _ = rel;
                return true;
            }
            return false;
        }
        i += 1;
    }
    false
}

pub fn provider_base_url_config_error(base_url: &str) -> Option<&'static str> {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return Some("baseUrl must be a valid URL");
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Some("baseUrl must be an http(s) URL");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Some("baseUrl must not include embedded credentials");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Some("baseUrl must not include query strings or fragments");
    }
    None
}

/// WHATWG URL normalization mirroring `normalizedProviderEndpoint` in
/// `src/providers/registry/transport.ts`.
pub fn normalized_provider_endpoint(value: &str) -> String {
    let trimmed = value.trim();
    match Url::parse(trimmed) {
        Ok(mut parsed) => {
            let clean_path = parsed.path().trim_end_matches('/');
            let new_path = if clean_path.is_empty() {
                "/".to_owned()
            } else {
                clean_path.to_owned()
            };
            parsed.set_path(&new_path);
            let s = parsed.as_str();
            s.strip_suffix('/').unwrap_or(s).to_owned()
        }
        Err(_) => trimmed.trim_end_matches('/').to_owned(),
    }
}

/// Mirrors `normalizedBaseUrl` in `src/providers/openai-forward-destination.ts`.
pub fn normalized_base_url(value: &str) -> Option<String> {
    let parsed = Url::parse(value.trim()).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let origin = url_origin(&parsed)?;
    let path = parsed.path().trim_end_matches('/');
    Some(format!("{origin}{path}"))
}

/// WHATWG `url.origin` for `http:` / `https:` URLs (strips default ports 80/443).
pub fn url_origin(parsed: &Url) -> Option<String> {
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(port) => Some(format!("{scheme}://{host}:{port}")),
        None => Some(format!("{scheme}://{host}")),
    }
}

/// Mirrors `normalizedEndpoint` in `src/types/wire.ts` (lowercases scheme, host, and pathname; ignores query/userinfo).
pub fn wire_pin_normalized_endpoint(value: &str) -> Option<String> {
    let parsed = Url::parse(value.trim()).ok()?;
    let host = parsed.host_str()?;
    let host_port = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let path = parsed.path().trim_end_matches('/');
    Some(format!("{}://{}{}", parsed.scheme(), host_port, path).to_ascii_lowercase())
}

/// True only for `https://openrouter.ai/api/v1` (optional trailing slashes).
pub fn is_canonical_openrouter_target(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url) else {
        return false;
    };
    url_origin(&parsed).as_deref() == Some("https://openrouter.ai")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.path().trim_end_matches('/') == "/api/v1"
}

/// True only for canonical ChatGPT Codex forward provider.
pub fn is_canonical_openai_forward_provider(
    adapter: &str,
    auth_mode: Option<ProviderAuthKind>,
    base_url: &str,
) -> bool {
    adapter == "openai-responses"
        && auth_mode == Some(ProviderAuthKind::Forward)
        && normalized_base_url(base_url).as_deref() == Some(CODEX_FORWARD_BASE_URL)
}

pub fn is_opencode_go_gemini_destination(
    base_url: &str,
    auth_mode: Option<ProviderAuthKind>,
    google_mode: Option<&str>,
) -> bool {
    if auth_mode.is_some() && auth_mode != Some(ProviderAuthKind::Key) {
        return false;
    }
    if google_mode.is_some() && google_mode != Some("ai-studio") {
        return false;
    }
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    let path = parsed.path().trim_end_matches('/');
    url_origin(&parsed).as_deref() == Some("https://opencode.ai")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && (path == "/zen/go/v1" || path == "/inference/go/v1")
}

pub fn opencode_zen_key_base_url(
    base_url: &str,
    auth_mode: Option<ProviderAuthKind>,
) -> Option<String> {
    if auth_mode.is_some() && auth_mode != Some(ProviderAuthKind::Key) {
        return None;
    }
    let parsed = Url::parse(base_url.trim()).ok()?;
    let origin = url_origin(&parsed)?;
    let path = parsed.path().trim_end_matches('/');
    if origin != "https://opencode.ai"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    if path != "/zen/v1" && path != "/inference/v1" {
        return None;
    }
    Some(format!("{origin}{path}"))
}

pub fn opencode_zen_base_url(
    base_url: &str,
    auth_mode: Option<ProviderAuthKind>,
    google_mode: Option<&str>,
) -> Option<String> {
    if google_mode.is_some() && google_mode != Some("ai-studio") {
        return None;
    }
    opencode_zen_key_base_url(base_url, auth_mode)
}

pub fn anthropic_instance_row_shape_matches(name: &str, provider: &ProviderConfig) -> bool {
    if name == "anthropic" {
        return true;
    }
    if name != "anthropic2" {
        return false;
    }
    provider.anthropic_oauth_instance.as_deref() == Some("anthropic2")
        && provider.adapter == "anthropic"
        && provider.auth_mode == Some(ProviderAuthKind::Oauth)
}

pub fn exact_registry_transport_match(
    entry: &ProviderRegistryEntry,
    provider: &ProviderConfig,
    allow_legacy_mimo_local: bool,
) -> bool {
    if entry.allow_base_url_override == Some(true) || has_unresolved_placeholder(&entry.base_url) {
        return false;
    }
    if provider.adapter != entry.adapter {
        return false;
    }
    let legacy_mimo_local = allow_legacy_mimo_local
        && entry.id == "mimo-free"
        && provider.auth_mode == Some(ProviderAuthKind::Local);
    if provider.auth_mode.is_some()
        && provider.auth_mode != Some(ProviderAuthKind::Key)
        && !legacy_mimo_local
    {
        return false;
    }
    normalized_provider_endpoint(&provider.base_url)
        == normalized_provider_endpoint(&entry.base_url)
}

pub fn registry_owns_transport(entry: &ProviderRegistryEntry, provider: &ProviderConfig) -> bool {
    if entry.id == "anthropic2" {
        return entry.auth_kind == ProviderAuthKind::Oauth
            && entry.oauth_id.as_deref() == Some(entry.id.as_str())
            && entry.oauth_family.as_deref() == Some("anthropic")
            && anthropic_instance_row_shape_matches(&entry.id, provider);
    }
    entry.auth_kind != ProviderAuthKind::Key
        || entry.preserve_custom_destination != Some(true)
        || exact_registry_transport_match(entry, provider, false)
}

pub fn registry_owns_routed_transport(
    entry: &ProviderRegistryEntry,
    provider: &ProviderConfig,
) -> bool {
    if entry.id == "mimo-free" {
        exact_registry_transport_match(entry, provider, true)
    } else {
        registry_owns_transport(entry, provider)
    }
}

/// Checks whether a URL matches an exact official OpenAI Chat or Responses endpoint.
pub fn openai_chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let without = trimmed.strip_suffix("/chat/completions").unwrap_or(trimmed);
    format!("{without}/chat/completions")
}

pub fn is_canonical_anthropic_apikey_destination(
    adapter: &str,
    auth_mode: Option<ProviderAuthKind>,
    base_url: &str,
) -> bool {
    if adapter != "anthropic" || (auth_mode.is_some() && auth_mode != Some(ProviderAuthKind::Key)) {
        return false;
    }
    let Ok(parsed) = Url::parse(base_url) else {
        return false;
    };
    if url_origin(&parsed).as_deref() != Some("https://api.anthropic.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path().trim_end_matches('/').to_ascii_lowercase();
    path == "/v1" || path == "/v1/messages"
}

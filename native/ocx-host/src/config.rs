use std::collections::BTreeMap;
use std::env;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::errors::{ConfigError, HostError};
use crate::secret::{SecretString, redact_url_userinfo};
pub use crate::security::load_or_create_admin_token;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliArgs {
    pub port: Option<u16>,
    pub hostname: Option<String>,
    pub show_help: bool,
}

impl CliArgs {
    pub fn parse_from<I, S>(args: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut iter = args.into_iter().skip(1);
        let mut port = None;
        let mut hostname = None;
        let mut show_help = false;
        let mut first_pos = true;

        while let Some(raw) = iter.next() {
            let arg = raw.as_ref();
            if first_pos && arg == "start" {
                first_pos = false;
                continue;
            }
            first_pos = false;

            if arg == "-h" || arg == "--help" {
                show_help = true;
                continue;
            }
            if arg == "--port" || arg == "-p" {
                let value = iter
                    .next()
                    .ok_or_else(|| "missing value for --port".to_owned())?;
                port = Some(parse_port(value.as_ref())?);
                continue;
            }
            if let Some(value) = arg.strip_prefix("--port=") {
                port = Some(parse_port(value)?);
                continue;
            }
            if arg == "--host" || arg == "--hostname" {
                let value = iter
                    .next()
                    .ok_or_else(|| format!("missing value for {arg}"))?;
                hostname = Some(value.as_ref().to_owned());
                continue;
            }
            if let Some(value) = arg
                .strip_prefix("--host=")
                .or_else(|| arg.strip_prefix("--hostname="))
            {
                hostname = Some(value.to_owned());
                continue;
            }
            return Err(format!("unexpected argument: {arg}"));
        }

        Ok(Self {
            port,
            hostname,
            show_help,
        })
    }
}

fn parse_port(raw: &str) -> Result<u16, String> {
    raw.parse::<u16>()
        .map_err(|_| format!("invalid port value: {raw}"))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransientRetryConfig {
    #[serde(default = "default_retry_enabled")]
    pub enabled: bool,
    #[serde(default = "default_retry_attempts")]
    pub attempts: u32,
}

fn default_retry_enabled() -> bool {
    true
}

fn default_retry_attempts() -> u32 {
    3
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryOnResetPolicy {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub replacements: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum RetryOnResetValue {
    Bool(bool),
    Policy(RetryOnResetPolicy),
}

impl RetryOnResetValue {
    pub fn is_enabled(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Policy(p) => p.enabled.unwrap_or(true),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelEntry {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ProviderModelSpec {
    Id(String),
    Entry(ModelEntry),
}

impl ProviderModelSpec {
    /// The provider's native model id.
    pub fn id(&self) -> &str {
        match self {
            Self::Id(id) => id,
            Self::Entry(entry) => &entry.id,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderConfig {
    #[serde(default = "default_adapter")]
    pub adapter: String,
    #[serde(alias = "base_url")]
    pub base_url: String,
    #[serde(default, alias = "auth_mode")]
    pub auth_mode: Option<String>,
    #[serde(default, alias = "api_key")]
    pub api_key: Option<SecretString>,
    /// `None` when the config does not set `models`; an explicit `[]` is kept as set,
    /// because `/api/config` echoes stored provider fields as written.
    #[serde(default)]
    pub models: Option<Vec<ProviderModelSpec>>,
    #[serde(default, alias = "transient_retry_on_5xx")]
    pub transient_retry_on_5xx: Option<TransientRetryConfig>,
    #[serde(default, alias = "allow_private_network")]
    pub allow_private_network: Option<bool>,
    #[serde(default, alias = "upstream_websocket")]
    pub upstream_websocket: Option<bool>,
    #[serde(default, alias = "retry_on_reset")]
    pub retry_on_reset: Option<RetryOnResetValue>,
}

impl fmt::Debug for ProviderConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderConfig")
            .field("adapter", &self.adapter)
            .field("base_url", &redact_url_userinfo(&self.base_url))
            .field("auth_mode", &self.auth_mode)
            .field("api_key", &self.api_key)
            .field("models", &self.models)
            .field("transient_retry_on_5xx", &self.transient_retry_on_5xx)
            .field("allow_private_network", &self.allow_private_network)
            .field("upstream_websocket", &self.upstream_websocket)
            .field("retry_on_reset", &self.retry_on_reset)
            .finish()
    }
}

fn default_adapter() -> String {
    "openai-responses".to_owned()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComboTarget {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComboConfig {
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub strategy: Option<String>,
    #[serde(default, alias = "wait_for_cooldown_ms")]
    pub wait_for_cooldown_ms: Option<u64>,
    #[serde(default)]
    pub targets: Vec<ComboTarget>,
}

impl ComboConfig {
    /// The alias clients address: trimmed, absent when blank (`src/combos/identifiers.ts`).
    /// Resolution and the dashboard DTO share it so an advertised alias always resolves.
    pub fn normalized_alias(&self) -> Option<&str> {
        self.alias
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HubConfig {
    #[serde(default)]
    pub management_public_origin: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteGuiConfig {
    #[serde(default)]
    pub allowed_tailscale_users: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostConfig {
    #[serde(default = "default_hostname")]
    pub hostname: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default, alias = "default_provider")]
    pub default_provider: Option<String>,
    #[serde(default, alias = "allow_private_network")]
    pub allow_private_network: Option<bool>,
    #[serde(default, alias = "upstream_websocket")]
    pub upstream_websocket: Option<bool>,
    #[serde(default, alias = "retry_on_reset")]
    pub retry_on_reset: Option<RetryOnResetValue>,
    #[serde(default)]
    pub providers: BTreeMap<String, ProviderConfig>,
    #[serde(default)]
    pub combos: BTreeMap<String, ComboConfig>,
    /// `dashboardTrustedProxy` (#8338); parsed by `peer_scope`, refused when malformed.
    #[serde(default)]
    pub dashboard_trusted_proxy: Option<serde_json::Value>,
    #[serde(default)]
    pub runtime_role: Option<String>,
    #[serde(default)]
    pub cors_allow_origins: Vec<String>,
    #[serde(default)]
    pub hub: Option<HubConfig>,
    #[serde(default)]
    pub remote_gui: Option<RemoteGuiConfig>,
    #[serde(default)]
    pub api_keys: Vec<SecretString>,
    #[serde(default)]
    pub websockets: Option<bool>,
    #[serde(default)]
    pub management_usage_max_read_bytes: Option<u64>,
    #[serde(default)]
    pub app_owned_memory_budget_mb: Option<u64>,
    #[serde(default)]
    pub fast_rows: Option<bool>,
    #[serde(default)]
    pub openai_provider_tier_version: Option<u32>,
    #[serde(default)]
    pub provider_default_models_version: Option<u32>,
    #[serde(default)]
    pub helper_model_defaults_version: Option<u32>,
    #[serde(default)]
    pub subagent_models_version: Option<u32>,
    #[serde(default)]
    pub subagent_models: Option<Vec<String>>,
    #[serde(default)]
    pub codex_reserve_enabled: Option<bool>,
    #[serde(default)]
    pub codex_reserve_migration: Option<u32>,
    #[serde(default)]
    pub model_discovery: Option<serde_json::Value>,
}

impl fmt::Debug for HostConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let proxy_debug = self
            .dashboard_trusted_proxy
            .as_ref()
            .map(|_| crate::secret::REDACTED);
        f.debug_struct("HostConfig")
            .field("hostname", &self.hostname)
            .field("port", &self.port)
            .field("default_provider", &self.default_provider)
            .field("allow_private_network", &self.allow_private_network)
            .field("upstream_websocket", &self.upstream_websocket)
            .field("retry_on_reset", &self.retry_on_reset)
            .field("providers", &self.providers)
            .field("combos", &self.combos)
            .field("dashboard_trusted_proxy", &proxy_debug)
            .field("runtime_role", &self.runtime_role)
            .field("cors_allow_origins", &self.cors_allow_origins)
            .field("hub", &self.hub)
            .field("remote_gui", &self.remote_gui)
            .field("api_keys_count", &self.api_keys.len())
            .field("websockets", &self.websockets)
            .finish()
    }
}

fn default_hostname() -> String {
    "127.0.0.1".to_owned()
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            hostname: default_hostname(),
            port: None,
            default_provider: None,
            allow_private_network: None,
            upstream_websocket: None,
            retry_on_reset: None,
            providers: BTreeMap::new(),
            combos: BTreeMap::new(),
            dashboard_trusted_proxy: None,
            runtime_role: None,
            cors_allow_origins: Vec::new(),
            hub: None,
            remote_gui: None,
            api_keys: Vec::new(),
            websockets: None,
            management_usage_max_read_bytes: None,
            app_owned_memory_budget_mb: None,
            fast_rows: None,
            openai_provider_tier_version: None,
            provider_default_models_version: None,
            helper_model_defaults_version: None,
            subagent_models_version: None,
            subagent_models: None,
            codex_reserve_enabled: None,
            codex_reserve_migration: None,
            model_discovery: None,
        }
    }
}

#[derive(Clone)]
pub struct ResolvedTarget {
    pub provider_id: String,
    pub model: String,
    pub provider: ProviderConfig,
}

impl fmt::Debug for ResolvedTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedTarget")
            .field("provider_id", &self.provider_id)
            .field("model", &self.model)
            .field("provider", &self.provider)
            .finish()
    }
}

#[derive(Clone)]
pub struct RoutePlan {
    pub requested_model: String,
    pub log_provider: String,
    pub log_model: String,
    pub is_combo: bool,
    /// Canonical combo id (the `combos` key) for combo plans.
    pub combo_id: Option<String>,
    pub targets: Vec<ResolvedTarget>,
}

impl fmt::Debug for RoutePlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RoutePlan")
            .field("requested_model", &self.requested_model)
            .field("log_provider", &self.log_provider)
            .field("log_model", &self.log_model)
            .field("is_combo", &self.is_combo)
            .field("combo_id", &self.combo_id)
            .field("targets", &self.targets)
            .finish()
    }
}

impl HostConfig {
    pub fn load_from_home(home: &Path) -> io::Result<Self> {
        let path = home.join("config.json");
        if !path.exists() {
            return Ok(Self::default());
        }
        let text = fs::read_to_string(&path)?;
        Self::parse_and_validate(&text)
    }

    pub fn parse_and_validate(text: &str) -> io::Result<Self> {
        let cfg = serde_json::from_str::<Self>(text)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> io::Result<()> {
        self.validate_typed()
            .map_err(|err| HostError::from(err).into())
    }

    pub fn validate_typed(&self) -> Result<(), ConfigError> {
        if self.upstream_websocket == Some(true) {
            return Err(ConfigError::UnsupportedFeature {
                feature: "upstreamWebsocket".to_owned(),
            });
        }
        if self
            .retry_on_reset
            .as_ref()
            .is_some_and(RetryOnResetValue::is_enabled)
        {
            return Err(ConfigError::UnsupportedFeature {
                feature: "retryOnReset".to_owned(),
            });
        }
        if let Some(default_id) = self.default_provider.as_deref()
            && !self.providers.contains_key(default_id)
        {
            return Err(ConfigError::MissingDefaultProvider {
                provider: default_id.to_owned(),
            });
        }
        for (id, p) in &self.providers {
            if p.adapter != "openai-responses" {
                return Err(ConfigError::UnsupportedFeature {
                    feature: format!(
                        "provider '{id}' adapter '{}' (only 'openai-responses' is supported)",
                        p.adapter
                    ),
                });
            }
            // P1-H7 & CR#23 (CWE-319): Fail closed on unsupported baseUrl schemes and
            // refuse cleartext HTTP with bearer credentials to non-loopback hosts.
            let parsed_url =
                crate::upstream_http::build_responses_url(&p.base_url).map_err(|err| {
                    ConfigError::InvalidProviderUrl {
                        provider: id.clone(),
                        detail: err.to_string(),
                    }
                })?;
            let has_key = p
                .api_key
                .as_ref()
                .and_then(SecretString::trim_non_empty)
                .is_some();
            if has_key
                && !parsed_url.https
                && crate::security::resolve_loopback_bind_ip(&parsed_url.host).is_err()
            {
                return Err(ConfigError::CleartextCredentialRefused {
                    provider: id.clone(),
                    host: parsed_url.host,
                });
            }
            if let Some(mode) = p.auth_mode.as_deref()
                && mode != "key"
            {
                return Err(ConfigError::InvalidAuthMode {
                    provider: id.clone(),
                    mode: mode.to_owned(),
                });
            }
            if p.upstream_websocket == Some(true) {
                return Err(ConfigError::UnsupportedFeature {
                    feature: format!("provider '{id}' upstreamWebsocket"),
                });
            }
            if p.retry_on_reset
                .as_ref()
                .is_some_and(RetryOnResetValue::is_enabled)
            {
                return Err(ConfigError::UnsupportedFeature {
                    feature: format!("provider '{id}' retryOnReset"),
                });
            }
            if let Some(retry) = &p.transient_retry_on_5xx
                && (retry.attempts < 1 || retry.attempts > 10)
            {
                return Err(ConfigError::InvalidRetryAttempts {
                    provider: id.clone(),
                    attempts: retry.attempts,
                });
            }
        }
        if let Some(raw) = &self.dashboard_trusted_proxy {
            crate::peer_scope::parse_dashboard_trusted_proxy(raw)
                .map_err(|detail| ConfigError::InvalidTrustedProxy { detail })?;
        }
        for (id, c) in &self.combos {
            if let Some(strategy) = c.strategy.as_deref()
                && !matches!(strategy, "fallback" | "failover" | "priority")
            {
                return Err(ConfigError::UnsupportedFeature {
                    feature: format!("combo '{id}' strategy '{strategy}'"),
                });
            }
            if c.wait_for_cooldown_ms.is_some_and(|ms| ms > 0) {
                return Err(ConfigError::UnsupportedFeature {
                    feature: format!("combo '{id}' waitForCooldownMs > 0"),
                });
            }
        }
        Ok(())
    }

    pub fn resolve_model(&self, requested_model: &str) -> Result<RoutePlan, String> {
        let trimmed = requested_model.trim();
        if trimmed.is_empty() {
            return Err("request model must not be empty".to_owned());
        }

        if let Some(combo_id) = trimmed.strip_prefix("combo/") {
            return self.resolve_combo(combo_id, trimmed);
        }

        for (combo_id, combo) in &self.combos {
            if combo.normalized_alias() == Some(trimmed) || combo_id == trimmed {
                return self.resolve_combo(combo_id, trimmed);
            }
        }

        if let Some((provider_id, model)) = trimmed.split_once('/') {
            if let Some(provider) = self.providers.get(provider_id) {
                // `resolveModel` (src/router.ts): a full ref that is itself a configured id
                // routes whole; otherwise a Codex-facing `provider/org-model` decodes back to
                // the native `org/model` by exact lookup, and an ambiguous form is refused.
                let known = || provider.models.iter().flatten().map(ProviderModelSpec::id);
                let model = if known().any(|id| id == trimmed) {
                    trimmed.to_owned()
                } else {
                    crate::slug_codec::decode_routed_model_id(model, known())?
                };
                return Ok(RoutePlan {
                    requested_model: trimmed.to_owned(),
                    log_provider: provider_id.to_owned(),
                    log_model: model.clone(),
                    is_combo: false,
                    combo_id: None,
                    targets: vec![ResolvedTarget {
                        provider_id: provider_id.to_owned(),
                        model,
                        provider: provider.clone(),
                    }],
                });
            }
            return Err(format!("unknown provider '{provider_id}'"));
        }

        if let Some(default_id) = &self.default_provider {
            if let Some(provider) = self.providers.get(default_id) {
                return Ok(RoutePlan {
                    requested_model: trimmed.to_owned(),
                    log_provider: default_id.clone(),
                    log_model: trimmed.to_owned(),
                    is_combo: false,
                    combo_id: None,
                    targets: vec![ResolvedTarget {
                        provider_id: default_id.clone(),
                        model: trimmed.to_owned(),
                        provider: provider.clone(),
                    }],
                });
            }
            // CR#4: Never fall back to another provider when an explicit defaultProvider is invalid.
            return Err(format!("unknown defaultProvider '{default_id}'"));
        }

        if self.providers.len() == 1
            && let Some((provider_id, provider)) = self.providers.iter().next()
        {
            return Ok(RoutePlan {
                requested_model: trimmed.to_owned(),
                log_provider: provider_id.clone(),
                log_model: trimmed.to_owned(),
                is_combo: false,
                combo_id: None,
                targets: vec![ResolvedTarget {
                    provider_id: provider_id.clone(),
                    model: trimmed.to_owned(),
                    provider: provider.clone(),
                }],
            });
        }

        Err(format!("unable to resolve model '{trimmed}'"))
    }

    fn resolve_combo(&self, combo_id: &str, requested_model: &str) -> Result<RoutePlan, String> {
        let combo = self
            .combos
            .get(combo_id)
            .ok_or_else(|| format!("unknown combo '{combo_id}'"))?;
        let mut targets = Vec::with_capacity(combo.targets.len());
        for entry in &combo.targets {
            let provider = self.providers.get(&entry.provider).ok_or_else(|| {
                format!(
                    "combo '{combo_id}' references unknown provider '{}'",
                    entry.provider
                )
            })?;
            targets.push(ResolvedTarget {
                provider_id: entry.provider.clone(),
                model: entry.model.clone(),
                provider: provider.clone(),
            });
        }
        if targets.is_empty() {
            return Err(format!("combo '{combo_id}' has no targets"));
        }
        Ok(RoutePlan {
            requested_model: requested_model.to_owned(),
            log_provider: "combo".to_owned(),
            log_model: requested_model.to_owned(),
            is_combo: true,
            combo_id: Some(combo_id.to_owned()),
            targets,
        })
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "Read the operator's token override at startup"
)]
pub fn admin_token_from_env() -> Option<SecretString> {
    env::var("OPENCODEX_ADMIN_AUTH_TOKEN")
        .ok()
        .map(SecretString::new)
}

pub(crate) const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;

/// Aggregate admitted request bytes. OCX_MAX_IN_FLIGHT_BODY_BYTES accepts 32–512 MiB in bytes.
pub fn request_body_budget() -> usize {
    const DEFAULT: usize = 128 * 1024 * 1024;
    let Some(raw) = env::var_os("OCX_MAX_IN_FLIGHT_BODY_BYTES") else {
        return DEFAULT;
    };
    match raw.to_str().and_then(|s| s.trim().parse::<usize>().ok()) {
        Some(bytes) if (MAX_REQUEST_BODY_BYTES..=512 * 1024 * 1024).contains(&bytes) => bytes,
        _ => {
            crate::diagnostics::emit("Invalid OCX_MAX_IN_FLIGHT_BODY_BYTES (expected 32–512 MiB in bytes), using 128 MiB".to_owned());
            DEFAULT
        }
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "Read the configured relay timeout"
)]
pub(crate) fn sse_idle_timeout_from_env() -> Option<String> {
    env::var("OCX_SSE_IDLE_TIMEOUT_MS").ok()
}

#[expect(
    clippy::disallowed_methods,
    reason = "Resolve the host's configured home directory"
)]
pub fn resolve_opencodex_home() -> PathBuf {
    let env_ocx = env::var("OPENCODEX_HOME").ok();
    let env_home = env::var("HOME").ok();
    resolve_opencodex_home_from(env_ocx.as_deref(), env_home.as_deref())
}

pub fn resolve_opencodex_home_from(
    env_opencodex_home: Option<&str>,
    env_home: Option<&str>,
) -> PathBuf {
    if let Some(raw) = env_opencodex_home {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    // CR#15: Default to a Rust-specific state directory so evaluation runs without
    // OPENCODEX_HOME never append rows into the authoritative TS `$HOME/.opencodex/usage.jsonl`.
    if let Some(home) = env_home {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".opencodex-rust-m1");
        }
    }
    PathBuf::from(".opencodex-rust-m1")
}

#[cfg(test)]
mod tests {
    use super::{CliArgs, HostConfig};

    #[test]
    fn parses_start_and_flag_forms() {
        let a = CliArgs::parse_from(["ocx-host", "start", "--port", "4123"]).unwrap();
        assert_eq!(a.port, Some(4123));
        let b = CliArgs::parse_from(["ocx-host", "--port=0"]).unwrap();
        assert_eq!(b.port, Some(0));
        let c = CliArgs::parse_from(["ocx-host"]).unwrap();
        assert_eq!(c.port, None);
    }

    #[test]
    fn resolves_combo_alias_provider_and_default_provider() {
        let json = r#"{
            "hostname": "127.0.0.1",
            "port": 0,
            "defaultProvider": "p1",
            "providers": {
                "p1": { "adapter": "openai-responses", "baseUrl": "http://127.0.0.1:9001/v1", "apiKey": "k1", "allowPrivateNetwork": true },
                "p2": { "adapter": "openai-responses", "baseUrl": "http://127.0.0.1:9002/v1", "apiKey": "k2" }
            },
            "combos": {
                "fast": { "alias": "my-fast", "strategy": "fallback", "targets": [
                    { "provider": "p1", "model": "m1" },
                    { "provider": "p2", "model": "m2" }
                ]}
            }
        }"#;
        let cfg: HostConfig = serde_json::from_str(json).unwrap();
        assert_eq!(cfg.resolve_model("combo/fast").unwrap().targets.len(), 2);
        assert_eq!(cfg.resolve_model("my-fast").unwrap().log_provider, "combo");
        assert_eq!(cfg.resolve_model("p2/m2").unwrap().log_provider, "p2");
        assert_eq!(cfg.resolve_model("m-bare").unwrap().log_provider, "p1");
    }

    #[test]
    fn parses_ts_migrated_startup_fields_while_rejecting_unknown_keys_and_redacting_debug() {
        let migrated = r#"{
            "hostname": "127.0.0.1",
            "port": 41234,
            "defaultProvider": "p1",
            "allowPrivateNetwork": true,
            "managementUsageMaxReadBytes": 67108864,
            "appOwnedMemoryBudgetMb": 256,
            "fastRows": true,
            "openaiProviderTierVersion": 2,
            "providerDefaultModelsVersion": 1,
            "helperModelDefaultsVersion": 1,
            "subagentModelsVersion": 5,
            "subagentModels": ["gpt-6.3-astra"],
            "codexReserveEnabled": false,
            "codexReserveMigration": 1,
            "modelDiscovery": { "knownModels": { "p1": { "ids": ["secret-marker-model"] } } },
            "providers": {
                "p1": { "adapter": "openai-responses", "baseUrl": "http://127.0.0.1:9001/v1", "apiKey": "k1", "allowPrivateNetwork": true }
            }
        }"#;
        let cfg = HostConfig::parse_and_validate(migrated).expect("TS-migrated config valid");
        assert_eq!(cfg.openai_provider_tier_version, Some(2));
        assert_eq!(cfg.subagent_models.as_deref(), Some(&["gpt-6.3-astra".to_owned()][..]));
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("secret-marker-model"));

        let null_subagents = migrated.replace(r#"["gpt-6.3-astra"]"#, "null");
        let cfg_null = HostConfig::parse_and_validate(&null_subagents).expect("null subagentModels accepted");
        assert!(cfg_null.subagent_models.is_none());

        let with_bogus = migrated.replace(r#""fastRows": true,"#, r#""fastRows": true, "bogusMigrationField": 1,"#);
        let err = HostConfig::parse_and_validate(&with_bogus).expect_err("bogus sibling key must fail closed");
        assert!(err.to_string().contains("unknown field"));
    }
}

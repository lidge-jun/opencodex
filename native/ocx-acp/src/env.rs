//! Scoped child-process environment for Antigravity CLI (`agy`) subprocesses.
//!
//! Mirrors `src/adapters/agy-acp/env.ts` and `baseScopedEnv()` in
//! `src/adapters/coding-agent/turn.ts`: allowlist-only inheritance plus explicit
//! scrubbing of all 16 denied Google/Antigravity/Electron environment variables.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::path::Path;

/// Exact 20 inherited base environment keys from `src/adapters/coding-agent/turn.ts`.
pub const INHERITED_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SHELL",
    "SYSTEMROOT",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMSPEC",
    "PATHEXT",
    "SYSTEMDRIVE",
    "USERNAME",
    "TZ",
];

/// Exact 16 denied environment variables from `src/adapters/agy-acp/env.ts`.
pub const DENIED_ENV_KEYS: [&str; 16] = [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "ANTIGRAVITY_HARNESS_PATH",
    "BROWSER",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

const SYSTEM_CA_FILES: &[&str] = &[
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
];

const PROXY_VALUE_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
];

const CA_CERT_KEYS: &[&str] = &[
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "AGY_CA_CERT",
];

const LOOPBACK_NO_PROXY: &[&str] = &["127.0.0.1", "localhost", "::1"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyConfig {
    Inherit {
        no_proxy: Vec<String>,
    },
    Direct,
    Explicit {
        proxy_url: String,
        no_proxy: Vec<String>,
    },
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self::Inherit {
            no_proxy: Vec::new(),
        }
    }
}

impl ProxyConfig {
    pub fn inherit() -> Self {
        Self::default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressError {
    pub message: &'static str,
}

impl fmt::Display for EgressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl std::error::Error for EgressError {}

/// Remove every variable matching any of the 16 denied keys (case-insensitively).
pub fn scrub_denied_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| !is_denied_env_key(key));
}

pub fn is_denied_env_key(key: &str) -> bool {
    DENIED_ENV_KEYS
        .iter()
        .any(|denied| key.eq_ignore_ascii_case(denied))
}

fn host_lookup<'a>(host_env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    if let Some(val) = host_env.get(key) {
        return Some(val.as_str());
    }
    if cfg!(windows) {
        host_env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.as_str())
    } else {
        None
    }
}

/// Snapshot current process environment into a BTreeMap, safely skipping non-Unicode entries.
pub fn current_host_env() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

/// Base allowlist environment matching `baseScopedEnv()` in `src/adapters/coding-agent/turn.ts`.
pub fn base_scoped_env(host_env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for &key in INHERITED_ENV_KEYS {
        if let Some(val) = host_lookup(host_env, key)
            && !val.is_empty()
        {
            env.insert(key.to_string(), val.to_string());
        }
    }
    env
}

/// Minimal offline environment for `agy --version`: no proxy, CA, or host credentials.
pub fn agy_acp_probe_env(
    tmp_dir: &Path,
    host_env: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut env = base_scoped_env(host_env);
    let tmp = tmp_dir.to_string_lossy().into_owned();
    env.insert("NO_COLOR".to_string(), "1".to_string());
    env.insert("TMPDIR".to_string(), tmp.clone());
    env.insert("TEMP".to_string(), tmp.clone());
    env.insert("TMP".to_string(), tmp);
    env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".to_string(), "1".to_string());
    scrub_denied_env(&mut env);
    env
}

fn invalid_proxy_err() -> EgressError {
    EgressError {
        message: "The Antigravity CLI (ACP) provider proxy configuration is invalid.",
    }
}

fn validate_no_proxy(entries: &[String]) -> Result<(), EgressError> {
    if entries
        .iter()
        .any(|s| s.chars().any(|c| c.is_control()))
    {
        return Err(invalid_proxy_err());
    }
    Ok(())
}

fn validate_proxy_url(raw: &str) -> Result<(String, bool), EgressError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(invalid_proxy_err());
    }
    let (scheme, after_scheme) = trimmed.split_once("://").ok_or_else(invalid_proxy_err)?;
    let lower_scheme = scheme.to_ascii_lowercase();
    let is_socks5 = lower_scheme == "socks5" || lower_scheme == "socks5h";
    if !matches!(lower_scheme.as_str(), "http" | "https" | "socks5" | "socks5h") {
        return Err(invalid_proxy_err());
    }
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() {
        return Err(invalid_proxy_err());
    }
    let host_port = match authority.rsplit_once('@') {
        Some((_, hp)) => hp,
        None => authority,
    };
    if host_port.is_empty() {
        return Err(invalid_proxy_err());
    }
    if let Some(rest) = host_port.strip_prefix('[') {
        let (addr_str, tail) = rest.split_once(']').ok_or_else(invalid_proxy_err)?;
        addr_str
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| invalid_proxy_err())?;
        if !tail.is_empty() {
            let port_str = tail.strip_prefix(':').ok_or_else(invalid_proxy_err)?;
            validate_port(port_str)?;
        }
    } else {
        let (host, port_opt) = match host_port.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        };
        if host.is_empty()
            || host.contains(':')
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
        {
            return Err(invalid_proxy_err());
        }
        if let Some(port_str) = port_opt {
            validate_port(port_str)?;
        }
    }
    Ok((trimmed.to_string(), is_socks5))
}

fn validate_port(port_str: &str) -> Result<(), EgressError> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid_proxy_err());
    }
    port_str.parse::<u16>().map_err(|_| invalid_proxy_err())?;
    Ok(())
}

fn merge_no_proxy(
    existing: Option<&str>,
    extra: &[String],
    include_loopback: bool,
) -> Option<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        for part in raw.split(',') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(trimmed.to_string());
            }
        }
    };
    if let Some(ex) = existing {
        push(ex);
    }
    for item in extra {
        push(item);
    }
    if include_loopback {
        for item in LOOPBACK_NO_PROXY {
            push(item);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join(","))
    }
}

/// Scoped environment for networked `agy acp` subprocesses.
pub fn agy_acp_network_env(
    tmp_dir: &Path,
    proxy: &ProxyConfig,
    host_env: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, EgressError> {
    agy_acp_network_env_with_ca_probe(tmp_dir, proxy, host_env, cfg!(target_os = "linux"), |p| {
        std::fs::metadata(p).is_ok_and(|m| m.is_file())
    })
}

pub(crate) fn agy_acp_network_env_with_ca_probe<F>(
    tmp_dir: &Path,
    proxy: &ProxyConfig,
    host_env: &BTreeMap<String, String>,
    is_linux: bool,
    is_file: F,
) -> Result<BTreeMap<String, String>, EgressError>
where
    F: Fn(&Path) -> bool,
{
    let mut env = agy_acp_probe_env(tmp_dir, host_env);
    for &key in CA_CERT_KEYS {
        if let Some(val) = host_lookup(host_env, key).map(str::trim)
            && !val.is_empty()
        {
            env.insert(key.to_string(), val.to_string());
        }
    }

    if is_linux && !env.contains_key("SSL_CERT_FILE") && !env.contains_key("SSL_CERT_DIR") {
        let nix_ca = host_lookup(host_env, "NIX_SSL_CERT_FILE")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let found = nix_ca
            .into_iter()
            .chain(SYSTEM_CA_FILES.iter().copied())
            .find(|candidate| {
                let path = Path::new(candidate);
                path.is_absolute() && is_file(path)
            });
        if let Some(cert) = found {
            env.insert("SSL_CERT_FILE".to_string(), cert.to_string());
        }
    }

    match proxy {
        ProxyConfig::Direct => {}
        ProxyConfig::Explicit {
            proxy_url,
            no_proxy,
        } => {
            validate_no_proxy(no_proxy)?;
            let (url, is_socks5) = validate_proxy_url(proxy_url)?;
            env.insert("HTTP_PROXY".to_string(), url.clone());
            env.insert("http_proxy".to_string(), url.clone());
            env.insert("HTTPS_PROXY".to_string(), url.clone());
            env.insert("https_proxy".to_string(), url.clone());
            if is_socks5 {
                env.insert("ALL_PROXY".to_string(), url.clone());
                env.insert("all_proxy".to_string(), url);
            }
            if let Some(bypass) = merge_no_proxy(None, no_proxy, true) {
                env.insert("NO_PROXY".to_string(), bypass.clone());
                env.insert("no_proxy".to_string(), bypass);
            }
        }
        ProxyConfig::Inherit { no_proxy } => {
            validate_no_proxy(no_proxy)?;
            let mut has_proxy = false;
            for &key in PROXY_VALUE_KEYS {
                if let Some(val) = host_lookup(host_env, key).map(str::trim)
                    && !val.is_empty()
                {
                    env.insert(key.to_string(), val.to_string());
                    has_proxy = true;
                }
            }
            let upper = host_lookup(host_env, "NO_PROXY")
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let lower = host_lookup(host_env, "no_proxy")
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(merged) = merge_no_proxy(upper.or(lower), no_proxy, has_proxy) {
                env.insert("NO_PROXY".to_string(), merged.clone());
                if lower.is_some() {
                    env.insert("no_proxy".to_string(), merged);
                }
            }
        }
    }

    scrub_denied_env(&mut env);
    Ok(env)
}

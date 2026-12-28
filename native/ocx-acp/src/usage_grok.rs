//! Grok account quota from the billing endpoint the Grok CLI itself uses.
//!
//! The CLI has no command that prints the quota, so the engine module reads the CLI's sign-in file
//! and sends one GET request. It never writes the file and never renews a token, because a renewal
//! would sign the CLI out. The token goes only to xAI's own service, and only when the CLI is
//! set up for it.

use std::collections::BTreeMap;
use std::fmt;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Map, Value};

use crate::bounded_file::read_to_string;
use crate::contracts::ids::ProviderInstanceId;
use crate::contracts::usage::ProviderUsageStatus;
use crate::engine_acp::usage_grok::{GROK_USAGE_URL, probe_grok_usage_with_budget};
use crate::engine_api::ProbeUsageUpdate;
use crate::env::{ProxyConfig, agy_acp_network_env, current_host_env};
use crate::usage_cli::{ProbeFailure, account_quota, resolve_profile};
use crate::usage_types::{ModelFamily, QuotaGroup, QuotaSource, UnifiedAccountQuota};
use crate::usage_wire::quota_groups;

pub const GROK_PROVIDER: &str = "grok";

const DEFAULT_BUDGET: Duration = Duration::from_secs(10);
/// Sections and keys that select another account system or server.
const OTHER_ACCOUNT_SETTINGS: [&str; 3] = ["auth", "grok_com_config", "endpoints"];
/// The Grok home the engine module gets. It does not exist, and only the owner of the real one can
/// create it.
const NO_SETTINGS_DIR: &str = "opencodex-reads-the-settings-itself";
const SYSTEM_CONFIG_FILES: [&str; 2] = [
    "/etc/grok/managed_config.toml",
    "/etc/grok/requirements.toml",
];

#[derive(Clone)]
pub struct GrokUsageProbe {
    /// A Grok home directory (`GROK_HOME`). `None` reads the CLI's default sign-in.
    pub profile: Option<PathBuf>,
    pub proxy: ProxyConfig,
    /// Replaces the process environment.
    pub host_env_override: Option<BTreeMap<String, String>>,
    pub budget: Duration,
    /// Only tests can point the probe at another server.
    credits_url: String,
    system_config_files: Vec<PathBuf>,
}

/// Leaves out the environment and the proxy, because both can hold credentials.
impl fmt::Debug for GrokUsageProbe {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GrokUsageProbe")
            .field("profile", &self.profile)
            .field("budget", &self.budget)
            .finish_non_exhaustive()
    }
}

impl Default for GrokUsageProbe {
    fn default() -> Self {
        Self::new()
    }
}

impl GrokUsageProbe {
    pub fn new() -> Self {
        Self {
            profile: None,
            proxy: ProxyConfig::default(),
            host_env_override: None,
            budget: DEFAULT_BUDGET,
            credits_url: GROK_USAGE_URL.to_string(),
            system_config_files: SYSTEM_CONFIG_FILES.map(PathBuf::from).to_vec(),
        }
    }

    /// Check the account once. Every failure is a status with a fixed detail text.
    pub async fn run(&self) -> UnifiedAccountQuota {
        let outcome = tokio::time::timeout(self.budget, self.check())
            .await
            .unwrap_or_else(|_| Err(timed_out()));
        account_quota(GROK_PROVIDER, QuotaSource::GrokBillingCredits, outcome)
    }

    async fn check(&self) -> Result<Vec<QuotaGroup>, ProbeFailure> {
        let env = self.prepare().await?;
        self.ask(&env).await
    }

    async fn ask(&self, env: &BTreeMap<String, String>) -> Result<Vec<QuotaGroup>, ProbeFailure> {
        let update = probe_grok_usage_with_budget(
            &ProviderInstanceId::new(GROK_PROVIDER),
            env,
            &self.credits_url,
            &[],
            self.budget,
        )
        .await;
        let ProbeUsageUpdate::Snapshot(snapshot) = update else {
            return Err(other_account());
        };
        if snapshot.status == Some(ProviderUsageStatus::Unavailable) {
            let detail = snapshot.status_detail.unwrap_or_default();
            return Err(match detail.as_str() {
                "Grok billing quota check timed out" => timed_out(),
                "Could not read Grok account credentials" => unreadable(),
                _ => ProbeFailure::unavailable("Grok did not answer the usage request"),
            });
        }
        if snapshot.windows.is_empty() {
            return Err(ProbeFailure::unavailable(
                "Grok reported no credit limit for this account",
            ));
        }
        Ok(quota_groups(ModelFamily::Grok, &snapshot.windows, |_| {
            ("Grok credits", false)
        }))
    }

    /// Check the settings, choose the sign-in and hand it over in the environment. The engine module
    /// would read files of any kind and size, so it gets no file to read.
    async fn prepare(&self) -> Result<BTreeMap<String, String>, ProbeFailure> {
        let process_env = current_host_env();
        let mut env = self
            .host_env_override
            .clone()
            .unwrap_or_else(|| process_env.clone());
        agy_acp_network_env(Path::new(""), &self.proxy, &env)
            .map_err(|_| ProbeFailure::error("the proxy configuration is invalid"))?;
        // The engine module builds its own client, which knows only the proxy of this process.
        // Going another way than the user chose would be worse than no answer.
        let inherited =
            matches!(&self.proxy, ProxyConfig::Inherit { no_proxy } if no_proxy.is_empty());
        if !inherited || !proxy_variables(&env).eq(proxy_variables(&process_env)) {
            return Err(ProbeFailure::unavailable(
                "the Grok usage check works only with the proxy settings of the environment",
            ));
        }
        let set = |env: &BTreeMap<String, String>, key: &str| {
            let value = env.get(key).map(|value| value.trim().to_string());
            value.filter(|value| !value.is_empty())
        };
        let home = if let Some(dir) = &self.profile {
            // The variable belongs to the default sign-in, so a named profile ignores it.
            env.remove("GROK_AUTH");
            PathBuf::from(resolve_profile(dir)?)
        } else if let Some(home) = set(&env, "GROK_HOME") {
            PathBuf::from(home)
        } else {
            let home = set(&env, "HOME").or_else(|| set(&env, "USERPROFILE"));
            let home = home
                .ok_or_else(|| ProbeFailure::unavailable("the Grok home directory is not known"))?;
            Path::new(&home).join(".grok")
        };
        // Being signed out takes the account out of the pool, so every hint of another way to
        // sign in counts. The engine module decides with its own, stricter rules.
        let mut other_way = env.iter().any(|(key, value)| {
            let known = ["GROK_HOME", "GROK_AUTH"].contains(&key.as_str());
            (key == "XAI_API_KEY" || key.starts_with("GROK_") && !known) && !value.trim().is_empty()
        });
        let local = ["config.toml", "managed_config.toml", "requirements.toml"];
        let files = local.iter().map(|name| home.join(name));
        for file in files.chain(self.system_config_files.iter().cloned()) {
            let settings = read(&file).await?.unwrap_or_default();
            if selects_other_account(&settings) {
                return Err(other_account());
            }
            other_way |= OTHER_ACCOUNT_SETTINGS
                .iter()
                .any(|name| settings.contains(name));
        }
        let nothing = home.join(NO_SETTINGS_DIR);
        let nothing = nothing.to_str().ok_or_else(unreadable)?;
        env.insert("GROK_HOME".to_string(), nothing.to_string());
        if set(&env, "GROK_AUTH").is_some() {
            return Ok(env);
        }
        let sign_in = read(&home.join("auth.json")).await?;
        let nobody = sign_in.as_deref().is_none_or(|text| {
            serde_json::from_str::<Map<String, Value>>(text.trim_start_matches('\u{FEFF}'))
                .is_ok_and(|entries| entries.is_empty())
        });
        if nobody {
            return Err(if other_way {
                other_account()
            } else {
                ProbeFailure::needs_login("the xAI account is not signed in")
            });
        }
        env.insert("GROK_AUTH".to_string(), sign_in.unwrap_or_default());
        Ok(env)
    }
}

fn proxy_variables(env: &BTreeMap<String, String>) -> impl Iterator<Item = (&String, &String)> {
    env.iter()
        .filter(|(key, _)| key.to_ascii_lowercase().ends_with("_proxy"))
}

/// Whether a settings file points the CLI at another account system or server. This finds at least
/// what the engine module would find in the file.
fn selects_other_account(settings: &str) -> bool {
    settings.lines().any(|line| {
        let is_lead = |c: char| c.is_whitespace() || ['[', '"', '\'', '\u{FEFF}'].contains(&c);
        let line = line.trim_start_matches(is_lead);
        OTHER_ACCOUNT_SETTINGS.iter().any(|name| {
            line.strip_prefix(name)
                .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_'))
        })
    })
}

/// `None` for a file that does not exist. Any other problem stops the check, so that an unreadable
/// setting is never ignored.
async fn read(path: &Path) -> Result<Option<String>, ProbeFailure> {
    match read_to_string(path).await {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(unreadable()),
    }
}

fn unreadable() -> ProbeFailure {
    ProbeFailure::unavailable("the Grok CLI's sign-in files could not be read")
}

/// Such a sign-in can still serve requests, so the account stays usable.
fn other_account() -> ProbeFailure {
    ProbeFailure::unavailable("the Grok CLI does not use an xAI account sign-in")
}

fn timed_out() -> ProbeFailure {
    ProbeFailure::unavailable("the Grok usage check timed out")
}

#[cfg(test)]
mod tests;

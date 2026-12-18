use std::collections::BTreeMap;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::security::generate_csprng_hex_token;

const MAX_ADMIN_TOKEN_FILE_BYTES: u64 = 512;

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
#[serde(rename_all = "camelCase")]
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
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    #[serde(default = "default_adapter")]
    pub adapter: String,
    #[serde(alias = "base_url")]
    pub base_url: String,
    #[serde(default, alias = "auth_mode")]
    pub auth_mode: Option<String>,
    #[serde(default, alias = "api_key")]
    pub api_key: Option<String>,
    #[serde(default)]
    pub models: Vec<serde_json::Value>,
    #[serde(default, alias = "transient_retry_on_5xx")]
    pub transient_retry_on_5xx: Option<TransientRetryConfig>,
    #[serde(default, alias = "allow_private_network")]
    pub allow_private_network: Option<bool>,
}

fn default_adapter() -> String {
    "openai-responses".to_owned()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboTarget {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    #[serde(default = "default_hostname")]
    pub hostname: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default, alias = "default_provider")]
    pub default_provider: Option<String>,
    #[serde(default)]
    pub providers: BTreeMap<String, ProviderConfig>,
    #[serde(default)]
    pub combos: BTreeMap<String, ComboConfig>,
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
            providers: BTreeMap::new(),
            combos: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedTarget {
    pub provider_id: String,
    pub model: String,
    pub provider: ProviderConfig,
}

#[derive(Debug, Clone)]
pub struct RoutePlan {
    pub requested_model: String,
    pub log_provider: String,
    pub log_model: String,
    pub is_combo: bool,
    pub targets: Vec<ResolvedTarget>,
}

impl HostConfig {
    pub fn load_from_home(home: &Path) -> io::Result<Self> {
        let path = home.join("config.json");
        if !path.exists() {
            return Ok(Self::default());
        }
        let text = fs::read_to_string(&path)?;
        serde_json::from_str::<Self>(&text)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))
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
            if combo.alias.as_deref() == Some(trimmed) || combo_id == trimmed {
                return self.resolve_combo(combo_id, trimmed);
            }
        }

        if let Some((provider_id, model)) = trimmed.split_once('/') {
            if let Some(provider) = self.providers.get(provider_id) {
                return Ok(RoutePlan {
                    requested_model: trimmed.to_owned(),
                    log_provider: provider_id.to_owned(),
                    log_model: model.to_owned(),
                    is_combo: false,
                    targets: vec![ResolvedTarget {
                        provider_id: provider_id.to_owned(),
                        model: model.to_owned(),
                        provider: provider.clone(),
                    }],
                });
            }
            return Err(format!("unknown provider '{provider_id}'"));
        }

        if let Some(default_id) = &self.default_provider
            && let Some(provider) = self.providers.get(default_id)
        {
            return Ok(RoutePlan {
                requested_model: trimmed.to_owned(),
                log_provider: default_id.clone(),
                log_model: trimmed.to_owned(),
                is_combo: false,
                targets: vec![ResolvedTarget {
                    provider_id: default_id.clone(),
                    model: trimmed.to_owned(),
                    provider: provider.clone(),
                }],
            });
        }

        if self.providers.len() == 1
            && let Some((provider_id, provider)) = self.providers.iter().next()
        {
            return Ok(RoutePlan {
                requested_model: trimmed.to_owned(),
                log_provider: provider_id.clone(),
                log_model: trimmed.to_owned(),
                is_combo: false,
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
            targets,
        })
    }
}

pub fn resolve_opencodex_home() -> PathBuf {
    if let Ok(raw) = env::var("OPENCODEX_HOME") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".opencodex");
        }
    }
    PathBuf::from(".opencodex")
}

pub fn load_or_create_admin_token(home: &Path, env_override: Option<&str>) -> io::Result<String> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    let token_path = home.join("admin-api-token");
    match fs::symlink_metadata(&token_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "admin-api-token must not be a symlink",
                ));
            }
            if !meta.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "admin-api-token must be a regular file",
                ));
            }
            if meta.len() > MAX_ADMIN_TOKEN_FILE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("admin-api-token exceeds {MAX_ADMIN_TOKEN_FILE_BYTES} byte limit"),
                ));
            }
            let file = File::open(&token_path)?;
            let fd_meta = file.metadata()?;
            if !fd_meta.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "admin-api-token must be a regular file",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "admin-api-token changed during open (possible symlink race)",
                    ));
                }
            }
            if fd_meta.len() > MAX_ADMIN_TOKEN_FILE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("admin-api-token exceeds {MAX_ADMIN_TOKEN_FILE_BYTES} byte limit"),
                ));
            }
            let mut raw = Vec::new();
            file.take(MAX_ADMIN_TOKEN_FILE_BYTES + 1)
                .read_to_end(&mut raw)?;
            if raw.len() as u64 > MAX_ADMIN_TOKEN_FILE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("admin-api-token exceeds {MAX_ADMIN_TOKEN_FILE_BYTES} byte limit"),
                ));
            }
            let existing = String::from_utf8(raw)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "admin-api-token is not valid UTF-8"))?;
            let trimmed = existing.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_owned());
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }

    fs::create_dir_all(home)?;
    let token = generate_csprng_hex_token()?;
    write_secret_file_atomic(home, &token_path, &token)?;
    Ok(token)
}

fn write_secret_file_atomic(home: &Path, target: &Path, content: &str) -> io::Result<()> {
    let suffix = generate_csprng_hex_token()?;
    let tmp_path = home.join(format!(".admin-api-token.tmp.{}", &suffix[..16]));

    let write_res: io::Result<()> = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.sync_all()?;
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            Ok(())
        }
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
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
}

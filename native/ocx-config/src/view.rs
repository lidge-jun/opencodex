use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::degrade::degrade_for_load;
use crate::document::{
    ConfigDocument, ConfigReadError, DEFAULT_PORT, NewerConfigVersion, default_config_doc,
    merge_config_defaults, parse_config_bytes, read_config_file,
};
use crate::salvage::{salvage_config_doc, validate_required_structure};
use crate::sanitize::sanitize_for_load;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadSource {
    Default,
    File,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvRef {
    Literal(String),
    BracedVar { raw: String, name: String },
    BareVar { raw: String, name: String },
}

impl EnvRef {
    pub fn raw(&self) -> &str {
        match self {
            Self::Literal(raw) | Self::BracedVar { raw, .. } | Self::BareVar { raw, .. } => raw,
        }
    }

    pub fn is_env_reference(&self) -> bool {
        !matches!(self, Self::Literal(_))
    }
}

/// Pure syntactic classifier matching `resolveEnvValue()` in `src/config/proxy-env.ts`.
/// Never expands or reads process environment variables.
pub fn classify_env_ref(raw: &str) -> EnvRef {
    if let Some(inner) = raw.strip_prefix("${").and_then(|s| s.strip_suffix('}'))
        && !inner.is_empty()
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return EnvRef::BracedVar {
            raw: raw.to_owned(),
            name: inner.to_owned(),
        };
    }
    if let Some(rest) = raw.strip_prefix('$')
        && !rest.is_empty()
        && !rest.starts_with('{')
        && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return EnvRef::BareVar {
            raw: raw.to_owned(),
            name: rest.to_owned(),
        };
    }
    EnvRef::Literal(raw.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderView {
    pub name: String,
    pub adapter: String,
    pub base_url: String,
    pub auth_mode: Option<String>,
    pub api_key_raw: Option<String>,
    pub codex_account_mode: Option<String>,
    pub unknown_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigView {
    pub port: u16,
    pub hostname: Option<String>,
    pub default_provider: String,
    pub engine: Option<String>,
    pub runtime_role: Option<String>,
    pub stream_mode: Option<String>,
    pub response_state_persistence: Option<String>,
    pub fast_rows: bool,
    pub websockets: bool,
    pub multi_agent_mode: Option<String>,
    pub openai_provider_tier_version: Option<u64>,
    pub providers: BTreeMap<String, ProviderView>,
    pub unknown_root_keys: Vec<String>,
    pub env_references: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LoadReport {
    pub source: LoadSource,
    pub error: Option<String>,
    pub warnings: Vec<String>,
    pub salvaged: Vec<String>,
    pub newer_version: Option<NewerConfigVersion>,
    pub raw_sha256: Option<String>,
    pub view: ConfigView,
    pub document: ConfigDocument,
}

/// Loads `config.json` from bytes without modifying any state on disk.
/// Preserves unknown keys at every depth and keeps `${ENV_VAR}` literals verbatim.
pub fn load_config_from_bytes(bytes: &[u8]) -> LoadReport {
    match parse_config_bytes(bytes) {
        Ok(parsed_doc) => build_report_from_parsed(parsed_doc),
        Err(ConfigReadError::NewerVersion(newer)) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            LoadReport {
                source: LoadSource::Fallback,
                error: Some(newer.reason()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: Some(newer),
                raw_sha256: Some(crate::document::sha256_hex(bytes)),
                view,
                document: ConfigDocument::from_doc(default_doc),
            }
        }
        Err(ConfigReadError::NotAnObject) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            LoadReport {
                source: LoadSource::Fallback,
                error: Some("schema_invalid: config root must be a JSON object".to_owned()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: Some(crate::document::sha256_hex(bytes)),
                view,
                document: ConfigDocument::from_doc(default_doc),
            }
        }
        Err(ConfigReadError::InvalidJson(_) | ConfigReadError::Io(_)) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            LoadReport {
                source: LoadSource::Fallback,
                error: Some("invalid_json".to_owned()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: Some(crate::document::sha256_hex(bytes)),
                view,
                document: ConfigDocument::from_doc(default_doc),
            }
        }
    }
}

pub fn load_config_from_str(raw: &str) -> LoadReport {
    load_config_from_bytes(raw.as_bytes())
}

/// Reads and loads `config.json` from `path` purely read-only (never touches mtime or bytes).
/// Refuses newer-version files with `Err(ConfigReadError::NewerVersion(_))`, matching TS `loadConfig`.
pub fn load_config_from_path(path: &Path) -> Result<LoadReport, ConfigReadError> {
    match read_config_file(path) {
        Ok(None) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            Ok(LoadReport {
                source: LoadSource::Default,
                error: None,
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: None,
                view,
                document: ConfigDocument::from_doc(default_doc),
            })
        }
        Ok(Some(parsed_doc)) => Ok(build_report_from_parsed(parsed_doc)),
        Err(ConfigReadError::NewerVersion(newer)) => Err(ConfigReadError::NewerVersion(newer)),
        Err(ConfigReadError::NotAnObject) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            Ok(LoadReport {
                source: LoadSource::Fallback,
                error: Some("schema_invalid: config root must be a JSON object".to_owned()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: None,
                view,
                document: ConfigDocument::from_doc(default_doc),
            })
        }
        Err(ConfigReadError::InvalidJson(_) | ConfigReadError::Io(_)) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            Ok(LoadReport {
                source: LoadSource::Fallback,
                error: Some("invalid_json".to_owned()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: None,
                view,
                document: ConfigDocument::from_doc(default_doc),
            })
        }
    }
}

/// Non-throwing diagnostics read matching TS `readConfigDiagnostics()`.
/// Never modifies the file on disk.
pub fn diagnose_config_from_path(path: &Path) -> LoadReport {
    match load_config_from_path(path) {
        Ok(report) => report,
        Err(ConfigReadError::NewerVersion(newer)) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            LoadReport {
                source: LoadSource::Fallback,
                error: Some(newer.reason()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: Some(newer),
                raw_sha256: None,
                view,
                document: ConfigDocument::from_doc(default_doc),
            }
        }
        Err(_) => {
            let default_doc = default_config_doc();
            let view = extract_view(&default_doc, None);
            LoadReport {
                source: LoadSource::Fallback,
                error: Some("invalid_json".to_owned()),
                warnings: Vec::new(),
                salvaged: Vec::new(),
                newer_version: None,
                raw_sha256: None,
                view,
                document: ConfigDocument::from_doc(default_doc),
            }
        }
    }
}

fn build_report_from_parsed(raw_doc: ConfigDocument) -> LoadReport {
    let raw_sha256 = raw_doc.raw_sha256().map(ToOwned::to_owned);
    let mut working = raw_doc.doc().clone();
    let mut warnings = sanitize_for_load(&mut working);
    warnings.extend(degrade_for_load(&mut working));

    let initial_issues = validate_required_structure(&working);
    if initial_issues.is_empty() {
        let view = extract_view(&working, None);
        return LoadReport {
            source: LoadSource::File,
            error: None,
            warnings,
            salvaged: Vec::new(),
            newer_version: None,
            raw_sha256,
            view,
            document: raw_doc,
        };
    }

    let mut merged = merge_config_defaults(&working);
    let retry_warnings = sanitize_for_load(&mut merged);
    warnings.extend(retry_warnings);
    warnings.extend(degrade_for_load(&mut merged));

    let retry_issues = validate_required_structure(&merged);
    if retry_issues.is_empty() {
        let repaired_fields: Vec<String> = initial_issues
            .iter()
            .map(|issue| {
                if issue.path.is_empty() {
                    "config".to_owned()
                } else {
                    issue.path.join(".")
                }
            })
            .collect();
        warnings.push(format!(
            "repaired missing field(s) [{}] with defaults; providers and accounts preserved",
            repaired_fields.join(", ")
        ));
        let view = extract_view(&merged, None);
        return LoadReport {
            source: LoadSource::File,
            error: None,
            warnings,
            salvaged: Vec::new(),
            newer_version: None,
            raw_sha256,
            view,
            document: raw_doc,
        };
    }

    if let Some(salvaged) = salvage_config_doc(&merged, &retry_issues) {
        let error_summary = initial_issues
            .iter()
            .map(|issue| issue.format_summary())
            .collect::<Vec<_>>()
            .join("; ");
        let view = extract_view(&salvaged.doc, None);
        return LoadReport {
            source: LoadSource::Fallback,
            error: Some(format!("schema_invalid: {error_summary}")),
            warnings,
            salvaged: salvaged.dropped,
            newer_version: None,
            raw_sha256,
            view,
            document: raw_doc,
        };
    }

    let error_summary = initial_issues
        .iter()
        .map(|issue| issue.format_summary())
        .collect::<Vec<_>>()
        .join("; ");
    let default_doc = default_config_doc();
    let view = extract_view(&default_doc, None);
    LoadReport {
        source: LoadSource::Fallback,
        error: Some(format!("schema_invalid: {error_summary}")),
        warnings,
        salvaged: Vec::new(),
        newer_version: None,
        raw_sha256,
        view,
        document: raw_doc,
    }
}

pub fn extract_view(doc: &JsonDoc, known_root_keys: Option<&HashSet<&str>>) -> ConfigView {
    let root = doc.root().as_object();
    let port = root
        .and_then(|o| o.get("port"))
        .and_then(JsonValue::as_f64)
        .filter(|n| n.is_finite() && n.fract() == 0.0 && (0.0..=65535.0).contains(n))
        .map_or(DEFAULT_PORT, |n| n as u16);

    let hostname = root
        .and_then(|o| o.get("hostname"))
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let default_provider = root
        .and_then(|o| o.get("defaultProvider"))
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("openai")
        .to_owned();

    let engine = root
        .and_then(|o| o.get("engine"))
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    let runtime_role = root
        .and_then(|o| o.get("runtimeRole"))
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    let stream_mode = root
        .and_then(|o| o.get("streamMode"))
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    let response_state_persistence = root
        .and_then(|o| o.get("responseStatePersistence"))
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    let fast_rows = root
        .and_then(|o| o.get("fastRows"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(true);

    let websockets = root
        .and_then(|o| o.get("websockets"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);

    let multi_agent_mode = root
        .and_then(|o| o.get("multiAgentMode"))
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    let openai_provider_tier_version = root
        .and_then(|o| o.get("openaiProviderTierVersion"))
        .and_then(JsonValue::as_f64)
        .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= 0.0)
        .map(|n| n as u64);

    let mut providers = BTreeMap::new();
    if let Some(prov_map) = root
        .and_then(|o| o.get("providers"))
        .and_then(JsonValue::as_object)
    {
        for (name, val) in prov_map.iter() {
            let (Some(name_str), Some(obj)) = (name.as_str(), val.as_object()) else {
                continue;
            };
            let provider = extract_provider_view(name_str, obj);
            providers.insert(name_str.to_owned(), provider);
        }
    }

    let unknown_root_keys = match (root, known_root_keys) {
        (Some(obj), Some(known)) => obj
            .iter()
            .filter_map(|(k, _)| {
                let s = k.as_str()?;
                if known.contains(s) {
                    None
                } else {
                    Some(s.to_owned())
                }
            })
            .collect(),
        _ => Vec::new(),
    };

    let mut env_references = Vec::new();
    collect_env_references(doc.root(), "", &mut env_references);

    ConfigView {
        port,
        hostname,
        default_provider,
        engine,
        runtime_role,
        stream_mode,
        response_state_persistence,
        fast_rows,
        websockets,
        multi_agent_mode,
        openai_provider_tier_version,
        providers,
        unknown_root_keys,
        env_references,
    }
}

fn extract_provider_view(name: &str, obj: &JsonObject) -> ProviderView {
    const CORE_PROVIDER_KEYS: &[&str] = &[
        "adapter",
        "baseUrl",
        "authMode",
        "apiKey",
        "codexAccountMode",
    ];
    let unknown_keys = obj
        .iter()
        .filter_map(|(k, _)| {
            let s = k.as_str()?;
            if CORE_PROVIDER_KEYS.contains(&s) {
                None
            } else {
                Some(s.to_owned())
            }
        })
        .collect();
    ProviderView {
        name: name.to_owned(),
        adapter: obj
            .get("adapter")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned(),
        base_url: obj
            .get("baseUrl")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned(),
        auth_mode: obj
            .get("authMode")
            .and_then(JsonValue::as_str)
            .map(ToOwned::to_owned),
        api_key_raw: obj
            .get("apiKey")
            .and_then(JsonValue::as_str)
            .map(ToOwned::to_owned),
        codex_account_mode: obj
            .get("codexAccountMode")
            .and_then(JsonValue::as_str)
            .map(ToOwned::to_owned),
        unknown_keys,
    }
}

fn collect_env_references(root: &JsonValue, prefix: &str, out: &mut Vec<(String, String)>) {
    let mut stack: Vec<(String, &JsonValue)> = vec![(prefix.to_owned(), root)];
    while let Some((path, node)) = stack.pop() {
        match node {
            JsonValue::String(s) => {
                if let Some(text) = s.as_str()
                    && classify_env_ref(text).is_env_reference()
                {
                    out.push((path, text.to_owned()));
                }
            }
            JsonValue::Array(items) => {
                for (index, item) in items.iter().enumerate().rev() {
                    let child = if path.is_empty() {
                        format!("[{index}]")
                    } else {
                        format!("{path}[{index}]")
                    };
                    stack.push((child, item));
                }
            }
            JsonValue::Object(obj) => {
                let pairs: Vec<(String, &JsonValue)> = obj
                    .iter()
                    .filter_map(|(k, v)| {
                        let key = k.as_str()?;
                        let child = if path.is_empty() {
                            key.to_owned()
                        } else {
                            format!("{path}.{key}")
                        };
                        Some((child, v))
                    })
                    .collect();
                for pair in pairs.into_iter().rev() {
                    stack.push(pair);
                }
            }
            JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
        }
    }
}

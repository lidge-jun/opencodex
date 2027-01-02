use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use ocx_wire::{JsonDoc, JsonError, JsonObject, JsonValue};
use sha2::{Digest, Sha256};

pub const CONFIG_FILENAME: &str = "config.json";
pub const OPENAI_PROVIDER_TIER_VERSION: u64 = 2;
pub const DEFAULT_PORT: u16 = 10100;
pub const DEFAULT_MANAGEMENT_USAGE_MAX_READ_BYTES: u64 = 64 * 1024 * 1024;
pub const DEFAULT_APP_OWNED_MEMORY_BUDGET_MB: u64 = 256;
pub const MIN_APP_OWNED_MEMORY_BUDGET_MB: u64 = 64;
pub const MAX_APP_OWNED_MEMORY_BUDGET_MB: u64 = 4_096;

const DEFAULT_SUBAGENT_MODELS: &[&str] = &["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];
const SUBAGENT_MODELS_VERSION: u64 = 5;
const PROVIDER_DEFAULT_MODELS_VERSION: u64 = 1;
const HELPER_MODEL_DEFAULTS_VERSION: u64 = 1;
const MULTI_AGENT_SURFACE_ADVISORY_VERSION: u64 = 1;

const ABSENCE_IS_MEANINGFUL_PINS: &[&str] = &[
    "subagentModelsVersion",
    "providerDefaultModelsVersion",
    "helperModelDefaultsVersion",
    "multiAgentMode",
    "multiAgentSurfaceAdvisoryVersion",
];

#[derive(Debug, Clone, PartialEq)]
pub struct NewerConfigVersion {
    pub field: String,
    pub found: f64,
    pub supported: u64,
}

impl NewerConfigVersion {
    pub fn reason(&self) -> String {
        format!(
            "written by newer version: {} is {}, and this OpenCodex supports up to {}",
            self.field,
            format_version_number(self.found),
            self.supported
        )
    }

    pub fn message(&self, file_label: &str) -> String {
        format!(
            "{file_label} was {}. The file was not changed. Update OpenCodex to use it.",
            self.reason()
        )
    }
}

fn format_version_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() <= (i64::MAX as f64) {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

#[derive(Debug)]
pub enum ConfigReadError {
    Io(io::Error),
    InvalidJson(JsonError),
    NotAnObject,
    NewerVersion(NewerConfigVersion),
}

impl fmt::Display for ConfigReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "failed to read config file: {err}"),
            Self::InvalidJson(err) => write!(f, "invalid config JSON: {err}"),
            Self::NotAnObject => write!(f, "config root must be a JSON object"),
            Self::NewerVersion(newer) => write!(f, "{}", newer.message(CONFIG_FILENAME)),
        }
    }
}

impl std::error::Error for ConfigReadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::InvalidJson(err) => Some(err),
            Self::NotAnObject | Self::NewerVersion(_) => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ConfigDocument {
    doc: JsonDoc,
    had_bom: bool,
    raw_sha256: Option<String>,
    source_path: Option<PathBuf>,
}

impl ConfigDocument {
    pub fn from_doc(doc: JsonDoc) -> Self {
        Self {
            doc,
            had_bom: false,
            raw_sha256: None,
            source_path: None,
        }
    }

    pub fn doc(&self) -> &JsonDoc {
        &self.doc
    }

    pub fn doc_mut(&mut self) -> &mut JsonDoc {
        &mut self.doc
    }

    pub fn into_doc(self) -> JsonDoc {
        self.doc
    }

    pub fn had_bom(&self) -> bool {
        self.had_bom
    }

    pub fn raw_sha256(&self) -> Option<&str> {
        self.raw_sha256.as_deref()
    }

    pub fn source_path(&self) -> Option<&Path> {
        self.source_path.as_deref()
    }

    pub fn with_source_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.source_path = Some(path.into());
        self
    }

    pub fn to_pretty_json(&self) -> String {
        format!("{}\n", self.doc.to_json_string_pretty("  "))
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub fn check_newer_version(doc: &JsonDoc) -> Option<NewerConfigVersion> {
    let root = doc.root().as_object()?;
    let found = root.get("openaiProviderTierVersion")?.as_f64()?;
    if found.is_finite() && found > OPENAI_PROVIDER_TIER_VERSION as f64 {
        return Some(NewerConfigVersion {
            field: "openaiProviderTierVersion".to_owned(),
            found,
            supported: OPENAI_PROVIDER_TIER_VERSION,
        });
    }
    None
}

pub fn parse_config_bytes(bytes: &[u8]) -> Result<ConfigDocument, ConfigReadError> {
    let digest = sha256_hex(bytes);
    let text = std::str::from_utf8(bytes).map_err(|err| {
        ConfigReadError::InvalidJson(JsonError::InvalidUtf8 {
            offset: err.valid_up_to(),
        })
    })?;
    let (stripped, had_bom) = match text.strip_prefix('\u{FEFF}') {
        Some(rest) => (rest, true),
        None => (text, false),
    };
    let doc = JsonDoc::parse_str(stripped).map_err(ConfigReadError::InvalidJson)?;
    if let Some(newer) = check_newer_version(&doc) {
        return Err(ConfigReadError::NewerVersion(newer));
    }
    if !doc.root().is_object() {
        return Err(ConfigReadError::NotAnObject);
    }
    Ok(ConfigDocument {
        doc,
        had_bom,
        raw_sha256: Some(digest),
        source_path: None,
    })
}

/// Pure read: never modifies the file, its mtime, permissions, or sibling files.
pub fn read_config_file(path: &Path) -> Result<Option<ConfigDocument>, ConfigReadError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(ConfigReadError::Io(err)),
    };
    let parsed = parse_config_bytes(&bytes)?.with_source_path(path);
    Ok(Some(parsed))
}

/// Mirrors `getDefaultConfig()` in `src/config/proxy-env.ts` in exact key order.
pub fn default_config_doc() -> JsonDoc {
    let mut root = JsonObject::new();
    root.set("port", JsonValue::from(u64::from(DEFAULT_PORT)));
    root.set("emptyCompletionRetry", JsonValue::from(false));
    root.set("dropCodexSafetyBuffering", JsonValue::from(false));
    root.set("fastRows", JsonValue::from(true));
    root.set(
        "managementUsageMaxReadBytes",
        JsonValue::from(DEFAULT_MANAGEMENT_USAGE_MAX_READ_BYTES),
    );
    root.set(
        "appOwnedMemoryBudgetMb",
        JsonValue::from(DEFAULT_APP_OWNED_MEMORY_BUDGET_MB),
    );
    root.set(
        "openaiProviderTierVersion",
        JsonValue::from(OPENAI_PROVIDER_TIER_VERSION),
    );

    let mut openai = JsonObject::new();
    openai.set("adapter", JsonValue::from("openai-responses"));
    openai.set(
        "baseUrl",
        JsonValue::from("https://chatgpt.com/backend-api/codex"),
    );
    openai.set("authMode", JsonValue::from("forward"));
    openai.set("codexAccountMode", JsonValue::from("pool"));

    let mut providers = JsonObject::new();
    providers.set("openai", JsonValue::Object(openai));
    root.set("providers", JsonValue::Object(providers));

    root.set("defaultProvider", JsonValue::from("openai"));
    root.set(
        "subagentModels",
        JsonValue::Array(
            DEFAULT_SUBAGENT_MODELS
                .iter()
                .map(|model| JsonValue::from(*model))
                .collect(),
        ),
    );
    root.set(
        "subagentModelsVersion",
        JsonValue::from(SUBAGENT_MODELS_VERSION),
    );
    root.set(
        "providerDefaultModelsVersion",
        JsonValue::from(PROVIDER_DEFAULT_MODELS_VERSION),
    );
    root.set(
        "helperModelDefaultsVersion",
        JsonValue::from(HELPER_MODEL_DEFAULTS_VERSION),
    );
    root.set("multiAgentMode", JsonValue::from("v1"));
    root.set(
        "multiAgentSurfaceAdvisoryVersion",
        JsonValue::from(MULTI_AGENT_SURFACE_ADVISORY_VERSION),
    );
    root.set("multiAgentGuidanceEnabled", JsonValue::from(true));
    root.set("websockets", JsonValue::from(false));
    root.set("codexAutoStart", JsonValue::from(true));
    root.set("codexShimAutoRestore", JsonValue::from(true));

    JsonDoc::from_value(JsonValue::Object(root))
}

/// Mirrors `mergeConfigDefaults()` in `src/config/diagnostics.ts`.
pub fn merge_config_defaults(raw: &JsonDoc) -> JsonDoc {
    let Some(raw_obj) = raw.root().as_object() else {
        return raw.clone();
    };
    let mut merged = default_config_doc();
    let Some(merged_obj) = merged.root_mut().as_object_mut() else {
        return raw.clone();
    };

    let default_providers = merged_obj
        .get("providers")
        .and_then(JsonValue::as_object)
        .cloned();

    for (key, value) in raw_obj.iter() {
        merged_obj.set(key.into_owned(), value.clone());
    }

    for &pin in ABSENCE_IS_MEANINGFUL_PINS {
        if !raw_obj.contains_key(pin) {
            merged_obj.remove(pin);
        }
    }

    if let (Some(raw_providers), Some(mut combined_providers)) = (
        raw_obj.get("providers").and_then(JsonValue::as_object),
        default_providers,
    ) {
        for (provider_name, provider_val) in raw_providers.iter() {
            combined_providers.set(provider_name.into_owned(), provider_val.clone());
        }
        merged_obj.set("providers", JsonValue::Object(combined_providers));
    }

    merged
}

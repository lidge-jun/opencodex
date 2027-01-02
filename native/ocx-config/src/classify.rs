use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::Path;

use ocx_wire::{JsonDoc, JsonError, JsonValue};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FieldScope {
    Root,
    Provider,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FieldStatus {
    Supported,
    Fallback,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigFieldEntry {
    pub field: String,
    pub scope: FieldScope,
    pub schema_file: String,
    pub status: FieldStatus,
    pub degrade_rule: String,
    pub blocking_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentClassification {
    pub supported: Vec<String>,
    pub fallback: Vec<String>,
    pub blocked: Vec<(String, String)>,
    pub unknown: Vec<String>,
}

#[derive(Debug)]
pub enum ClassifyError {
    Io(std::io::Error),
    Json(JsonError),
    InvalidLedger(String),
}

impl fmt::Display for ClassifyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "failed to read config-fields ledger: {err}"),
            Self::Json(err) => write!(f, "invalid config-fields ledger JSON: {err}"),
            Self::InvalidLedger(msg) => write!(f, "invalid config-fields ledger: {msg}"),
        }
    }
}

impl std::error::Error for ClassifyError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigFieldsLedger {
    root_fields: BTreeMap<String, ConfigFieldEntry>,
    provider_fields: BTreeMap<String, ConfigFieldEntry>,
}

impl ConfigFieldsLedger {
    pub fn load_from_path(path: &Path) -> Result<Self, ClassifyError> {
        let raw = fs::read_to_string(path).map_err(ClassifyError::Io)?;
        Self::parse_str(&raw)
    }

    pub fn parse_str(raw: &str) -> Result<Self, ClassifyError> {
        let doc = JsonDoc::parse_str(raw).map_err(ClassifyError::Json)?;
        let root = doc
            .root()
            .as_object()
            .ok_or_else(|| ClassifyError::InvalidLedger("root must be an object".to_owned()))?;

        let version = root
            .get("schemaVersion")
            .and_then(JsonValue::as_f64)
            .ok_or_else(|| ClassifyError::InvalidLedger("missing schemaVersion".to_owned()))?;
        if version != 1.0 {
            return Err(ClassifyError::InvalidLedger(format!(
                "unsupported schemaVersion: {version}"
            )));
        }

        let items = root
            .get("fields")
            .and_then(JsonValue::as_array)
            .ok_or_else(|| ClassifyError::InvalidLedger("fields must be an array".to_owned()))?;

        let mut root_fields = BTreeMap::new();
        let mut provider_fields = BTreeMap::new();
        let mut supported_count = 0usize;
        let mut fallback_count = 0usize;
        let mut blocked_count = 0usize;

        for (idx, item) in items.iter().enumerate() {
            let entry = parse_entry(item, idx)?;
            match entry.status {
                FieldStatus::Supported => supported_count += 1,
                FieldStatus::Fallback => fallback_count += 1,
                FieldStatus::Blocked => blocked_count += 1,
            }
            match entry.scope {
                FieldScope::Root => {
                    if root_fields.insert(entry.field.clone(), entry).is_some() {
                        return Err(ClassifyError::InvalidLedger(format!(
                            "duplicate root field at index {idx}"
                        )));
                    }
                }
                FieldScope::Provider => {
                    let key = entry
                        .field
                        .strip_prefix("providers.*.")
                        .ok_or_else(|| {
                            ClassifyError::InvalidLedger(format!(
                                "provider field '{}' must start with 'providers.*.'",
                                entry.field
                            ))
                        })?
                        .to_owned();
                    if provider_fields.insert(key, entry).is_some() {
                        return Err(ClassifyError::InvalidLedger(format!(
                            "duplicate provider field at index {idx}"
                        )));
                    }
                }
            }
        }

        if let Some(counts) = root.get("counts").and_then(JsonValue::as_object) {
            let check = |name: &str, actual: usize| -> Result<(), ClassifyError> {
                let declared = counts
                    .get(name)
                    .and_then(JsonValue::as_f64)
                    .ok_or_else(|| {
                        ClassifyError::InvalidLedger(format!("counts.{name} missing"))
                    })?;
                if declared != actual as f64 {
                    return Err(ClassifyError::InvalidLedger(format!(
                        "counts.{name} mismatch: declared {declared}, actual {actual}"
                    )));
                }
                Ok(())
            };
            check("total", root_fields.len() + provider_fields.len())?;
            check("root", root_fields.len())?;
            check("provider", provider_fields.len())?;
            check("supported", supported_count)?;
            check("fallback", fallback_count)?;
            check("blocked", blocked_count)?;
        }

        Ok(Self {
            root_fields,
            provider_fields,
        })
    }

    pub fn len(&self) -> usize {
        self.root_fields.len() + self.provider_fields.len()
    }

    pub fn is_empty(&self) -> bool {
        self.root_fields.is_empty() && self.provider_fields.is_empty()
    }

    pub fn get_root(&self, field: &str) -> Option<&ConfigFieldEntry> {
        self.root_fields.get(field)
    }

    pub fn get_provider(&self, field: &str) -> Option<&ConfigFieldEntry> {
        self.provider_fields.get(field)
    }

    pub fn classify_document(&self, doc: &JsonDoc) -> DocumentClassification {
        let mut out = DocumentClassification {
            supported: Vec::new(),
            fallback: Vec::new(),
            blocked: Vec::new(),
            unknown: Vec::new(),
        };
        let Some(root) = doc.root().as_object() else {
            return out;
        };

        for (key, _) in root.iter() {
            let Some(field) = key.as_str() else {
                continue;
            };
            match self.root_fields.get(field) {
                Some(entry) => record_classification(&mut out, field.to_owned(), entry),
                None => out.unknown.push(field.to_owned()),
            }
        }

        if let Some(providers) = root.get("providers").and_then(JsonValue::as_object) {
            for (prov_name, prov_val) in providers.iter() {
                let (Some(name_str), Some(prov_obj)) = (prov_name.as_str(), prov_val.as_object())
                else {
                    continue;
                };
                for (pkey, _) in prov_obj.iter() {
                    let Some(field) = pkey.as_str() else {
                        continue;
                    };
                    let qualified = format!("providers.{name_str}.{field}");
                    match self.provider_fields.get(field) {
                        Some(entry) => record_classification(&mut out, qualified, entry),
                        None => out.unknown.push(qualified),
                    }
                }
            }
        }

        out
    }
}

fn record_classification(out: &mut DocumentClassification, path: String, entry: &ConfigFieldEntry) {
    match entry.status {
        FieldStatus::Supported => out.supported.push(path),
        FieldStatus::Fallback => out.fallback.push(path),
        FieldStatus::Blocked => {
            let reason = entry.blocking_reason.clone().unwrap_or_default();
            out.blocked.push((path, reason));
        }
    }
}

fn parse_entry(value: &JsonValue, idx: usize) -> Result<ConfigFieldEntry, ClassifyError> {
    let obj = value
        .as_object()
        .ok_or_else(|| ClassifyError::InvalidLedger(format!("fields[{idx}] must be an object")))?;

    let req_str = |key: &str| -> Result<String, ClassifyError> {
        obj.get(key)
            .and_then(JsonValue::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| {
                ClassifyError::InvalidLedger(format!(
                    "fields[{idx}].{key} must be non-empty string"
                ))
            })
    };

    let field = req_str("field")?;
    let scope = match req_str("scope")?.as_str() {
        "root" => FieldScope::Root,
        "provider" => FieldScope::Provider,
        other => {
            return Err(ClassifyError::InvalidLedger(format!(
                "fields[{idx}].scope invalid: {other}"
            )));
        }
    };
    let schema_file = req_str("schemaFile")?;
    let status = match req_str("status")?.as_str() {
        "supported" => FieldStatus::Supported,
        "fallback" => FieldStatus::Fallback,
        "blocked" => FieldStatus::Blocked,
        other => {
            return Err(ClassifyError::InvalidLedger(format!(
                "fields[{idx}].status invalid: {other}"
            )));
        }
    };
    let degrade_rule = req_str("degradeRule")?;
    let blocking_reason = obj
        .get("blockingReason")
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned);

    match (status, &blocking_reason) {
        (FieldStatus::Blocked, Some(reason)) if !reason.trim().is_empty() => {}
        (FieldStatus::Blocked, _) => {
            return Err(ClassifyError::InvalidLedger(format!(
                "blocked field '{field}' requires non-empty blockingReason"
            )));
        }
        (_, Some(_)) => {
            return Err(ClassifyError::InvalidLedger(format!(
                "non-blocked field '{field}' must not set blockingReason"
            )));
        }
        (_, None) => {}
    }

    Ok(ConfigFieldEntry {
        field,
        scope,
        schema_file,
        status,
        degrade_rule,
        blocking_reason,
    })
}

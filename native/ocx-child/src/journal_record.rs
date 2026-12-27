//! codex-journal.json: what detach needs to restore the Codex home.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::injected_ledger::ChildInjectedLedger;
use crate::persisted::UnknownFields;
use crate::platform::{DirectoryIdentity, reject_symlink, write_private_atomic};

pub const CHILD_JOURNAL_SCHEMA: &str = "ocx.child.journal/1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildJournalV1 {
    pub schema: String,
    pub link_id: String,
    pub api_key_id: String,
    pub opencodex_home: String,
    pub codex_home: String,
    #[serde(default)]
    pub opencodex_home_identity: Option<DirectoryIdentity>,
    #[serde(default)]
    pub codex_home_identity: Option<DirectoryIdentity>,
    pub catalog_path: String,
    pub pre_attach_config_existed: bool,
    pub pre_attach_config_bytes_b64: Option<String>,
    pub pre_attach_config_sha256: Option<String>,
    pub first_injected_config_sha256: String,
    pub latest_injected_config_sha256: String,
    #[serde(default)]
    pub previous_injected_config_sha256: Option<String>,
    pub untouched_by_external_writer: bool,
    pub pre_attach_catalog_existed: bool,
    pub pre_attach_catalog_bytes_b64: Option<String>,
    pub latest_catalog_sha256: String,
    #[serde(default)]
    pub previous_catalog_sha256: Option<String>,
    pub pre_attach_models_cache_existed: bool,
    pub pre_attach_models_cache_bytes_b64: Option<String>,
    pub latest_models_cache_sha256: Option<String>,
    #[serde(default)]
    pub previous_models_cache_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retained_external_cache_entries: bool,
    pub ledger: ChildInjectedLedger,
    #[serde(flatten)]
    pub unknown: UnknownFields,
}

/// The one field every version of the journal has, read before the rest so a journal of another
/// version is reported as that and never as corrupt.
#[derive(Deserialize)]
struct JournalSchema {
    schema: String,
}

pub fn read_journal(path: &Path) -> Result<Option<ChildJournalV1>, String> {
    reject_symlink(path)?;
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed reading journal {}: {e}", path.display())),
    };
    let corrupt = |e: serde_json::Error| format!("corrupt child journal: {e}");
    let JournalSchema { schema } = serde_json::from_slice(&bytes).map_err(corrupt)?;
    if schema != CHILD_JOURNAL_SCHEMA {
        return Err(format!("unsupported journal schema: {schema}"));
    }
    serde_json::from_slice(&bytes).map(Some).map_err(corrupt)
}

pub(crate) fn encode_journal(journal: &ChildJournalV1) -> Result<Vec<u8>, String> {
    let mut bytes = serde_json::to_vec_pretty(journal)
        .map_err(|e| format!("failed serializing journal: {e}"))?;
    bytes.push(b'\n');
    Ok(bytes)
}

pub fn write_journal(path: &Path, journal: &ChildJournalV1) -> Result<(), String> {
    write_private_atomic(path, &encode_journal(journal)?)
}

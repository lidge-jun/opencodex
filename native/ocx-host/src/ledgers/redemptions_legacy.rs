use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ledgers::format_guard::{ForwardFormatError, parse_json_store_guarded};
use crate::ledgers::fs_io::{PrivateIoError, read_private_utf8, sha256_hex, write_private_atomic};

pub const MAX_LEGACY_LEDGER_BYTES: u64 = 16 * 1024 * 1024;
pub const CODEX_AUTO_REDEEM_FILENAME: &str = "reset-credit-auto-redeem.json";
pub const GROK_COUPON_LEDGER_FILENAME: &str = "grok-reset-coupon-ledger.json";
pub const ANTHROPIC_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const GROK_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const CODEX_AUTO_REDEEM_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Codes that never prove a definitive Grok coupon outcome (`src/grok/reset-coupon-ledger.ts`).
pub const UNRESOLVED_GROK_COUPON_CODES: &[&str] = &[
    "redeem_failed",
    "attempt_unresolved",
    "attempt_in_progress",
    "attempt_reconcile_failed",
    "operation_state_changed",
    "attempt_mark_failed",
    "operation_token_mismatch",
    "ledger_unavailable",
    "capacity",
];

#[derive(Debug)]
pub enum LegacyLedgerError {
    ForwardFormat(ForwardFormatError),
    Corrupt(String),
    Io(PrivateIoError),
}

impl std::fmt::Display for LegacyLedgerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ForwardFormat(err) => write!(f, "{err}"),
            Self::Corrupt(msg) => write!(f, "corrupt redemption ledger: {msg}"),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for LegacyLedgerError {}

impl From<ForwardFormatError> for LegacyLedgerError {
    fn from(err: ForwardFormatError) -> Self {
        Self::ForwardFormat(err)
    }
}

impl From<PrivateIoError> for LegacyLedgerError {
    fn from(err: PrivateIoError) -> Self {
        Self::Io(err)
    }
}

pub fn hash_codex_auto_redeem_account_key(account_id: &str) -> String {
    sha256_hex(account_id.as_bytes())[..12].to_owned()
}

pub fn codex_recovery_account_key(account_id: &str) -> String {
    sha256_hex(format!("codex-reset-credit-operation\0{account_id}").as_bytes())
}

pub fn anthropic_org_digest(organization_uuid: &str) -> String {
    let lower = organization_uuid.to_lowercase();
    sha256_hex(format!("opencodex-anthropic-reset-org\0{lower}").as_bytes())
}

pub fn is_valid_anthropic_instance_id(instance: &str) -> bool {
    matches!(instance, "anthropic" | "anthropic2")
}

pub fn anthropic_journal_path(
    home_dir: &Path,
    instance: &str,
) -> Result<PathBuf, LegacyLedgerError> {
    if !is_valid_anthropic_instance_id(instance) {
        return Err(LegacyLedgerError::Corrupt(format!(
            "invalid anthropic instance id '{instance}'"
        )));
    }
    Ok(home_dir.join(format!("{instance}-reset-grant-ledger.json")))
}

pub fn is_unresolved_grok_code(code: &str) -> bool {
    UNRESOLVED_GROK_COUPON_CODES.contains(&code)
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodexAutoRedeemState {
    Dispatched,
    Settled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexAutoRedeemEntry {
    pub account_key: String,
    pub granted_at: String,
    pub expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit_id: Option<String>,
    pub redeem_request_id: String,
    pub state: CodexAutoRedeemState,
    pub updated_at: i64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexAutoRedeemJournal {
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_reader: Option<u64>,
    pub entries: Vec<CodexAutoRedeemEntry>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for CodexAutoRedeemJournal {
    fn default() -> Self {
        Self {
            version: 1,
            min_reader: None,
            entries: Vec::new(),
            extra: BTreeMap::new(),
        }
    }
}

pub fn read_codex_auto_redeem_journal(
    path: &Path,
) -> Result<CodexAutoRedeemJournal, LegacyLedgerError> {
    let Some(raw) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? else {
        return Ok(CodexAutoRedeemJournal::default());
    };
    let parsed =
        parse_json_store_guarded("codex-reset-credit-journal", &raw, 1)?.ok_or_else(|| {
            LegacyLedgerError::Corrupt("invalid JSON in codex auto-redeem journal".to_owned())
        })?;
    let version = parsed
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| LegacyLedgerError::Corrupt("missing or invalid version".to_owned()))?;
    if version != 1 {
        return Err(LegacyLedgerError::Corrupt(format!(
            "unsupported codex auto-redeem journal version {version}"
        )));
    }
    let journal: CodexAutoRedeemJournal = serde_json::from_value(parsed)
        .map_err(|err| LegacyLedgerError::Corrupt(format!("codex auto-redeem schema: {err}")))?;
    for entry in &journal.entries {
        if entry.account_key.is_empty() || entry.redeem_request_id.is_empty() {
            return Err(LegacyLedgerError::Corrupt(
                "codex auto-redeem entry missing identity".to_owned(),
            ));
        }
    }
    Ok(journal)
}

pub fn write_codex_auto_redeem_journal(
    path: &Path,
    journal: &CodexAutoRedeemJournal,
    now_ms: i64,
) -> Result<(), LegacyLedgerError> {
    if let Some(existing) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? {
        let _ = parse_json_store_guarded("codex-reset-credit-journal", &existing, 1)?;
    }
    let cutoff = now_ms - CODEX_AUTO_REDEEM_RETENTION_MS;
    let mut filtered = journal.clone();
    filtered.version = 1;
    filtered
        .entries
        .retain(|entry| entry.state != CodexAutoRedeemState::Settled || entry.updated_at > cutoff);
    let payload = serde_json::to_string_pretty(&filtered)
        .map_err(|err| LegacyLedgerError::Corrupt(err.to_string()))?;
    write_private_atomic(path, payload.as_bytes())?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AnthropicResetStatus {
    Open,
    Settled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnthropicOperationRecord {
    pub account_id: String,
    pub grant_id: String,
    pub org_digest: String,
    pub status: AnthropicResetStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub resets_left: Option<Option<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleared: Option<Vec<String>>,
    pub attempts: u64,
    pub lease_until: i64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnthropicResetJournal {
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_reader: Option<u64>,
    pub operations: BTreeMap<String, AnthropicOperationRecord>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for AnthropicResetJournal {
    fn default() -> Self {
        Self {
            version: 1,
            min_reader: None,
            operations: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }
}

pub fn read_anthropic_reset_journal(
    path: &Path,
) -> Result<AnthropicResetJournal, LegacyLedgerError> {
    let Some(raw) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? else {
        return Ok(AnthropicResetJournal::default());
    };
    let parsed =
        parse_json_store_guarded("anthropic-reset-grant-ledger", &raw, 1)?.ok_or_else(|| {
            LegacyLedgerError::Corrupt("invalid JSON in anthropic reset journal".to_owned())
        })?;
    let version = parsed
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| LegacyLedgerError::Corrupt("missing or invalid version".to_owned()))?;
    if version != 1 {
        return Err(LegacyLedgerError::Corrupt(format!(
            "unsupported anthropic reset journal version {version}"
        )));
    }
    let journal: AnthropicResetJournal = serde_json::from_value(parsed)
        .map_err(|err| LegacyLedgerError::Corrupt(format!("anthropic reset schema: {err}")))?;
    Ok(journal)
}

pub fn write_anthropic_reset_journal(
    path: &Path,
    journal: &AnthropicResetJournal,
    now_ms: i64,
) -> Result<(), LegacyLedgerError> {
    if let Some(existing) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? {
        let _ = parse_json_store_guarded("anthropic-reset-grant-ledger", &existing, 1)?;
    }
    let cutoff = now_ms - ANTHROPIC_RETENTION_MS;
    let mut filtered = journal.clone();
    filtered.version = 1;
    filtered
        .operations
        .retain(|_, record| record.updated_at > cutoff);
    let payload = serde_json::to_string_pretty(&filtered)
        .map_err(|err| LegacyLedgerError::Corrupt(err.to_string()))?;
    write_private_atomic(path, payload.as_bytes())?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GrokCouponStatus {
    Open,
    Attempted,
    Settled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokCouponOperationRecord {
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_id: Option<String>,
    pub status: GrokCouponStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_validity_end: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokCouponLedger {
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_reader: Option<u64>,
    pub operations: BTreeMap<String, GrokCouponOperationRecord>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for GrokCouponLedger {
    fn default() -> Self {
        Self {
            version: 2,
            min_reader: None,
            operations: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }
}

/// Apply Grok v1 legacy conversion before merge (`src/grok/reset-coupon-ledger.ts:75-86`):
/// v1 `open` and v1 `failed` with `code == "redeem_failed"` may already have dispatched,
/// so they quarantine to `attempted` with `code` cleared; v1 `attempted` clears `code`.
pub fn normalize_grok_ledger_v1_to_v2(
    ledger: &mut GrokCouponLedger,
) -> Result<(), LegacyLedgerError> {
    if ledger.version == 1 {
        for op in ledger.operations.values_mut() {
            if op.status == GrokCouponStatus::Open
                || (op.status == GrokCouponStatus::Failed
                    && op.code.as_deref() == Some("redeem_failed"))
            {
                op.status = GrokCouponStatus::Attempted;
                op.code = None;
            }
            if op.status == GrokCouponStatus::Attempted {
                op.code = None;
            }
        }
        ledger.version = 2;
    } else if ledger.version != 2 {
        return Err(LegacyLedgerError::Corrupt(format!(
            "unsupported grok coupon ledger version {}",
            ledger.version
        )));
    }
    for (op_id, op) in &ledger.operations {
        if op.account_id.is_empty() {
            return Err(LegacyLedgerError::Corrupt(format!(
                "grok operation {op_id} missing accountId"
            )));
        }
        if matches!(
            op.status,
            GrokCouponStatus::Open | GrokCouponStatus::Attempted
        ) && op.code.is_some()
        {
            return Err(LegacyLedgerError::Corrupt(format!(
                "grok non-terminal operation {op_id} unexpectedly carries outcome code"
            )));
        }
    }
    Ok(())
}

pub fn read_grok_coupon_ledger(path: &Path) -> Result<GrokCouponLedger, LegacyLedgerError> {
    let Some(raw) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? else {
        return Ok(GrokCouponLedger::default());
    };
    let parsed =
        parse_json_store_guarded("grok-reset-coupon-ledger", &raw, 2)?.ok_or_else(|| {
            LegacyLedgerError::Corrupt("invalid JSON in grok coupon ledger".to_owned())
        })?;
    let version = parsed
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| LegacyLedgerError::Corrupt("missing or invalid version".to_owned()))?;
    if version != 1 && version != 2 {
        return Err(LegacyLedgerError::Corrupt(format!(
            "unsupported grok coupon ledger version {version}"
        )));
    }
    let mut ledger: GrokCouponLedger = serde_json::from_value(parsed)
        .map_err(|err| LegacyLedgerError::Corrupt(format!("grok coupon schema: {err}")))?;
    normalize_grok_ledger_v1_to_v2(&mut ledger)?;
    Ok(ledger)
}

pub fn write_grok_coupon_ledger(
    path: &Path,
    ledger: &GrokCouponLedger,
    now_ms: i64,
) -> Result<(), LegacyLedgerError> {
    if let Some(existing) = read_private_utf8(path, MAX_LEGACY_LEDGER_BYTES)? {
        let _ = parse_json_store_guarded("grok-reset-coupon-ledger", &existing, 2)?;
    }
    let cutoff = now_ms - GROK_RETENTION_MS;
    let mut filtered = ledger.clone();
    filtered.version = 2;
    filtered.operations.retain(|_, op| op.updated_at > cutoff);
    let payload = serde_json::to_string_pretty(&filtered)
        .map_err(|err| LegacyLedgerError::Corrupt(err.to_string()))?;
    write_private_atomic(path, payload.as_bytes())?;
    Ok(())
}

use crate::error::CredentialError;
use crate::fs_atomic::{
    PathPresence, atomic_write_0600_durable, harden_file_0600, inspect_private_file,
};
use crate::hash::{credential_grant, refresh_grant_fingerprint};
use crate::lock::{DEFAULT_STORE_LOCK_TIMEOUT, acquire_store_lock};
use crate::ownership::{OwnershipClaim, hold_shared_ownership};
use crate::redaction::REDACTED_LITERAL;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const CODEX_ACCOUNTS_FILENAME: &str = "codex-accounts.json";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexAccountCredentials {
    #[serde(rename = "accessToken")]
    pub access_token: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: i64,
    #[serde(rename = "chatgptAccountId")]
    pub chatgpt_account_id: String,
    #[serde(rename = "sourceAuthPath", skip_serializing_if = "Option::is_none")]
    pub source_auth_path: Option<String>,
    #[serde(rename = "sourceSubject", skip_serializing_if = "Option::is_none")]
    pub source_subject: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl fmt::Debug for CodexAccountCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CodexAccountCredentials")
            .field("access_token", &REDACTED_LITERAL)
            .field("refresh_token", &REDACTED_LITERAL)
            .field("expires_at", &self.expires_at)
            .field("chatgpt_account_id", &self.chatgpt_account_id)
            .field("source_auth_path", &self.source_auth_path)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexAccountRecord {
    pub id: String,
    pub generation: u64,
    pub credential: Option<CodexAccountCredentials>,
    pub deleted_at: Option<i64>,
    pub refresh_grant_fingerprint: Option<String>,
    pub needs_reauth: bool,
}

#[derive(Clone)]
pub struct CodexStoreSnapshot {
    pub raw: Map<String, Value>,
    pub records: BTreeMap<String, CodexAccountRecord>,
}

impl fmt::Debug for CodexStoreSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw_keys: Vec<&str> = self.raw.keys().map(String::as_str).collect();
        f.debug_struct("CodexStoreSnapshot")
            .field("records", &self.records)
            .field("raw_keys", &raw_keys)
            .finish()
    }
}

impl CodexStoreSnapshot {
    pub fn live_record(&self, account_id: &str) -> Option<&CodexAccountRecord> {
        let record = self.records.get(account_id)?;
        if record.deleted_at.is_some() || record.credential.is_none() {
            return None;
        }
        Some(record)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexCasOutcome {
    Applied { new_generation: u64 },
    AlreadyApplied { generation: u64 },
    AccountMissing,
    SkippedLinkedAccount,
    GenerationMismatch { current_generation: u64 },
}

pub fn codex_accounts_path(home: &Path) -> PathBuf {
    home.join(CODEX_ACCOUNTS_FILENAME)
}

fn parse_i64_field(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    value.as_f64().and_then(|f| {
        if f.is_finite() && f.fract() == 0.0 {
            Some(f as i64)
        } else {
            None
        }
    })
}

fn parse_u64_field(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return Some(n);
    }
    value.as_f64().and_then(|f| {
        if f.is_finite() && f.fract() == 0.0 && f >= 0.0 {
            Some(f as u64)
        } else {
            None
        }
    })
}

fn parse_codex_credential(value: &Value) -> Option<CodexAccountCredentials> {
    let obj = value.as_object()?;
    let access_token = obj.get("accessToken")?.as_str()?.to_owned();
    let refresh_token = obj.get("refreshToken")?.as_str()?.to_owned();
    let expires_at = parse_i64_field(obj.get("expiresAt")?)?;
    let chatgpt_account_id = obj
        .get("chatgptAccountId")?
        .as_str()
        .filter(|s| !s.trim().is_empty())?
        .to_owned();
    let source_auth_path = obj
        .get("sourceAuthPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let source_subject = obj
        .get("sourceSubject")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut extra = Map::new();
    for (k, v) in obj {
        if !matches!(
            k.as_str(),
            "accessToken"
                | "refreshToken"
                | "expiresAt"
                | "chatgptAccountId"
                | "sourceAuthPath"
                | "sourceSubject"
        ) {
            extra.insert(k.clone(), v.clone());
        }
    }
    Some(CodexAccountCredentials {
        access_token,
        refresh_token,
        expires_at,
        chatgpt_account_id,
        source_auth_path,
        source_subject,
        extra,
    })
}

fn parse_codex_record(id: &str, value: &Value) -> Option<CodexAccountRecord> {
    let obj = value.as_object()?;
    if let Some(generation) = obj.get("generation").and_then(parse_u64_field) {
        let deleted_at = obj.get("deletedAt").and_then(parse_i64_field);
        let credential = obj.get("credential").and_then(parse_codex_credential);
        if credential.is_none() && deleted_at.is_none() {
            return None;
        }
        let refresh_grant_fingerprint = obj
            .get("refreshGrantFingerprint")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                credential
                    .as_ref()
                    .filter(|c| c.source_auth_path.is_none())
                    .map(|c| refresh_grant_fingerprint(&c.refresh_token))
            });
        let terminal_validation = obj.get("lastCodexValidationStatus").and_then(Value::as_str)
            == Some("failed")
            && obj
                .get("lastCodexValidationTerminal")
                .and_then(Value::as_bool)
                == Some(true);
        let failed_same_grant = obj
            .get("refreshGrantFailedFingerprint")
            .and_then(Value::as_str)
            .is_some_and(|fp| refresh_grant_fingerprint.as_deref() == Some(fp));
        return Some(CodexAccountRecord {
            id: id.to_owned(),
            generation,
            credential,
            deleted_at,
            refresh_grant_fingerprint,
            needs_reauth: terminal_validation || failed_same_grant,
        });
    }

    let credential = parse_codex_credential(value)?;
    let fp = if credential.source_auth_path.is_none() {
        Some(refresh_grant_fingerprint(&credential.refresh_token))
    } else {
        None
    };
    Some(CodexAccountRecord {
        id: id.to_owned(),
        generation: 0,
        credential: Some(credential),
        deleted_at: None,
        refresh_grant_fingerprint: fp,
        needs_reauth: false,
    })
}

pub fn read_codex_accounts(home: &Path) -> Result<CodexStoreSnapshot, CredentialError> {
    let path = codex_accounts_path(home);
    match inspect_private_file(&path) {
        Ok(PathPresence::Absent) => {
            return Ok(CodexStoreSnapshot {
                raw: Map::new(),
                records: BTreeMap::new(),
            });
        }
        Ok(PathPresence::RegularFile) => {}
        Err(err) => {
            return Err(CredentialError::StoreUnreadable {
                path: path.display().to_string(),
                message: err.to_string(),
            });
        }
    }
    let _ = harden_file_0600(&path);
    let raw_bytes = fs::read(&path).map_err(|err| CredentialError::StoreUnreadable {
        path: path.display().to_string(),
        message: err.to_string(),
    })?;
    let text = std::str::from_utf8(&raw_bytes).map_err(|err| CredentialError::StoreUnreadable {
        path: path.display().to_string(),
        message: format!("invalid utf-8: {err}"),
    })?;
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(text);
    let parsed: Value =
        serde_json::from_str(stripped).map_err(|err| CredentialError::StoreUnreadable {
            path: path.display().to_string(),
            message: format!("invalid json: {err}"),
        })?;
    let Some(root) = parsed.as_object() else {
        return Err(CredentialError::StoreUnreadable {
            path: path.display().to_string(),
            message: "root JSON value is not an object".to_owned(),
        });
    };

    let mut records = BTreeMap::new();
    for (id, val) in root {
        if let Some(record) = parse_codex_record(id, val) {
            records.insert(id.clone(), record);
        }
    }

    Ok(CodexStoreSnapshot {
        raw: root.clone(),
        records,
    })
}

pub fn write_codex_accounts_atomic(
    home: &Path,
    raw: &Map<String, Value>,
) -> Result<(), CredentialError> {
    let path = codex_accounts_path(home);
    let mut rendered =
        serde_json::to_string_pretty(&Value::Object(raw.clone())).map_err(|err| {
            CredentialError::Io(format!("serialize {CODEX_ACCOUNTS_FILENAME}: {err}"))
        })?;
    rendered.push('\n');
    atomic_write_0600_durable(&path, rendered.as_bytes())
}

pub struct CodexCasUpdate<'a> {
    pub account_id: &'a str,
    pub expected_generation: u64,
    /// Optional `(issuer, base_grant)` allowing safe CAS retry if metadata generation moved
    /// while this account still holds the base refresh token.
    pub expected_base_grant: Option<(&'a str, &'a str)>,
    pub new_access_token: &'a str,
    pub new_refresh_token: &'a str,
    pub new_expires_at: i64,
    pub needs_login: bool,
    pub ownership: Option<&'a OwnershipClaim>,
}

pub fn cas_update_codex_account(
    home: &Path,
    update: &CodexCasUpdate<'_>,
) -> Result<CodexCasOutcome, CredentialError> {
    let _store_lock = acquire_store_lock(home, "codex", DEFAULT_STORE_LOCK_TIMEOUT)?;
    let mut snapshot = read_codex_accounts(home)?;
    let Some(entry_val) = snapshot.raw.get_mut(update.account_id) else {
        return Ok(CodexCasOutcome::AccountMissing);
    };
    let Some(parsed) = parse_codex_record(update.account_id, entry_val) else {
        return Ok(CodexCasOutcome::AccountMissing);
    };
    if parsed.deleted_at.is_some() {
        return Ok(CodexCasOutcome::AccountMissing);
    }
    let Some(current_cred) = parsed.credential.as_ref() else {
        return Ok(CodexCasOutcome::AccountMissing);
    };
    if current_cred.source_auth_path.is_some() {
        return Ok(CodexCasOutcome::SkippedLinkedAccount);
    }

    let already_applied = parsed.generation == update.expected_generation.saturating_add(1)
        && current_cred.refresh_token == update.new_refresh_token
        && current_cred.access_token == update.new_access_token
        && current_cred.expires_at == update.new_expires_at
        && (!update.needs_login || parsed.needs_reauth);
    if already_applied {
        return Ok(CodexCasOutcome::AlreadyApplied {
            generation: parsed.generation,
        });
    }
    let holds_base = update.expected_base_grant.is_some_and(|(issuer, base)| {
        !current_cred.refresh_token.is_empty()
            && credential_grant(issuer, &current_cred.refresh_token)
                .ok()
                .as_deref()
                == Some(base)
    });
    if parsed.generation != update.expected_generation && !holds_base {
        return Ok(CodexCasOutcome::GenerationMismatch {
            current_generation: parsed.generation,
        });
    }

    let new_generation = parsed.generation.checked_add(1).ok_or_else(|| {
        CredentialError::InvalidInput("codex account generation overflow".to_owned())
    })?;
    let new_fingerprint = refresh_grant_fingerprint(update.new_refresh_token);

    let Some(entry_obj) = entry_val.as_object_mut() else {
        return Ok(CodexCasOutcome::AccountMissing);
    };

    if entry_obj
        .get("credential")
        .and_then(Value::as_object)
        .is_some()
    {
        let cred_obj = entry_obj
            .get_mut("credential")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| CredentialError::InvalidInput("missing credential object".to_owned()))?;
        cred_obj.insert(
            "accessToken".to_owned(),
            Value::String(update.new_access_token.to_owned()),
        );
        cred_obj.insert(
            "refreshToken".to_owned(),
            Value::String(update.new_refresh_token.to_owned()),
        );
        cred_obj.insert("expiresAt".to_owned(), Value::from(update.new_expires_at));
        entry_obj.insert("generation".to_owned(), Value::from(new_generation));
        entry_obj.insert(
            "refreshGrantFingerprint".to_owned(),
            Value::String(new_fingerprint),
        );
    } else {
        let mut legacy_cred = entry_obj.clone();
        legacy_cred.insert(
            "accessToken".to_owned(),
            Value::String(update.new_access_token.to_owned()),
        );
        legacy_cred.insert(
            "refreshToken".to_owned(),
            Value::String(update.new_refresh_token.to_owned()),
        );
        legacy_cred.insert("expiresAt".to_owned(), Value::from(update.new_expires_at));
        let mut wrapped = Map::new();
        wrapped.insert("credential".to_owned(), Value::Object(legacy_cred));
        wrapped.insert("generation".to_owned(), Value::from(new_generation));
        wrapped.insert(
            "refreshGrantFingerprint".to_owned(),
            Value::String(new_fingerprint),
        );
        *entry_val = Value::Object(wrapped);
    }

    if let Some(obj) = entry_val.as_object_mut() {
        if update.needs_login {
            obj.insert(
                "lastCodexValidationStatus".to_owned(),
                Value::String("failed".to_owned()),
            );
            obj.insert("lastCodexValidationTerminal".to_owned(), Value::Bool(true));
        } else {
            obj.remove("lastCodexValidationTerminal");
            obj.remove("refreshGrantFailedFingerprint");
            obj.remove("refreshGrantFailedCode");
            obj.remove("refreshGrantFailedAt");
        }
    }

    let _ownership_guard = match update.ownership {
        Some(claim) => Some(hold_shared_ownership(home, claim)?),
        None => None,
    };
    write_codex_accounts_atomic(home, &snapshot.raw)?;
    Ok(CodexCasOutcome::Applied { new_generation })
}

pub fn mark_codex_account_needs_reauth(
    home: &Path,
    account_id: &str,
    expected_generation: u64,
    reason: &str,
    ownership: Option<&OwnershipClaim>,
) -> Result<bool, CredentialError> {
    mark_codex_account_needs_reauth_with_grant(
        home,
        account_id,
        expected_generation,
        None,
        reason,
        ownership,
    )
}

pub fn mark_codex_account_needs_reauth_with_grant(
    home: &Path,
    account_id: &str,
    expected_generation: u64,
    expected_base_grant: Option<(&str, &str)>,
    reason: &str,
    ownership: Option<&OwnershipClaim>,
) -> Result<bool, CredentialError> {
    let _store_lock = acquire_store_lock(home, "codex", DEFAULT_STORE_LOCK_TIMEOUT)?;
    let mut snapshot = read_codex_accounts(home)?;
    let Some(entry_val) = snapshot.raw.get_mut(account_id) else {
        return Ok(false);
    };
    let Some(parsed) = parse_codex_record(account_id, entry_val) else {
        return Ok(false);
    };
    let Some(cred) = parsed.credential.as_ref() else {
        return Ok(false);
    };
    if cred.source_auth_path.is_some() {
        return Ok(false);
    }
    let holds_base = expected_base_grant.is_some_and(|(issuer, base)| {
        !cred.refresh_token.is_empty()
            && credential_grant(issuer, &cred.refresh_token)
                .ok()
                .as_deref()
                == Some(base)
    });
    if parsed.deleted_at.is_some() || (parsed.generation != expected_generation && !holds_base) {
        return Ok(false);
    }
    let Some(entry_obj) = entry_val.as_object_mut() else {
        return Ok(false);
    };
    if entry_obj.get("credential").is_none() {
        let legacy_cred = entry_obj.clone();
        let mut wrapped = Map::new();
        wrapped.insert("credential".to_owned(), Value::Object(legacy_cred));
        wrapped.insert("generation".to_owned(), Value::from(parsed.generation));
        if let Some(fp) = parsed.refresh_grant_fingerprint.as_ref() {
            wrapped.insert(
                "refreshGrantFingerprint".to_owned(),
                Value::String(fp.clone()),
            );
        }
        *entry_val = Value::Object(wrapped);
    }
    let Some(entry_obj) = entry_val.as_object_mut() else {
        return Ok(false);
    };
    entry_obj.insert(
        "lastCodexValidationStatus".to_owned(),
        Value::String("failed".to_owned()),
    );
    entry_obj.insert("lastCodexValidationTerminal".to_owned(), Value::Bool(true));
    entry_obj.insert(
        "lastCodexValidationError".to_owned(),
        Value::String(reason.to_owned()),
    );
    if let Some(fp) = parsed.refresh_grant_fingerprint {
        entry_obj.insert(
            "refreshGrantFailedFingerprint".to_owned(),
            Value::String(fp),
        );
    }
    let _ownership_guard = match ownership {
        Some(claim) => Some(hold_shared_ownership(home, claim)?),
        None => None,
    };
    write_codex_accounts_atomic(home, &snapshot.raw)?;
    Ok(true)
}

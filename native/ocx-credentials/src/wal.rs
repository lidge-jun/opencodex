use crate::error::CredentialError;
use crate::fs_atomic::{
    assert_not_symlink, atomic_write_0600_durable, ensure_private_dir, harden_file_0600,
};
use crate::hash::{credential_grant, is_credential_grant};
use crate::redaction::REDACTED_LITERAL;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const WAL_DIRECTORY: &str = "credential-wal";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WalState {
    Dispatched,
    Rotated,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CredentialStoreKind {
    Auth,
    Codex,
    Native,
}

impl CredentialStoreKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Auth => "auth",
            Self::Codex => "codex",
            Self::Native => "native",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BaseGeneration {
    String(String),
    Number(u64),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecordTarget {
    pub store: CredentialStoreKind,
    pub provider: String,
    pub account: String,
    #[serde(rename = "loginId", skip_serializing_if = "Option::is_none")]
    pub login_id: Option<String>,
    #[serde(rename = "baseGen")]
    pub base_gen: BaseGeneration,
    #[serde(rename = "heldGrant", skip_serializing_if = "Option::is_none")]
    pub held_grant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marked: Option<bool>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecordNext {
    pub refresh: String,
    pub access: String,
    pub expires: i64,
    pub partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unverified: Option<bool>,
    #[serde(rename = "needsLogin", skip_serializing_if = "Option::is_none")]
    pub needs_login: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<Map<String, Value>>,
}

impl fmt::Debug for CredentialRecordNext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialRecordNext")
            .field("refresh", &REDACTED_LITERAL)
            .field("access", &REDACTED_LITERAL)
            .field("expires", &self.expires)
            .field("partial", &self.partial)
            .field("unverified", &self.unverified)
            .field("needs_login", &self.needs_login)
            .field("has_extra", &self.extra.is_some())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecord {
    pub v: u32,
    pub state: WalState,
    pub attempt: String,
    pub engine: String,
    pub epoch: u64,
    pub issuer: String,
    #[serde(rename = "baseGrant")]
    pub base_grant: String,
    #[serde(rename = "startedAt")]
    pub started_at: u64,
    pub targets: Vec<CredentialRecordTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub next: Option<CredentialRecordNext>,
}

impl fmt::Debug for CredentialRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredentialRecord")
            .field("v", &self.v)
            .field("state", &self.state)
            .field("attempt", &self.attempt)
            .field("engine", &self.engine)
            .field("epoch", &self.epoch)
            .field("issuer", &self.issuer)
            .field("base_grant", &self.base_grant)
            .field("started_at", &self.started_at)
            .field("targets", &self.targets)
            .field("origin", &self.origin)
            .field("next", &self.next)
            .finish()
    }
}

impl CredentialRecord {
    pub fn next_grant(&self) -> Result<Option<String>, CredentialError> {
        match self.next.as_ref() {
            Some(next) => Ok(Some(credential_grant(&self.issuer, &next.refresh)?)),
            None => Ok(None),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalBlockReason {
    Unreadable,
    NewerVersion,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WalRead {
    Absent,
    Record(Box<CredentialRecord>),
    Blocked {
        grant: String,
        reason: WalBlockReason,
    },
}

pub fn wal_dir(home: &Path) -> PathBuf {
    home.join(WAL_DIRECTORY)
}

pub fn wal_path(home: &Path, grant: &str) -> Result<PathBuf, CredentialError> {
    if !is_credential_grant(grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    Ok(wal_dir(home).join(format!("{grant}.json")))
}

fn validate_target(target: &CredentialRecordTarget) -> bool {
    !target.provider.is_empty()
        && !target.account.is_empty()
        && target.login_id.as_deref().is_none_or(|s| !s.is_empty())
        && target.held_grant.as_deref().is_none_or(is_credential_grant)
        && target.identity.as_deref().is_none_or(|s| !s.is_empty())
        && match &target.base_gen {
            BaseGeneration::String(s) => !s.is_empty(),
            BaseGeneration::Number(_) => true,
        }
}

fn validate_next(next: &CredentialRecordNext) -> bool {
    !next.refresh.is_empty()
        && next.unverified.is_none_or(|flag| flag)
        && next.needs_login.is_none_or(|flag| flag)
}

fn validate_record(record: &CredentialRecord, grant: &str) -> bool {
    record.v == 1
        && !record.attempt.is_empty()
        && !record.engine.is_empty()
        && !record.issuer.is_empty()
        && record.base_grant == grant
        && record.targets.iter().all(validate_target)
        && match record.state {
            WalState::Rotated => record.next.as_ref().is_some_and(validate_next),
            WalState::Dispatched | WalState::Unknown => {
                record.next.as_ref().is_none_or(validate_next)
            }
        }
}

fn parse_wal_bytes(grant: &str, bytes: &[u8]) -> WalRead {
    let Ok(raw_value) = serde_json::from_slice::<Value>(bytes) else {
        return WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        };
    };
    let Some(obj) = raw_value.as_object() else {
        return WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        };
    };
    if let Some(version) = obj.get("v").and_then(Value::as_u64)
        && version > 1
    {
        return WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::NewerVersion,
        };
    }
    let Ok(record) = serde_json::from_value::<CredentialRecord>(raw_value) else {
        return WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        };
    };
    if !validate_record(&record, grant) {
        return WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        };
    }
    WalRead::Record(Box::new(record))
}

pub fn read_wal_record(home: &Path, grant: &str) -> Result<WalRead, CredentialError> {
    let path = wal_path(home, grant)?;
    if let Ok(meta) = fs::symlink_metadata(&path)
        && meta.file_type().is_symlink()
    {
        return Ok(WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        });
    }
    let _ = harden_file_0600(&path);
    match fs::read(&path) {
        Ok(bytes) => Ok(parse_wal_bytes(grant, &bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(WalRead::Absent),
        Err(_) => Ok(WalRead::Blocked {
            grant: grant.to_owned(),
            reason: WalBlockReason::Unreadable,
        }),
    }
}

pub fn list_wal_records(home: &Path) -> Result<Vec<WalRead>, CredentialError> {
    let dir = wal_dir(home);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(CredentialError::Io(format!(
                "read_dir {}: {err}",
                dir.display()
            )));
        }
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| CredentialError::Io(format!("read_dir entry: {err}")))?;
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_owned());
        }
    }
    names.sort();

    let mut found = Vec::new();
    for name in names {
        let Some(grant) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_credential_grant(grant) {
            continue;
        }
        let read = read_wal_record(home, grant)?;
        if !matches!(read, WalRead::Absent) {
            found.push(read);
        }
    }
    Ok(found)
}

fn write_wal_durably(home: &Path, record: &CredentialRecord) -> Result<(), CredentialError> {
    if !validate_record(record, &record.base_grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential WAL record".to_owned(),
        ));
    }
    ensure_private_dir(&wal_dir(home))?;
    let path = wal_path(home, &record.base_grant)?;
    let mut serialized =
        serde_json::to_vec(record).map_err(|err| CredentialError::WalNotDurable {
            message: format!("serialize WAL record: {err}"),
        })?;
    serialized.push(b'\n');
    atomic_write_0600_durable(&path, &serialized).map_err(|err| {
        CredentialError::WalNotDurable {
            message: err.to_string(),
        }
    })?;
    Ok(())
}

pub fn create_wal_record(home: &Path, record: &CredentialRecord) -> Result<(), CredentialError> {
    match read_wal_record(home, &record.base_grant)? {
        WalRead::Absent => {}
        WalRead::Record(_) => {
            return Err(CredentialError::RecordAlreadyExists {
                grant: record.base_grant.clone(),
            });
        }
        WalRead::Blocked { grant, reason } => {
            return Err(CredentialError::WalBlocked { grant, reason });
        }
    }
    if let Err(err) = write_wal_durably(home, record) {
        if let Ok(path) = wal_path(home, &record.base_grant) {
            let _ = fs::remove_file(path);
        }
        return Err(err);
    }
    Ok(())
}

pub fn replace_wal_record(home: &Path, record: &CredentialRecord) -> Result<(), CredentialError> {
    match read_wal_record(home, &record.base_grant)? {
        WalRead::Record(existing) if existing.attempt == record.attempt => {}
        WalRead::Blocked { grant, reason } => {
            return Err(CredentialError::WalBlocked { grant, reason });
        }
        _ => {
            return Err(CredentialError::RecordAlreadyExists {
                grant: record.base_grant.clone(),
            });
        }
    }
    write_wal_durably(home, record)
}

pub fn delete_wal_record(home: &Path, grant: &str) -> Result<(), CredentialError> {
    let path = wal_path(home, grant)?;
    assert_not_symlink(&path)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(CredentialError::Io(format!(
            "delete WAL {}: {err}",
            path.display()
        ))),
    }
}

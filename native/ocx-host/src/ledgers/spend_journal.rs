use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ledgers::fs_io::{
    PrivateIoError, append_private_line, assert_safe_private_file, ensure_private_dir,
    entry_exists, harden_private_file, random_hex, read_private_utf8, sha256_hex,
    sync_parent_directory, verify_opened_private_handle, write_private_atomic,
};
use crate::ledgers::spend_owner::{
    SpendLedgerOwnerError, SpendLedgerOwnerErrorCode, SpendLedgerStorage,
};

pub const SPEND_LEDGER_JOURNAL_FILENAME: &str = "spend-ledger.jsonl";
pub const SPEND_LEDGER_SALT_FILENAME: &str = "spend-ledger.salt";
const MAX_SPEND_JOURNAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SPEND_SALT_BYTES: u64 = 4096;
const MAX_SAFE_JS_INT: u64 = 9_007_199_254_740_991;

const ACCOUNTING_KINDS: &[&str] = &[
    "reserve",
    "dispatch",
    "settle",
    "lost",
    "abandon",
    "forget",
    "drop",
    "checkpoint",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpendScope {
    Root,
    Identity,
    Pool,
}

impl SpendScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Root => "root",
            Self::Identity => "identity",
            Self::Pool => "pool",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReservationStatus {
    Open,
    Dispatched,
    Settled,
    Lost,
    Abandoned,
}

impl ReservationStatus {
    pub fn is_live(self) -> bool {
        matches!(self, Self::Open | Self::Dispatched)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopeRef {
    pub scope: SpendScope,
    pub alias: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointScopeEntry {
    pub scope: SpendScope,
    pub alias: String,
    pub settled: u64,
    pub unresolved: u64,
    pub seen_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSendEntry {
    pub send: String,
    pub status: ReservationStatus,
    pub targets: Vec<ScopeRef>,
    pub tokens: u64,
    pub at: u64,
    pub resolved_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JournalRecord {
    Reserve {
        send: String,
        targets: Vec<ScopeRef>,
        tokens: u64,
        at: u64,
    },
    Dispatch {
        send: String,
        at: u64,
    },
    Settle {
        send: String,
        tokens: u64,
        at: u64,
    },
    Lost {
        send: String,
        at: u64,
    },
    Abandon {
        send: String,
        at: u64,
    },
    Forget {
        send: String,
        at: u64,
    },
    Drop {
        scope: SpendScope,
        alias: String,
        at: u64,
    },
    Checkpoint {
        at: u64,
        scopes: Vec<CheckpointScopeEntry>,
        sends: Vec<CheckpointSendEntry>,
    },
}

impl JournalRecord {
    pub fn to_jsonl_line(&self) -> String {
        let value = match self {
            Self::Reserve {
                send,
                targets,
                tokens,
                at,
            } => serde_json::json!({
                "v": 1,
                "kind": "reserve",
                "send": send,
                "targets": targets,
                "tokens": tokens,
                "at": at,
            }),
            Self::Dispatch { send, at } => serde_json::json!({
                "v": 1,
                "kind": "dispatch",
                "send": send,
                "at": at,
            }),
            Self::Settle { send, tokens, at } => serde_json::json!({
                "v": 1,
                "kind": "settle",
                "send": send,
                "tokens": tokens,
                "at": at,
            }),
            Self::Lost { send, at } => serde_json::json!({
                "v": 1,
                "kind": "lost",
                "send": send,
                "at": at,
            }),
            Self::Abandon { send, at } => serde_json::json!({
                "v": 1,
                "kind": "abandon",
                "send": send,
                "at": at,
            }),
            Self::Forget { send, at } => serde_json::json!({
                "v": 1,
                "kind": "forget",
                "send": send,
                "at": at,
            }),
            Self::Drop { scope, alias, at } => serde_json::json!({
                "v": 1,
                "kind": "drop",
                "scope": scope,
                "alias": alias,
                "at": at,
            }),
            Self::Checkpoint { at, scopes, sends } => serde_json::json!({
                "v": 1,
                "kind": "checkpoint",
                "at": at,
                "scopes": scopes,
                "sends": sends,
            }),
        };
        value.to_string()
    }
}

fn countable_u64(val: Option<&Value>) -> Option<u64> {
    let val = val?;
    if let Some(u) = val.as_u64() {
        return Some(u);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f >= 0.0
        && f <= (u64::MAX as f64)
    {
        return Some(f.trunc() as u64);
    }
    None
}

fn valid_alias(val: Option<&Value>) -> Option<String> {
    let s = val?.as_str()?;
    (!s.is_empty() && s.len() <= 256).then(|| s.to_owned())
}

fn parse_scope(val: Option<&Value>) -> Option<SpendScope> {
    match val?.as_str()? {
        "root" => Some(SpendScope::Root),
        "identity" => Some(SpendScope::Identity),
        "pool" => Some(SpendScope::Pool),
        _ => None,
    }
}

fn parse_status(val: Option<&Value>) -> Option<ReservationStatus> {
    match val?.as_str()? {
        "open" => Some(ReservationStatus::Open),
        "dispatched" => Some(ReservationStatus::Dispatched),
        "settled" => Some(ReservationStatus::Settled),
        "lost" => Some(ReservationStatus::Lost),
        "abandoned" => Some(ReservationStatus::Abandoned),
        _ => None,
    }
}

fn parse_targets(val: Option<&Value>) -> Option<Vec<ScopeRef>> {
    let arr = val?.as_array()?;
    if arr.len() > 3 {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        out.push(ScopeRef {
            scope: parse_scope(obj.get("scope"))?,
            alias: valid_alias(obj.get("alias"))?,
        });
    }
    Some(out)
}

/// Strict parser matching `src/lib/spend-reservation-journal.ts:parseSpendJournalRecord`.
pub fn parse_spend_journal_record(line: &str) -> Option<JournalRecord> {
    let raw: Value = serde_json::from_str(line).ok()?;
    let obj = raw.as_object()?;
    if obj.get("v")?.as_u64()? != 1 {
        return None;
    }
    let at = countable_u64(obj.get("at"))?;
    match obj.get("kind")?.as_str()? {
        "reserve" => Some(JournalRecord::Reserve {
            send: valid_alias(obj.get("send"))?,
            targets: parse_targets(obj.get("targets"))?,
            tokens: countable_u64(obj.get("tokens"))?,
            at,
        }),
        "dispatch" => Some(JournalRecord::Dispatch {
            send: valid_alias(obj.get("send"))?,
            at,
        }),
        "settle" => Some(JournalRecord::Settle {
            send: valid_alias(obj.get("send"))?,
            tokens: countable_u64(obj.get("tokens"))?,
            at,
        }),
        "lost" => Some(JournalRecord::Lost {
            send: valid_alias(obj.get("send"))?,
            at,
        }),
        "abandon" => Some(JournalRecord::Abandon {
            send: valid_alias(obj.get("send"))?,
            at,
        }),
        "forget" => Some(JournalRecord::Forget {
            send: valid_alias(obj.get("send"))?,
            at,
        }),
        "drop" => Some(JournalRecord::Drop {
            scope: parse_scope(obj.get("scope"))?,
            alias: valid_alias(obj.get("alias"))?,
            at,
        }),
        "checkpoint" => {
            let scopes_arr = obj.get("scopes")?.as_array()?;
            let sends_arr = obj.get("sends")?.as_array()?;
            let mut scopes = Vec::with_capacity(scopes_arr.len());
            for entry in scopes_arr {
                let e = entry.as_object()?;
                scopes.push(CheckpointScopeEntry {
                    scope: parse_scope(e.get("scope"))?,
                    alias: valid_alias(e.get("alias"))?,
                    settled: countable_u64(e.get("settled"))?,
                    unresolved: countable_u64(e.get("unresolved"))?,
                    seen_at: countable_u64(e.get("seenAt"))?,
                });
            }
            let mut sends = Vec::with_capacity(sends_arr.len());
            for entry in sends_arr {
                let e = entry.as_object()?;
                sends.push(CheckpointSendEntry {
                    send: valid_alias(e.get("send"))?,
                    status: parse_status(e.get("status"))?,
                    targets: parse_targets(e.get("targets"))?,
                    tokens: countable_u64(e.get("tokens"))?,
                    at: countable_u64(e.get("at"))?,
                    resolved_at: countable_u64(e.get("resolvedAt"))?,
                });
            }
            Some(JournalRecord::Checkpoint { at, scopes, sends })
        }
        _ => None,
    }
}

/// Exact parity with `isIgnorableSpendJournalRecord`: skips ONLY unknown non-accounting
/// records carrying strict boolean `ignorable: true` and safe integer `v >= 1`.
pub fn is_ignorable_spend_journal_record(line: &str) -> bool {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    if obj.get("ignorable") != Some(&Value::Bool(true)) {
        return false;
    }
    let Some(v) = obj.get("v").and_then(Value::as_u64) else {
        return false;
    };
    if !(1..=MAX_SAFE_JS_INT).contains(&v) {
        return false;
    }
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return false;
    };
    !kind.is_empty() && !ACCOUNTING_KINDS.contains(&kind)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnparsedLineClass {
    Ignorable,
    TornTail,
    Corrupt,
}

/// Distinguish a truncated final JSONL line (`TornTail`) from a complete unknown/invalid
/// final JSONL line or any mid-file invalid line (`Corrupt`).
pub fn classify_unparsed_line(line: &str, is_final_line: bool) -> UnparsedLineClass {
    if is_ignorable_spend_journal_record(line) {
        return UnparsedLineClass::Ignorable;
    }
    let complete_json = serde_json::from_str::<Value>(line).is_ok();
    if !complete_json && is_final_line {
        UnparsedLineClass::TornTail
    } else {
        UnparsedLineClass::Corrupt
    }
}

pub fn hash_spend_alias(salt: &str, kind: &str, id: &str) -> String {
    let mut input = Vec::with_capacity(salt.len() + kind.len() + id.len() + 2);
    input.extend_from_slice(salt.as_bytes());
    input.push(0);
    input.extend_from_slice(kind.as_bytes());
    input.push(0);
    input.extend_from_slice(id.as_bytes());
    sha256_hex(&input)[..32].to_owned()
}

fn is_hex32_alias(alias: &str) -> bool {
    alias.len() == 32
        && alias
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, Clone)]
pub struct PoolContinuity {
    pub valid: bool,
    bindings: HashMap<String, String>,
}

impl PoolContinuity {
    pub fn resolve_from_config(
        pool_aliases: Option<&BTreeMap<String, String>>,
        salt: &str,
        canonical_providers: Option<&[String]>,
    ) -> Self {
        let mut valid = validate_pool_aliases(pool_aliases, salt, canonical_providers);
        let mut bindings = HashMap::new();
        if valid {
            if let Some(map) = pool_aliases {
                for (alias, provider) in map {
                    bindings.insert(alias.clone(), hash_spend_alias(salt, "pool", provider));
                }
            }
            if let Some(providers) = canonical_providers {
                for provider in providers {
                    let alias = hash_spend_alias(salt, "pool", provider);
                    bindings.insert(alias.clone(), alias);
                }
            }
            for alias in bindings.keys() {
                if resolve_chain(&bindings, alias).is_none() {
                    valid = false;
                    break;
                }
            }
        }
        if !valid {
            bindings.clear();
        }
        Self { valid, bindings }
    }

    pub fn known(&self, alias: &str) -> bool {
        self.bindings.contains_key(alias)
    }

    pub fn resolve(&self, original: &str) -> String {
        resolve_chain(&self.bindings, original).unwrap_or_else(|| original.to_owned())
    }
}

fn resolve_chain(bindings: &HashMap<String, String>, original: &str) -> Option<String> {
    let mut current = original;
    let mut seen = HashSet::new();
    while let Some(next) = bindings.get(current) {
        if next == current {
            break;
        }
        if !seen.insert(current) {
            return None;
        }
        current = next.as_str();
    }
    Some(current.to_owned())
}

/// Shape check + semantic owner check (`validatePoolAliasOwners` in TS):
/// validates alias shape and rejects mapping a provider's own alias to another provider,
/// without requiring target providers to appear in `provider_ids`.
pub fn validate_pool_alias_owners(
    pool_aliases: Option<&BTreeMap<String, String>>,
    salt: &str,
    provider_ids: &[String],
) -> bool {
    if !validate_pool_aliases(pool_aliases, salt, None) {
        return false;
    }
    let Some(map) = pool_aliases else {
        return true;
    };
    for provider in provider_ids {
        let owned = hash_spend_alias(salt, "pool", provider);
        if let Some(target) = map.get(&owned)
            && target != provider
        {
            return false;
        }
    }
    true
}

pub fn validate_pool_aliases(
    pool_aliases: Option<&BTreeMap<String, String>>,
    salt: &str,
    canonical_providers: Option<&[String]>,
) -> bool {
    let Some(map) = pool_aliases else {
        return true;
    };
    if map.len() > 4_096 {
        return false;
    }
    let provider_set: Option<HashSet<&str>> =
        canonical_providers.map(|list| list.iter().map(String::as_str).collect());
    for (alias, provider) in map {
        if !is_hex32_alias(alias)
            || provider.is_empty()
            || provider.trim() != provider
            || provider.len() > 256
        {
            return false;
        }
        if let Some(ref set) = provider_set
            && !set.contains(provider.as_str())
        {
            return false;
        }
    }
    if let Some(providers) = canonical_providers {
        for provider in providers {
            let owned = hash_spend_alias(salt, "pool", provider);
            if let Some(target) = map.get(&owned)
                && target != provider
            {
                return false;
            }
        }
    }
    true
}

#[derive(Debug)]
pub enum SpendJournalError {
    Owner(SpendLedgerOwnerError),
    Io(PrivateIoError),
}

impl std::fmt::Display for SpendJournalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Owner(err) => write!(f, "{err}"),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for SpendJournalError {}

impl From<SpendLedgerOwnerError> for SpendJournalError {
    fn from(err: SpendLedgerOwnerError) -> Self {
        Self::Owner(err)
    }
}

impl From<PrivateIoError> for SpendJournalError {
    fn from(err: PrivateIoError) -> Self {
        Self::Io(err)
    }
}

pub trait SpendJournal {
    fn read_lines(&mut self) -> Result<Vec<String>, SpendJournalError>;
    fn append_line(&mut self, line: &str) -> Result<(), SpendJournalError>;
    fn rewrite_lines(&mut self, lines: &[String]) -> Result<(), SpendJournalError>;
}

pub struct OwnedFileSpendJournal {
    storage: SpendLedgerStorage,
}

impl OwnedFileSpendJournal {
    pub fn new(storage: SpendLedgerStorage) -> Result<Self, SpendLedgerOwnerError> {
        storage.assert_owned()?;
        Ok(Self { storage })
    }
}

impl SpendJournal for OwnedFileSpendJournal {
    fn read_lines(&mut self) -> Result<Vec<String>, SpendJournalError> {
        self.storage.assert_owned()?;
        let path = self.storage.path();
        let Some(raw) = read_private_utf8(path, MAX_SPEND_JOURNAL_BYTES)? else {
            return Ok(Vec::new());
        };
        harden_private_file(path);
        Ok(raw
            .split('\n')
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect())
    }

    fn append_line(&mut self, line: &str) -> Result<(), SpendJournalError> {
        self.storage.assert_owned()?;
        append_private_line(self.storage.path(), line)?;
        Ok(())
    }

    fn rewrite_lines(&mut self, lines: &[String]) -> Result<(), SpendJournalError> {
        self.storage.assert_owned()?;
        let mut payload = String::new();
        for line in lines {
            payload.push_str(line);
            payload.push('\n');
        }
        write_private_atomic(self.storage.path(), payload.as_bytes())?;
        Ok(())
    }
}

pub fn load_or_create_spend_ledger_salt(
    storage: &SpendLedgerStorage,
) -> Result<String, SpendJournalError> {
    storage.assert_owned()?;
    let path = storage.path();
    if entry_exists(path)? {
        assert_safe_private_file(path)?;
        harden_private_file(path);
        let raw = read_private_utf8(path, MAX_SPEND_SALT_BYTES)?
            .unwrap_or_default()
            .trim()
            .to_owned();
        if is_valid_salt(&raw) {
            return Ok(raw);
        }
        return Err(SpendJournalError::Owner(SpendLedgerOwnerError::new(
            SpendLedgerOwnerErrorCode::Unavailable,
            "Spend-ledger salt file is invalid.",
        )));
    }
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let salt = random_hex(32).map_err(PrivateIoError::Io)?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path).map_err(PrivateIoError::Io)?;
    verify_opened_private_handle(&file, path)?;
    let write_res = file
        .write_all(format!("{salt}\n").as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(path);
        return Err(SpendJournalError::Io(PrivateIoError::Io(err)));
    }
    assert_safe_private_file(path)?;
    if let Some(parent) = path.parent() {
        sync_parent_directory(parent).map_err(PrivateIoError::Io)?;
    }
    harden_private_file(path);
    Ok(salt)
}

fn is_valid_salt(salt: &str) -> bool {
    salt.len() >= 32
        && salt
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

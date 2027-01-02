//! Config-lock-independent account pool store (per-account generation CAS) and
//! OCP1 write-ahead log (`GrantWalStore`) enforcing zero retransmission.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;

use crate::secret::{REDACTED, SecretString};
use crate::security::write_secret_file_atomic;

use super::{
    OAuthCredentials, OAuthProviderId, RotatedTokenNotice, credential_generation,
    credential_grant_hash, merge_refreshed_metadata,
};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AccountSlotKey {
    pub provider: OAuthProviderId,
    pub account_id: String,
}

impl AccountSlotKey {
    pub fn new(provider: OAuthProviderId, account_id: impl Into<String>) -> Self {
        Self {
            provider,
            account_id: account_id.into(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct AccountRecord {
    pub provider: OAuthProviderId,
    pub account_id: String,
    pub login_id: String,
    pub generation: u64,
    pub issued_at_ms: u64,
    pub credential: OAuthCredentials,
    pub paused: bool,
    pub needs_reauth: bool,
    pub refresh_attention: bool,
    pub cred_fingerprint: String,
}

impl AccountRecord {
    pub fn new(
        provider: OAuthProviderId,
        account_id: impl Into<String>,
        login_id: impl Into<String>,
        issued_at_ms: u64,
        credential: OAuthCredentials,
    ) -> Self {
        let cred_fingerprint = credential_generation(&credential);
        Self {
            provider,
            account_id: account_id.into(),
            login_id: login_id.into(),
            generation: 1,
            issued_at_ms,
            credential,
            paused: false,
            needs_reauth: false,
            refresh_attention: false,
            cred_fingerprint,
        }
    }
}

impl fmt::Debug for AccountRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccountRecord")
            .field("provider", &self.provider)
            .field("account_id", &self.account_id)
            .field("login_id", &self.login_id)
            .field("generation", &self.generation)
            .field("issued_at_ms", &self.issued_at_ms)
            .field("credential", &self.credential)
            .field("paused", &self.paused)
            .field("needs_reauth", &self.needs_reauth)
            .field("refresh_attention", &self.refresh_attention)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CasCommitOutcome {
    Committed(AccountRecord),
    Superseded(AccountRecord),
    RemovedOrPaused,
}

/// Config-lock-independent account credential pool with per-account CAS fencing.
/// Short-lived lock is NEVER held across network I/O or unrelated config operations.
#[derive(Default)]
pub struct AccountPoolStore {
    accounts: Mutex<HashMap<AccountSlotKey, AccountRecord>>,
}

impl AccountPoolStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &AccountSlotKey) -> Option<AccountRecord> {
        let map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        map.get(key).cloned()
    }

    /// Install or replace a login for an account (concurrent relogin path).
    /// Monotonically bumps `generation` and clears prior `needs_reauth`/`refresh_attention`.
    pub fn upsert_login(
        &self,
        provider: OAuthProviderId,
        account_id: impl Into<String>,
        login_id: impl Into<String>,
        issued_at_ms: u64,
        credential: OAuthCredentials,
    ) -> AccountRecord {
        let account_id = account_id.into();
        let key = AccountSlotKey::new(provider, account_id.clone());
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let next_gen = map.get(&key).map_or(1, |prev| prev.generation + 1);
        let mut record =
            AccountRecord::new(provider, account_id, login_id, issued_at_ms, credential);
        record.generation = next_gen;
        map.insert(key, record.clone());
        record
    }

    pub fn set_paused(&self, key: &AccountSlotKey, paused: bool) -> bool {
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = map.get_mut(key) {
            rec.paused = paused;
            return true;
        }
        false
    }

    pub fn remove(&self, key: &AccountSlotKey) -> Option<AccountRecord> {
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(key)
    }

    pub fn list_provider(&self, provider: OAuthProviderId) -> Vec<AccountRecord> {
        let map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        map.values()
            .filter(|rec| rec.provider == provider)
            .cloned()
            .collect()
    }

    /// Atomically commit refreshed credentials ONLY if the account has not been
    /// superseded by a concurrent relogin.
    pub fn commit_refresh_cas(
        &self,
        key: &AccountSlotKey,
        expected: &AccountRecord,
        refreshed: OAuthCredentials,
        now_ms: u64,
    ) -> CasCommitOutcome {
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let Some(current) = map.get_mut(key) else {
            return CasCommitOutcome::RemovedOrPaused;
        };
        if current.paused {
            return CasCommitOutcome::RemovedOrPaused;
        }
        if !same_login_generation(current, expected) {
            return CasCommitOutcome::Superseded(current.clone());
        }
        let merged = merge_refreshed_metadata(refreshed, &current.credential);
        current.cred_fingerprint = credential_generation(&merged);
        current.credential = merged;
        current.generation += 1;
        current.issued_at_ms = current.issued_at_ms.max(now_ms);
        current.needs_reauth = false;
        current.refresh_attention = false;
        CasCommitOutcome::Committed(current.clone())
    }

    /// Mark `needs_reauth` ONLY for the exact generation that failed; never touches
    /// a newer concurrent relogin or any sibling account.
    pub fn mark_needs_reauth_cas(&self, key: &AccountSlotKey, expected: &AccountRecord) -> bool {
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let Some(current) = map.get_mut(key) else {
            return false;
        };
        if !same_login_generation(current, expected) {
            return false;
        }
        current.needs_reauth = true;
        true
    }

    pub fn mark_refresh_attention_cas(
        &self,
        key: &AccountSlotKey,
        expected: &AccountRecord,
    ) -> bool {
        let mut map = self.accounts.lock().unwrap_or_else(|e| e.into_inner());
        let Some(current) = map.get_mut(key) else {
            return false;
        };
        if !same_login_generation(current, expected) {
            return false;
        }
        current.refresh_attention = true;
        true
    }
}

pub(crate) fn same_login_generation(current: &AccountRecord, expected: &AccountRecord) -> bool {
    current.login_id == expected.login_id
        && current.generation == expected.generation
        && current.issued_at_ms == expected.issued_at_ms
        && current.cred_fingerprint == expected.cred_fingerprint
}

#[derive(Clone)]
pub enum GrantWalRecord {
    Dispatched {
        attempt_id: String,
        started_at_ms: u64,
    },
    Rotated {
        attempt_id: String,
        next_refresh: SecretString,
        needs_login: bool,
        unverified: bool,
    },
    Unknown {
        attempt_id: String,
    },
}

impl fmt::Debug for GrantWalRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Dispatched {
                attempt_id,
                started_at_ms,
            } => f
                .debug_struct("Dispatched")
                .field("attempt_id", attempt_id)
                .field("started_at_ms", started_at_ms)
                .finish(),
            Self::Rotated {
                attempt_id,
                needs_login,
                unverified,
                ..
            } => f
                .debug_struct("Rotated")
                .field("attempt_id", attempt_id)
                .field("next_refresh", &REDACTED)
                .field("needs_login", needs_login)
                .field("unverified", unverified)
                .finish(),
            Self::Unknown { attempt_id } => f
                .debug_struct("Unknown")
                .field("attempt_id", attempt_id)
                .finish(),
        }
    }
}

#[derive(Serialize)]
struct DiskWalEntry<'a> {
    v: u8,
    state: &'a str,
    attempt_id: &'a str,
    issuer: &'a str,
    base_grant: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_grant: Option<&'a str>,
    needs_login: bool,
    unverified: bool,
}

#[derive(Default)]
struct WalInner {
    records: HashMap<String, GrantWalRecord>,
    retired: HashSet<String>,
    successors: HashMap<String, String>,
}

/// Write-ahead log and retirement ledger enforcing the zero-retransmit invariant.
/// Optionally mirrors state transitions to fsynced 0600 files under `wal_dir`.
pub struct GrantWalStore {
    inner: Mutex<WalInner>,
    wal_dir: Option<PathBuf>,
}

impl Default for GrantWalStore {
    fn default() -> Self {
        Self::in_memory()
    }
}

impl GrantWalStore {
    pub fn in_memory() -> Self {
        Self {
            inner: Mutex::new(WalInner::default()),
            wal_dir: None,
        }
    }

    pub fn with_disk_dir(dir: PathBuf) -> Self {
        Self {
            inner: Mutex::new(WalInner::default()),
            wal_dir: Some(dir),
        }
    }

    pub fn is_retired(&self, grant: &str) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.retired.contains(grant)
    }

    pub fn record_of(&self, grant: &str) -> Option<GrantWalRecord> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.records.get(grant).cloned()
    }

    pub fn successor_of(&self, grant: &str) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.successors.get(grant).cloned()
    }

    /// Atomically claim a grant as `Dispatched` BEFORE sending any byte over the wire.
    /// Fails closed if the grant is already retired, dispatched, rotated, or unknown.
    pub fn begin_dispatch(
        &self,
        issuer: &str,
        grant: &str,
        attempt_id: String,
        started_at_ms: u64,
    ) -> Result<(), &'static str> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.retired.contains(grant) {
            return Err("refresh grant already retired");
        }
        if let Some(existing) = guard.records.get(grant) {
            return Err(match existing {
                GrantWalRecord::Dispatched { .. } => "refresh grant already dispatched",
                GrantWalRecord::Rotated { .. } => "refresh grant already rotated",
                GrantWalRecord::Unknown { .. } => "refresh grant outcome unknown",
            });
        }
        self.write_disk_entry(
            grant,
            &DiskWalEntry {
                v: 1,
                state: "dispatched",
                attempt_id: &attempt_id,
                issuer,
                base_grant: grant,
                next_grant: None,
                needs_login: false,
                unverified: false,
            },
        )?;
        guard.records.insert(
            grant.to_owned(),
            GrantWalRecord::Dispatched {
                attempt_id,
                started_at_ms,
            },
        );
        Ok(())
    }

    pub fn record_rotated(
        &self,
        issuer: &str,
        base_grant: &str,
        attempt_id: &str,
        notice: RotatedTokenNotice,
    ) -> Result<String, &'static str> {
        let next_grant = credential_grant_hash(issuer, &notice.refresh_token);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        self.write_disk_entry(
            base_grant,
            &DiskWalEntry {
                v: 1,
                state: "rotated",
                attempt_id,
                issuer,
                base_grant,
                next_grant: Some(&next_grant),
                needs_login: notice.needs_login,
                unverified: notice.unverified,
            },
        )?;
        guard.records.insert(
            base_grant.to_owned(),
            GrantWalRecord::Rotated {
                attempt_id: attempt_id.to_owned(),
                next_refresh: notice.refresh_token,
                needs_login: notice.needs_login,
                unverified: notice.unverified,
            },
        );
        if next_grant != base_grant {
            guard.retired.insert(base_grant.to_owned());
            guard
                .successors
                .insert(base_grant.to_owned(), next_grant.clone());
        }
        Ok(next_grant)
    }

    pub fn mark_unknown_and_retire(&self, issuer: &str, grant: &str, attempt_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.write_disk_entry(
            grant,
            &DiskWalEntry {
                v: 1,
                state: "unknown",
                attempt_id,
                issuer,
                base_grant: grant,
                next_grant: None,
                needs_login: false,
                unverified: false,
            },
        );
        guard.records.insert(
            grant.to_owned(),
            GrantWalRecord::Unknown {
                attempt_id: attempt_id.to_owned(),
            },
        );
        guard.retired.insert(grant.to_owned());
    }

    pub fn retire_grant(&self, grant: &str, successor: Option<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.retired.insert(grant.to_owned());
        if let Some(next) = successor {
            guard.successors.insert(grant.to_owned(), next);
        }
    }

    pub fn delete_record(&self, grant: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.records.remove(grant);
        if let Some(dir) = &self.wal_dir {
            let _ = fs::remove_file(dir.join(format!("{grant}.json")));
        }
    }

    fn write_disk_entry(&self, grant: &str, entry: &DiskWalEntry<'_>) -> Result<(), &'static str> {
        let Some(dir) = &self.wal_dir else {
            return Ok(());
        };
        fs::create_dir_all(dir).map_err(|_| "failed to create WAL directory")?;
        let body = serde_json::to_string(entry).map_err(|_| "failed to serialize WAL entry")?;
        let target = dir.join(format!("{grant}.json"));
        write_secret_file_atomic(dir, &target, &(body + "\n"))
            .map_err(|_| "failed to durably persist WAL entry")
    }
}

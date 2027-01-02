//! Config-lock-independent account pool store with per-account generation CAS fencing.

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

use crate::secret::SecretString;

use super::{OAuthCredentials, OAuthProviderId, credential_generation, merge_refreshed_metadata};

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

    /// Promote a rotated refresh token into the account slot when a downstream step
    /// failed after rotation, fenced by generation so a concurrent relogin is never clobbered.
    pub fn commit_rotated_refresh_cas(
        &self,
        key: &AccountSlotKey,
        expected: &AccountRecord,
        rotated_refresh: SecretString,
        mark_needs_reauth: bool,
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
        current.credential.refresh = rotated_refresh;
        current.cred_fingerprint = credential_generation(&current.credential);
        current.generation += 1;
        if mark_needs_reauth {
            current.needs_reauth = true;
        }
        CasCommitOutcome::Committed(current.clone())
    }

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

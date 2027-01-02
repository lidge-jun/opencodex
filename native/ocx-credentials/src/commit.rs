use crate::auth_store::{AuthCasOutcome, AuthCasUpdate, cas_update_auth_account};
use crate::codex_store::{CodexCasOutcome, CodexCasUpdate, cas_update_codex_account};
use crate::error::CredentialError;
use crate::hash::credential_grant;
use crate::lock::BundleLock;
use crate::ownership::{OwnershipClaim, verify_shared_ownership};
use crate::recovery::any_store_holds_grant;
use crate::retired::retire_grant;
use crate::wal::{
    BaseGeneration, CredentialRecord, CredentialRecordNext, CredentialStoreKind, WalState,
    delete_wal_record, replace_wal_record,
};
use serde_json::{Map, Value};
use std::fmt;
use std::path::PathBuf;

/// Step 7 input: holds the rotated refresh token prior to durable WAL persistence.
pub struct RotatedStep {
    pub(crate) home: PathBuf,
    pub(crate) ownership: OwnershipClaim,
    pub(crate) record: CredentialRecord,
    pub(crate) next: CredentialRecordNext,
    pub(crate) lock: BundleLock,
}

impl fmt::Debug for RotatedStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotatedStep")
            .field("grant", &self.record.base_grant)
            .field("next", &self.next)
            .finish()
    }
}

impl RotatedStep {
    /// Step 7: Durably persist new refresh token to WAL `state=rotated` BEFORE any profile/plan/project lookups.
    /// When `partial` is true and the refresh token did not change, the WAL stays `dispatched` until
    /// enrichment completes so crash recovery never overwrites a live access token with empty bytes.
    pub fn persist_rotated_wal(self) -> Result<CommitReadyStep, CredentialError> {
        let next_grant = credential_grant(&self.record.issuer, &self.next.refresh)?;
        if self.next.partial && next_grant == self.record.base_grant {
            return Ok(CommitReadyStep {
                home: self.home,
                ownership: self.ownership,
                record: self.record,
                pending_next: Some(self.next),
                lock: self.lock,
            });
        }
        let mut rotated = self.record;
        rotated.state = WalState::Rotated;
        rotated.next = Some(self.next);
        replace_wal_record(&self.home, &rotated)?;
        Ok(CommitReadyStep {
            home: self.home,
            ownership: self.ownership,
            record: rotated,
            pending_next: None,
            lock: self.lock,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitStatus {
    Committed,
    AlreadyCommitted,
    SkippedLoggedOut,
    SkippedReplaced,
}

/// Step 8 input: rotated refresh token is already durable in WAL; enrichment & CAS commit may proceed.
pub struct CommitReadyStep {
    home: PathBuf,
    ownership: OwnershipClaim,
    record: CredentialRecord,
    pending_next: Option<CredentialRecordNext>,
    lock: BundleLock,
}

impl fmt::Debug for CommitReadyStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommitReadyStep")
            .field("grant", &self.record.base_grant)
            .finish()
    }
}

impl CommitReadyStep {
    pub fn next_credential(&self) -> Option<&CredentialRecordNext> {
        self.record.next.as_ref().or(self.pending_next.as_ref())
    }

    /// Optional profile/plan/project enrichment AFTER Step 7 has durably persisted the rotated token.
    pub fn apply_enrichment(
        mut self,
        extra: Map<String, Value>,
        access_override: Option<(String, i64)>,
    ) -> Result<Self, CredentialError> {
        if let Some(mut pending) = self.pending_next.take() {
            let map = pending.extra.get_or_insert_with(Map::new);
            for (k, v) in extra {
                map.insert(k, v);
            }
            if let Some((access, expires)) = access_override {
                pending.access = access;
                pending.expires = expires;
                pending.partial = false;
            }
            if !pending.partial {
                self.record.state = WalState::Rotated;
                self.record.next = Some(pending);
                replace_wal_record(&self.home, &self.record)?;
            } else {
                self.pending_next = Some(pending);
            }
            return Ok(self);
        }
        if let Some(next) = self.record.next.as_mut() {
            let map = next.extra.get_or_insert_with(Map::new);
            for (k, v) in extra {
                map.insert(k, v);
            }
            if let Some((access, expires)) = access_override {
                next.access = access;
                next.expires = expires;
                next.partial = false;
            }
        }
        replace_wal_record(&self.home, &self.record)?;
        Ok(self)
    }

    /// Marks an unverified rotated token as verified after account proof succeeds.
    pub fn mark_verified(mut self) -> Result<Self, CredentialError> {
        if let Some(pending) = self.pending_next.as_mut() {
            pending.unverified = None;
            return Ok(self);
        }
        if let Some(next) = self.record.next.as_mut() {
            next.unverified = None;
        }
        replace_wal_record(&self.home, &self.record)?;
        Ok(self)
    }

    /// Step 8: Generation-checked CAS atomic 0600 write to `auth.json` or `codex-accounts.json`.
    pub fn commit_cas(self) -> Result<CleanupStep, CredentialError> {
        verify_shared_ownership(&self.home, &self.ownership)?;
        if self.pending_next.is_some() {
            let mut unknown = self.record.clone();
            unknown.state = WalState::Unknown;
            let _ = replace_wal_record(&self.home, &unknown);
            let _ = retire_grant(&self.home, &self.record.base_grant, None);
            return Err(CredentialError::UncertainOutcome {
                grant: self.record.base_grant,
                message:
                    "partial exchange without a new refresh token cannot commit before completion"
                        .to_owned(),
            });
        }
        let next = self.record.next.as_ref().ok_or_else(|| {
            CredentialError::InvalidInput("rotated WAL missing next credential".to_owned())
        })?;
        if next.unverified == Some(true) {
            return Err(CredentialError::Retryable {
                code: "CREDENTIAL_UNVERIFIED",
                message: "rotated credential must be verified before committing to store"
                    .to_owned(),
            });
        }
        let target = &self.record.targets[0];

        let status = match (&target.store, &target.base_gen) {
            (CredentialStoreKind::Auth, BaseGeneration::String(expected_gen)) => {
                let update = AuthCasUpdate {
                    provider: &target.provider,
                    account_id: &target.account,
                    expected_login_id: target.login_id.as_deref(),
                    expected_generation: expected_gen,
                    expected_base_grant: Some((&self.record.issuer, &self.record.base_grant)),
                    new_refresh: &next.refresh,
                    new_access: &next.access,
                    new_expires: next.expires,
                    partial: next.partial,
                    clear_mark: true,
                    needs_login: next.needs_login == Some(true),
                    extra: next.extra.as_ref(),
                    ownership: Some(&self.ownership),
                };
                match cas_update_auth_account(&self.home, &update)? {
                    AuthCasOutcome::Applied { .. } => CommitStatus::Committed,
                    AuthCasOutcome::AlreadyApplied { .. } => CommitStatus::AlreadyCommitted,
                    AuthCasOutcome::AccountMissing => CommitStatus::SkippedLoggedOut,
                    AuthCasOutcome::GenerationMismatch { .. } => CommitStatus::SkippedReplaced,
                }
            }
            (CredentialStoreKind::Codex, BaseGeneration::Number(expected_gen)) => {
                let update = CodexCasUpdate {
                    account_id: &target.account,
                    expected_generation: *expected_gen,
                    expected_base_grant: Some((&self.record.issuer, &self.record.base_grant)),
                    new_access_token: &next.access,
                    new_refresh_token: &next.refresh,
                    new_expires_at: next.expires,
                    needs_login: next.needs_login == Some(true),
                    ownership: Some(&self.ownership),
                };
                match cas_update_codex_account(&self.home, &update)? {
                    CodexCasOutcome::Applied { .. } => CommitStatus::Committed,
                    CodexCasOutcome::AlreadyApplied { .. } => CommitStatus::AlreadyCommitted,
                    CodexCasOutcome::AccountMissing => CommitStatus::SkippedLoggedOut,
                    CodexCasOutcome::SkippedLinkedAccount
                    | CodexCasOutcome::GenerationMismatch { .. } => CommitStatus::SkippedReplaced,
                }
            }
            _ => CommitStatus::SkippedReplaced,
        };

        let next_grant = credential_grant(&self.record.issuer, &next.refresh)?;
        if next_grant != self.record.base_grant {
            retire_grant(&self.home, &self.record.base_grant, Some(&next_grant))?;
        }
        // Retain the rotated WAL if any store still holds base_grant so next.refresh is never lost.
        let retain_wal = next_grant != self.record.base_grant
            && any_store_holds_grant(&self.home, &self.record.issuer, &self.record.base_grant)?;

        Ok(CleanupStep {
            home: self.home,
            base_grant: self.record.base_grant,
            next_grant,
            status,
            retain_wal,
            lock: self.lock,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitSummary {
    pub base_grant: String,
    pub next_grant: String,
    pub status: CommitStatus,
    pub wal_retained: bool,
    pub cleanup_warning: Option<String>,
}

/// Step 9: Delete WAL & release lock. Cleanup failure is non-fatal.
pub struct CleanupStep {
    home: PathBuf,
    base_grant: String,
    next_grant: String,
    status: CommitStatus,
    retain_wal: bool,
    lock: BundleLock,
}

impl fmt::Debug for CleanupStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CleanupStep")
            .field("base_grant", &self.base_grant)
            .field("status", &self.status)
            .field("retain_wal", &self.retain_wal)
            .finish()
    }
}

impl CleanupStep {
    /// Step 9: Infallible cleanup — WAL deletion errors are reported as non-fatal warnings.
    pub fn finish(self) -> CommitSummary {
        let cleanup_warning = if self.retain_wal {
            None
        } else {
            delete_wal_record(&self.home, &self.base_grant)
                .err()
                .map(|err| err.to_string())
        };
        self.lock.release();
        CommitSummary {
            base_grant: self.base_grant,
            next_grant: self.next_grant,
            status: self.status,
            wal_retained: self.retain_wal,
            cleanup_warning,
        }
    }
}

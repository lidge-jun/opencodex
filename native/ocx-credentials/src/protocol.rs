use crate::auth_store::{
    AuthCasOutcome, AuthCasUpdate, cas_update_auth_account, mark_auth_account_needs_reauth,
    read_auth_store,
};
use crate::codex_store::{
    CodexCasOutcome, CodexCasUpdate, cas_update_codex_account, mark_codex_account_needs_reauth,
    read_codex_accounts,
};
use crate::error::CredentialError;
use crate::hash::{credential_grant, credential_identity, uuid_v4};
use crate::lock::{BundleLock, DEFAULT_LOCK_TIMEOUT, acquire_bundle_lock};
use crate::ownership::{OwnershipClaim, OwnershipProof, verify_shared_ownership};
use crate::provider::{ProviderPolicy, RateLimitedBehavior, TransportError, provider_policy};
use crate::recovery::{RecoveryAction, settle_wal_record};
use crate::redaction::REDACTED_LITERAL;
use crate::retired::{is_grant_retired, retire_grant};
use crate::wal::{
    BaseGeneration, CredentialRecord, CredentialRecordNext, CredentialRecordTarget,
    CredentialStoreKind, WalRead, WalState, create_wal_record, delete_wal_record, read_wal_record,
    replace_wal_record,
};
use serde_json::{Map, Value};
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshTarget {
    pub store: CredentialStoreKind,
    pub provider: String,
    pub account_id: String,
    pub stale_refresh_token: String,
}

impl RefreshTarget {
    pub fn auth(
        provider: impl Into<String>,
        account_id: impl Into<String>,
        stale_refresh_token: impl Into<String>,
    ) -> Self {
        Self {
            store: CredentialStoreKind::Auth,
            provider: provider.into(),
            account_id: account_id.into(),
            stale_refresh_token: stale_refresh_token.into(),
        }
    }

    pub fn codex(account_id: impl Into<String>, stale_refresh_token: impl Into<String>) -> Self {
        Self {
            store: CredentialStoreKind::Codex,
            provider: "chatgpt".to_owned(),
            account_id: account_id.into(),
            stale_refresh_token: stale_refresh_token.into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct RefreshProtocol {
    home: PathBuf,
    ownership: OwnershipClaim,
    lock_timeout: Duration,
}

impl RefreshProtocol {
    pub fn new(home: impl Into<PathBuf>, ownership: OwnershipClaim) -> Self {
        Self {
            home: home.into(),
            ownership,
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
        }
    }

    pub fn with_lock_timeout(mut self, timeout: Duration) -> Self {
        self.lock_timeout = timeout;
        self
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn ownership(&self) -> &OwnershipClaim {
        &self.ownership
    }

    /// Step 1: Verify shared ownership lease on `credential-engine.sqlite`.
    pub fn check_ownership(
        &self,
        target: RefreshTarget,
    ) -> Result<OwnershipChecked, CredentialError> {
        let proof = verify_shared_ownership(&self.home, &self.ownership)?;
        let policy = provider_policy(&target.provider);
        let grant = credential_grant(&policy.issuer, &target.stale_refresh_token)?;
        Ok(OwnershipChecked {
            home: self.home.clone(),
            ownership: self.ownership.clone(),
            proof,
            policy,
            target,
            grant,
            lock_timeout: self.lock_timeout,
        })
    }
}

#[derive(Debug)]
pub struct OwnershipChecked {
    home: PathBuf,
    ownership: OwnershipClaim,
    proof: OwnershipProof,
    policy: ProviderPolicy,
    target: RefreshTarget,
    grant: String,
    lock_timeout: Duration,
}

impl OwnershipChecked {
    pub fn proof(&self) -> &OwnershipProof {
        &self.proof
    }

    pub fn grant(&self) -> &str {
        &self.grant
    }

    /// Step 2: Acquire OS-released bundle lock (flock/LockFileEx + SQLite lease; never stolen by age).
    pub fn acquire_lock(self) -> Result<BundleLocked, CredentialError> {
        let lock = acquire_bundle_lock(&self.home, &self.grant, self.lock_timeout)?;
        Ok(BundleLocked {
            home: self.home,
            ownership: self.ownership,
            policy: self.policy,
            target: self.target,
            grant: self.grant,
            lock,
        })
    }
}

#[derive(Debug)]
pub struct BundleLocked {
    home: PathBuf,
    ownership: OwnershipClaim,
    policy: ProviderPolicy,
    target: RefreshTarget,
    grant: String,
    lock: BundleLock,
}

#[derive(Debug)]
pub enum RecoveryStepOutcome {
    Clean(Box<WalRecovered>),
    Recovered(RecoveryAction),
    BlockedUncertain(RecoveryAction),
}

impl BundleLocked {
    pub fn grant(&self) -> &str {
        &self.grant
    }

    /// Step 3: Recover any interrupted WAL record for this grant before reading or sending.
    pub fn recover_wal(self) -> Result<RecoveryStepOutcome, CredentialError> {
        match read_wal_record(&self.home, &self.grant)? {
            WalRead::Absent => Ok(RecoveryStepOutcome::Clean(Box::new(WalRecovered {
                home: self.home,
                ownership: self.ownership,
                policy: self.policy,
                target: self.target,
                grant: self.grant,
                lock: self.lock,
            }))),
            WalRead::Blocked { grant, reason } => {
                Err(CredentialError::WalBlocked { grant, reason })
            }
            WalRead::Record(existing) => match settle_wal_record(&self.home, &existing)? {
                action @ (RecoveryAction::RecoveredRotated { .. }
                | RecoveryAction::CleanedUpOrphaned) => Ok(RecoveryStepOutcome::Recovered(action)),
                action @ (RecoveryAction::BlockedUncertain { .. }
                | RecoveryAction::HeldUnverified) => {
                    Ok(RecoveryStepOutcome::BlockedUncertain(action))
                }
            },
        }
    }
}

#[derive(Debug)]
pub struct WalRecovered {
    home: PathBuf,
    ownership: OwnershipClaim,
    policy: ProviderPolicy,
    target: RefreshTarget,
    grant: String,
    lock: BundleLock,
}

#[derive(Clone, PartialEq, Eq)]
pub struct FreshDiskCredential {
    pub refresh_token: String,
    pub access_token: String,
    pub expires_at: i64,
    pub generation: BaseGeneration,
}

impl fmt::Debug for FreshDiskCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FreshDiskCredential")
            .field("refresh_token", &REDACTED_LITERAL)
            .field("access_token", &REDACTED_LITERAL)
            .field("expires_at", &self.expires_at)
            .field("generation", &self.generation)
            .finish()
    }
}

#[derive(Debug)]
pub enum ReloadOutcome {
    Ready(Box<DiskVerified>),
    AlreadyRefreshed(FreshDiskCredential),
    AccountLoggedOut,
    HeldRetired,
}

impl WalRecovered {
    /// Step 4: Re-read `auth.json` or `codex-accounts.json` from disk after holding the lock.
    pub fn reload_from_disk(self) -> Result<ReloadOutcome, CredentialError> {
        if is_grant_retired(&self.home, &self.grant)? {
            return Ok(ReloadOutcome::HeldRetired);
        }

        match self.target.store {
            CredentialStoreKind::Auth => {
                let store = read_auth_store(&self.home)?;
                let Some(acc) = store.find_account(&self.target.provider, &self.target.account_id)
                else {
                    return Ok(ReloadOutcome::AccountLoggedOut);
                };
                if acc.credential.refresh.is_empty() {
                    return Ok(ReloadOutcome::AccountLoggedOut);
                }
                let disk_grant = credential_grant(&self.policy.issuer, &acc.credential.refresh)?;
                if disk_grant != self.grant {
                    return Ok(ReloadOutcome::AlreadyRefreshed(FreshDiskCredential {
                        refresh_token: acc.credential.refresh.clone(),
                        access_token: acc.credential.access.clone(),
                        expires_at: acc.credential.expires,
                        generation: BaseGeneration::String(acc.generation.clone()),
                    }));
                }
                let identity = acc
                    .credential
                    .account_id
                    .as_deref()
                    .map(|id| credential_identity(&self.policy.issuer, id));
                let record_target = CredentialRecordTarget {
                    store: CredentialStoreKind::Auth,
                    provider: self.target.provider.clone(),
                    account: self.target.account_id.clone(),
                    login_id: acc.login_id.clone(),
                    base_gen: BaseGeneration::String(acc.generation.clone()),
                    held_grant: None,
                    identity,
                    marked: acc.needs_reauth.then_some(true),
                };
                Ok(ReloadOutcome::Ready(Box::new(DiskVerified {
                    home: self.home,
                    ownership: self.ownership,
                    policy: self.policy,
                    disk_refresh_token: acc.credential.refresh.clone(),
                    grant: self.grant,
                    record_target,
                    lock: self.lock,
                })))
            }
            CredentialStoreKind::Codex => {
                let store = read_codex_accounts(&self.home)?;
                let Some(rec) = store.live_record(&self.target.account_id) else {
                    return Ok(ReloadOutcome::AccountLoggedOut);
                };
                let Some(cred) = rec.credential.as_ref() else {
                    return Ok(ReloadOutcome::AccountLoggedOut);
                };
                if cred.refresh_token.is_empty() {
                    return Ok(ReloadOutcome::AccountLoggedOut);
                }
                let disk_grant = credential_grant(&self.policy.issuer, &cred.refresh_token)?;
                if disk_grant != self.grant {
                    return Ok(ReloadOutcome::AlreadyRefreshed(FreshDiskCredential {
                        refresh_token: cred.refresh_token.clone(),
                        access_token: cred.access_token.clone(),
                        expires_at: cred.expires_at,
                        generation: BaseGeneration::Number(rec.generation),
                    }));
                }
                let record_target = CredentialRecordTarget {
                    store: CredentialStoreKind::Codex,
                    provider: self.target.provider.clone(),
                    account: self.target.account_id.clone(),
                    login_id: None,
                    base_gen: BaseGeneration::Number(rec.generation),
                    held_grant: None,
                    identity: Some(credential_identity(
                        &self.policy.issuer,
                        &cred.chatgpt_account_id,
                    )),
                    marked: rec.needs_reauth.then_some(true),
                };
                Ok(ReloadOutcome::Ready(Box::new(DiskVerified {
                    home: self.home,
                    ownership: self.ownership,
                    policy: self.policy,
                    disk_refresh_token: cred.refresh_token.clone(),
                    grant: self.grant,
                    record_target,
                    lock: self.lock,
                })))
            }
            CredentialStoreKind::Native => Err(CredentialError::InvalidInput(
                "native store refresh is handled by the native CLI owner".to_owned(),
            )),
        }
    }
}

pub struct DiskVerified {
    home: PathBuf,
    ownership: OwnershipClaim,
    policy: ProviderPolicy,
    disk_refresh_token: String,
    grant: String,
    record_target: CredentialRecordTarget,
    lock: BundleLock,
}

impl fmt::Debug for DiskVerified {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiskVerified")
            .field("grant", &self.grant)
            .field("target", &self.record_target)
            .finish()
    }
}

fn now_epoch_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl DiskVerified {
    pub fn disk_refresh_token(&self) -> &str {
        &self.disk_refresh_token
    }

    pub fn base_generation(&self) -> &BaseGeneration {
        &self.record_target.base_gen
    }

    /// Step 5: Durably persist WAL `state=dispatched` (fsync) BEFORE issuing `SendOncePermit`.
    pub fn persist_dispatched_wal(self) -> Result<SendOncePermit, CredentialError> {
        verify_shared_ownership(&self.home, &self.ownership)?;
        let record = CredentialRecord {
            v: 1,
            state: WalState::Dispatched,
            attempt: uuid_v4()?,
            engine: self.ownership.engine.clone(),
            epoch: self.ownership.generation,
            issuer: self.policy.issuer.clone(),
            base_grant: self.grant.clone(),
            started_at: now_epoch_ms_u64(),
            targets: vec![self.record_target.clone()],
            origin: None,
            next: None,
        };
        create_wal_record(&self.home, &record)?;
        Ok(SendOncePermit {
            home: self.home,
            ownership: self.ownership,
            policy: self.policy,
            disk_refresh_token: self.disk_refresh_token,
            record,
            lock: self.lock,
        })
    }
}

pub struct SendOnceRequest<'a> {
    pub issuer: &'a str,
    pub provider: &'a str,
    pub account_id: &'a str,
    pub refresh_token: &'a str,
    pub attempt_id: &'a str,
}

impl fmt::Debug for SendOnceRequest<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SendOnceRequest")
            .field("issuer", &self.issuer)
            .field("provider", &self.provider)
            .field("account_id", &self.account_id)
            .field("refresh_token", &REDACTED_LITERAL)
            .field("attempt_id", &self.attempt_id)
            .finish()
    }
}

#[derive(Clone)]
pub struct TokenExchangeOutput {
    pub refresh_token: Option<String>,
    pub access_token: String,
    pub expires_at: i64,
    pub partial: bool,
    pub unverified: Option<bool>,
    pub needs_login: Option<bool>,
    pub extra: Option<Map<String, Value>>,
}

impl fmt::Debug for TokenExchangeOutput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenExchangeOutput")
            .field("has_refresh_token", &self.refresh_token.is_some())
            .field("access_token", &REDACTED_LITERAL)
            .field("expires_at", &self.expires_at)
            .field("partial", &self.partial)
            .field("unverified", &self.unverified)
            .field("needs_login", &self.needs_login)
            .finish()
    }
}

#[derive(Debug)]
pub enum SendOnceOutcome {
    Rotated(Box<RotatedStep>),
    PreSendRetryable { message: String },
    RateLimitedRetryable { retry_after_ms: Option<u64> },
}

/// Step 6: Single-use linear permit. Deliberately implements neither `Clone` nor `Copy`.
///
/// ```compile_fail
/// use ocx_credentials::SendOncePermit;
/// fn cannot_clone(p: SendOncePermit) -> (SendOncePermit, SendOncePermit) {
///     (p.clone(), p)
/// }
/// ```
///
/// ```compile_fail
/// use ocx_credentials::{SendOncePermit, TransportError};
/// fn cannot_send_twice(p: SendOncePermit) {
///     let _ = p.send_once(|_| Err(TransportError::Uncertain { status: Some(500), message: "fail".into() }));
///     let _ = p.send_once(|_| Err(TransportError::Uncertain { status: Some(500), message: "retry".into() }));
/// }
/// ```
pub struct SendOncePermit {
    home: PathBuf,
    ownership: OwnershipClaim,
    policy: ProviderPolicy,
    disk_refresh_token: String,
    record: CredentialRecord,
    lock: BundleLock,
}

impl fmt::Debug for SendOncePermit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SendOncePermit")
            .field("grant", &self.record.base_grant)
            .field("attempt", &self.record.attempt)
            .finish()
    }
}

impl SendOncePermit {
    pub fn attempt_id(&self) -> &str {
        &self.record.attempt
    }

    pub fn base_grant(&self) -> &str {
        &self.record.base_grant
    }

    /// Consumes `self` by value so a single permit can never dispatch more than one request.
    pub fn send_once<F>(self, transport: F) -> Result<SendOnceOutcome, CredentialError>
    where
        F: FnOnce(&SendOnceRequest<'_>) -> Result<TokenExchangeOutput, TransportError>,
    {
        let target = &self.record.targets[0];
        let request = SendOnceRequest {
            issuer: &self.policy.issuer,
            provider: &target.provider,
            account_id: &target.account,
            refresh_token: &self.disk_refresh_token,
            attempt_id: &self.record.attempt,
        };

        match transport(&request) {
            Ok(output) => {
                let effective_refresh = match output.refresh_token {
                    Some(token) if !token.is_empty() => token,
                    _ => match self.policy.omitted_refresh {
                        crate::provider::OmittedRefreshBehavior::Reusable => {
                            self.disk_refresh_token.clone()
                        }
                        crate::provider::OmittedRefreshBehavior::Rejected => {
                            return self.fail_uncertain(
                                "provider omitted refresh token on single-use policy",
                            );
                        }
                    },
                };
                if output.access_token.is_empty() && !output.partial {
                    return self.fail_uncertain("provider returned an empty access token");
                }
                let next = CredentialRecordNext {
                    refresh: effective_refresh,
                    access: output.access_token,
                    expires: output.expires_at,
                    partial: output.partial,
                    unverified: output.unverified,
                    needs_login: output.needs_login,
                    extra: output.extra,
                };
                Ok(SendOnceOutcome::Rotated(Box::new(RotatedStep {
                    home: self.home,
                    ownership: self.ownership,
                    record: self.record,
                    next,
                    lock: self.lock,
                })))
            }
            Err(TransportError::ProvenNotSent { message }) => {
                let _ = delete_wal_record(&self.home, &self.record.base_grant);
                drop(self.lock);
                Ok(SendOnceOutcome::PreSendRetryable { message })
            }
            Err(TransportError::RateLimited { retry_after_ms }) => match self.policy.rate_limited {
                RateLimitedBehavior::Refused => {
                    let _ = delete_wal_record(&self.home, &self.record.base_grant);
                    drop(self.lock);
                    Ok(SendOnceOutcome::RateLimitedRetryable { retry_after_ms })
                }
                RateLimitedBehavior::Uncertain => {
                    self.fail_uncertain("HTTP 429 on single-use token policy; cannot safely retry")
                }
            },
            Err(TransportError::RefusedRequest {
                status,
                oauth_error,
                message,
            }) => {
                let _ = delete_wal_record(&self.home, &self.record.base_grant);
                drop(self.lock);
                Err(CredentialError::Retryable {
                    code: "CREDENTIAL_REQUEST_REFUSED",
                    message: format!("HTTP {status} ({oauth_error:?}): {message}"),
                })
            }
            Err(TransportError::TerminalOAuth {
                oauth_error,
                message,
                ..
            }) => {
                let target = &self.record.targets[0];
                let _ = mark_target_needs_reauth(&self.home, target, &message);
                let _ = retire_grant(&self.home, &self.record.base_grant, None);
                let _ = delete_wal_record(&self.home, &self.record.base_grant);
                drop(self.lock);
                Err(CredentialError::TerminalRefusal {
                    grant: self.record.base_grant,
                    oauth_error,
                    message,
                })
            }
            Err(TransportError::Uncertain { status, message }) => {
                let detail = match status {
                    Some(code) => format!("HTTP {code}: {message}"),
                    None => message,
                };
                self.fail_uncertain(&detail)
            }
        }
    }

    fn fail_uncertain(self, message: &str) -> Result<SendOnceOutcome, CredentialError> {
        let mut unknown = self.record.clone();
        unknown.state = WalState::Unknown;
        let _ = replace_wal_record(&self.home, &unknown);
        let _ = retire_grant(&self.home, &self.record.base_grant, None);
        drop(self.lock);
        Err(CredentialError::UncertainOutcome {
            grant: self.record.base_grant,
            message: message.to_owned(),
        })
    }
}

fn mark_target_needs_reauth(
    home: &Path,
    target: &CredentialRecordTarget,
    reason: &str,
) -> Result<bool, CredentialError> {
    match (&target.store, &target.base_gen) {
        (CredentialStoreKind::Auth, BaseGeneration::String(gen_str)) => {
            mark_auth_account_needs_reauth(
                home,
                &target.provider,
                &target.account,
                target.login_id.as_deref(),
                gen_str,
            )
        }
        (CredentialStoreKind::Codex, BaseGeneration::Number(gen_num)) => {
            mark_codex_account_needs_reauth(home, &target.account, *gen_num, reason)
        }
        _ => Ok(false),
    }
}

/// Step 7 input: holds the rotated refresh token prior to durable WAL persistence.
pub struct RotatedStep {
    home: PathBuf,
    ownership: OwnershipClaim,
    record: CredentialRecord,
    next: CredentialRecordNext,
    lock: BundleLock,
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
    pub fn persist_rotated_wal(self) -> Result<CommitReadyStep, CredentialError> {
        let mut rotated = self.record;
        rotated.state = WalState::Rotated;
        rotated.next = Some(self.next);
        replace_wal_record(&self.home, &rotated)?;
        Ok(CommitReadyStep {
            home: self.home,
            ownership: self.ownership,
            record: rotated,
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
        self.record.next.as_ref()
    }

    /// Optional profile/plan/project enrichment AFTER Step 7 has durably persisted the rotated token.
    pub fn apply_enrichment(
        mut self,
        extra: Map<String, Value>,
        access_override: Option<(String, i64)>,
    ) -> Result<Self, CredentialError> {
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

    /// Step 8: Generation-checked CAS atomic 0600 write to `auth.json` or `codex-accounts.json`.
    pub fn commit_cas(self) -> Result<CleanupStep, CredentialError> {
        verify_shared_ownership(&self.home, &self.ownership)?;
        let next = self.record.next.as_ref().ok_or_else(|| {
            CredentialError::InvalidInput("rotated WAL missing next credential".to_owned())
        })?;
        let target = &self.record.targets[0];

        let status = match (&target.store, &target.base_gen) {
            (CredentialStoreKind::Auth, BaseGeneration::String(expected_gen)) => {
                let update = AuthCasUpdate {
                    provider: &target.provider,
                    account_id: &target.account,
                    expected_login_id: target.login_id.as_deref(),
                    expected_generation: expected_gen,
                    new_refresh: &next.refresh,
                    new_access: &next.access,
                    new_expires: next.expires,
                    partial: next.partial,
                    needs_login: next.needs_login == Some(true),
                    extra: next.extra.as_ref(),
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
                    new_access_token: &next.access,
                    new_refresh_token: &next.refresh,
                    new_expires_at: next.expires,
                    needs_login: next.needs_login == Some(true),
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

        Ok(CleanupStep {
            home: self.home,
            base_grant: self.record.base_grant,
            next_grant,
            status,
            lock: self.lock,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitSummary {
    pub base_grant: String,
    pub next_grant: String,
    pub status: CommitStatus,
    pub cleanup_warning: Option<String>,
}

/// Step 9: Delete WAL & release lock. Cleanup failure is non-fatal.
pub struct CleanupStep {
    home: PathBuf,
    base_grant: String,
    next_grant: String,
    status: CommitStatus,
    lock: BundleLock,
}

impl fmt::Debug for CleanupStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CleanupStep")
            .field("base_grant", &self.base_grant)
            .field("status", &self.status)
            .finish()
    }
}

impl CleanupStep {
    /// Step 9: Infallible cleanup — WAL deletion errors are reported as non-fatal warnings.
    pub fn finish(self) -> CommitSummary {
        let cleanup_warning = delete_wal_record(&self.home, &self.base_grant)
            .err()
            .map(|err| err.to_string());
        self.lock.release();
        CommitSummary {
            base_grant: self.base_grant,
            next_grant: self.next_grant,
            status: self.status,
            cleanup_warning,
        }
    }
}

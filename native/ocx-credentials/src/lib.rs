#![forbid(unsafe_code)]

pub mod auth_store;
pub mod codex_store;
pub mod commit;
pub mod error;
pub mod fs_atomic;
pub mod hash;
pub mod lock;
pub mod ownership;
pub mod protocol;
pub mod provider;
pub mod recovery;
pub mod redaction;
pub mod retired;
pub mod wal;

pub use auth_store::{
    AuthAccount, AuthAccountSet, AuthCasOutcome, AuthStoreSnapshot, OAuthCredentials,
    cas_update_auth_account, mark_auth_account_needs_reauth, read_auth_store,
    write_auth_store_atomic,
};
pub use codex_store::{
    CodexAccountCredentials, CodexAccountRecord, CodexCasOutcome, CodexStoreSnapshot,
    cas_update_codex_account, mark_codex_account_needs_reauth, read_codex_accounts,
    write_codex_accounts_atomic,
};
pub use error::CredentialError;
pub use hash::{
    credential_generation, credential_grant, credential_identity, is_credential_grant,
    new_account_id, refresh_grant_fingerprint, used_token_digest,
};
pub use lock::{
    BundleLock, DEFAULT_LOCK_TIMEOUT, DEFAULT_STORE_LOCK_TIMEOUT, StoreLock, acquire_bundle_lock,
    acquire_store_lock, try_acquire_bundle_lock,
};
pub use ownership::{
    CREDENTIAL_ENGINE_FILENAME, EngineKind, HeldOwnershipGuard, OwnershipClaim, OwnershipProof,
    hold_shared_ownership, initialize_or_claim_ownership, read_current_owner,
    verify_shared_ownership,
};
pub use protocol::{
    BundleLocked, CleanupStep, CommitReadyStep, CommitStatus, CommitSummary, DiskVerified,
    FreshDiskCredential, OwnershipChecked, RecoveryStepOutcome, RefreshProtocol, RefreshTarget,
    ReloadOutcome, RotatedStep, SendOnceOutcome, SendOncePermit, SendOnceRequest,
    TokenExchangeOutput, WalRecovered,
};
pub use provider::{
    CHATGPT_CREDENTIAL_ISSUER, ProviderClass, ProviderPolicy, RateLimitedBehavior, TransportError,
    provider_policy,
};
pub use recovery::{RecoveryAction, RecoverySummary, recover_all_wal_records, settle_wal_record};
pub use redaction::{
    SecretString, is_forbidden_secret_key, redact_auth_store_json, redact_codex_accounts_json,
    redact_token, redact_with_fingerprint,
};
pub use retired::{CREDENTIAL_RETIRED_FILENAME, grant_successor, is_grant_retired, retire_grant};
pub use wal::{
    BaseGeneration, CredentialRecord, CredentialRecordNext, CredentialRecordTarget,
    CredentialStoreKind, WalBlockReason, WalRead, WalState, create_wal_record, delete_wal_record,
    list_wal_records, read_wal_record, replace_wal_record, wal_dir, wal_path,
};

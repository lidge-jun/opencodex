use crate::auth_store::{
    AuthCasOutcome, AuthCasUpdate, cas_update_auth_account, mark_auth_account_needs_reauth,
    read_auth_store,
};
use crate::codex_store::{
    CodexCasOutcome, CodexCasUpdate, cas_update_codex_account, mark_codex_account_needs_reauth,
    read_codex_accounts,
};
use crate::error::CredentialError;
use crate::hash::credential_grant;
use crate::lock::try_acquire_bundle_lock;
use crate::retired::retire_grant;
use crate::wal::{
    BaseGeneration, CredentialRecord, CredentialRecordNext, CredentialRecordTarget,
    CredentialStoreKind, WalRead, WalState, delete_wal_record, list_wal_records, read_wal_record,
    replace_wal_record,
};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecoveryAction {
    RecoveredRotated {
        applied: usize,
        already_applied: usize,
        skipped_logged_out: usize,
        skipped_replaced: usize,
    },
    BlockedUncertain {
        marked: usize,
        skipped_logged_out: usize,
        skipped_replaced: usize,
    },
    HeldUnverified,
    CleanedUpOrphaned,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RecoverySummary {
    pub settled: usize,
    pub held: usize,
    pub blocked: usize,
    pub busy: usize,
}

fn target_holds_base_grant(
    home: &Path,
    issuer: &str,
    base_grant: &str,
    target: &CredentialRecordTarget,
) -> Result<bool, CredentialError> {
    match target.store {
        CredentialStoreKind::Auth => {
            let store = read_auth_store(home)?;
            let Some(acc) = store.find_account(&target.provider, &target.account) else {
                return Ok(false);
            };
            if acc.credential.refresh.is_empty() {
                return Ok(false);
            }
            Ok(credential_grant(issuer, &acc.credential.refresh)? == base_grant)
        }
        CredentialStoreKind::Codex => {
            let store = read_codex_accounts(home)?;
            let Some(rec) = store.live_record(&target.account) else {
                return Ok(false);
            };
            let Some(cred) = rec.credential.as_ref() else {
                return Ok(false);
            };
            if cred.refresh_token.is_empty() {
                return Ok(false);
            }
            Ok(credential_grant(issuer, &cred.refresh_token)? == base_grant)
        }
        CredentialStoreKind::Native => Ok(false),
    }
}

fn apply_rotated_target(
    home: &Path,
    record: &CredentialRecord,
    target: &CredentialRecordTarget,
    next: &CredentialRecordNext,
) -> Result<TargetApplyResult, CredentialError> {
    match target.store {
        CredentialStoreKind::Auth => {
            let BaseGeneration::String(expected_gen) = &target.base_gen else {
                return Ok(TargetApplyResult::SkippedReplaced);
            };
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
            match cas_update_auth_account(home, &update)? {
                AuthCasOutcome::Applied { .. } => Ok(TargetApplyResult::Applied),
                AuthCasOutcome::AlreadyApplied { .. } => Ok(TargetApplyResult::AlreadyApplied),
                AuthCasOutcome::AccountMissing => Ok(TargetApplyResult::SkippedLoggedOut),
                AuthCasOutcome::GenerationMismatch { .. } => {
                    // Check if same login still holds base_grant (another non-token field changed).
                    let store = read_auth_store(home)?;
                    if let Some(acc) = store.find_account(&target.provider, &target.account)
                        && acc.login_id == target.login_id
                        && !acc.credential.refresh.is_empty()
                        && credential_grant(&record.issuer, &acc.credential.refresh)?
                            == record.base_grant
                    {
                        let retry = AuthCasUpdate {
                            expected_generation: &acc.generation,
                            ..update
                        };
                        return match cas_update_auth_account(home, &retry)? {
                            AuthCasOutcome::Applied { .. } => Ok(TargetApplyResult::Applied),
                            AuthCasOutcome::AlreadyApplied { .. } => {
                                Ok(TargetApplyResult::AlreadyApplied)
                            }
                            AuthCasOutcome::AccountMissing => {
                                Ok(TargetApplyResult::SkippedLoggedOut)
                            }
                            AuthCasOutcome::GenerationMismatch { .. } => {
                                Ok(TargetApplyResult::SkippedReplaced)
                            }
                        };
                    }
                    Ok(TargetApplyResult::SkippedReplaced)
                }
            }
        }
        CredentialStoreKind::Codex => {
            let BaseGeneration::Number(expected_gen) = target.base_gen else {
                return Ok(TargetApplyResult::SkippedReplaced);
            };
            let update = CodexCasUpdate {
                account_id: &target.account,
                expected_generation: expected_gen,
                new_access_token: &next.access,
                new_refresh_token: &next.refresh,
                new_expires_at: next.expires,
                needs_login: next.needs_login == Some(true),
            };
            match cas_update_codex_account(home, &update)? {
                CodexCasOutcome::Applied { .. } => Ok(TargetApplyResult::Applied),
                CodexCasOutcome::AlreadyApplied { .. } => Ok(TargetApplyResult::AlreadyApplied),
                CodexCasOutcome::AccountMissing => Ok(TargetApplyResult::SkippedLoggedOut),
                CodexCasOutcome::SkippedLinkedAccount
                | CodexCasOutcome::GenerationMismatch { .. } => {
                    Ok(TargetApplyResult::SkippedReplaced)
                }
            }
        }
        CredentialStoreKind::Native => Ok(TargetApplyResult::SkippedReplaced),
    }
}

enum TargetApplyResult {
    Applied,
    AlreadyApplied,
    SkippedLoggedOut,
    SkippedReplaced,
}

fn mark_uncertain_target(
    home: &Path,
    issuer: &str,
    base_grant: &str,
    target: &CredentialRecordTarget,
) -> Result<UncertainMarkResult, CredentialError> {
    match target.store {
        CredentialStoreKind::Auth => {
            let store = read_auth_store(home)?;
            let Some(acc) = store.find_account(&target.provider, &target.account) else {
                return Ok(UncertainMarkResult::SkippedLoggedOut);
            };
            if acc.credential.refresh.is_empty()
                || credential_grant(issuer, &acc.credential.refresh)? != base_grant
            {
                return Ok(UncertainMarkResult::SkippedReplaced);
            }
            let marked = mark_auth_account_needs_reauth(
                home,
                &target.provider,
                &target.account,
                acc.login_id.as_deref(),
                &acc.generation,
            )?;
            Ok(if marked {
                UncertainMarkResult::Marked
            } else {
                UncertainMarkResult::SkippedReplaced
            })
        }
        CredentialStoreKind::Codex => {
            let store = read_codex_accounts(home)?;
            let Some(rec) = store.live_record(&target.account) else {
                return Ok(UncertainMarkResult::SkippedLoggedOut);
            };
            let Some(cred) = rec.credential.as_ref() else {
                return Ok(UncertainMarkResult::SkippedLoggedOut);
            };
            if cred.refresh_token.is_empty()
                || credential_grant(issuer, &cred.refresh_token)? != base_grant
            {
                return Ok(UncertainMarkResult::SkippedReplaced);
            }
            let marked = mark_codex_account_needs_reauth(
                home,
                &target.account,
                rec.generation,
                "interrupted credential refresh has unknown outcome; sign in again",
            )?;
            Ok(if marked {
                UncertainMarkResult::Marked
            } else {
                UncertainMarkResult::SkippedReplaced
            })
        }
        CredentialStoreKind::Native => Ok(UncertainMarkResult::SkippedReplaced),
    }
}

enum UncertainMarkResult {
    Marked,
    SkippedLoggedOut,
    SkippedReplaced,
}

pub fn settle_wal_record(
    home: &Path,
    record: &CredentialRecord,
) -> Result<RecoveryAction, CredentialError> {
    if record.state == WalState::Rotated {
        let Some(next) = record.next.as_ref() else {
            return Err(CredentialError::WalBlocked {
                grant: record.base_grant.clone(),
                reason: crate::wal::WalBlockReason::Unreadable,
            });
        };
        if next.unverified == Some(true) {
            return Ok(RecoveryAction::HeldUnverified);
        }

        let mut applied = 0;
        let mut already_applied = 0;
        let mut skipped_logged_out = 0;
        let mut skipped_replaced = 0;

        for target in &record.targets {
            match apply_rotated_target(home, record, target, next)? {
                TargetApplyResult::Applied => applied += 1,
                TargetApplyResult::AlreadyApplied => already_applied += 1,
                TargetApplyResult::SkippedLoggedOut => skipped_logged_out += 1,
                TargetApplyResult::SkippedReplaced => skipped_replaced += 1,
            }
        }

        let next_grant = credential_grant(&record.issuer, &next.refresh)?;
        if next_grant != record.base_grant {
            retire_grant(home, &record.base_grant, Some(&next_grant))?;
        }
        delete_wal_record(home, &record.base_grant)?;

        return Ok(RecoveryAction::RecoveredRotated {
            applied,
            already_applied,
            skipped_logged_out,
            skipped_replaced,
        });
    }

    let mut marked = 0;
    let mut skipped_logged_out = 0;
    let mut skipped_replaced = 0;
    let mut still_holding_base = false;

    for target in &record.targets {
        match mark_uncertain_target(home, &record.issuer, &record.base_grant, target)? {
            UncertainMarkResult::Marked => {
                marked += 1;
                still_holding_base = true;
            }
            UncertainMarkResult::SkippedLoggedOut => skipped_logged_out += 1,
            UncertainMarkResult::SkippedReplaced => {
                if target_holds_base_grant(home, &record.issuer, &record.base_grant, target)? {
                    still_holding_base = true;
                } else {
                    skipped_replaced += 1;
                }
            }
        }
    }

    retire_grant(home, &record.base_grant, None)?;

    if !still_holding_base {
        delete_wal_record(home, &record.base_grant)?;
        return Ok(RecoveryAction::CleanedUpOrphaned);
    }

    if record.state == WalState::Dispatched {
        let mut unknown = record.clone();
        unknown.state = WalState::Unknown;
        replace_wal_record(home, &unknown)?;
    }

    Ok(RecoveryAction::BlockedUncertain {
        marked,
        skipped_logged_out,
        skipped_replaced,
    })
}

pub fn recover_all_wal_records(home: &Path) -> Result<RecoverySummary, CredentialError> {
    let mut summary = RecoverySummary::default();
    for entry in list_wal_records(home)? {
        match entry {
            WalRead::Absent => {}
            WalRead::Blocked { .. } => summary.blocked += 1,
            WalRead::Record(listed) => {
                let grant = listed.base_grant.clone();
                let Ok(Some(_lock)) = try_acquire_bundle_lock(home, &grant) else {
                    summary.busy += 1;
                    continue;
                };
                match read_wal_record(home, &grant)? {
                    WalRead::Absent => {}
                    WalRead::Blocked { .. } => summary.blocked += 1,
                    WalRead::Record(fresh) => match settle_wal_record(home, &fresh)? {
                        RecoveryAction::RecoveredRotated { .. }
                        | RecoveryAction::CleanedUpOrphaned => summary.settled += 1,
                        RecoveryAction::BlockedUncertain { .. }
                        | RecoveryAction::HeldUnverified => summary.held += 1,
                    },
                }
            }
        }
    }
    Ok(summary)
}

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
use crate::ownership::{OwnershipClaim, verify_shared_ownership};
use crate::provider::{CHATGPT_CREDENTIAL_ISSUER, provider_policy};
use crate::retired::{is_grant_retired, retire_grant};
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
    HeldNativeTarget,
    HeldUnsettled,
    CleanedUpOrphaned,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RecoverySummary {
    pub settled: usize,
    pub held: usize,
    pub blocked: usize,
    pub busy: usize,
}

pub(crate) fn any_store_holds_grant(
    home: &Path,
    issuer: &str,
    grant: &str,
) -> Result<bool, CredentialError> {
    let auth = read_auth_store(home)?;
    for (provider, set) in &auth.providers {
        if provider_policy(provider).issuer != issuer {
            continue;
        }
        for acc in &set.accounts {
            if !acc.credential.refresh.is_empty()
                && credential_grant(issuer, &acc.credential.refresh)? == grant
            {
                return Ok(true);
            }
        }
    }
    if issuer == CHATGPT_CREDENTIAL_ISSUER {
        let codex = read_codex_accounts(home)?;
        for rec in codex.records.values() {
            if rec.deleted_at.is_some() {
                continue;
            }
            if let Some(cred) = rec.credential.as_ref()
                && cred.source_auth_path.is_none()
                && !cred.refresh_token.is_empty()
                && credential_grant(issuer, &cred.refresh_token)? == grant
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) fn any_unmarked_holder_of_grant(
    home: &Path,
    issuer: &str,
    grant: &str,
) -> Result<bool, CredentialError> {
    let auth = read_auth_store(home)?;
    for (provider, set) in &auth.providers {
        if provider_policy(provider).issuer != issuer {
            continue;
        }
        for acc in &set.accounts {
            if !acc.credential.refresh.is_empty()
                && !acc.needs_reauth
                && credential_grant(issuer, &acc.credential.refresh)? == grant
            {
                return Ok(true);
            }
        }
    }
    if issuer == CHATGPT_CREDENTIAL_ISSUER {
        let codex = read_codex_accounts(home)?;
        for rec in codex.records.values() {
            if rec.deleted_at.is_some() || rec.needs_reauth {
                continue;
            }
            if let Some(cred) = rec.credential.as_ref()
                && cred.source_auth_path.is_none()
                && !cred.refresh_token.is_empty()
                && credential_grant(issuer, &cred.refresh_token)? == grant
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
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
        // Native login file is owned by Codex CLI outside Layer-2 scope; conservatively assume held.
        CredentialStoreKind::Native => Ok(true),
    }
}

fn apply_rotated_target(
    home: &Path,
    record: &CredentialRecord,
    target: &CredentialRecordTarget,
    next: &CredentialRecordNext,
    ownership: &OwnershipClaim,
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
                expected_base_grant: Some((&record.issuer, &record.base_grant)),
                new_refresh: &next.refresh,
                new_access: &next.access,
                new_expires: next.expires,
                partial: next.partial,
                clear_mark: target.marked == Some(true),
                needs_login: next.needs_login == Some(true),
                extra: next.extra.as_ref(),
                ownership: Some(ownership),
            };
            match cas_update_auth_account(home, &update)? {
                AuthCasOutcome::Applied { .. } => Ok(TargetApplyResult::Applied),
                AuthCasOutcome::AlreadyApplied { .. } => Ok(TargetApplyResult::AlreadyApplied),
                AuthCasOutcome::AccountMissing => Ok(TargetApplyResult::SkippedLoggedOut),
                AuthCasOutcome::GenerationMismatch { .. } => Ok(TargetApplyResult::SkippedReplaced),
            }
        }
        CredentialStoreKind::Codex => {
            let BaseGeneration::Number(expected_gen) = target.base_gen else {
                return Ok(TargetApplyResult::SkippedReplaced);
            };
            let update = CodexCasUpdate {
                account_id: &target.account,
                expected_generation: expected_gen,
                expected_base_grant: Some((&record.issuer, &record.base_grant)),
                new_access_token: &next.access,
                new_refresh_token: &next.refresh,
                new_expires_at: next.expires,
                needs_login: next.needs_login == Some(true),
                ownership: Some(ownership),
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
        CredentialStoreKind::Native => Ok(TargetApplyResult::DeferredNative),
    }
}

enum TargetApplyResult {
    Applied,
    AlreadyApplied,
    SkippedLoggedOut,
    SkippedReplaced,
    DeferredNative,
}

fn mark_uncertain_target(
    home: &Path,
    issuer: &str,
    base_grant: &str,
    target: &CredentialRecordTarget,
    ownership: &OwnershipClaim,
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
                Some(ownership),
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
                Some(ownership),
            )?;
            Ok(if marked {
                UncertainMarkResult::Marked
            } else {
                UncertainMarkResult::SkippedReplaced
            })
        }
        CredentialStoreKind::Native => Ok(UncertainMarkResult::DeferredNative),
    }
}

enum UncertainMarkResult {
    Marked,
    SkippedLoggedOut,
    SkippedReplaced,
    DeferredNative,
}

fn settle_without_targets(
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
        let next_grant = credential_grant(&record.issuer, &next.refresh)?;
        let done = next_grant == record.base_grant
            || is_grant_retired(home, &next_grant)?
            || any_store_holds_grant(home, &record.issuer, &next_grant)?;
        if !done {
            return Ok(RecoveryAction::HeldUnsettled);
        }
        if next_grant != record.base_grant {
            retire_grant(home, &record.base_grant, Some(&next_grant))?;
        }
        delete_wal_record(home, &record.base_grant)?;
        return Ok(RecoveryAction::CleanedUpOrphaned);
    }

    if record.origin.as_deref() != Some("import") {
        return Ok(RecoveryAction::HeldUnsettled);
    }
    retire_grant(home, &record.base_grant, None)?;
    if any_store_holds_grant(home, &record.issuer, &record.base_grant)? {
        return Ok(RecoveryAction::HeldUnsettled);
    }
    delete_wal_record(home, &record.base_grant)?;
    Ok(RecoveryAction::CleanedUpOrphaned)
}

pub fn settle_wal_record(
    home: &Path,
    record: &CredentialRecord,
    ownership: &OwnershipClaim,
) -> Result<RecoveryAction, CredentialError> {
    verify_shared_ownership(home, ownership)?;

    if record.targets.is_empty() {
        return settle_without_targets(home, record);
    }

    if record.state == WalState::Rotated {
        let Some(next) = record.next.as_ref() else {
            return Err(CredentialError::WalBlocked {
                grant: record.base_grant.clone(),
                reason: crate::wal::WalBlockReason::Unreadable,
            });
        };
        let next_grant = credential_grant(&record.issuer, &next.refresh)?;
        if next.unverified == Some(true) {
            if next_grant != record.base_grant {
                retire_grant(home, &record.base_grant, None)?;
            }
            return Ok(RecoveryAction::HeldUnverified);
        }

        let next_already_retired =
            next_grant != record.base_grant && is_grant_retired(home, &next_grant)?;
        if next_already_retired {
            // Do not overwrite live accounts with a successor token that was already retired.
            retire_grant(home, &record.base_grant, Some(&next_grant))?;
            if record
                .targets
                .iter()
                .any(|t| t.store == CredentialStoreKind::Native)
            {
                return Ok(RecoveryAction::HeldNativeTarget);
            }
            if any_store_holds_grant(home, &record.issuer, &record.base_grant)? {
                return Ok(RecoveryAction::HeldUnsettled);
            }
            delete_wal_record(home, &record.base_grant)?;
            return Ok(RecoveryAction::CleanedUpOrphaned);
        }

        let mut applied = 0;
        let mut already_applied = 0;
        let mut skipped_logged_out = 0;
        let mut skipped_replaced = 0;
        let mut has_native = false;

        for target in &record.targets {
            match apply_rotated_target(home, record, target, next, ownership)? {
                TargetApplyResult::Applied => applied += 1,
                TargetApplyResult::AlreadyApplied => already_applied += 1,
                TargetApplyResult::SkippedLoggedOut => skipped_logged_out += 1,
                TargetApplyResult::SkippedReplaced => skipped_replaced += 1,
                TargetApplyResult::DeferredNative => has_native = true,
            }
        }

        if next_grant != record.base_grant {
            retire_grant(home, &record.base_grant, Some(&next_grant))?;
        }
        if has_native {
            // Native CLI login lives outside Layer-2 scope; keep WAL until its owner settles it.
            return Ok(RecoveryAction::HeldNativeTarget);
        }
        if next_grant != record.base_grant
            && any_store_holds_grant(home, &record.issuer, &record.base_grant)?
        {
            return Ok(RecoveryAction::HeldUnsettled);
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
    let mut has_native = false;

    for target in &record.targets {
        match mark_uncertain_target(home, &record.issuer, &record.base_grant, target, ownership)? {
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
            UncertainMarkResult::DeferredNative => {
                has_native = true;
                still_holding_base = true;
            }
        }
    }

    retire_grant(home, &record.base_grant, None)?;

    if has_native {
        return Ok(RecoveryAction::HeldNativeTarget);
    }

    if !still_holding_base && !any_store_holds_grant(home, &record.issuer, &record.base_grant)? {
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

pub fn recover_all_wal_records(
    home: &Path,
    ownership: &OwnershipClaim,
) -> Result<RecoverySummary, CredentialError> {
    verify_shared_ownership(home, ownership)?;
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
                    WalRead::Record(fresh) => match settle_wal_record(home, &fresh, ownership)? {
                        RecoveryAction::RecoveredRotated { .. }
                        | RecoveryAction::CleanedUpOrphaned => summary.settled += 1,
                        RecoveryAction::BlockedUncertain { .. }
                        | RecoveryAction::HeldUnverified
                        | RecoveryAction::HeldNativeTarget
                        | RecoveryAction::HeldUnsettled => summary.held += 1,
                    },
                }
            }
        }
    }
    Ok(summary)
}

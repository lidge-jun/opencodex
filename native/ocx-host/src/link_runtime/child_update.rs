use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub use super::child_update_journal::{
    BackoffRecord, ChildUpdateDispatchJournal, ChildUpdateError, DISPATCH_JOURNAL_SCHEMA,
    DISPATCH_JOURNAL_VERSION, DispatchJournalEntry, DispatchOutcome, DispatchPhase,
    DispatchPhaseKind, MAX_DISPATCH_JOURNAL_BYTES, MAX_RETAINED_SETTLED_ENTRIES,
    dispatch_idempotency_key, is_valid_batch_id, prune_settled_entries, read_dispatch_journal,
    write_dispatch_journal,
};
use super::store::RemotePlatform;
use super::validation::{StrictSemver, is_valid_link_id};

pub const BACKOFF_MIN_MS: u64 = 300_000;
pub const BACKOFF_MAX_MS: u64 = 21_600_000;
pub const DEFAULT_MAX_AUTO_ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChildUpdateMode {
    Off,
    Notify,
    AutoWhenIdle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateTrigger {
    Auto,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateBackoffConfig {
    pub min_ms: u64,
    pub max_ms: u64,
    pub max_auto_attempts: u32,
}

impl Default for UpdateBackoffConfig {
    fn default() -> Self {
        Self {
            min_ms: BACKOFF_MIN_MS,
            max_ms: BACKOFF_MAX_MS,
            max_auto_attempts: DEFAULT_MAX_AUTO_ATTEMPTS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionGuardOutcome {
    Eligible,
    UpToDate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateRefusalReason {
    InvalidVersion,
    TargetAheadOfHome,
    ChildAheadOfHome,
    TargetMismatchWithHome,
    DowngradeRefused,
    PolicyOff,
    PolicyNotifyOnly,
    WindowsManualOnly,
    ChildBusy,
    TargetFailedBefore,
    BackoffActive { next_eligible_at_ms: i64 },
    AttemptLimitReached,
    AlreadyJournaled { phase: DispatchPhaseKind },
}

/// Enforces that a Child is never updated ahead of the Home version, nor downgraded.
pub fn check_child_update_version(
    home_version: &str,
    child_current_version: &str,
    proposed_target_version: &str,
) -> Result<VersionGuardOutcome, UpdateRefusalReason> {
    let home = StrictSemver::parse(home_version).ok_or(UpdateRefusalReason::InvalidVersion)?;
    let child =
        StrictSemver::parse(child_current_version).ok_or(UpdateRefusalReason::InvalidVersion)?;
    let target =
        StrictSemver::parse(proposed_target_version).ok_or(UpdateRefusalReason::InvalidVersion)?;

    if target > home {
        return Err(UpdateRefusalReason::TargetAheadOfHome);
    }
    if child > home {
        return Err(UpdateRefusalReason::ChildAheadOfHome);
    }
    if target < child {
        return Err(UpdateRefusalReason::DowngradeRefused);
    }
    if child == home {
        return Ok(VersionGuardOutcome::UpToDate);
    }
    if target != home {
        return Err(UpdateRefusalReason::TargetMismatchWithHome);
    }
    Ok(VersionGuardOutcome::Eligible)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DispatchContext<'a> {
    pub batch_id: &'a str,
    pub home_version: &'a str,
    pub mode: ChildUpdateMode,
    pub trigger: UpdateTrigger,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildUpdateCandidate {
    pub link_id: String,
    pub current_version: String,
    pub target_version: String,
    pub platform: RemotePlatform,
    pub idle: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchPermit {
    pub idempotency_key: String,
    pub batch_id: String,
    pub link_id: String,
    pub target_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareDispatchResult {
    ReadyToSend(DispatchPermit),
    UpToDate,
    Skipped(UpdateRefusalReason),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryItem {
    pub idempotency_key: String,
    pub batch_id: String,
    pub link_id: String,
    pub target_version: String,
    pub phase: DispatchPhaseKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchDispatchSummary {
    pub batch_id: String,
    pub dispatched_links: Vec<String>,
    pub skipped: Vec<(String, UpdateRefusalReason)>,
    pub up_to_date: Vec<String>,
}

/// Crash-safe coordinator enforcing version guard, failed-target suppression, bounded backoff,
/// and durable intent-before-send journaling across Home restarts.
pub struct ChildUpdateCoordinator {
    journal_path: PathBuf,
    journal: ChildUpdateDispatchJournal,
    backoff_config: UpdateBackoffConfig,
}

impl ChildUpdateCoordinator {
    pub fn open(
        journal_path: impl Into<PathBuf>,
        backoff_config: UpdateBackoffConfig,
    ) -> Result<Self, ChildUpdateError> {
        let journal_path = journal_path.into();
        let journal = read_dispatch_journal(&journal_path)?;
        Ok(Self {
            journal_path,
            journal,
            backoff_config,
        })
    }

    pub fn journal(&self) -> &ChildUpdateDispatchJournal {
        &self.journal
    }

    pub fn suppressed_target(&self, link_id: &str) -> Option<&str> {
        self.journal
            .suppressed_targets
            .get(link_id)
            .map(String::as_str)
    }

    pub fn backoff_for(&self, link_id: &str) -> Option<&BackoffRecord> {
        self.journal.backoffs.get(link_id)
    }

    pub fn unsettled_dispatches_for_recovery(&self) -> Vec<RecoveryItem> {
        self.journal
            .entries
            .iter()
            .filter(|entry| entry.phase.is_unsettled())
            .map(|entry| RecoveryItem {
                idempotency_key: entry.idempotency_key.clone(),
                batch_id: entry.batch_id.clone(),
                link_id: entry.link_id.clone(),
                target_version: entry.target_version.clone(),
                phase: entry.phase.kind(),
            })
            .collect()
    }

    /// Validates all update policies and persists `IntentPersisted` durably BEFORE returning a permit.
    pub fn prepare_dispatch(
        &mut self,
        ctx: DispatchContext<'_>,
        candidate: &ChildUpdateCandidate,
    ) -> Result<PrepareDispatchResult, ChildUpdateError> {
        if !is_valid_batch_id(ctx.batch_id) {
            return Err(ChildUpdateError::InvalidJournal(
                "invalid batch_id".to_owned(),
            ));
        }
        if !is_valid_link_id(&candidate.link_id) {
            return Err(ChildUpdateError::InvalidJournal(format!(
                "invalid link_id {}",
                candidate.link_id
            )));
        }
        if let Some(refusal) = check_mode_and_activity(ctx.mode, ctx.trigger, candidate) {
            return Ok(PrepareDispatchResult::Skipped(refusal));
        }
        match check_child_update_version(
            ctx.home_version,
            &candidate.current_version,
            &candidate.target_version,
        ) {
            Ok(VersionGuardOutcome::UpToDate) => return Ok(PrepareDispatchResult::UpToDate),
            Err(refusal) => return Ok(PrepareDispatchResult::Skipped(refusal)),
            Ok(VersionGuardOutcome::Eligible) => {}
        }

        if ctx.trigger == UpdateTrigger::Auto
            && let Some(refusal) = self.check_auto_gates(candidate, ctx.now_ms)
        {
            return Ok(PrepareDispatchResult::Skipped(refusal));
        }

        let key =
            dispatch_idempotency_key(ctx.batch_id, &candidate.link_id, &candidate.target_version);
        if let Some(existing) = self.journal.entries.iter().find(|entry| {
            entry.idempotency_key == key
                || (entry.link_id == candidate.link_id && entry.phase.is_unsettled())
        }) {
            return Ok(PrepareDispatchResult::Skipped(
                UpdateRefusalReason::AlreadyJournaled {
                    phase: existing.phase.kind(),
                },
            ));
        }

        let mut next = self.journal.clone();
        if ctx.trigger == UpdateTrigger::Manual {
            next.suppressed_targets.remove(&candidate.link_id);
        }

        next.entries.push(DispatchJournalEntry {
            idempotency_key: key.clone(),
            batch_id: ctx.batch_id.to_owned(),
            link_id: candidate.link_id.clone(),
            home_version: ctx.home_version.to_owned(),
            target_version: candidate.target_version.clone(),
            from_version: Some(candidate.current_version.clone()),
            phase: DispatchPhase::IntentPersisted,
            created_at_ms: ctx.now_ms,
            updated_at_ms: ctx.now_ms,
        });
        write_dispatch_journal(&self.journal_path, &next)?;
        self.journal = next;

        Ok(PrepareDispatchResult::ReadyToSend(DispatchPermit {
            idempotency_key: key,
            batch_id: ctx.batch_id.to_owned(),
            link_id: candidate.link_id.clone(),
            target_version: candidate.target_version.clone(),
        }))
    }

    pub fn mark_dispatched(
        &mut self,
        permit: &DispatchPermit,
        now_ms: i64,
    ) -> Result<(), ChildUpdateError> {
        let mut next = self.journal.clone();
        let entry = next
            .entries
            .iter_mut()
            .find(|e| e.idempotency_key == permit.idempotency_key)
            .ok_or_else(|| ChildUpdateError::UnknownDispatch(permit.idempotency_key.clone()))?;
        match entry.phase {
            DispatchPhase::IntentPersisted => {
                entry.phase = DispatchPhase::Dispatched;
                entry.updated_at_ms = now_ms;
                write_dispatch_journal(&self.journal_path, &next)?;
                self.journal = next;
                Ok(())
            }
            DispatchPhase::Dispatched => Ok(()),
            DispatchPhase::Settled { .. } => Err(ChildUpdateError::InvalidPhaseTransition {
                idempotency_key: permit.idempotency_key.clone(),
                from: DispatchPhaseKind::Settled,
                to: DispatchPhaseKind::Dispatched,
            }),
        }
    }

    pub fn settle_dispatch(
        &mut self,
        permit: &DispatchPermit,
        outcome: DispatchOutcome,
        now_ms: i64,
    ) -> Result<(), ChildUpdateError> {
        let mut next = self.journal.clone();
        let (link_id, target_version) = {
            let entry = next
                .entries
                .iter_mut()
                .find(|e| e.idempotency_key == permit.idempotency_key)
                .ok_or_else(|| ChildUpdateError::UnknownDispatch(permit.idempotency_key.clone()))?;
            if matches!(entry.phase, DispatchPhase::Settled { .. }) {
                return Ok(());
            }
            entry.phase = DispatchPhase::Settled { outcome };
            entry.updated_at_ms = now_ms;
            (entry.link_id.clone(), entry.target_version.clone())
        };
        apply_outcome_policy(
            &mut next,
            self.backoff_config,
            &link_id,
            &target_version,
            outcome,
            now_ms,
        );
        prune_settled_entries(&mut next);
        write_dispatch_journal(&self.journal_path, &next)?;
        self.journal = next;
        Ok(())
    }

    /// Dispatches a multi-child batch while persisting intent for each child before invoking `send_fn`.
    pub fn dispatch_batch<F>(
        &mut self,
        ctx: DispatchContext<'_>,
        candidates: &[ChildUpdateCandidate],
        mut send_fn: F,
    ) -> Result<BatchDispatchSummary, ChildUpdateError>
    where
        F: FnMut(&DispatchPermit) -> Option<DispatchOutcome>,
    {
        let mut summary = BatchDispatchSummary {
            batch_id: ctx.batch_id.to_owned(),
            dispatched_links: Vec::new(),
            skipped: Vec::new(),
            up_to_date: Vec::new(),
        };
        for candidate in candidates {
            match self.prepare_dispatch(ctx, candidate)? {
                PrepareDispatchResult::UpToDate => {
                    summary.up_to_date.push(candidate.link_id.clone());
                }
                PrepareDispatchResult::Skipped(reason) => {
                    summary.skipped.push((candidate.link_id.clone(), reason));
                }
                PrepareDispatchResult::ReadyToSend(permit) => {
                    let outcome = send_fn(&permit);
                    self.mark_dispatched(&permit, ctx.now_ms)?;
                    summary.dispatched_links.push(permit.link_id.clone());
                    if let Some(final_outcome) = outcome {
                        self.settle_dispatch(&permit, final_outcome, ctx.now_ms)?;
                    }
                }
            }
        }
        Ok(summary)
    }

    fn check_auto_gates(
        &self,
        candidate: &ChildUpdateCandidate,
        now_ms: i64,
    ) -> Option<UpdateRefusalReason> {
        if self
            .journal
            .suppressed_targets
            .get(&candidate.link_id)
            .is_some_and(|v| v == &candidate.target_version)
        {
            return Some(UpdateRefusalReason::TargetFailedBefore);
        }
        if let Some(backoff) = self.journal.backoffs.get(&candidate.link_id)
            && backoff.target_version == candidate.target_version
        {
            if backoff.attempts >= self.backoff_config.max_auto_attempts {
                return Some(UpdateRefusalReason::AttemptLimitReached);
            }
            if now_ms < backoff.next_eligible_at_ms {
                return Some(UpdateRefusalReason::BackoffActive {
                    next_eligible_at_ms: backoff.next_eligible_at_ms,
                });
            }
        }
        None
    }
}

fn apply_outcome_policy(
    journal: &mut ChildUpdateDispatchJournal,
    backoff_config: UpdateBackoffConfig,
    link_id: &str,
    target_version: &str,
    outcome: DispatchOutcome,
    now_ms: i64,
) {
    match outcome {
        DispatchOutcome::Succeeded | DispatchOutcome::UpToDate => {
            journal.suppressed_targets.remove(link_id);
            journal.backoffs.remove(link_id);
        }
        DispatchOutcome::Busy => {}
        DispatchOutcome::Failed { suppress_target } => {
            if suppress_target {
                journal
                    .suppressed_targets
                    .insert(link_id.to_owned(), target_version.to_owned());
            }
            grow_backoff(journal, backoff_config, link_id, target_version, now_ms);
        }
        DispatchOutcome::Offline | DispatchOutcome::Refused | DispatchOutcome::Uncertain => {
            grow_backoff(journal, backoff_config, link_id, target_version, now_ms);
        }
    }
}

fn grow_backoff(
    journal: &mut ChildUpdateDispatchJournal,
    backoff_config: UpdateBackoffConfig,
    link_id: &str,
    target_version: &str,
    now_ms: i64,
) {
    let min_ms = backoff_config.min_ms.max(1);
    let max_ms = backoff_config.max_ms.max(min_ms);
    let prev = journal
        .backoffs
        .get(link_id)
        .filter(|b| b.target_version == target_version);
    let delay_ms = match prev {
        Some(p) if p.delay_ms > 0 => p.delay_ms.saturating_mul(2).min(max_ms),
        _ => min_ms,
    };
    let attempts = prev.map_or(1, |p| p.attempts.saturating_add(1));
    journal.backoffs.insert(
        link_id.to_owned(),
        BackoffRecord {
            target_version: target_version.to_owned(),
            delay_ms,
            next_eligible_at_ms: now_ms.saturating_add(i64::try_from(delay_ms).unwrap_or(i64::MAX)),
            attempts,
        },
    );
}

fn check_mode_and_activity(
    mode: ChildUpdateMode,
    trigger: UpdateTrigger,
    candidate: &ChildUpdateCandidate,
) -> Option<UpdateRefusalReason> {
    if trigger != UpdateTrigger::Auto {
        return None;
    }
    match mode {
        ChildUpdateMode::Off => Some(UpdateRefusalReason::PolicyOff),
        ChildUpdateMode::Notify => Some(UpdateRefusalReason::PolicyNotifyOnly),
        ChildUpdateMode::AutoWhenIdle => {
            if candidate.platform == RemotePlatform::Windows {
                Some(UpdateRefusalReason::WindowsManualOnly)
            } else if !candidate.idle {
                Some(UpdateRefusalReason::ChildBusy)
            } else {
                None
            }
        }
    }
}

//! Pure multi-account pool selection. No I/O, clock, or randomness: the caller passes the
//! current time and keeps the state, so equal requests always give equal decisions.
//!
//! Ties and rotation use account id order (UTF-8 bytes), never the input order.
//! The JSON wire format is camelCase with snake_case enum values, like [`crate::usage_types`].

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::usage_types::{ModelFamily, QuotaStatus, QuotaWindow, UnifiedAccountQuota};

/// Accounts one turn may move on to after HTTP 429 answers, unless the request says otherwise.
pub const DEFAULT_MAX_FAILOVERS: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectionStrategy {
    /// Stay on `stickyAccountId` to keep its prompt cache. Without one, or when it is not
    /// usable, choose like `LeastUsed`.
    #[default]
    StickyCache,
    /// The next usable id after `lastAccountId`, wrapping around.
    RoundRobin,
    /// The most remaining quota for the target. Accounts without quota data come last.
    LeastUsed,
    /// Only `pinnedAccountId`, never another account.
    Pinned,
}

/// The limits a turn draws on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaTarget {
    pub family: ModelFamily,
    /// `None` considers every window of the family.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<QuotaWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolAccount {
    pub id: String,
    /// The latest quota check. An account without one, or whose check failed for a reason
    /// other than its sign-in or eligibility, stays usable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<UnifiedAccountQuota>,
    /// End of the cooldown after an HTTP 429.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolSelectionRequest {
    #[serde(default)]
    pub strategy: SelectionStrategy,
    pub now_ms: u64,
    pub target: QuotaTarget,
    pub accounts: Vec<PoolAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sticky_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_account_id: Option<String>,
    /// Accounts that already answered this turn with HTTP 429.
    #[serde(default)]
    pub attempted_account_ids: Vec<String>,
    #[serde(default = "default_max_failovers")]
    pub max_failovers: u32,
}

fn default_max_failovers() -> u32 {
    DEFAULT_MAX_FAILOVERS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectionReason {
    /// The sticky account was kept.
    Sticky,
    RoundRobin,
    LeastUsed,
    Pinned,
    /// Nothing selected: every candidate was skipped, or there was none.
    NoUsableAccount,
    /// Nothing selected: the turn already used its failovers.
    FailoverLimit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    /// Answered this turn with HTTP 429.
    Attempted,
    NeedsLogin,
    NotEligible,
    Cooldown,
    QuotaExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedAccount {
    pub account_id: String,
    pub reason: SkipReason,
    /// When the account can be used again, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSelectionDecision {
    /// `null` when no account may be used.
    pub account_id: Option<String>,
    pub reason: SelectionReason,
    /// Accounts the pre-flight check ruled out, in id order.
    pub skipped: Vec<SkippedAccount>,
    /// Without a selection, the earliest known time a skipped account can be used again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolRequestError {
    EmptyAccountId,
    DuplicateAccountId,
    MissingPinnedAccountId,
    UnknownPinnedAccountId,
    /// A failed account that is not part of the request.
    UnknownFailedAccountId,
}

impl fmt::Display for PoolRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::EmptyAccountId => "an account id is empty",
            Self::DuplicateAccountId => "two accounts have the same id",
            Self::MissingPinnedAccountId => "the pinned strategy needs pinnedAccountId",
            Self::UnknownPinnedAccountId => "pinnedAccountId is not in accounts",
            Self::UnknownFailedAccountId => "the failed account is not in accounts",
        })
    }
}

impl std::error::Error for PoolRequestError {}

/// Choose the account for the next attempt of a turn.
pub fn select_account(
    request: &PoolSelectionRequest,
) -> Result<PoolSelectionDecision, PoolRequestError> {
    let mut candidates: Vec<&PoolAccount> = request.accounts.iter().collect();
    candidates.sort_by(|a, b| a.id.cmp(&b.id));
    if candidates.iter().any(|account| account.id.is_empty()) {
        return Err(PoolRequestError::EmptyAccountId);
    }
    if candidates.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return Err(PoolRequestError::DuplicateAccountId);
    }
    if request.strategy == SelectionStrategy::Pinned {
        let pinned = request
            .pinned_account_id
            .as_deref()
            .ok_or(PoolRequestError::MissingPinnedAccountId)?;
        candidates.retain(|account| account.id == pinned);
        if candidates.is_empty() {
            return Err(PoolRequestError::UnknownPinnedAccountId);
        }
    }

    let mut usable = Vec::new();
    let mut skipped = Vec::new();
    for account in candidates {
        match preflight(account, request) {
            Some(skip) => skipped.push(skip),
            None => usable.push(account),
        }
    }

    let attempts: BTreeSet<&str> = request
        .attempted_account_ids
        .iter()
        .map(String::as_str)
        .collect();
    let limit_reached = attempts.len() as u64 > u64::from(request.max_failovers);
    let choice = if limit_reached {
        None
    } else {
        choose(request, &usable)
    };
    Ok(match choice {
        Some((account, reason)) => PoolSelectionDecision {
            account_id: Some(account.id.clone()),
            reason,
            skipped,
            retry_at_ms: None,
        },
        None => PoolSelectionDecision {
            account_id: None,
            reason: if limit_reached {
                SelectionReason::FailoverLimit
            } else {
                SelectionReason::NoUsableAccount
            },
            retry_at_ms: skipped.iter().filter_map(|skip| skip.retry_at_ms).min(),
            skipped,
        },
    })
}

/// Record an HTTP 429 from `failed_account_id` and choose where the same turn goes next.
///
/// The account cools down until `cooldown_until_ms` and is not tried again this turn. Once
/// more than `max_failovers` accounts have failed the decision selects nothing, so a turn
/// makes at most `max_failovers + 1` attempts. The updated request also carries the cooldown
/// into later turns, for which the caller clears `attempted_account_ids`.
pub fn fail_over_after_429(
    request: &mut PoolSelectionRequest,
    failed_account_id: &str,
    cooldown_until_ms: u64,
) -> Result<PoolSelectionDecision, PoolRequestError> {
    let failed = request
        .accounts
        .iter_mut()
        .find(|account| account.id == failed_account_id)
        .ok_or(PoolRequestError::UnknownFailedAccountId)?;
    // A shorter hint never ends a longer cooldown early.
    failed.cooldown_until_ms = failed.cooldown_until_ms.max(Some(cooldown_until_ms));
    if !request
        .attempted_account_ids
        .iter()
        .any(|id| id == failed_account_id)
    {
        request
            .attempted_account_ids
            .push(failed_account_id.to_string());
    }
    select_account(request)
}

/// Why `account` cannot take the next attempt, or `None` when it can.
fn preflight(account: &PoolAccount, request: &PoolSelectionRequest) -> Option<SkippedAccount> {
    let cooldown = account
        .cooldown_until_ms
        .filter(|until| *until > request.now_ms);
    let exhausted = exhausted_until(account, request);
    let status = account.quota.as_ref().map(|quota| quota.status);
    let reason = if request.attempted_account_ids.contains(&account.id) {
        SkipReason::Attempted
    } else if status == Some(QuotaStatus::NeedsLogin) {
        SkipReason::NeedsLogin
    } else if status == Some(QuotaStatus::NotEligible) {
        SkipReason::NotEligible
    } else if cooldown.is_some() {
        SkipReason::Cooldown
    } else if exhausted.is_some() {
        SkipReason::QuotaExhausted
    } else {
        return None;
    };
    let retry_at_ms = match (status, exhausted) {
        // Time does not repair a sign-in, and an unknown reset has no time.
        (Some(QuotaStatus::NeedsLogin | QuotaStatus::NotEligible), _) | (_, Some(None)) => None,
        (_, Some(Some(reset))) => Some(cooldown.map_or(reset, |until| until.max(reset))),
        (_, None) => cooldown,
    };
    Some(SkippedAccount {
        account_id: account.id.clone(),
        reason,
        retry_at_ms,
    })
}

/// `Some` when the provider refuses the account or a target bucket has nothing left, holding
/// the time all of that has ended if every time is known.
fn exhausted_until(account: &PoolAccount, request: &PoolSelectionRequest) -> Option<Option<u64>> {
    let quota = answered_quota(account)?;
    quota
        .buckets_for(request.target.family, request.target.window)
        .filter(|bucket| bucket.remaining_at(request.now_ms) <= 0.0)
        .map(|bucket| bucket.reset_at_ms)
        .chain(
            quota
                .refusal_at(request.now_ms)
                .map(|refused| refused.until_ms),
        )
        .reduce(|a, b| a.zip(b).map(|(a, b)| a.max(b)))
}

/// The tightest remaining fraction of the target, or `None` without quota data for it.
fn remaining(account: &PoolAccount, request: &PoolSelectionRequest) -> Option<f64> {
    answered_quota(account)?
        .buckets_for(request.target.family, request.target.window)
        .map(|bucket| bucket.remaining_at(request.now_ms))
        .min_by(f64::total_cmp)
}

fn answered_quota(account: &PoolAccount) -> Option<&UnifiedAccountQuota> {
    account
        .quota
        .as_ref()
        .filter(|quota| quota.status == QuotaStatus::Ok)
}

/// Apply the strategy to the usable accounts, which are in id order.
fn choose<'a>(
    request: &PoolSelectionRequest,
    usable: &[&'a PoolAccount],
) -> Option<(&'a PoolAccount, SelectionReason)> {
    match request.strategy {
        SelectionStrategy::StickyCache => usable
            .iter()
            .find(|account| Some(&account.id) == request.sticky_account_id.as_ref())
            .map(|account| (*account, SelectionReason::Sticky))
            .or_else(|| least_used(request, usable)),
        SelectionStrategy::RoundRobin => usable
            .iter()
            .find(|account| Some(&account.id) > request.last_account_id.as_ref())
            .or_else(|| usable.first())
            .map(|account| (*account, SelectionReason::RoundRobin)),
        SelectionStrategy::LeastUsed => least_used(request, usable),
        SelectionStrategy::Pinned => usable
            .first()
            .map(|account| (*account, SelectionReason::Pinned)),
    }
}

fn least_used<'a>(
    request: &PoolSelectionRequest,
    usable: &[&'a PoolAccount],
) -> Option<(&'a PoolAccount, SelectionReason)> {
    // Most remaining first, unknown last. The first of equals wins, which is the lowest id.
    let order =
        |a: &&&PoolAccount, b: &&&PoolAccount| match (remaining(a, request), remaining(b, request))
        {
            (Some(a), Some(b)) => b.total_cmp(&a),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        };
    usable
        .iter()
        .min_by(order)
        .map(|account| (*account, SelectionReason::LeastUsed))
}

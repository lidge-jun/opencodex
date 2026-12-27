//! Pure multi-account pool selection with integrated circuit-breaker preflight.
//!
//! No I/O, clock, or randomness: callers pass `now_ms` and state. Account ordering and
//! tie-breaking use UTF-8 byte order on `account.id`, never input order.

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::circuit_breaker::{
    CircuitBreakerConfig, CircuitBreakerSnapshot, CircuitState, peek_availability,
};
use crate::quota::{
    MAX_SAFE_JS_INTEGER, ModelFamily, QuotaStatus, QuotaWindow, UnifiedAccountQuota,
};

/// Accounts one turn may fail over to after HTTP 429 answers by default.
pub const DEFAULT_MAX_FAILOVERS: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectionStrategy {
    #[default]
    StickyCache,
    RoundRobin,
    LeastUsed,
    Pinned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaTarget {
    pub family: ModelFamily,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<QuotaWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolAccount {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<UnifiedAccountQuota>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub circuit: Option<CircuitBreakerSnapshot>,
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
    #[serde(default)]
    pub attempted_account_ids: Vec<String>,
    #[serde(default = "default_max_failovers")]
    pub max_failovers: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub circuit_config: Option<CircuitBreakerConfig>,
}

fn default_max_failovers() -> u32 {
    DEFAULT_MAX_FAILOVERS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectionReason {
    Sticky,
    RoundRobin,
    LeastUsed,
    Pinned,
    NoUsableAccount,
    FailoverLimit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    Attempted,
    NeedsLogin,
    NotEligible,
    CircuitOpen,
    Cooldown,
    QuotaExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedAccount {
    pub account_id: String,
    pub reason: SkipReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSelectionDecision {
    pub account_id: Option<String>,
    pub reason: SelectionReason,
    pub skipped: Vec<SkippedAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PoolRequestError {
    EmptyAccountId,
    DuplicateAccountId,
    MissingPinnedAccountId,
    UnknownPinnedAccountId,
    UnknownFailedAccountId,
    InvalidCircuitConfig,
    UnsafeInteger,
}

impl fmt::Display for PoolRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::EmptyAccountId => "an account id is empty",
            Self::DuplicateAccountId => "two accounts have the same id",
            Self::MissingPinnedAccountId => "the pinned strategy needs pinnedAccountId",
            Self::UnknownPinnedAccountId => "pinnedAccountId is not in accounts",
            Self::UnknownFailedAccountId => "the failed account is not in accounts",
            Self::InvalidCircuitConfig => "circuitConfig or account circuit snapshot is invalid",
            Self::UnsafeInteger => "timestamp exceeds JavaScript MAX_SAFE_INTEGER",
        })
    }
}

impl std::error::Error for PoolRequestError {}

/// Choose the account for the next attempt of a turn.
pub fn select_account(
    request: &PoolSelectionRequest,
) -> Result<PoolSelectionDecision, PoolRequestError> {
    if request.now_ms > MAX_SAFE_JS_INTEGER {
        return Err(PoolRequestError::UnsafeInteger);
    }
    let circuit_config = request.circuit_config.unwrap_or_default();
    circuit_config
        .validate()
        .map_err(|_| PoolRequestError::InvalidCircuitConfig)?;

    let mut candidates: Vec<&PoolAccount> = request.accounts.iter().collect();
    candidates.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));

    if candidates.iter().any(|account| account.id.is_empty()) {
        return Err(PoolRequestError::EmptyAccountId);
    }
    if candidates.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return Err(PoolRequestError::DuplicateAccountId);
    }
    for account in &candidates {
        if account
            .cooldown_until_ms
            .is_some_and(|ms| ms > MAX_SAFE_JS_INTEGER)
        {
            return Err(PoolRequestError::UnsafeInteger);
        }
        if let Some(quota) = &account.quota
            && (quota.checked_at_ms > MAX_SAFE_JS_INTEGER
                || quota.groups.iter().flat_map(|g| &g.buckets).any(|b| {
                    b.reset_at_ms.is_some_and(|ms| ms > MAX_SAFE_JS_INTEGER)
                        || !b.remaining_fraction.is_finite()
                }))
        {
            return Err(PoolRequestError::UnsafeInteger);
        }
        if let Some(circuit) = &account.circuit {
            circuit
                .validate()
                .map_err(|_| PoolRequestError::InvalidCircuitConfig)?;
        }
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
        match preflight(account, request, &circuit_config)? {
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

/// Record an HTTP 429 from `failed_account_id` and select the next candidate for this turn.
pub fn fail_over_after_429(
    request: &mut PoolSelectionRequest,
    failed_account_id: &str,
    cooldown_until_ms: u64,
) -> Result<PoolSelectionDecision, PoolRequestError> {
    if cooldown_until_ms > MAX_SAFE_JS_INTEGER {
        return Err(PoolRequestError::UnsafeInteger);
    }
    let failed = request
        .accounts
        .iter_mut()
        .find(|account| account.id == failed_account_id)
        .ok_or(PoolRequestError::UnknownFailedAccountId)?;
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

enum CircuitBlock {
    NotBlocked,
    OpenUntil(u64),
    UnknownEta,
}

fn check_circuit_block(
    account: &PoolAccount,
    config: &CircuitBreakerConfig,
    now_ms: u64,
) -> Result<CircuitBlock, PoolRequestError> {
    let Some(snapshot) = &account.circuit else {
        return Ok(CircuitBlock::NotBlocked);
    };
    let availability = peek_availability(snapshot, config, now_ms)
        .map_err(|_| PoolRequestError::InvalidCircuitConfig)?;
    if availability.available {
        return Ok(CircuitBlock::NotBlocked);
    }
    Ok(
        match (availability.effective_state, availability.retry_at_ms) {
            (CircuitState::Open, Some(until)) => CircuitBlock::OpenUntil(until),
            _ => CircuitBlock::UnknownEta,
        },
    )
}

fn preflight(
    account: &PoolAccount,
    request: &PoolSelectionRequest,
    circuit_config: &CircuitBreakerConfig,
) -> Result<Option<SkippedAccount>, PoolRequestError> {
    let cooldown = account
        .cooldown_until_ms
        .filter(|until| *until > request.now_ms);
    let circuit_block = check_circuit_block(account, circuit_config, request.now_ms)?;
    let exhausted = exhausted_until(account, request);
    let status = account.quota.as_ref().map(|quota| quota.status);

    let reason = if request.attempted_account_ids.contains(&account.id) {
        SkipReason::Attempted
    } else if status == Some(QuotaStatus::NeedsLogin) {
        SkipReason::NeedsLogin
    } else if status == Some(QuotaStatus::NotEligible) {
        SkipReason::NotEligible
    } else if !matches!(circuit_block, CircuitBlock::NotBlocked) {
        SkipReason::CircuitOpen
    } else if cooldown.is_some() {
        SkipReason::Cooldown
    } else if exhausted.is_some() {
        SkipReason::QuotaExhausted
    } else {
        return Ok(None);
    };

    let retry_at_ms = match (status, circuit_block, exhausted) {
        (Some(QuotaStatus::NeedsLogin | QuotaStatus::NotEligible), _, _)
        | (_, CircuitBlock::UnknownEta, _)
        | (_, _, Some(None)) => None,
        (_, CircuitBlock::OpenUntil(until), Some(Some(reset))) => {
            Some(cooldown.map_or(until.max(reset), |cd| cd.max(until).max(reset)))
        }
        (_, CircuitBlock::OpenUntil(until), None) => {
            Some(cooldown.map_or(until, |cd| cd.max(until)))
        }
        (_, CircuitBlock::NotBlocked, Some(Some(reset))) => {
            Some(cooldown.map_or(reset, |cd| cd.max(reset)))
        }
        (_, CircuitBlock::NotBlocked, None) => cooldown,
    };

    Ok(Some(SkippedAccount {
        account_id: account.id.clone(),
        reason,
        retry_at_ms,
    }))
}

fn exhausted_until(account: &PoolAccount, request: &PoolSelectionRequest) -> Option<Option<u64>> {
    let quota = answered_quota(account)?;
    quota
        .buckets_for(request.target.family, request.target.window)
        .filter(|bucket| bucket.remaining_at(request.now_ms) <= 0.0)
        .map(|bucket| bucket.reset_at_ms)
        .reduce(|a, b| a.zip(b).map(|(a, b)| a.max(b)))
}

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
            .find(|account| {
                request
                    .last_account_id
                    .as_deref()
                    .is_none_or(|last| account.id.as_bytes() > last.as_bytes())
            })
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

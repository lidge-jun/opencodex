//! Pure zero-I/O pooled quota window normalization matching `src/quota-pool/pooled.ts`.
//!
//! Freshness bound (`30m`) and elapsed reset filtering (`reset_at_ms <= now_ms`) drop stale or
//! expired windows so unknown never averages in as `0%`. Utilization ratios are strictly clamped
//! to `[0.0, 1.0]` and reset timestamps are normalized to positive epoch milliseconds.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::quota::agy::MAX_SAFE_JS_INTEGER;
use crate::quota::wire::{
    checked_percent, format_iso_ms, norm_zero, parse_iso_timestamp_i64, percent_to_ratio,
};

/// 30-minute freshness window shared with `CODEX_CAPACITY_MAX_QUOTA_AGE_MS`.
pub const CODEX_CAPACITY_MAX_QUOTA_AGE_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPoolWindowKind {
    #[serde(rename = "burst_5h")]
    Burst5h,
    Daily,
    Weekly,
    Monthly,
    Credits,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPoolSource {
    Measured,
    Header,
    Estimated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPoolUnit {
    Requests,
    Tokens,
    Credits,
    Usd,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PooledWindowInput {
    pub id: String,
    pub kind: QuotaPoolWindowKind,
    pub label: String,
    #[serde(default)]
    pub used_percent: Option<f64>,
    #[serde(default)]
    pub used: Option<f64>,
    #[serde(default)]
    pub limit: Option<f64>,
    #[serde(default)]
    pub unit: Option<QuotaPoolUnit>,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub window_seconds: Option<f64>,
    #[serde(default)]
    pub scope_model: Option<String>,
    pub source: QuotaPoolSource,
    pub observed_at: String,
    #[serde(default)]
    pub exhausted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PooledAccountInput {
    pub eligible: bool,
    pub weight: f64,
    pub windows: Vec<PooledWindowInput>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PooledQuotaRequest {
    pub accounts: Vec<PooledAccountInput>,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PooledWindowOutput {
    pub id: String,
    pub kind: QuotaPoolWindowKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utilization_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<QuotaPoolUnit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_model: Option<String>,
    pub source: QuotaPoolSource,
    pub observed_at: String,
    pub observed_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exhausted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PooledQuotaResponse {
    pub windows: Vec<PooledWindowOutput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PooledQuotaError {
    InvalidTimestamp,
}

impl std::fmt::Display for PooledQuotaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidTimestamp => f.write_str("nowMs must be a safe non-negative integer"),
        }
    }
}

impl std::error::Error for PooledQuotaError {}

struct CurrentWindow<'a> {
    raw: &'a PooledWindowInput,
    observed_ms: i64,
    reset_ms: Option<u64>,
}

struct LiveAccount<'a> {
    weight: f64,
    windows: Vec<CurrentWindow<'a>>,
}

struct Group<'a> {
    first: &'a PooledWindowInput,
    entries: Vec<(f64, f64)>,
    oldest_observed_ms: i64,
    earliest_reset_ms: Option<u64>,
    window_seconds: Vec<Option<u64>>,
    units: BTreeSet<Option<u8>>,
}

fn unit_tag(unit: Option<QuotaPoolUnit>) -> Option<u8> {
    unit.map(|u| match u {
        QuotaPoolUnit::Requests => 1,
        QuotaPoolUnit::Tokens => 2,
        QuotaPoolUnit::Credits => 3,
        QuotaPoolUnit::Usd => 4,
    })
}

fn is_current(window: &PooledWindowInput, now_ms: u64) -> Option<CurrentWindow<'_>> {
    let observed_ms = parse_iso_timestamp_i64(window.observed_at.as_str())?;
    let now_i64 = now_ms as i64;
    if now_i64 - observed_ms > CODEX_CAPACITY_MAX_QUOTA_AGE_MS as i64 {
        return None;
    }
    let reset_ms = match window.resets_at.as_deref() {
        Some(raw) => {
            if let Some(parsed) = parse_iso_timestamp_i64(raw) {
                if parsed <= now_i64 {
                    return None;
                }
                u64::try_from(parsed).ok()
            } else {
                None
            }
        }
        None => None,
    };
    Some(CurrentWindow {
        raw: window,
        observed_ms,
        reset_ms,
    })
}

fn only_window_seconds(values: &[Option<u64>]) -> Option<f64> {
    let first = *values.first()?;
    if values.iter().all(|v| *v == first) {
        first.map(f64::from_bits)
    } else {
        None
    }
}

fn averaged(live: &[LiveAccount<'_>]) -> Vec<PooledWindowOutput> {
    let mut order: Vec<String> = Vec::new();
    let mut groups: BTreeMap<String, Group<'_>> = BTreeMap::new();

    for account in live {
        for win in &account.windows {
            let Some(used_pct) = win.raw.used_percent.filter(|v| v.is_finite()) else {
                continue;
            };
            let entry = groups.entry(win.raw.id.clone()).or_insert_with(|| {
                order.push(win.raw.id.clone());
                Group {
                    first: win.raw,
                    entries: Vec::new(),
                    oldest_observed_ms: i64::MAX,
                    earliest_reset_ms: None,
                    window_seconds: Vec::new(),
                    units: BTreeSet::new(),
                }
            });
            entry.entries.push((account.weight, used_pct));
            entry.oldest_observed_ms = entry.oldest_observed_ms.min(win.observed_ms);
            if let Some(reset) = win.reset_ms {
                entry.earliest_reset_ms = Some(
                    entry
                        .earliest_reset_ms
                        .map_or(reset, |prev| prev.min(reset)),
                );
            }
            entry.window_seconds.push(
                win.raw
                    .window_seconds
                    .filter(|v| v.is_finite())
                    .map(|v| norm_zero(v).to_bits()),
            );
            entry.units.insert(unit_tag(win.raw.unit));
        }
    }

    order
        .into_iter()
        .filter_map(|id| {
            let group = groups.remove(&id)?;
            let max_w = group
                .entries
                .iter()
                .map(|(w, _)| *w)
                .fold(0.0_f64, f64::max);
            if !max_w.is_finite() || max_w <= 0.0 {
                return None;
            }
            let mut total_w = 0.0;
            let mut consumed_w = 0.0;
            for &(w, pct) in &group.entries {
                let sw = w / max_w;
                total_w += sw;
                consumed_w += sw * pct;
            }
            let avg = checked_percent((consumed_w / total_w).min(100.0))?;
            let obs_u64 = u64::try_from(group.oldest_observed_ms).ok()?;
            let unit = if group.units.len() == 1 {
                group.first.unit
            } else {
                None
            };
            let window_seconds = only_window_seconds(&group.window_seconds);
            let exhausted = live.iter().all(|account| {
                account
                    .windows
                    .iter()
                    .any(|w| w.raw.id == id && w.raw.exhausted == Some(true))
            });
            Some(PooledWindowOutput {
                id,
                kind: group.first.kind,
                label: group.first.label.clone(),
                used_percent: Some(avg),
                utilization_ratio: Some(percent_to_ratio(avg)),
                unit,
                resets_at: group.earliest_reset_ms.map(format_iso_ms),
                reset_at_ms: group.earliest_reset_ms,
                window_seconds,
                scope_model: group.first.scope_model.clone(),
                source: QuotaPoolSource::Estimated,
                observed_at: format_iso_ms(obs_u64),
                observed_at_ms: obs_u64,
                exhausted: Some(exhausted),
            })
        })
        .collect()
}

fn availability(
    live: &[LiveAccount<'_>],
    scope: Option<&str>,
    label: String,
) -> Option<PooledWindowOutput> {
    let mut oldest_observed_ms = i64::MAX;
    let mut recovery_ms: Option<u64> = None;

    for account in live {
        let blocks: Vec<&CurrentWindow<'_>> = account
            .windows
            .iter()
            .filter(|w| {
                w.raw.exhausted == Some(true)
                    && (w.raw.scope_model.is_none() || w.raw.scope_model.as_deref() == scope)
            })
            .collect();
        if blocks.is_empty() {
            return None;
        }
        let mut account_recovery: Option<u64> = Some(0);
        for block in blocks {
            oldest_observed_ms = oldest_observed_ms.min(block.observed_ms);
            account_recovery = match (account_recovery, block.reset_ms) {
                (Some(prev), Some(r)) => Some(prev.max(r)),
                _ => None,
            };
        }
        if let Some(acc_rec) = account_recovery {
            recovery_ms = Some(recovery_ms.map_or(acc_rec, |prev| prev.min(acc_rec)));
        }
    }

    let obs_u64 = u64::try_from(oldest_observed_ms).ok()?;
    Some(PooledWindowOutput {
        id: match scope {
            None => "availability".to_string(),
            Some(s) => format!("availability:{s}"),
        },
        kind: QuotaPoolWindowKind::Custom,
        label,
        used_percent: None,
        utilization_ratio: None,
        unit: None,
        resets_at: recovery_ms.map(format_iso_ms),
        reset_at_ms: recovery_ms,
        window_seconds: None,
        scope_model: scope.map(str::to_string),
        source: QuotaPoolSource::Estimated,
        observed_at: format_iso_ms(obs_u64),
        observed_at_ms: obs_u64,
        exhausted: Some(true),
    })
}

/// Compute normalized pooled windows for a provider at `now_ms`.
pub fn normalize_pooled_quota(
    req: &PooledQuotaRequest,
) -> Result<PooledQuotaResponse, PooledQuotaError> {
    if req.now_ms > MAX_SAFE_JS_INTEGER {
        return Err(PooledQuotaError::InvalidTimestamp);
    }
    let live: Vec<LiveAccount<'_>> = req
        .accounts
        .iter()
        .filter(|acc| acc.eligible && acc.weight.is_finite() && acc.weight > 0.0)
        .map(|acc| LiveAccount {
            weight: acc.weight,
            windows: acc
                .windows
                .iter()
                .filter_map(|w| is_current(w, req.now_ms))
                .collect(),
        })
        .collect();

    if live.is_empty() {
        return Ok(PooledQuotaResponse { windows: vec![] });
    }

    let mut out = averaged(&live);
    if let Some(overall) = availability(&live, None, "Pool availability".to_string()) {
        out.push(overall);
        return Ok(PooledQuotaResponse { windows: out });
    }

    let mut scope_order: Vec<(String, String)> = Vec::new();
    let mut seen_scopes: BTreeSet<String> = BTreeSet::new();
    for account in &live {
        for win in &account.windows {
            if let Some(scope) = win.raw.scope_model.as_deref()
                && seen_scopes.insert(scope.to_string())
            {
                scope_order.push((scope.to_string(), win.raw.label.clone()));
            }
        }
    }
    for (scope, label) in scope_order {
        let scoped_own = live.iter().all(|account| {
            account.windows.iter().any(|w| {
                w.raw.scope_model.as_deref() == Some(scope.as_str())
                    && w.raw.exhausted == Some(true)
            })
        });
        if scoped_own {
            continue;
        }
        if let Some(blocked) =
            availability(&live, Some(&scope), format!("Pool availability ({label})"))
        {
            out.push(blocked);
        }
    }

    Ok(PooledQuotaResponse { windows: out })
}

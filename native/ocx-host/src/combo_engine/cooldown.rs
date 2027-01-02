//! Deterministic-clock combo cooldown book and unavailable diagnostics
//! matching `src/combos/failover.ts` and `src/combos/resolve.ts`.
#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, UNIX_EPOCH};

use crate::combo_cooldown::{MAX_SERVER_DELAY, parse_retry_after};

use super::{ComboTargetSpec, TargetKey};

pub const DEFAULT_COOLDOWN_MS: u64 = 60_000;
pub const COMBO_REQUEST_RATE_COOLDOWN_MS: u64 = 5_000;
pub const MAX_COOLDOWN_MS: u64 = 600_000;
pub(crate) const MAX_CLIENT_RETRY_AFTER_SECS: u64 = 8 * 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StrictCooldownKind {
    QuotaExhausted,
    Cooldown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetCooldownEntry {
    pub cooldown_until_ms: u64,
    pub revision: u64,
    pub status: Option<u16>,
    pub quota_exhausted: bool,
    pub exhaustion_only: bool,
    pub quota_binding: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CoolTargetOptions<'a> {
    pub retry_after: Option<&'a str>,
    pub reset_at_ms: Option<u64>,
    pub cooldown_ms: Option<u64>,
    pub status: Option<u16>,
    pub account_window_or_provider_scoped: bool,
    pub transient_request_rate_limit: bool,
    pub quota_binding: Option<&'a str>,
    pub exhaustion_only: bool,
}

type CooldownMapKey = (String, TargetKey);

/// Deterministic-clock combo target cooldown book matching `src/combos/failover.ts`.
#[derive(Debug, Default)]
pub struct ComboCooldownBook {
    entries: HashMap<CooldownMapKey, TargetCooldownEntry>,
    next_revision: u64,
}

impl ComboCooldownBook {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cool(
        &mut self,
        combo_id: &str,
        target: &TargetKey,
        now_ms: u64,
        opts: &CoolTargetOptions<'_>,
    ) -> u64 {
        let now_sys = UNIX_EPOCH + Duration::from_millis(now_ms);
        let server_delay_ms = opts
            .retry_after
            .and_then(|v| parse_retry_after(v, now_sys))
            .map(|d| (d.as_millis() as u64).min(MAX_SERVER_DELAY.as_millis() as u64));

        let reset_delay_ms = opts
            .reset_at_ms
            .filter(|&reset| reset > now_ms)
            .map(|reset| reset - now_ms);

        let effective_delay_ms = if let Some(server_ms) = server_delay_ms {
            server_ms.max(1)
        } else {
            let fallback_ms = if opts.account_window_or_provider_scoped {
                MAX_COOLDOWN_MS
            } else if opts.transient_request_rate_limit {
                COMBO_REQUEST_RATE_COOLDOWN_MS
            } else {
                DEFAULT_COOLDOWN_MS
            };
            let local_ms = reset_delay_ms.or(opts.cooldown_ms).unwrap_or(fallback_ms);
            local_ms.clamp(1, MAX_COOLDOWN_MS)
        };

        self.entries
            .retain(|_, entry| entry.cooldown_until_ms > now_ms);
        self.next_revision += 1;
        let revision = self.next_revision;
        let quota_exhausted = opts.quota_binding.is_some() || opts.exhaustion_only;
        self.entries.insert(
            (combo_id.to_owned(), target.clone()),
            TargetCooldownEntry {
                cooldown_until_ms: now_ms.saturating_add(effective_delay_ms),
                revision,
                status: opts.status,
                quota_exhausted,
                exhaustion_only: opts.exhaustion_only,
                quota_binding: opts.quota_binding.map(str::to_owned),
            },
        );
        revision
    }

    pub fn live_entry(
        &self,
        combo_id: &str,
        target: &TargetKey,
        now_ms: u64,
    ) -> Option<&TargetCooldownEntry> {
        let entry = self.entries.get(&(combo_id.to_owned(), target.clone()))?;
        (entry.cooldown_until_ms > now_ms).then_some(entry)
    }

    pub fn is_in_cooldown(&self, combo_id: &str, target: &TargetKey, now_ms: u64) -> bool {
        self.live_entry(combo_id, target, now_ms).is_some()
    }

    pub fn strict_cooldown(
        &self,
        combo_id: &str,
        target: &TargetKey,
        active_binding: Option<&str>,
        now_ms: u64,
    ) -> Option<StrictCooldownKind> {
        let entry = self.live_entry(combo_id, target, now_ms)?;
        if !entry.quota_exhausted {
            return Some(StrictCooldownKind::Cooldown);
        }
        match (active_binding, entry.quota_binding.as_deref()) {
            (Some(active), Some(stored)) if active == stored => {
                Some(StrictCooldownKind::QuotaExhausted)
            }
            _ => None,
        }
    }

    pub fn is_exhaustion_only(&self, combo_id: &str, target: &TargetKey, now_ms: u64) -> bool {
        self.live_entry(combo_id, target, now_ms)
            .is_some_and(|entry| entry.exhaustion_only)
    }

    pub fn revision(&self, combo_id: &str, target: &TargetKey, now_ms: u64) -> Option<u64> {
        self.live_entry(combo_id, target, now_ms)
            .map(|entry| entry.revision)
    }

    pub fn clear_if_unchanged(
        &mut self,
        combo_id: &str,
        target: &TargetKey,
        expected_revision: u64,
    ) -> bool {
        let key = (combo_id.to_owned(), target.clone());
        if self
            .entries
            .get(&key)
            .is_some_and(|entry| entry.revision == expected_revision)
        {
            self.entries.remove(&key);
            return true;
        }
        false
    }

    pub fn sweep_expired(&mut self, now_ms: u64) -> usize {
        let before = self.entries.len();
        self.entries
            .retain(|_, entry| entry.cooldown_until_ms > now_ms);
        before - self.entries.len()
    }

    pub fn earliest_remaining_ms(
        &self,
        combo_id: &str,
        targets: &[ComboTargetSpec],
        now_ms: u64,
    ) -> Option<u64> {
        let mut soonest: Option<u64> = None;
        for target in targets {
            if let Some(entry) = self.live_entry(combo_id, &target.target_key(), now_ms) {
                let remaining = entry.cooldown_until_ms - now_ms;
                soonest = Some(soonest.map_or(remaining, |cur| cur.min(remaining)));
            }
        }
        soonest
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExclusionReason {
    ProviderMissing,
    ProviderDisabled,
    QuotaExhausted,
    Cooldown,
    IneligibleForRequest,
}

impl ExclusionReason {
    pub fn label(self) -> &'static str {
        match self {
            Self::ProviderMissing => "provider missing",
            Self::ProviderDisabled => "provider disabled",
            Self::QuotaExhausted => "quota exhausted",
            Self::Cooldown => "cooldown",
            Self::IneligibleForRequest => "ineligible for this request",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum UnavailableCause {
    Permission,
    Quota,
    Transient,
    Unavailable,
    Unsupported,
}

impl UnavailableCause {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Permission => "permission",
            Self::Quota => "quota",
            Self::Transient => "transient",
            Self::Unavailable => "unavailable",
            Self::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetExclusion {
    pub target_index: usize,
    pub target: TargetKey,
    pub reason: ExclusionReason,
    pub cause: UnavailableCause,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComboUnavailable {
    pub cause: &'static str,
    pub targets: usize,
    pub attempted: usize,
    pub causes: BTreeMap<&'static str, usize>,
    pub exclusions: Vec<TargetExclusion>,
    pub earliest_retry_after_secs: Option<u64>,
}

//! Pure combo target selection, metered-target policy enforcement, cooldown &
//! exhaustion-only filtering, and deterministic next-target failover evaluation
//! matching `src/combos/resolve.ts`, `src/combos/failover.ts`,
//! `src/server/admission-model-scope.ts`, and `ocx_protocol::TurnReplaySeal`.
#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap, HashSet};

use ocx_protocol::{TurnCoordinatorState, TurnReplaySeal};

mod cooldown;
mod types;

use cooldown::MAX_CLIENT_RETRY_AFTER_SECS;
pub use cooldown::{
    COMBO_REQUEST_RATE_COOLDOWN_MS, ComboCooldownBook, ComboUnavailable, CoolTargetOptions,
    DEFAULT_COOLDOWN_MS, ExclusionReason, MAX_COOLDOWN_MS, StrictCooldownKind, TargetCooldownEntry,
    TargetExclusion, UnavailableCause,
};
pub use types::{
    CallerMeteredPolicy, ComboPick, ComboSpec, ComboStrategy, ComboTargetSpec, CooldownScope,
    CooldownWaitPolicy, FailoverDecision, FailoverFailure, MeteredAdmissionKind,
    MeteredPolicyContext, PickOptions, TargetKey, UnsealedTurn,
    admission_may_use_metered_combo_targets,
};

#[derive(Debug, Clone, Default)]
struct SelectionState {
    active_key: Option<TargetKey>,
    successes: u32,
    current_weights: HashMap<TargetKey, i64>,
    successful_uses: HashMap<TargetKey, u64>,
}

/// Pure sans-IO combo target selector, cooldown book, and failover evaluator.
#[derive(Debug, Default)]
pub struct ComboEngine {
    cooldowns: ComboCooldownBook,
    selection: HashMap<String, SelectionState>,
}

impl ComboEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cooldowns(&self) -> &ComboCooldownBook {
        &self.cooldowns
    }

    pub fn cooldowns_mut(&mut self) -> &mut ComboCooldownBook {
        &mut self.cooldowns
    }

    pub fn clear_selection_state(&mut self, combo_id: Option<&str>) {
        match combo_id {
            Some(id) => {
                self.selection.remove(id);
            }
            None => self.selection.clear(),
        }
    }

    pub fn note_success(&mut self, combo: &ComboSpec, target: &TargetKey) {
        match combo.strategy {
            ComboStrategy::LeastUsed => {
                let state = self.selection.entry(combo.id.clone()).or_default();
                *state.successful_uses.entry(target.clone()).or_insert(0) += 1;
            }
            ComboStrategy::RoundRobin => {
                if let Some(state) = self.selection.get_mut(&combo.id)
                    && state.active_key.as_ref() == Some(target)
                {
                    state.successes = state.successes.saturating_add(1);
                    if state.successes >= combo.effective_sticky_limit() {
                        state.active_key = None;
                        state.successes = 0;
                    }
                }
            }
            _ => {}
        }
    }

    pub fn note_failure(&mut self, combo_id: &str, target: &TargetKey) {
        if let Some(state) = self.selection.get_mut(combo_id)
            && state.active_key.as_ref() == Some(target)
        {
            state.active_key = None;
            state.successes = 0;
        }
    }

    pub fn pick_target(
        &mut self,
        combo: &ComboSpec,
        metered_ctx: &MeteredPolicyContext,
        options: &PickOptions<'_>,
    ) -> Result<ComboPick, ComboUnavailable> {
        let excluded: HashSet<&TargetKey> = options.exclude.iter().collect();
        let metered_allowed =
            admission_may_use_metered_combo_targets(metered_ctx, combo.allow_metered_targets);
        if combo.quota_only_fallback {
            return self.pick_quota_only(combo, &excluded, metered_allowed, options);
        }

        let mut eligible_indices = Vec::new();
        let mut recoverable: HashMap<usize, (TargetKey, u64)> = HashMap::new();
        let allows_exhaustion_recovery =
            combo.strategy == ComboStrategy::Jev && combo.jev_subscription_fallback;
        for (index, target) in combo.targets.iter().enumerate() {
            let key = target.target_key();
            if excluded.contains(&key)
                || (options.defer_last_resort && target.last_resort)
                || !target.provider_available
                || target.provider_disabled
                || target.quota_exhausted
            {
                continue;
            }
            let req_ok = target.request_eligible && (!target.metered || metered_allowed);
            let cooled = self
                .cooldowns
                .is_in_cooldown(&combo.id, &key, options.now_ms);
            if cooled {
                if !allows_exhaustion_recovery
                    || !self
                        .cooldowns
                        .is_exhaustion_only(&combo.id, &key, options.now_ms)
                    || !req_ok
                    || !target.exhaustion_recovery_eligible
                {
                    continue;
                }
                if !options.preview
                    && let Some(rev) = self.cooldowns.revision(&combo.id, &key, options.now_ms)
                {
                    recoverable.insert(index, (key, rev));
                }
            } else if !req_ok {
                continue;
            }
            eligible_indices.push(index);
        }

        if let Some(target_index) = self.select_by_strategy(combo, &eligible_indices, options) {
            if let Some((key, rev)) = recoverable.remove(&target_index) {
                self.cooldowns.clear_if_unchanged(&combo.id, &key, rev);
            }
            let target = combo.targets[target_index].target_key();
            let mut attempted = options.exclude.to_vec();
            attempted.push(target.clone());
            return Ok(ComboPick {
                combo_id: combo.id.clone(),
                target_index,
                target,
                attempted,
            });
        }
        Err(self.diagnose_unavailable(
            combo,
            metered_allowed,
            options.now_ms,
            options.exclude.len(),
        ))
    }

    fn pick_quota_only(
        &self,
        combo: &ComboSpec,
        excluded: &HashSet<&TargetKey>,
        metered_allowed: bool,
        options: &PickOptions<'_>,
    ) -> Result<ComboPick, ComboUnavailable> {
        for (target_index, target) in combo.targets.iter().enumerate() {
            let key = target.target_key();
            if excluded.contains(&key) {
                continue;
            }
            if !target.provider_available || target.provider_disabled {
                break;
            }
            if target.quota_exhausted {
                continue;
            }
            match self.cooldowns.strict_cooldown(
                &combo.id,
                &key,
                target.quota_binding.as_deref(),
                options.now_ms,
            ) {
                Some(StrictCooldownKind::QuotaExhausted) => continue,
                Some(StrictCooldownKind::Cooldown) => break,
                None => {}
            }
            if !target.request_eligible || (target.metered && !metered_allowed) {
                break;
            }
            let mut attempted = options.exclude.to_vec();
            attempted.push(key.clone());
            return Ok(ComboPick {
                combo_id: combo.id.clone(),
                target_index,
                target: key,
                attempted,
            });
        }
        Err(self.diagnose_unavailable(
            combo,
            metered_allowed,
            options.now_ms,
            options.exclude.len(),
        ))
    }

    fn select_by_strategy(
        &mut self,
        combo: &ComboSpec,
        eligible_indices: &[usize],
        options: &PickOptions<'_>,
    ) -> Option<usize> {
        if eligible_indices.is_empty() {
            return None;
        }
        match combo.strategy {
            ComboStrategy::Failover | ComboStrategy::Jev => eligible_indices.first().copied(),
            ComboStrategy::RoundRobin => {
                let mut state = self.selection.get(&combo.id).cloned().unwrap_or_default();
                let mut chosen = state.active_key.as_ref().and_then(|active| {
                    eligible_indices
                        .iter()
                        .copied()
                        .find(|&idx| combo.targets[idx].target_key() == *active)
                });
                if chosen.is_none() {
                    state.active_key = None;
                    state.successes = 0;
                    chosen = smooth_weighted_index(&combo.targets, eligible_indices, &mut state);
                    if let Some(idx) = chosen {
                        state.active_key = Some(combo.targets[idx].target_key());
                        state.successes = 0;
                    }
                }
                if !options.preview {
                    self.selection.insert(combo.id.clone(), state);
                }
                chosen
            }
            ComboStrategy::Weighted => {
                let mut state = self.selection.get(&combo.id).cloned().unwrap_or_default();
                let chosen = smooth_weighted_index(&combo.targets, eligible_indices, &mut state);
                if !options.preview {
                    self.selection.insert(combo.id.clone(), state);
                }
                chosen
            }
            ComboStrategy::Random => {
                let total: f64 = eligible_indices
                    .iter()
                    .map(|&idx| combo.targets[idx].effective_weight() as f64)
                    .sum();
                let unit = options
                    .random_unit
                    .unwrap_or(0.0)
                    .clamp(0.0, 1.0 - f64::EPSILON);
                let mut rem = unit * total;
                for &idx in eligible_indices {
                    rem -= combo.targets[idx].effective_weight() as f64;
                    if rem <= 0.0 {
                        return Some(idx);
                    }
                }
                eligible_indices.last().copied()
            }
            ComboStrategy::LeastUsed => {
                let state = self.selection.get(&combo.id);
                eligible_indices.iter().copied().min_by_key(|&idx| {
                    let key = combo.targets[idx].target_key();
                    state
                        .and_then(|s| s.successful_uses.get(&key).copied())
                        .unwrap_or(0)
                })
            }
            ComboStrategy::ResetWindow => eligible_indices
                .iter()
                .copied()
                .min_by_key(|&idx| combo.targets[idx].reset_remaining_ms.unwrap_or(u64::MAX)),
        }
    }

    pub fn diagnose_unavailable(
        &self,
        combo: &ComboSpec,
        metered_allowed: bool,
        now_ms: u64,
        attempted: usize,
    ) -> ComboUnavailable {
        let mut exclusions = Vec::new();
        let mut causes: BTreeMap<&'static str, usize> = BTreeMap::new();
        for (target_index, target) in combo.targets.iter().enumerate() {
            let key = target.target_key();
            if let Some(reason) =
                self.target_exclusion_reason(combo, target, &key, metered_allowed, now_ms)
            {
                let cause = self.exclusion_cause(combo, &key, reason, now_ms);
                *causes.entry(cause.as_str()).or_insert(0) += 1;
                exclusions.push(TargetExclusion {
                    target_index,
                    target: key,
                    reason,
                    cause,
                });
            }
        }
        let cause = match causes.len() {
            0 => "unknown",
            1 => *causes.keys().next().unwrap(),
            _ => "mixed",
        };
        let earliest_retry_after_secs = self
            .cooldowns
            .earliest_remaining_ms(&combo.id, &combo.targets, now_ms)
            .map(|ms| ms.div_ceil(1000).clamp(1, MAX_CLIENT_RETRY_AFTER_SECS));
        ComboUnavailable {
            cause,
            targets: combo.targets.len(),
            attempted,
            causes,
            exclusions,
            earliest_retry_after_secs,
        }
    }

    fn target_exclusion_reason(
        &self,
        combo: &ComboSpec,
        target: &ComboTargetSpec,
        key: &TargetKey,
        metered_allowed: bool,
        now_ms: u64,
    ) -> Option<ExclusionReason> {
        if !target.provider_available {
            return Some(ExclusionReason::ProviderMissing);
        }
        if target.provider_disabled {
            return Some(ExclusionReason::ProviderDisabled);
        }
        if target.quota_exhausted {
            return Some(ExclusionReason::QuotaExhausted);
        }
        if combo.quota_only_fallback {
            if let Some(strict) = self.cooldowns.strict_cooldown(
                &combo.id,
                key,
                target.quota_binding.as_deref(),
                now_ms,
            ) {
                return Some(match strict {
                    StrictCooldownKind::QuotaExhausted => ExclusionReason::QuotaExhausted,
                    StrictCooldownKind::Cooldown => ExclusionReason::Cooldown,
                });
            }
        } else if self.cooldowns.is_in_cooldown(&combo.id, key, now_ms) {
            return Some(ExclusionReason::Cooldown);
        }
        if !target.request_eligible || (target.metered && !metered_allowed) {
            return Some(ExclusionReason::IneligibleForRequest);
        }
        None
    }

    fn exclusion_cause(
        &self,
        combo: &ComboSpec,
        key: &TargetKey,
        reason: ExclusionReason,
        now_ms: u64,
    ) -> UnavailableCause {
        match reason {
            ExclusionReason::QuotaExhausted => UnavailableCause::Quota,
            ExclusionReason::IneligibleForRequest => UnavailableCause::Unsupported,
            ExclusionReason::ProviderMissing | ExclusionReason::ProviderDisabled => {
                UnavailableCause::Unavailable
            }
            ExclusionReason::Cooldown => {
                let status = self
                    .cooldowns
                    .live_entry(&combo.id, key, now_ms)
                    .and_then(|entry| entry.status);
                if combo.quota_only_fallback {
                    match status {
                        Some(401 | 403) => UnavailableCause::Permission,
                        _ => UnavailableCause::Transient,
                    }
                } else {
                    match status {
                        Some(429 | 402) => UnavailableCause::Quota,
                        Some(401 | 403) => UnavailableCause::Permission,
                        _ => UnavailableCause::Transient,
                    }
                }
            }
        }
    }

    /// Deterministic next-target failover decision requiring a live [`UnsealedTurn`].
    pub fn advance_after_failure_unsealed(
        &mut self,
        _unsealed: UnsealedTurn,
        combo: &ComboSpec,
        metered_ctx: &MeteredPolicyContext,
        previous_pick: &ComboPick,
        failure: &FailoverFailure<'_>,
    ) -> FailoverDecision {
        let record_failure = failure.record_failure
            && (!combo.quota_only_fallback || failure.quota_binding.is_some());
        if record_failure {
            self.note_failure(&previous_pick.combo_id, &previous_pick.target);
        }

        let mut cooled_targets = Vec::new();
        if record_failure
            && !matches!(
                failure.cooldown_scope,
                CooldownScope::None | CooldownScope::AccountScoped
            )
        {
            let to_cool: Vec<TargetKey> = match failure.cooldown_scope {
                CooldownScope::Provider => combo
                    .targets
                    .iter()
                    .filter(|t| t.provider == previous_pick.target.provider)
                    .map(ComboTargetSpec::target_key)
                    .collect(),
                CooldownScope::Target => vec![previous_pick.target.clone()],
                CooldownScope::None | CooldownScope::AccountScoped => Vec::new(),
            };
            let cool_opts = CoolTargetOptions {
                retry_after: failure.retry_after,
                reset_at_ms: failure.reset_at_ms,
                cooldown_ms: failure.cooldown_ms.or(combo.cooldown_ms),
                status: failure.status,
                account_window_or_provider_scoped: failure.account_window_or_provider_scoped,
                transient_request_rate_limit: failure.transient_request_rate_limit,
                quota_binding: failure.quota_binding,
                exhaustion_only: failure.exhaustion_only,
            };
            for target_key in to_cool {
                self.cooldowns.cool(
                    &previous_pick.combo_id,
                    &target_key,
                    failure.now_ms,
                    &cool_opts,
                );
                cooled_targets.push(target_key);
            }
        }

        let defers_last_resort = !combo.quota_only_fallback
            && combo.cooldown_wait_policy == CooldownWaitPolicy::BeforeLastResort
            && combo.targets.iter().any(|t| !t.last_resort);

        let next_opts = PickOptions {
            exclude: &previous_pick.attempted,
            now_ms: failure.now_ms,
            preview: !record_failure,
            random_unit: failure.random_unit,
            defer_last_resort: defers_last_resort,
        };
        match self.pick_target(combo, metered_ctx, &next_opts) {
            Ok(pick) => FailoverDecision::NextTarget {
                pick,
                cooled_targets,
            },
            Err(unavailable) => {
                if defers_last_resort {
                    let metered_allowed = admission_may_use_metered_combo_targets(
                        metered_ctx,
                        combo.allow_metered_targets,
                    );
                    let excluded: HashSet<&TargetKey> = previous_pick.attempted.iter().collect();
                    let normal_wait = combo
                        .targets
                        .iter()
                        .filter(|t| {
                            !t.last_resort
                                && !excluded.contains(&t.target_key())
                                && t.provider_available
                                && !t.provider_disabled
                                && !t.quota_exhausted
                                && t.request_eligible
                                && (!t.metered || metered_allowed)
                        })
                        .filter_map(|t| {
                            self.cooldowns
                                .live_entry(&combo.id, &t.target_key(), failure.now_ms)
                                .map(|entry| entry.cooldown_until_ms - failure.now_ms)
                        })
                        .min();
                    if let Some(earliest_normal_wait_ms) = normal_wait {
                        return FailoverDecision::DeferredForCooldownWait {
                            earliest_normal_wait_ms,
                            cooled_targets,
                        };
                    }
                    let fallback_opts = PickOptions {
                        defer_last_resort: false,
                        ..next_opts
                    };
                    if let Ok(pick) = self.pick_target(combo, metered_ctx, &fallback_opts) {
                        return FailoverDecision::NextTarget {
                            pick,
                            cooled_targets,
                        };
                    }
                }
                FailoverDecision::Exhausted {
                    unavailable,
                    cooled_targets,
                }
            }
        }
    }

    /// Evaluates next-target failover against a live [`TurnReplaySeal`].
    /// Sealed turns NEVER fail over and immediately return [`FailoverDecision::BlockedBySeal`].
    pub fn evaluate_failover(
        &mut self,
        seal: &TurnReplaySeal,
        combo: &ComboSpec,
        metered_ctx: &MeteredPolicyContext,
        previous_pick: &ComboPick,
        failure: &FailoverFailure<'_>,
    ) -> FailoverDecision {
        match UnsealedTurn::try_from_seal(seal) {
            Ok(unsealed) => self.advance_after_failure_unsealed(
                unsealed,
                combo,
                metered_ctx,
                previous_pick,
                failure,
            ),
            Err(reason) => FailoverDecision::BlockedBySeal(reason),
        }
    }

    /// Evaluates next-target failover against a live [`TurnCoordinatorState`].
    /// Sealed or output-committed turns NEVER fail over.
    pub fn evaluate_failover_with_coordinator(
        &mut self,
        coord: &TurnCoordinatorState,
        combo: &ComboSpec,
        metered_ctx: &MeteredPolicyContext,
        previous_pick: &ComboPick,
        failure: &FailoverFailure<'_>,
    ) -> FailoverDecision {
        match UnsealedTurn::try_from_coordinator(coord) {
            Ok(unsealed) => self.advance_after_failure_unsealed(
                unsealed,
                combo,
                metered_ctx,
                previous_pick,
                failure,
            ),
            Err(reason) => FailoverDecision::BlockedBySeal(reason),
        }
    }
}

/// Smooth weighted round-robin matching `smoothWeightedIndex` (`src/combos/resolve.ts`).
fn smooth_weighted_index(
    targets: &[ComboTargetSpec],
    eligible_indices: &[usize],
    state: &mut SelectionState,
) -> Option<usize> {
    let mut best: Option<(usize, i64)> = None;
    let mut total: i64 = 0;
    for &idx in eligible_indices {
        let target = &targets[idx];
        let key = target.target_key();
        let weight = target.effective_weight();
        let score = state.current_weights.get(&key).copied().unwrap_or(0) + weight;
        state.current_weights.insert(key, score);
        total += weight;
        if best.is_none_or(|(_, best_score)| score > best_score) {
            best = Some((idx, score));
        }
    }
    if let Some((best_idx, _)) = best {
        let key = targets[best_idx].target_key();
        let current = state.current_weights.get(&key).copied().unwrap_or(0);
        state.current_weights.insert(key, current - total);
    }
    best.map(|(idx, _)| idx)
}

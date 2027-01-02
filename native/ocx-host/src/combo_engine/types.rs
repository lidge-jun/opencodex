//! Combo strategy, target/combo specs, metered-target admission policy,
//! and failover/replay-seal request types.
#![forbid(unsafe_code)]

use ocx_protocol::{SealReason, TurnCoordinatorState, TurnReplaySeal};

use super::ComboUnavailable;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComboStrategy {
    Failover,
    RoundRobin,
    Weighted,
    Random,
    LeastUsed,
    ResetWindow,
    Jev,
}

impl ComboStrategy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "failover" | "fallback" | "priority" => Some(Self::Failover),
            "round-robin" => Some(Self::RoundRobin),
            "weighted" => Some(Self::Weighted),
            "random" => Some(Self::Random),
            "least-used" => Some(Self::LeastUsed),
            "reset-window" => Some(Self::ResetWindow),
            "jev" => Some(Self::Jev),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CooldownWaitPolicy {
    #[default]
    None,
    BeforeLastResort,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComboTargetSpec {
    pub provider: String,
    pub model: String,
    pub weight: u32,
    pub last_resort: bool,
    pub metered: bool,
    pub provider_available: bool,
    pub provider_disabled: bool,
    pub quota_exhausted: bool,
    pub quota_binding: Option<String>,
    pub reset_remaining_ms: Option<u64>,
    pub request_eligible: bool,
    pub exhaustion_recovery_eligible: bool,
}

impl ComboTargetSpec {
    pub fn new(provider: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            model: model.into(),
            weight: 1,
            last_resort: false,
            metered: false,
            provider_available: true,
            provider_disabled: false,
            quota_exhausted: false,
            quota_binding: None,
            reset_remaining_ms: None,
            request_eligible: true,
            exhaustion_recovery_eligible: false,
        }
    }

    pub fn effective_weight(&self) -> i64 {
        i64::from(self.weight.max(1))
    }

    pub fn target_key(&self) -> TargetKey {
        TargetKey::new(&self.provider, &self.model)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComboSpec {
    pub id: String,
    pub strategy: ComboStrategy,
    pub sticky_limit: u32,
    pub cooldown_ms: Option<u64>,
    pub quota_only_fallback: bool,
    pub allow_metered_targets: bool,
    pub jev_subscription_fallback: bool,
    pub cooldown_wait_policy: CooldownWaitPolicy,
    pub targets: Vec<ComboTargetSpec>,
}

impl ComboSpec {
    pub fn new(
        id: impl Into<String>,
        strategy: ComboStrategy,
        targets: Vec<ComboTargetSpec>,
    ) -> Self {
        Self {
            id: id.into(),
            strategy,
            sticky_limit: 1,
            cooldown_ms: None,
            quota_only_fallback: false,
            allow_metered_targets: false,
            jev_subscription_fallback: false,
            cooldown_wait_policy: CooldownWaitPolicy::None,
            targets,
        }
    }

    pub fn effective_sticky_limit(&self) -> u32 {
        self.sticky_limit.max(1)
    }
}

/// Separate `(provider, model)` identity so slashes inside provider or model ids never collide.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TargetKey {
    pub provider: String,
    pub model: String,
}

impl TargetKey {
    pub fn new(provider: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            model: model.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CallerMeteredPolicy {
    pub allow_metered_combo_targets: bool,
    pub metered_requires_combo_opt_in: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeteredAdmissionKind {
    Loopback,
    ConfiguredKey { allow_metered_combo_targets: bool },
    EnvToken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MeteredPolicyContext {
    pub admission: Option<MeteredAdmissionKind>,
    pub caller_policy: Option<CallerMeteredPolicy>,
    pub api_auth_required: bool,
}

/// Exact port of `admissionMayUseMeteredComboTargets` (`src/server/admission-model-scope.ts`).
pub fn admission_may_use_metered_combo_targets(
    ctx: &MeteredPolicyContext,
    combo_allow_metered_targets: bool,
) -> bool {
    if let Some(caller) = ctx.caller_policy
        && (!caller.allow_metered_combo_targets
            || (caller.metered_requires_combo_opt_in && !combo_allow_metered_targets))
    {
        return false;
    }
    if let Some(MeteredAdmissionKind::ConfiguredKey {
        allow_metered_combo_targets,
    }) = ctx.admission
    {
        return allow_metered_combo_targets;
    }
    if matches!(ctx.admission, Some(MeteredAdmissionKind::Loopback)) && ctx.caller_policy.is_some()
    {
        return true;
    }
    let loopback_or_absent = matches!(ctx.admission, None | Some(MeteredAdmissionKind::Loopback));
    loopback_or_absent && !ctx.api_auth_required && combo_allow_metered_targets
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComboPick {
    pub combo_id: String,
    pub target_index: usize,
    pub target: TargetKey,
    pub attempted: Vec<TargetKey>,
}

#[derive(Debug, Clone, Default)]
pub struct PickOptions<'a> {
    pub exclude: &'a [TargetKey],
    pub now_ms: u64,
    pub preview: bool,
    pub random_unit: Option<f64>,
    pub defer_last_resort: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CooldownScope {
    None,
    Target,
    Provider,
    AccountScoped,
}

#[derive(Debug, Clone)]
pub struct FailoverFailure<'a> {
    pub now_ms: u64,
    pub cooldown_scope: CooldownScope,
    pub record_failure: bool,
    pub retry_after: Option<&'a str>,
    pub reset_at_ms: Option<u64>,
    pub cooldown_ms: Option<u64>,
    pub status: Option<u16>,
    pub account_window_or_provider_scoped: bool,
    pub transient_request_rate_limit: bool,
    pub quota_binding: Option<&'a str>,
    pub exhaustion_only: bool,
    pub random_unit: Option<f64>,
}

impl Default for FailoverFailure<'_> {
    fn default() -> Self {
        Self {
            now_ms: 0,
            cooldown_scope: CooldownScope::Target,
            record_failure: true,
            retry_after: None,
            reset_at_ms: None,
            cooldown_ms: None,
            status: None,
            account_window_or_provider_scoped: false,
            transient_request_rate_limit: false,
            quota_binding: None,
            exhaustion_only: false,
            random_unit: None,
        }
    }
}

/// Proof token witnessing that a turn's replay seal is still unsealed and uncommitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnsealedTurn(());

impl UnsealedTurn {
    pub fn try_from_seal(seal: &TurnReplaySeal) -> Result<Self, SealReason> {
        match seal.refusal() {
            Some(reason) => Err(reason),
            None => Ok(Self(())),
        }
    }

    pub fn try_from_coordinator(coord: &TurnCoordinatorState) -> Result<Self, SealReason> {
        if let Some(reason) = coord.seal().refusal() {
            return Err(reason);
        }
        if !coord.can_replay() {
            return Err(SealReason::CommittedOutput);
        }
        Ok(Self(()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FailoverDecision {
    NextTarget {
        pick: ComboPick,
        cooled_targets: Vec<TargetKey>,
    },
    DeferredForCooldownWait {
        earliest_normal_wait_ms: u64,
        cooled_targets: Vec<TargetKey>,
    },
    Exhausted {
        unavailable: ComboUnavailable,
        cooled_targets: Vec<TargetKey>,
    },
    BlockedBySeal(SealReason),
}

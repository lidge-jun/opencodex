use std::collections::{BTreeMap, BTreeSet};

pub use super::quota::{
    CHILD_ACP_QUOTA_FRESH_MS, CHILD_ACP_QUOTA_SCHEMA, ChildAcpQuotaAdvert, ChildAcpQuotaBucket,
    ChildAcpQuotaGroup, ChildAcpQuotaStatus, ChildQuotaBook, LINK_RELAY_ACP_QUOTA_HEADER,
    LINK_RELAY_ACP_QUOTA_PROOF_HEADER, MAX_CHILD_ACP_QUOTA_BYTES, MAX_CHILD_ACP_QUOTA_LINKS,
    QuotaFamily, QuotaSource, QuotaStatus, QuotaWindow, child_acp_quota_proof,
    decode_child_acp_quota, encode_child_acp_quota, verify_child_acp_quota_headers,
};

pub const CODEX_APP_SERVER_PROVIDER_ID: &str = "codex-app-server";
pub const OPENAI_CODEX_POOL_PROVIDER_ID: &str = "openai-codex";
pub const CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED: &str = "codex_app_server_siwc_rotation_blocked";

const FORWARD_COOLDOWN_MS: u64 = 60_000;
const AUTH_COOLDOWN_MS: u64 = 5 * 60_000;
const HOSTKEY_COOLDOWN_MS: u64 = 10 * 60_000;
const TRANSIENT_BASE_MS: u64 = 1_000;
const TRANSIENT_MAX_MS: u64 = 30_000;
const HALF_OPEN_PROBE_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteOutcomeClass {
    Transient,
    Readiness,
    GrantUnobserved,
    Forward,
    Auth,
    Hostkey,
}

/// Deterministic per-route cooldown matching `src/link/route-select.ts`.
pub fn route_cooldown_ms(outcome: RouteOutcomeClass, consecutive_failures: u32) -> u64 {
    match outcome {
        RouteOutcomeClass::Forward => FORWARD_COOLDOWN_MS,
        RouteOutcomeClass::Auth => AUTH_COOLDOWN_MS,
        RouteOutcomeClass::Hostkey => HOSTKEY_COOLDOWN_MS,
        RouteOutcomeClass::Transient
        | RouteOutcomeClass::Readiness
        | RouteOutcomeClass::GrantUnobserved => {
            let exp = consecutive_failures.saturating_sub(1).min(16);
            TRANSIENT_BASE_MS
                .saturating_mul(1u64 << exp)
                .min(TRANSIENT_MAX_MS)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkCircuitState {
    Closed,
    Open {
        opened_at_ms: u64,
        cooldown_until_ms: u64,
        consecutive_failures: u32,
        outcome: RouteOutcomeClass,
    },
    HalfOpen {
        probe_started_at_ms: u64,
        consecutive_failures: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkSelection {
    Selected {
        link_id: String,
        half_open_probe: bool,
    },
    AllUnavailable {
        earliest_retry_at_ms: Option<u64>,
    },
}

#[derive(Debug, Default)]
pub struct MultiLinkRouter {
    circuits: BTreeMap<String, LinkCircuitState>,
    offline_links: BTreeSet<String>,
}

impl MultiLinkRouter {
    pub fn set_offline(&mut self, link_id: impl Into<String>, offline: bool) {
        let link_id = link_id.into();
        if offline {
            self.offline_links.insert(link_id);
        } else {
            self.offline_links.remove(&link_id);
        }
    }

    pub fn circuit_state(&self, link_id: &str) -> LinkCircuitState {
        self.circuits
            .get(link_id)
            .copied()
            .unwrap_or(LinkCircuitState::Closed)
    }

    pub fn record_success(&mut self, link_id: &str) {
        self.offline_links.remove(link_id);
        self.circuits
            .insert(link_id.to_owned(), LinkCircuitState::Closed);
    }

    pub fn record_failure(
        &mut self,
        link_id: &str,
        outcome: RouteOutcomeClass,
        now_ms: u64,
    ) -> LinkCircuitState {
        let prev_failures = match self.circuits.get(link_id) {
            Some(LinkCircuitState::Open {
                consecutive_failures,
                ..
            })
            | Some(LinkCircuitState::HalfOpen {
                consecutive_failures,
                ..
            }) => *consecutive_failures,
            _ => 0,
        };
        let failures = prev_failures.saturating_add(1);
        let cooldown = route_cooldown_ms(outcome, failures);
        let next = LinkCircuitState::Open {
            opened_at_ms: now_ms,
            cooldown_until_ms: now_ms.saturating_add(cooldown),
            consecutive_failures: failures,
            outcome,
        };
        self.circuits.insert(link_id.to_owned(), next);
        next
    }

    pub fn select_link(&mut self, ordered_candidates: &[String], now_ms: u64) -> LinkSelection {
        let mut earliest_retry: Option<u64> = None;
        for link_id in ordered_candidates {
            if self.offline_links.contains(link_id) {
                continue;
            }
            match self.circuit_state(link_id) {
                LinkCircuitState::Closed => {
                    return LinkSelection::Selected {
                        link_id: link_id.clone(),
                        half_open_probe: false,
                    };
                }
                LinkCircuitState::Open {
                    cooldown_until_ms,
                    consecutive_failures,
                    ..
                } => {
                    if now_ms >= cooldown_until_ms {
                        self.circuits.insert(
                            link_id.clone(),
                            LinkCircuitState::HalfOpen {
                                probe_started_at_ms: now_ms,
                                consecutive_failures,
                            },
                        );
                        return LinkSelection::Selected {
                            link_id: link_id.clone(),
                            half_open_probe: true,
                        };
                    }
                    earliest_retry = Some(
                        earliest_retry.map_or(cooldown_until_ms, |e| e.min(cooldown_until_ms)),
                    );
                }
                LinkCircuitState::HalfOpen {
                    probe_started_at_ms,
                    consecutive_failures,
                } => {
                    if now_ms.saturating_sub(probe_started_at_ms) >= HALF_OPEN_PROBE_TIMEOUT_MS {
                        self.circuits.insert(
                            link_id.clone(),
                            LinkCircuitState::HalfOpen {
                                probe_started_at_ms: now_ms,
                                consecutive_failures,
                            },
                        );
                        return LinkSelection::Selected {
                            link_id: link_id.clone(),
                            half_open_probe: true,
                        };
                    }
                }
            }
        }
        LinkSelection::AllUnavailable {
            earliest_retry_at_ms: earliest_retry,
        }
    }
}

/// Opt-in-only Child local fallback policy (PRD Section 15 Q6: strictly OFF by default).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ChildFallbackPolicy {
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HomeFailureKind {
    HomeUnreachable,
    RelayAuthFailed,
    PolicyRefused,
    ClientError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FallbackTurnEligibility {
    pub text_only: bool,
    pub eligible_model: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackDenyReason {
    DisabledByDefault,
    NonFallbackFailure,
    IneligibleTurn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackVerdict {
    AllowLocalFallback,
    Denied(FallbackDenyReason),
}

pub fn evaluate_child_local_fallback(
    policy: ChildFallbackPolicy,
    failure: HomeFailureKind,
    eligibility: FallbackTurnEligibility,
) -> FallbackVerdict {
    if !policy.enabled {
        return FallbackVerdict::Denied(FallbackDenyReason::DisabledByDefault);
    }
    if failure != HomeFailureKind::HomeUnreachable {
        return FallbackVerdict::Denied(FallbackDenyReason::NonFallbackFailure);
    }
    if !eligibility.text_only || !eligibility.eligible_model {
        return FallbackVerdict::Denied(FallbackDenyReason::IneligibleTurn);
    }
    FallbackVerdict::AllowLocalFallback
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountAuthKind {
    Siwc,
    ApiKey,
    OAuthPool,
    None,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailoverTrigger {
    UserSelected,
    RateLimit,
    QuotaExhausted,
    ErrorFailover,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteAccountTarget {
    pub provider_id: String,
    pub account_id: String,
    pub auth_kind: AccountAuthKind,
    pub is_explicit_combo_target: bool,
}

impl RouteAccountTarget {
    /// Fail-closed D8 guard matching `src/adapters/codex-app-server/policy.ts`.
    pub fn is_siwc_protected(&self) -> bool {
        self.auth_kind == AccountAuthKind::Siwc
            || (self.provider_id == CODEX_APP_SERVER_PROVIDER_ID
                && self.auth_kind != AccountAuthKind::ApiKey)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SiwcFailoverPolicy {
    pub allow_explicit_cross_provider_combo: bool,
}

impl Default for SiwcFailoverPolicy {
    fn default() -> Self {
        Self {
            allow_explicit_cross_provider_combo: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SiwcFailoverVerdict {
    AllowedStandardFailover,
    AllowedExplicitCrossProviderCombo,
    Blocked {
        status: u16,
        code: &'static str,
        retryable: bool,
        reason: &'static str,
    },
}

fn siwc_blocked(reason: &'static str) -> SiwcFailoverVerdict {
    SiwcFailoverVerdict::Blocked {
        status: 403,
        code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
        retryable: false,
        reason,
    }
}

/// Enforces D8 SIWC isolation: SIWC accounts never rotate to sibling SIWC accounts or the
/// `openai-codex` OAuth pool, while allowing explicit user-configured cross-provider combo targets.
pub fn evaluate_siwc_failover(
    source: &RouteAccountTarget,
    candidate: &RouteAccountTarget,
    trigger: FailoverTrigger,
    policy: SiwcFailoverPolicy,
) -> SiwcFailoverVerdict {
    if source.is_siwc_protected() && candidate.is_siwc_protected() {
        return siwc_blocked("siwc_account_rotation_forbidden");
    }
    if candidate.is_siwc_protected() && trigger != FailoverTrigger::UserSelected {
        return siwc_blocked("siwc_account_rotation_forbidden");
    }
    if source.provider_id == CODEX_APP_SERVER_PROVIDER_ID
        && (candidate.provider_id == OPENAI_CODEX_POOL_PROVIDER_ID
            || candidate.auth_kind == AccountAuthKind::OAuthPool)
    {
        return siwc_blocked("openai_codex_pool_fallback_forbidden");
    }
    if !source.is_siwc_protected() {
        return SiwcFailoverVerdict::AllowedStandardFailover;
    }
    if candidate.provider_id == source.provider_id {
        return siwc_blocked("same_provider_siwc_rotation_forbidden");
    }
    if candidate.provider_id == OPENAI_CODEX_POOL_PROVIDER_ID
        || candidate.auth_kind == AccountAuthKind::OAuthPool
    {
        return siwc_blocked("openai_codex_pool_fallback_forbidden");
    }
    if candidate.is_explicit_combo_target && policy.allow_explicit_cross_provider_combo {
        return SiwcFailoverVerdict::AllowedExplicitCrossProviderCombo;
    }
    siwc_blocked("implicit_cross_provider_failover_forbidden")
}

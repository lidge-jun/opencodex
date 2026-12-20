//! Pre-deducted single-request execution budget matching
//! `src/lib/request-execution-budget.ts`.
//!
//! Reservations deduct immediately so concurrent legs cannot double-spend a
//! remaining slot; unused permits refund idempotently via [`ExecutionBudget::release`]
//! and are bound to their issuing budget instance.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::turn_state::{SealReason, TurnReplaySeal};

static NEXT_BUDGET_ID: AtomicU64 = AtomicU64::new(1);

/// Dispatch classification matching `SendClass` in `src/lib/request-execution-budget.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendClass {
    Initial,
    Transient,
    AuthRecovery,
    Repair,
    AccountFailover,
    AccountRejection,
    ComboFailover,
    Auxiliary,
    Prewarm,
}

impl SendClass {
    pub fn is_reserve_funded(&self) -> bool {
        matches!(
            self,
            Self::AccountFailover
                | Self::AccountRejection
                | Self::ComboFailover
                | Self::Repair
                | Self::AuthRecovery
        )
    }

    pub fn is_non_turn(&self) -> bool {
        matches!(self, Self::Auxiliary | Self::Prewarm)
    }
}

/// Execution budget policy matching `RequestExecutionBudgetPolicy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecutionBudgetPolicy {
    pub max_total_model_sends: u32,
    pub base_send_allowance: u32,
    pub final_recovery_allowance: u32,
    pub max_alternate_target_sends: u32,
    pub max_target_transitions: u32,
    pub account_rejection_traversal: bool,
}

impl ExecutionBudgetPolicy {
    /// Matches `CODEX_TEXT_GUARDED_BUDGET_POLICY` in `src/lib/request-execution-budget.ts`.
    pub const fn codex_text_guarded() -> Self {
        Self {
            max_total_model_sends: 4,
            base_send_allowance: 3,
            final_recovery_allowance: 1,
            max_alternate_target_sends: 1,
            max_target_transitions: 1,
            account_rejection_traversal: false,
        }
    }
}

impl Default for ExecutionBudgetPolicy {
    fn default() -> Self {
        Self::codex_text_guarded()
    }
}

/// Request to reserve one physical dispatch against [`ExecutionBudget`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchIntent {
    pub send_class: SendClass,
    pub target_key: String,
    pub replay_safe: bool,
    pub rebased_target: bool,
}

impl DispatchIntent {
    pub fn new(send_class: SendClass, target_key: impl Into<String>) -> Self {
        Self {
            send_class,
            target_key: target_key.into(),
            replay_safe: true,
            rebased_target: false,
        }
    }
}

/// Reason a dispatch reservation was denied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetDenial {
    TotalExhausted,
    BaseAllowanceExhausted,
    FinalRecoverySpent,
    AlternateTargetExhausted,
    TargetTransitionExhausted,
    NotReplaySafe,
    TurnSealed(SealReason),
}

impl fmt::Display for BudgetDenial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TotalExhausted => write!(f, "total-exhausted"),
            Self::BaseAllowanceExhausted => write!(f, "base-allowance-exhausted"),
            Self::FinalRecoverySpent => write!(f, "final-recovery-spent"),
            Self::AlternateTargetExhausted => write!(f, "alternate-target-exhausted"),
            Self::TargetTransitionExhausted => write!(f, "target-transition-exhausted"),
            Self::NotReplaySafe => write!(f, "not-replay-safe"),
            Self::TurnSealed(reason) => write!(f, "turn-sealed({reason:?})"),
        }
    }
}

impl std::error::Error for BudgetDenial {}

/// Single-use linear permit bound to the [`ExecutionBudget`] that issued it.
///
/// Deliberately neither `Copy` nor `Clone` so callers cannot duplicate one
/// physical-send authorization.
#[derive(Debug, PartialEq, Eq)]
pub struct DispatchPermit {
    budget_id: u64,
    id: u64,
    send_class: SendClass,
    target_key: String,
}

impl DispatchPermit {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn send_class(&self) -> SendClass {
        self.send_class
    }

    pub fn target_key(&self) -> &str {
        &self.target_key
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PermitStatus {
    Open,
    Used,
    Released,
}

#[derive(Debug)]
struct ReservationRecord {
    status: PermitStatus,
    auxiliary: bool,
    drew_reserve: bool,
}

#[derive(Debug)]
struct TargetReservation {
    id: u64,
    target_key: String,
    send_class: SendClass,
    rebased_target: bool,
}

/// Pre-deducted execution budget for one logical request.
///
/// Deliberately not `Clone` so live open reservations cannot be duplicated into
/// an independent ledger.
#[derive(Debug)]
pub struct ExecutionBudget {
    budget_id: u64,
    policy: ExecutionBudgetPolicy,
    spent: u32,
    reserve_spent: bool,
    alternate_target_sends: u32,
    target_transitions: u32,
    last_target_key: Option<String>,
    target_reservations: Vec<TargetReservation>,
    next_permit_id: u64,
    reservations: HashMap<u64, ReservationRecord>,
    ambiguous_claimed: u32,
    ambiguous_ceiling: Option<u32>,
}

impl Default for ExecutionBudget {
    fn default() -> Self {
        Self::new()
    }
}

impl ExecutionBudget {
    pub fn new() -> Self {
        Self::with_policy(ExecutionBudgetPolicy::default())
    }

    pub fn with_policy(policy: ExecutionBudgetPolicy) -> Self {
        Self {
            budget_id: NEXT_BUDGET_ID.fetch_add(1, Ordering::Relaxed),
            policy,
            spent: 0,
            reserve_spent: false,
            alternate_target_sends: 0,
            target_transitions: 0,
            last_target_key: None,
            target_reservations: Vec::new(),
            next_permit_id: 1,
            reservations: HashMap::new(),
            ambiguous_claimed: 0,
            ambiguous_ceiling: None,
        }
    }

    pub fn policy(&self) -> ExecutionBudgetPolicy {
        self.policy
    }

    pub fn spent(&self) -> u32 {
        self.spent
    }

    pub fn reserve_spent(&self) -> bool {
        self.reserve_spent
    }

    pub fn alternate_target_sends(&self) -> u32 {
        self.alternate_target_sends
    }

    pub fn target_transitions(&self) -> u32 {
        self.target_transitions
    }

    pub fn last_target_key(&self) -> Option<&str> {
        self.last_target_key.as_deref()
    }

    pub fn ambiguous_resend_spent(&self) -> bool {
        self.ambiguous_claimed > 0
    }

    /// Remaining base allowance, capped by `cap` and never floored to 1.
    pub fn remaining_base_sends(&self, cap: u32) -> u32 {
        cap.min(self.policy.base_send_allowance.saturating_sub(self.spent))
    }

    /// Reserve one physical send up front (the reservation IS the charge).
    pub fn reserve(
        &mut self,
        intent: &DispatchIntent,
        seal: TurnReplaySeal,
    ) -> Result<DispatchPermit, BudgetDenial> {
        if !seal.allows_dispatch(intent.send_class) {
            return Err(BudgetDenial::TurnSealed(
                seal.refusal().unwrap_or(SealReason::NonReplayable),
            ));
        }
        if !intent.replay_safe {
            return Err(BudgetDenial::NotReplaySafe);
        }
        if self.spent >= self.policy.max_total_model_sends {
            return Err(BudgetDenial::TotalExhausted);
        }

        let auxiliary = intent.send_class == SendClass::Auxiliary;
        let changes_target = !auxiliary
            && self
                .last_target_key
                .as_deref()
                .is_some_and(|last| last != intent.target_key);
        let is_alternate_target = changes_target
            || intent.send_class == SendClass::AccountFailover
            || (intent.send_class == SendClass::AccountRejection
                && !self.policy.account_rejection_traversal)
            || intent.send_class == SendClass::ComboFailover;
        let charges_transition = changes_target && !intent.rebased_target;
        let charges_alternate = is_alternate_target && !intent.rebased_target;

        if is_alternate_target
            && charges_transition
            && self.target_transitions >= self.policy.max_target_transitions
        {
            return Err(BudgetDenial::TargetTransitionExhausted);
        }
        if charges_alternate && self.alternate_target_sends >= self.policy.max_alternate_target_sends
        {
            return Err(BudgetDenial::AlternateTargetExhausted);
        }

        let draws_reserve = self.spent >= self.policy.base_send_allowance;
        if draws_reserve {
            if !intent.send_class.is_reserve_funded() {
                return Err(BudgetDenial::BaseAllowanceExhausted);
            }
            if self.reserve_spent || self.policy.final_recovery_allowance == 0 {
                return Err(BudgetDenial::FinalRecoverySpent);
            }
        }

        let id = self.next_permit_id;
        self.next_permit_id = self.next_permit_id.saturating_add(1);
        self.spent += 1;
        if draws_reserve {
            self.reserve_spent = true;
        }
        if !auxiliary {
            self.target_reservations.push(TargetReservation {
                id,
                target_key: intent.target_key.clone(),
                send_class: intent.send_class,
                rebased_target: intent.rebased_target,
            });
            self.recompute_target_accounting();
        }
        self.reservations.insert(
            id,
            ReservationRecord {
                status: PermitStatus::Open,
                auxiliary,
                drew_reserve: draws_reserve,
            },
        );
        Ok(DispatchPermit {
            budget_id: self.budget_id,
            id,
            send_class: intent.send_class,
            target_key: intent.target_key.clone(),
        })
    }

    /// Confirm physical dispatch on a reserved permit issued by this budget.
    pub fn use_permit(&mut self, permit: &DispatchPermit) -> bool {
        if permit.budget_id != self.budget_id {
            return false;
        }
        let Some(rec) = self.reservations.get_mut(&permit.id) else {
            return false;
        };
        if rec.status != PermitStatus::Open {
            return false;
        }
        rec.status = PermitStatus::Used;
        true
    }

    /// Idempotently refund an unused reservation issued by this budget.
    ///
    /// Recomputes target transitions and alternate-target counts from surviving
    /// reservations so releasing an earlier unused failover permit never erases
    /// a transition still backed by a surviving send to that target.
    pub fn release(&mut self, permit: &DispatchPermit) -> bool {
        if permit.budget_id != self.budget_id {
            return false;
        }
        let Some(rec) = self.reservations.get_mut(&permit.id) else {
            return false;
        };
        if rec.status != PermitStatus::Open {
            return false;
        }
        rec.status = PermitStatus::Released;
        let auxiliary = rec.auxiliary;
        let drew_reserve = rec.drew_reserve;
        self.spent = self.spent.saturating_sub(1);
        if drew_reserve {
            self.reserve_spent = false;
        }
        if !auxiliary {
            if let Some(pos) = self
                .target_reservations
                .iter()
                .position(|entry| entry.id == permit.id)
            {
                self.target_reservations.remove(pos);
            }
            self.recompute_target_accounting();
        }
        true
    }

    /// Claim one operator-granted replacement for an ambiguous failure, holding
    /// the logical request to the smallest ceiling any leg has presented.
    pub fn claim_ambiguous_resend(&mut self, limit: u32, seal: TurnReplaySeal) -> bool {
        if seal.is_sealed() || limit == 0 {
            return false;
        }
        let next_ceiling = match self.ambiguous_ceiling {
            None => limit,
            Some(existing) => existing.min(limit),
        };
        self.ambiguous_ceiling = Some(next_ceiling);
        if self.ambiguous_claimed >= next_ceiling {
            return false;
        }
        self.ambiguous_claimed += 1;
        true
    }

    fn recompute_target_accounting(&mut self) {
        let mut transitions = 0u32;
        let mut alternates = 0u32;
        let mut prev_target: Option<&str> = None;

        for entry in &self.target_reservations {
            let changes_target = prev_target.is_some_and(|last| last != entry.target_key);
            let is_alternate = changes_target
                || entry.send_class == SendClass::AccountFailover
                || (entry.send_class == SendClass::AccountRejection
                    && !self.policy.account_rejection_traversal)
                || entry.send_class == SendClass::ComboFailover;
            if !entry.rebased_target {
                if changes_target {
                    transitions += 1;
                }
                if is_alternate {
                    alternates += 1;
                }
            }
            prev_target = Some(entry.target_key.as_str());
        }

        self.target_transitions = transitions;
        self.alternate_target_sends = alternates;
        self.last_target_key = prev_target.map(str::to_owned);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        BudgetDenial, DispatchIntent, ExecutionBudget, ExecutionBudgetPolicy, SendClass,
    };
    use crate::turn_state::TurnReplaySeal;

    #[test]
    fn pre_deducts_refunds_idempotently_and_enforces_transition_caps() {
        let mut budget = ExecutionBudget::new();
        let unsealed = TurnReplaySeal::Unsealed;

        let p1 = budget
            .reserve(&DispatchIntent::new(SendClass::Initial, "acct/a"), unsealed)
            .unwrap();
        assert_eq!(budget.spent(), 1);
        assert!(budget.use_permit(&p1));
        assert!(!budget.use_permit(&p1));
        assert!(!budget.release(&p1));

        let aux = budget
            .reserve(
                &DispatchIntent::new(SendClass::Auxiliary, "search:q1"),
                unsealed,
            )
            .unwrap();
        assert_eq!(budget.last_target_key(), Some("acct/a"));
        assert_eq!(budget.spent(), 2);

        let p2 = budget
            .reserve(
                &DispatchIntent::new(SendClass::Transient, "acct/a"),
                unsealed,
            )
            .unwrap();
        assert!(budget.use_permit(&p2));
        assert_eq!(
            budget.reserve(
                &DispatchIntent::new(SendClass::Transient, "acct/a"),
                unsealed
            ),
            Err(BudgetDenial::BaseAllowanceExhausted)
        );

        let hop = budget
            .reserve(
                &DispatchIntent::new(SendClass::AccountFailover, "acct/b"),
                unsealed,
            )
            .unwrap();
        assert_eq!(budget.spent(), 4);
        assert_eq!(budget.target_transitions(), 1);
        assert!(budget.reserve_spent());
        assert_eq!(
            budget.reserve(
                &DispatchIntent::new(SendClass::ComboFailover, "acct/c"),
                unsealed
            ),
            Err(BudgetDenial::TotalExhausted)
        );
        assert!(budget.release(&hop));
        assert!(!budget.release(&hop));
        assert_eq!(budget.spent(), 3);
        assert_eq!(budget.target_transitions(), 0);
        assert!(!budget.reserve_spent());
        assert_eq!(budget.last_target_key(), Some("acct/a"));

        assert!(budget.release(&aux));
        assert_eq!(budget.spent(), 2);
        let hop2 = budget
            .reserve(
                &DispatchIntent::new(SendClass::AccountFailover, "acct/b"),
                unsealed,
            )
            .unwrap();
        assert!(budget.use_permit(&hop2));
        assert_eq!(
            budget.reserve(
                &DispatchIntent::new(SendClass::ComboFailover, "acct/c"),
                unsealed
            ),
            Err(BudgetDenial::TargetTransitionExhausted)
        );
    }

    #[test]
    fn tight_ceiling_blocks_concurrent_racer_and_ambiguous_grant_keeps_min_ceiling() {
        let unsealed = TurnReplaySeal::Unsealed;
        let mut tight = ExecutionBudget::with_policy(ExecutionBudgetPolicy {
            max_total_model_sends: 1,
            base_send_allowance: 1,
            final_recovery_allowance: 0,
            max_alternate_target_sends: 1,
            max_target_transitions: 1,
            account_rejection_traversal: false,
        });
        let first = tight
            .reserve(&DispatchIntent::new(SendClass::Initial, "a"), unsealed)
            .unwrap();
        assert_eq!(
            tight.reserve(&DispatchIntent::new(SendClass::Initial, "a"), unsealed),
            Err(BudgetDenial::TotalExhausted)
        );
        assert!(tight.release(&first));
        assert!(
            tight
                .reserve(&DispatchIntent::new(SendClass::Initial, "a"), unsealed)
                .is_ok()
        );

        assert!(tight.claim_ambiguous_resend(1, unsealed));
        assert!(!tight.claim_ambiguous_resend(2, unsealed));
        assert!(tight.ambiguous_resend_spent());
    }
}

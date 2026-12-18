//! Pure sans-IO turn coordination state machine:
//! - [`TurnReplaySeal`] (irreversible replay seal matching `src/lib/turn-replay-gate.ts`)
//! - [`TurnCoordinatorState`] (unifying [`OutputCommitGate`], [`TurnReplaySeal`], and [`ExecutionBudget`])
//! - Re-exports [`OutputCommitGate`] and [`ExecutionBudget`] types for one-stop consumption.

pub use crate::commit_gate::{
    CommitDecision, CommitReason, OutputCommitGate, OutputCommitGateOptions,
};
pub use crate::execution_budget::{
    BudgetDenial, DispatchIntent, DispatchPermit, ExecutionBudget, ExecutionBudgetPolicy, SendClass,
};
use crate::json_lite::{JsonValue, parse_json};

const MAX_REPLAY_ENVELOPE_DEPTH: usize = 12;

/// Matches `isReplayRefusalCode` in `src/lib/upstream-retry.ts:207-209`
/// and `HINTS` in `src/lib/turn-replay-receipt.ts:22`.
const REPLAY_REFUSAL_CODES: &[&str] = &[
    "upstream_response_refused",
    "upstream_reset_replay_refused",
];

/// Irreversible reason a logical turn may no longer be dispatched again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealReason {
    HeaderVeto,
    BodyVeto,
    NonReplayable,
    CommittedOutput,
}

/// Irreversible turn replay seal: `Unsealed -> Sealed(reason)`.
///
/// The first seal reason is permanently retained; later seals never overwrite it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TurnReplaySeal {
    #[default]
    Unsealed,
    Sealed(SealReason),
}

impl TurnReplaySeal {
    pub fn new() -> Self {
        Self::Unsealed
    }

    /// Seal the turn irreversibly. Returns the effective (first) seal reason.
    pub fn seal(&mut self, reason: SealReason) -> SealReason {
        match *self {
            Self::Unsealed => {
                *self = Self::Sealed(reason);
                reason
            }
            Self::Sealed(existing) => existing,
        }
    }

    pub fn is_sealed(&self) -> bool {
        matches!(self, Self::Sealed(_))
    }

    pub fn refusal(&self) -> Option<SealReason> {
        match *self {
            Self::Unsealed => None,
            Self::Sealed(reason) => Some(reason),
        }
    }

    /// Whether a physical dispatch of `send_class` is allowed under this seal.
    ///
    /// Once sealed, every turn-carrying send class is permanently refused;
    /// helper classes (`Auxiliary`, `Prewarm`) remain outside the turn.
    pub fn allows_dispatch(&self, send_class: SendClass) -> bool {
        !self.is_sealed() || send_class.is_non_turn()
    }

    /// Direct physical-send backstop for turn-carrying requests.
    pub fn allows_physical_turn_send(&self) -> bool {
        !self.is_sealed()
    }
}

/// Unified pure sans-IO coordinator for one logical turn.
///
/// Deliberately not `Clone` and does not expose unrestricted `&mut ExecutionBudget`
/// so callers cannot bypass the coordinator's live [`TurnReplaySeal`].
#[derive(Debug)]
pub struct TurnCoordinatorState {
    budget: ExecutionBudget,
    seal: TurnReplaySeal,
    gate_options: OutputCommitGateOptions,
    commit_gate: OutputCommitGate,
}

impl Default for TurnCoordinatorState {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnCoordinatorState {
    pub fn new() -> Self {
        Self::with_config(
            ExecutionBudgetPolicy::default(),
            OutputCommitGateOptions::default(),
        )
    }

    pub fn with_config(
        budget_policy: ExecutionBudgetPolicy,
        gate_options: OutputCommitGateOptions,
    ) -> Self {
        Self {
            budget: ExecutionBudget::with_policy(budget_policy),
            seal: TurnReplaySeal::new(),
            gate_options,
            commit_gate: OutputCommitGate::with_options(gate_options),
        }
    }

    pub fn budget(&self) -> &ExecutionBudget {
        &self.budget
    }

    pub fn seal(&self) -> TurnReplaySeal {
        self.seal
    }

    pub fn commit_gate(&self) -> &OutputCommitGate {
        &self.commit_gate
    }

    pub fn is_sealed(&self) -> bool {
        self.seal.is_sealed()
    }

    pub fn is_output_committed(&self) -> bool {
        self.commit_gate.is_committed()
    }

    pub fn can_replay(&self) -> bool {
        !self.seal.is_sealed() && !self.commit_gate.is_settled()
    }

    pub fn reserve_dispatch(
        &mut self,
        intent: &DispatchIntent,
    ) -> Result<DispatchPermit, BudgetDenial> {
        self.budget.reserve(intent, self.seal)
    }

    /// Physical-send backstop + single-use permit consumption.
    ///
    /// When a turn-carrying failover/retry attempt is confirmed while the turn
    /// is still unsealed and uncommitted, resets the per-attempt preflight
    /// commit gate so prior attempt chunk/byte counts do not leak across hops.
    pub fn confirm_dispatch(&mut self, permit: &DispatchPermit) -> bool {
        if !self.seal.allows_dispatch(permit.send_class()) {
            return false;
        }
        if !self.budget.use_permit(permit) {
            return false;
        }
        if !permit.send_class().is_non_turn() {
            let _ = self.reset_attempt_commit_gate();
        }
        true
    }

    pub fn release_dispatch(&mut self, permit: &DispatchPermit) -> bool {
        self.budget.release(permit)
    }

    /// Claim an operator-granted ambiguous resend against the coordinator's live seal.
    pub fn claim_ambiguous_resend(&mut self, limit: u32) -> bool {
        self.budget.claim_ambiguous_resend(limit, self.seal)
    }

    /// Reset the per-attempt commit gate when still unsealed and unsettled.
    /// Preserves both [`TurnReplaySeal`] and [`ExecutionBudget`].
    pub fn reset_attempt_commit_gate(&mut self) -> bool {
        if self.seal.is_sealed() || self.commit_gate.is_settled() {
            return false;
        }
        self.commit_gate = OutputCommitGate::with_options(self.gate_options);
        true
    }

    /// Observe `x-should-retry` header; `"false"` irreversibly seals `HeaderVeto`.
    pub fn observe_response_headers(
        &mut self,
        should_retry_header: Option<&str>,
    ) -> Option<SealReason> {
        if let Some(raw) = should_retry_header
            && raw.trim().eq_ignore_ascii_case("false")
        {
            return Some(self.seal.seal(SealReason::HeaderVeto));
        }
        self.seal.refusal()
    }

    /// Observe one decoded SSE event:
    /// 1. Short-circuits without parsing once both gate and seal are settled.
    /// 2. Enforces preflight byte/chunk limits before parsing the JSON body.
    /// 3. Parses admitted payloads once, sharing the parsed value across body-veto
    ///    and output-commit classification (with `BodyVeto` precedence).
    pub fn observe_sse_event(
        &mut self,
        event_name: Option<&str>,
        data: &str,
        raw_bytes: usize,
    ) -> CommitDecision {
        if let Some(settled) = self.commit_gate.settled_decision()
            && self.seal.is_sealed()
        {
            return settled;
        }
        let byte_decision = self.commit_gate.observe_chunk_bytes(raw_bytes);
        if !matches!(byte_decision, CommitDecision::Hold) {
            self.apply_decision_seal(&byte_decision);
            return byte_decision;
        }

        let parsed = parse_json(data);
        if let Some(ref value) = parsed
            && is_body_replay_veto_value(value)
        {
            self.seal.seal(SealReason::BodyVeto);
        }
        let decision = self
            .commit_gate
            .observe_parsed_payload(event_name, parsed.as_ref());
        self.apply_decision_seal(&decision);
        decision
    }

    pub fn seal_non_replayable(&mut self) -> SealReason {
        self.seal.seal(SealReason::NonReplayable)
    }

    fn apply_decision_seal(&mut self, decision: &CommitDecision) {
        match decision {
            CommitDecision::Committed(_) => {
                self.seal.seal(SealReason::CommittedOutput);
            }
            CommitDecision::AcceptedTerminal(_) => {
                self.seal.seal(SealReason::NonReplayable);
            }
            CommitDecision::Hold => {}
        }
    }
}

/// Detect explicit upstream body replay vetoes (`retryable: false` or refusal codes)
/// across protocol error carriers and bounded `cause`/`details`/`incomplete_details`
/// branches, without matching model output text or echoed metadata.
pub fn is_body_replay_veto(payload: &str) -> bool {
    let Some(parsed) = parse_json(payload) else {
        return false;
    };
    is_body_replay_veto_value(&parsed)
}

fn is_body_replay_veto_value(parsed: &JsonValue) -> bool {
    if parsed.as_object().is_none() {
        return false;
    }
    let event_type = parsed.get("type").and_then(JsonValue::as_str);
    let is_terminal_or_error = match event_type {
        Some("response.completed" | "response.failed" | "response.incomplete" | "error") => true,
        Some(_) => false,
        None => {
            parsed.has_own("error")
                || parsed.has_own("last_error")
                || parsed.has_own("incomplete_details")
                || parsed.has_own("retryable")
        }
    };
    if !is_terminal_or_error {
        return false;
    }

    let response = parsed.get("response").filter(|v| v.as_object().is_some());
    let legacy_error_last_error = parsed
        .get("error")
        .filter(|v| v.as_object().is_some())
        .and_then(|e| e.get("last_error"));
    // Matches `replayRefusalProviderErrorVerdict` in `src/lib/upstream-retry.ts:214-255`.
    let roots: [(Option<&JsonValue>, usize); 9] = [
        (Some(parsed), 0),
        (parsed.get("error"), 1),
        (parsed.get("last_error"), 1),
        (legacy_error_last_error, 1),
        (parsed.get("incomplete_details"), 1),
        (response, 1),
        (response.and_then(|r| r.get("error")), 2),
        (response.and_then(|r| r.get("last_error")), 2),
        (response.and_then(|r| r.get("incomplete_details")), 2),
    ];
    roots
        .into_iter()
        .any(|(carrier, depth)| carrier.is_some_and(|v| visit_replay_carrier(v, depth, false)))
}

fn visit_replay_carrier(value: &JsonValue, depth: usize, in_details: bool) -> bool {
    if depth > MAX_REPLAY_ENVELOPE_DEPTH {
        return false;
    }
    if in_details && let Some(items) = value.as_array() {
        return items
            .iter()
            .any(|item| visit_replay_carrier(item, depth + 1, true));
    }
    if value.as_object().is_none() {
        return false;
    }
    if value.get("retryable").and_then(JsonValue::as_bool) == Some(false) {
        return true;
    }
    if let Some(code) = value.get("code").and_then(JsonValue::as_str)
        && REPLAY_REFUSAL_CODES.contains(&code)
    {
        return true;
    }
    if let Some(cause) = value.get("cause")
        && visit_replay_carrier(cause, depth + 1, false)
    {
        return true;
    }
    if let Some(details) = value.get("details")
        && visit_replay_carrier(details, depth + 1, true)
    {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{
        BudgetDenial, CommitDecision, DispatchIntent, SealReason, SendClass, TurnCoordinatorState,
        TurnReplaySeal, is_body_replay_veto,
    };

    #[test]
    fn seal_is_irreversible_and_blocks_all_turn_classes() {
        let mut seal = TurnReplaySeal::new();
        assert!(!seal.is_sealed());
        assert_eq!(seal.seal(SealReason::HeaderVeto), SealReason::HeaderVeto);
        assert_eq!(seal.seal(SealReason::CommittedOutput), SealReason::HeaderVeto);
        assert_eq!(seal.refusal(), Some(SealReason::HeaderVeto));
        for cls in [
            SendClass::Initial,
            SendClass::Transient,
            SendClass::AuthRecovery,
            SendClass::Repair,
            SendClass::AccountFailover,
            SendClass::ComboFailover,
        ] {
            assert!(!seal.allows_dispatch(cls));
        }
        assert!(seal.allows_dispatch(SendClass::Auxiliary));
        assert!(seal.allows_dispatch(SendClass::Prewarm));
    }

    #[test]
    fn coordinator_allows_pre_output_failover_and_seals_on_veto_or_output() {
        let mut coord = TurnCoordinatorState::new();
        let initial = coord
            .reserve_dispatch(&DispatchIntent::new(SendClass::Initial, "acct/a"))
            .unwrap();
        assert!(coord.confirm_dispatch(&initial));

        assert_eq!(
            coord.observe_sse_event(None, r#"{"type":"codex.rate_limits"}"#, 28),
            CommitDecision::Hold
        );
        assert_eq!(
            coord.observe_sse_event(
                Some("response.created"),
                r#"{"type":"response.created","response":{"status":"in_progress","output":[]}}"#,
                75,
            ),
            CommitDecision::Hold
        );
        assert!(coord.can_replay());

        let hop = coord
            .reserve_dispatch(&DispatchIntent::new(SendClass::AccountFailover, "acct/b"))
            .unwrap();
        assert!(coord.confirm_dispatch(&hop));

        assert!(matches!(
            coord.observe_sse_event(
                Some("response.output_text.delta"),
                r#"{"type":"response.output_text.delta","delta":"hello"}"#,
                54,
            ),
            CommitDecision::Committed(_)
        ));
        assert!(!coord.can_replay());
        assert_eq!(coord.seal().refusal(), Some(SealReason::CommittedOutput));
        assert_eq!(
            coord.reserve_dispatch(&DispatchIntent::new(SendClass::Transient, "acct/b")),
            Err(BudgetDenial::TurnSealed(SealReason::CommittedOutput))
        );

        assert!(!is_body_replay_veto(
            r#"{"type":"response.output_text.delta","delta":"retryable: false"}"#
        ));
        assert!(is_body_replay_veto(
            r#"{"type":"response.failed","response":{"error":{"retryable":false}}}"#
        ));
        assert!(is_body_replay_veto(
            r#"{"error":{"code":"upstream_response_refused","message":"no"}}"#
        ));

        let mut vetoed = TurnCoordinatorState::new();
        let open = vetoed
            .reserve_dispatch(&DispatchIntent::new(SendClass::Initial, "acct/a"))
            .unwrap();
        assert_eq!(
            vetoed.observe_response_headers(Some("false")),
            Some(SealReason::HeaderVeto)
        );
        assert!(!vetoed.confirm_dispatch(&open));
        assert!(!vetoed.claim_ambiguous_resend(1));
        assert!(vetoed.release_dispatch(&open));
    }
}

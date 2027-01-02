//! Centralized execution budget, replay seal, output commit gate, and terminal
//! boundary orchestrator composing `ocx-protocol` primitives in one authority.

use std::time::Duration;

use hyper::header::{HeaderName, HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, StatusCode};
use ocx_protocol::{
    BoundaryClose, BudgetDenial, CommitDecision, DispatchIntent, DispatchPermit, ExecutionBudget,
    ExecutionBudgetPolicy, ObservedFrame, OutputCommitGate, OutputCommitGateOptions, SealReason,
    SendClass, SseFrameError, TerminalBoundary, TurnCoordinatorState, TurnReplaySeal,
    is_body_replay_veto,
};

use crate::state::UsageTotals;
use crate::turn_lifecycle::{ReplayProof, UnsealedTurn};

pub const DEFAULT_MAX_TOTAL_SENDS: u32 = 4;
pub const DEFAULT_PRIMARY_SENDS: u32 = 3;
pub const DEFAULT_RECOVERY_SENDS: u32 = 1;
pub const DEFAULT_SLOW_ATTEMPT_THRESHOLD: Duration = Duration::from_secs(15);
pub const DEFAULT_RETRY_AFTER_CEILING: Duration = Duration::from_secs(60);

pub const UPSTREAM_RESET_REPLAY_REFUSED_CODE: &str = "upstream_reset_replay_refused";
pub const HEADER_X_SHOULD_RETRY: HeaderName = HeaderName::from_static("x-should-retry");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnBudgetPolicy {
    pub budget: ExecutionBudgetPolicy,
    pub gate: OutputCommitGateOptions,
    pub retry_on_reset: bool,
    pub retry_on_429: bool,
    pub replay_refusal_retryable: bool,
    pub slow_attempt_threshold: Duration,
    pub retry_after_ceiling: Duration,
}

impl Default for TurnBudgetPolicy {
    fn default() -> Self {
        Self {
            budget: ExecutionBudgetPolicy::codex_text_guarded(),
            gate: OutputCommitGateOptions::default(),
            retry_on_reset: false,
            retry_on_429: false,
            replay_refusal_retryable: false,
            slow_attempt_threshold: DEFAULT_SLOW_ATTEMPT_THRESHOLD,
            retry_after_ceiling: DEFAULT_RETRY_AFTER_CEILING,
        }
    }
}

/// Reserved dispatch permit that has NOT yet sent bytes on the wire.
/// Dropping or passing it to `refund_pre_connect` refunds the budget slot on
/// 0-byte pre-connect failures; `confirm_wire_send` consumes it irreversibly.
#[derive(Debug)]
pub struct PendingDispatch {
    permit: DispatchPermit,
}

impl PendingDispatch {
    pub fn id(&self) -> u64 {
        self.permit.id()
    }

    pub fn send_class(&self) -> SendClass {
        self.permit.send_class()
    }

    pub fn target_key(&self) -> &str {
        self.permit.target_key()
    }
}

/// Proof that a reserved permit actually dispatched bytes to upstream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmedDispatch {
    pub permit_id: u64,
    pub send_class: SendClass,
    pub target_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryDirective {
    /// Retry on the same target within the remaining execution budget.
    RetrySameTarget,
    /// Never retry the same target; may fail over to an alternate target if unsealed.
    FailoverOnly,
    /// Stop retrying and return the error directly.
    Stop,
}

/// Client-facing replay refusal contract matching `src/lib/upstream-retry.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayRefusalDirective {
    pub status: StatusCode,
    pub should_retry_header: &'static str,
    pub code: &'static str,
}

impl ReplayRefusalDirective {
    pub fn apply_headers(&self, headers: &mut HeaderMap) {
        headers.remove(RETRY_AFTER);
        headers.insert(
            HEADER_X_SHOULD_RETRY,
            HeaderValue::from_static(self.should_retry_header),
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AmbiguousResetOutcome {
    /// At most 1 self-contained `retryOnReset` fallback authorized (still subject to send budget).
    AllowSingleReplacement,
    /// Turn is sealed `NonReplayable` and must answer with this refusal directive.
    Refuse(ReplayRefusalDirective),
}

/// Explicit usage outcome: unresolved usage is NEVER coerced to zero tokens.
#[derive(Debug, Clone, PartialEq)]
pub enum UsageOutcome {
    Reported(UsageTotals),
    Unresolved,
}

impl UsageOutcome {
    pub fn status_str(&self) -> &'static str {
        match self {
            Self::Reported(_) => "reported",
            Self::Unresolved => "unresolved",
        }
    }

    pub fn totals(&self) -> Option<&UsageTotals> {
        match self {
            Self::Reported(u) => Some(u),
            Self::Unresolved => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TurnSettlement {
    pub status: u16,
    pub terminal_status: Option<String>,
    pub close_reason: String,
    pub error_code: Option<String>,
    pub usage: UsageOutcome,
    pub sends_started: u32,
    pub sends_settled: u32,
    pub sends_unresolved: u32,
    pub seal_reason: Option<SealReason>,
    pub salvaged_after_cancel: bool,
}

/// Single authoritative orchestrator composing `ocx-protocol`'s `TurnCoordinatorState`
/// (`ExecutionBudget`, `TurnReplaySeal`, `OutputCommitGate`) and `TerminalBoundary`
/// alongside the linear `UnsealedTurn` proof token.
#[derive(Debug)]
pub struct TurnBudgetOrchestrator {
    policy: TurnBudgetPolicy,
    coord: TurnCoordinatorState,
    proof: ReplayProof,
    boundary: TerminalBoundary,
    preflight_comment_bytes: usize,
    preflight_comment_chunks: usize,
    sends_confirmed: u32,
    sends_settled: u32,
    observed_usage: Option<UsageTotals>,
    replacement_in_flight: bool,
    settled: bool,
}

impl Default for TurnBudgetOrchestrator {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnBudgetOrchestrator {
    pub fn new() -> Self {
        Self::with_policy(TurnBudgetPolicy::default())
    }

    pub fn with_policy(policy: TurnBudgetPolicy) -> Self {
        Self {
            coord: TurnCoordinatorState::with_config(policy.budget, policy.gate),
            proof: ReplayProof::new(),
            boundary: TerminalBoundary::new(),
            policy,
            preflight_comment_bytes: 0,
            preflight_comment_chunks: 0,
            sends_confirmed: 0,
            sends_settled: 0,
            observed_usage: None,
            replacement_in_flight: false,
            settled: false,
        }
    }

    pub fn policy(&self) -> TurnBudgetPolicy {
        self.policy
    }

    pub fn budget(&self) -> &ExecutionBudget {
        self.coord.budget()
    }

    pub fn commit_gate(&self) -> &OutputCommitGate {
        self.coord.commit_gate()
    }

    pub fn boundary(&self) -> &TerminalBoundary {
        &self.boundary
    }

    pub fn seal(&self) -> TurnReplaySeal {
        match self.proof.seal_reason() {
            None => self.coord.seal(),
            Some(reason) => TurnReplaySeal::Sealed(reason),
        }
    }

    pub fn is_sealed(&self) -> bool {
        !self.proof.is_unsealed() || self.coord.is_sealed()
    }

    pub fn can_replay(&self) -> bool {
        self.proof.is_unsealed()
            && self.coord.can_replay()
            && !self.coord.budget().ambiguous_resend_spent()
    }

    pub fn sends_confirmed(&self) -> u32 {
        self.sends_confirmed
    }

    pub fn sends_settled(&self) -> u32 {
        self.sends_settled
    }

    pub fn observed_usage(&self) -> Option<&UsageTotals> {
        self.observed_usage.as_ref()
    }

    pub fn is_settled(&self) -> bool {
        self.settled
    }

    /// Borrow the linear `UnsealedTurn` proof token; fails with the irreversible
    /// `SealReason` once sealed.
    pub fn unsealed_proof_mut(&mut self) -> Result<&mut UnsealedTurn, SealReason> {
        self.proof.as_unsealed_mut()
    }

    /// Reserve one dispatch permit up front. Turn-carrying dispatches require the
    /// linear `UnsealedTurn` proof to still be unsealed.
    pub fn reserve_dispatch(
        &mut self,
        intent: &DispatchIntent,
    ) -> Result<PendingDispatch, BudgetDenial> {
        if !intent.send_class.is_non_turn() {
            self.proof
                .as_unsealed_mut()
                .map_err(BudgetDenial::TurnSealed)?;
        }
        let permit = self.coord.reserve_dispatch(intent)?;
        Ok(PendingDispatch { permit })
    }

    /// Refund an unused reservation after a 0-byte pre-connect failure (DNS, SSRF,
    /// invalid URL, TCP connect refusal before bytes leave).
    pub fn refund_pre_connect(&mut self, pending: PendingDispatch) -> bool {
        self.coord.release_dispatch(&pending.permit)
    }

    /// Confirm physical wire dispatch on a reserved permit. Resets the per-attempt
    /// `OutputCommitGate` and `TerminalBoundary` for fresh attempt inspection.
    /// If this send is the single authorized `retryOnReset` replacement, immediately
    /// seals `NonReplayable` once dispatched so no 3rd model send can ever occur.
    pub fn confirm_wire_send(
        &mut self,
        pending: PendingDispatch,
    ) -> Result<ConfirmedDispatch, BudgetDenial> {
        if !pending.permit.send_class().is_non_turn()
            && let Err(reason) = self.proof.as_unsealed_mut()
        {
            let _ = self.coord.release_dispatch(&pending.permit);
            return Err(BudgetDenial::TurnSealed(reason));
        }
        if !self.coord.confirm_dispatch(&pending.permit) {
            return Err(BudgetDenial::TotalExhausted);
        }
        if !pending.permit.send_class().is_non_turn() {
            self.sends_confirmed = self.sends_confirmed.saturating_add(1);
            self.preflight_comment_bytes = 0;
            self.preflight_comment_chunks = 0;
            self.boundary = TerminalBoundary::new();
            if self.replacement_in_flight {
                self.seal_turn(SealReason::NonReplayable);
            }
        }
        Ok(ConfirmedDispatch {
            permit_id: pending.permit.id(),
            send_class: pending.permit.send_class(),
            target_key: pending.permit.target_key().to_owned(),
        })
    }

    pub fn record_attempt_settled(&mut self) {
        self.sends_settled = self.sends_settled.saturating_add(1);
    }

    pub fn seal_turn(&mut self, reason: SealReason) -> SealReason {
        let effective = self.proof.seal(reason);
        match reason {
            SealReason::HeaderVeto => {
                let _ = self.coord.observe_response_headers(Some("false"));
            }
            _ => {
                let _ = self.coord.seal_non_replayable();
            }
        }
        effective
    }

    /// Observe `x-should-retry`; `"false"` irreversibly seals `HeaderVeto`.
    pub fn observe_response_headers(
        &mut self,
        should_retry_header: Option<&str>,
    ) -> Option<SealReason> {
        if let Some(raw) = should_retry_header
            && raw.trim().eq_ignore_ascii_case("false")
        {
            let _ = self.coord.observe_response_headers(Some("false"));
            return Some(self.proof.seal(SealReason::HeaderVeto));
        }
        self.proof.seal_reason()
    }

    /// Observe a non-streaming rejection body for explicit replay vetoes.
    pub fn observe_error_body(&mut self, body: &str) -> Option<SealReason> {
        if is_body_replay_veto(body) {
            let _ = self.coord.seal_non_replayable();
            return Some(self.proof.seal(SealReason::BodyVeto));
        }
        self.proof.seal_reason()
    }

    /// Feed raw upstream SSE bytes through the single `TerminalBoundary` and
    /// `TurnCoordinatorState::observe_event` (single-pass JSON, BOM/UTF-8 safe,
    /// full comment byte/chunk accounting).
    pub fn feed_sse_chunk(&mut self, chunk: &[u8]) -> Result<Vec<ObservedFrame>, SseFrameError> {
        let frames = self.boundary.feed_observed(chunk)?;
        self.observe_frames(&frames);
        Ok(frames)
    }

    pub fn finish_sse_eof(&mut self) -> Result<(Vec<ObservedFrame>, BoundaryClose), SseFrameError> {
        let (frames, close) = self.boundary.finish_observed()?;
        self.observe_frames(&frames);
        Ok((frames, close))
    }

    pub fn reset_sse_stream(&mut self) -> (Vec<ObservedFrame>, BoundaryClose) {
        let (frames, close) = self.boundary.reset_observed();
        self.observe_frames(&frames);
        (frames, close)
    }

    fn observe_frames(&mut self, frames: &[ObservedFrame]) {
        for frame in frames {
            let raw_bytes = frame.frame.block.len() + frame.frame.delimiter.len();
            if frame.named_without_data {
                self.seal_turn(SealReason::NonReplayable);
            }
            if let Some(event) = &frame.event {
                if let Some(u) = &event.usage {
                    self.observed_usage =
                        Some(UsageTotals::from_counts(u.input, u.output, u.total));
                }
                let decision = self.coord.observe_event(event, raw_bytes);
                if let Some(reason) = self.coord.seal().refusal() {
                    self.proof.seal(reason);
                }
                match decision {
                    CommitDecision::Committed(_) => {
                        self.seal_turn(SealReason::CommittedOutput);
                    }
                    CommitDecision::AcceptedTerminal(_) => {
                        self.seal_turn(SealReason::NonReplayable);
                    }
                    CommitDecision::Hold => {}
                }
            } else {
                self.preflight_comment_bytes =
                    self.preflight_comment_bytes.saturating_add(raw_bytes);
                self.preflight_comment_chunks = self.preflight_comment_chunks.saturating_add(1);
            }
            let total_bytes = self
                .coord
                .commit_gate()
                .buffered_bytes()
                .saturating_add(self.preflight_comment_bytes);
            let total_chunks = self
                .coord
                .commit_gate()
                .buffered_chunks()
                .saturating_add(self.preflight_comment_chunks);
            if total_bytes > self.policy.gate.max_buffered_bytes
                || total_chunks > self.policy.gate.max_buffered_chunks
            {
                self.seal_turn(SealReason::CommittedOutput);
            }
        }
    }

    /// Classify an HTTP error status against Phase 14 §11 retry policy:
    /// - `500/502/503/504/520-522`: retry same target within budget (subject to
    ///   slow-attempt threshold and Retry-After ceiling).
    /// - `429`: retry same target ONLY if `retry_on_429` is enabled.
    /// - `529`: NEVER retry same target (`FailoverOnly`).
    pub fn classify_http_status(
        &self,
        status: u16,
        attempt_elapsed: Duration,
        retry_after: Option<Duration>,
    ) -> RetryDirective {
        if !self.can_replay() || self.replacement_in_flight {
            return RetryDirective::Stop;
        }
        if status == 529 {
            return RetryDirective::FailoverOnly;
        }
        if status == 429 {
            if !self.policy.retry_on_429 {
                return RetryDirective::FailoverOnly;
            }
            if retry_after.is_some_and(|d| d > self.policy.retry_after_ceiling) {
                return RetryDirective::Stop;
            }
            return RetryDirective::RetrySameTarget;
        }
        if is_transient_retryable_status(status) {
            if attempt_elapsed > self.policy.slow_attempt_threshold {
                return RetryDirective::Stop;
            }
            if retry_after.is_some_and(|d| d > self.policy.retry_after_ceiling) {
                return RetryDirective::Stop;
            }
            return RetryDirective::RetrySameTarget;
        }
        RetryDirective::Stop
    }

    /// Handle an ambiguous post-send reset (`NonReplayable` risk):
    /// - If `retry_on_reset && self_contained && !explicit_veto`, allows at most 1
    ///   replacement claim against `ExecutionBudget` BEFORE sealing; confirming
    ///   that send on the wire immediately seals `NonReplayable`.
    /// - Otherwise seals `NonReplayable` and returns `429 + x-should-retry: false`
    ///   (or `502 + x-should-retry: true` when `replay_refusal_retryable && !explicit_veto`).
    pub fn handle_ambiguous_reset(
        &mut self,
        self_contained: bool,
        explicit_veto: bool,
    ) -> AmbiguousResetOutcome {
        if explicit_veto {
            self.seal_turn(SealReason::BodyVeto);
            return AmbiguousResetOutcome::Refuse(self.replay_refusal_directive(true));
        }
        if self.can_replay()
            && self.policy.retry_on_reset
            && self_contained
            && !self.replacement_in_flight
            && self.coord.claim_ambiguous_resend(1)
        {
            self.replacement_in_flight = true;
            return AmbiguousResetOutcome::AllowSingleReplacement;
        }
        self.seal_turn(SealReason::NonReplayable);
        AmbiguousResetOutcome::Refuse(self.replay_refusal_directive(false))
    }

    /// After an operator replacement send completes, seal `NonReplayable` even on 200
    /// (preventing any 3rd send), and return a replay refusal for resend-inviting statuses.
    pub fn settle_operator_replacement_status(
        &mut self,
        status: u16,
        explicit_veto: bool,
    ) -> Option<ReplayRefusalDirective> {
        if !self.replacement_in_flight {
            return None;
        }
        self.replacement_in_flight = false;
        self.seal_turn(SealReason::NonReplayable);
        if (200..300).contains(&status) {
            return None;
        }
        if invites_resend_after_replacement(status) {
            return Some(self.replay_refusal_directive(explicit_veto));
        }
        None
    }

    pub fn replay_refusal_directive(&self, explicit_veto: bool) -> ReplayRefusalDirective {
        if self.policy.replay_refusal_retryable && !explicit_veto {
            ReplayRefusalDirective {
                status: StatusCode::BAD_GATEWAY,
                should_retry_header: "true",
                code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
            }
        } else {
            ReplayRefusalDirective {
                status: StatusCode::TOO_MANY_REQUESTS,
                should_retry_header: "false",
                code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
            }
        }
    }

    pub fn usage_outcome(&self) -> UsageOutcome {
        match &self.observed_usage {
            Some(u) => UsageOutcome::Reported(u.clone()),
            None => UsageOutcome::Unresolved,
        }
    }

    pub fn record_usage(&mut self, usage: UsageTotals) {
        self.observed_usage = Some(usage);
    }

    /// Produce the single authoritative settlement record for this turn.
    /// Returns `None` on any duplicate invocation to enforce exactly-once settlement.
    pub fn settle_once(
        &mut self,
        status: u16,
        terminal_status: Option<String>,
        close_reason: impl Into<String>,
        error_code: Option<String>,
        salvaged_after_cancel: bool,
    ) -> Option<TurnSettlement> {
        if self.settled {
            return None;
        }
        self.settled = true;
        let total_sends = self.sends_confirmed.max(self.coord.budget().spent());
        let settled_sends = self.sends_settled.min(total_sends);
        let unresolved_sends = total_sends.saturating_sub(settled_sends);
        Some(TurnSettlement {
            status,
            terminal_status,
            close_reason: close_reason.into(),
            error_code,
            usage: self.usage_outcome(),
            sends_started: total_sends,
            sends_settled: settled_sends,
            sends_unresolved: unresolved_sends,
            seal_reason: self.seal().refusal(),
            salvaged_after_cancel,
        })
    }
}

/// Exact transient status table matching `isTransientUpstreamStatus` in
/// `src/lib/upstream-retry.ts`: `500, 502, 503, 504, 520, 521, 522`.
pub fn is_transient_retryable_status(status: u16) -> bool {
    matches!(status, 500 | 502 | 503 | 504 | 520 | 521 | 522)
}

pub fn invites_resend_after_replacement(status: u16) -> bool {
    matches!(status, 307 | 308 | 401 | 402 | 408 | 409 | 413 | 429) || status >= 500
}

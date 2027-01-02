use std::collections::VecDeque;

use crate::json_doc::{JsonObject, JsonValue};

pub const RAPID_COMPACTION_WINDOW_MS: u64 = 10 * 60_000;
pub const COMPACTION_PROGRESS_REQUESTS: u32 = 8;
const TTL_MS: u64 = 30 * 60_000;
const MAX_LANES: usize = 1024;
const MODEL_LIMIT: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
struct LaneEntry {
    lane: String,
    task: String,
    turn: Option<String>,
    updated_ms: u64,
    last_compact_ms: u64,
    rapid: u32,
    accepted: u32,
    generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionLoopCheck<'a> {
    pub lane: &'a str,
    pub task: &'a str,
    pub turn: Option<&'a str>,
    pub compact: bool,
    pub manual: bool,
    pub limit: u32,
    pub now_ms: u64,
}

/// One-shot affine token for recording an accepted non-compaction turn. Consumed by
/// `CompactionLoopGuard::record_accepted` so a single turn can never increment twice.
#[derive(Debug, PartialEq, Eq)]
pub struct CompactionAcceptToken {
    lane: String,
    generation: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct CompactionLoopDecision {
    pub blocked: bool,
    pub accept_token: Option<CompactionAcceptToken>,
}

/// Pure, clock-injected compaction loop circuit breaker matching TS `CompactionLoopGuard`
/// (`src/server/responses/compaction-loop-guard.ts`).
#[derive(Debug, Clone, Default)]
pub struct CompactionLoopGuard {
    lanes: VecDeque<LaneEntry>,
    next_generation: u64,
}

impl CompactionLoopGuard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.lanes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.lanes.is_empty()
    }

    pub fn check(&mut self, input: CompactionLoopCheck<'_>) -> CompactionLoopDecision {
        self.lanes
            .retain(|entry| input.now_ms.saturating_sub(entry.updated_ms) < TTL_MS);

        let existing = self
            .lanes
            .iter()
            .position(|e| e.lane == input.lane)
            .and_then(|pos| self.lanes.remove(pos));

        let mut entry = match existing {
            Some(e)
                if e.task == input.task
                    && (input.turn.is_none() || e.turn.as_deref() == input.turn)
                    && !input.manual =>
            {
                e
            }
            _ => {
                self.next_generation = self.next_generation.saturating_add(1);
                LaneEntry {
                    lane: input.lane.to_owned(),
                    task: input.task.to_owned(),
                    turn: input.turn.map(str::to_owned),
                    updated_ms: input.now_ms,
                    last_compact_ms: 0,
                    rapid: 0,
                    accepted: 0,
                    generation: self.next_generation,
                }
            }
        };

        if let Some(t) = input.turn {
            entry.turn = Some(t.to_owned());
        }
        entry.updated_ms = input.now_ms;

        let decision = if input.compact {
            if input.now_ms.saturating_sub(entry.last_compact_ms) >= RAPID_COMPACTION_WINDOW_MS
                || entry.accepted >= COMPACTION_PROGRESS_REQUESTS
            {
                entry.rapid = 0;
            }
            let blocked = !input.manual && entry.rapid >= input.limit;
            if !blocked {
                if !input.manual {
                    entry.rapid = entry.rapid.saturating_add(1);
                }
                entry.last_compact_ms = input.now_ms;
                entry.accepted = 0;
            }
            CompactionLoopDecision {
                blocked,
                accept_token: None,
            }
        } else {
            CompactionLoopDecision {
                blocked: false,
                accept_token: Some(CompactionAcceptToken {
                    lane: entry.lane.clone(),
                    generation: entry.generation,
                }),
            }
        };

        self.lanes.push_back(entry);
        while self.lanes.len() > MAX_LANES {
            self.lanes.pop_front();
        }
        decision
    }

    /// Records progress for a previously checked non-compaction turn (one-shot, consumed by value).
    /// Stale tokens from a replaced task or turn are ignored.
    pub fn record_accepted(&mut self, token: CompactionAcceptToken) -> bool {
        if let Some(entry) = self
            .lanes
            .iter_mut()
            .find(|e| e.lane == token.lane && e.generation == token.generation)
        {
            entry.accepted = entry.accepted.saturating_add(1);
            return true;
        }
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionRecoveryConfig {
    pub enabled: bool,
    pub model: String,
    pub allow_devin_invalid_argument: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionRequestKind {
    Ordinary,
    CompactionV1,
    CompactionV2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionResponseStatus {
    Completed,
    Failed,
    Incomplete,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionRecoveryEvidence {
    pub request_kind: CompactionRequestKind,
    pub recovery_attempts: u32,
    pub cancelled: bool,
    pub non_replayable: bool,
    pub partial_output: bool,
    pub tool_effects: bool,
    pub remaining_sends: u32,
    pub original_model: String,
    pub fallback_model: String,
    pub provider: String,
    pub http_status: Option<u16>,
    pub response_status: CompactionResponseStatus,
    pub error_code: Option<String>,
    pub error_type: Option<String>,
    pub authentication_denied: bool,
    pub policy_denied: bool,
    pub budget_denied: bool,
    pub refusal: bool,
    pub upstream_failure: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactionRecoveryDecision {
    Recover { model: String, reason: &'static str },
    Deny { reason: &'static str },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactionOverflowShrinkDecision {
    Shrink { reason: &'static str },
    Deny { reason: &'static str },
}

fn safe_name(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.len() <= limit
        && value == value.trim()
        && !value
            .chars()
            .any(|c| matches!(c as u32, 0x00..=0x20 | 0x7f..=0x9f))
}

pub fn read_compaction_recovery_config(
    raw: Option<&JsonObject>,
) -> Option<CompactionRecoveryConfig> {
    let obj = raw?;
    for (k, _) in obj.iter() {
        let name = k.as_str()?;
        if !matches!(name, "enabled" | "model" | "allowDevinInvalidArgument") {
            return None;
        }
    }
    if obj.get("enabled") != Some(&JsonValue::Bool(true)) {
        return None;
    }
    let model = obj.get("model").and_then(JsonValue::as_str)?;
    if !safe_name(model, MODEL_LIMIT) {
        return None;
    }
    let allow_devin = match obj.get("allowDevinInvalidArgument") {
        None => None,
        Some(JsonValue::Bool(b)) => Some(*b),
        Some(_) => return None,
    };
    Some(CompactionRecoveryConfig {
        enabled: true,
        model: model.to_owned(),
        allow_devin_invalid_argument: allow_devin,
    })
}

fn is_protected_code(code: &str) -> bool {
    let lower = code.to_ascii_lowercase();
    if lower == "failed_precondition" {
        return true;
    }
    let tokens = [
        "auth",
        "authentication",
        "authorization",
        "unauthenticated",
        "unauthorized",
        "permission",
        "forbidden",
        "policy",
        "refusal",
        "refused",
        "budget",
        "quota",
        "billing",
        "safety",
        "content_filter",
        "origin_rejected",
        "admission",
        "scope",
    ];
    for tok in tokens {
        let mut start = 0;
        while let Some(pos) = lower[start..].find(tok) {
            let abs = start + pos;
            let end = abs + tok.len();
            let left_ok = abs == 0 || lower.as_bytes()[abs - 1] == b'_';
            let right_ok = end == lower.len() || lower.as_bytes()[end] == b'_';
            if left_ok && right_ok {
                return true;
            }
            start = abs + 1;
        }
    }
    false
}

fn is_context_code(code: &str) -> bool {
    matches!(
        code,
        "context_length_exceeded" | "context_window_exceeded" | "input_too_long"
    )
}

fn is_compaction_code(code: &str) -> bool {
    matches!(
        code,
        "compaction_failed" | "invalid_compaction_output" | "empty_compaction_output"
    )
}

fn is_server_code(code: &str) -> bool {
    matches!(
        code,
        "upstream_error"
            | "upstream_server_error"
            | "server_is_overloaded"
            | "internal"
            | "internal_error"
            | "server_error"
            | "unavailable"
            | "service_unavailable"
            | "gateway_timeout"
    )
}

fn guard_recovery_evidence(
    evidence: &CompactionRecoveryEvidence,
    refuse_same_model: bool,
) -> Result<(Option<u16>, Option<&str>), &'static str> {
    if !safe_name(&evidence.original_model, MODEL_LIMIT)
        || !safe_name(&evidence.fallback_model, MODEL_LIMIT)
        || !safe_name(&evidence.provider, 128)
        || evidence
            .http_status
            .is_some_and(|s| !(100..=599).contains(&s))
        || evidence
            .error_code
            .as_deref()
            .is_some_and(|c| !safe_name(c, 128))
        || evidence
            .error_type
            .as_deref()
            .is_some_and(|c| !safe_name(c, 128))
    {
        return Err("invalid-evidence");
    }
    if evidence.request_kind == CompactionRequestKind::Ordinary {
        return Err("ordinary-request");
    }
    if evidence.recovery_attempts != 0 {
        return Err("already-attempted");
    }
    let status = evidence.http_status;
    let codes = [
        evidence.error_code.as_deref(),
        evidence.error_type.as_deref(),
    ];
    if evidence.cancelled
        || status == Some(499)
        || codes
            .iter()
            .flatten()
            .any(|&c| matches!(c, "cancelled" | "canceled" | "client_cancelled"))
    {
        return Err("cancelled");
    }
    if evidence.non_replayable || evidence.partial_output || evidence.tool_effects {
        return Err("unsafe-replay");
    }
    if evidence.authentication_denied
        || evidence.policy_denied
        || evidence.budget_denied
        || evidence.refusal
        || matches!(status, Some(401 | 402 | 403 | 429))
        || codes.iter().flatten().any(|&c| is_protected_code(c))
    {
        return Err("protected-failure");
    }
    if evidence.remaining_sends == 0 {
        return Err("budget-exhausted");
    }
    if refuse_same_model && evidence.original_model == evidence.fallback_model {
        return Err("same-model");
    }
    if evidence.response_status == CompactionResponseStatus::Completed {
        return Err("succeeded");
    }
    let failed_http = status.is_some_and(|s| s >= 400);
    if !evidence.upstream_failure
        || (!failed_http && evidence.response_status != CompactionResponseStatus::Failed)
    {
        return Err("unclassified-failure");
    }
    Ok((status, evidence.error_code.as_deref()))
}

/// Pure eligibility policy matching TS `decideCompactionRecovery` (`compaction-recovery-policy.ts`).
pub fn decide_compaction_recovery(
    raw_config: Option<&JsonObject>,
    evidence: &CompactionRecoveryEvidence,
) -> CompactionRecoveryDecision {
    let Some(config) = read_compaction_recovery_config(raw_config) else {
        return CompactionRecoveryDecision::Deny { reason: "disabled" };
    };
    let (status, code) = match guard_recovery_evidence(evidence, true) {
        Ok(v) => v,
        Err(reason) => return CompactionRecoveryDecision::Deny { reason },
    };
    let request_failure = status.is_none_or(|s| matches!(s, 200 | 400 | 413 | 422) || s >= 500);
    if request_failure && code.is_some_and(is_context_code) {
        return CompactionRecoveryDecision::Recover {
            model: config.model,
            reason: "context-overflow",
        };
    }
    if request_failure && code.is_some_and(is_compaction_code) {
        return CompactionRecoveryDecision::Recover {
            model: config.model,
            reason: "compaction-output",
        };
    }
    if config.allow_devin_invalid_argument == Some(true)
        && evidence.provider == "devin"
        && code == Some("invalid_argument")
        && (evidence.response_status == CompactionResponseStatus::Failed
            || status.is_some_and(|s| (400..500).contains(&s)))
    {
        return CompactionRecoveryDecision::Recover {
            model: config.model,
            reason: "devin-invalid-argument",
        };
    }
    if status.is_some_and(|s| s >= 500) && code.is_none_or(is_server_code) {
        return CompactionRecoveryDecision::Recover {
            model: config.model,
            reason: "upstream-unavailable",
        };
    }
    CompactionRecoveryDecision::Deny {
        reason: "unclassified-failure",
    }
}

/// Pure eligibility policy matching TS `decideCompactionOverflowShrink`.
pub fn decide_compaction_overflow_shrink(
    enabled: bool,
    evidence: &CompactionRecoveryEvidence,
) -> CompactionOverflowShrinkDecision {
    if !enabled {
        return CompactionOverflowShrinkDecision::Deny { reason: "disabled" };
    }
    let (status, code) = match guard_recovery_evidence(evidence, false) {
        Ok(v) => v,
        Err(reason) => return CompactionOverflowShrinkDecision::Deny { reason },
    };
    let request_failure = status.is_none_or(|s| matches!(s, 200 | 400 | 413 | 422) || s >= 500);
    if request_failure && code.is_some_and(is_context_code) {
        CompactionOverflowShrinkDecision::Shrink {
            reason: "context-overflow",
        }
    } else {
        CompactionOverflowShrinkDecision::Deny {
            reason: "not-context-overflow",
        }
    }
}

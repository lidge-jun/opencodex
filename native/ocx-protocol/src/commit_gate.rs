//! Pre-output commit boundary matching `comboStreamPayloadCommitsOutput` and
//! terminal replayability checks in `src/server/responses/combo-stream-preflight.ts`.

use crate::frame_buffer::{DEFAULT_MAX_SSE_FRAME_BYTES, TerminalKind, max_sse_frames_per_feed};
use crate::json_lite::{JsonValue, parse_json};
use crate::json_terminal_scan::{is_cyber_policy_code, is_cyber_policy_message, nonblank};
use crate::snapshot_validate::{output_field_is_empty, pre_output_control_is_safe};
use crate::turn_state::{is_body_replay_veto_value, is_canonical_replay_refusal_code_value};

const PRE_OUTPUT_CONTROL_EVENTS: &[&str] = &[
    "response.created",
    "response.in_progress",
    "response.queued",
    "response.heartbeat",
];

const CODEX_METADATA_CONTROL_EVENTS: &[&str] = &["codex.rate_limits", "codex.response.metadata"];

const NON_REPLAYABLE_FAILED_CODES: &[&str] = &["required_tool_not_called"];

/// Matches `NON_REPLAYABLE_UPSTREAM_CODES` in `src/lib/upstream-retry.ts:189-194`,
/// checked by `failedTerminalReplayVerdict` in `src/server/responses/combo-stream-preflight.ts:465`.
const NON_REPLAYABLE_UPSTREAM_CODES: &[&str] = &[
    "upstream_no_response",
    "upstream_closed_before_response",
    "upstream_reset_replay_refused",
    "upstream_response_refused",
];

const RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS: &[&str] = &[
    "adapter_eof",
    "missing_terminal_event",
    "upstream_stall_timeout",
    "max_output_tokens",
];

/// Configuration for [`OutputCommitGate`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputCommitGateOptions {
    pub max_buffered_bytes: usize,
    pub max_buffered_chunks: usize,
}

impl Default for OutputCommitGateOptions {
    fn default() -> Self {
        Self {
            max_buffered_bytes: DEFAULT_MAX_SSE_FRAME_BYTES,
            max_buffered_chunks: max_sse_frames_per_feed(DEFAULT_MAX_SSE_FRAME_BYTES),
        }
    }
}

/// Why [`OutputCommitGate`] permanently committed the current attempt as output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitReason {
    OutputEvent(String),
    ReplayUnsafe,
    OpaqueOrUnknown,
    BufferLimitExceeded {
        max_bytes: usize,
        actual_bytes: usize,
    },
    ChunkLimitExceeded {
        max_chunks: usize,
        actual_chunks: usize,
    },
}

/// Outcome of observing one chunk or SSE event at the commit boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitDecision {
    /// Non-committing prelude or retryable zero-output terminal.
    Hold,
    /// Terminal accepted without client-visible output (e.g. empty `response.completed`
    /// or a non-replayable zero-output `response.incomplete` / `response.failed`).
    AcceptedTerminal(TerminalKind),
    /// Irreversible client-visible output or fail-closed commit boundary reached.
    Committed(CommitReason),
}

/// Tracks whether an upstream Responses stream has remained within replay-safe
/// prelude/control frames, accepted a zero-output terminal, or committed output.
#[derive(Debug, Clone)]
pub struct OutputCommitGate {
    options: OutputCommitGateOptions,
    committed: Option<CommitReason>,
    terminal_accepted: Option<TerminalKind>,
    buffered_bytes: usize,
    buffered_chunks: usize,
    response_created_seen: bool,
}

impl Default for OutputCommitGate {
    fn default() -> Self {
        Self::new()
    }
}

impl OutputCommitGate {
    pub fn new() -> Self {
        Self::with_options(OutputCommitGateOptions::default())
    }

    pub fn with_options(options: OutputCommitGateOptions) -> Self {
        Self {
            options,
            committed: None,
            terminal_accepted: None,
            buffered_bytes: 0,
            buffered_chunks: 0,
            response_created_seen: false,
        }
    }

    pub fn is_committed(&self) -> bool {
        self.committed.is_some()
    }

    pub fn terminal_accepted(&self) -> Option<TerminalKind> {
        self.terminal_accepted
    }

    /// True once either output committed or a non-replayable terminal was accepted.
    pub fn is_settled(&self) -> bool {
        self.committed.is_some() || self.terminal_accepted.is_some()
    }

    pub fn settled_decision(&self) -> Option<CommitDecision> {
        if let Some(reason) = &self.committed {
            return Some(CommitDecision::Committed(reason.clone()));
        }
        self.terminal_accepted.map(CommitDecision::AcceptedTerminal)
    }

    pub fn buffered_bytes(&self) -> usize {
        self.buffered_bytes
    }

    pub fn buffered_chunks(&self) -> usize {
        self.buffered_chunks
    }

    pub fn response_created_seen(&self) -> bool {
        self.response_created_seen
    }

    /// Account raw buffered bytes/chunks; exceeding either cap commits immediately.
    pub fn observe_chunk_bytes(&mut self, bytes: usize) -> CommitDecision {
        if let Some(decision) = self.settled_decision() {
            return decision;
        }
        self.buffered_chunks = self.buffered_chunks.saturating_add(1);
        self.buffered_bytes = self.buffered_bytes.saturating_add(bytes);
        if self.buffered_bytes > self.options.max_buffered_bytes {
            return self.commit(CommitReason::BufferLimitExceeded {
                max_bytes: self.options.max_buffered_bytes,
                actual_bytes: self.buffered_bytes,
            });
        }
        if self.buffered_chunks > self.options.max_buffered_chunks {
            return self.commit(CommitReason::ChunkLimitExceeded {
                max_chunks: self.options.max_buffered_chunks,
                actual_chunks: self.buffered_chunks,
            });
        }
        CommitDecision::Hold
    }

    /// Observe one decoded SSE event and its raw byte cost.
    pub fn observe_event(
        &mut self,
        event_name: Option<&str>,
        data: &str,
        raw_bytes: usize,
    ) -> CommitDecision {
        let byte_decision = self.observe_chunk_bytes(raw_bytes);
        if !matches!(byte_decision, CommitDecision::Hold) {
            return byte_decision;
        }
        let parsed = parse_json(data);
        self.observe_parsed_payload(event_name, parsed.as_ref())
    }

    /// Observe one SSE `data` payload without adding chunk accounting.
    pub fn observe_payload(&mut self, data: &str) -> CommitDecision {
        if let Some(decision) = self.settled_decision() {
            return decision;
        }
        let parsed = parse_json(data);
        self.observe_parsed_payload(None, parsed.as_ref())
    }

    /// Classify an already-parsed JSON payload (sharing one parse with coordinator).
    pub(crate) fn observe_parsed_payload(
        &mut self,
        event_name: Option<&str>,
        parsed: Option<&JsonValue>,
    ) -> CommitDecision {
        if let Some(decision) = self.settled_decision() {
            return decision;
        }
        let Some(parsed) = parsed else {
            return self.commit(CommitReason::OpaqueOrUnknown);
        };
        if parsed.as_object().is_none() {
            return self.commit(CommitReason::OpaqueOrUnknown);
        }
        if frame_is_replay_unsafe(parsed) {
            return self.commit(CommitReason::ReplayUnsafe);
        }
        let Some(event_type) = parsed.get("type").and_then(JsonValue::as_str) else {
            return self.commit(CommitReason::OpaqueOrUnknown);
        };
        if let Some(name) = event_name
            && !name.is_empty()
            && name != event_type
        {
            return self.commit(CommitReason::OpaqueOrUnknown);
        }
        if event_type == "response.created" {
            self.response_created_seen = true;
        }
        match classify_event_payload(event_type, parsed) {
            CommitDecision::Hold => CommitDecision::Hold,
            CommitDecision::AcceptedTerminal(kind) => self.accept_terminal(kind),
            CommitDecision::Committed(reason) => self.commit(reason),
        }
    }

    pub(crate) fn apply_event(&mut self, event: &crate::EventObservation) -> CommitDecision {
        self.response_created_seen |= event.created;
        match &event.decision {
            CommitDecision::Hold => CommitDecision::Hold,
            CommitDecision::AcceptedTerminal(kind) => self.accept_terminal(*kind),
            CommitDecision::Committed(reason) => self.commit(reason.clone()),
        }
    }

    fn accept_terminal(&mut self, kind: TerminalKind) -> CommitDecision {
        if self.terminal_accepted.is_none() && self.committed.is_none() {
            self.terminal_accepted = Some(kind);
        }
        self.settled_decision()
            .unwrap_or(CommitDecision::AcceptedTerminal(kind))
    }

    fn commit(&mut self, reason: CommitReason) -> CommitDecision {
        if self.committed.is_none() {
            self.committed = Some(reason.clone());
        }
        CommitDecision::Committed(self.committed.clone().unwrap_or(reason))
    }
}

/// Matches `responsesFrameIsReplayUnsafe` in `src/server/responses/codex-ws-wire.ts:231-235`.
fn frame_is_replay_unsafe(payload: &JsonValue) -> bool {
    let marked = |obj: &JsonValue| -> bool {
        obj.get("replayUnsafe")
            .is_some_and(|val| val.as_bool() != Some(false))
    };
    marked(payload)
        || payload
            .get("response")
            .filter(|v| v.as_object().is_some())
            .is_some_and(marked)
}

fn classify_event_payload(event_type: &str, payload: &JsonValue) -> CommitDecision {
    if PRE_OUTPUT_CONTROL_EVENTS.contains(&event_type) {
        return if pre_output_control_is_safe(payload) {
            CommitDecision::Hold
        } else {
            CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
        };
    }
    if CODEX_METADATA_CONTROL_EVENTS.contains(&event_type) {
        return CommitDecision::Hold;
    }
    if event_type == "keepalive"
        && payload
            .as_object()
            .is_some_and(|entries| entries.len() == 1 && entries[0].0 == "type")
    {
        return CommitDecision::Hold;
    }
    if event_type == "response.output_text.delta" {
        return match payload.get("delta") {
            None => CommitDecision::Hold,
            Some(val) if val.as_str() == Some("") => CommitDecision::Hold,
            Some(_) => CommitDecision::Committed(CommitReason::OutputEvent(event_type.to_owned())),
        };
    }
    let root_empty = output_field_is_empty(payload.get("output"));
    let nested_empty = payload
        .get("response")
        .map(|r| output_field_is_empty(r.get("output")))
        .unwrap_or(true);
    if event_type == "response.completed" {
        if !root_empty || !nested_empty {
            return CommitDecision::Committed(CommitReason::OutputEvent(event_type.to_owned()));
        }
        return if completion_has_embedded_error(payload) {
            CommitDecision::AcceptedTerminal(TerminalKind::Failed)
        } else {
            CommitDecision::AcceptedTerminal(TerminalKind::Completed)
        };
    }
    if event_type == "response.incomplete" {
        if !root_empty || !nested_empty {
            return CommitDecision::Committed(CommitReason::OutputEvent(event_type.to_owned()));
        }
        if has_cyber_policy_terminal_error(payload) {
            return CommitDecision::AcceptedTerminal(TerminalKind::Failed);
        }
        return if incomplete_carriers_veto_replay(payload)
            || has_non_replayable_upstream_code(payload)
            || is_body_replay_veto_value(payload)
        {
            CommitDecision::AcceptedTerminal(TerminalKind::Incomplete)
        } else {
            CommitDecision::Hold
        };
    }
    if event_type == "response.failed" {
        if !root_empty || !nested_empty {
            return CommitDecision::Committed(CommitReason::OutputEvent(event_type.to_owned()));
        }
        return if failed_code_is_non_replayable(payload)
            || has_non_replayable_upstream_code(payload)
            || is_body_replay_veto_value(payload)
        {
            CommitDecision::AcceptedTerminal(TerminalKind::Failed)
        } else {
            CommitDecision::Hold
        };
    }
    if is_known_output_or_tool_event(event_type) {
        return CommitDecision::Committed(CommitReason::OutputEvent(event_type.to_owned()));
    }
    CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
}

/// Matches `incompleteCarriersVetoReplay` and `classifyIncompleteReplayReason`
/// in `src/server/responses/combo-stream-preflight.ts:253-265, 503-508`.
fn incomplete_carriers_veto_replay(payload: &JsonValue) -> bool {
    let response = payload.get("response").filter(|v| v.as_object().is_some());
    if payload.get("end_turn").and_then(JsonValue::as_bool) == Some(false)
        || response
            .and_then(|r| r.get("end_turn"))
            .and_then(JsonValue::as_bool)
            == Some(false)
    {
        return true;
    }
    for details in [
        payload.get("incomplete_details"),
        response.and_then(|r| r.get("incomplete_details")),
    ] {
        let Some(reason) = details
            .filter(|v| v.as_object().is_some())
            .and_then(|d| d.get("reason"))
        else {
            continue;
        };
        if !reason
            .as_str()
            .is_some_and(|s| RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS.contains(&s))
        {
            return true;
        }
    }
    false
}

fn failed_code_is_non_replayable(payload: &JsonValue) -> bool {
    let response = payload.get("response").filter(|v| v.as_object().is_some());
    for carrier in [
        response.and_then(|r| r.get("error")),
        payload.get("error"),
        response.and_then(|r| r.get("last_error")),
        payload.get("last_error"),
    ] {
        if let Some(code) = carrier
            .filter(|v| v.as_object().is_some())
            .and_then(|c| c.get("code"))
            .and_then(JsonValue::as_str)
            && NON_REPLAYABLE_FAILED_CODES.contains(&code)
        {
            return true;
        }
    }
    false
}

/// Matches `isNonReplayableUpstreamCode(payload.code) || terminalErrorRecords(payload).some(...)`
/// in `src/server/responses/combo-stream-preflight.ts:464-465`.
fn has_non_replayable_upstream_code(payload: &JsonValue) -> bool {
    if payload
        .get("code")
        .and_then(JsonValue::as_str)
        .is_some_and(|code| NON_REPLAYABLE_UPSTREAM_CODES.contains(&code))
    {
        return true;
    }
    let response = payload.get("response").filter(|v| v.as_object().is_some());
    for carrier in [
        response.and_then(|r| r.get("error")),
        payload.get("error"),
        response.and_then(|r| r.get("last_error")),
        payload.get("last_error"),
    ] {
        if let Some(code) = carrier
            .filter(|v| v.as_object().is_some())
            .and_then(|c| c.get("code"))
            .and_then(JsonValue::as_str)
            && NON_REPLAYABLE_UPSTREAM_CODES.contains(&code)
        {
            return true;
        }
    }
    false
}

/// Matches `responsesCompletionError` in `src/lib/errors.ts:116-145`:
/// checks canonical `replayRefusalVerdict` refusal codes and non-blank error
/// strings or `{type|code|message}` objects across the 4 completion error slots.
pub(crate) fn completion_has_embedded_error(payload: &JsonValue) -> bool {
    if is_canonical_replay_refusal_code_value(payload) {
        return true;
    }
    let response = payload.get("response").filter(|v| v.as_object().is_some());
    for candidate in [
        payload.get("error"),
        payload.get("last_error"),
        response.and_then(|r| r.get("error")),
        response.and_then(|r| r.get("last_error")),
    ] {
        let Some(val) = candidate else {
            continue;
        };
        if let Some(s) = val.as_str() {
            if nonblank(Some(s)).is_some() {
                return true;
            }
        } else if val.as_object().is_some() {
            let has_field = ["type", "code", "message"]
                .into_iter()
                .any(|k| nonblank(val.get(k).and_then(JsonValue::as_str)).is_some());
            if has_field {
                return true;
            }
        }
    }
    false
}

/// Matches `cyberPolicyTerminalError` in `src/server/relay.ts:663-695`.
fn has_cyber_policy_terminal_error(payload: &JsonValue) -> bool {
    let response = payload.get("response").filter(|v| v.as_object().is_some());
    let candidates = [
        payload.get("error"),
        payload.get("last_error"),
        response.and_then(|r| r.get("error")),
        response.and_then(|r| r.get("incomplete_details")),
        Some(payload),
        response,
    ];
    for cand in candidates.into_iter().flatten() {
        if cand.as_object().is_none() {
            continue;
        }
        if is_cyber_policy_code(cand.get("code").and_then(JsonValue::as_str)) {
            return true;
        }
        if nonblank(cand.get("message").and_then(JsonValue::as_str))
            .is_some_and(is_cyber_policy_message)
        {
            return true;
        }
    }
    false
}

fn is_known_output_or_tool_event(event_type: &str) -> bool {
    event_type.starts_with("response.output_")
        || event_type.starts_with("response.content_part.")
        || event_type.starts_with("response.function_call")
        || event_type.starts_with("response.custom_tool_call")
        || event_type.starts_with("response.mcp_call")
        || event_type.starts_with("response.web_search_call")
        || event_type.starts_with("response.file_search_call")
        || event_type.starts_with("response.code_interpreter_call")
        || event_type.starts_with("response.image_generation_call")
        || event_type.starts_with("response.computer_call")
        || event_type.starts_with("response.reasoning")
        || event_type.starts_with("response.refusal")
        || event_type.starts_with("response.audio")
}

#[cfg(test)]
mod tests {
    use super::{CommitDecision, CommitReason, OutputCommitGate, OutputCommitGateOptions};

    #[test]
    fn holds_non_committing_control_metadata_and_empty_delta() {
        let mut gate = OutputCommitGate::new();
        for payload in [
            r#"{"type":"response.created","response":{"id":"r1","object":"response","status":"in_progress","output":[],"reasoning":{"effort":"high"}}}"#,
            r#"{"type":"response.in_progress","sequence_number":1}"#,
            r#"{"type":"response.queued","status":"queued"}"#,
            r#"{"type":"response.heartbeat","replayUnsafe":false}"#,
            r#"{"type":"codex.rate_limits","primary":{"used_percent":10}}"#,
            r#"{"type":"codex.response.metadata","request_id":"req_1"}"#,
            r#"{"type":"keepalive"}"#,
            r#"{"type":"response.output_text.delta","delta":""}"#,
            r#"{"type":"response.output_text.delta"}"#,
            r#"{"type":"response.failed","response":{"output":[],"error":{"code":"server_is_overloaded"}}}"#,
        ] {
            assert_eq!(
                gate.observe_payload(payload),
                CommitDecision::Hold,
                "{payload}"
            );
        }
        assert!(!gate.is_committed());
        assert!(gate.response_created_seen());
    }

    #[test]
    fn commits_immediately_on_output_tool_opaque_replay_unsafe_and_buffer_cap() {
        let cases: &[(&str, CommitReason)] = &[
            (
                r#"{"type":"response.output_item.added","item":{"type":"message"}}"#,
                CommitReason::OutputEvent("response.output_item.added".into()),
            ),
            (
                r#"{"type":"response.output_text.delta","delta":"H"}"#,
                CommitReason::OutputEvent("response.output_text.delta".into()),
            ),
            (
                r#"{"type":"response.function_call_arguments.delta","delta":"{"}"#,
                CommitReason::OutputEvent("response.function_call_arguments.delta".into()),
            ),
            ("not json", CommitReason::OpaqueOrUnknown),
            (
                r#"{"type":"vendor.unknown"}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"keepalive","extra":true}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"keepalive","replayUnsafe":true}"#,
                CommitReason::ReplayUnsafe,
            ),
            (
                r#"{"type":"response.created","response":{"output":[{"type":"message"}]}}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"response.created","response":{"usage":{"input_tokens":-1}}}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"response.created","replayUnsafe":true}"#,
                CommitReason::ReplayUnsafe,
            ),
            (
                r#"{"type":"codex.rate_limits","replayUnsafe":true}"#,
                CommitReason::ReplayUnsafe,
            ),
        ];
        for (payload, expected) in cases {
            let mut gate = OutputCommitGate::new();
            assert_eq!(
                gate.observe_payload(payload),
                CommitDecision::Committed(expected.clone()),
                "{payload}"
            );
            assert!(gate.is_committed());
        }

        let mut capped = OutputCommitGate::with_options(OutputCommitGateOptions {
            max_buffered_bytes: 32,
            max_buffered_chunks: 4,
        });
        assert_eq!(
            capped.observe_event(None, r#"{"type":"response.heartbeat"}"#, 33),
            CommitDecision::Committed(CommitReason::BufferLimitExceeded {
                max_bytes: 32,
                actual_bytes: 33,
            })
        );

        let mut named_keepalive = OutputCommitGate::new();
        assert_eq!(
            named_keepalive.observe_event(Some("keepalive"), r#"{"type":"keepalive"}"#, 20),
            CommitDecision::Hold
        );
        assert!(!named_keepalive.is_committed());
        assert!(!named_keepalive.response_created_seen());

        let mut mismatched_keepalive = OutputCommitGate::new();
        assert_eq!(
            mismatched_keepalive.observe_event(Some("other"), r#"{"type":"keepalive"}"#, 20),
            CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
        );
    }
}

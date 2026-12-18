//! Pre-output commit boundary matching `comboStreamPayloadCommitsOutput` in
//! `src/server/responses/combo-stream-preflight.ts`.

use crate::frame_buffer::{DEFAULT_MAX_SSE_FRAME_BYTES, max_sse_frames_per_feed};
use crate::json_lite::{JsonValue, parse_json};
use crate::snapshot_validate::{output_field_is_empty, pre_output_control_is_safe};

const PRE_OUTPUT_CONTROL_EVENTS: &[&str] = &[
    "response.created",
    "response.in_progress",
    "response.queued",
    "response.heartbeat",
];

const CODEX_METADATA_CONTROL_EVENTS: &[&str] = &["codex.rate_limits", "codex.response.metadata"];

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

/// Why [`OutputCommitGate`] permanently committed the current attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitReason {
    OutputEvent(String),
    ReplayUnsafe,
    OpaqueOrUnknown,
    BufferLimitExceeded { max_bytes: usize, actual_bytes: usize },
    ChunkLimitExceeded { max_chunks: usize, actual_chunks: usize },
}

/// Outcome of observing one chunk or SSE event at the commit boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitDecision {
    Hold,
    Committed(CommitReason),
}

/// Tracks whether an upstream Responses stream has remained within replay-safe
/// prelude/control frames or has committed irreversible client-visible output.
#[derive(Debug, Clone)]
pub struct OutputCommitGate {
    options: OutputCommitGateOptions,
    committed: Option<CommitReason>,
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
            buffered_bytes: 0,
            buffered_chunks: 0,
            response_created_seen: false,
        }
    }

    pub fn is_committed(&self) -> bool {
        self.committed.is_some()
    }

    pub fn commit_reason(&self) -> Option<&CommitReason> {
        self.committed.as_ref()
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
        if let Some(reason) = &self.committed {
            return CommitDecision::Committed(reason.clone());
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
        if let CommitDecision::Committed(reason) = self.observe_chunk_bytes(raw_bytes) {
            return CommitDecision::Committed(reason);
        }
        self.observe_payload_with_event(event_name, data)
    }

    /// Observe one SSE `data` payload without adding chunk accounting.
    pub fn observe_payload(&mut self, data: &str) -> CommitDecision {
        self.observe_payload_with_event(None, data)
    }

    fn observe_payload_with_event(
        &mut self,
        event_name: Option<&str>,
        data: &str,
    ) -> CommitDecision {
        if let Some(reason) = &self.committed {
            return CommitDecision::Committed(reason.clone());
        }
        let Some(parsed) = parse_json(data) else {
            return self.commit(CommitReason::OpaqueOrUnknown);
        };
        if parsed.as_object().is_none() {
            return self.commit(CommitReason::OpaqueOrUnknown);
        }
        if frame_is_replay_unsafe(&parsed) {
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
        match classify_event_payload(event_type, &parsed) {
            None => CommitDecision::Hold,
            Some(reason) => self.commit(reason),
        }
    }

    fn commit(&mut self, reason: CommitReason) -> CommitDecision {
        if self.committed.is_none() {
            self.committed = Some(reason.clone());
        }
        CommitDecision::Committed(self.committed.clone().unwrap_or(reason))
    }
}

fn frame_is_replay_unsafe(payload: &JsonValue) -> bool {
    let marked = |obj: &JsonValue| -> bool {
        for key in ["replayUnsafe", "replay_unsafe"] {
            if let Some(val) = obj.get(key)
                && val.as_bool() != Some(false)
            {
                return true;
            }
        }
        false
    };
    marked(payload)
        || payload
            .get("response")
            .filter(|v| v.as_object().is_some())
            .is_some_and(marked)
}

fn classify_event_payload(event_type: &str, payload: &JsonValue) -> Option<CommitReason> {
    if PRE_OUTPUT_CONTROL_EVENTS.contains(&event_type) {
        return if pre_output_control_is_safe(payload) {
            None
        } else {
            Some(CommitReason::OpaqueOrUnknown)
        };
    }
    if CODEX_METADATA_CONTROL_EVENTS.contains(&event_type) {
        return None;
    }
    if event_type == "response.output_text.delta" {
        return match payload.get("delta") {
            None => None,
            Some(val) if val.as_str() == Some("") => None,
            Some(_) => Some(CommitReason::OutputEvent(event_type.to_owned())),
        };
    }
    if matches!(event_type, "response.failed" | "response.incomplete") {
        let root_empty = output_field_is_empty(payload.get("output"));
        let nested_empty = payload
            .get("response")
            .map(|r| output_field_is_empty(r.get("output")))
            .unwrap_or(true);
        return if root_empty && nested_empty {
            None
        } else {
            Some(CommitReason::OutputEvent(event_type.to_owned()))
        };
    }
    if is_known_output_or_tool_event(event_type) {
        return Some(CommitReason::OutputEvent(event_type.to_owned()));
    }
    Some(CommitReason::OpaqueOrUnknown)
}

fn is_known_output_or_tool_event(event_type: &str) -> bool {
    event_type == "response.completed"
        || event_type.starts_with("response.output_")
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
            r#"{"type":"response.heartbeat"}"#,
            r#"{"type":"codex.rate_limits","primary":{"used_percent":10}}"#,
            r#"{"type":"codex.response.metadata","request_id":"req_1"}"#,
            r#"{"type":"response.output_text.delta","delta":""}"#,
            r#"{"type":"response.output_text.delta"}"#,
            r#"{"type":"response.failed","response":{"output":[],"error":{"code":"server_is_overloaded"}}}"#,
        ] {
            assert_eq!(gate.observe_payload(payload), CommitDecision::Hold, "{payload}");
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
            (r#"{"type":"vendor.unknown"}"#, CommitReason::OpaqueOrUnknown),
            (
                r#"{"type":"response.created","response":{"output":[{"type":"message"}]}}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"response.created","response":{"usage":{"input_tokens":-1}}}"#,
                CommitReason::OpaqueOrUnknown,
            ),
            (
                r#"{"type":"response.created","replay_unsafe":true}"#,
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
    }
}

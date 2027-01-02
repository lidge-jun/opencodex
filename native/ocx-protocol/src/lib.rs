//! Pure protocol helpers under evaluation. No network, filesystem or user state.
#![forbid(unsafe_code)]

mod json_cursor;
mod json_lite;
mod json_terminal_scan;
mod json_veto_scan;
mod observation;
pub use observation::{EventError, EventObservation, EventUsage, ObservedFrame};
mod snapshot_validate;
mod sse_block_rewrite;
mod terminal_format;
mod utf8_stream;

pub mod commit_gate;
pub mod execution_budget;
pub mod frame_buffer;
pub mod runtime_capabilities;
pub mod sse_decoder;
pub mod terminal_boundary;
pub mod turn_state;

pub use frame_buffer::{
    BoundaryClose, DEFAULT_MAX_SSE_FRAME_BYTES, SseFrame, SseFrameBuffer, SseFrameError,
    TerminalBoundary, TerminalKind, max_sse_frames_per_feed, sse_delimiter_length_at,
};
pub use sse_decoder::{
    DEFAULT_MAX_SSE_EVENT_BYTES, SseDecodeError, SseDecoder, SseDecoderOptions, SseEvent, SseRecord,
};
pub use turn_state::{
    BudgetDenial, CommitDecision, CommitReason, DispatchIntent, DispatchPermit, ExecutionBudget,
    ExecutionBudgetPolicy, OutputCommitGate, OutputCommitGateOptions, SealReason, SendClass,
    TurnCoordinatorState, TurnReplaySeal, is_body_replay_veto,
};

/// Match src/lib/sse-fields.ts on one decoded line without the line ending.
/// An absent field differs from a present field with an empty value.
pub fn sse_field_value<'a>(line: &'a str, field: &str) -> Option<&'a str> {
    let suffix = line.strip_prefix(field)?;
    if suffix.is_empty() {
        return Some("");
    }
    let value = suffix.strip_prefix(':')?;
    Some(value.strip_prefix(' ').unwrap_or(value))
}

#[cfg(test)]
mod tests {
    use super::sse_field_value;

    #[test]
    fn optional_space_and_field_identity() {
        for (line, expected) in [
            ("data", Some("")),
            ("data:", Some("")),
            ("data:끝", Some("끝")),
            ("data:  x ", Some(" x ")),
            ("data:\tx", Some("\tx")),
            ("database: x", None),
            (": heartbeat", None),
        ] {
            assert_eq!(sse_field_value(line, "data"), expected);
        }
    }
}

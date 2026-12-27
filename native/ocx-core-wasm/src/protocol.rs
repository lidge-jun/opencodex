//! Pure JSON wire bridge over `ocx-protocol` (`SseDecoder`, `TurnCoordinatorState`,
//! `OutputCommitGate`, `TurnReplaySeal`, and `is_body_replay_veto`).

use std::fmt;

use ocx_protocol::{
    CommitDecision, CommitReason, DEFAULT_MAX_SSE_EVENT_BYTES, OutputCommitGateOptions, SealReason,
    SseDecodeError, SseDecoder, SseDecoderOptions, SseRecord, TerminalKind, TurnCoordinatorState,
    is_body_replay_veto,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolDecodeSseRequest {
    pub chunks: Vec<String>,
    #[serde(default)]
    pub include_comments: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_event_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProtocolSseRecordWire {
    Event {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        event: Option<String>,
        data: String,
    },
    Comment {
        comment: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolDecodeSseResponse {
    pub records: Vec<ProtocolSseRecordWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolTurnEventInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolEvaluateTurnRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub should_retry_header: Option<String>,
    #[serde(default)]
    pub events: Vec<ProtocolTurnEventInput>,
    #[serde(default)]
    pub seal_non_replayable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_buffered_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_buffered_chunks: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProtocolSealReasonWire {
    HeaderVeto,
    BodyVeto,
    NonReplayable,
    CommittedOutput,
}

impl From<SealReason> for ProtocolSealReasonWire {
    fn from(reason: SealReason) -> Self {
        match reason {
            SealReason::HeaderVeto => Self::HeaderVeto,
            SealReason::BodyVeto => Self::BodyVeto,
            SealReason::NonReplayable => Self::NonReplayable,
            SealReason::CommittedOutput => Self::CommittedOutput,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProtocolTerminalKindWire {
    Completed,
    Failed,
    Incomplete,
}

impl From<TerminalKind> for ProtocolTerminalKindWire {
    fn from(kind: TerminalKind) -> Self {
        match kind {
            TerminalKind::Completed => Self::Completed,
            TerminalKind::Failed => Self::Failed,
            TerminalKind::Incomplete => Self::Incomplete,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "code",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProtocolCommitReasonWire {
    OutputEvent {
        event_type: String,
    },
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

impl From<CommitReason> for ProtocolCommitReasonWire {
    fn from(reason: CommitReason) -> Self {
        match reason {
            CommitReason::OutputEvent(event_type) => Self::OutputEvent { event_type },
            CommitReason::ReplayUnsafe => Self::ReplayUnsafe,
            CommitReason::OpaqueOrUnknown => Self::OpaqueOrUnknown,
            CommitReason::BufferLimitExceeded {
                max_bytes,
                actual_bytes,
            } => Self::BufferLimitExceeded {
                max_bytes,
                actual_bytes,
            },
            CommitReason::ChunkLimitExceeded {
                max_chunks,
                actual_chunks,
            } => Self::ChunkLimitExceeded {
                max_chunks,
                actual_chunks,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProtocolCommitDecisionWire {
    Hold,
    Committed { reason: ProtocolCommitReasonWire },
    AcceptedTerminal { terminal: ProtocolTerminalKindWire },
}

impl From<CommitDecision> for ProtocolCommitDecisionWire {
    fn from(decision: CommitDecision) -> Self {
        match decision {
            CommitDecision::Hold => Self::Hold,
            CommitDecision::Committed(reason) => Self::Committed {
                reason: reason.into(),
            },
            CommitDecision::AcceptedTerminal(terminal) => Self::AcceptedTerminal {
                terminal: terminal.into(),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolEvaluateTurnResponse {
    pub sealed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seal_reason: Option<ProtocolSealReasonWire>,
    pub output_committed: bool,
    pub can_replay: bool,
    pub decisions: Vec<ProtocolCommitDecisionWire>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    SseDecode(SseDecodeError),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SseDecode(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for ProtocolError {}

/// Decode a sequence of UTF-8 SSE chunks via `ocx_protocol::SseDecoder`.
pub fn decode_sse_chunks(
    request: &ProtocolDecodeSseRequest,
) -> Result<ProtocolDecodeSseResponse, ProtocolError> {
    let options = SseDecoderOptions {
        include_comments: request.include_comments,
        max_event_bytes: request
            .max_event_bytes
            .unwrap_or(DEFAULT_MAX_SSE_EVENT_BYTES),
    };
    let mut decoder = SseDecoder::with_options(options);
    let mut records = Vec::new();
    for chunk in &request.chunks {
        let mut batch = decoder
            .feed(chunk.as_bytes())
            .map_err(ProtocolError::SseDecode)?;
        records.append(&mut batch);
    }
    let mut tail = decoder.finish().map_err(ProtocolError::SseDecode)?;
    records.append(&mut tail);

    Ok(ProtocolDecodeSseResponse {
        records: records
            .into_iter()
            .map(|record| match record {
                SseRecord::Event(ev) => ProtocolSseRecordWire::Event {
                    event: ev.event,
                    data: ev.data,
                },
                SseRecord::Comment(comment) => ProtocolSseRecordWire::Comment { comment },
            })
            .collect(),
    })
}

/// Evaluate whether a JSON body payload triggers an irreversible replay veto.
pub fn inspect_body_replay_veto(payload: &str) -> bool {
    is_body_replay_veto(payload)
}

/// Drive `ocx_protocol::TurnCoordinatorState` across headers and decoded SSE events.
pub fn evaluate_turn_sequence(
    request: &ProtocolEvaluateTurnRequest,
) -> ProtocolEvaluateTurnResponse {
    let mut gate_options = OutputCommitGateOptions::default();
    if let Some(max_bytes) = request.max_buffered_bytes {
        gate_options.max_buffered_bytes = max_bytes;
    }
    if let Some(max_chunks) = request.max_buffered_chunks {
        gate_options.max_buffered_chunks = max_chunks;
    }
    let mut coordinator = TurnCoordinatorState::with_config(Default::default(), gate_options);

    if request.should_retry_header.is_some() {
        let _ = coordinator.observe_response_headers(request.should_retry_header.as_deref());
    }

    let mut decisions = Vec::with_capacity(request.events.len());
    for event in &request.events {
        let raw_bytes = event.raw_bytes.unwrap_or(event.data.len());
        let decision =
            coordinator.observe_sse_event(event.event.as_deref(), &event.data, raw_bytes);
        decisions.push(decision.into());
    }

    if request.seal_non_replayable {
        let _ = coordinator.seal_non_replayable();
    }

    ProtocolEvaluateTurnResponse {
        sealed: coordinator.is_sealed(),
        seal_reason: coordinator.seal().refusal().map(Into::into),
        output_committed: coordinator.is_output_committed(),
        can_replay: coordinator.can_replay(),
        decisions,
    }
}

//! Frame-aware Responses SSE terminal boundary matching `src/server/relay.ts`.
//!
//! Drops every frame/byte after the first Responses terminal (including
//! `response.completed` embedded errors, `response.incomplete` / `error` /
//! untyped-bare `cyber_policy` terminals normalized to `response.failed`),
//! strips a block-leading UTF-8 BOM for classification without mutating
//! forwarded raw bytes, normalizes `data: [DONE]` to emit at most once, and
//! distinguishes clean completion, incomplete EOF, and mid-stream resets.

use std::borrow::Cow;

use crate::commit_gate::completion_has_embedded_error;
use crate::frame_buffer::{SseFrame, SseFrameBuffer, SseFrameError};
use crate::json_lite::{JsonValue, event_fields, project_event};
use crate::json_terminal_scan::{CyberPolicyMatch, terminal_fields};
use crate::turn_state::canonical_verdict;
use crate::{EventObservation, ObservedFrame};

use crate::terminal_format::{
    format_replay_refusal_block, is_bare_done_block, policy_terminal_block,
    resolve_explicit_veto_class, tail_frame,
};

const UTF8_BOM: &[u8; 3] = &[0xEF, 0xBB, 0xBF];

/// Terminal event kind observed at the Responses protocol boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalKind {
    Completed,
    Failed,
    Incomplete,
}

/// Terminal settlement outcome distinguishing clean completion, incomplete EOF,
/// and mid-stream transport resets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundaryClose {
    Complete {
        terminal: TerminalKind,
        synthetic_done: bool,
    },
    IncompleteEof {
        had_frames: bool,
        premature_done_suppressed: bool,
    },
    MidStreamReset {
        had_frames: bool,
        had_partial_bytes: bool,
    },
}

/// Frame-aware Responses SSE terminal boundary.
#[derive(Debug, Clone)]
pub struct TerminalBoundary {
    framer: SseFrameBuffer,
    terminal_seen: Option<TerminalKind>,
    typed_bare_seen: bool,
    done_seen: bool,
    done_emitted: bool,
    pending_done: Option<SseFrame>,
    had_frames: bool,
    disposed: bool,
}

impl Default for TerminalBoundary {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalBoundary {
    pub fn new() -> Self {
        Self::from_buffer(SseFrameBuffer::new())
    }

    pub fn try_new(max_frame_bytes: usize) -> Result<Self, SseFrameError> {
        Ok(Self::from_buffer(SseFrameBuffer::try_new(max_frame_bytes)?))
    }

    pub fn try_with_limits(
        max_frame_bytes: usize,
        max_frames_per_feed: usize,
    ) -> Result<Self, SseFrameError> {
        Ok(Self::from_buffer(SseFrameBuffer::try_with_limits(
            max_frame_bytes,
            max_frames_per_feed,
        )?))
    }

    fn from_buffer(framer: SseFrameBuffer) -> Self {
        Self {
            framer,
            terminal_seen: None,
            typed_bare_seen: false,
            done_seen: false,
            done_emitted: false,
            pending_done: None,
            had_frames: false,
            disposed: false,
        }
    }

    pub fn terminal_seen(&self) -> Option<TerminalKind> {
        self.terminal_seen
    }

    pub fn done_seen(&self) -> bool {
        self.done_seen
    }

    pub fn done_emitted(&self) -> bool {
        self.done_emitted
    }

    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        self.disposed = true;
        self.pending_done = None;
        self.framer.dispose();
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<SseFrame>, SseFrameError> {
        self.feed_observed(chunk).map(raw_frames)
    }

    pub fn feed_observed(&mut self, chunk: &[u8]) -> Result<Vec<ObservedFrame>, SseFrameError> {
        if self.disposed || self.terminal_seen.is_some() || chunk.is_empty() {
            return Ok(Vec::new());
        }
        match self.framer.feed_batch(chunk) {
            Ok(frames) => Ok(self.process_frames(frames)),
            Err((frames, error)) => {
                let mut recovery = self.clone();
                let out = recovery.process_frames(frames);
                if recovery.terminal_seen.is_none() {
                    return Err(error);
                }
                *self = recovery;
                Ok(out)
            }
        }
    }

    /// Settle the stream on clean upstream EOF.
    ///
    /// Flushes any trailing unterminated block, emits a single normalized
    /// `[DONE]` sentinel if a terminal was seen without one, and reports
    /// `Complete` vs `IncompleteEof`.
    pub fn finish_eof(&mut self) -> Result<(Vec<SseFrame>, BoundaryClose), SseFrameError> {
        self.finish_observed()
            .map(|(frames, close)| (raw_frames(frames), close))
    }

    pub fn finish_observed(
        &mut self,
    ) -> Result<(Vec<ObservedFrame>, BoundaryClose), SseFrameError> {
        let mut out = Vec::new();
        if !self.disposed && self.terminal_seen.is_none() {
            let tail = self.framer.finish()?;
            if !tail.is_empty() {
                out = self.process_frames(vec![tail_frame(tail)]);
            }
        }
        self.disposed = true;
        self.framer.dispose();

        if let Some(terminal) = self.terminal_seen {
            let synthetic_done = self.emit_done_if_needed(&mut out);
            Ok((
                out,
                BoundaryClose::Complete {
                    terminal,
                    synthetic_done,
                },
            ))
        } else {
            let premature_done_suppressed = self.pending_done.take().is_some();
            Ok((
                out,
                BoundaryClose::IncompleteEof {
                    had_frames: self.had_frames,
                    premature_done_suppressed,
                },
            ))
        }
    }

    /// Settle the stream on an upstream mid-stream transport reset / read error.
    ///
    /// Matches `src/server/relay.ts:604-628`: attempts to flush any buffered
    /// unterminated block first. If a Responses terminal was already seen or
    /// completes in the flushed tail, emits it (+ single `[DONE]` normalization)
    /// and settles `Complete`; otherwise disposes retained bytes and reports
    /// `MidStreamReset`.
    pub fn on_mid_stream_reset(&mut self) -> (Vec<SseFrame>, BoundaryClose) {
        let (frames, close) = self.reset_observed();
        (raw_frames(frames), close)
    }

    pub fn reset_observed(&mut self) -> (Vec<ObservedFrame>, BoundaryClose) {
        let mut out = Vec::new();
        let had_partial_bytes = self.framer.pending_bytes() > 0;
        if !self.disposed
            && self.terminal_seen.is_none()
            && let Ok(tail) = self.framer.finish()
            && !tail.is_empty()
        {
            let mut recovery = self.clone();
            let frames = recovery.process_frames(vec![tail_frame(tail)]);
            if recovery.terminal_seen.is_some() {
                *self = recovery;
                out = frames;
            }
        }
        if let Some(terminal) = self.terminal_seen {
            self.disposed = true;
            self.framer.dispose();
            let synthetic_done = self.emit_done_if_needed(&mut out);
            return (
                out,
                BoundaryClose::Complete {
                    terminal,
                    synthetic_done,
                },
            );
        }
        self.dispose();
        (
            out,
            BoundaryClose::MidStreamReset {
                had_frames: self.had_frames,
                had_partial_bytes,
            },
        )
    }

    fn emit_done_if_needed(&mut self, out: &mut Vec<ObservedFrame>) -> bool {
        if self.done_emitted {
            return false;
        }
        self.done_emitted = true;
        self.pending_done = None;
        out.push(
            SseFrame {
                block: b"data: [DONE]".to_vec(),
                delimiter: b"\n\n",
                continuation: false,
            }
            .into(),
        );
        true
    }

    fn process_frames(&mut self, frames: Vec<SseFrame>) -> Vec<ObservedFrame> {
        if self.disposed || self.terminal_seen.is_some() || frames.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut terminal_in_batch = false;

        for mut frame in frames {
            if frame.continuation {
                if !terminal_in_batch {
                    out.push(frame.into());
                }
                continue;
            }
            let text = decode_block_for_classification(&frame.block);
            let (name, payload) = event_fields(&text);
            let is_done = payload.as_deref() == Some("[DONE]");
            if terminal_in_batch && !is_done {
                continue;
            }
            if is_done {
                self.done_seen = true;
                let normalized_block = if is_bare_done_block(&text) {
                    frame.block
                } else {
                    b"data: [DONE]".to_vec()
                };
                let normalized = SseFrame {
                    block: normalized_block,
                    delimiter: frame.delimiter,
                    continuation: false,
                };
                if terminal_in_batch {
                    if !self.done_emitted {
                        out.push(normalized.into());
                        self.done_emitted = true;
                    }
                } else if self.pending_done.is_none() {
                    self.pending_done = Some(normalized);
                }
                continue;
            }

            let projection = payload.as_deref().and_then(project_event);
            let outcome = projection
                .as_ref()
                .map(|p| classify_boundary_payload(&p.value, self.typed_bare_seen))
                .unwrap_or(PayloadOutcome::Forward { typed_bare: false });
            let named_without_data = name.is_some() && payload.is_none();
            let event = payload
                .as_deref()
                .filter(|s| s.trim() != "[DONE]")
                .map(|_| EventObservation::new(name, projection.as_ref()));
            match outcome {
                PayloadOutcome::DropUntypedBare => continue,
                PayloadOutcome::Forward { typed_bare } => {
                    if typed_bare {
                        self.typed_bare_seen = true;
                    }
                    self.had_frames = true;
                    out.push(ObservedFrame {
                        frame,
                        event,
                        terminal: None,
                        named_without_data,
                    });
                }
                PayloadOutcome::Terminal(matched) => {
                    let mut event = event.expect("terminal payload");

                    match matched {
                        TerminalMatch::PolicyError {
                            ref policy,
                            untyped,
                        } => {
                            let ty = if untyped {
                                "cyber_policy"
                            } else {
                                &policy.error_type
                            };
                            let source = projection.as_ref().expect("policy payload");
                            event.rewrite_failure(
                                ty,
                                Some("cyber_policy"),
                                (!untyped).then_some(&source.value),
                            );
                            frame.block = policy_terminal_block(policy, untyped, source, &text);
                        }
                        TerminalMatch::ReplayRefusal {
                            refusal_code,
                            ref explicit_error_type,
                            ref explicit_code,
                        } => {
                            frame.block = format_replay_refusal_block(
                                &mut event,
                                refusal_code,
                                explicit_error_type.as_deref(),
                                explicit_code.as_deref(),
                            );
                        }
                        TerminalMatch::Standard(_) => {}
                    }
                    self.had_frames = true;
                    out.push(ObservedFrame {
                        frame,
                        event: Some(event),
                        terminal: Some(matched.kind()),
                        named_without_data: false,
                    });
                    terminal_in_batch = true;
                    self.terminal_seen = Some(matched.kind());
                    if let Some(done_frame) = self.pending_done.take()
                        && !self.done_emitted
                    {
                        out.push(done_frame.into());
                        self.done_emitted = true;
                    }
                }
            }
        }

        if terminal_in_batch {
            self.framer.dispose();
        }
        out
    }
}

/// Strip one leading UTF-8 BOM for block-level classification, matching
/// non-streaming `new TextDecoder().decode(block)` in TypeScript.
pub(crate) fn decode_block_for_classification(block: &[u8]) -> Cow<'_, str> {
    let without_bom = block.strip_prefix(UTF8_BOM).unwrap_or(block);
    String::from_utf8_lossy(without_bom)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TerminalMatch {
    Standard(TerminalKind),
    PolicyError {
        policy: CyberPolicyMatch,
        untyped: bool,
    },
    ReplayRefusal {
        refusal_code: Option<&'static str>,
        explicit_error_type: Option<String>,
        explicit_code: Option<String>,
    },
}

impl TerminalMatch {
    fn kind(&self) -> TerminalKind {
        match self {
            Self::Standard(kind) => *kind,
            Self::PolicyError { .. } | Self::ReplayRefusal { .. } => TerminalKind::Failed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PayloadOutcome {
    Forward { typed_bare: bool },
    DropUntypedBare,
    Terminal(TerminalMatch),
}

fn raw_frames(frames: Vec<ObservedFrame>) -> Vec<SseFrame> {
    frames.into_iter().map(|f| f.frame).collect()
}

/// Matches `terminalStatusFromParsed`, `reduceBareUpstreamEvidence`, and
/// `isPolicyRewriteType` in `src/server/relay.ts:390-418, 853-868`.
fn classify_boundary_payload(payload: &JsonValue, typed_bare_seen: bool) -> PayloadOutcome {
    let scanned = terminal_fields(payload);
    if scanned.is_untyped_bare_error {
        // Replay-refusal projection takes precedence over DropUntypedBare and over
        // earlier typed bare evidence (`bare-upstream-error.ts:211`, `relay.ts:390-418`).
        if let Some(outcome) = replay_refusal_outcome(
            payload,
            scanned.untyped_bare_is_cyber_policy,
            scanned.bare_error_type,
            scanned.bare_error_code,
            scanned.bare_error_message.as_deref(),
        ) {
            return outcome;
        }
        if !typed_bare_seen
            && scanned.untyped_bare_is_cyber_policy
            && let Some(policy) = scanned.policy_error
        {
            return PayloadOutcome::Terminal(TerminalMatch::PolicyError {
                policy,
                untyped: true,
            });
        }
        return PayloadOutcome::DropUntypedBare;
    }
    match scanned.event_type.as_deref() {
        Some("response.completed") => {
            if completion_has_embedded_error(payload) {
                PayloadOutcome::Terminal(TerminalMatch::Standard(TerminalKind::Failed))
            } else {
                PayloadOutcome::Terminal(TerminalMatch::Standard(TerminalKind::Completed))
            }
        }
        Some("response.failed") => {
            PayloadOutcome::Terminal(TerminalMatch::Standard(TerminalKind::Failed))
        }
        Some("response.incomplete") => {
            if let Some(policy) = scanned.policy_error {
                PayloadOutcome::Terminal(TerminalMatch::PolicyError {
                    policy,
                    untyped: false,
                })
            } else {
                PayloadOutcome::Terminal(TerminalMatch::Standard(TerminalKind::Incomplete))
            }
        }
        Some("error") => {
            // `bareUpstreamError` returns no verdict for a typed frame without a class or
            // message (`bare-upstream-error.ts:132`), so it never becomes typed evidence.
            let typed_bare = scanned.bare_error_code.is_some()
                || scanned.bare_error_type.is_some()
                || scanned.bare_error_message.is_some();
            if let Some(outcome) = replay_refusal_outcome(
                payload,
                scanned.policy_error.is_some(),
                scanned.bare_error_type,
                scanned.bare_error_code,
                scanned.bare_error_message.as_deref(),
            ) {
                return outcome;
            }
            if let Some(policy) = scanned.policy_error {
                PayloadOutcome::Terminal(TerminalMatch::PolicyError {
                    policy,
                    untyped: false,
                })
            } else {
                PayloadOutcome::Forward { typed_bare }
            }
        }
        _ => PayloadOutcome::Forward { typed_bare: false },
    }
}

fn replay_refusal_outcome(
    payload: &JsonValue,
    is_policy: bool,
    bare_type: Option<String>,
    bare_code: Option<String>,
    bare_message: Option<&str>,
) -> Option<PayloadOutcome> {
    let verdict = canonical_verdict(payload);
    if !verdict.is_vetoed() {
        return None;
    }
    let (explicit_error_type, explicit_code) =
        resolve_explicit_veto_class(is_policy, bare_type, bare_code, bare_message);
    Some(PayloadOutcome::Terminal(TerminalMatch::ReplayRefusal {
        refusal_code: verdict.refusal_code,
        explicit_error_type,
        explicit_code,
    }))
}

pub(crate) fn is_responses_terminal_block(block: &[u8]) -> bool {
    let text = decode_block_for_classification(block);
    let (_, data) = event_fields(&text);
    let Some(payload) = data.as_deref().and_then(project_event) else {
        return false;
    };
    matches!(
        classify_boundary_payload(&payload.value, false),
        PayloadOutcome::Terminal(_)
    )
}

#[cfg(test)]
mod tests {
    use super::{BoundaryClose, TerminalBoundary, TerminalKind};

    #[test]
    fn one_json_pass_per_event_including_rewrites_overflow_and_reset() {
        use crate::json_cursor::PARSES;
        for (payload, expected) in [
            (
                r#"{"type":"response.completed","response":{"usage":{"input_tokens":8}}}"#,
                TerminalKind::Completed,
            ),
            (
                r#"{"type":"error","retryable":false}"#,
                TerminalKind::Failed,
            ),
            (
                r#"{"type":"response.incomplete","code":"cyber_policy"}"#,
                TerminalKind::Failed,
            ),
        ] {
            for reset in [true, false] {
                let mut b = TerminalBoundary::try_with_limits(4096, 1).unwrap();
                PARSES.set(0);
                let wire = format!("data: {payload}");
                let frames = if reset {
                    assert!(b.feed(wire.as_bytes()).unwrap().is_empty());
                    b.on_mid_stream_reset().0
                } else {
                    b.feed(format!("{wire}\r\n\r\ndata: excess\n\n").as_bytes())
                        .unwrap()
                };
                assert_eq!(b.terminal_seen(), Some(expected));
                assert_eq!(
                    frames[0].delimiter,
                    if reset {
                        &b"\n\n"[..]
                    } else {
                        &b"\r\n\r\n"[..]
                    }
                );
                assert_eq!(PARSES.get(), 1, "{wire} reset={reset}");
            }
        }
    }

    #[test]
    fn split_frames_keep_their_bytes_and_share_evidence_with_the_turn() {
        use crate::{TurnCoordinatorState, json_cursor::PARSES};
        let first = "\u{feff}event: error\r\ndata: {\"type\":\"error\",\r\ndata: \"status\":503,\"message\":\"바쁨\",\"usage\":{\"input_tokens\":11}}\r\n\r\n";
        let second = "event: error\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"total_tokens\":9,\"total_tokens\":13}},\"details\":[{\"retryable\":false}]}\n\n";
        let wire = format!(": hello\n\n{first}{second}data: [DONE]\n\ndata: trailing\n\n");
        for step in [1, 7, wire.len()] {
            PARSES.set(0);
            let mut b = TerminalBoundary::new();
            let mut frames = Vec::new();
            for part in wire.as_bytes().chunks(step) {
                frames.extend(b.feed_observed(part).unwrap());
            }
            frames.extend(b.finish_observed().unwrap().0);
            let bytes: Vec<_> = frames
                .iter()
                .flat_map(|f| f.frame.block.iter().chain(f.frame.delimiter))
                .copied()
                .collect();
            assert_eq!(
                bytes,
                format!(": hello\n\n{first}{second}data: [DONE]\n\n").as_bytes()
            );
            let events: Vec<_> = frames.iter().filter_map(|f| f.event.as_ref()).collect();
            assert_eq!(events.len(), 2);
            assert!(events[0].error.as_ref().unwrap().bare);
            assert_eq!(events[0].error.as_ref().unwrap().status, Some(503));
            assert_eq!(events[0].usage.as_ref().unwrap().input, 11);
            assert!(events[1].error.is_none());
            assert!(events[1].body_veto);
            assert_eq!(events[1].usage.as_ref().unwrap().total, Some(13));
            let mut coord = TurnCoordinatorState::new();
            coord.observe_event(events[1], second.len());
            assert!(!coord.can_replay());
            assert_eq!(
                frames.iter().filter_map(|f| f.terminal).collect::<Vec<_>>(),
                [TerminalKind::Completed]
            );
            assert_eq!(PARSES.get(), 2);
        }
    }

    #[test]
    fn observation_matches_replay_gate_even_when_output_is_skipped() {
        use crate::{TurnCoordinatorState, json_cursor::PARSES};
        for padding in [
            "[]".to_owned(),
            format!("[{}0]", "0,".repeat(17_000)),
            format!("{}0{}", "[".repeat(70), "]".repeat(70)),
        ] {
            for fields in [
                r#""type":"codex.rate_limits""#,
                r#""type":"response.failed","error":{"cause":{"details":[{"retryable":false}]}}"#,
                r#""type":"response.output_text.delta","delta":"hello""#,
                r#""type":"response.completed","response":{"usage":{"output_tokens":7}}"#,
            ] {
                let data = format!("{{{fields},\"padding\":{padding}}}");
                let wire = format!("data: {data}\n\n");
                let mut expected = TurnCoordinatorState::new();
                let decision = expected.observe_sse_event(None, &data, wire.len());
                PARSES.set(0);
                let frame = TerminalBoundary::new()
                    .feed_observed(wire.as_bytes())
                    .unwrap()
                    .remove(0);
                let mut actual = TurnCoordinatorState::new();
                let event = frame.event.unwrap();
                assert_eq!(actual.observe_event(&event, wire.len()), decision);
                assert_eq!(actual.seal(), expected.seal());
                if frame.terminal == Some(TerminalKind::Completed) {
                    assert_eq!(event.usage.unwrap().output, 7);
                }
                assert_eq!(PARSES.get(), 1);
            }
        }
    }

    #[test]
    fn observed_frames_respect_default_size_and_batch_limits() {
        use crate::{DEFAULT_MAX_SSE_FRAME_BYTES as LIMIT, SseFrameError, json_cursor::PARSES};
        let mut input = br#"data: {"type":"response.output_text.delta","delta":""#.to_vec();
        input.resize(LIMIT - 2, b'x');
        input.extend_from_slice(b"\"}\r\n\r\n");
        let mut b = TerminalBoundary::new();
        PARSES.set(0);
        for chunk in input[..LIMIT].chunks(8191) {
            assert!(b.feed_observed(chunk).unwrap().is_empty());
        }
        let frame = b.feed_observed(&input[LIMIT..]).unwrap().remove(0);
        assert_eq!(frame.frame.block, &input[..LIMIT]);
        assert!(frame.event.unwrap().semantic_output);
        assert_eq!(PARSES.get(), 1);
        assert!(matches!(b.feed_observed(&input[..LIMIT]), Ok(v) if v.is_empty()));
        assert!(matches!(
            b.feed_observed(b"x\n\n"),
            Err(SseFrameError::FrameTooLarge { .. })
        ));
        let batch = b": ping\n\n".repeat(4096);
        let mut b = TerminalBoundary::new();
        assert_eq!(b.feed_observed(&batch).unwrap().len(), 4096);
        assert!(matches!(
            b.feed_observed(&[&batch[..], b": ping\n\n"].concat()),
            Err(SseFrameError::FrameCountLimit { .. })
        ));
    }

    #[test]
    fn drops_post_terminal_and_normalizes_single_done() {
        let mut b = TerminalBoundary::new();
        let input = concat!(
            ": noisy\ndata: [DONE]\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
            "data: {\"type\":\"response.completed\"}\n\n",
            "data: {\"type\":\"response.completed\"}\n\n",
            "data: [DONE]\n\n",
        );
        let frames = b.feed(input.as_bytes()).unwrap();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[1].block, br#"data: {"type":"response.completed"}"#);
        assert_eq!(frames[2].block, b"data: [DONE]");
        assert!(b.feed(b"data: trailing\n\n").unwrap().is_empty());
        let (tail, close) = b.finish_eof().unwrap();
        assert!(tail.is_empty());
        assert_eq!(
            close,
            BoundaryClose::Complete {
                terminal: TerminalKind::Completed,
                synthetic_done: false,
            }
        );
    }

    #[test]
    fn distinguishes_incomplete_eof_mid_stream_reset_and_synthetic_done() {
        let mut eof_b = TerminalBoundary::new();
        eof_b
            .feed(b"data: [DONE]\n\ndata: {\"type\":\"response.created\"}\n\n")
            .unwrap();
        let (tail, close) = eof_b.finish_eof().unwrap();
        assert!(tail.is_empty());
        assert_eq!(
            close,
            BoundaryClose::IncompleteEof {
                had_frames: true,
                premature_done_suppressed: true,
            }
        );

        let mut reset_b = TerminalBoundary::new();
        reset_b
            .feed(b"data: {\"type\":\"response.created\"}\n\ndata: partial")
            .unwrap();
        let (out, reset) = reset_b.on_mid_stream_reset();
        assert!(out.is_empty());
        assert_eq!(
            reset,
            BoundaryClose::MidStreamReset {
                had_frames: true,
                had_partial_bytes: true,
            }
        );

        let mut reset_after = TerminalBoundary::new();
        reset_after
            .feed(b"data: {\"type\":\"response.completed\"}\n\n")
            .unwrap();
        let (done_out, reset_close) = reset_after.on_mid_stream_reset();
        assert_eq!(done_out.len(), 1);
        assert_eq!(done_out[0].block, b"data: [DONE]");
        assert_eq!(
            reset_close,
            BoundaryClose::Complete {
                terminal: TerminalKind::Completed,
                synthetic_done: true,
            }
        );

        let mut synth = TerminalBoundary::new();
        synth.feed(b"data: {\"type\":\"response.failed\"}").unwrap();
        let (out, close) = synth.finish_eof().unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].block, b"data: [DONE]");
        assert_eq!(
            close,
            BoundaryClose::Complete {
                terminal: TerminalKind::Failed,
                synthetic_done: true,
            }
        );
    }
}

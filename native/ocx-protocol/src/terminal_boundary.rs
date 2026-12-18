//! Frame-aware Responses SSE terminal boundary matching `src/server/relay.ts`.
//!
//! Drops every frame/byte after the first Responses terminal (including
//! `response.completed` embedded errors, `response.incomplete` / `error` /
//! untyped-bare `cyber_policy` terminals normalized to `response.failed`),
//! strips a block-leading UTF-8 BOM for classification without mutating
//! forwarded raw bytes, normalizes `data: [DONE]` to emit at most once, and
//! distinguishes clean completion, incomplete EOF, and mid-stream resets.

use std::borrow::Cow;

use crate::frame_buffer::{SseFrame, SseFrameBuffer, SseFrameError};
use crate::json_lite::sse_data_payload;
use crate::json_terminal_scan::{CyberPolicyMatch, scan_terminal_json};
use crate::json_veto_scan::{scan_canonical_replay_verdict, scan_replay_refusal_code};
use crate::terminal_format::{
    format_policy_failed_block, format_replay_refusal_block, resolve_explicit_veto_class,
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
        if self.disposed || self.terminal_seen.is_some() || chunk.is_empty() {
            return Ok(Vec::new());
        }
        let initial_typed_bare = self.typed_bare_seen;
        let frames = self
            .framer
            .feed_with_terminal_pred(chunk, |batch| {
                batch_has_accepted_terminal(batch, initial_typed_bare)
            })?;
        Ok(self.process_frames(frames))
    }

    /// Settle the stream on clean upstream EOF.
    ///
    /// Flushes any trailing unterminated block, emits a single normalized
    /// `[DONE]` sentinel if a terminal was seen without one, and reports
    /// `Complete` vs `IncompleteEof`.
    pub fn finish_eof(&mut self) -> Result<(Vec<SseFrame>, BoundaryClose), SseFrameError> {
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
        let mut out = Vec::new();
        let had_partial_bytes = self.framer.pending_bytes() > 0;
        if !self.disposed
            && self.terminal_seen.is_none()
            && let Ok(tail) = self.framer.finish()
            && !tail.is_empty()
            && self.tail_is_terminal(&tail)
        {
            out = self.process_frames(vec![tail_frame(tail)]);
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

    fn tail_is_terminal(&self, block: &[u8]) -> bool {
        let text = decode_block_for_classification(block);
        let Some(payload) = sse_data_payload(&text) else {
            return false;
        };
        matches!(
            classify_boundary_payload(&payload, self.typed_bare_seen),
            PayloadOutcome::Terminal(_)
        )
    }

    fn emit_done_if_needed(&mut self, out: &mut Vec<SseFrame>) -> bool {
        if self.done_emitted {
            return false;
        }
        self.done_emitted = true;
        self.pending_done = None;
        out.push(SseFrame {
            block: b"data: [DONE]".to_vec(),
            delimiter: b"\n\n",
            continuation: false,
        });
        true
    }

    fn process_frames(&mut self, frames: Vec<SseFrame>) -> Vec<SseFrame> {
        if self.disposed || self.terminal_seen.is_some() || frames.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut terminal_in_batch = false;

        for mut frame in frames {
            if frame.continuation {
                if !terminal_in_batch {
                    out.push(frame);
                }
                continue;
            }
            let text = decode_block_for_classification(&frame.block);
            let payload = sse_data_payload(&text);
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
                        out.push(normalized);
                        self.done_emitted = true;
                    }
                } else if self.pending_done.is_none() {
                    self.pending_done = Some(normalized);
                }
                continue;
            }

            let outcome = payload
                .as_deref()
                .map(|p| classify_boundary_payload(p, self.typed_bare_seen))
                .unwrap_or(PayloadOutcome::Forward { typed_bare: false });

            match outcome {
                PayloadOutcome::DropUntypedBare => continue,
                PayloadOutcome::Forward { typed_bare } => {
                    if typed_bare {
                        self.typed_bare_seen = true;
                    }
                    self.had_frames = true;
                    out.push(frame);
                }
                PayloadOutcome::Terminal(matched) => {
                    match matched {
                        TerminalMatch::PolicyError {
                            ref policy,
                            untyped,
                        } => {
                            let raw_payload = payload.as_deref().unwrap_or("");
                            frame.block =
                                format_policy_failed_block(policy, untyped, raw_payload);
                        }
                        TerminalMatch::ReplayRefusal {
                            refusal_code,
                            ref explicit_error_type,
                            ref explicit_code,
                        } => {
                            frame.block = format_replay_refusal_block(
                                refusal_code,
                                explicit_error_type.as_deref(),
                                explicit_code.as_deref(),
                            );
                        }
                        TerminalMatch::Standard(_) => {}
                    }
                    self.had_frames = true;
                    out.push(frame);
                    terminal_in_batch = true;
                    self.terminal_seen = Some(matched.kind());
                    if let Some(done_frame) = self.pending_done.take()
                        && !self.done_emitted
                    {
                        out.push(done_frame);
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

fn tail_frame(block: Vec<u8>) -> SseFrame {
    let delimiter: &'static [u8] = if block.windows(2).any(|w| w == b"\r\n") {
        b"\r\n\r\n"
    } else {
        b"\n\n"
    };
    SseFrame {
        block,
        delimiter,
        continuation: false,
    }
}

/// Strip one leading UTF-8 BOM for block-level classification, matching
/// non-streaming `new TextDecoder().decode(block)` in TypeScript.
pub(crate) fn decode_block_for_classification(block: &[u8]) -> Cow<'_, str> {
    let without_bom = block.strip_prefix(UTF8_BOM).unwrap_or(block);
    String::from_utf8_lossy(without_bom)
}

fn is_bare_done_block(block: &str) -> bool {
    let trimmed = block.trim();
    let Some(rest) = trimmed.strip_prefix("data:") else {
        return false;
    };
    rest.trim_matches(|ch| ch == ' ' || ch == '\t') == "[DONE]"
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

/// Ordered batch-level terminal predicate mirroring [`TerminalBoundary::process_frames`]
/// so overflow recovery uses the boundary's live `typed_bare_seen` state.
fn batch_has_accepted_terminal(frames: &[SseFrame], mut typed_bare_seen: bool) -> bool {
    for frame in frames {
        if frame.continuation {
            continue;
        }
        let text = decode_block_for_classification(&frame.block);
        let Some(payload) = sse_data_payload(&text) else {
            continue;
        };
        match classify_boundary_payload(&payload, typed_bare_seen) {
            PayloadOutcome::Terminal(_) => return true,
            PayloadOutcome::Forward { typed_bare: true } => typed_bare_seen = true,
            PayloadOutcome::Forward { typed_bare: false } | PayloadOutcome::DropUntypedBare => {}
        }
    }
    false
}

/// Matches `terminalStatusFromParsed`, `reduceBareUpstreamEvidence`, and
/// `isPolicyRewriteType` in `src/server/relay.ts:390-418, 853-868`.
fn classify_boundary_payload(payload: &str, typed_bare_seen: bool) -> PayloadOutcome {
    if payload == "[DONE]" {
        return PayloadOutcome::Forward { typed_bare: false };
    }
    let Some(scanned) = scan_terminal_json(payload) else {
        return PayloadOutcome::Forward { typed_bare: false };
    };
    if scanned.is_untyped_bare_error {
        // Replay-refusal projection takes precedence over DropUntypedBare and over
        // earlier typed bare evidence (`bare-upstream-error.ts:211`, `relay.ts:390-418`).
        if let Some(verdict) = scan_canonical_replay_verdict(payload)
            && verdict.is_vetoed()
        {
            let (explicit_error_type, explicit_code) = resolve_explicit_veto_class(
                scanned.untyped_bare_is_cyber_policy,
                scanned.bare_error_type,
                scanned.bare_error_code,
            );
            return PayloadOutcome::Terminal(TerminalMatch::ReplayRefusal {
                refusal_code: verdict.refusal_code,
                explicit_error_type,
                explicit_code,
            });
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
            if scanned.has_completion_error || scan_replay_refusal_code(payload) {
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
            if let Some(verdict) = scan_canonical_replay_verdict(payload)
                && verdict.is_vetoed()
            {
                let (explicit_error_type, explicit_code) = resolve_explicit_veto_class(
                    scanned.policy_error.is_some(),
                    scanned.bare_error_type,
                    scanned.bare_error_code,
                );
                return PayloadOutcome::Terminal(TerminalMatch::ReplayRefusal {
                    refusal_code: verdict.refusal_code,
                    explicit_error_type,
                    explicit_code,
                });
            }
            if let Some(policy) = scanned.policy_error {
                PayloadOutcome::Terminal(TerminalMatch::PolicyError {
                    policy,
                    untyped: false,
                })
            } else {
                PayloadOutcome::Forward { typed_bare: true }
            }
        }
        _ => PayloadOutcome::Forward { typed_bare: false },
    }
}

pub(crate) fn is_responses_terminal_block(block: &[u8]) -> bool {
    let text = decode_block_for_classification(block);
    let Some(payload) = sse_data_payload(&text) else {
        return false;
    };
    matches!(
        classify_boundary_payload(&payload, false),
        PayloadOutcome::Terminal(_)
    )
}

#[cfg(test)]
mod tests {
    use super::{BoundaryClose, TerminalBoundary, TerminalKind};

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

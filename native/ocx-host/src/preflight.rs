use std::time::Duration;

use http_body_util::BodyExt;
use ocx_protocol::{
    BoundaryClose, DEFAULT_MAX_SSE_FRAME_BYTES, ObservedFrame, TerminalBoundary,
    TurnCoordinatorState, max_sse_frames_per_feed,
};
use tokio_util::sync::CancellationToken;

use crate::relay_settle::RelayEvidence;
use crate::sse_helpers::{HeldFrame, PreOutputSseError};
use crate::state::UsageTotals;
use crate::upstream_http::UpstreamResponse;

pub struct PreflightReady {
    pub upstream: UpstreamResponse,
    pub boundary: TerminalBoundary,
    pub held_frames: Vec<HeldFrame>,
    pub evidence: RelayEvidence,
    pub eof_close: Option<BoundaryClose>,
    pub reset_detail: Option<String>,
    pub stall_timeout: bool,
}

// One outcome per attempt, moved straight into the relay; boxing buys nothing.
#[allow(clippy::large_enum_variant)]
pub enum PreflightOutcome {
    Failed {
        error: PreOutputSseError,
        usage: Option<UsageTotals>,
        stream_aborted: bool,
    },
    Committed(PreflightReady),
    Cancelled,
}

impl PreflightReady {
    pub(crate) fn direct(upstream: UpstreamResponse) -> Self {
        PreflightAcc::new().into_ready(upstream, None, None, false)
    }
}

// A final bare error can still be followed by output. Bound that wait even with keepalives.
const FINAL_ERROR_GRACE: Duration = Duration::from_millis(100);

struct PreflightAcc {
    final_target: bool,
    pending_error: Option<PreOutputSseError>,
    boundary: TerminalBoundary,
    held_frames: Vec<HeldFrame>,
    held_bytes: usize,
    held_chunks: usize,
    evidence: RelayEvidence,
}

impl PreflightAcc {
    fn new() -> Self {
        Self {
            final_target: false,
            pending_error: None,
            boundary: TerminalBoundary::new(),
            held_frames: Vec::new(),
            held_bytes: 0,
            held_chunks: 0,
            evidence: RelayEvidence::default(),
        }
    }

    fn failure(self, error: PreOutputSseError, stream_aborted: bool) -> PreflightOutcome {
        PreflightOutcome::Failed {
            error,
            usage: self.evidence.observed_usage,
            stream_aborted,
        }
    }

    fn into_ready(
        self,
        upstream: UpstreamResponse,
        eof_close: Option<BoundaryClose>,
        reset_detail: Option<String>,
        stall_timeout: bool,
    ) -> PreflightReady {
        PreflightReady {
            upstream,
            boundary: self.boundary,
            held_frames: self.held_frames,
            evidence: self.evidence,
            eof_close,
            reset_detail,
            stall_timeout,
        }
    }

    fn flush_reset_tails(&mut self, frames: Vec<ObservedFrame>, coord: &mut TurnCoordinatorState) {
        for frame in frames {
            let _ = self.evidence.apply(coord, &frame, false);
            self.held_frames.push(frame.into());
        }
    }

    fn process_batch(
        &mut self,
        frames: Vec<ObservedFrame>,
        coord: &mut TurnCoordinatorState,
    ) -> Result<bool, PreOutputSseError> {
        let mut committed = false;
        for frame in frames {
            if !committed {
                self.held_bytes = self
                    .held_bytes
                    .saturating_add(frame.frame.block.len() + frame.frame.delimiter.len());
                self.held_chunks = self.held_chunks.saturating_add(1);
                if self.held_bytes > DEFAULT_MAX_SSE_FRAME_BYTES
                    || self.held_chunks > max_sse_frames_per_feed(DEFAULT_MAX_SSE_FRAME_BYTES)
                {
                    coord.seal_non_replayable();
                    committed = true;
                }
            }
            match self.evidence.apply(coord, &frame, !committed) {
                Ok(now) => committed |= now,
                Err(error) if self.final_target && error.is_bare => {
                    self.pending_error = Some(error)
                }
                Err(error) => return Err(error),
            }
            self.held_frames.push(frame.into());
        }
        Ok(committed)
    }
}

/// Buffers replay-safe pre-output SSE frames under `OutputCommitGate`.
/// Only explicit retryable pre-output control errors (`503 server_is_overloaded`
/// etc.) trigger failover. Post-200 transport resets / incomplete EOFs seal
/// non-replayable (since M1 forbids `retryOnReset`) and settle synthetically.
pub async fn preflight_sse_stream(
    mut upstream: UpstreamResponse,
    coord: &mut TurnCoordinatorState,
    cancel: &CancellationToken,
    idle_timeout: Duration,
    final_target: bool,
) -> PreflightOutcome {
    let mut acc = PreflightAcc::new();
    acc.final_target = final_target;
    let mut deadline = tokio::time::Instant::now() + idle_timeout;

    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                upstream._conn_guard.abort_now();
                return PreflightOutcome::Cancelled;
            }
            _ = tokio::time::sleep_until(deadline) => {
                if let Some(error) = acc.pending_error.take() {
                    return acc.failure(error, false);
                }
                // CR#7: Bound stalled preflight SSE stream; seal non-replayable (M1 forbids retryOnReset).
                coord.seal_non_replayable();
                upstream._conn_guard.abort_now();
                let (tail_frames, close) = acc.boundary.reset_observed();
                acc.flush_reset_tails(tail_frames, coord);
                return PreflightOutcome::Committed(acc.into_ready(
                    upstream,
                    Some(close),
                    None,
                    true,
                ));
            }
            frame = upstream.body.frame() => frame,
        };

        match next {
            None => {
                upstream.finish_stream(cancel).await;
                match acc.boundary.finish_observed() {
                    Ok((tail_frames, close)) => match acc.process_batch(tail_frames, coord) {
                        Err(error) => {
                            return acc.failure(error, false);
                        }
                        Ok(committed) => {
                            if !committed && let Some(error) = acc.pending_error.take() {
                                return acc.failure(error, false);
                            }
                            // P1-H5: Clean post-200 EOF without explicit retryable error must
                            // NOT replay to p2 when retryOnReset is disabled — seal & settle.
                            coord.seal_non_replayable();
                            return PreflightOutcome::Committed(acc.into_ready(
                                upstream,
                                Some(close),
                                None,
                                false,
                            ));
                        }
                    },
                    Err(err) => {
                        coord.seal_non_replayable();
                        upstream._conn_guard.abort_now();
                        let (_tail, close) = acc.boundary.reset_observed();
                        return PreflightOutcome::Committed(acc.into_ready(
                            upstream,
                            Some(close),
                            Some(err.to_string()),
                            false,
                        ));
                    }
                }
            }
            Some(Err(err)) => {
                // P1-H5: Post-200 TCP reset seals non-replayable (zero duplicate POST to p2).
                coord.seal_non_replayable();
                upstream._conn_guard.abort_now();
                let (tail_frames, close) = acc.boundary.reset_observed();
                if matches!(close, BoundaryClose::MidStreamReset { .. })
                    && let Some(error) = acc.pending_error.take()
                {
                    crate::diagnostics::emit(format!(
                        "Stream reset after pre-output failure: {err}"
                    ));
                    return acc.failure(error, true);
                }
                acc.flush_reset_tails(tail_frames, coord);
                return PreflightOutcome::Committed(acc.into_ready(
                    upstream,
                    Some(close),
                    Some(err.to_string()),
                    false,
                ));
            }
            Some(Ok(frame)) => {
                let Some(data) = frame.data_ref() else {
                    continue;
                };
                if data.is_empty() {
                    continue;
                }
                if acc.pending_error.is_none() {
                    deadline = tokio::time::Instant::now() + idle_timeout;
                }
                let frames = match acc.boundary.feed_observed(data) {
                    Ok(frames) => frames,
                    Err(err) => {
                        coord.seal_non_replayable();
                        upstream._conn_guard.abort_now();
                        let (_tail, close) = acc.boundary.reset_observed();
                        return PreflightOutcome::Committed(acc.into_ready(
                            upstream,
                            Some(close),
                            Some(err.to_string()),
                            false,
                        ));
                    }
                };

                match acc.process_batch(frames, coord) {
                    Err(error) => {
                        upstream.finish_stream(cancel).await;
                        return acc.failure(error, false);
                    }
                    Ok(true) => {
                        return PreflightOutcome::Committed(
                            acc.into_ready(upstream, None, None, false),
                        );
                    }
                    Ok(false) if acc.pending_error.is_some() => {
                        deadline = deadline.min(tokio::time::Instant::now() + FINAL_ERROR_GRACE);
                    }
                    Ok(false) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod named_frame_tests {
    use super::*;

    #[test]
    fn named_frame_without_data_seals_replay() {
        let mut acc = PreflightAcc::new();
        let mut coord = TurnCoordinatorState::new();
        let frames = acc.boundary.feed_observed(b"event: response.created\n\nevent: error\ndata: {\"type\":\"error\",\"code\":\"server_is_overloaded\"}\n\n").unwrap();
        assert!(acc.process_batch(frames, &mut coord).unwrap());
        assert!(!coord.can_replay());
        assert_eq!(
            &acc.held_frames[0].bytes[..],
            b"event: response.created\n\n"
        );
        assert_eq!(acc.held_frames.len(), 2);
    }

    #[test]
    fn comment_only_frame_does_not_seal_replay() {
        let mut acc = PreflightAcc::new();
        let mut coord = TurnCoordinatorState::new();
        let frames = acc.boundary.feed_observed(b": ping\n\n").unwrap();
        assert!(!acc.process_batch(frames, &mut coord).unwrap());
        assert!(coord.can_replay());
    }
    #[test]
    fn final_bare_error_can_yield_to_output_before_held_terminal_delivery() {
        let mut acc = PreflightAcc::new();
        acc.final_target = true;
        let mut coord = TurnCoordinatorState::new();
        let bare = b"event: error\r\ndata: {\"type\":\"error\",\"status\":503}\r\n\r\n";
        let frames = acc.boundary.feed_observed(bare).unwrap();
        assert!(!acc.process_batch(frames, &mut coord).unwrap());
        assert!(acc.evidence.retryable_pre_output_error);
        let later = b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\ndata: {\"type\":\"response.completed\",\"usage\":{\"total_tokens\":42}}";
        let frames = acc.boundary.feed_observed(later).unwrap();
        assert!(acc.process_batch(frames, &mut coord).unwrap());
        let (tail, _) = acc.boundary.finish_observed().unwrap();
        acc.flush_reset_tails(tail, &mut coord);
        assert!(!acc.evidence.retryable_pre_output_error);
        assert_eq!(acc.evidence.observed_usage.unwrap().total_tokens, 42);
        assert_eq!(
            acc.held_frames
                .iter()
                .map(|f| f.terminal)
                .collect::<Vec<_>>(),
            [false, false, true, false]
        );
        assert_eq!(acc.held_frames[0].bytes, bare.as_slice());
    }

    #[test]
    fn preflight_cap_commits_instead_of_replaying_pending_error() {
        let mut acc = PreflightAcc::new();
        acc.final_target = true;
        let mut coord = TurnCoordinatorState::new();
        let frames = acc
            .boundary
            .feed_observed(b"event: error\ndata: {\"type\":\"error\",\"status\":503}\n\n")
            .unwrap();
        assert!(!acc.process_batch(frames, &mut coord).unwrap());
        assert!(acc.pending_error.is_some());
        acc.held_bytes = DEFAULT_MAX_SSE_FRAME_BYTES;
        let frames = acc.boundary.feed_observed(b": ping\n\n").unwrap();
        assert!(acc.process_batch(frames, &mut coord).unwrap());
        assert!(!coord.can_replay());
    }
}

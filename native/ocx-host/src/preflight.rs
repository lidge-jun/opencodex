use std::time::Duration;

use bytes::Bytes;
use http_body_util::BodyExt;
use ocx_protocol::{
    BoundaryClose, CommitDecision, DEFAULT_MAX_SSE_FRAME_BYTES, SseDecoder, SseFrame, SseRecord,
    TerminalBoundary, TurnCoordinatorState, is_body_replay_veto, max_sse_frames_per_feed,
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::relay_settle::{json_is_replay_unsafe, observe_relayed_frame, parse_json_lenient};
use crate::sse_helpers::{
    BareErrorEvidence, PreOutputSseError, classify_pre_output_sse_error,
    extract_bare_error_evidence, extract_error_code_from_json, extract_error_status_from_json,
    extract_error_type_from_json, extract_incomplete_reason_from_json, extract_usage_from_json,
    frame_to_bytes, is_bare_error_event,
};
use crate::state::UsageTotals;
use crate::upstream_http::UpstreamResponse;

pub struct PreflightReady {
    pub upstream: UpstreamResponse,
    pub boundary: TerminalBoundary,
    pub decoder: SseDecoder,
    pub held_frames: Vec<Bytes>,
    pub observed_usage: Option<UsageTotals>,
    pub bare_error: Option<BareErrorEvidence>,
    pub terminal_error_type: Option<String>,
    pub terminal_error_code: Option<String>,
    pub terminal_error_status: Option<u16>,
    pub incomplete_reason: Option<String>,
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
    decoder: SseDecoder,
    held_frames: Vec<Bytes>,
    held_bytes: usize,
    held_chunks: usize,
    observed_usage: Option<UsageTotals>,
    bare_error: Option<BareErrorEvidence>,
    terminal_error_type: Option<String>,
    terminal_error_code: Option<String>,
    terminal_error_status: Option<u16>,
    incomplete_reason: Option<String>,
}

impl PreflightAcc {
    fn new() -> Self {
        Self {
            final_target: false,
            pending_error: None,
            boundary: TerminalBoundary::new(),
            decoder: SseDecoder::new(),
            held_frames: Vec::new(),
            held_bytes: 0,
            held_chunks: 0,
            observed_usage: None,
            bare_error: None,
            terminal_error_type: None,
            terminal_error_code: None,
            terminal_error_status: None,
            incomplete_reason: None,
        }
    }

    fn failure(self, error: PreOutputSseError, stream_aborted: bool) -> PreflightOutcome {
        PreflightOutcome::Failed {
            error,
            usage: self.observed_usage,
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
            decoder: self.decoder,
            held_frames: self.held_frames,
            observed_usage: self.observed_usage,
            bare_error: self.bare_error,
            terminal_error_type: self.terminal_error_type,
            terminal_error_code: self.terminal_error_code,
            terminal_error_status: self.terminal_error_status,
            incomplete_reason: self.incomplete_reason,
            eof_close,
            reset_detail,
            stall_timeout,
        }
    }

    fn flush_reset_tails(&mut self, tail_frames: Vec<SseFrame>, coord: &mut TurnCoordinatorState) {
        for f in tail_frames {
            let raw = frame_to_bytes(&f);
            if !f.continuation {
                observe_relayed_frame(
                    &mut self.decoder,
                    coord,
                    &mut self.observed_usage,
                    &mut self.bare_error,
                    &mut self.terminal_error_type,
                    &mut self.terminal_error_code,
                    &mut self.terminal_error_status,
                    &mut self.incomplete_reason,
                    &mut false,
                    &raw,
                );
            }
            self.held_frames.push(raw);
        }
    }

    fn process_batch(
        &mut self,
        frames: Vec<SseFrame>,
        coord: &mut TurnCoordinatorState,
    ) -> Result<bool, PreOutputSseError> {
        let max_bytes = DEFAULT_MAX_SSE_FRAME_BYTES;
        let max_chunks = max_sse_frames_per_feed(DEFAULT_MAX_SSE_FRAME_BYTES);
        let mut committed_now = false;

        for sse_frame in frames {
            let raw = frame_to_bytes(&sse_frame);
            if committed_now {
                if !sse_frame.continuation {
                    observe_relayed_frame(
                        &mut self.decoder,
                        coord,
                        &mut self.observed_usage,
                        &mut self.bare_error,
                        &mut self.terminal_error_type,
                        &mut self.terminal_error_code,
                        &mut self.terminal_error_status,
                        &mut self.incomplete_reason,
                        &mut false,
                        &raw,
                    );
                }
                self.held_frames.push(raw);
                continue;
            }

            // Enforce byte/chunk caps across ALL preflight frames, including
            // comment-only keepalives (`: ping\n\n`) that emit zero SSE events.
            self.held_bytes = self.held_bytes.saturating_add(raw.len());
            self.held_chunks = self.held_chunks.saturating_add(1);
            let over_cap = self.held_bytes > max_bytes || self.held_chunks > max_chunks;
            if over_cap {
                coord.seal_non_replayable();
                committed_now = true;
            }

            if sse_frame.continuation {
                self.held_frames.push(raw);
                continue;
            }

            // Combo preflight treats a named frame without data as ambiguous output,
            // although the shared SSE decoder correctly emits no event for it.
            let lines = sse_frame.block.split(|b| *b == b'\n' || *b == b'\r');
            let mut named = false;
            let mut has_data = false;
            for line in lines {
                let field = line.split(|b| *b == b':').next().unwrap_or_default();
                named |= field == b"event";
                has_data |= field == b"data";
            }
            if named && !has_data {
                coord.seal_non_replayable();
                committed_now = true;
                self.held_frames.push(raw);
                continue;
            }

            let Some(records) = crate::relay_settle::decode_frame(&mut self.decoder, coord, &raw)
            else {
                committed_now = true;
                self.held_frames.push(raw);
                continue;
            };

            for rec in records {
                let SseRecord::Event(ev) = rec else {
                    continue;
                };
                if ev.data.trim() == "[DONE]" {
                    continue;
                }
                let parsed = parse_json_lenient(&ev.data);
                let ev_type = parsed
                    .as_ref()
                    .and_then(|v| v.get("type"))
                    .and_then(Value::as_str);
                // CR-R2#4: Never let `event: error` override a conflicting typed Responses event.
                let is_bare_error = is_bare_error_event(ev.event.as_deref(), ev_type);

                if let Some(usage) = parsed.as_ref().and_then(extract_usage_from_json) {
                    self.observed_usage = Some(usage);
                }
                if is_bare_error {
                    let veto = is_body_replay_veto(&ev.data);
                    let replay_unsafe = parsed.as_ref().is_some_and(json_is_replay_unsafe);
                    if !veto
                        && !replay_unsafe
                        && !over_cap
                        && !coord.is_output_committed()
                        && coord.can_replay()
                        && let Some(pre_err) =
                            classify_pre_output_sse_error(ev.event.as_deref(), &ev.data)
                        && pre_err.retryable
                    {
                        if !self.final_target {
                            return Err(pre_err);
                        }
                        self.pending_error = Some(pre_err);
                        self.bare_error =
                            extract_bare_error_evidence(ev.event.as_deref(), &ev.data);
                        continue;
                    }
                    // Non-retryable or vetoed bare error: observe & commit without failover.
                    let _ = coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw.len());
                    if let Some(bare) = extract_bare_error_evidence(ev.event.as_deref(), &ev.data) {
                        self.bare_error = Some(bare);
                    }
                    committed_now = true;
                    continue;
                }

                // P1-H5: Always run `coord.observe_sse_event` BEFORE failover checks on
                // standard Responses events (including `response.failed`) so byte caps,
                // replay-unsafe flags, and body replay vetoes are enforced authoritatively.
                let decision = coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw.len());
                if !over_cap
                    && matches!(decision, CommitDecision::Hold)
                    && coord.can_replay()
                    && let Some(pre_err) =
                        classify_pre_output_sse_error(ev.event.as_deref(), &ev.data)
                    && pre_err.retryable
                {
                    return Err(pre_err);
                }

                if let Some(ref val) = parsed {
                    if ev_type == Some("response.incomplete") {
                        self.incomplete_reason = extract_incomplete_reason_from_json(val);
                        self.terminal_error_status = extract_error_status_from_json(val);
                        committed_now = true;
                    }
                    if ev_type == Some("response.failed") {
                        self.terminal_error_type = extract_error_type_from_json(val);
                        self.terminal_error_code = extract_error_code_from_json(val);
                        self.terminal_error_status = extract_error_status_from_json(val);
                        // Reaching here means we did not fail over (e.g. non-retryable or
                        // BodyVeto); commit immediately so lingering sockets never stall.
                        committed_now = true;
                    }
                }

                if !matches!(decision, CommitDecision::Hold) || !coord.can_replay() {
                    committed_now = true;
                }
            }

            self.held_frames.push(raw);
        }

        Ok(committed_now)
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
                let (tail_frames, close) = acc.boundary.on_mid_stream_reset();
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
            None => match acc.boundary.finish_eof() {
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
                    let (_tail, close) = acc.boundary.on_mid_stream_reset();
                    return PreflightOutcome::Committed(acc.into_ready(
                        upstream,
                        Some(close),
                        Some(err.to_string()),
                        false,
                    ));
                }
            },
            Some(Err(err)) => {
                // P1-H5: Post-200 TCP reset seals non-replayable (zero duplicate POST to p2).
                coord.seal_non_replayable();
                upstream._conn_guard.abort_now();
                let (tail_frames, close) = acc.boundary.on_mid_stream_reset();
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
                let frames = match acc.boundary.feed(data) {
                    Ok(frames) => frames,
                    Err(err) => {
                        coord.seal_non_replayable();
                        upstream._conn_guard.abort_now();
                        let (_tail, close) = acc.boundary.on_mid_stream_reset();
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
                        return acc.failure(error, false);
                    }
                    Ok(true) => {
                        return PreflightOutcome::Committed(
                            acc.into_ready(upstream, None, None, false),
                        );
                    }
                    Ok(false) if acc.pending_error.is_some() => {
                        if acc.boundary.done_seen()
                            && let Some(error) = acc.pending_error.take()
                        {
                            return acc.failure(error, false);
                        }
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
        let frames = acc.boundary.feed(b"event: response.created\n\nevent: error\ndata: {\"type\":\"error\",\"code\":\"server_is_overloaded\"}\n\n").unwrap();
        assert!(acc.process_batch(frames, &mut coord).unwrap());
        assert!(!coord.can_replay());
        assert_eq!(&acc.held_frames[0][..], b"event: response.created\n\n");
        assert_eq!(acc.held_frames.len(), 2);
    }

    #[test]
    fn comment_only_frame_does_not_seal_replay() {
        let mut acc = PreflightAcc::new();
        let mut coord = TurnCoordinatorState::new();
        let frames = acc.boundary.feed(b": ping\n\n").unwrap();
        assert!(!acc.process_batch(frames, &mut coord).unwrap());
        assert!(coord.can_replay());
    }
    #[test]
    fn preflight_cap_commits_instead_of_replaying_pending_error() {
        let mut acc = PreflightAcc::new();
        acc.final_target = true;
        let mut coord = TurnCoordinatorState::new();
        let frames = acc
            .boundary
            .feed(b"event: error\ndata: {\"type\":\"error\",\"status\":503}\n\n")
            .unwrap();
        assert!(!acc.process_batch(frames, &mut coord).unwrap());
        assert!(acc.pending_error.is_some());
        acc.held_bytes = DEFAULT_MAX_SSE_FRAME_BYTES;
        let frames = acc.boundary.feed(b": ping\n\n").unwrap();
        assert!(acc.process_batch(frames, &mut coord).unwrap());
        assert!(!coord.can_replay());
    }
}

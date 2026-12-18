use bytes::Bytes;
use http_body_util::BodyExt;
use ocx_protocol::{
    BoundaryClose, CommitDecision, DEFAULT_MAX_SSE_FRAME_BYTES, SseDecoder, SseFrame, SseRecord,
    TerminalBoundary, TurnCoordinatorState, is_body_replay_veto, max_sse_frames_per_feed,
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::relay::observe_relayed_frame;
use crate::sse_helpers::{
    BareErrorEvidence, classify_pre_output_sse_error, extract_bare_error_evidence,
    extract_error_code_from_json, extract_error_status_from_json, extract_error_type_from_json,
    extract_incomplete_reason_from_json, extract_usage_from_json, frame_to_bytes,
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
}

pub enum PreflightOutcome {
    RetryableFail {
        status: u16,
        code: Option<String>,
        stream_aborted: bool,
    },
    Committed(PreflightReady),
    Cancelled,
}

struct PreflightAcc {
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

    fn into_ready(self, upstream: UpstreamResponse, eof_close: Option<BoundaryClose>) -> PreflightReady {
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
        }
    }

    fn process_batch(
        &mut self,
        frames: Vec<SseFrame>,
        coord: &mut TurnCoordinatorState,
    ) -> Result<bool, (u16, Option<String>)> {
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
            if self.held_bytes > max_bytes || self.held_chunks > max_chunks {
                committed_now = true;
            }

            if sse_frame.continuation {
                self.held_frames.push(raw);
                continue;
            }

            let Ok(records) = self.decoder.feed(&raw) else {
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
                let veto = is_body_replay_veto(&ev.data);
                if let Some(pre_err) =
                    classify_pre_output_sse_error(ev.event.as_deref(), &ev.data)
                {
                    if !veto
                        && !coord.is_output_committed()
                        && coord.can_replay()
                        && pre_err.retryable
                    {
                        return Err((pre_err.status, pre_err.code));
                    }
                    committed_now = true;
                }
                if veto {
                    committed_now = true;
                }

                if let Some(bare) = extract_bare_error_evidence(ev.event.as_deref(), &ev.data) {
                    self.bare_error = Some(bare);
                }
                if let Ok(parsed) = serde_json::from_str::<Value>(&ev.data) {
                    if let Some(u) = extract_usage_from_json(&parsed) {
                        self.observed_usage = Some(u);
                    }
                    let ev_type = parsed.get("type").and_then(Value::as_str);
                    if ev_type == Some("response.incomplete") {
                        self.incomplete_reason = extract_incomplete_reason_from_json(&parsed);
                        self.terminal_error_status = extract_error_status_from_json(&parsed);
                        // A clean response.incomplete terminal (e.g. max_output_tokens)
                        // is a settled terminal response, not a pre-output failover trigger.
                        committed_now = true;
                    }
                    if ev_type == Some("response.failed") {
                        self.terminal_error_type = extract_error_type_from_json(&parsed);
                        self.terminal_error_code = extract_error_code_from_json(&parsed);
                        self.terminal_error_status = extract_error_status_from_json(&parsed);
                    }
                }

                let decision = coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw.len());
                if !matches!(decision, CommitDecision::Hold) {
                    committed_now = true;
                }
            }

            self.held_frames.push(raw);
        }

        Ok(committed_now)
    }
}

/// Buffers replay-safe pre-output SSE frames (e.g. `codex.rate_limits`,
/// `codex.response.metadata`, empty `response.created`) under `OutputCommitGate`.
/// On retryable pre-output failure, discards every held byte and header so the
/// next target can fail over cleanly with zero client leakage.
pub async fn preflight_sse_stream(
    mut upstream: UpstreamResponse,
    coord: &mut TurnCoordinatorState,
    cancel: &CancellationToken,
) -> PreflightOutcome {
    let mut acc = PreflightAcc::new();

    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                upstream._conn_guard.abort_now();
                return PreflightOutcome::Cancelled;
            }
            frame = upstream.body.frame() => frame,
        };

        match next {
            None => {
                let Ok((tail_frames, close)) = acc.boundary.finish_eof() else {
                    upstream._conn_guard.abort_now();
                    return PreflightOutcome::RetryableFail {
                        status: 502,
                        code: Some("sse_frame_error".to_owned()),
                        stream_aborted: true,
                    };
                };
                match acc.process_batch(tail_frames, coord) {
                    Err((status, code)) => {
                        upstream._conn_guard.abort_now();
                        return PreflightOutcome::RetryableFail {
                            status,
                            code,
                            stream_aborted: false,
                        };
                    }
                    Ok(committed_in_tail) => {
                        let has_terminal = matches!(close, BoundaryClose::Complete { .. });
                        if committed_in_tail || has_terminal || !coord.can_replay() {
                            return PreflightOutcome::Committed(acc.into_ready(upstream, Some(close)));
                        }
                        upstream._conn_guard.abort_now();
                        return PreflightOutcome::RetryableFail {
                            status: 502,
                            code: Some("adapter_eof".to_owned()),
                            stream_aborted: false,
                        };
                    }
                }
            }
            Some(Err(_)) => {
                upstream._conn_guard.abort_now();
                return PreflightOutcome::RetryableFail {
                    status: 502,
                    code: Some("upstream_reset".to_owned()),
                    stream_aborted: true,
                };
            }
            Some(Ok(frame)) => {
                let Some(data) = frame.data_ref() else {
                    continue;
                };
                if data.is_empty() {
                    continue;
                }
                let Ok(frames) = acc.boundary.feed(data) else {
                    upstream._conn_guard.abort_now();
                    return PreflightOutcome::RetryableFail {
                        status: 502,
                        code: Some("sse_frame_error".to_owned()),
                        stream_aborted: true,
                    };
                };

                match acc.process_batch(frames, coord) {
                    Err((status, code)) => {
                        upstream._conn_guard.abort_now();
                        return PreflightOutcome::RetryableFail {
                            status,
                            code,
                            stream_aborted: false,
                        };
                    }
                    Ok(true) => {
                        return PreflightOutcome::Committed(acc.into_ready(upstream, None));
                    }
                    Ok(false) => {}
                }
            }
        }
    }
}

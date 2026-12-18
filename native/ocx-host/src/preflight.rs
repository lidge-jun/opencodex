use bytes::Bytes;
use http_body_util::BodyExt;
use ocx_protocol::{
    CommitDecision, SseDecoder, SseRecord, TerminalBoundary, TurnCoordinatorState,
    is_body_replay_veto,
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::relay::observe_relayed_frame;
use crate::sse_helpers::{
    BareErrorEvidence, classify_pre_output_sse_error, extract_bare_error_evidence,
    extract_error_code_from_json, extract_error_status_from_json, extract_usage_from_json,
    frame_to_bytes,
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
    pub terminal_error_code: Option<String>,
    pub terminal_error_status: Option<u16>,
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

/// Buffers replay-safe pre-output SSE frames (e.g. `codex.rate_limits`,
/// `codex.response.metadata`, empty `response.created`) under `OutputCommitGate`.
/// On retryable pre-output failure, discards every held byte and header so the
/// next target can fail over cleanly with zero client leakage.
pub async fn preflight_sse_stream(
    mut upstream: UpstreamResponse,
    coord: &mut TurnCoordinatorState,
    cancel: &CancellationToken,
) -> PreflightOutcome {
    let mut boundary = TerminalBoundary::new();
    let mut decoder = SseDecoder::new();
    let mut held_frames: Vec<Bytes> = Vec::new();
    let mut observed_usage: Option<UsageTotals> = None;
    let mut bare_error: Option<BareErrorEvidence> = None;
    let mut terminal_error_code: Option<String> = None;
    let mut terminal_error_status: Option<u16> = None;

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
                upstream._conn_guard.abort_now();
                return PreflightOutcome::RetryableFail {
                    status: 502,
                    code: Some("adapter_eof".to_owned()),
                    stream_aborted: false,
                };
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
                let Ok(frames) = boundary.feed(data) else {
                    upstream._conn_guard.abort_now();
                    return PreflightOutcome::RetryableFail {
                        status: 502,
                        code: Some("sse_frame_error".to_owned()),
                        stream_aborted: true,
                    };
                };

                let mut committed_now = false;
                for sse_frame in frames {
                    let raw = frame_to_bytes(&sse_frame);
                    if committed_now {
                        if !sse_frame.continuation {
                            observe_relayed_frame(
                                &mut decoder,
                                coord,
                                &mut observed_usage,
                                &mut bare_error,
                                &mut terminal_error_code,
                                &mut terminal_error_status,
                                &raw,
                            );
                        }
                        held_frames.push(raw);
                        continue;
                    }

                    if sse_frame.continuation {
                        held_frames.push(raw);
                        continue;
                    }

                    let Ok(records) = decoder.feed(&raw) else {
                        committed_now = true;
                        held_frames.push(raw);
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
                                upstream._conn_guard.abort_now();
                                return PreflightOutcome::RetryableFail {
                                    status: pre_err.status,
                                    code: pre_err.code,
                                    stream_aborted: false,
                                };
                            }
                            committed_now = true;
                        }
                        if veto {
                            committed_now = true;
                        }

                        if let Some(bare) =
                            extract_bare_error_evidence(ev.event.as_deref(), &ev.data)
                        {
                            bare_error = Some(bare);
                        }
                        if let Ok(parsed) = serde_json::from_str::<Value>(&ev.data) {
                            if let Some(u) = extract_usage_from_json(&parsed) {
                                observed_usage = Some(u);
                            }
                            if parsed.get("type").and_then(Value::as_str) == Some("response.failed")
                            {
                                terminal_error_code = extract_error_code_from_json(&parsed);
                                terminal_error_status = extract_error_status_from_json(&parsed);
                            }
                        }

                        let decision =
                            coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw.len());
                        if matches!(decision, CommitDecision::Committed(_)) {
                            committed_now = true;
                        }
                    }

                    held_frames.push(raw);
                }

                if committed_now {
                    return PreflightOutcome::Committed(PreflightReady {
                        upstream,
                        boundary,
                        decoder,
                        held_frames,
                        observed_usage,
                        bare_error,
                        terminal_error_code,
                        terminal_error_status,
                    });
                }
            }
        }
    }
}

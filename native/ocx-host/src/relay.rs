use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use ocx_protocol::{BoundaryClose, SseDecoder, SseRecord, TerminalBoundary, TurnCoordinatorState};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::ResolvedTarget;
use crate::management::RespBody;
use crate::sse_helpers::{
    BareErrorEvidence, extract_bare_error_evidence, extract_error_code_from_json,
    extract_error_status_from_json, extract_error_type_from_json,
    extract_incomplete_reason_from_json, extract_usage_from_json, frame_to_bytes,
    status_for_terminal, synthetic_adapter_eof_sse, synthetic_bare_error_failed_sse,
    synthetic_upstream_reset_sse, terminal_kind_str,
};
use crate::state::{
    ActiveTurnGuard, AttemptLog, HostState, RequestLogEntry, UsageTotals, compute_spend,
    now_iso8601_utc,
};
use crate::upstream_http::UpstreamResponse;

/// Streaming response body whose Drop immediately cancels the linked upstream
/// relay task so client disconnects never leave orphaned upstream requests.
pub struct CancelOnDropBody {
    rx: mpsc::Receiver<Result<Frame<Bytes>, std::io::Error>>,
    cancel: CancellationToken,
}

impl CancelOnDropBody {
    pub fn into_resp_body(
        rx: mpsc::Receiver<Result<Frame<Bytes>, std::io::Error>>,
        cancel: CancellationToken,
    ) -> RespBody {
        BodyExt::boxed(Self { rx, cancel })
    }
}

impl Body for CancelOnDropBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        self.rx.poll_recv(cx)
    }
}

impl Drop for CancelOnDropBody {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

pub struct LiveRelayContext {
    pub state: Arc<HostState>,
    pub turn_guard: ActiveTurnGuard,
    pub request_id: String,
    pub requested_model: String,
    pub log_provider: String,
    pub log_model: String,
    pub prior_attempts: Vec<AttemptLog>,
    pub target: ResolvedTarget,
    pub attempt_ordinal: usize,
    pub attempt_start: Instant,
    pub coord: TurnCoordinatorState,
    pub boundary: TerminalBoundary,
    pub decoder: SseDecoder,
    pub held_frames: Vec<Bytes>,
    pub observed_usage: Option<UsageTotals>,
    pub bare_error: Option<BareErrorEvidence>,
    pub terminal_error_type: Option<String>,
    pub terminal_error_code: Option<String>,
    pub terminal_error_status: Option<u16>,
    pub incomplete_reason: Option<String>,
    pub preflight_eof_close: Option<BoundaryClose>,
    pub preflight_reset_detail: Option<String>,
    pub upstream: UpstreamResponse,
    pub cancel: CancellationToken,
    pub tx: mpsc::Sender<Result<Frame<Bytes>, std::io::Error>>,
}

pub async fn run_live_sse_relay(mut ctx: LiveRelayContext) {
    let mut cancelled = false;
    let mut terminal_sent_to_client = false;
    let mut read_error = false;
    let mut read_error_detail: Option<String> = None;

    for chunk in std::mem::take(&mut ctx.held_frames) {
        let is_term = is_responses_terminal_raw(&chunk);
        if send_chunk(&ctx.tx, &ctx.cancel, chunk).await {
            if is_term {
                terminal_sent_to_client = true;
            }
        } else {
            if terminal_sent_to_client {
                ctx.upstream._conn_guard.abort_now();
            } else {
                cancelled = true;
            }
            break;
        }
    }

    // P1-HOST-1: If a Responses terminal was already seen during preflight,
    // abort upstream immediately instead of waiting for upstream EOF.
    if !cancelled && ctx.boundary.terminal_seen().is_some() {
        ctx.upstream._conn_guard.abort_now();
    }

    if !cancelled
        && !terminal_sent_to_client
        && ctx.preflight_eof_close.is_none()
        && ctx.boundary.terminal_seen().is_none()
    {
        loop {
            let next_frame = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => {
                    cancelled = true;
                    break;
                }
                frame = ctx.upstream.body.frame() => frame,
            };

            match next_frame {
                None => break,
                Some(Err(err)) => {
                    read_error = true;
                    read_error_detail = Some(err.to_string());
                    break;
                }
                Some(Ok(frame)) => {
                    let Some(data) = frame.data_ref() else {
                        continue;
                    };
                    if data.is_empty() {
                        continue;
                    }
                    let framed = match ctx.boundary.feed(data) {
                        Ok(frames) => frames,
                        Err(err) => {
                            read_error = true;
                            read_error_detail = Some(err.to_string());
                            break;
                        }
                    };
                    for sse_frame in framed {
                        let raw = frame_to_bytes(&sse_frame);
                        let is_term = !sse_frame.continuation && is_responses_terminal_raw(&raw);
                        if !sse_frame.continuation {
                            observe_relayed_frame(
                                &mut ctx.decoder,
                                &mut ctx.coord,
                                &mut ctx.observed_usage,
                                &mut ctx.bare_error,
                                &mut ctx.terminal_error_type,
                                &mut ctx.terminal_error_code,
                                &mut ctx.terminal_error_status,
                                &mut ctx.incomplete_reason,
                                &raw,
                            );
                        }
                        if send_chunk(&ctx.tx, &ctx.cancel, raw).await {
                            if is_term {
                                terminal_sent_to_client = true;
                            }
                        } else {
                            // P1-H3: If client already received the terminal frame
                            // (e.g. response.completed) and closed before [DONE],
                            // preserve Complete settlement & usage instead of 499.
                            if terminal_sent_to_client {
                                ctx.upstream._conn_guard.abort_now();
                            } else {
                                cancelled = true;
                            }
                            break;
                        }
                    }
                    if cancelled || terminal_sent_to_client {
                        break;
                    }
                    // P1-HOST-1: As soon as a Responses terminal arrives, close
                    // upstream immediately so a lingering socket never stalls
                    // completion or gets misclassified as client_cancel.
                    if ctx.boundary.terminal_seen().is_some() {
                        ctx.upstream._conn_guard.abort_now();
                        break;
                    }
                }
            }
        }
    }

    if cancelled {
        // Explicitly abort and drop upstream connection right away.
        ctx.upstream._conn_guard.abort_now();
        drop(ctx.upstream);
        record_cancelled_relay(
            &ctx.state,
            ctx.request_id,
            ctx.requested_model,
            ctx.log_provider,
            ctx.log_model,
            ctx.prior_attempts,
            ctx.target,
            ctx.attempt_ordinal,
            ctx.attempt_start,
        );
        return;
    }

    let (status, terminal_status, terminal_source, error_code, stream_aborted) = if read_error {
        let (tail_frames, close) = ctx.boundary.on_mid_stream_reset();
        for f in tail_frames {
            let raw = frame_to_bytes(&f);
            // P1-H6: Observe flushed complete terminal frames on reset so usage & status are kept.
            if !f.continuation {
                observe_relayed_frame(
                    &mut ctx.decoder,
                    &mut ctx.coord,
                    &mut ctx.observed_usage,
                    &mut ctx.bare_error,
                    &mut ctx.terminal_error_type,
                    &mut ctx.terminal_error_code,
                    &mut ctx.terminal_error_status,
                    &mut ctx.incomplete_reason,
                    &raw,
                );
            }
            let _ = send_chunk(&ctx.tx, &ctx.cancel, raw).await;
        }
        match close {
            BoundaryClose::Complete { terminal, .. } => {
                let st = status_for_terminal(
                    terminal,
                    ctx.terminal_error_status,
                    ctx.terminal_error_type.as_deref(),
                    ctx.terminal_error_code.as_deref(),
                    ctx.incomplete_reason.as_deref(),
                );
                (
                    st,
                    Some(terminal_kind_str(terminal).to_owned()),
                    Some("upstream".to_owned()),
                    ctx.terminal_error_code.clone(),
                    false,
                )
            }
            BoundaryClose::MidStreamReset { .. } | BoundaryClose::IncompleteEof { .. } => {
                let include_done = !ctx.boundary.done_emitted();
                // P1-HOST-2: Preserve prior bare `event: error` verdict if TCP reset follows it.
                if let Some(bare) = ctx.bare_error.as_ref() {
                    let synth = synthetic_bare_error_failed_sse(bare, include_done);
                    let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                    (
                        bare.status,
                        Some("failed".to_owned()),
                        Some("synthetic".to_owned()),
                        Some(bare.code.clone()),
                        true,
                    )
                } else {
                    let synth =
                        synthetic_upstream_reset_sse(read_error_detail.as_deref(), include_done);
                    let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                    (
                        502,
                        Some("failed".to_owned()),
                        Some("synthetic".to_owned()),
                        Some("upstream_reset".to_owned()),
                        true,
                    )
                }
            }
        }
    } else if let Some(close) = ctx.preflight_eof_close {
        let reset_detail = ctx.preflight_reset_detail.clone();
        settle_eof_close(&mut ctx, close, reset_detail.as_deref()).await
    } else {
        match ctx.boundary.finish_eof() {
            Ok((tail_frames, close)) => {
                for f in tail_frames {
                    let raw = frame_to_bytes(&f);
                    if !f.continuation {
                        observe_relayed_frame(
                            &mut ctx.decoder,
                            &mut ctx.coord,
                            &mut ctx.observed_usage,
                            &mut ctx.bare_error,
                            &mut ctx.terminal_error_type,
                            &mut ctx.terminal_error_code,
                            &mut ctx.terminal_error_status,
                            &mut ctx.incomplete_reason,
                            &raw,
                        );
                    }
                    let _ = send_chunk(&ctx.tx, &ctx.cancel, raw).await;
                }
                settle_eof_close(&mut ctx, close, None).await
            }
            Err(err) => {
                let include_done = !ctx.boundary.done_emitted();
                if let Some(bare) = ctx.bare_error.as_ref() {
                    let synth = synthetic_bare_error_failed_sse(bare, include_done);
                    let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                    (
                        bare.status,
                        Some("failed".to_owned()),
                        Some("synthetic".to_owned()),
                        Some(bare.code.clone()),
                        true,
                    )
                } else {
                    let detail = err.to_string();
                    let synth = synthetic_upstream_reset_sse(Some(&detail), include_done);
                    let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                    (
                        502,
                        Some("failed".to_owned()),
                        Some("synthetic".to_owned()),
                        Some("upstream_reset".to_owned()),
                        true,
                    )
                }
            }
        }
    };

    let (usage_status, usage, total_tokens) = match ctx.observed_usage {
        Some(u) => {
            let total = u.total_tokens;
            ("reported".to_owned(), Some(u), Some(total))
        }
        None => ("unreported".to_owned(), None, None),
    };

    let mut attempts = ctx.prior_attempts;
    attempts.push(AttemptLog {
        ordinal: ctx.attempt_ordinal,
        provider: ctx.target.provider_id,
        model: ctx.target.model,
        adapter: ctx.target.provider.adapter,
        status,
        duration_ms: ctx.attempt_start.elapsed().as_millis() as u64,
        send_count: 1,
        usage_status: usage_status.clone(),
        usage: usage.clone(),
        total_tokens,
        stream_aborted,
        error_code: error_code.clone(),
        settled: true,
    });
    let spend = compute_spend(&attempts);
    ctx.state.record_request(RequestLogEntry {
        request_id: ctx.request_id.clone(),
        logical_request_id: ctx.request_id,
        timestamp: now_iso8601_utc(),
        provider: ctx.log_provider,
        model: ctx.log_model,
        requested_model: ctx.requested_model,
        status,
        terminal_status,
        close_reason: "terminal".to_owned(),
        error_code,
        terminal_source,
        usage_status,
        usage,
        total_tokens,
        attempts,
        spend,
    });
}

async fn settle_eof_close(
    ctx: &mut LiveRelayContext,
    close: BoundaryClose,
    reset_detail: Option<&str>,
) -> (u16, Option<String>, Option<String>, Option<String>, bool) {
    match close {
        BoundaryClose::Complete { terminal, .. } => {
            let st = status_for_terminal(
                terminal,
                ctx.terminal_error_status,
                ctx.terminal_error_type.as_deref(),
                ctx.terminal_error_code.as_deref(),
                ctx.incomplete_reason.as_deref(),
            );
            (
                st,
                Some(terminal_kind_str(terminal).to_owned()),
                Some("upstream".to_owned()),
                ctx.terminal_error_code.clone(),
                false,
            )
        }
        BoundaryClose::IncompleteEof { .. } => {
            let include_done = !ctx.boundary.done_emitted();
            if let Some(bare) = ctx.bare_error.as_ref() {
                let synth = synthetic_bare_error_failed_sse(bare, include_done);
                let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                (
                    bare.status,
                    Some("failed".to_owned()),
                    Some("synthetic".to_owned()),
                    Some(bare.code.clone()),
                    false,
                )
            } else {
                let synth = synthetic_adapter_eof_sse(include_done);
                let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                (
                    502,
                    Some("incomplete".to_owned()),
                    Some("synthetic".to_owned()),
                    Some("adapter_eof".to_owned()),
                    false,
                )
            }
        }
        BoundaryClose::MidStreamReset { .. } => {
            let include_done = !ctx.boundary.done_emitted();
            if let Some(bare) = ctx.bare_error.as_ref() {
                let synth = synthetic_bare_error_failed_sse(bare, include_done);
                let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                (
                    bare.status,
                    Some("failed".to_owned()),
                    Some("synthetic".to_owned()),
                    Some(bare.code.clone()),
                    true,
                )
            } else {
                let synth = synthetic_upstream_reset_sse(reset_detail, include_done);
                let _ = send_chunk(&ctx.tx, &ctx.cancel, synth).await;
                (
                    502,
                    Some("failed".to_owned()),
                    Some("synthetic".to_owned()),
                    Some("upstream_reset".to_owned()),
                    true,
                )
            }
        }
    }
}

fn is_responses_terminal_raw(raw: &[u8]) -> bool {
    let mut dec = SseDecoder::new();
    let Ok(records) = dec.feed(raw) else {
        return false;
    };
    for rec in records {
        if let SseRecord::Event(ev) = rec
            && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&ev.data)
            && matches!(
                parsed.get("type").and_then(|v| v.as_str()),
                Some("response.completed" | "response.failed" | "response.incomplete")
            )
        {
            return true;
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
pub fn observe_relayed_frame(
    decoder: &mut SseDecoder,
    coord: &mut TurnCoordinatorState,
    observed_usage: &mut Option<UsageTotals>,
    bare_error: &mut Option<BareErrorEvidence>,
    terminal_error_type: &mut Option<String>,
    terminal_error_code: &mut Option<String>,
    terminal_error_status: &mut Option<u16>,
    incomplete_reason: &mut Option<String>,
    raw_frame: &[u8],
) {
    let Ok(records) = decoder.feed(raw_frame) else {
        return;
    };
    for rec in records {
        let SseRecord::Event(ev) = rec else {
            continue;
        };
        if ev.data.trim() == "[DONE]" {
            continue;
        }
        let _ = coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw_frame.len());
        if let Some(bare) = extract_bare_error_evidence(ev.event.as_deref(), &ev.data) {
            *bare_error = Some(bare);
        }
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&ev.data) {
            if let Some(u) = extract_usage_from_json(&parsed) {
                *observed_usage = Some(u);
            }
            let ev_type = parsed.get("type").and_then(|v| v.as_str());
            if ev_type == Some("response.incomplete") {
                *incomplete_reason = extract_incomplete_reason_from_json(&parsed);
                if let Some(st) = extract_error_status_from_json(&parsed) {
                    *terminal_error_status = Some(st);
                }
            }
            if ev_type == Some("response.failed") {
                if let Some(ty) = extract_error_type_from_json(&parsed) {
                    *terminal_error_type = Some(ty);
                }
                if let Some(code) = extract_error_code_from_json(&parsed) {
                    *terminal_error_code = Some(code);
                }
                if let Some(st) = extract_error_status_from_json(&parsed) {
                    *terminal_error_status = Some(st);
                }
            }
        }
    }
}

async fn send_chunk(
    tx: &mpsc::Sender<Result<Frame<Bytes>, std::io::Error>>,
    cancel: &CancellationToken,
    bytes: Bytes,
) -> bool {
    if bytes.is_empty() {
        return true;
    }
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        res = tx.send(Ok(Frame::data(bytes))) => res.is_ok(),
    }
}

#[allow(clippy::too_many_arguments)]
fn record_cancelled_relay(
    state: &HostState,
    request_id: String,
    requested_model: String,
    log_provider: String,
    log_model: String,
    mut attempts: Vec<AttemptLog>,
    target: ResolvedTarget,
    attempt_ordinal: usize,
    attempt_start: Instant,
) {
    attempts.push(AttemptLog {
        ordinal: attempt_ordinal,
        provider: target.provider_id,
        model: target.model,
        adapter: target.provider.adapter,
        status: 499,
        duration_ms: attempt_start.elapsed().as_millis() as u64,
        send_count: 1,
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted: true,
        error_code: Some("client_cancel".to_owned()),
        settled: true,
    });
    let spend = compute_spend(&attempts);
    state.record_request(RequestLogEntry {
        request_id: request_id.clone(),
        logical_request_id: request_id,
        timestamp: now_iso8601_utc(),
        provider: log_provider,
        model: log_model,
        requested_model,
        status: 499,
        terminal_status: None,
        close_reason: "client_cancel".to_owned(),
        error_code: Some("client_cancel".to_owned()),
        terminal_source: None,
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        attempts,
        spend,
    });
}

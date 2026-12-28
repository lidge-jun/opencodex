use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, RETRY_AFTER};
use hyper::{Response, StatusCode};
use ocx_protocol::{BoundaryClose, SseDecoder, TerminalBoundary, TurnCoordinatorState};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::cool_relayed_target_after_failure;
use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::RespBody;
use crate::relay_settle::{
    Settlement, flush_tail_frames, is_responses_terminal_raw, observe_relayed_frame,
    record_cancelled_relay, record_terminal_relay, send_chunk, settle_eof_close,
    settle_synthetic_error,
};
use crate::sse_helpers::{BareErrorEvidence, frame_to_bytes};
use crate::state::{ActiveTurnGuard, AttemptLog, HostState, UsageTotals};
use crate::turn_guard::{
    HEADER_REQUEST_ID, forward_safe_upstream_headers, sse_cache_control_header,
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
    /// Canonical combo id when this relay serves a combo's target.
    pub combo_id: Option<String>,
    /// A relayed frame carried a retryable error before any committed output, and no
    /// semantic output has followed it.
    pub retryable_pre_output_error: bool,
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
    pub preflight_stall_timeout: bool,
    pub upstream: UpstreamResponse,
    pub cancel: CancellationToken,
    pub tx: mpsc::Sender<Result<Frame<Bytes>, std::io::Error>>,
}

#[allow(clippy::too_many_arguments)]
pub fn start_sse_response(
    state: Arc<HostState>,
    turn_guard: ActiveTurnGuard,
    request_id: String,
    plan: RoutePlan,
    prior_attempts: Vec<AttemptLog>,
    target: ResolvedTarget,
    attempt_ordinal: usize,
    attempt_start: Instant,
    coord: TurnCoordinatorState,
    boundary: TerminalBoundary,
    decoder: SseDecoder,
    held_frames: Vec<Bytes>,
    observed_usage: Option<UsageTotals>,
    bare_error: Option<BareErrorEvidence>,
    terminal_error_type: Option<String>,
    terminal_error_code: Option<String>,
    terminal_error_status: Option<u16>,
    incomplete_reason: Option<String>,
    preflight_eof_close: Option<BoundaryClose>,
    preflight_reset_detail: Option<String>,
    preflight_stall_timeout: bool,
    upstream: UpstreamResponse,
    cancel: CancellationToken,
) -> Response<RespBody> {
    let (tx, rx) = mpsc::channel(32);
    let body = CancelOnDropBody::into_resp_body(rx, cancel.clone());
    let req_id_header = request_id.clone();
    let winner_headers = upstream.headers.clone();

    let relay = run_live_sse_relay(LiveRelayContext {
        state,
        turn_guard,
        request_id,
        requested_model: plan.requested_model,
        log_provider: plan.log_provider,
        log_model: plan.log_model,
        combo_id: plan.combo_id,
        retryable_pre_output_error: false,
        prior_attempts,
        target,
        attempt_ordinal,
        attempt_start,
        coord,
        boundary,
        decoder,
        held_frames,
        observed_usage,
        bare_error,
        terminal_error_type,
        terminal_error_code,
        terminal_error_status,
        incomplete_reason,
        preflight_eof_close,
        preflight_reset_detail,
        preflight_stall_timeout,
        upstream,
        cancel,
        tx,
    });
    #[expect(
        clippy::disallowed_methods,
        reason = "ActiveTurnGuard tracks the relay until cancellation or completion"
    )]
    tokio::spawn(relay);

    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(CACHE_CONTROL, sse_cache_control_header(&winner_headers))
        .header(HEADER_REQUEST_ID, req_id_header)
        .body(body)
        .expect("valid sse response");
    forward_safe_upstream_headers(resp.headers_mut(), &winner_headers);
    resp
}

pub async fn run_live_sse_relay(mut ctx: LiveRelayContext) {
    let mut cancelled = false;
    let mut terminal_sent_to_client = false;
    let mut read_error = false;
    let mut stall_timeout = ctx.preflight_stall_timeout;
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
        let idle_timeout = ctx.state.sse_idle_timeout();
        let mut deadline = tokio::time::Instant::now() + idle_timeout;

        loop {
            let next_frame = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => {
                    cancelled = true;
                    break;
                }
                _ = tokio::time::sleep_until(deadline) => {
                    // CR#7: Bound stalled live SSE stream with synthetic 504 timeout.
                    ctx.upstream._conn_guard.abort_now();
                    read_error = true;
                    stall_timeout = true;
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
                                &mut ctx.retryable_pre_output_error,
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
                    if cancelled {
                        break;
                    }
                    // P1-HOST-1: As soon as a Responses terminal arrives, close
                    // upstream immediately so a lingering socket never stalls completion.
                    if terminal_sent_to_client || ctx.boundary.terminal_seen().is_some() {
                        ctx.upstream._conn_guard.abort_now();
                        break;
                    }
                    // Refresh idle deadline AFTER client send completes so slow-client
                    // backpressure cannot trigger a false 504 upstream stall timeout.
                    deadline = tokio::time::Instant::now() + idle_timeout;
                }
            }
        }
    }

    if cancelled {
        ctx.upstream._conn_guard.abort_now();
        record_cancelled_relay(ctx);
        return;
    }

    let settlement = if read_error {
        let (tail_frames, close) = ctx.boundary.on_mid_stream_reset();
        if !flush_tail_frames(&mut ctx, tail_frames, &mut terminal_sent_to_client).await {
            Settlement::Cancelled
        } else {
            settle_eof_close(
                &mut ctx,
                close,
                read_error_detail.as_deref(),
                stall_timeout,
                terminal_sent_to_client,
            )
            .await
        }
    } else if let Some(close) = ctx.preflight_eof_close {
        let reset_detail = ctx.preflight_reset_detail.clone();
        settle_eof_close(
            &mut ctx,
            close,
            reset_detail.as_deref(),
            stall_timeout,
            terminal_sent_to_client,
        )
        .await
    } else {
        match ctx.boundary.finish_eof() {
            Ok((tail_frames, close)) => {
                if !flush_tail_frames(&mut ctx, tail_frames, &mut terminal_sent_to_client).await {
                    Settlement::Cancelled
                } else {
                    settle_eof_close(&mut ctx, close, None, false, terminal_sent_to_client).await
                }
            }
            Err(err) => {
                let detail = err.to_string();
                settle_synthetic_error(&mut ctx, Some(&detail), false, terminal_sent_to_client)
                    .await
            }
        }
    };

    match settlement {
        Settlement::Cancelled => {
            ctx.upstream._conn_guard.abort_now();
            record_cancelled_relay(ctx);
        }
        Settlement::Terminal {
            status,
            terminal_status,
            terminal_source,
            error_code,
            stream_aborted,
        } => {
            cool_relayed_target_after_failure(
                &ctx.state,
                ctx.combo_id.as_deref(),
                &ctx.target,
                ctx.upstream.headers.get(RETRY_AFTER),
                terminal_status.as_deref(),
                ctx.retryable_pre_output_error,
                status,
            );
            record_terminal_relay(
                ctx,
                status,
                terminal_status,
                terminal_source,
                error_code,
                stream_aborted,
            );
        }
    }
}

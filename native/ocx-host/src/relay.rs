use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, RETRY_AFTER};
use hyper::{Response, StatusCode};
use ocx_protocol::{BoundaryClose, TerminalBoundary, TurnCoordinatorState};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::cool_relayed_target_after_failure;
use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::RespBody;
use crate::preflight::PreflightReady;
use crate::relay_settle::{
    RelayEvidence, Settlement, record_cancelled_relay, record_terminal_relay, relay_frames,
    send_chunk, settle_eof_close, settle_synthetic_error,
};
use crate::sse_helpers::HeldFrame;
use crate::state::{ActiveTurnGuard, AttemptLog, HostState};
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
    pub request_start: Instant,
    pub requested_model: String,
    pub log_provider: String,
    pub log_model: String,
    /// Canonical combo id when this relay serves a combo's target.
    pub combo_id: Option<String>,
    pub prior_attempts: Vec<AttemptLog>,
    pub target: ResolvedTarget,
    pub attempt_ordinal: usize,
    pub attempt_start: Instant,
    pub coord: TurnCoordinatorState,
    pub boundary: TerminalBoundary,
    pub held_frames: Vec<HeldFrame>,
    pub evidence: RelayEvidence,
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
    request_start: Instant,
    plan: RoutePlan,
    prior_attempts: Vec<AttemptLog>,
    target: ResolvedTarget,
    attempt_ordinal: usize,
    attempt_start: Instant,
    coord: TurnCoordinatorState,
    ready: PreflightReady,
    cancel: CancellationToken,
) -> Response<RespBody> {
    let PreflightReady {
        upstream,
        boundary,
        held_frames,
        evidence,
        eof_close: preflight_eof_close,
        reset_detail: preflight_reset_detail,
        stall_timeout: preflight_stall_timeout,
    } = ready;
    let (tx, rx) = mpsc::channel(32);
    let body = CancelOnDropBody::into_resp_body(rx, cancel.clone());
    let req_id_header = request_id.clone();
    let winner_headers = upstream.headers.clone();

    let relay = run_live_sse_relay(LiveRelayContext {
        state,
        turn_guard,
        request_id,
        request_start,
        requested_model: plan.requested_model,
        log_provider: plan.log_provider,
        log_model: plan.log_model,
        combo_id: plan.combo_id,
        prior_attempts,
        target,
        attempt_ordinal,
        attempt_start,
        coord,
        boundary,
        held_frames,
        evidence,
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
        let HeldFrame {
            bytes: chunk,
            terminal: is_term,
        } = chunk;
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
                    let framed = match ctx.boundary.feed_observed(data) {
                        Ok(frames) => frames,
                        Err(err) => {
                            read_error = true;
                            read_error_detail = Some(err.to_string());
                            break;
                        }
                    };
                    if !relay_frames(&mut ctx, framed, &mut terminal_sent_to_client).await {
                        cancelled = true;
                        break;
                    }
                    if ctx.boundary.terminal_seen().is_some() {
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

    if !read_error && ctx.preflight_eof_close.is_none() {
        ctx.upstream.finish_stream(&ctx.cancel).await;
    }
    let settlement = if read_error {
        let (tail_frames, close) = ctx.boundary.reset_observed();
        if !relay_frames(&mut ctx, tail_frames, &mut terminal_sent_to_client).await {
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
        match ctx.boundary.finish_observed() {
            Ok((tail_frames, close)) => {
                if !relay_frames(&mut ctx, tail_frames, &mut terminal_sent_to_client).await {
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
                ctx.evidence.retryable_pre_output_error,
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

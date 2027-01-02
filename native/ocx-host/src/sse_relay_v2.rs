//! Byte-counted 8 MiB SSE backpressure relay, disjoint dual clocks (upstream
//! stall vs slow-client write), bounded post-cancel usage drain (15s / 32 MiB),
//! passthrough header hygiene, bare SSE error parity, and panic-safe settlement.

use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use ocx_protocol::{BoundaryClose, ObservedFrame, SealReason, TerminalKind};
use serde_json::json;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::sse_helpers::{
    BareErrorEvidence, HeldFrame, extract_bare_error_evidence, status_for_terminal,
    synthetic_adapter_eof_sse, synthetic_bare_error_failed_sse, synthetic_stall_timeout_sse,
    synthetic_upstream_reset_sse, terminal_kind_str,
};
use crate::turn_budget::{TurnBudgetOrchestrator, TurnSettlement};
use crate::turn_lifecycle::TurnPermit;

mod policy;
mod queue;

pub use policy::{
    BareSseErrorVerdict, DEFAULT_UPSTREAM_STALL_TIMEOUT, classify_bare_sse_error,
    frame_resets_stall_clock, is_adapter_heartbeat_block, is_local_upstream,
    resolve_upstream_stall_timeout, sanitize_passthrough_headers,
};
pub use queue::{
    ByteQueueRx, ByteQueueTx, ChannelUpstreamStream, DEFAULT_BACKPRESSURE_CAP_BYTES, NextChunk,
    SendOutcome, UpstreamByteStream, byte_bounded_channel, next_upstream_chunk,
};

pub const DEFAULT_SLOW_CLIENT_TIMEOUT: Duration = Duration::from_secs(60);
pub const POST_CANCEL_DRAIN_TIMEOUT: Duration = Duration::from_secs(15);
pub const POST_CANCEL_DRAIN_MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayConfig {
    pub backpressure_cap_bytes: usize,
    pub configured_stall_timeout: Option<Duration>,
    pub upstream_url: Option<String>,
    pub slow_client_timeout: Option<Duration>,
    pub post_cancel_drain_timeout: Duration,
    pub post_cancel_drain_max_bytes: usize,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            backpressure_cap_bytes: DEFAULT_BACKPRESSURE_CAP_BYTES,
            configured_stall_timeout: None,
            upstream_url: None,
            slow_client_timeout: Some(DEFAULT_SLOW_CLIENT_TIMEOUT),
            post_cancel_drain_timeout: POST_CANCEL_DRAIN_TIMEOUT,
            post_cancel_drain_max_bytes: POST_CANCEL_DRAIN_MAX_BYTES,
        }
    }
}

impl RelayConfig {
    pub fn effective_stall_timeout(&self) -> Option<Duration> {
        resolve_upstream_stall_timeout(self.configured_stall_timeout, self.upstream_url.as_deref())
    }
}

#[derive(Default)]
struct RelayEvidenceState {
    bare_error: Option<BareErrorEvidence>,
    terminal_error_type: Option<String>,
    terminal_error_code: Option<String>,
    terminal_error_status: Option<u16>,
    incomplete_reason: Option<String>,
}

impl RelayEvidenceState {
    fn observe(&mut self, frame: &ObservedFrame) {
        if self.bare_error.is_none()
            && let Some(data) = policy::extract_sse_data(&frame.frame.block)
            && let Some(verdict) = classify_bare_sse_error(&data)
        {
            self.bare_error = Some(BareErrorEvidence {
                status: verdict.status,
                error_type: verdict
                    .error_type
                    .unwrap_or_else(|| "server_error".to_owned()),
                code: verdict.code.unwrap_or_else(|| "upstream_error".to_owned()),
                message: verdict.message,
            });
            return;
        }
        let Some(event) = &frame.event else {
            return;
        };
        let Some(err) = event.error.as_deref() else {
            return;
        };
        if let Some(bare) = extract_bare_error_evidence(err) {
            if self.bare_error.is_none() {
                self.bare_error = Some(bare);
            }
        } else {
            self.terminal_error_status = err.status;
            if frame.terminal == Some(TerminalKind::Incomplete) {
                self.incomplete_reason.clone_from(&err.incomplete_reason);
            } else {
                self.terminal_error_type.clone_from(&err.error_type);
                self.terminal_error_code.clone_from(&err.code);
            }
        }
    }

    fn terminal_http_status(&self, kind: TerminalKind) -> u16 {
        status_for_terminal(
            kind,
            self.terminal_error_status,
            self.terminal_error_type.as_deref(),
            self.terminal_error_code.as_deref(),
            self.incomplete_reason.as_deref(),
        )
    }
}

/// Panic- and drop-safe RAII settlement guard guaranteeing exactly 1 settlement,
/// 1 usage sink invocation, 1 `TurnPermit` release, and a synthetic failure tail on unwind.
pub struct RelaySettlementGuard<F>
where
    F: FnOnce(TurnSettlement) + Send,
{
    permit: Option<TurnPermit>,
    orchestrator: TurnBudgetOrchestrator,
    tx: ByteQueueTx,
    on_settle: Option<F>,
    terminal_delivered: bool,
}

impl<F> RelaySettlementGuard<F>
where
    F: FnOnce(TurnSettlement) + Send,
{
    pub fn new(
        permit: TurnPermit,
        orchestrator: TurnBudgetOrchestrator,
        tx: ByteQueueTx,
        on_settle: F,
    ) -> Self {
        Self {
            permit: Some(permit),
            orchestrator,
            tx,
            on_settle: Some(on_settle),
            terminal_delivered: false,
        }
    }

    pub fn orchestrator_mut(&mut self) -> &mut TurnBudgetOrchestrator {
        &mut self.orchestrator
    }

    pub fn mark_terminal_delivered(&mut self) {
        self.terminal_delivered = true;
    }

    pub fn finish(
        mut self,
        status: u16,
        terminal_status: Option<String>,
        close_reason: &str,
        error_code: Option<String>,
        salvaged_after_cancel: bool,
    ) -> TurnSettlement {
        self.orchestrator.record_attempt_settled();
        let settlement = self
            .orchestrator
            .settle_once(
                status,
                terminal_status,
                close_reason,
                error_code,
                salvaged_after_cancel,
            )
            .expect("guard settles exactly once");
        if let Some(cb) = self.on_settle.take() {
            cb(settlement.clone());
        }
        if let Some(permit) = self.permit.take() {
            permit.release();
        }
        settlement
    }
}

impl<F> Drop for RelaySettlementGuard<F>
where
    F: FnOnce(TurnSettlement) + Send,
{
    fn drop(&mut self) {
        if self.orchestrator.is_settled() {
            if let Some(permit) = self.permit.take() {
                permit.release();
            }
            return;
        }
        if !self.terminal_delivered && !self.tx.is_client_gone() {
            let include_done = !self.orchestrator.boundary().done_emitted();
            let _ = self
                .tx
                .try_send_emergency(synthetic_internal_panic_sse(include_done));
        }
        self.orchestrator.seal_turn(SealReason::NonReplayable);
        if let Some(settlement) = self.orchestrator.settle_once(
            500,
            Some("failed".to_owned()),
            "relay_panic_or_drop",
            Some("internal_relay_error".to_owned()),
            false,
        ) && let Some(cb) = self.on_settle.take()
        {
            cb(settlement);
        }
        if let Some(permit) = self.permit.take() {
            permit.release();
        }
    }
}

fn synthetic_internal_panic_sse(include_done: bool) -> Bytes {
    let payload = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": "proxy_error",
                "code": "internal_relay_error",
                "message": "Proxy stream terminated unexpectedly"
            },
            "last_error": {
                "type": "proxy_error",
                "code": "internal_relay_error",
                "message": "Proxy stream terminated unexpectedly"
            }
        }
    });
    let mut out = format!("event: response.failed\ndata: {payload}\n\n");
    if include_done {
        out.push_str("data: [DONE]\n\n");
    }
    Bytes::from(out)
}

struct AbortOnDropUpstream<S: UpstreamByteStream> {
    inner: S,
    aborted: bool,
}

impl<S: UpstreamByteStream> AbortOnDropUpstream<S> {
    fn new(inner: S) -> Self {
        Self {
            inner,
            aborted: false,
        }
    }

    fn abort_now(&mut self) {
        if !self.aborted {
            self.aborted = true;
            self.inner.abort_upstream();
        }
    }
}

impl<S: UpstreamByteStream> Drop for AbortOnDropUpstream<S> {
    fn drop(&mut self) {
        self.abort_now();
    }
}

impl<S: UpstreamByteStream> UpstreamByteStream for AbortOnDropUpstream<S> {
    fn poll_next_chunk(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Bytes, String>>> {
        Pin::new(&mut self.inner).poll_next_chunk(cx)
    }

    fn abort_upstream(&mut self) {
        self.abort_now();
    }
}

enum StreamLoopExit {
    Eof,
    TerminalReached,
    UpstreamStallTimeout,
    UpstreamReadError(String),
    ClientDisconnected,
    SlowClientTimeout,
    HardShutdown,
}

/// Drive the Phase 14c byte-counted SSE relay with disjoint dual clocks,
/// bounded post-cancel usage salvage drain (15s / 32 MiB), and panic-safe
/// exactly-once settlement + RAII permit release.
pub async fn drive_sse_relay<S, F>(
    upstream: S,
    tx: ByteQueueTx,
    permit: TurnPermit,
    mut orchestrator: TurnBudgetOrchestrator,
    config: RelayConfig,
    hard_shutdown: CancellationToken,
    on_settle: F,
) -> TurnSettlement
where
    S: UpstreamByteStream,
    F: FnOnce(TurnSettlement) + Send,
{
    let mut upstream = AbortOnDropUpstream::new(upstream);
    orchestrator.seal_turn(SealReason::CommittedOutput);
    let mut guard = RelaySettlementGuard::new(permit, orchestrator, tx.clone(), on_settle);
    let mut evidence = RelayEvidenceState::default();
    let stall_budget = config.effective_stall_timeout();
    let mut stall_remaining = stall_budget;
    let client_gone = tx.client_gone_token();

    let exit = loop {
        if guard.orchestrator.boundary().terminal_seen().is_some() {
            break StreamLoopExit::TerminalReached;
        }
        let wait_start = Instant::now();
        let next = match stall_remaining {
            Some(rem) => {
                let stall_sleep = tokio::time::sleep(rem);
                tokio::pin!(stall_sleep);
                tokio::select! {
                    biased;
                    _ = hard_shutdown.cancelled() => break StreamLoopExit::HardShutdown,
                    _ = client_gone.cancelled() => break StreamLoopExit::ClientDisconnected,
                    chunk = next_upstream_chunk(&mut upstream) => chunk,
                    _ = &mut stall_sleep => break StreamLoopExit::UpstreamStallTimeout,
                }
            }
            None => {
                tokio::select! {
                    biased;
                    _ = hard_shutdown.cancelled() => break StreamLoopExit::HardShutdown,
                    _ = client_gone.cancelled() => break StreamLoopExit::ClientDisconnected,
                    chunk = next_upstream_chunk(&mut upstream) => chunk,
                }
            }
        };

        if let Some(rem) = stall_remaining.as_mut() {
            *rem = rem.saturating_sub(wait_start.elapsed());
        }

        let chunk = match next {
            None => break StreamLoopExit::Eof,
            Some(Err(err)) => break StreamLoopExit::UpstreamReadError(err),
            Some(Ok(bytes)) if bytes.is_empty() => continue,
            Some(Ok(bytes)) => bytes,
        };

        let frames = match guard.orchestrator.feed_sse_chunk(&chunk) {
            Ok(frames) => frames,
            Err(err) => break StreamLoopExit::UpstreamReadError(err.to_string()),
        };

        // Observe liveness and terminal evidence across ALL frames in this chunk before
        // sending so a mid-chunk client disconnect never drops trailing terminal metadata.
        let mut saw_liveness = false;
        for frame in &frames {
            if frame_resets_stall_clock(frame) {
                saw_liveness = true;
            }
            evidence.observe(frame);
        }

        let mut send_exit: Option<StreamLoopExit> = None;
        for frame in frames {
            let HeldFrame { bytes, terminal } = frame.into();
            match tx
                .send_chunk(bytes, config.slow_client_timeout, &hard_shutdown)
                .await
            {
                SendOutcome::Sent => {
                    if terminal {
                        guard.mark_terminal_delivered();
                    }
                }
                SendOutcome::ClientDisconnected => {
                    send_exit = Some(StreamLoopExit::ClientDisconnected);
                    break;
                }
                SendOutcome::SlowClientTimeout => {
                    send_exit = Some(StreamLoopExit::SlowClientTimeout);
                    break;
                }
                SendOutcome::HardShutdown => {
                    send_exit = Some(StreamLoopExit::HardShutdown);
                    break;
                }
            }
        }
        if let Some(reason) = send_exit {
            break reason;
        }
        if saw_liveness {
            stall_remaining = stall_budget;
        } else if stall_remaining.is_some_and(|r| r.is_zero()) {
            break StreamLoopExit::UpstreamStallTimeout;
        }
    };

    settle_relay_exit(
        exit,
        &mut upstream,
        &tx,
        guard,
        &mut evidence,
        &config,
        &hard_shutdown,
    )
    .await
}

async fn flush_tail_frames<F>(
    frames: Vec<ObservedFrame>,
    tx: &ByteQueueTx,
    guard: &mut RelaySettlementGuard<F>,
    evidence: &mut RelayEvidenceState,
    config: &RelayConfig,
    hard_shutdown: &CancellationToken,
) where
    F: FnOnce(TurnSettlement) + Send,
{
    for frame in &frames {
        evidence.observe(frame);
    }
    for frame in frames {
        let HeldFrame { bytes, terminal } = frame.into();
        if tx
            .send_chunk(bytes, config.slow_client_timeout, hard_shutdown)
            .await
            == SendOutcome::Sent
            && terminal
        {
            guard.mark_terminal_delivered();
        }
    }
}

async fn settle_relay_exit<S, F>(
    exit: StreamLoopExit,
    upstream: &mut S,
    tx: &ByteQueueTx,
    mut guard: RelaySettlementGuard<F>,
    evidence: &mut RelayEvidenceState,
    config: &RelayConfig,
    hard_shutdown: &CancellationToken,
) -> TurnSettlement
where
    S: UpstreamByteStream,
    F: FnOnce(TurnSettlement) + Send,
{
    match exit {
        StreamLoopExit::HardShutdown => {
            upstream.abort_upstream();
            guard.finish(
                503,
                None,
                "server_shutdown",
                Some("server_shutdown".into()),
                false,
            )
        }
        StreamLoopExit::SlowClientTimeout => {
            upstream.abort_upstream();
            guard.finish(
                499,
                None,
                "slow_client_timeout",
                Some("slow_client_timeout".into()),
                false,
            )
        }
        StreamLoopExit::ClientDisconnected => {
            post_cancel_drain_and_settle(upstream, guard, evidence, config, hard_shutdown).await
        }
        StreamLoopExit::UpstreamStallTimeout => {
            upstream.abort_upstream();
            let tail = synthetic_stall_timeout_sse(!guard.orchestrator.boundary().done_emitted());
            let _ = tx
                .send_chunk(tail, config.slow_client_timeout, hard_shutdown)
                .await;
            guard.mark_terminal_delivered();
            guard.finish(
                504,
                Some("failed".into()),
                "upstream_stall_timeout",
                Some("upstream_stall_timeout".into()),
                false,
            )
        }
        StreamLoopExit::UpstreamReadError(detail) => {
            upstream.abort_upstream();
            let (tail_frames, close) = guard.orchestrator.reset_sse_stream();
            flush_tail_frames(tail_frames, tx, &mut guard, evidence, config, hard_shutdown).await;
            settle_boundary_close(
                close,
                Some(&detail),
                tx,
                guard,
                evidence,
                config,
                hard_shutdown,
            )
            .await
        }
        StreamLoopExit::TerminalReached | StreamLoopExit::Eof => {
            match guard.orchestrator.finish_sse_eof() {
                Ok((tail_frames, close)) => {
                    flush_tail_frames(tail_frames, tx, &mut guard, evidence, config, hard_shutdown)
                        .await;
                    settle_boundary_close(close, None, tx, guard, evidence, config, hard_shutdown)
                        .await
                }
                Err(err) => {
                    upstream.abort_upstream();
                    let detail = err.to_string();
                    let tail = synthetic_upstream_reset_sse(
                        Some(&detail),
                        !guard.orchestrator.boundary().done_emitted(),
                    );
                    let _ = tx
                        .send_chunk(tail, config.slow_client_timeout, hard_shutdown)
                        .await;
                    guard.mark_terminal_delivered();
                    guard.finish(
                        502,
                        Some("failed".into()),
                        "upstream_reset",
                        Some("upstream_reset".into()),
                        false,
                    )
                }
            }
        }
    }
}

async fn settle_boundary_close<F>(
    close: BoundaryClose,
    reset_detail: Option<&str>,
    tx: &ByteQueueTx,
    mut guard: RelaySettlementGuard<F>,
    evidence: &RelayEvidenceState,
    config: &RelayConfig,
    hard_shutdown: &CancellationToken,
) -> TurnSettlement
where
    F: FnOnce(TurnSettlement) + Send,
{
    match close {
        BoundaryClose::Complete { terminal, .. } => {
            let status = evidence.terminal_http_status(terminal);
            guard.mark_terminal_delivered();
            guard.finish(
                status,
                Some(terminal_kind_str(terminal).into()),
                "terminal",
                evidence.terminal_error_code.clone(),
                false,
            )
        }
        BoundaryClose::IncompleteEof { .. } | BoundaryClose::MidStreamReset { .. } => {
            let is_eof = matches!(close, BoundaryClose::IncompleteEof { .. });
            let include_done = !guard.orchestrator.boundary().done_emitted();
            if let Some(bare) = &evidence.bare_error {
                let tail = synthetic_bare_error_failed_sse(bare, include_done);
                let _ = tx
                    .send_chunk(tail, config.slow_client_timeout, hard_shutdown)
                    .await;
                guard.mark_terminal_delivered();
                let reason = if is_eof {
                    "incomplete_eof"
                } else {
                    "upstream_reset"
                };
                return guard.finish(
                    bare.status,
                    Some("failed".into()),
                    reason,
                    Some(bare.code.clone()),
                    false,
                );
            }
            if is_eof {
                let tail = synthetic_adapter_eof_sse(include_done);
                let _ = tx
                    .send_chunk(tail, config.slow_client_timeout, hard_shutdown)
                    .await;
                guard.mark_terminal_delivered();
                guard.finish(
                    502,
                    Some("incomplete".into()),
                    "adapter_eof",
                    Some("adapter_eof".into()),
                    false,
                )
            } else {
                let tail = synthetic_upstream_reset_sse(reset_detail, include_done);
                let _ = tx
                    .send_chunk(tail, config.slow_client_timeout, hard_shutdown)
                    .await;
                guard.mark_terminal_delivered();
                guard.finish(
                    502,
                    Some("failed".into()),
                    "upstream_reset",
                    Some("upstream_reset".into()),
                    false,
                )
            }
        }
    }
}

async fn post_cancel_drain_and_settle<S, F>(
    upstream: &mut S,
    mut guard: RelaySettlementGuard<F>,
    evidence: &mut RelayEvidenceState,
    config: &RelayConfig,
    hard_shutdown: &CancellationToken,
) -> TurnSettlement
where
    S: UpstreamByteStream,
    F: FnOnce(TurnSettlement) + Send,
{
    let drain_deadline = Instant::now() + config.post_cancel_drain_timeout;
    let max_bytes = config.post_cancel_drain_max_bytes;
    let mut drained_bytes = 0usize;

    if !config.post_cancel_drain_timeout.is_zero() && max_bytes > 0 {
        while guard.orchestrator.boundary().terminal_seen().is_none() && drained_bytes < max_bytes {
            let sleep = tokio::time::sleep_until(drain_deadline);
            tokio::pin!(sleep);
            let next = tokio::select! {
                biased;
                _ = hard_shutdown.cancelled() => break,
                _ = &mut sleep => break,
                chunk = next_upstream_chunk(upstream) => chunk,
            };
            match next {
                None => {
                    if let Ok((tail, _)) = guard.orchestrator.finish_sse_eof() {
                        for frame in &tail {
                            evidence.observe(frame);
                        }
                    }
                    break;
                }
                Some(Err(_)) => {
                    let (tail, _) = guard.orchestrator.reset_sse_stream();
                    for frame in &tail {
                        evidence.observe(frame);
                    }
                    break;
                }
                Some(Ok(chunk)) => {
                    let remaining = max_bytes.saturating_sub(drained_bytes);
                    let take = chunk.len().min(remaining);
                    drained_bytes = drained_bytes.saturating_add(take);
                    if let Ok(frames) = guard.orchestrator.feed_sse_chunk(&chunk[..take]) {
                        for frame in &frames {
                            evidence.observe(frame);
                        }
                    } else {
                        break;
                    }
                    if chunk.len() > remaining {
                        break;
                    }
                }
            }
        }
    }

    upstream.abort_upstream();

    if let Some(terminal) = guard.orchestrator.boundary().terminal_seen() {
        let status = evidence.terminal_http_status(terminal);
        guard.finish(
            status,
            Some(terminal_kind_str(terminal).into()),
            "client_cancel_salvaged",
            evidence.terminal_error_code.clone(),
            true,
        )
    } else {
        guard.finish(
            499,
            None,
            "client_cancel",
            Some("client_cancel".into()),
            false,
        )
    }
}

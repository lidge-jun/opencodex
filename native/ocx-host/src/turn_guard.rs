use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use hyper::{Response, StatusCode};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::{RespBody, full_bytes_body};
use crate::state::{
    ActiveTurnGuard, AttemptLog, HostState, RequestLogEntry, UsageTotals, compute_spend,
    now_iso8601_utc,
};

pub const HEADER_REQUEST_ID: &str = "x-opencodex-request-id";

pub struct InFlightAttempt {
    pub ordinal: usize,
    pub target: ResolvedTarget,
    pub started_at: Instant,
}

/// Ensures that if Hyper cancels the handler future before a Response is
/// returned (e.g. client disconnects during connect/preflight), upstream is
/// cancelled, exactly 1 `499 / client_cancel` log row is written, and
/// `activeTurnCount` decrements via `ActiveTurnGuard`.
pub struct PreResponseGuard {
    state: Arc<HostState>,
    turn_guard: Option<ActiveTurnGuard>,
    cancel: CancellationToken,
    request_id: String,
    log_provider: String,
    log_model: String,
    pub attempts: Vec<AttemptLog>,
    pub in_flight: Option<InFlightAttempt>,
    disarmed: bool,
}

impl PreResponseGuard {
    pub fn new(
        state: Arc<HostState>,
        turn_guard: ActiveTurnGuard,
        cancel: CancellationToken,
        request_id: String,
        log_provider: String,
        log_model: String,
    ) -> Self {
        Self {
            state,
            turn_guard: Some(turn_guard),
            cancel,
            request_id,
            log_provider,
            log_model,
            attempts: Vec::new(),
            in_flight: None,
            disarmed: false,
        }
    }

    pub fn disarm(&mut self) -> (ActiveTurnGuard, Vec<AttemptLog>) {
        self.disarmed = true;
        self.in_flight = None;
        let guard = self.turn_guard.take().expect("turn guard present");
        let attempts = std::mem::take(&mut self.attempts);
        (guard, attempts)
    }
}

impl Drop for PreResponseGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.cancel.cancel();
        if let Some(inflight) = self.in_flight.take() {
            self.attempts.push(AttemptLog {
                ordinal: inflight.ordinal,
                provider: inflight.target.provider_id,
                model: inflight.target.model,
                adapter: inflight.target.provider.adapter,
                status: 499,
                duration_ms: inflight.started_at.elapsed().as_millis() as u64,
                send_count: 1,
                usage_status: "unreported".to_owned(),
                usage: UsageTotals::default(),
                total_tokens: 0,
                stream_aborted: true,
                error_code: Some("client_cancel".to_owned()),
                settled: false,
            });
        }
        let spend = compute_spend(&self.attempts);
        self.state.record_request(RequestLogEntry {
            request_id: self.request_id.clone(),
            logical_request_id: self.request_id.clone(),
            timestamp: now_iso8601_utc(),
            provider: self.log_provider.clone(),
            model: self.log_model.clone(),
            status: 499,
            terminal_status: None,
            close_reason: "client_cancel".to_owned(),
            error_code: Some("client_cancel".to_owned()),
            terminal_source: None,
            usage_status: "unreported".to_owned(),
            usage: UsageTotals::default(),
            total_tokens: 0,
            attempts: std::mem::take(&mut self.attempts),
            spend,
        });
    }
}

pub fn build_passthrough_response(
    status: StatusCode,
    content_type: &str,
    request_id: &str,
    body: Bytes,
) -> Response<RespBody> {
    let mut resp = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type)
        .header(CACHE_CONTROL, "no-store")
        .body(full_bytes_body(body))
        .expect("valid response");
    if let Ok(val) = HeaderValue::from_str(request_id) {
        resp.headers_mut().insert(HEADER_REQUEST_ID, val);
    }
    resp
}

pub fn error_with_request_id(
    status: StatusCode,
    request_id: &str,
    err_type: &str,
    message: &str,
) -> Response<RespBody> {
    let body = Bytes::from(
        json!({ "error": { "type": err_type, "message": message } }).to_string(),
    );
    build_passthrough_response(status, "application/json", request_id, body)
}

#[allow(clippy::too_many_arguments)]
pub fn record_non_stream_final(
    state: &HostState,
    request_id: &str,
    plan: &RoutePlan,
    status: u16,
    terminal_status: Option<String>,
    terminal_source: Option<String>,
    error_code: Option<String>,
    usage: Option<UsageTotals>,
    attempts: Vec<AttemptLog>,
) {
    let (usage_status, usage_totals) = match usage {
        Some(u) => ("reported".to_owned(), u),
        None => ("unreported".to_owned(), UsageTotals::default()),
    };
    let total_tokens = usage_totals.total_tokens;
    let spend = compute_spend(&attempts);
    state.record_request(RequestLogEntry {
        request_id: request_id.to_owned(),
        logical_request_id: request_id.to_owned(),
        timestamp: now_iso8601_utc(),
        provider: plan.log_provider.clone(),
        model: plan.log_model.clone(),
        status,
        terminal_status,
        close_reason: "non_stream".to_owned(),
        error_code,
        terminal_source,
        usage_status,
        usage: usage_totals,
        total_tokens,
        attempts,
        spend,
    });
}

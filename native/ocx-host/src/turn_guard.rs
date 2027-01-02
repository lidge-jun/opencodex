use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, CACHE_CONTROL, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue,
    VARY,
};
use hyper::{Response, StatusCode};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::{RespBody, full_bytes_body};
use crate::state::{
    ActiveTurnGuard, AttemptLog, HostState, RequestLogEntry, UsageTotals, compute_spend,
    unix_now_ms,
};
use crate::upstream_http::UpstreamResponse;
use ocx_protocol::{ExecutionBudgetPolicy, OutputCommitGateOptions, TurnCoordinatorState};

pub const HEADER_REQUEST_ID: &str = "x-opencodex-request-id";
const CORS_ALLOW_METHODS: &str = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS: &str = "Content-Type, Authorization, X-OpenCodex-API-Key, X-Api-Key, Anthropic-Version, Anthropic-Beta, ChatGPT-Account-Id, OpenAI-Alpha, X-Session-Id, Session-Id, Thread-Id, Originator, X-OAI-Attestation";
const CORS_VARY: &str = "Origin, Access-Control-Request-Headers";
const HEADER_X_FRAME_OPTIONS: HeaderName = HeaderName::from_static("x-frame-options");
const HEADER_CONTENT_SECURITY_POLICY: HeaderName =
    HeaderName::from_static("content-security-policy");

/// Matches `corsHeaders()` + `browserSecurityHeaders()` in `src/server/auth-cors.ts:283-339`.
pub fn apply_data_plane_cors_headers(resp: &mut Response<RespBody>, port: u16) {
    let headers = resp.headers_mut();
    if let Ok(origin) = HeaderValue::from_str(&format!("http://localhost:{port}")) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(CORS_ALLOW_HEADERS),
    );
    headers.insert(VARY, HeaderValue::from_static(CORS_VARY));
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(HEADER_REQUEST_ID),
    );
    headers.insert(HEADER_X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        HEADER_CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
}

/// Forward safe rate-limit and retry-after headers from a committed upstream
/// response (`src/server/safe-response-headers.ts`). Rejected preflight
/// attempts never call this, so failed upstream headers never leak.
pub fn forward_safe_upstream_headers(dst: &mut HeaderMap, src: &HeaderMap) {
    for (name, value) in src {
        let lower = name.as_str();
        if lower == "retry-after" || lower.starts_with("x-ratelimit-") {
            dst.insert(name.clone(), value.clone());
        }
    }
}

pub fn sse_cache_control_header(upstream_headers: &HeaderMap) -> HeaderValue {
    if let Some(val) = upstream_headers.get(CACHE_CONTROL)
        && val.to_str().ok().is_some_and(|s| !s.trim().is_empty())
    {
        return val.clone();
    }
    HeaderValue::from_static("no-cache, no-transform")
}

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
    request_start: Instant,
    requested_model: String,
    log_provider: String,
    log_model: String,
    pub attempts: Vec<AttemptLog>,
    pub in_flight: Option<InFlightAttempt>,
    disarmed: bool,
}

impl PreResponseGuard {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        state: Arc<HostState>,
        turn_guard: ActiveTurnGuard,
        cancel: CancellationToken,
        request_id: String,
        request_start: Instant,
        requested_model: String,
        log_provider: String,
        log_model: String,
    ) -> Self {
        Self {
            state,
            turn_guard: Some(turn_guard),
            cancel,
            request_id,
            request_start,
            requested_model,
            log_provider,
            log_model,
            attempts: Vec::new(),
            in_flight: None,
            disarmed: false,
        }
    }

    pub fn request_start(&self) -> Instant {
        self.request_start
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
                recovery_kinds: Vec::new(),
                usage_status: "unreported".to_owned(),
                usage: None,
                total_tokens: None,
                stream_aborted: true,
                error_code: Some("client_cancel".to_owned()),
                settled: true,
                extra: BTreeMap::new(),
            });
        }
        let spend = compute_spend(&self.attempts);
        self.state.record_request(RequestLogEntry {
            request_id: self.request_id.clone(),
            logical_request_id: Some(self.request_id.clone()),
            timestamp: unix_now_ms(),
            provider: self.log_provider.clone(),
            model: self.log_model.clone(),
            requested_model: Some(self.requested_model.clone()),
            status: 499,
            duration_ms: self.request_start.elapsed().as_millis() as u64,
            terminal_status: None,
            close_reason: Some("client_cancel".to_owned()),
            error_code: Some("client_cancel".to_owned()),
            terminal_source: None,
            usage_status: "unreported".to_owned(),
            usage: None,
            total_tokens: None,
            attempts: std::mem::take(&mut self.attempts),
            spend: Some(spend),
            extra: BTreeMap::new(),
        });
    }
}

pub fn build_passthrough_response(
    status: StatusCode,
    content_type: &str,
    request_id: &str,
    upstream_headers: Option<&HeaderMap>,
    body: Bytes,
) -> Response<RespBody> {
    let mut resp = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type)
        .body(full_bytes_body(body))
        .expect("valid response");
    if let Some(src) = upstream_headers {
        if let Some(cc) = src.get(CACHE_CONTROL) {
            resp.headers_mut().insert(CACHE_CONTROL, cc.clone());
        }
        forward_safe_upstream_headers(resp.headers_mut(), src);
    }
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
    let body =
        Bytes::from(json!({ "error": { "type": err_type, "message": message } }).to_string());
    build_passthrough_response(status, "application/json", request_id, None, body)
}

#[allow(clippy::too_many_arguments)]
pub fn record_non_stream_final(
    state: &HostState,
    request_id: &str,
    request_start: Instant,
    plan: &RoutePlan,
    status: u16,
    terminal_status: Option<String>,
    terminal_source: Option<String>,
    error_code: Option<String>,
    usage: Option<UsageTotals>,
    attempts: Vec<AttemptLog>,
) {
    let (usage_status, usage_opt, total_tokens) = match usage {
        Some(u) => {
            let total = u.total_tokens;
            ("reported".to_owned(), Some(u), Some(total))
        }
        None => ("unreported".to_owned(), None, None),
    };
    let spend = (!attempts.is_empty()).then(|| compute_spend(&attempts));
    state.record_request(RequestLogEntry {
        request_id: request_id.to_owned(),
        logical_request_id: Some(request_id.to_owned()),
        timestamp: unix_now_ms(),
        provider: plan.log_provider.clone(),
        model: plan.log_model.clone(),
        requested_model: Some(plan.requested_model.clone()),
        status,
        duration_ms: request_start.elapsed().as_millis() as u64,
        terminal_status,
        close_reason: Some("non_stream".to_owned()),
        error_code,
        terminal_source,
        usage_status,
        usage: usage_opt,
        total_tokens,
        attempts,
        spend,
        extra: BTreeMap::new(),
    });
}

pub fn failed_attempt(
    ordinal: usize,
    target: &ResolvedTarget,
    status: u16,
    started_at: Instant,
    stream_aborted: bool,
    error_code: Option<String>,
) -> AttemptLog {
    AttemptLog {
        ordinal,
        provider: target.provider_id.clone(),
        model: target.model.clone(),
        adapter: target.provider.adapter.clone(),
        status,
        duration_ms: started_at.elapsed().as_millis() as u64,
        send_count: 1,
        recovery_kinds: Vec::new(),
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted,
        error_code,
        settled: true,
        extra: BTreeMap::new(),
    }
}

pub(crate) fn failed_preflight_attempt(
    ordinal: usize,
    target: &ResolvedTarget,
    started_at: Instant,
    error: &crate::sse_helpers::PreOutputSseError,
    stream_aborted: bool,
    usage: Option<UsageTotals>,
) -> AttemptLog {
    let mut attempt = failed_attempt(
        ordinal,
        target,
        error.status,
        started_at,
        stream_aborted,
        error.code.clone(),
    );
    if let Some(usage) = usage {
        attempt.usage_status = "reported".to_owned();
        attempt.total_tokens = Some(usage.total_tokens);
        attempt.usage = Some(usage);
    }
    attempt
}

/// CR#16: Pre-connect policy rejections (SSRF default-deny, invalid URL,
/// cleartext credential block) never reach upstream, so `send_count` is 0.
pub fn policy_rejected_attempt(
    ordinal: usize,
    target: &ResolvedTarget,
    status: u16,
    started_at: Instant,
    error_code: Option<String>,
) -> AttemptLog {
    AttemptLog {
        ordinal,
        provider: target.provider_id.clone(),
        model: target.model.clone(),
        adapter: target.provider.adapter.clone(),
        status,
        duration_ms: started_at.elapsed().as_millis() as u64,
        send_count: 0,
        recovery_kinds: Vec::new(),
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted: false,
        error_code,
        settled: false,
        extra: BTreeMap::new(),
    }
}

pub fn header_content_type(upstream: &UpstreamResponse) -> String {
    upstream
        .headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_owned()
}

/// Matches `comboExecutionBudgetPolicy(declaredTargets)` in
/// `src/server/responses/core-combo.ts:199-211`.
pub fn combo_execution_budget_policy(declared_targets: usize) -> ExecutionBudgetPolicy {
    let guarded = ExecutionBudgetPolicy::codex_text_guarded();
    let targets = declared_targets.max(1) as u32;
    let hops = targets.saturating_sub(1);
    let reserve = guarded.final_recovery_allowance;
    let total = guarded
        .base_send_allowance
        .saturating_add(hops)
        .saturating_add(reserve);
    ExecutionBudgetPolicy {
        max_total_model_sends: total,
        base_send_allowance: total.saturating_sub(reserve),
        final_recovery_allowance: reserve,
        max_alternate_target_sends: hops.max(1),
        max_target_transitions: hops.max(1),
        account_rejection_traversal: guarded.account_rejection_traversal,
    }
}

pub fn build_coordinator(plan: &RoutePlan) -> TurnCoordinatorState {
    let policy = if plan.is_combo {
        combo_execution_budget_policy(plan.targets.len())
    } else {
        ExecutionBudgetPolicy::codex_text_guarded()
    };
    TurnCoordinatorState::with_config(policy, OutputCommitGateOptions::default())
}

/// CR-R2#8: Matches `comboTargetSendBudget` in `src/server/responses/core-combo.ts:223-239`.
/// Holds back one send per later declared combo target so an earlier target's
/// local retry streak cannot starve downstream targets of their send slot.
pub fn combo_target_send_allowance(
    policy: ExecutionBudgetPolicy,
    spent_before_target: u32,
    targets_declared_after_this_one: usize,
    configured_attempts: u32,
) -> u32 {
    let target_base = ExecutionBudgetPolicy::codex_text_guarded().base_send_allowance;
    let held_for_later = targets_declared_after_this_one as u32;
    let ceiling = policy
        .max_total_model_sends
        .saturating_sub(held_for_later)
        .max(1);
    let allowed_cumulative = ceiling.min(spent_before_target.saturating_add(target_base));
    let per_target_cap = allowed_cumulative
        .saturating_sub(spent_before_target)
        .max(1);
    configured_attempts.min(per_target_cap)
}

pub fn max_attempts_for_target(target: &ResolvedTarget) -> u32 {
    match &target.provider.transient_retry_on_5xx {
        Some(cfg) if cfg.enabled && cfg.attempts > 1 => cfg.attempts,
        _ => 1,
    }
}

pub(crate) fn target_body(
    payload: &mut Value,
    raw: &Bytes,
    model: &str,
) -> serde_json::Result<Bytes> {
    if payload["model"].as_str() == Some(model) {
        return Ok(raw.clone());
    }
    let mut bytes = Vec::new();
    rewrite_model_field(payload, model, &mut bytes)?;
    Ok(Bytes::from(bytes))
}

fn rewrite_model_field(
    payload: &mut Value,
    target_model: &str,
    dest: impl std::io::Write,
) -> serde_json::Result<()> {
    let original = std::mem::replace(
        &mut payload["model"],
        Value::String(target_model.to_owned()),
    );
    let result = serde_json::to_writer(dest, &*payload);
    payload["model"] = original;
    result
}

#[cfg(test)]
mod payload_tests {
    #[test]
    fn failed_payload_write_is_reported() {
        let mut short = [0u8; 1];
        let mut payload = serde_json::json!({"model":"m"});
        let error = super::rewrite_model_field(&mut payload, "target", &mut short[..]).unwrap_err();
        assert!(error.is_io());
        assert_eq!(payload["model"], "m");
    }
}

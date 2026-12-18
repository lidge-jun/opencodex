use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE};
use hyper::{Response, StatusCode};
use ocx_protocol::{
    DispatchIntent, ExecutionBudgetPolicy, OutputCommitGateOptions, SendClass, SseDecoder,
    TerminalBoundary, TurnCoordinatorState, is_body_replay_veto,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::RespBody;
use crate::preflight::{PreflightOutcome, preflight_sse_stream};
use crate::relay::{CancelOnDropBody, LiveRelayContext, run_live_sse_relay};
use crate::sse_helpers::{
    BareErrorEvidence, extract_error_code_from_json, extract_usage_from_json,
    is_retryable_http_status,
};
use crate::state::{ActiveTurnGuard, AttemptLog, HostState, UsageTotals};
use crate::turn_guard::{
    HEADER_REQUEST_ID, InFlightAttempt, PreResponseGuard, build_passthrough_response,
    error_with_request_id, forward_safe_upstream_headers, record_non_stream_final,
    sse_cache_control_header,
};
use crate::upstream_http::{UpstreamError, UpstreamResponse, post_responses};

pub async fn handle_post_responses(state: Arc<HostState>, raw_body: Bytes) -> Response<RespBody> {
    let request_id = state.next_request_id();

    let payload_val: Value = match serde_json::from_slice::<Value>(&raw_body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return error_with_request_id(
                StatusCode::BAD_REQUEST,
                &request_id,
                "invalid_request_error",
                "Request body must be a valid JSON object",
            );
        }
    };

    let requested_model = match payload_val.get("model").and_then(Value::as_str) {
        Some(m) if !m.trim().is_empty() => m.trim().to_owned(),
        _ => {
            return error_with_request_id(
                StatusCode::BAD_REQUEST,
                &request_id,
                "invalid_request_error",
                "Missing required 'model' field",
            );
        }
    };

    let plan = match state.config.resolve_model(&requested_model) {
        Ok(p) => p,
        Err(msg) => {
            return error_with_request_id(
                StatusCode::BAD_REQUEST,
                &request_id,
                "invalid_request_error",
                &msg,
            );
        }
    };

    let expect_stream = payload_val
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let turn_guard = state.enter_turn();
    let cancel = CancellationToken::new();
    let mut guard = PreResponseGuard::new(
        Arc::clone(&state),
        turn_guard,
        cancel.clone(),
        request_id.clone(),
        plan.requested_model.clone(),
        plan.log_provider.clone(),
        plan.log_model.clone(),
    );

    let mut coord = build_coordinator(&plan);
    let mut ordinal = 0usize;
    let mut last_error_response: Option<(StatusCode, Bytes, Option<String>)> = None;

    for (target_idx, target) in plan.targets.iter().enumerate() {
        let has_more_targets = target_idx + 1 < plan.targets.len();
        let max_target_attempts = max_attempts_for_target(target);

        for local_try in 0..max_target_attempts {
            let has_more_local_retries = local_try + 1 < max_target_attempts;
            let send_class = if ordinal == 0 {
                SendClass::Initial
            } else if local_try > 0 {
                SendClass::Transient
            } else {
                SendClass::ComboFailover
            };
            let target_key = format!("{}/{}", target.provider_id, target.model);
            let permit = match coord.reserve_dispatch(&DispatchIntent::new(send_class, &target_key))
            {
                Ok(p) => p,
                Err(_) => break,
            };
            if !coord.confirm_dispatch(&permit) {
                coord.release_dispatch(&permit);
                break;
            }

            ordinal += 1;
            let attempt_start = Instant::now();
            guard.in_flight = Some(InFlightAttempt {
                ordinal,
                target: target.clone(),
                started_at: attempt_start,
            });

            let upstream_body = rewrite_model_field(&payload_val, &target.model);
            let upstream = match post_responses(
                &target.provider.base_url,
                target.provider.api_key.as_deref(),
                target.provider.allow_private_network,
                upstream_body,
                expect_stream,
                &cancel,
            )
            .await
            {
                Ok(resp) => resp,
                Err(UpstreamError::Cancelled) => {
                    return error_with_request_id(
                        StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
                        &request_id,
                        "client_cancel",
                        "Client cancelled request",
                    );
                }
                Err(err) => {
                    guard.in_flight = None;
                    let code = match err {
                        UpstreamError::Connect(_) => "upstream_connect_error",
                        UpstreamError::InvalidUrl(_) => "invalid_upstream_url",
                        UpstreamError::Protocol(_) => "upstream_protocol_error",
                        UpstreamError::Cancelled => "client_cancel",
                    };
                    guard.attempts.push(failed_attempt(
                        ordinal,
                        target,
                        502,
                        attempt_start,
                        true,
                        Some(code.to_owned()),
                    ));
                    last_error_response = Some((
                        StatusCode::BAD_GATEWAY,
                        Bytes::from(
                            json!({ "error": { "type": "upstream_error", "code": code, "message": err.to_string() } })
                                .to_string(),
                        ),
                        Some(code.to_owned()),
                    ));
                    if coord.can_replay() && has_more_local_retries {
                        continue;
                    }
                    break;
                }
            };

            coord.observe_response_headers(upstream.should_retry_header());
            let http_status = upstream.status.as_u16();
            let is_sse = upstream.is_event_stream();

            if !upstream.status.is_success() {
                let content_type = header_content_type(&upstream);
                let upstream_headers = upstream.headers.clone();
                let body_bytes = match upstream.collect_bytes(&cancel).await {
                    Ok(b) => b,
                    Err(UpstreamError::Cancelled) => {
                        return error_with_request_id(
                            StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
                            &request_id,
                            "client_cancel",
                            "Client cancelled request",
                        );
                    }
                    Err(err) => {
                        guard.in_flight = None;
                        guard.attempts.push(failed_attempt(
                            ordinal,
                            target,
                            502,
                            attempt_start,
                            true,
                            Some("upstream_reset".to_owned()),
                        ));
                        last_error_response = Some((
                            StatusCode::BAD_GATEWAY,
                            Bytes::from(
                                json!({ "error": { "type": "upstream_error", "code": "upstream_reset", "message": err.to_string() } })
                                    .to_string(),
                            ),
                            Some("upstream_reset".to_owned()),
                        ));
                        if coord.can_replay() && has_more_local_retries {
                            continue;
                        }
                        break;
                    }
                };
                if let Ok(text) = std::str::from_utf8(&body_bytes)
                    && is_body_replay_veto(text)
                {
                    coord.seal_non_replayable();
                }
                let err_code = serde_json::from_slice::<Value>(&body_bytes)
                    .ok()
                    .and_then(|v| extract_error_code_from_json(&v));
                guard.in_flight = None;
                guard.attempts.push(failed_attempt(
                    ordinal,
                    target,
                    http_status,
                    attempt_start,
                    false,
                    err_code.clone(),
                ));

                if is_retryable_http_status(http_status)
                    && coord.can_replay()
                    && (has_more_local_retries || has_more_targets)
                {
                    last_error_response = Some((
                        StatusCode::from_u16(http_status).unwrap_or(StatusCode::BAD_GATEWAY),
                        body_bytes,
                        err_code,
                    ));
                    if has_more_local_retries {
                        continue;
                    }
                    break;
                }

                let (_turn_guard, attempts) = guard.disarm();
                record_non_stream_final(
                    &state,
                    &request_id,
                    &plan,
                    http_status,
                    None,
                    None,
                    err_code,
                    None,
                    attempts,
                );
                return build_passthrough_response(
                    StatusCode::from_u16(http_status).unwrap_or(StatusCode::BAD_GATEWAY),
                    &content_type,
                    &request_id,
                    Some(&upstream_headers),
                    body_bytes,
                );
            }

            if !is_sse {
                let content_type = header_content_type(&upstream);
                let upstream_headers = upstream.headers.clone();
                let body_bytes = match upstream.collect_bytes(&cancel).await {
                    Ok(b) => b,
                    Err(UpstreamError::Cancelled) => {
                        return error_with_request_id(
                            StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
                            &request_id,
                            "client_cancel",
                            "Client cancelled request",
                        );
                    }
                    Err(err) => {
                        guard.in_flight = None;
                        guard.attempts.push(failed_attempt(
                            ordinal,
                            target,
                            502,
                            attempt_start,
                            true,
                            Some("upstream_reset".to_owned()),
                        ));
                        last_error_response = Some((
                            StatusCode::BAD_GATEWAY,
                            Bytes::from(
                                json!({ "error": { "type": "upstream_error", "code": "upstream_reset", "message": err.to_string() } })
                                    .to_string(),
                            ),
                            Some("upstream_reset".to_owned()),
                        ));
                        if coord.can_replay() && has_more_local_retries {
                            continue;
                        }
                        break;
                    }
                };
                let usage = serde_json::from_slice::<Value>(&body_bytes)
                    .ok()
                    .as_ref()
                    .and_then(extract_usage_from_json);
                let (usage_status, usage_opt, total_tokens) = match usage.clone() {
                    Some(u) => {
                        let total = u.total_tokens;
                        ("reported".to_owned(), Some(u), Some(total))
                    }
                    None => ("unreported".to_owned(), None, None),
                };
                guard.in_flight = None;
                guard.attempts.push(AttemptLog {
                    ordinal,
                    provider: target.provider_id.clone(),
                    model: target.model.clone(),
                    adapter: target.provider.adapter.clone(),
                    status: http_status,
                    duration_ms: attempt_start.elapsed().as_millis() as u64,
                    send_count: 1,
                    usage_status,
                    usage: usage_opt,
                    total_tokens,
                    stream_aborted: false,
                    error_code: None,
                    settled: true,
                });
                let (_turn_guard, attempts) = guard.disarm();
                record_non_stream_final(
                    &state,
                    &request_id,
                    &plan,
                    http_status,
                    Some("completed".to_owned()),
                    Some("upstream".to_owned()),
                    None,
                    usage,
                    attempts,
                );
                return build_passthrough_response(
                    StatusCode::from_u16(http_status).unwrap_or(StatusCode::OK),
                    &content_type,
                    &request_id,
                    Some(&upstream_headers),
                    body_bytes,
                );
            }

            // HTTP 200 SSE stream: preflight ONLY when failover targets remain.
            if has_more_targets && coord.can_replay() {
                match preflight_sse_stream(upstream, &mut coord, &cancel).await {
                    PreflightOutcome::RetryableFail {
                        status,
                        code,
                        stream_aborted,
                    } => {
                        guard.in_flight = None;
                        guard.attempts.push(failed_attempt(
                            ordinal,
                            target,
                            status,
                            attempt_start,
                            stream_aborted,
                            code.clone(),
                        ));
                        last_error_response = Some((
                            StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
                            Bytes::from(
                                json!({ "error": { "type": "upstream_error", "code": code.as_deref().unwrap_or("server_is_overloaded"), "message": "Upstream overloaded" } })
                                    .to_string(),
                            ),
                            code,
                        ));
                        if coord.can_replay() && has_more_local_retries {
                            continue;
                        }
                        break;
                    }
                    PreflightOutcome::Cancelled => {
                        return error_with_request_id(
                            StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
                            &request_id,
                            "client_cancel",
                            "Client cancelled request",
                        );
                    }
                    PreflightOutcome::Committed(ready) => {
                        let target_owned = target.clone();
                        let (turn_guard, prior_attempts) = guard.disarm();
                        return start_sse_response(
                            state,
                            turn_guard,
                            request_id,
                            plan,
                            prior_attempts,
                            target_owned,
                            ordinal,
                            attempt_start,
                            coord,
                            ready.boundary,
                            ready.decoder,
                            ready.held_frames,
                            ready.observed_usage,
                            ready.bare_error,
                            ready.terminal_error_code,
                            ready.terminal_error_status,
                            ready.eof_close,
                            ready.upstream,
                            cancel,
                        );
                    }
                }
            } else {
                // Single target or last failover target: zero preflight buffering (R01).
                let target_owned = target.clone();
                let (turn_guard, prior_attempts) = guard.disarm();
                return start_sse_response(
                    state,
                    turn_guard,
                    request_id,
                    plan,
                    prior_attempts,
                    target_owned,
                    ordinal,
                    attempt_start,
                    coord,
                    TerminalBoundary::new(),
                    SseDecoder::new(),
                    Vec::new(),
                    None,
                    None,
                    None,
                    None,
                    None,
                    upstream,
                    cancel,
                );
            }
        }
    }

    let (status, body, err_code) = last_error_response.unwrap_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            Bytes::from(
                json!({ "error": { "type": "upstream_error", "message": "All targets failed" } })
                    .to_string(),
            ),
            Some("all_targets_failed".to_owned()),
        )
    });
    let (_turn_guard, attempts) = guard.disarm();
    record_non_stream_final(
        &state,
        &request_id,
        &plan,
        status.as_u16(),
        None,
        None,
        err_code,
        None,
        attempts,
    );
    build_passthrough_response(status, "application/json", &request_id, None, body)
}

#[allow(clippy::too_many_arguments)]
fn start_sse_response(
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
    terminal_error_code: Option<String>,
    terminal_error_status: Option<u16>,
    preflight_eof_close: Option<ocx_protocol::BoundaryClose>,
    upstream: UpstreamResponse,
    cancel: CancellationToken,
) -> Response<RespBody> {
    let (tx, rx) = mpsc::channel(32);
    let body = CancelOnDropBody::into_resp_body(rx, cancel.clone());
    let req_id_header = request_id.clone();
    let winner_headers = upstream.headers.clone();

    tokio::spawn(run_live_sse_relay(LiveRelayContext {
        state,
        turn_guard,
        request_id,
        requested_model: plan.requested_model,
        log_provider: plan.log_provider,
        log_model: plan.log_model,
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
        terminal_error_code,
        terminal_error_status,
        preflight_eof_close,
        upstream,
        cancel,
        tx,
    }));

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

fn failed_attempt(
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
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted,
        error_code,
        settled: true,
    }
}

fn header_content_type(upstream: &UpstreamResponse) -> String {
    upstream
        .headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_owned()
}

fn build_coordinator(plan: &RoutePlan) -> TurnCoordinatorState {
    let mut policy = ExecutionBudgetPolicy::codex_text_guarded();
    if plan.is_combo && plan.targets.len() > 2 {
        let extra = (plan.targets.len() - 1) as u32;
        policy.max_alternate_target_sends = policy.max_alternate_target_sends.max(extra);
        policy.max_target_transitions = policy.max_target_transitions.max(extra);
        policy.max_total_model_sends = policy.max_total_model_sends.max(plan.targets.len() as u32);
    }
    TurnCoordinatorState::with_config(policy, OutputCommitGateOptions::default())
}

fn max_attempts_for_target(target: &ResolvedTarget) -> u32 {
    match &target.provider.transient_retry_on_5xx {
        Some(cfg) if cfg.enabled && cfg.attempts > 1 => cfg.attempts,
        _ => 1,
    }
}

fn rewrite_model_field(payload: &Value, target_model: &str) -> Bytes {
    let mut cloned = payload.clone();
    if let Some(obj) = cloned.as_object_mut() {
        obj.insert("model".to_owned(), Value::String(target_model.to_owned()));
    }
    Bytes::from(serde_json::to_vec(&cloned).unwrap_or_default())
}

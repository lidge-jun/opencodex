use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, Response, StatusCode};
use ocx_protocol::{DispatchIntent, SendClass, SseDecoder, TerminalBoundary, is_body_replay_veto};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::{cool_failed_target, refuse_cooling_combo};
use crate::management::RespBody;
use crate::preflight::{PreflightOutcome, preflight_sse_stream};
use crate::relay::start_sse_response;
use crate::sse_helpers::{
    extract_error_code_from_json, extract_usage_from_json, is_retryable_http_status,
};
use crate::state::{AttemptLog, HostState};
use crate::turn_guard::{
    InFlightAttempt, PreResponseGuard, build_coordinator, build_passthrough_response,
    combo_target_send_allowance, error_with_request_id, failed_attempt, header_content_type,
    max_attempts_for_target, policy_rejected_attempt, record_non_stream_final, rewrite_model_field,
};
use crate::upstream_http::{UpstreamError, post_responses};

/// Status, content type, forwardable headers, body and error code of the latest failure.
type LastErrorResponse = (StatusCode, String, Option<HeaderMap>, Bytes, Option<String>);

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
        Some(m) if !m.trim().is_empty() => m,
        _ => {
            return error_with_request_id(
                StatusCode::BAD_REQUEST,
                &request_id,
                "invalid_request_error",
                "Missing required 'model' field",
            );
        }
    };

    let mut plan = match state.config.resolve_model(requested_model) {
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

    // Even a cooling refusal records a zero-attempt row. Keep it inside
    // the same drain fence as an upstream settlement.
    let Some(turn_guard) = state.try_enter_turn() else {
        return error_with_request_id(
            StatusCode::SERVICE_UNAVAILABLE,
            &request_id,
            "server_draining",
            "Server is shutting down",
        );
    };

    // Aside X1: a combo turn skips targets still cooling from an earlier pre-output failure.
    if let Some(combo_id) = plan.combo_id.clone()
        && let Err(refusal) =
            state
                .combo_cooldowns()
                .filter_plan(&combo_id, &mut plan, Instant::now())
    {
        return refuse_cooling_combo(&state, &plan, &refusal, &request_id);
    }

    let expect_stream = payload_val
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);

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
    // CR#18: Track upstream Content-Type and safe headers alongside status/body so budget exhaustion preserves them.
    let mut last_error_response: Option<LastErrorResponse> = None;

    for (target_idx, target) in plan.targets.iter().enumerate() {
        if ordinal > 0 && !coord.can_replay() {
            break;
        }
        let targets_after = plan.targets.len().saturating_sub(target_idx + 1);
        let has_more_targets = targets_after > 0;
        let configured_attempts = max_attempts_for_target(target);
        // CR-R2#8: Apply per-target combo holdback so earlier retry streaks leave
        // a send slot for every later declared target.
        let max_target_attempts = if plan.is_combo {
            combo_target_send_allowance(
                coord.budget().policy(),
                coord.budget().spent(),
                targets_after,
                configured_attempts,
            )
        } else {
            configured_attempts
        };

        let mut attempted = false;
        // Retry-After of this target's latest failed attempt; feeds only the cooldown and is
        // never forwarded on a fallback response.
        let mut cooldown_retry_after: Option<HeaderValue> = None;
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
            attempted = true;
            cooldown_retry_after = None;
            let attempt_start = Instant::now();
            guard.in_flight = Some(InFlightAttempt {
                ordinal,
                target: target.clone(),
                started_at: attempt_start,
            });

            let upstream_body = rewrite_model_field(&payload_val, &target.model);
            // P1-H7: Provider allowPrivateNetwork inherits top-level HostConfig setting.
            let allow_private = target
                .provider
                .allow_private_network
                .or(state.config.allow_private_network);
            let upstream = match post_responses(
                &target.provider.base_url,
                target.provider.api_key.as_deref(),
                allow_private,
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
                Err(UpstreamError::InvalidUrl(msg)) => {
                    // CR#16: Pre-connect policy/URL rejection never sent an upstream request.
                    guard.in_flight = None;
                    guard.attempts.push(policy_rejected_attempt(
                        ordinal,
                        target,
                        502,
                        attempt_start,
                        Some("invalid_upstream_url".to_owned()),
                    ));
                    last_error_response = Some((
                        StatusCode::BAD_GATEWAY,
                        "application/json".to_owned(),
                        None,
                        Bytes::from(
                            json!({ "error": { "type": "upstream_error", "code": "invalid_upstream_url", "message": msg } })
                                .to_string(),
                        ),
                        Some("invalid_upstream_url".to_owned()),
                    ));
                    break;
                }
                Err(UpstreamError::AmbiguousSend(msg)) => {
                    // CR#17: POST may already have reached upstream; seal non-replayable and
                    // abort failover immediately instead of duplicating the turn on p2.
                    coord.seal_non_replayable();
                    guard.in_flight = None;
                    guard.attempts.push(failed_attempt(
                        ordinal,
                        target,
                        502,
                        attempt_start,
                        true,
                        Some("upstream_ambiguous_send".to_owned()),
                    ));
                    let (_turn_guard, attempts) = guard.disarm();
                    record_non_stream_final(
                        &state,
                        &request_id,
                        &plan,
                        502,
                        Some("failed".to_owned()),
                        Some("synthetic".to_owned()),
                        Some("upstream_ambiguous_send".to_owned()),
                        None,
                        attempts,
                    );
                    let body = Bytes::from(
                        json!({ "error": { "type": "upstream_error", "code": "upstream_ambiguous_send", "message": msg } })
                            .to_string(),
                    );
                    return build_passthrough_response(
                        StatusCode::BAD_GATEWAY,
                        "application/json",
                        &request_id,
                        None,
                        body,
                    );
                }
                Err(err) => {
                    guard.in_flight = None;
                    let code = match err {
                        UpstreamError::Connect(_) => "upstream_connect_error",
                        UpstreamError::Protocol(_) => "upstream_protocol_error",
                        UpstreamError::InvalidUrl(_)
                        | UpstreamError::AmbiguousSend(_)
                        | UpstreamError::Cancelled => "upstream_error",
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
                        "application/json".to_owned(),
                        None,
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
                cooldown_retry_after = upstream_headers.get(RETRY_AFTER).cloned();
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
                    Err(_) => {
                        // Upstream rejected with a non-2xx status and dropped its error
                        // body; preserve retry/failover eligibility for retryable statuses.
                        Bytes::new()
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
                        content_type,
                        Some(upstream_headers),
                        body_bytes,
                        err_code,
                    ));
                    if has_more_local_retries {
                        continue;
                    }
                    break;
                }

                if is_retryable_http_status(http_status) {
                    let status = Some(http_status);
                    cool_failed_target(
                        &state,
                        &plan,
                        target,
                        cooldown_retry_after.as_ref(),
                        status,
                    );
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
                        // P1-HOST-6: Non-SSE HTTP 200 body reset means upstream already
                        // accepted and began delivering the turn — seal & return 502
                        // immediately without retrying or failing over to p2.
                        coord.seal_non_replayable();
                        guard.in_flight = None;
                        guard.attempts.push(failed_attempt(
                            ordinal,
                            target,
                            502,
                            attempt_start,
                            true,
                            Some("upstream_reset".to_owned()),
                        ));
                        let (_turn_guard, attempts) = guard.disarm();
                        record_non_stream_final(
                            &state,
                            &request_id,
                            &plan,
                            502,
                            Some("failed".to_owned()),
                            Some("synthetic".to_owned()),
                            Some("upstream_reset".to_owned()),
                            None,
                            attempts,
                        );
                        return error_with_request_id(
                            StatusCode::BAD_GATEWAY,
                            &request_id,
                            "upstream_error",
                            &err.to_string(),
                        );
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
                // Preflight consumes `upstream`; keep its Retry-After for a cooldown.
                let sse_retry_after = upstream.headers.get(RETRY_AFTER).cloned();
                match preflight_sse_stream(upstream, &mut coord, &cancel, state.sse_idle_timeout())
                    .await
                {
                    PreflightOutcome::RetryableFail {
                        status,
                        code,
                        stream_aborted,
                    } => {
                        guard.in_flight = None;
                        cooldown_retry_after = sse_retry_after;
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
                            "application/json".to_owned(),
                            None,
                            Bytes::from(
                                json!({ "error": { "type": "upstream_error", "code": code.as_deref().unwrap_or("server_is_overloaded"), "message": "Upstream overloaded" } })
                                    .to_string(),
                            ),
                            code,
                        ));
                        // P1-HOST-5: Reset uncommitted OutputCommitGate state before next attempt.
                        let _ = coord.reset_attempt_commit_gate();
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
                            ready.terminal_error_type,
                            ready.terminal_error_code,
                            ready.terminal_error_status,
                            ready.incomplete_reason,
                            ready.eof_close,
                            ready.reset_detail,
                            ready.stall_timeout,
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
                    None,
                    None,
                    None,
                    false,
                    upstream,
                    cancel,
                );
            }
        }
        // The target was abandoned after a pre-output failure: cool it for later turns.
        if attempted {
            let status = last_error_response.as_ref().map(|e| e.0.as_u16());
            cool_failed_target(&state, &plan, target, cooldown_retry_after.as_ref(), status);
        }
    }

    let (status, content_type, headers, body, err_code) =
        last_error_response.unwrap_or_else(|| {
            (
            StatusCode::BAD_GATEWAY,
            "application/json".to_owned(),
            None,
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
    build_passthrough_response(status, &content_type, &request_id, headers.as_ref(), body)
}

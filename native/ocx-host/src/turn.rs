use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{Response, StatusCode};
use ocx_protocol::{DispatchIntent, SendClass, SseDecoder, TerminalBoundary};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::{cool_failed_target, refuse_cooling_combo};
use crate::management::RespBody;
use crate::preflight::{PreflightOutcome, PreflightReady, preflight_sse_stream};
use crate::relay::start_sse_response;
use crate::state::HostState;
use crate::turn_guard::{
    InFlightAttempt, PreResponseGuard, build_coordinator, build_passthrough_response,
    combo_target_send_allowance, error_with_request_id, failed_attempt, max_attempts_for_target,
    record_non_stream_final, rewrite_model_field,
};
use crate::upstream_http::post_responses;

mod response;
use response::{Attempt, Failure, Outcome, cancelled};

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

    // Cooling refusals also enqueue a row and must participate in the drain.
    let Some(turn_guard) = state.try_enter_turn() else {
        return error_with_request_id(
            StatusCode::SERVICE_UNAVAILABLE,
            &request_id,
            "server_draining",
            "Server is shutting down",
        );
    };

    // A combo turn skips targets still cooling from an earlier pre-output failure.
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
    let mut last_error_response: Option<Failure> = None;

    for (target_idx, target) in plan.targets.iter().enumerate() {
        if ordinal > 0 && !coord.can_replay() {
            break;
        }
        let targets_after = plan.targets.len().saturating_sub(target_idx + 1);
        let has_more_targets = targets_after > 0;
        let configured_attempts = max_attempts_for_target(target);
        // Reserve a send for each remaining combo target.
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
            let attempt_start = Instant::now();
            guard.in_flight = Some(InFlightAttempt {
                ordinal,
                target: target.clone(),
                started_at: attempt_start,
            });

            let upstream_body = rewrite_model_field(&payload_val, &target.model);
            let allow_private = target
                .provider
                .allow_private_network
                .or(state.config.allow_private_network);
            let result = post_responses(
                &target.provider.base_url,
                target.provider.api_key.as_deref(),
                allow_private,
                upstream_body,
                expect_stream,
                &cancel,
            )
            .await;
            if let Ok(upstream) = &result {
                coord.observe_response_headers(upstream.should_retry_header());
            }

            let upstream = match result {
                Ok(upstream) if upstream.status.is_success() && upstream.is_event_stream() => {
                    upstream
                }
                other => {
                    let attempt = Attempt {
                        state: &state,
                        plan: &plan,
                        request_id: &request_id,
                        target,
                        ordinal,
                        started_at: attempt_start,
                        guard: &mut guard,
                        coord: &mut coord,
                        has_more_local_retries,
                        has_more_targets,
                    };
                    let outcome = match other {
                        Ok(response) => attempt.buffered(response, &cancel).await,
                        Err(error) => attempt.transport_error(error),
                    };
                    let (failure, retry_local) = match outcome {
                        Outcome::Complete(response) => return response,
                        Outcome::RetryLocal(failure) => (failure, true),
                        Outcome::NextTarget(failure) => (failure, false),
                    };
                    cooldown_retry_after = failure
                        .headers
                        .as_ref()
                        .and_then(|headers| headers.get(RETRY_AFTER))
                        .cloned();
                    last_error_response = Some(failure);
                    if retry_local {
                        continue;
                    }
                    break;
                }
            };

            let ready = if has_more_targets && coord.can_replay() {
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
                        last_error_response = Some(Failure {
                            status: StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
                            content_type: "application/json".to_owned(),
                            headers: None,
                            body: Bytes::from(
                                json!({ "error": { "type": "upstream_error", "code": code.as_deref().unwrap_or("server_is_overloaded"), "message": "Upstream overloaded" } })
                                    .to_string(),
                            ),
                            code,
                        });
                        // Discard uncommitted output before the next attempt.
                        let _ = coord.reset_attempt_commit_gate();
                        if coord.can_replay() && has_more_local_retries {
                            continue;
                        }
                        break;
                    }
                    PreflightOutcome::Cancelled => return cancelled(&request_id),
                    PreflightOutcome::Committed(ready) => ready,
                }
            } else {
                // The last target streams immediately without preflight buffering.
                PreflightReady {
                    upstream,
                    boundary: TerminalBoundary::new(),
                    decoder: SseDecoder::new(),
                    held_frames: Vec::new(),
                    observed_usage: None,
                    bare_error: None,
                    terminal_error_type: None,
                    terminal_error_code: None,
                    terminal_error_status: None,
                    incomplete_reason: None,
                    eof_close: None,
                    reset_detail: None,
                    stall_timeout: false,
                }
            };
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
        // The target was abandoned after a pre-output failure: cool it for later turns.
        if attempted {
            let status = last_error_response.as_ref().map(|e| e.status.as_u16());
            cool_failed_target(&state, &plan, target, cooldown_retry_after.as_ref(), status);
        }
    }

    let Failure {
        status,
        content_type,
        headers,
        body,
        code,
    } = last_error_response.unwrap_or_else(|| Failure {
        status: StatusCode::BAD_GATEWAY,
        content_type: "application/json".to_owned(),
        headers: None,
        body: Bytes::from(
            json!({ "error": { "type": "upstream_error", "message": "All targets failed" } })
                .to_string(),
        ),
        code: Some("all_targets_failed".to_owned()),
    });
    let (_turn_guard, attempts) = guard.disarm();
    record_non_stream_final(
        &state,
        &request_id,
        &plan,
        status.as_u16(),
        None,
        None,
        code,
        None,
        attempts,
    );
    build_passthrough_response(status, &content_type, &request_id, headers.as_ref(), body)
}

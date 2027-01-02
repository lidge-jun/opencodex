use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{Response, StatusCode};
use ocx_protocol::{DispatchIntent, SendClass};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::{cool_failed_target, refuse_cooling_combo};
use crate::config::RoutePlan;
use crate::management::RespBody;
use crate::preflight::{PreflightOutcome, PreflightReady, preflight_sse_stream};
use crate::relay::start_sse_response;
use crate::state::HostState;
use crate::turn_guard::{
    InFlightAttempt, PreResponseGuard, build_coordinator, build_passthrough_response,
    combo_target_send_allowance, error_with_request_id, failed_preflight_attempt,
    max_attempts_for_target, record_non_stream_final, rewrite_model_field,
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

    let mut plan = match state.config.resolve_model(&requested_model) {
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

    // A combo turn skips targets still cooling from an earlier pre-output failure.
    if let Some(combo_id) = plan.combo_id.clone()
        && let Err(refusal) =
            state
                .combo_cooldowns()
                .filter_plan(&combo_id, &mut plan, Instant::now())
    {
        return refuse_cooling_combo(&state, &plan, &refusal, &request_id);
    }

    // Admission and the drain check must be atomic.
    let Some(turn_guard) = state.try_enter_turn() else {
        return error_with_request_id(
            StatusCode::SERVICE_UNAVAILABLE,
            &request_id,
            "server_draining",
            "Server is shutting down",
        );
    };
    let cancel = CancellationToken::new();
    let guard = PreResponseGuard::new(
        Arc::clone(&state),
        turn_guard,
        cancel.clone(),
        request_id.clone(),
        plan.requested_model.clone(),
        plan.log_provider.clone(),
        plan.log_model.clone(),
    );

    dispatch(
        state,
        request_id,
        plan,
        payload_val,
        raw_body,
        guard,
        cancel,
    )
    .await
}

async fn dispatch(
    state: Arc<HostState>,
    request_id: String,
    plan: RoutePlan,
    mut payload_val: Value,
    raw_body: Bytes,
    mut guard: PreResponseGuard,
    cancel: CancellationToken,
) -> Response<RespBody> {
    let expect_stream = payload_val
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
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

        let upstream_body = if payload_val["model"].as_str() == Some(&target.model) {
            raw_body.clone()
        } else {
            let mut bytes = Vec::new();
            if let Err(error) = rewrite_model_field(&mut payload_val, &target.model, &mut bytes) {
                crate::diagnostics::emit(format!("Request serialization failed: {error}"));
                last_error_response = Some(Failure::serialization());
                break;
            }
            Bytes::from(bytes)
        };
        let target_key = format!("{}/{}", target.provider_id, target.model);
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

            let allow_private = target
                .provider
                .allow_private_network
                .or(state.config.allow_private_network);
            let result = post_responses(
                &target.provider.base_url,
                target.provider.api_key.as_deref(),
                allow_private,
                upstream_body.clone(),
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

            let ready = if plan.is_combo && coord.can_replay() {
                // Preflight consumes `upstream`; keep its Retry-After for a cooldown.
                let sse_retry_after = upstream.headers.get(RETRY_AFTER).cloned();
                match preflight_sse_stream(
                    upstream,
                    &mut coord,
                    &cancel,
                    state.sse_idle_timeout(),
                    !has_more_targets,
                )
                .await
                {
                    PreflightOutcome::RetryableFail(error, usage) => {
                        guard.in_flight = None;
                        cooldown_retry_after = sse_retry_after;
                        guard.attempts.push(failed_preflight_attempt(
                            ordinal,
                            target,
                            attempt_start,
                            &error,
                            usage,
                        ));
                        let retry_local = has_more_local_retries
                            && matches!(error.status, 500 | 502..=504 | 520..=522);
                        last_error_response = Some(Failure::preflight(error));
                        // Discard uncommitted output before the next attempt.
                        let _ = coord.reset_attempt_commit_gate();
                        if coord.can_replay() && retry_local {
                            continue;
                        }
                        break;
                    }
                    PreflightOutcome::Cancelled => return cancelled(&request_id),
                    PreflightOutcome::Committed(ready) => ready,
                }
            } else {
                PreflightReady::direct(upstream)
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

    finish_failed_turn(&state, &request_id, &plan, guard, last_error_response)
}

fn finish_failed_turn(
    state: &HostState,
    request_id: &str,
    plan: &RoutePlan,
    mut guard: PreResponseGuard,
    last_error_response: Option<Failure>,
) -> Response<RespBody> {
    let Failure {
        status,
        content_type,
        headers,
        body,
        code,
        terminal_source,
    } = last_error_response.unwrap_or_else(|| Failure {
        status: StatusCode::BAD_GATEWAY,
        content_type: "application/json".to_owned(),
        headers: None,
        body: Bytes::from(
            json!({ "error": { "type": "upstream_error", "message": "All targets failed" } })
                .to_string(),
        ),
        code: Some("all_targets_failed".to_owned()),
        terminal_source: None,
    });
    let (_turn_guard, attempts) = guard.disarm();
    let usage = terminal_source.and_then(|_| attempts.last()?.usage.clone());
    record_non_stream_final(
        state,
        request_id,
        plan,
        status.as_u16(),
        terminal_source.map(|_| "failed".to_owned()),
        terminal_source.map(str::to_owned),
        code,
        usage,
        attempts,
    );
    build_passthrough_response(status, &content_type, request_id, headers.as_ref(), body)
}

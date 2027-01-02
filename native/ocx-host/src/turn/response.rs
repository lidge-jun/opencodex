//! Settlement before a response is streamed. Cancellation leaves the in-flight
//! attempt armed so the guard can record it when the handler exits.

use std::collections::BTreeMap;
use std::time::Instant;

use bytes::Bytes;
use hyper::header::RETRY_AFTER;
use hyper::{HeaderMap, Response, StatusCode};
use ocx_protocol::{TurnCoordinatorState, is_body_replay_veto};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::cool_failed_target;
use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::RespBody;
use crate::sse_helpers::{
    extract_error_code_from_json, extract_usage_from_json, is_retryable_http_status,
};
use crate::state::{AttemptLog, HostState};
use crate::turn_guard::{
    PreResponseGuard, build_passthrough_response, error_with_request_id, failed_attempt,
    header_content_type, policy_rejected_attempt, record_non_stream_final,
};
use crate::upstream_http::{UpstreamError, UpstreamResponse};

pub(super) fn cancelled(request_id: &str) -> Response<RespBody> {
    error_with_request_id(
        StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
        request_id,
        "client_cancel",
        "Client cancelled request",
    )
}

/// Keep the body and forwardable headers together through budget exhaustion.
pub(super) struct Failure {
    pub status: StatusCode,
    pub content_type: String,
    pub headers: Option<HeaderMap>,
    pub body: Bytes,
    pub code: Option<String>,
    pub terminal_source: Option<&'static str>,
}

impl Failure {
    pub(super) fn preflight(error: crate::sse_helpers::PreOutputSseError) -> Self {
        match Self::preflight_body(&error) {
            Ok(body) => Self {
                status: StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_GATEWAY),
                content_type: "application/json".to_owned(),
                headers: None,
                body: Bytes::from(body),
                code: error.code,
                terminal_source: Some(if error.is_bare {
                    "synthetic"
                } else {
                    "upstream"
                }),
            },
            Err(err) => {
                crate::diagnostics::emit(format!("Could not encode preflight failure: {err}"));
                Self::transport("upstream_error", "Could not encode upstream error")
            }
        }
    }

    fn preflight_body(
        error: &crate::sse_helpers::PreOutputSseError,
    ) -> serde_json::Result<Vec<u8>> {
        // TS preserves the field order of the provider error embedded in the client message.
        #[derive(serde::Serialize)]
        struct Envelope<T> {
            error: T,
        }
        #[derive(serde::Serialize)]
        struct ProviderBody<'a> {
            error: &'a ProviderError<'a>,
            response: Envelope<&'a ProviderError<'a>>,
        }
        #[derive(serde::Serialize)]
        struct ProviderError<'a> {
            r#type: &'a str,
            code: &'a str,
            message: &'a str,
        }
        #[derive(serde::Serialize)]
        struct ClientError<'a> {
            message: String,
            r#type: &'a str,
            code: &'a str,
        }

        let code = error.code.as_deref().unwrap_or("upstream_server_error");
        let kind = if error.status == 429 {
            "rate_limit_error"
        } else {
            "server_error"
        };
        let provider = ProviderError {
            r#type: kind,
            code,
            message: error.detail.as_deref().unwrap_or("Upstream stream error"),
        };
        let detail = serde_json::to_string(&ProviderBody {
            error: &provider,
            response: Envelope { error: &provider },
        })?;
        serde_json::to_vec(&Envelope {
            error: ClientError {
                message: format!("Provider error {}: {detail}", error.status),
                r#type: kind,
                code,
            },
        })
    }

    pub(super) fn serialization() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            ..Self::transport(
                "request_serialization_error",
                "Could not serialize upstream request",
            )
        }
    }

    fn transport(code: &str, message: &str) -> Self {
        let body =
            json!({ "error": { "type": "upstream_error", "code": code, "message": message } });
        Self {
            status: StatusCode::BAD_GATEWAY,
            content_type: "application/json".to_owned(),
            headers: None,
            body: Bytes::from(body.to_string()),
            code: Some(code.to_owned()),
            terminal_source: None,
        }
    }
}

pub(super) enum Outcome {
    Complete(Response<RespBody>),
    RetryLocal(Failure),
    NextTarget(Failure),
}

pub(super) struct Attempt<'a> {
    pub state: &'a HostState,
    pub plan: &'a RoutePlan,
    pub request_id: &'a str,
    pub target: &'a ResolvedTarget,
    pub ordinal: usize,
    pub started_at: Instant,
    pub guard: &'a mut PreResponseGuard,
    pub coord: &'a mut TurnCoordinatorState,
    pub has_more_local_retries: bool,
    pub has_more_targets: bool,
}

impl Attempt<'_> {
    fn retry(&self, failure: Failure) -> Outcome {
        if self.coord.can_replay() && self.has_more_local_retries {
            Outcome::RetryLocal(failure)
        } else {
            Outcome::NextTarget(failure)
        }
    }

    /// The upstream may already have accepted the POST. Never send it again.
    fn seal_failure(self, code: &str, response: Response<RespBody>) -> Outcome {
        self.coord.seal_non_replayable();
        self.guard.in_flight = None;
        self.guard.attempts.push(failed_attempt(
            self.ordinal,
            self.target,
            502,
            self.started_at,
            true,
            Some(code.to_owned()),
        ));
        let request_start = self.guard.request_start();
        let (_turn_guard, attempts) = self.guard.disarm();
        record_non_stream_final(
            self.state,
            self.request_id,
            request_start,
            self.plan,
            502,
            Some("failed".to_owned()),
            Some("synthetic".to_owned()),
            Some(code.to_owned()),
            None,
            attempts,
        );
        Outcome::Complete(response)
    }

    pub(super) fn transport_error(self, error: UpstreamError) -> Outcome {
        let code = match error {
            UpstreamError::Cancelled => return Outcome::Complete(cancelled(self.request_id)),
            UpstreamError::InvalidUrl(message) => {
                // Pre-connect policy rejection consumes no upstream send.
                let failure = Failure::transport("invalid_upstream_url", &message);
                self.guard.in_flight = None;
                self.guard.attempts.push(policy_rejected_attempt(
                    self.ordinal,
                    self.target,
                    502,
                    self.started_at,
                    failure.code.clone(),
                ));
                return Outcome::NextTarget(failure);
            }
            UpstreamError::AmbiguousSend(message) => {
                let code = "upstream_ambiguous_send";
                let failure = Failure::transport(code, &message);
                let response = build_passthrough_response(
                    failure.status,
                    &failure.content_type,
                    self.request_id,
                    None,
                    failure.body,
                );
                return self.seal_failure(code, response);
            }
            UpstreamError::Connect(_) => "upstream_connect_error",
            UpstreamError::Protocol(_) => "upstream_protocol_error",
        };
        self.guard.in_flight = None;
        self.guard.attempts.push(failed_attempt(
            self.ordinal,
            self.target,
            502,
            self.started_at,
            true,
            Some(code.to_owned()),
        ));
        self.retry(Failure::transport(code, &error.to_string()))
    }

    pub(super) async fn buffered(
        self,
        upstream: UpstreamResponse,
        cancel: &CancellationToken,
    ) -> Outcome {
        let status = upstream.status;
        let mut content_type = header_content_type(&upstream);
        let headers = upstream.headers.clone();
        let body = match upstream.collect_bytes(cancel).await {
            Ok(bytes) => bytes,
            Err(UpstreamError::Cancelled) => return Outcome::Complete(cancelled(self.request_id)),
            // Dropping a rejection body does not change the status's retry eligibility.
            Err(error) if !status.is_success() => {
                crate::diagnostics::emit(format!(
                    "Rejected upstream response ({status}) body read failed: {error}"
                ));
                let failure = Failure::transport(
                    "upstream_body_read_error",
                    "Could not read upstream rejection body",
                );
                content_type = failure.content_type;
                failure.body
            }
            Err(err) => {
                let response = error_with_request_id(
                    StatusCode::BAD_GATEWAY,
                    self.request_id,
                    "upstream_error",
                    &err.to_string(),
                );
                return self.seal_failure("upstream_reset", response);
            }
        };
        self.guard.in_flight = None;
        if !status.is_success() {
            return self.rejected(status, content_type, headers, body);
        }

        let usage = serde_json::from_slice::<Value>(&body)
            .ok()
            .as_ref()
            .and_then(extract_usage_from_json);
        self.guard.attempts.push(AttemptLog {
            ordinal: self.ordinal,
            provider: self.target.provider_id.clone(),
            model: self.target.model.clone(),
            adapter: self.target.provider.adapter.clone(),
            status: status.as_u16(),
            duration_ms: self.started_at.elapsed().as_millis() as u64,
            send_count: 1,
            recovery_kinds: Vec::new(),
            usage_status: if usage.is_some() {
                "reported"
            } else {
                "unreported"
            }
            .to_owned(),
            usage: usage.clone(),
            total_tokens: usage.as_ref().map(|u| u.total_tokens),
            stream_aborted: false,
            error_code: None,
            settled: true,
            extra: BTreeMap::new(),
        });
        let request_start = self.guard.request_start();
        let (_turn_guard, attempts) = self.guard.disarm();
        record_non_stream_final(
            self.state,
            self.request_id,
            request_start,
            self.plan,
            status.as_u16(),
            Some("completed".to_owned()),
            Some("upstream".to_owned()),
            None,
            usage,
            attempts,
        );
        Outcome::Complete(build_passthrough_response(
            status,
            &content_type,
            self.request_id,
            Some(&headers),
            body,
        ))
    }

    fn rejected(
        self,
        status: StatusCode,
        content_type: String,
        headers: HeaderMap,
        body: Bytes,
    ) -> Outcome {
        if let Ok(text) = std::str::from_utf8(&body)
            && is_body_replay_veto(text)
        {
            self.coord.seal_non_replayable();
        }
        let code = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| extract_error_code_from_json(&v));
        self.guard.attempts.push(failed_attempt(
            self.ordinal,
            self.target,
            status.as_u16(),
            self.started_at,
            false,
            code.clone(),
        ));
        if is_retryable_http_status(status.as_u16()) {
            if self.coord.can_replay() && (self.has_more_local_retries || self.has_more_targets) {
                return self.retry(Failure {
                    status,
                    content_type,
                    headers: Some(headers),
                    terminal_source: None,
                    body,
                    code,
                });
            }
            cool_failed_target(
                self.state,
                self.plan,
                self.target,
                headers.get(RETRY_AFTER),
                Some(status.as_u16()),
            );
        }
        let request_start = self.guard.request_start();
        let (_turn_guard, attempts) = self.guard.disarm();
        record_non_stream_final(
            self.state,
            self.request_id,
            request_start,
            self.plan,
            status.as_u16(),
            None,
            None,
            code,
            None,
            attempts,
        );
        Outcome::Complete(build_passthrough_response(
            status,
            &content_type,
            self.request_id,
            Some(&headers),
            body,
        ))
    }
}

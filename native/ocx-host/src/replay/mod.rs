#![forbid(unsafe_code)]

pub mod compare;
pub mod panic_guard;

use std::collections::VecDeque;

use ocx_protocol::{
    DispatchIntent, ExecutionBudgetPolicy, OutputCommitGateOptions, SendClass, TerminalBoundary,
    TurnCoordinatorState,
};
use serde::{Deserialize, Serialize};

use crate::replay::compare::{
    RawJson, ReplayDiff, build_diff, compare_raw_json, extract_usage_from_raw,
    extract_usage_from_sse, parse_sse_frames,
};

pub const WIRE_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayHttpRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayHttpResponse {
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: String,
    #[serde(default)]
    pub is_event_stream: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayUpstreamExchange {
    pub attempt: usize,
    pub request: ReplayHttpRequest,
    pub response: ReplayHttpResponse,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayRouteInfo {
    pub adapter: String,
    pub provider: String,
    pub model: String,
    pub requested_model: String,
    #[serde(default)]
    pub stream: bool,
    #[serde(default = "default_supported")]
    pub supported: bool,
}

fn default_supported() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTurnRecord {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub turn_id: String,
    pub route: ReplayRouteInfo,
    pub inbound: ReplayHttpRequest,
    #[serde(default)]
    pub upstream_exchanges: Vec<ReplayUpstreamExchange>,
    pub downstream: ReplayHttpResponse,
    #[serde(default)]
    pub expected_dispatches: Option<usize>,
}

fn default_schema_version() -> u32 {
    WIRE_SCHEMA_VERSION
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReplayOutcome {
    Match,
    Mismatch,
    Unsupported,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTurnResult {
    pub schema_version: u32,
    pub turn_id: String,
    pub outcome: ReplayOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    pub dispatch_count: usize,
    pub recorded_dispatch_count: usize,
    pub diffs: Vec<ReplayDiff>,
}

#[derive(Debug, Clone)]
pub struct ReplayDispatchRequest {
    pub target_key: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayTransportError {
    ExtraDispatch { attempted: usize, recorded: usize },
}

pub trait ReplayTransport {
    fn dispatch(
        &mut self,
        request: &ReplayDispatchRequest,
    ) -> Result<ReplayUpstreamExchange, ReplayTransportError>;
    fn connect_attempts(&self) -> usize;
    fn dispatch_count(&self) -> usize;
}

pub struct RecordedPlaybackTransport {
    recorded_total: usize,
    dispatched: usize,
    queue: VecDeque<ReplayUpstreamExchange>,
}

impl RecordedPlaybackTransport {
    pub fn new(exchanges: Vec<ReplayUpstreamExchange>) -> Self {
        let recorded_total = exchanges.len();
        Self {
            recorded_total,
            dispatched: 0,
            queue: VecDeque::from(exchanges),
        }
    }
}

impl ReplayTransport for RecordedPlaybackTransport {
    fn dispatch(
        &mut self,
        _request: &ReplayDispatchRequest,
    ) -> Result<ReplayUpstreamExchange, ReplayTransportError> {
        self.dispatched += 1;
        match self.queue.pop_front() {
            Some(exchange) => Ok(exchange),
            None => Err(ReplayTransportError::ExtraDispatch {
                attempted: self.dispatched,
                recorded: self.recorded_total,
            }),
        }
    }

    fn connect_attempts(&self) -> usize {
        0
    }

    fn dispatch_count(&self) -> usize {
        self.dispatched
    }
}

pub fn replay_turn(record: &ReplayTurnRecord) -> ReplayTurnResult {
    let mut transport = RecordedPlaybackTransport::new(record.upstream_exchanges.clone());
    replay_turn_with_transport(record, &mut transport)
}

pub fn replay_turn_with_transport<T: ReplayTransport>(
    record: &ReplayTurnRecord,
    transport: &mut T,
) -> ReplayTurnResult {
    let recorded_dispatch_count = record.upstream_exchanges.len();
    if !record.route.supported || record.route.adapter != "openai-responses" {
        return ReplayTurnResult {
            schema_version: WIRE_SCHEMA_VERSION,
            turn_id: record.turn_id.clone(),
            outcome: ReplayOutcome::Unsupported,
            unsupported_reason: Some(format!("unsupported_adapter:{}", record.route.adapter)),
            dispatch_count: 0,
            recorded_dispatch_count,
            diffs: Vec::new(),
        };
    }

    let Ok(mut inbound_json) = RawJson::parse(&record.inbound.body) else {
        return ReplayTurnResult {
            schema_version: WIRE_SCHEMA_VERSION,
            turn_id: record.turn_id.clone(),
            outcome: ReplayOutcome::Unsupported,
            unsupported_reason: Some("invalid_inbound_json".to_owned()),
            dispatch_count: 0,
            recorded_dispatch_count,
            diffs: Vec::new(),
        };
    };
    if inbound_json.as_object().is_none() {
        return ReplayTurnResult {
            schema_version: WIRE_SCHEMA_VERSION,
            turn_id: record.turn_id.clone(),
            outcome: ReplayOutcome::Unsupported,
            unsupported_reason: Some("inbound_body_not_object".to_owned()),
            dispatch_count: 0,
            recorded_dispatch_count,
            diffs: Vec::new(),
        };
    }

    let target_model = if record.route.model.trim().is_empty() {
        record.route.requested_model.clone()
    } else {
        record.route.model.clone()
    };
    inbound_json.set_object_key_preserving_order(
        "model",
        RawJson::String {
            raw: serde_json::to_string(&target_model).unwrap_or_else(|_| "\"\"".to_owned()),
            decoded: target_model.clone(),
        },
    );
    let expected_upstream_body = inbound_json.wire_text();
    let planned_dispatches = record
        .expected_dispatches
        .unwrap_or(recorded_dispatch_count.max(1));

    let mut coord = TurnCoordinatorState::with_config(
        ExecutionBudgetPolicy {
            max_total_model_sends: (planned_dispatches as u32).max(1),
            base_send_allowance: (planned_dispatches as u32).max(1),
            ..ExecutionBudgetPolicy::default()
        },
        OutputCommitGateOptions::default(),
    );
    let target_key = format!("{}/{}", record.route.provider, target_model);
    let mut diffs = Vec::new();
    let mut final_exchange: Option<ReplayUpstreamExchange> = None;

    for attempt_idx in 0..planned_dispatches {
        let send_class = if attempt_idx == 0 {
            SendClass::Initial
        } else {
            SendClass::Transient
        };
        if let Ok(permit) = coord.reserve_dispatch(&DispatchIntent::new(send_class, &target_key))
            && !coord.confirm_dispatch(&permit)
        {
            coord.release_dispatch(&permit);
            break;
        }
        let dispatch_req = ReplayDispatchRequest {
            target_key: target_key.clone(),
            body: expected_upstream_body.clone(),
        };
        match transport.dispatch(&dispatch_req) {
            Ok(exchange) => {
                compare_upstream_request(
                    attempt_idx,
                    &exchange.request.body,
                    &inbound_json,
                    &mut diffs,
                );
                final_exchange = Some(exchange);
            }
            Err(ReplayTransportError::ExtraDispatch {
                attempted,
                recorded,
            }) => {
                diffs.push(build_diff(
                    "extra_dispatch",
                    "up.request",
                    format!("/upstream/{attempt_idx}"),
                    "extra",
                    &recorded.to_string(),
                    &attempted.to_string(),
                    "replay attempted dispatch beyond recorded upstream exchanges",
                ));
                break;
            }
        }
    }

    if let Some(exchange) = final_exchange {
        compare_downstream(&exchange.response, &record.downstream, &mut diffs);
    }

    let outcome = if diffs.is_empty() {
        ReplayOutcome::Match
    } else {
        ReplayOutcome::Mismatch
    };

    ReplayTurnResult {
        schema_version: WIRE_SCHEMA_VERSION,
        turn_id: record.turn_id.clone(),
        outcome,
        unsupported_reason: None,
        dispatch_count: transport.dispatch_count(),
        recorded_dispatch_count,
        diffs,
    }
}

fn compare_upstream_request(
    attempt_idx: usize,
    recorded_ts_body: &str,
    expected_rust_json: &RawJson,
    diffs: &mut Vec<ReplayDiff>,
) {
    let base_ptr = format!("/upstream/{attempt_idx}/body");
    match RawJson::parse(recorded_ts_body) {
        Ok(ts_json) => {
            compare_raw_json("up.request", &base_ptr, &ts_json, expected_rust_json, diffs)
        }
        Err(_) => {
            if recorded_ts_body != expected_rust_json.wire_text() {
                diffs.push(build_diff(
                    "value_mismatch",
                    "up.request",
                    base_ptr,
                    "value",
                    recorded_ts_body,
                    &expected_rust_json.wire_text(),
                    "upstream request body differs",
                ));
            }
        }
    }
}

fn replay_upstream_sse_through_boundary(raw_sse: &str) -> String {
    let mut boundary = TerminalBoundary::new();
    let mut out = Vec::new();
    if let Ok(frames) = boundary.feed_observed(raw_sse.as_bytes()) {
        for frame in frames {
            out.extend_from_slice(&frame.frame.block);
            out.extend_from_slice(frame.frame.delimiter);
        }
    }
    if let Ok((tail, _close)) = boundary.finish_observed() {
        for frame in tail {
            out.extend_from_slice(&frame.frame.block);
            out.extend_from_slice(frame.frame.delimiter);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn compare_downstream(
    upstream_resp: &ReplayHttpResponse,
    recorded_downstream: &ReplayHttpResponse,
    diffs: &mut Vec<ReplayDiff>,
) {
    if upstream_resp.status != recorded_downstream.status {
        diffs.push(build_diff(
            "downstream_status",
            "down.events",
            "/client/status".to_owned(),
            "value",
            &recorded_downstream.status.to_string(),
            &upstream_resp.status.to_string(),
            "downstream status code differs from expected replay status",
        ));
    }

    if upstream_resp.is_event_stream || recorded_downstream.is_event_stream {
        compare_sse_downstream(upstream_resp, recorded_downstream, diffs);
    } else {
        compare_json_downstream(upstream_resp, recorded_downstream, diffs);
    }
}

fn compare_sse_downstream(
    upstream_resp: &ReplayHttpResponse,
    recorded_downstream: &ReplayHttpResponse,
    diffs: &mut Vec<ReplayDiff>,
) {
    let rust_replayed = replay_upstream_sse_through_boundary(&upstream_resp.body);
    let expected_frames = parse_sse_frames(&rust_replayed);
    let recorded_frames = parse_sse_frames(&recorded_downstream.body);

    let recorded_terminals: usize = recorded_frames
        .iter()
        .filter(|f| f.terminal_kind.is_some())
        .count();
    if recorded_terminals > 1 {
        diffs.push(build_diff(
            "duplicate_terminal",
            "down.events",
            "/client/events/terminal".to_owned(),
            "extra",
            &recorded_terminals.to_string(),
            "1",
            "duplicate terminal SSE event observed",
        ));
    }

    let expected_non_done: Vec<_> = expected_frames.iter().filter(|f| !f.is_done).collect();
    let recorded_non_done: Vec<_> = recorded_frames.iter().filter(|f| !f.is_done).collect();
    let max_len = expected_non_done.len().max(recorded_non_done.len());

    for idx in 0..max_len {
        let ptr = format!("/client/events/{idx}");
        match (recorded_non_done.get(idx), expected_non_done.get(idx)) {
            (Some(rec), Some(exp)) => {
                if rec.event_name != exp.event_name {
                    diffs.push(build_diff(
                        "sse_event_name",
                        "down.events",
                        format!("{ptr}/event"),
                        "value",
                        rec.event_name.as_deref().unwrap_or(""),
                        exp.event_name.as_deref().unwrap_or(""),
                        "SSE event name differs",
                    ));
                }
                match (RawJson::parse(&rec.data), RawJson::parse(&exp.data)) {
                    (Ok(rec_json), Ok(exp_json)) => {
                        compare_raw_json(
                            "down.events",
                            &format!("{ptr}/data"),
                            &rec_json,
                            &exp_json,
                            diffs,
                        );
                    }
                    _ if rec.data != exp.data => {
                        diffs.push(build_diff(
                            "sse_event_data",
                            "down.events",
                            format!("{ptr}/data"),
                            "value",
                            &rec.data,
                            &exp.data,
                            "SSE event payload differs",
                        ));
                    }
                    _ => {}
                }
            }
            (None, Some(exp)) => {
                diffs.push(build_diff(
                    "missing_sse_event",
                    "down.events",
                    ptr,
                    "missing",
                    "",
                    exp.event_name.as_deref().unwrap_or(&exp.data),
                    "expected SSE event missing from downstream stream",
                ));
            }
            (Some(rec), None) => {
                if rec.terminal_kind.is_none() || recorded_terminals <= 1 {
                    diffs.push(build_diff(
                        "extra_sse_event",
                        "down.events",
                        ptr,
                        "extra",
                        rec.event_name.as_deref().unwrap_or(&rec.data),
                        "",
                        "unexpected extra SSE event in downstream stream",
                    ));
                }
            }
            (None, None) => {}
        }
    }

    let expected_usage = extract_usage_from_sse(&expected_frames);
    let recorded_usage = extract_usage_from_sse(&recorded_frames);
    compare_usage(recorded_usage.as_ref(), expected_usage.as_ref(), diffs);
}

fn compare_json_downstream(
    upstream_resp: &ReplayHttpResponse,
    recorded_downstream: &ReplayHttpResponse,
    diffs: &mut Vec<ReplayDiff>,
) {
    match (
        RawJson::parse(&recorded_downstream.body),
        RawJson::parse(&upstream_resp.body),
    ) {
        (Ok(rec_json), Ok(exp_json)) => {
            compare_raw_json("down.events", "/client/body", &rec_json, &exp_json, diffs);
            compare_usage(
                extract_usage_from_raw(&rec_json),
                extract_usage_from_raw(&exp_json),
                diffs,
            );
        }
        _ if recorded_downstream.body != upstream_resp.body => {
            diffs.push(build_diff(
                "value_mismatch",
                "down.events",
                "/client/body".to_owned(),
                "value",
                &recorded_downstream.body,
                &upstream_resp.body,
                "downstream body differs",
            ));
        }
        _ => {}
    }
}

fn compare_usage(
    recorded_usage: Option<&RawJson>,
    expected_usage: Option<&RawJson>,
    diffs: &mut Vec<ReplayDiff>,
) {
    match (recorded_usage, expected_usage) {
        (None, Some(exp)) => {
            diffs.push(build_diff(
                "missing_usage",
                "usage.row",
                "/usage".to_owned(),
                "missing",
                "",
                &exp.wire_text(),
                "usage block present in upstream terminal but missing downstream",
            ));
        }
        (Some(rec), Some(exp)) => {
            compare_raw_json("usage.row", "/usage", rec, exp, diffs);
        }
        _ => {}
    }
}

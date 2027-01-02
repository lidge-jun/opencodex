use bytes::Bytes;
use http_body::Frame;
use ocx_protocol::{
    BoundaryClose, CommitDecision, CommitReason, OutputCommitGate, SseDecoder, SseFrame, SseRecord,
    TerminalBoundary, TurnCoordinatorState, is_body_replay_veto,
};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::relay::LiveRelayContext;
use crate::sse_helpers::{
    BareErrorEvidence, classify_pre_output_sse_error, extract_bare_error_evidence,
    extract_error_code_from_json, extract_error_status_from_json, extract_error_type_from_json,
    extract_incomplete_reason_from_json, extract_usage_from_json, frame_to_bytes,
    is_bare_error_event, status_for_terminal, synthetic_adapter_eof_sse,
    synthetic_bare_error_failed_sse, synthetic_stall_timeout_sse, synthetic_upstream_reset_sse,
    terminal_kind_str,
};
use crate::state::{AttemptLog, RequestLogEntry, UsageTotals, compute_spend, now_iso8601_utc};

pub enum Settlement {
    Cancelled,
    Terminal {
        status: u16,
        terminal_status: Option<String>,
        terminal_source: Option<String>,
        error_code: Option<String>,
        stream_aborted: bool,
    },
}

pub async fn send_chunk(
    tx: &mpsc::Sender<Result<Frame<Bytes>, std::io::Error>>,
    cancel: &CancellationToken,
    bytes: Bytes,
) -> bool {
    if bytes.is_empty() {
        return true;
    }
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        res = tx.send(Ok(Frame::data(bytes))) => res.is_ok(),
    }
}

/// CR-R2#5: Classify terminal frames via `ocx_protocol::TerminalBoundary` so
/// host detection matches `scan_terminal_json` even when numbers overflow `f64` (e.g. `1e400`).
pub fn is_responses_terminal_raw(raw: &[u8]) -> bool {
    let mut probe = TerminalBoundary::new();
    let _ = probe.feed(raw);
    if probe.terminal_seen().is_some() {
        return true;
    }
    let _ = probe.finish_eof();
    probe.terminal_seen().is_some()
}

/// Fast-path `serde_json::from_str`; on error (e.g. an out-of-range JSON number
/// like `1e400` that `ocx-protocol`'s scanner accepts), replaces only valid
/// overflowing JSON numeric literals with `null` and retries so usage/error fields survive.
pub(crate) fn parse_json_lenient(data: &str) -> Option<serde_json::Value> {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(data) {
        return Some(val);
    }
    let sanitized = sanitize_out_of_range_json_numbers(data);
    serde_json::from_str::<serde_json::Value>(&sanitized).ok()
}

fn sanitize_out_of_range_json_numbers(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_str = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            if b == b'\\' && i < bytes.len() {
                let esc = input[i..].chars().next().unwrap();
                out.push(esc);
                i += esc.len_utf8();
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        if b == b'"' {
            in_str = true;
            out.push('"');
            i += 1;
            continue;
        }
        if b == b'-' || b.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < bytes.len()
                && matches!(bytes[i], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
            {
                i += 1;
            }
            let token = &input[start..i];
            // Only a token that is a JSON number may become null; anything else stays
            // as written so serde rejects it the way JSON.parse would.
            if is_json_number_grammar(token) && token.parse::<f64>().is_ok_and(|n| !n.is_finite()) {
                out.push_str("null");
            } else {
                out.push_str(token);
            }
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// RFC 8259 `number`: `-? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?`.
fn is_json_number_grammar(token: &str) -> bool {
    let b = token.as_bytes();
    let digits_from = |mut i: usize| {
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        i
    };
    let mut i = usize::from(b.first() == Some(&b'-'));
    i = match b.get(i) {
        Some(b'0') => i + 1,
        Some(b'1'..=b'9') => digits_from(i + 1),
        _ => return false,
    };
    if b.get(i) == Some(&b'.') {
        let end = digits_from(i + 1);
        if end == i + 1 {
            return false;
        }
        i = end;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let end = digits_from(i);
        if end == i {
            return false;
        }
        i = end;
    }
    i == b.len()
}

pub(crate) fn decode_frame(
    decoder: &mut SseDecoder,
    coord: &mut TurnCoordinatorState,
    raw: &[u8],
) -> Option<Vec<SseRecord>> {
    match decoder.feed(raw) {
        Ok(records) => Some(records),
        Err(error) => {
            crate::diagnostics::emit(format!("SSE observation failed: {error}"));
            coord.seal_non_replayable();
            *decoder = SseDecoder::with_options(decoder.options());
            None
        }
    }
}

/// Observe one relayed SSE frame. `retryable_pre_output` becomes true on the evidence
/// preflight fails over on (a retryable error before any committed output, with replay
/// still allowed) and false again once semantic output follows it.
#[allow(clippy::too_many_arguments)]
pub fn observe_relayed_frame(
    decoder: &mut SseDecoder,
    coord: &mut TurnCoordinatorState,
    observed_usage: &mut Option<UsageTotals>,
    bare_error: &mut Option<BareErrorEvidence>,
    terminal_error_type: &mut Option<String>,
    terminal_error_code: &mut Option<String>,
    terminal_error_status: &mut Option<u16>,
    incomplete_reason: &mut Option<String>,
    retryable_pre_output: &mut bool,
    raw_frame: &[u8],
) {
    let Some(records) = decode_frame(decoder, coord, raw_frame) else {
        *retryable_pre_output = false;
        return;
    };
    for rec in records {
        let SseRecord::Event(ev) = rec else {
            continue;
        };
        if ev.data.trim() == "[DONE]" {
            continue;
        }
        let committed_before = coord.is_output_committed();
        // A bare error commits the opaque-event gate when observed, so replay eligibility
        // (header or earlier body veto) is read first, as preflight does.
        let replayable_before = coord.can_replay();
        let decision = coord.observe_sse_event(ev.event.as_deref(), &ev.data, raw_frame.len());
        if !committed_before
            && is_retryable_pre_output_error(
                ev.event.as_deref(),
                &ev.data,
                &decision,
                replayable_before,
                coord.can_replay(),
            )
        {
            *retryable_pre_output = true;
        } else if *retryable_pre_output && is_semantic_output(&ev.data) {
            *retryable_pre_output = false;
        }
        if let Some(bare) = extract_bare_error_evidence(ev.event.as_deref(), &ev.data) {
            *bare_error = Some(bare);
        }
        if let Some(parsed) = parse_json_lenient(&ev.data) {
            if let Some(u) = extract_usage_from_json(&parsed) {
                *observed_usage = Some(u);
            }
            let ev_type = parsed.get("type").and_then(|v| v.as_str());
            if ev_type == Some("response.incomplete") {
                *incomplete_reason = extract_incomplete_reason_from_json(&parsed);
                if let Some(st) = extract_error_status_from_json(&parsed) {
                    *terminal_error_status = Some(st);
                }
            }
            if ev_type == Some("response.failed") {
                if let Some(ty) = extract_error_type_from_json(&parsed) {
                    *terminal_error_type = Some(ty);
                }
                if let Some(code) = extract_error_code_from_json(&parsed) {
                    *terminal_error_code = Some(code);
                }
                if let Some(st) = extract_error_status_from_json(&parsed) {
                    *terminal_error_status = Some(st);
                }
            }
        }
    }
}

/// `replayUnsafe` (or `replay_unsafe`) on the frame or its `response`.
pub(crate) fn json_is_replay_unsafe(val: &Value) -> bool {
    let check = |obj: &Value| {
        obj.get("replayUnsafe")
            .or_else(|| obj.get("replay_unsafe"))
            .is_some_and(|v| v.as_bool() != Some(false))
    };
    check(val) || val.get("response").is_some_and(check)
}

/// Preflight's failover test for one event observed before any committed output: a
/// bare error seen while replay was still allowed that is neither vetoed nor
/// replay-unsafe, or a typed event the commit gate holds with replay still allowed,
/// classified as a retryable pre-output error.
fn is_retryable_pre_output_error(
    event: Option<&str>,
    data: &str,
    decision: &CommitDecision,
    replayable_before: bool,
    replayable_after: bool,
) -> bool {
    let parsed = parse_json_lenient(data);
    let ev_type = parsed
        .as_ref()
        .and_then(|v| v.get("type"))
        .and_then(Value::as_str);
    if is_bare_error_event(event, ev_type) {
        if !replayable_before
            || is_body_replay_veto(data)
            || parsed.as_ref().is_some_and(json_is_replay_unsafe)
        {
            return false;
        }
    } else if !matches!(decision, CommitDecision::Hold) || !replayable_after {
        return false;
    }
    classify_pre_output_sse_error(event, data).is_some_and(|err| err.retryable)
}

/// Whether this payload alone commits the output gate as semantic output (text,
/// tool calls, a terminal carrying output), judged by a fresh gate.
fn is_semantic_output(data: &str) -> bool {
    matches!(
        OutputCommitGate::new().observe_payload(data),
        CommitDecision::Committed(CommitReason::OutputEvent(_))
    )
}

/// Observe and flush tail SSE frames to the client.
/// Returns `false` if the client disconnected BEFORE any terminal frame was delivered (CR#9).
pub async fn flush_tail_frames(
    ctx: &mut LiveRelayContext,
    tail_frames: Vec<SseFrame>,
    terminal_sent_to_client: &mut bool,
) -> bool {
    for f in tail_frames {
        let raw = frame_to_bytes(&f);
        let is_term = !f.continuation && is_responses_terminal_raw(&raw);
        if !f.continuation {
            observe_relayed_frame(
                &mut ctx.decoder,
                &mut ctx.coord,
                &mut ctx.observed_usage,
                &mut ctx.bare_error,
                &mut ctx.terminal_error_type,
                &mut ctx.terminal_error_code,
                &mut ctx.terminal_error_status,
                &mut ctx.incomplete_reason,
                &mut ctx.retryable_pre_output_error,
                &raw,
            );
        }
        if send_chunk(&ctx.tx, &ctx.cancel, raw).await {
            if is_term {
                *terminal_sent_to_client = true;
            }
        } else if !*terminal_sent_to_client {
            return false;
        } else {
            break;
        }
    }
    true
}

pub async fn settle_synthetic_error(
    ctx: &mut LiveRelayContext,
    reset_detail: Option<&str>,
    stall_timeout: bool,
    terminal_sent_to_client: bool,
) -> Settlement {
    let include_done = !ctx.boundary.done_emitted();
    // CR-R2#6: Report idle timeout as 504 when the live deadline ended the stream,
    // even if a bare error event arrived earlier before the upstream went silent.
    if stall_timeout {
        let synth = synthetic_stall_timeout_sse(include_done);
        if !send_chunk(&ctx.tx, &ctx.cancel, synth).await && !terminal_sent_to_client {
            return Settlement::Cancelled;
        }
        return Settlement::Terminal {
            status: 504,
            terminal_status: Some("failed".to_owned()),
            terminal_source: Some("synthetic".to_owned()),
            error_code: Some("upstream_stall_timeout".to_owned()),
            stream_aborted: true,
        };
    }
    if let Some(bare) = ctx.bare_error.as_ref() {
        let synth = synthetic_bare_error_failed_sse(bare, include_done);
        // CR#9: If client disconnected before synthetic terminal was delivered, classify 499.
        if !send_chunk(&ctx.tx, &ctx.cancel, synth).await && !terminal_sent_to_client {
            return Settlement::Cancelled;
        }
        return Settlement::Terminal {
            status: bare.status,
            terminal_status: Some("failed".to_owned()),
            terminal_source: Some("synthetic".to_owned()),
            error_code: Some(bare.code.clone()),
            stream_aborted: true,
        };
    }
    let synth = synthetic_upstream_reset_sse(reset_detail, include_done);
    if !send_chunk(&ctx.tx, &ctx.cancel, synth).await && !terminal_sent_to_client {
        return Settlement::Cancelled;
    }
    Settlement::Terminal {
        status: 502,
        terminal_status: Some("failed".to_owned()),
        terminal_source: Some("synthetic".to_owned()),
        error_code: Some("upstream_reset".to_owned()),
        stream_aborted: true,
    }
}

pub async fn settle_eof_close(
    ctx: &mut LiveRelayContext,
    close: BoundaryClose,
    reset_detail: Option<&str>,
    stall_timeout: bool,
    terminal_sent_to_client: bool,
) -> Settlement {
    match close {
        BoundaryClose::Complete { terminal, .. } => {
            let status = status_for_terminal(
                terminal,
                ctx.terminal_error_status,
                ctx.terminal_error_type.as_deref(),
                ctx.terminal_error_code.as_deref(),
                ctx.incomplete_reason.as_deref(),
            );
            Settlement::Terminal {
                status,
                terminal_status: Some(terminal_kind_str(terminal).to_owned()),
                terminal_source: Some("upstream".to_owned()),
                error_code: ctx.terminal_error_code.clone(),
                stream_aborted: false,
            }
        }
        BoundaryClose::IncompleteEof { .. } => {
            let include_done = !ctx.boundary.done_emitted();
            if let Some(bare) = ctx.bare_error.as_ref() {
                let synth = synthetic_bare_error_failed_sse(bare, include_done);
                if !send_chunk(&ctx.tx, &ctx.cancel, synth).await && !terminal_sent_to_client {
                    return Settlement::Cancelled;
                }
                Settlement::Terminal {
                    status: bare.status,
                    terminal_status: Some("failed".to_owned()),
                    terminal_source: Some("synthetic".to_owned()),
                    error_code: Some(bare.code.clone()),
                    stream_aborted: false,
                }
            } else {
                let synth = synthetic_adapter_eof_sse(include_done);
                if !send_chunk(&ctx.tx, &ctx.cancel, synth).await && !terminal_sent_to_client {
                    return Settlement::Cancelled;
                }
                Settlement::Terminal {
                    status: 502,
                    terminal_status: Some("incomplete".to_owned()),
                    terminal_source: Some("synthetic".to_owned()),
                    error_code: Some("adapter_eof".to_owned()),
                    stream_aborted: false,
                }
            }
        }
        BoundaryClose::MidStreamReset { .. } => {
            settle_synthetic_error(ctx, reset_detail, stall_timeout, terminal_sent_to_client).await
        }
    }
}

pub fn record_cancelled_relay(ctx: LiveRelayContext) {
    let mut attempts = ctx.prior_attempts;
    attempts.push(AttemptLog {
        ordinal: ctx.attempt_ordinal,
        provider: ctx.target.provider_id,
        model: ctx.target.model,
        adapter: ctx.target.provider.adapter,
        status: 499,
        duration_ms: ctx.attempt_start.elapsed().as_millis() as u64,
        send_count: 1,
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted: true,
        error_code: Some("client_cancel".to_owned()),
        settled: true,
    });
    let spend = compute_spend(&attempts);
    ctx.state.record_request(RequestLogEntry {
        request_id: ctx.request_id.clone(),
        logical_request_id: ctx.request_id,
        timestamp: now_iso8601_utc(),
        provider: ctx.log_provider,
        model: ctx.log_model,
        requested_model: ctx.requested_model,
        status: 499,
        terminal_status: None,
        close_reason: "client_cancel".to_owned(),
        error_code: Some("client_cancel".to_owned()),
        terminal_source: None,
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        attempts,
        spend: Some(spend),
    });
}

pub fn record_terminal_relay(
    ctx: LiveRelayContext,
    status: u16,
    terminal_status: Option<String>,
    terminal_source: Option<String>,
    error_code: Option<String>,
    stream_aborted: bool,
) {
    let (usage_status, usage, total_tokens) = match ctx.observed_usage {
        Some(u) => {
            let total = u.total_tokens;
            ("reported".to_owned(), Some(u), Some(total))
        }
        None => ("unreported".to_owned(), None, None),
    };

    let mut attempts = ctx.prior_attempts;
    attempts.push(AttemptLog {
        ordinal: ctx.attempt_ordinal,
        provider: ctx.target.provider_id,
        model: ctx.target.model,
        adapter: ctx.target.provider.adapter,
        status,
        duration_ms: ctx.attempt_start.elapsed().as_millis() as u64,
        send_count: 1,
        usage_status: usage_status.clone(),
        usage: usage.clone(),
        total_tokens,
        stream_aborted,
        error_code: error_code.clone(),
        settled: true,
    });
    let spend = compute_spend(&attempts);
    ctx.state.record_request(RequestLogEntry {
        request_id: ctx.request_id.clone(),
        logical_request_id: ctx.request_id,
        timestamp: now_iso8601_utc(),
        provider: ctx.log_provider,
        model: ctx.log_model,
        requested_model: ctx.requested_model,
        status,
        terminal_status,
        close_reason: "terminal".to_owned(),
        error_code,
        terminal_source,
        usage_status,
        usage,
        total_tokens,
        attempts,
        spend: Some(spend),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overflowing_number_is_replaced_only_when_it_is_valid_json_grammar() {
        let parsed = parse_json_lenient(r#"{"a":1e400,"b":-1E+400,"c":2}"#).unwrap();
        assert!(parsed["a"].is_null() && parsed["b"].is_null());
        assert_eq!(parsed["c"], 2);
        // JSON.parse rejects these; replacing them with null would accept invalid JSON.
        for invalid in [
            r#"{"a":01e400}"#,
            r#"{"a":1.e400}"#,
            r#"{"a":-.5e999}"#,
            r#"{"a":1e+400.5}"#,
            r#"{"a":-01e999}"#,
        ] {
            assert!(parse_json_lenient(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn decode_failure_seals_replay_and_clears_cooldown() {
        let mut decoder = SseDecoder::with_options(ocx_protocol::SseDecoderOptions {
            max_event_bytes: 3,
            ..Default::default()
        });
        let mut coord = TurnCoordinatorState::new();
        let mut retry = true;
        observe_relayed_frame(
            &mut decoder,
            &mut coord,
            &mut None,
            &mut None,
            &mut None,
            &mut None,
            &mut None,
            &mut None,
            &mut retry,
            b"data: 1234\n\n",
        );
        assert!(!coord.can_replay());
        assert!(!retry);
        assert!(decoder.feed(b"data: ok\n\n").is_ok());
    }
}

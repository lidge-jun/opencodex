use std::collections::BTreeMap;

use bytes::Bytes;
use http_body::Frame;
use ocx_protocol::{
    BoundaryClose, CommitDecision, ObservedFrame, TerminalKind, TurnCoordinatorState,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::relay::LiveRelayContext;
use crate::sse_helpers::{
    BareErrorEvidence, HeldFrame, PreOutputSseError, classify_pre_output_sse_error,
    extract_bare_error_evidence, status_for_terminal, synthetic_adapter_eof_sse,
    synthetic_bare_error_failed_sse, synthetic_stall_timeout_sse, synthetic_upstream_reset_sse,
    terminal_kind_str,
};
use crate::state::{AttemptLog, RequestLogEntry, UsageTotals, compute_spend, unix_now_ms};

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

#[derive(Default)]
pub struct RelayEvidence {
    pub observed_usage: Option<UsageTotals>,
    pub bare_error: Option<BareErrorEvidence>,
    pub terminal_error_type: Option<String>,
    pub terminal_error_code: Option<String>,
    pub terminal_error_status: Option<u16>,
    pub incomplete_reason: Option<String>,
    pub retryable_pre_output_error: bool,
}

impl RelayEvidence {
    pub(crate) fn apply(
        &mut self,
        coord: &mut TurnCoordinatorState,
        frame: &ObservedFrame,
        preflight: bool,
    ) -> Result<bool, PreOutputSseError> {
        if frame.named_without_data && preflight {
            coord.seal_non_replayable();
            return Ok(true);
        }
        let Some(event) = &frame.event else {
            return Ok(false);
        };
        if let Some(u) = &event.usage {
            self.observed_usage = Some(UsageTotals::from_counts(u.input, u.output, u.total));
        }
        let error = event.error.as_deref();
        if let Some(e) = error {
            if let Some(bare) = extract_bare_error_evidence(e) {
                self.bare_error = Some(bare);
            } else {
                self.terminal_error_status = e.status;
                if frame.terminal == Some(TerminalKind::Incomplete) {
                    self.incomplete_reason.clone_from(&e.incomplete_reason);
                } else {
                    self.terminal_error_type.clone_from(&e.error_type);
                    self.terminal_error_code.clone_from(&e.code);
                }
            }
        }

        let before = !coord.is_output_committed() && coord.can_replay();
        let retry = error
            .filter(|e| e.bare || frame.terminal == Some(TerminalKind::Failed))
            .and_then(classify_pre_output_sse_error)
            .filter(|e| e.retryable);
        // A final bare error can still yield to output during the preflight grace period.
        let bare_retry =
            before && event.bare_retry_eligible && !event.body_veto && !event.replay_unsafe;
        if preflight
            && bare_retry
            && let Some(e) = &retry
            && e.is_bare
        {
            self.retryable_pre_output_error = true;
            return Err(e.clone());
        }
        let bytes = frame.frame.block.len() + frame.frame.delimiter.len();
        let decision = coord.observe_event(event, bytes);
        let held = matches!(decision, CommitDecision::Hold) && coord.can_replay();
        if let Some(err) = retry
            && (if err.is_bare { bare_retry } else { held })
        {
            self.retryable_pre_output_error = true;
            if preflight {
                return Err(err);
            }
        } else if event.semantic_output || frame.terminal.is_some() {
            self.retryable_pre_output_error = false;
        }
        Ok(!held || frame.terminal.is_some())
    }
}

/// Observe and flush SSE frames to the client.
/// Returns `false` if the client disconnected BEFORE any terminal frame was delivered (CR#9).
pub async fn relay_frames(
    ctx: &mut LiveRelayContext,
    tail_frames: Vec<ObservedFrame>,
    terminal_sent_to_client: &mut bool,
) -> bool {
    for f in tail_frames {
        let _ = ctx.evidence.apply(&mut ctx.coord, &f, false);
        let HeldFrame {
            bytes: raw,
            terminal: is_term,
        } = f.into();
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
    if let Some(bare) = ctx.evidence.bare_error.as_ref() {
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
                ctx.evidence.terminal_error_status,
                ctx.evidence.terminal_error_type.as_deref(),
                ctx.evidence.terminal_error_code.as_deref(),
                ctx.evidence.incomplete_reason.as_deref(),
            );
            Settlement::Terminal {
                status,
                terminal_status: Some(terminal_kind_str(terminal).to_owned()),
                terminal_source: Some("upstream".to_owned()),
                error_code: ctx.evidence.terminal_error_code.clone(),
                stream_aborted: false,
            }
        }
        BoundaryClose::IncompleteEof { .. } => {
            let include_done = !ctx.boundary.done_emitted();
            if let Some(bare) = ctx.evidence.bare_error.as_ref() {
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
        recovery_kinds: Vec::new(),
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        stream_aborted: true,
        error_code: Some("client_cancel".to_owned()),
        settled: true,
        extra: BTreeMap::new(),
    });
    let spend = compute_spend(&attempts);
    ctx.state.record_request(RequestLogEntry {
        request_id: ctx.request_id.clone(),
        logical_request_id: Some(ctx.request_id),
        timestamp: unix_now_ms(),
        provider: ctx.log_provider,
        model: ctx.log_model,
        requested_model: Some(ctx.requested_model),
        status: 499,
        duration_ms: ctx.request_start.elapsed().as_millis() as u64,
        terminal_status: None,
        close_reason: Some("client_cancel".to_owned()),
        error_code: Some("client_cancel".to_owned()),
        terminal_source: None,
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        attempts,
        spend: Some(spend),
        extra: BTreeMap::new(),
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
    let (usage_status, usage, total_tokens) = match ctx.evidence.observed_usage {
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
        recovery_kinds: Vec::new(),
        usage_status: usage_status.clone(),
        usage: usage.clone(),
        total_tokens,
        stream_aborted,
        error_code: error_code.clone(),
        settled: true,
        extra: BTreeMap::new(),
    });
    let spend = compute_spend(&attempts);
    ctx.state.record_request(RequestLogEntry {
        request_id: ctx.request_id.clone(),
        logical_request_id: Some(ctx.request_id),
        timestamp: unix_now_ms(),
        provider: ctx.log_provider,
        model: ctx.log_model,
        requested_model: Some(ctx.requested_model),
        status,
        duration_ms: ctx.request_start.elapsed().as_millis() as u64,
        terminal_status,
        close_reason: Some("terminal".to_owned()),
        error_code,
        terminal_source,
        usage_status,
        usage,
        total_tokens,
        attempts,
        spend: Some(spend),
        extra: BTreeMap::new(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use ocx_protocol::TerminalBoundary;

    #[test]
    fn overflowing_number_is_replaced_only_when_it_is_valid_json_grammar() {
        for (input, terminal) in [
            ("1e400", true),
            ("-1E+400", true),
            ("01e400", false),
            ("1.e400", false),
            ("-.5e999", false),
            ("1e+400.5", false),
            ("-01e999", false),
        ] {
            let raw = format!(
                "data: {{\"type\":\"response.completed\",\"a\":{input},\"usage\":{{\"total_tokens\":2}}}}\n\n"
            );
            let frame = TerminalBoundary::new()
                .feed_observed(raw.as_bytes())
                .unwrap()
                .remove(0);
            assert_eq!(frame.terminal.is_some(), terminal);
            assert_eq!(
                frame.event.unwrap().usage.and_then(|u| u.total),
                terminal.then_some(2)
            );
        }
    }

    #[test]
    fn semantic_output_after_bare_error_clears_cooldown_and_keeps_replay_sealed() {
        let mut coord = TurnCoordinatorState::new();
        let mut evidence = RelayEvidence::default();
        let frames = TerminalBoundary::new().feed_observed(
            b"data: {\"type\":\"error\",\"status\":503}\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"x\"}\n\n"
        ).unwrap();
        evidence.apply(&mut coord, &frames[0], false).unwrap();
        assert!(evidence.retryable_pre_output_error);
        evidence.apply(&mut coord, &frames[1], false).unwrap();
        assert!(!coord.can_replay());
        assert!(!evidence.retryable_pre_output_error);
    }
}

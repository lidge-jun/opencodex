//! Red-to-Green regression tests for Audit-1 residual parity findings:
//! - P1-PROTO-5: `TerminalBoundary::on_mid_stream_reset` flushes buffered complete terminal
//! - P1-PROTO-6: `OutputCommitGate` non-replayable upstream codes + `content_filter`
//! - P1-PROTO-8: `is_body_replay_veto` removes fake `upstream_replay_refused` & traverses `error.last_error`

use ocx_protocol::{
    BoundaryClose, CommitDecision, OutputCommitGate, SealReason, TerminalBoundary, TerminalKind,
    TurnCoordinatorState, is_body_replay_veto,
};

#[test]
fn p1_proto_5_mid_stream_reset_flushes_buffered_unterminated_terminal() {
    let mut b = TerminalBoundary::new();
    let out = b
        .feed(br#"data: {"type":"response.completed","response":{"id":"r1","output":[]}}"#)
        .unwrap();
    assert!(out.is_empty());
    assert_eq!(b.terminal_seen(), None);

    let (flushed, close) = b.on_mid_stream_reset();
    assert_eq!(flushed.len(), 2);
    assert_eq!(
        flushed[0].block,
        br#"data: {"type":"response.completed","response":{"id":"r1","output":[]}}"#
    );
    assert_eq!(flushed[1].block, b"data: [DONE]");
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Completed));
    assert_eq!(
        close,
        BoundaryClose::Complete {
            terminal: TerminalKind::Completed,
            synthetic_done: true,
        }
    );

    // Cyber-policy error buffered without trailing delimiter also settles as Failed terminal.
    let mut policy_b = TerminalBoundary::new();
    policy_b
        .feed(br#"data: {"type":"error","code":"cyber_policy","message":"blocked"}"#)
        .unwrap();
    let (p_out, p_close) = policy_b.on_mid_stream_reset();
    assert_eq!(p_out.len(), 2);
    assert!(
        std::str::from_utf8(&p_out[0].block)
            .unwrap()
            .contains("response.failed")
    );
    assert_eq!(p_out[1].block, b"data: [DONE]");
    assert_eq!(
        p_close,
        BoundaryClose::Complete {
            terminal: TerminalKind::Failed,
            synthetic_done: true,
        }
    );

    // Ordinary incomplete non-terminal partial bytes still report MidStreamReset.
    let mut partial_b = TerminalBoundary::new();
    partial_b
        .feed(b"data: {\"type\":\"response.created\"}\n\ndata: partial")
        .unwrap();
    let (r_out, r_close) = partial_b.on_mid_stream_reset();
    assert!(r_out.is_empty());
    assert_eq!(
        r_close,
        BoundaryClose::MidStreamReset {
            had_frames: true,
            had_partial_bytes: true,
        }
    );
}

#[test]
fn p1_proto_6_commit_gate_blocks_non_replayable_upstream_codes_on_failed_and_incomplete() {
    for (payload, expected_kind) in [
        (
            r#"{"type":"response.failed","response":{"output":[],"error":{"code":"upstream_no_response"}}}"#,
            TerminalKind::Failed,
        ),
        (
            r#"{"type":"response.failed","response":{"output":[],"error":{"code":"upstream_closed_before_response"}}}"#,
            TerminalKind::Failed,
        ),
        (
            r#"{"type":"response.incomplete","code":"upstream_no_response","response":{"output":[]}}"#,
            TerminalKind::Incomplete,
        ),
        (
            r#"{"type":"response.incomplete","response":{"output":[],"error":{"code":"upstream_closed_before_response"}}}"#,
            TerminalKind::Incomplete,
        ),
        (
            r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"content_filter"}}}"#,
            TerminalKind::Incomplete,
        ),
    ] {
        let mut gate = OutputCommitGate::new();
        assert_eq!(
            gate.observe_payload(payload),
            CommitDecision::AcceptedTerminal(expected_kind),
            "{payload}"
        );
        assert!(!gate.is_committed());

        let mut coord = TurnCoordinatorState::new();
        assert_eq!(
            coord.observe_sse_event(None, payload, payload.len()),
            CommitDecision::AcceptedTerminal(expected_kind)
        );
        assert!(!coord.can_replay());
        assert_eq!(coord.seal().refusal(), Some(SealReason::NonReplayable));
    }
}

#[test]
fn p1_proto_8_body_replay_veto_matches_ts_codes_and_traverses_error_last_error() {
    // Fabricated non-TS code `upstream_replay_refused` must NOT seal as body veto.
    assert!(!is_body_replay_veto(
        r#"{"error":{"code":"upstream_replay_refused","message":"synthetic"}}"#
    ));
    // Non-replayable upstream codes that are not `isReplayRefusalCode` do not seal `body-veto`
    // in `turn-replay-receipt.ts` (they are blocked by `failedTerminalReplayVerdict` instead).
    assert!(!is_body_replay_veto(
        r#"{"type":"response.failed","response":{"output":[],"error":{"code":"upstream_no_response"}}}"#
    ));

    // Legacy `error.last_error` carrier matches `replayRefusalProviderErrorVerdict` in TS.
    assert!(is_body_replay_veto(
        r#"{"error":{"last_error":{"retryable":false}}}"#
    ));
    assert!(is_body_replay_veto(
        r#"{"type":"response.failed","error":{"last_error":{"code":"upstream_response_refused"}}}"#
    ));
    assert!(is_body_replay_veto(
        r#"{"error":{"last_error":{"cause":{"code":"upstream_reset_replay_refused"}}}}"#
    ));

    // Model text deltas still never trigger body veto.
    assert!(!is_body_replay_veto(
        r#"{"type":"response.output_text.delta","delta":"{\"error\":{\"last_error\":{\"retryable\":false}}}"}"#
    ));
}

//! Red-to-Green regression tests for Audit-2 findings (P1-P1 .. P1-P4).

use ocx_protocol::{
    BoundaryClose, CommitDecision, OutputCommitGate, SealReason, TerminalBoundary, TerminalKind,
    TurnCoordinatorState, is_body_replay_veto,
};

#[test]
fn p1_p1_terminal_boundary_completed_error_incomplete_policy_and_untyped_policy() {
    // 1) response.completed with embedded error settles as Failed (not Completed).
    let mut b1 = TerminalBoundary::new();
    let f1 = b1
        .feed(
            concat!(
                "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"error\":{\"code\":\"server_error\",\"message\":\"boom\"}}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n",
            )
            .as_bytes(),
        )
        .unwrap();
    assert_eq!(f1.len(), 1);
    assert_eq!(b1.terminal_seen(), Some(TerminalKind::Failed));
    let (_tail1, close1) = b1.finish_eof().unwrap();
    assert_eq!(
        close1,
        BoundaryClose::Complete {
            terminal: TerminalKind::Failed,
            synthetic_done: true,
        }
    );

    // 2) response.incomplete carrying cyber_policy promotes to Failed + rewrites block.
    let mut b2 = TerminalBoundary::new();
    let f2 = b2
        .feed(
            concat!(
                "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"code\":\"cyber_policy\",\"message\":\"blocked\"}}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n",
            )
            .as_bytes(),
        )
        .unwrap();
    assert_eq!(f2.len(), 1);
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));
    let text2 = std::str::from_utf8(&f2[0].block).unwrap();
    assert!(text2.contains("event: response.failed"));
    assert!(text2.contains("\"code\":\"cyber_policy\""));

    // 3) Untyped bare cyber_policy envelope terminates as Failed and drops later output.
    let mut b3 = TerminalBoundary::new();
    let f3 = b3
        .feed(
            concat!(
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"blocked\"}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n",
            )
            .as_bytes(),
        )
        .unwrap();
    assert_eq!(f3.len(), 1);
    assert_eq!(b3.terminal_seen(), Some(TerminalKind::Failed));
    let text3 = std::str::from_utf8(&f3[0].block).unwrap();
    assert!(text3.contains("event: response.failed"));

    // 3b) Untyped bare cyber_policy loses to an earlier typed bare `error` frame.
    let mut b4 = TerminalBoundary::new();
    let f4 = b4
        .feed(
            concat!(
                "data: {\"type\":\"error\",\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"slow\"}}\n\n",
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
            )
            .as_bytes(),
        )
        .unwrap();
    assert_eq!(f4.len(), 1);
    assert_eq!(b4.terminal_seen(), None);
}

#[test]
fn p1_p2_body_replay_veto_catches_flat_refusal_response_done_and_untyped_response() {
    // Flat refusal without `type` or `error`.
    assert!(is_body_replay_veto(
        r#"{"code":"upstream_response_refused","message":"refused"}"#
    ));
    // `response.done` (or any other event type) carrying a protocol carrier veto.
    assert!(is_body_replay_veto(
        r#"{"type":"response.done","response":{"retryable":false}}"#
    ));
    // Untyped `response` wrapper carrying an error veto.
    assert!(is_body_replay_veto(
        r#"{"response":{"error":{"retryable":false}}}"#
    ));
    // Negative controls: model output text and echoed metadata must still never match.
    assert!(!is_body_replay_veto(
        r#"{"type":"response.output_text.delta","delta":"retryable: false upstream_response_refused"}"#
    ));
    assert!(!is_body_replay_veto(
        r#"{"type":"response.created","response":{"status":"in_progress","metadata":{"retryable":"false"},"instructions":"retryable: false"}}"#
    ));
    assert!(!is_body_replay_veto(
        r#"{"output":[{"type":"message","content":[{"type":"output_text","text":"{\"retryable\": false}"}]}]}"#
    ));
}

#[test]
fn p1_p3_body_replay_veto_does_not_fail_open_on_deep_nesting_or_large_arrays() {
    // Deeply nested (> 64) unrelated array beside a real veto.
    let mut deep = String::from(r#"{"pad":"#);
    for _ in 0..80 {
        deep.push('[');
    }
    for _ in 0..80 {
        deep.push(']');
    }
    deep.push_str(r#","response":{"error":{"cause":{"retryable":false}}}}"#);
    assert!(is_body_replay_veto(&deep));

    // Large flat array (> 16,384 nodes) beside a real refusal code.
    let mut flat = String::from(r#"{"arr":["#);
    for i in 0..17_000 {
        if i > 0 {
            flat.push(',');
        }
        flat.push('0');
    }
    flat.push_str(r#"],"error":{"details":[{"code":"upstream_reset_replay_refused"}]}}"#);
    assert!(is_body_replay_veto(&flat));

    // Last-key-wins: overwritten `retryable: true` or empty `error: {}` is not a veto.
    assert!(!is_body_replay_veto(
        r#"{"retryable":false,"retryable":true}"#
    ));
    assert!(!is_body_replay_veto(
        r#"{"error":{"retryable":false},"error":{}}"#
    ));
    // Invalid JSON still returns false.
    assert!(!is_body_replay_veto(r#"{"retryable":false,"bad":}"#));
}

#[test]
fn p1_p4_zero_output_failed_and_incomplete_with_replay_veto_do_not_return_hold() {
    let cases = [
        (
            r#"{"type":"response.failed","response":{"output":[],"error":{"retryable":false}}}"#,
            TerminalKind::Failed,
        ),
        (
            r#"{"type":"response.failed","response":{"output":[],"error":{"cause":{"retryable":false}}}}"#,
            TerminalKind::Failed,
        ),
        (
            r#"{"type":"response.failed","response":{"output":[],"error":{"details":[{"code":"upstream_reset_replay_refused"}]}}}"#,
            TerminalKind::Failed,
        ),
        (
            r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"adapter_eof","retryable":false}}}"#,
            TerminalKind::Incomplete,
        ),
    ];

    for (payload, expected_kind) in cases {
        // Standalone OutputCommitGate must not return Hold.
        let mut gate = OutputCommitGate::new();
        assert_eq!(
            gate.observe_payload(payload),
            CommitDecision::AcceptedTerminal(expected_kind),
            "gate returned Hold for {payload}"
        );
        assert!(gate.is_settled());

        // TurnCoordinatorState must both return AcceptedTerminal (not Hold) and seal BodyVeto.
        let mut coord = TurnCoordinatorState::new();
        assert_eq!(
            coord.observe_sse_event(None, payload, payload.len()),
            CommitDecision::AcceptedTerminal(expected_kind),
            "coordinator returned Hold for {payload}"
        );
        assert!(!coord.can_replay());
        assert_eq!(coord.seal().refusal(), Some(SealReason::BodyVeto));
    }
}

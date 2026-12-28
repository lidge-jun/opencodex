//! Red-to-Green regression tests for PR #9872 CodeRabbit review findings (#1a, #1b, #2-#6).

use ocx_protocol::{
    BoundaryClose, CommitDecision, OutputCommitGate, SseFrameError, TerminalBoundary, TerminalKind,
    TurnCoordinatorState, is_body_replay_veto,
};

#[test]
fn cr9872_1a_commit_gate_stores_failed_for_policy_promoted_incomplete() {
    let payload = r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"adapter_eof","code":"cyber_policy","retryable":false}}}"#;
    let mut gate = OutputCommitGate::new();
    assert_eq!(
        gate.observe_payload(payload),
        CommitDecision::AcceptedTerminal(TerminalKind::Failed)
    );
    assert_eq!(gate.terminal_accepted(), Some(TerminalKind::Failed));
    assert!(!gate.is_committed());

    // Non-policy vetoed incomplete remains Incomplete.
    let non_policy = r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"adapter_eof","retryable":false}}}"#;
    let mut gate2 = OutputCommitGate::new();
    assert_eq!(
        gate2.observe_payload(non_policy),
        CommitDecision::AcceptedTerminal(TerminalKind::Incomplete)
    );
}

#[test]
fn cr9872_1b_commit_gate_classifies_zero_output_completed_error_as_failed() {
    let payload = r#"{"type":"response.completed","response":{"status":"completed","output":[],"error":{"code":"server_error","message":"boom"}}}"#;
    let mut gate = OutputCommitGate::new();
    assert_eq!(
        gate.observe_payload(payload),
        CommitDecision::AcceptedTerminal(TerminalKind::Failed)
    );
    assert_eq!(gate.terminal_accepted(), Some(TerminalKind::Failed));

    // Canonical error.cause.code refusal also classifies zero-output completed as Failed.
    let refusal = r#"{"type":"response.completed","response":{"status":"completed","output":[]},"error":{"cause":{"code":"upstream_response_refused"}}}"#;
    let mut gate2 = OutputCommitGate::new();
    assert_eq!(
        gate2.observe_payload(refusal),
        CommitDecision::AcceptedTerminal(TerminalKind::Failed)
    );

    // Clean empty completed remains Completed.
    let clean = r#"{"type":"response.completed","response":{"status":"completed","output":[]}}"#;
    let mut gate3 = OutputCommitGate::new();
    assert_eq!(
        gate3.observe_payload(clean),
        CommitDecision::AcceptedTerminal(TerminalKind::Completed)
    );
}

#[test]
fn cr9872_2_nonblank_matches_ecmascript_trim_character_set() {
    // U+FEFF (BOM) IS trimmed by JS String.prototype.trim() -> blank, NOT a completion error!
    let bom_only = "{\"type\":\"response.completed\",\"response\":{\"error\":\"\u{FEFF}\"}}";
    let mut b1 = TerminalBoundary::new();
    b1.feed(format!("data: {bom_only}\n\n").as_bytes()).unwrap();
    assert_eq!(b1.terminal_seen(), Some(TerminalKind::Completed));

    // U+0085 (NEL) is NOT trimmed by JS String.prototype.trim() -> nonblank completion error!
    let nel_only = "{\"type\":\"response.completed\",\"response\":{\"error\":\"\u{0085}\"}}";
    let mut b2 = TerminalBoundary::new();
    b2.feed(format!("data: {nel_only}\n\n").as_bytes()).unwrap();
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));

    // U+FEFF around "cyber_policy" is trimmed by JS -> matches cyber_policy!
    let bom_policy =
        "{\"error\":{\"code\":\"\u{FEFF}cyber_policy\u{FEFF}\",\"message\":\"blocked\"}}";
    let mut b3 = TerminalBoundary::new();
    b3.feed(format!("data: {bom_policy}\n\n").as_bytes())
        .unwrap();
    assert_eq!(b3.terminal_seen(), Some(TerminalKind::Failed));
}

#[test]
fn cr9872_3_untyped_bare_code_applies_128_utf16_limit_before_first_code_selection() {
    let overlong = "a".repeat(129);
    let payload = format!(
        r#"{{"error":{{"code":"{overlong}","message":"x"}},"last_error":{{"code":"cyber_policy","message":"blocked"}}}}"#
    );
    let mut b = TerminalBoundary::new();
    let frames = b.feed(format!("data: {payload}\n\n").as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    assert!(
        std::str::from_utf8(&frames[0].block)
            .unwrap()
            .contains("event: response.failed")
    );

    // 65 non-BMP chars = 130 UTF-16 code units (> 128) -> also skipped so cyber_policy wins!
    let overlong_non_bmp = "🚀".repeat(65);
    let payload2 = format!(
        r#"{{"error":{{"code":"{overlong_non_bmp}"}},"last_error":{{"code":"cyber_policy","message":"blocked"}}}}"#
    );
    let mut b2 = TerminalBoundary::new();
    let frames2 = b2.feed(format!("data: {payload2}\n\n").as_bytes()).unwrap();
    assert_eq!(frames2.len(), 1);
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));

    // Within 128 UTF-16 units: first-code precedence is preserved (non-policy wins -> dropped).
    let short_non_policy = "a".repeat(128);
    let payload3 = format!(
        r#"{{"error":{{"code":"{short_non_policy}"}},"last_error":{{"code":"cyber_policy","message":"blocked"}}}}"#
    );
    let mut b3 = TerminalBoundary::new();
    let frames3 = b3.feed(format!("data: {payload3}\n\n").as_bytes()).unwrap();
    assert!(frames3.is_empty());
    assert_eq!(b3.terminal_seen(), None);
}

#[test]
fn cr9872_4_completion_excludes_provider_only_legacy_error_last_error() {
    let legacy_completed = r#"{"type":"response.completed","error":{"last_error":{"code":"upstream_response_refused"}}}"#;
    // In TS, responsesCompletionError uses canonical replayRefusalVerdict (no error.last_error).
    let mut b = TerminalBoundary::new();
    b.feed(format!("data: {legacy_completed}\n\n").as_bytes())
        .unwrap();
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Completed));

    let mut gate = OutputCommitGate::new();
    assert_eq!(
        gate.observe_payload(legacy_completed),
        CommitDecision::AcceptedTerminal(TerminalKind::Completed)
    );

    // Canonical error.cause.code refusal still classifies completion as Failed.
    let canonical_completed =
        r#"{"type":"response.completed","error":{"cause":{"code":"upstream_response_refused"}}}"#;
    let mut b2 = TerminalBoundary::new();
    b2.feed(format!("data: {canonical_completed}\n\n").as_bytes())
        .unwrap();
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));

    // Legacy error.last_error still seals body-veto via `is_body_replay_veto`.
    assert!(is_body_replay_veto(legacy_completed));
}

#[test]
fn cr9872_5_untyped_replay_refusal_emits_failed_terminal_instead_of_dropping() {
    let mut b = TerminalBoundary::new();
    let input = concat!(
        "data: {\"error\":{\"code\":\"upstream_response_refused\",\"message\":\"no\"}}\n\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n",
    );
    let frames = b.feed(input.as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let text = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(text.contains("event: response.failed"));
    assert!(text.contains("\"retryable\":false"));
    assert!(text.contains("\"code\":\"upstream_response_refused\""));
    let (tail, close) = b.finish_eof().unwrap();
    assert_eq!(tail.len(), 1);
    assert_eq!(tail[0].block, b"data: [DONE]");
    assert_eq!(
        close,
        BoundaryClose::Complete {
            terminal: TerminalKind::Failed,
            synthetic_done: true,
        }
    );

    // Ordinary untyped diagnostic without replay veto or cyber_policy is still dropped.
    let mut b2 = TerminalBoundary::new();
    let f2 = b2
        .feed(b"data: {\"error\":{\"code\":\"upstream_server_error\",\"message\":\"oops\"}}\n\n")
        .unwrap();
    assert!(f2.is_empty());
    assert_eq!(b2.terminal_seen(), None);
}

#[test]
fn cr9872_6_overflow_suppression_uses_boundary_typed_bare_state() {
    // Feed 1 sets typed_bare_seen = true: a typed error with a nonblank class is bare evidence
    // (an empty `{"type":"error"}` is not; see coderabbit_9872_r4_regressions.rs).
    let mut b = TerminalBoundary::try_with_limits(4096, 1).unwrap();
    let f1 = b
        .feed(b"data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n")
        .unwrap();
    assert_eq!(f1.len(), 1);
    assert_eq!(b.terminal_seen(), None);

    // Feed 2: untyped cyber_policy loses to earlier typed error, so frame 2's limit overflow
    // MUST NOT be suppressed!
    let err = b
        .feed(
            concat!(
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"second\"}\n\n",
            )
            .as_bytes(),
        )
        .expect_err("overflow must not be suppressed when untyped policy loses to typed error");
    assert_eq!(err, SseFrameError::FrameCountLimit { max_frames: 1 });

    // Control: when NO earlier typed error exists, untyped cyber_policy IS accepted and
    // suppresses trailing overflow in the same chunk.
    let mut b2 = TerminalBoundary::try_with_limits(4096, 1).unwrap();
    let f2 = b2
        .feed(
            concat!(
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"first\"}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"second\"}\n\n",
            )
            .as_bytes(),
        )
        .expect("untyped policy without earlier typed error should preserve terminal");
    assert_eq!(f2.len(), 1);
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));

    // Also verify coordinator integrates #1a/#1b cleanly.
    let mut coord = TurnCoordinatorState::new();
    let d = coord.observe_sse_event(
        Some("response.incomplete"),
        r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"adapter_eof","code":"cyber_policy","retryable":false}}}"#,
        140,
    );
    assert_eq!(d, CommitDecision::AcceptedTerminal(TerminalKind::Failed));
}

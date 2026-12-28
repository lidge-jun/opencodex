//! Regression tests for PR #9868 CodeRabbit review findings (items 1-19).
//! Written first to prove red-before-fix, then updated for API-tightening items.

use ocx_protocol::{
    BoundaryClose, CommitDecision, CommitReason, DispatchIntent, ExecutionBudget, OutputCommitGate,
    OutputCommitGateOptions, SealReason, SendClass, SseDecoder, SseDecoderOptions, SseFrameBuffer,
    TerminalBoundary, TerminalKind, TurnCoordinatorState, TurnReplaySeal, is_body_replay_veto,
};

#[test]
fn cr01_replay_unsafe_snake_case_false_does_not_allow_unknown_lifecycle_field() {
    let mut gate = OutputCommitGate::new();
    // Canonical camelCase `replayUnsafe: false` stays replayable.
    assert_eq!(
        gate.observe_payload(r#"{"type":"response.heartbeat","replayUnsafe":false}"#),
        CommitDecision::Hold
    );
    // Non-canonical `replay_unsafe: false` is an unknown lifecycle field and must commit.
    assert!(matches!(
        gate.observe_payload(r#"{"type":"response.heartbeat","replay_unsafe":false}"#),
        CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
    ));
}

#[test]
fn cr02_incomplete_terminal_honors_end_turn_and_reason_vetoes_with_empty_output() {
    // end_turn: false vetoes replay even with empty output.
    let mut coord = TurnCoordinatorState::new();
    let d1 = coord.observe_sse_event(
        Some("response.incomplete"),
        r#"{"type":"response.incomplete","response":{"output":[],"end_turn":false}}"#,
        72,
    );
    assert_ne!(d1, CommitDecision::Hold);
    assert!(!coord.can_replay());

    // content_filter reason vetoes replay even with empty output.
    let mut coord2 = TurnCoordinatorState::new();
    let d2 = coord2.observe_sse_event(
        Some("response.incomplete"),
        r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"content_filter"}}}"#,
        104,
    );
    assert_ne!(d2, CommitDecision::Hold);
    assert!(!coord2.can_replay());

    // adapter_eof without end_turn: false remains replayable.
    let mut coord3 = TurnCoordinatorState::new();
    let d3 = coord3.observe_sse_event(
        Some("response.incomplete"),
        r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"reason":"adapter_eof"}}}"#,
        101,
    );
    assert_eq!(d3, CommitDecision::Hold);
    assert!(coord3.can_replay());
}

#[test]
fn cr03_empty_response_completed_is_accepted_without_marking_output_committed() {
    let mut coord = TurnCoordinatorState::new();
    let d = coord.observe_sse_event(
        Some("response.completed"),
        r#"{"type":"response.completed","response":{"status":"completed","output":[]}}"#,
        76,
    );
    assert_eq!(d, CommitDecision::AcceptedTerminal(TerminalKind::Completed));
    assert!(!coord.is_output_committed());
    assert!(!coord.can_replay());
    assert!(
        coord
            .reserve_dispatch(&DispatchIntent::new(SendClass::AccountFailover, "b"))
            .is_err()
    );

    // Non-empty output in response.completed still commits output.
    let mut with_out = TurnCoordinatorState::new();
    let d2 = with_out.observe_sse_event(
        Some("response.completed"),
        r#"{"type":"response.completed","response":{"status":"completed","output":[{"type":"message"}]}}"#,
        95,
    );
    assert!(matches!(
        d2,
        CommitDecision::Committed(CommitReason::OutputEvent(_))
    ));
    assert!(with_out.is_output_committed());
}

#[test]
fn cr04_foreign_permit_cannot_consume_or_refund_another_budget() {
    let mut a = ExecutionBudget::new();
    let mut b = ExecutionBudget::new();
    let pa = a
        .reserve(
            &DispatchIntent::new(SendClass::Initial, "acct/a"),
            TurnReplaySeal::Unsealed,
        )
        .unwrap();
    let pb = b
        .reserve(
            &DispatchIntent::new(SendClass::Initial, "acct/b"),
            TurnReplaySeal::Unsealed,
        )
        .unwrap();
    assert!(!b.use_permit(&pa));
    assert!(!b.release(&pa));
    assert_eq!(b.spent(), 1);
    assert!(b.use_permit(&pb));
    assert!(a.use_permit(&pa));
}

#[test]
fn cr05_releasing_first_b_permit_preserves_transition_when_second_b_survives() {
    let mut budget = ExecutionBudget::new();
    let unsealed = TurnReplaySeal::Unsealed;
    let pa = budget
        .reserve(&DispatchIntent::new(SendClass::Initial, "A"), unsealed)
        .unwrap();
    assert!(budget.use_permit(&pa));

    let pb1 = budget
        .reserve(
            &DispatchIntent::new(SendClass::AccountFailover, "B"),
            unsealed,
        )
        .unwrap();
    let pb2 = budget
        .reserve(&DispatchIntent::new(SendClass::Transient, "B"), unsealed)
        .unwrap();
    assert!(budget.use_permit(&pb2));

    assert!(budget.release(&pb1));
    assert_eq!(budget.target_transitions(), 1);
    assert_eq!(budget.alternate_target_sends(), 1);
    assert!(
        budget
            .reserve(
                &DispatchIntent::new(SendClass::ComboFailover, "C"),
                unsealed
            )
            .is_err()
    );
}

#[test]
fn cr06_frame_buffer_preserves_cyber_policy_error_before_trailing_overflow() {
    let mut buf = SseFrameBuffer::try_new(96).unwrap();
    let mut chunk = br#"data: {"type":"error","code":"cyber_policy","message":"blocked"}"#.to_vec();
    chunk.extend_from_slice(b"\n\n");
    chunk.extend_from_slice(&[b'x'; 97]);
    let frames = buf
        .feed(&chunk)
        .expect("cyber_policy terminal should survive overflow");
    assert_eq!(frames.len(), 1);
    assert!(buf.is_disposed());

    // Ordinary nonterminal error still triggers FrameTooLarge.
    let mut buf2 = SseFrameBuffer::try_new(96).unwrap();
    let mut chunk2 =
        br#"data: {"type":"error","code":"rate_limit_exceeded","message":"slow"}"#.to_vec();
    chunk2.extend_from_slice(b"\n\n");
    chunk2.extend_from_slice(&[b'x'; 97]);
    assert!(buf2.feed(&chunk2).is_err());
}

#[test]
fn cr07_terminal_scanner_handles_deep_nesting_and_large_flat_arrays() {
    let mut deep = String::from(r#"data: {"type":"response.completed","pad":"#);
    for _ in 0..70 {
        deep.push('[');
    }
    for _ in 0..70 {
        deep.push(']');
    }
    deep.push_str("}\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n");

    let mut b1 = TerminalBoundary::new();
    let frames1 = b1.feed(deep.as_bytes()).unwrap();
    assert_eq!(frames1.len(), 1);
    assert_eq!(b1.terminal_seen(), Some(TerminalKind::Completed));

    let mut flat = String::from(r#"data: {"type":"response.completed","arr":["#);
    for i in 0..17_000 {
        if i > 0 {
            flat.push(',');
        }
        flat.push('0');
    }
    flat.push_str("]}\n\n");

    let mut b2 = TerminalBoundary::new();
    let frames2 = b2.feed(flat.as_bytes()).unwrap();
    assert_eq!(frames2.len(), 1);
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Completed));
}

#[test]
fn cr09_json_unicode_escape_rejects_plus_sign() {
    let mut gate = OutputCommitGate::new();
    // "\u+061" is invalid RFC 8259 JSON and must fail parsing -> OpaqueOrUnknown.
    let payload = r#"{"type":"response.heartbeat","id":"\u+061"}"#;
    assert_eq!(
        gate.observe_payload(payload),
        CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
    );
    // Verify even in a field that is otherwise allowed with string value (`model` inside response).
    let mut gate2 = OutputCommitGate::new();
    let bad_escape = r#"{"type":"response.created","response":{"model":"\u+061"}}"#;
    assert_eq!(
        gate2.observe_payload(bad_escape),
        CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
    );
    let mut gate3 = OutputCommitGate::new();
    let valid_escape = r#"{"type":"response.created","response":{"model":"\u0061"}}"#;
    assert_eq!(gate3.observe_payload(valid_escape), CommitDecision::Hold);
}

#[test]
fn cr10_duplicate_snapshot_keys_validate_final_value_only() {
    let mut gate = OutputCommitGate::new();
    assert_eq!(
        gate.observe_payload(
            r#"{"type":"response.created","response":{"metadata":{"a":0,"a":"ok"},"reasoning":{"effort":"bogus","effort":"high"},"usage":{"input_tokens_details":{"cached_tokens":-1,"cached_tokens":0}}}}"#
        ),
        CommitDecision::Hold
    );
    // Bad final value still commits.
    let mut gate2 = OutputCommitGate::new();
    assert!(matches!(
        gate2.observe_payload(
            r#"{"type":"response.created","response":{"metadata":{"a":"ok","a":0}}}"#
        ),
        CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
    ));
}

#[test]
fn cr11_and_cr12_snapshot_validates_tools_prompt_tool_choice_and_text_format() {
    for bad in [
        r#"{"type":"response.created","response":{"tools":[{}]}}"#,
        r#"{"type":"response.created","response":{"prompt":{}}}"#,
        r#"{"type":"response.created","response":{"tool_choice":"bogus"}}"#,
        r#"{"type":"response.created","response":{"text":{"format":{"type":"json_schema","schema":[]}}}}"#,
        r#"{"type":"response.created","response":{"text":{"format":{"type":"json_schema","strict":"yes"}}}}"#,
    ] {
        let mut gate = OutputCommitGate::new();
        assert!(
            matches!(
                gate.observe_payload(bad),
                CommitDecision::Committed(CommitReason::OpaqueOrUnknown)
            ),
            "expected commit for {bad}"
        );
    }

    let mut ok_gate = OutputCommitGate::new();
    assert_eq!(
        ok_gate.observe_payload(
            r#"{"type":"response.created","response":{"tools":[],"prompt":{"id":"p"},"tool_choice":"auto","text":{"format":{"type":"json_schema","name":"n","schema":{"type":"object"},"strict":true}}}}"#
        ),
        CommitDecision::Hold
    );
}

#[test]
fn cr14_terminal_boundary_strips_block_leading_bom_for_classification() {
    let mut b = TerminalBoundary::new();
    let mut input = vec![0xEF, 0xBB, 0xBF];
    input.extend_from_slice(br#"data: {"type":"response.completed"}"#);
    input.extend_from_slice(
        b"\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"late\"}\n\n",
    );
    let frames = b.feed(&input).unwrap();
    assert_eq!(frames.len(), 1);
    assert!(frames[0].block.starts_with(&[0xEF, 0xBB, 0xBF]));
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Completed));
    let (_tail, close) = b.finish_eof().unwrap();
    assert!(matches!(
        close,
        BoundaryClose::Complete {
            terminal: TerminalKind::Completed,
            ..
        }
    ));
}

#[test]
fn cr15_terminal_boundary_settles_cyber_policy_error_as_failed_terminal() {
    let mut b = TerminalBoundary::new();
    let input = concat!(
        "data: {\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"blocked\"}\n\n",
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"must drop\"}\n\n",
    );
    let frames = b.feed(input.as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let block_str = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(block_str.contains("event: response.failed"));
    assert!(block_str.contains("\"type\":\"response.failed\""));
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
}

#[test]
fn cr16_failover_attempt_resets_uncommitted_gate_chunk_budget() {
    let mut coord = TurnCoordinatorState::with_config(
        Default::default(),
        OutputCommitGateOptions {
            max_buffered_bytes: 1024,
            max_buffered_chunks: 1,
        },
    );
    let p1 = coord
        .reserve_dispatch(&DispatchIntent::new(SendClass::Initial, "acct/a"))
        .unwrap();
    assert!(coord.confirm_dispatch(&p1));
    assert_eq!(
        coord.observe_sse_event(None, r#"{"type":"codex.rate_limits"}"#, 28),
        CommitDecision::Hold
    );
    let p2 = coord
        .reserve_dispatch(&DispatchIntent::new(SendClass::AccountFailover, "acct/b"))
        .unwrap();
    assert!(coord.confirm_dispatch(&p2));
    // Attempt B should get a fresh 1-chunk preflight budget instead of inheriting A's count.
    assert_eq!(
        coord.observe_sse_event(None, r#"{"type":"codex.rate_limits"}"#, 28),
        CommitDecision::Hold
    );
    assert!(coord.can_replay());
}

#[test]
fn cr18_oversized_event_commits_before_body_veto_parsing() {
    let mut coord = TurnCoordinatorState::with_config(
        Default::default(),
        OutputCommitGateOptions {
            max_buffered_bytes: 16,
            max_buffered_chunks: 4,
        },
    );
    let payload =
        r#"{"type":"response.failed","response":{"output":[],"error":{"retryable":false}}}"#;
    let d = coord.observe_sse_event(Some("response.failed"), payload, payload.len());
    assert!(matches!(
        d,
        CommitDecision::Committed(CommitReason::BufferLimitExceeded { max_bytes: 16, .. })
    ));
    // Oversized event was committed at the byte gate without parsing body-veto first.
    assert_eq!(coord.seal().refusal(), Some(SealReason::CommittedOutput));
}

#[test]
fn cr19_nested_error_cause_details_and_incomplete_details_veto_replay() {
    assert!(is_body_replay_veto(
        r#"{"type":"response.failed","response":{"output":[],"error":{"cause":{"retryable":false}}}}"#
    ));
    assert!(is_body_replay_veto(
        r#"{"type":"response.failed","response":{"output":[],"error":{"details":[{"code":"upstream_reset_replay_refused"}]}}}"#
    ));
    assert!(is_body_replay_veto(
        r#"{"type":"response.incomplete","response":{"output":[],"incomplete_details":{"retryable":false}}}"#
    ));
    // Model output text and echoed metadata must still never trigger body veto.
    assert!(!is_body_replay_veto(
        r#"{"type":"response.output_text.delta","delta":"{\"cause\":{\"retryable\":false}}"}"#
    ));
}

#[test]
fn cr13_sse_decoder_handles_many_empty_data_lines_with_exact_limit() {
    let mut dec = SseDecoder::with_options(SseDecoderOptions {
        include_comments: false,
        max_event_bytes: 512,
    });
    let input = "data\n".repeat(513) + "\n"; // 513 empty lines -> 512 '\n' bytes (exact fit)
    let recs = dec.feed(input.as_bytes()).unwrap();
    assert_eq!(recs.len(), 1);
    let mut dec2 = SseDecoder::with_options(SseDecoderOptions {
        include_comments: false,
        max_event_bytes: 512,
    });
    let over = "data\n".repeat(514) + "\n"; // 513 '\n' bytes -> overflow
    assert!(dec2.feed(over.as_bytes()).is_err());
}

#[test]
fn cr08_large_json_string_parses_linearly_in_commit_gate() {
    let big = format!(
        r#"{{"type":"response.created","response":{{"instructions":"{}"}}}}"#,
        "a".repeat(131_072)
    );
    let mut gate = OutputCommitGate::new();
    assert_eq!(gate.observe_payload(&big), CommitDecision::Hold);
}

#[test]
fn cr17_coordinator_ambiguous_resend_honors_live_seal_and_reset_gate_is_guarded() {
    let mut coord = TurnCoordinatorState::new();
    assert!(coord.claim_ambiguous_resend(2));
    assert!(coord.reset_attempt_commit_gate());
    coord.observe_response_headers(Some("false"));
    assert!(!coord.claim_ambiguous_resend(2));
    assert!(!coord.reset_attempt_commit_gate());
}

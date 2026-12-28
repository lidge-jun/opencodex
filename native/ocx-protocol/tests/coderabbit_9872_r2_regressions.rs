//! Red-to-Green regression tests for PR #9872 CodeRabbit Round 2 findings (#1-#5).

use ocx_protocol::{TerminalBoundary, TerminalKind};

#[test]
fn cr9872_r2_1_serialized_policy_signature_matches_ecmascript_whitespace() {
    // U+00A0 (NBSP) between "code" and ':' inside serialized JSON error message.
    let nbsp_msg = "{\"type\":\"error\",\"error\":{\"message\":\"{\\\"code\\\"\u{00A0}:\\\"cyber_policy\\\"}\"}}";
    let mut b1 = TerminalBoundary::new();
    let f1 = b1.feed(format!("data: {nbsp_msg}\n\n").as_bytes()).unwrap();
    assert_eq!(f1.len(), 1);
    assert_eq!(b1.terminal_seen(), Some(TerminalKind::Failed));
    assert!(
        std::str::from_utf8(&f1[0].block)
            .unwrap()
            .contains("\"code\":\"cyber_policy\"")
    );

    // U+000B (vertical tab) inside key=value policy signature.
    let vt_msg = "{\"type\":\"error\",\"error\":{\"message\":\"code\\u000b=\\u000bcyber_policy\"}}";
    let mut b2 = TerminalBoundary::new();
    let f2 = b2.feed(format!("data: {vt_msg}\n\n").as_bytes()).unwrap();
    assert_eq!(f2.len(), 1);
    assert_eq!(b2.terminal_seen(), Some(TerminalKind::Failed));
}

#[test]
fn cr9872_r2_2_untyped_policy_envelope_uses_default_cyber_policy_type() {
    let untyped = r#"{"error":{"type":"provider_internal","code":"cyber_policy","message":"blocked"},"extra_diag":"drop_me"}"#;
    let mut b = TerminalBoundary::new();
    let frames = b.feed(format!("data: {untyped}\n\n").as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(
        !out.contains("provider_internal"),
        "untyped error.type leaked: {out}"
    );
    assert!(
        !out.contains("extra_diag"),
        "untyped diagnostic field leaked: {out}"
    );
    assert!(
        out.contains(r#""type":"cyber_policy""#),
        "missing default policy type: {out}"
    );

    // Control: typed policy event preserves its structured error.type.
    let typed = r#"{"type":"error","error":{"type":"policy_refusal","code":"cyber_policy","message":"blocked"}}"#;
    let mut b2 = TerminalBoundary::new();
    let frames2 = b2.feed(format!("data: {typed}\n\n").as_bytes()).unwrap();
    assert_eq!(frames2.len(), 1);
    let out2 = std::str::from_utf8(&frames2[0].block).unwrap();
    assert!(
        out2.contains(r#""type":"policy_refusal""#),
        "typed error.type not preserved: {out2}"
    );
}

#[test]
fn cr9872_r2_3_explicit_veto_projection_preserves_refusal_class() {
    let untyped_veto = r#"{"error":{"code":"cyber_policy","message":"blocked","retryable":false}}"#;
    let mut b = TerminalBoundary::new();
    let frames = b
        .feed(format!("data: {untyped_veto}\n\n").as_bytes())
        .unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(out.contains(r#""retryable":false"#), "{out}");
    assert!(
        out.contains(r#""code":"cyber_policy""#),
        "expected cyber_policy code to be preserved on explicit veto, got: {out}"
    );
    assert!(
        !out.contains(r#""code":"upstream_server_error""#),
        "cyber_policy was overwritten with upstream_server_error: {out}"
    );

    // Other terminal refusal codes (e.g. bio_policy) also keep invalid_request_error + code.
    let bio_veto = r#"{"error":{"code":"bio_policy","message":"blocked","retryable":false}}"#;
    let mut b_bio = TerminalBoundary::new();
    let f_bio = b_bio
        .feed(format!("data: {bio_veto}\n\n").as_bytes())
        .unwrap();
    let out_bio = std::str::from_utf8(&f_bio[0].block).unwrap();
    assert!(
        out_bio.contains(r#""type":"invalid_request_error""#),
        "{out_bio}"
    );
    assert!(out_bio.contains(r#""code":"bio_policy""#), "{out_bio}");

    // Configured replay-refusal codes still emit their fixed code.
    let refusal = r#"{"error":{"code":"upstream_response_refused","retryable":false}}"#;
    let mut b2 = TerminalBoundary::new();
    let frames2 = b2.feed(format!("data: {refusal}\n\n").as_bytes()).unwrap();
    let out2 = std::str::from_utf8(&frames2[0].block).unwrap();
    assert!(
        out2.contains(r#""code":"upstream_response_refused""#),
        "{out2}"
    );
}

#[test]
fn cr9872_r2_4_refusal_code_selection_follows_canonical_traversal_order() {
    // TS visits root.cause before root.error -> must select upstream_reset_replay_refused.
    let both = r#"{"type":"error","cause":{"code":"upstream_reset_replay_refused"},"error":{"code":"upstream_response_refused"}}"#;
    let mut b = TerminalBoundary::new();
    let frames = b.feed(format!("data: {both}\n\n").as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(
        out.contains(r#""code":"upstream_reset_replay_refused""#),
        "expected root.cause code before root.error, got: {out}"
    );

    // Reverse wire order ("error" before "cause"): canonical traversal STILL picks root.cause first.
    let reversed = r#"{"type":"error","error":{"code":"upstream_response_refused"},"cause":{"code":"upstream_reset_replay_refused"}}"#;
    let mut b_rev = TerminalBoundary::new();
    let f_rev = b_rev
        .feed(format!("data: {reversed}\n\n").as_bytes())
        .unwrap();
    let out_rev = std::str::from_utf8(&f_rev[0].block).unwrap();
    assert!(
        out_rev.contains(r#""code":"upstream_reset_replay_refused""#),
        "canonical traversal must pick root.cause before root.error regardless of wire order: {out_rev}"
    );

    // Control: cause-only selects upstream_reset_replay_refused.
    let cause_only = r#"{"type":"error","cause":{"code":"upstream_reset_replay_refused"}}"#;
    let mut b2 = TerminalBoundary::new();
    let frames2 = b2
        .feed(format!("data: {cause_only}\n\n").as_bytes())
        .unwrap();
    let out2 = std::str::from_utf8(&frames2[0].block).unwrap();
    assert!(
        out2.contains(r#""code":"upstream_reset_replay_refused""#),
        "{out2}"
    );
}

#[test]
fn cr9872_r2_5_policy_normalization_preserves_typed_response_snapshot() {
    let input = concat!(
        r#"data: {"type":"response.incomplete","sequence_number":7,"response":{"id":"resp_1","model":"gpt-5","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"partial"}]}],"usage":{"input_tokens":10,"output_tokens":5},"incomplete_details":{"code":"cyber_policy","message":"blocked"}}}"#,
        "\n\n",
        r#"data: {"type":"response.output_text.delta","delta":"must drop"}"#,
        "\n\n",
    );
    let mut b = TerminalBoundary::new();
    let frames = b.feed(input.as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(out.starts_with("event: response.failed\ndata: "), "{out}");
    assert!(out.contains(r#""type":"response.failed""#), "{out}");
    assert!(out.contains(r#""status":"failed""#), "{out}");
    assert!(out.contains(r#""code":"cyber_policy""#), "{out}");
    assert!(out.contains(r#""retryable":false"#), "{out}");
    // Typed snapshot fields MUST be preserved!
    assert!(out.contains(r#""id":"resp_1""#), "lost response.id: {out}");
    assert!(
        out.contains(r#""model":"gpt-5""#),
        "lost response.model: {out}"
    );
    assert!(
        out.contains(r#""text":"partial""#),
        "lost response.output: {out}"
    );
    assert!(
        out.contains(r#""input_tokens":10"#),
        "lost response.usage: {out}"
    );
    assert!(
        out.contains(r#""sequence_number":7"#),
        "lost sequence_number: {out}"
    );
    // incomplete_details must be removed on normalized failed response.
    assert!(
        !out.contains("incomplete_details"),
        "incomplete_details not stripped: {out}"
    );
}

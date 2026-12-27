//! Red-to-Green regression tests for PR #9872 CodeRabbit Round 3 findings (#1-#3).

use ocx_protocol::{TerminalBoundary, TerminalKind};

#[test]
fn cr9872_r3_1_untyped_explicit_veto_infers_policy_identity_from_message_copy() {
    // Untyped retryable:false veto with cyber-policy copy and no structured code or type.
    let untyped_copy = r#"{"error":{"message":"Request flagged for possible cybersecurity risk.","retryable":false}}"#;
    let mut b = TerminalBoundary::new();
    let frames = b
        .feed(format!("data: {untyped_copy}\n\n").as_bytes())
        .unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(out.contains(r#""retryable":false"#), "{out}");
    assert!(
        out.contains(r#""type":"invalid_request_error""#),
        "expected invalid_request_error for untyped cyber-policy copy veto, got: {out}"
    );
    assert!(
        out.contains(r#""code":"cyber_policy""#),
        "expected cyber_policy code for untyped cyber-policy copy veto, got: {out}"
    );

    // Safety refusal copy without code also derives invalid_request_error + invalid_prompt.
    let safety_copy = r#"{"error":{"message":"Blocked by our safety systems.","retryable":false}}"#;
    let mut b_safety = TerminalBoundary::new();
    let f_safety = b_safety
        .feed(format!("data: {safety_copy}\n\n").as_bytes())
        .unwrap();
    let out_safety = std::str::from_utf8(&f_safety[0].block).unwrap();
    assert!(
        out_safety.contains(r#""type":"invalid_request_error""#),
        "{out_safety}"
    );
    assert!(
        out_safety.contains(r#""code":"invalid_prompt""#),
        "{out_safety}"
    );

    // Control: transport failure code quoting policy wording must NOT be promoted to cyber_policy.
    let transport = r#"{"error":{"code":"upstream_timeout","message":"Request flagged for possible cybersecurity risk.","retryable":false}}"#;
    let mut b_tr = TerminalBoundary::new();
    let f_tr = b_tr
        .feed(format!("data: {transport}\n\n").as_bytes())
        .unwrap();
    let out_tr = std::str::from_utf8(&f_tr[0].block).unwrap();
    assert!(out_tr.contains(r#""code":"upstream_timeout""#), "{out_tr}");
    assert!(!out_tr.contains(r#""code":"cyber_policy""#), "{out_tr}");
}

#[test]
fn cr9872_r3_2_policy_normalization_preserves_snapshot_above_parser_depth_and_node_limits() {
    // 1. Above depth limit (70 nested arrays > parse_json 64 depth cap).
    let deep_pad = format!("{}{}", "[".repeat(70), "]".repeat(70));
    let deep_payload = format!(
        r#"{{"type":"response.incomplete","sequence_number":11,"padding":{deep_pad},"response":{{"id":"resp_deep","model":"gpt-5","output":[{{"type":"message","content":[{{"type":"output_text","text":"kept-deep"}}]}}],"incomplete_details":{{"code":"cyber_policy","message":"blocked"}}}}}}"#
    );
    let mut b_deep = TerminalBoundary::new();
    let f_deep = b_deep
        .feed(format!("data: {deep_payload}\n\n").as_bytes())
        .unwrap();
    assert_eq!(f_deep.len(), 1);
    assert_eq!(b_deep.terminal_seen(), Some(TerminalKind::Failed));
    let out_deep = std::str::from_utf8(&f_deep[0].block).unwrap();
    assert!(
        out_deep.starts_with("event: response.failed\ndata: "),
        "{out_deep}"
    );
    assert!(
        out_deep.contains(r#""id":"resp_deep""#),
        "lost id above depth cap: {out_deep}"
    );
    assert!(
        out_deep.contains(r#""text":"kept-deep""#),
        "lost output above depth cap: {out_deep}"
    );
    assert!(
        out_deep.contains(r#""sequence_number":11"#),
        "lost seq above depth cap: {out_deep}"
    );
    assert!(!out_deep.contains("incomplete_details"), "{out_deep}");

    // 2. Above node limit (17,000 array elements > parse_json 16,384 node cap).
    let mut big_arr = String::with_capacity(34_005);
    big_arr.push('[');
    for i in 0..17_000 {
        if i > 0 {
            big_arr.push(',');
        }
        big_arr.push('0');
    }
    big_arr.push(']');
    let wide_payload = format!(
        r#"{{"type":"response.incomplete","sequence_number":12,"response":{{"id":"resp_wide","big":{big_arr},"output":[{{"type":"output_text","text":"kept-wide"}}],"incomplete_details":{{"code":"cyber_policy","message":"blocked"}}}}}}"#
    );
    let mut b_wide = TerminalBoundary::new();
    let f_wide = b_wide
        .feed(format!("data: {wide_payload}\n\n").as_bytes())
        .unwrap();
    assert_eq!(f_wide.len(), 1);
    assert_eq!(b_wide.terminal_seen(), Some(TerminalKind::Failed));
    let out_wide = std::str::from_utf8(&f_wide[0].block).unwrap();
    assert!(
        out_wide.contains(r#""id":"resp_wide""#),
        "lost id above node cap"
    );
    assert!(
        out_wide.contains(r#""text":"kept-wide""#),
        "lost output above node cap"
    );
    assert!(
        out_wide.contains(r#""sequence_number":12"#),
        "lost seq above node cap"
    );
    assert!(!out_wide.contains("incomplete_details"));

    // 3. Control: untyped deep envelope still drops diagnostics and keeps only numeric sequence_number.
    let untyped_deep = format!(
        r#"{{"sequence_number":9,"padding":{deep_pad},"extra":"drop_me","error":{{"type":"provider_internal","code":"cyber_policy","message":"blocked"}}}}"#
    );
    let mut b_untyped = TerminalBoundary::new();
    let f_untyped = b_untyped
        .feed(format!("data: {untyped_deep}\n\n").as_bytes())
        .unwrap();
    assert_eq!(f_untyped.len(), 1);
    let out_untyped = std::str::from_utf8(&f_untyped[0].block).unwrap();
    assert!(
        out_untyped.contains(r#""sequence_number":9"#),
        "{out_untyped}"
    );
    assert!(
        out_untyped.contains(r#""type":"cyber_policy""#),
        "{out_untyped}"
    );
    assert!(!out_untyped.contains("padding"), "{out_untyped}");
    assert!(!out_untyped.contains("drop_me"), "{out_untyped}");
    assert!(!out_untyped.contains("provider_internal"), "{out_untyped}");
}

#[test]
fn cr9872_r3_3_explicit_veto_normalizes_unknown_error_type_via_allowlist_and_status() {
    // Unknown provider error.type with unknown vendor code -> status 502 -> normalized to server_error.
    let unknown =
        r#"{"error":{"type":"provider_internal","code":"vendor_busy","retryable":false}}"#;
    let mut b = TerminalBoundary::new();
    let frames = b.feed(format!("data: {unknown}\n\n").as_bytes()).unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(
        !out.contains("provider_internal"),
        "unknown error.type leaked without allowlist normalization: {out}"
    );
    assert!(
        out.contains(r#""type":"server_error""#),
        "expected server_error fallback for 502 unknown type, got: {out}"
    );
    assert!(out.contains(r#""code":"vendor_busy""#), "{out}");

    // Unknown error.type with permission_denied code -> status 403 -> permission_error.
    let perm = r#"{"error":{"type":"vendor_acl","code":"permission_denied","retryable":false}}"#;
    let mut b_perm = TerminalBoundary::new();
    let f_perm = b_perm.feed(format!("data: {perm}\n\n").as_bytes()).unwrap();
    let out_perm = std::str::from_utf8(&f_perm[0].block).unwrap();
    assert!(
        out_perm.contains(r#""type":"permission_error""#),
        "{out_perm}"
    );
    assert!(
        out_perm.contains(r#""code":"permission_denied""#),
        "{out_perm}"
    );

    // Recognized OpenAI allowlist type is preserved.
    let rate = r#"{"error":{"type":"rate_limit_error","retryable":false}}"#;
    let mut b_rate = TerminalBoundary::new();
    let f_rate = b_rate.feed(format!("data: {rate}\n\n").as_bytes()).unwrap();
    let out_rate = std::str::from_utf8(&f_rate[0].block).unwrap();
    assert!(
        out_rate.contains(r#""type":"rate_limit_error""#),
        "{out_rate}"
    );
    assert!(
        out_rate.contains(r#""code":"rate_limit_exceeded""#),
        "{out_rate}"
    );
}

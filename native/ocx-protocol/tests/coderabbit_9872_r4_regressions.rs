//! Red-to-Green regression tests for PR #9872 CodeRabbit Round 4 findings
//! (one Major, four Minor). Expected bytes were taken from the TypeScript
//! authority (`createSseTerminalOutputBoundary` in `src/server/relay.ts`).

use std::time::Instant;

use ocx_protocol::{SseFrameError, TerminalBoundary, TerminalKind};

fn feed_text(b: &mut TerminalBoundary, input: &str) -> String {
    let frames = b.feed(input.as_bytes()).unwrap();
    let mut out = String::new();
    for f in frames {
        out.push_str(std::str::from_utf8(&f.block).unwrap());
        out.push_str(std::str::from_utf8(f.delimiter).unwrap());
    }
    out
}

fn error_message(block: &str) -> String {
    let start = block.find(r#"error":{"#).expect("error object");
    let rest = &block[start..];
    let m = rest.find(r#""message":""#).expect("message") + r#""message":""#.len();
    let end = rest[m..].find("\"}").expect("message end");
    rest[m..m + end].to_owned()
}

#[test]
fn cr9872_r4_major_empty_typed_error_does_not_suppress_untyped_policy_terminal() {
    // TS: {"type":"error"} yields no bare verdict, so the later untyped policy envelope wins.
    let mut b = TerminalBoundary::new();
    let out = feed_text(
        &mut b,
        concat!(
            "data: {\"type\":\"error\"}\n\n",
            "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
        ),
    );
    assert_eq!(
        out,
        concat!(
            "data: {\"type\":\"error\"}\n\n",
            "event: response.failed\ndata: {\"type\":\"response.failed\",\"retryable\":false,\"response\":{\"status\":\"failed\",\"error\":{\"type\":\"cyber_policy\",\"code\":\"cyber_policy\",\"message\":\"late\"},\"last_error\":{\"type\":\"cyber_policy\",\"code\":\"cyber_policy\",\"message\":\"late\"},\"retryable\":false}}\n\n",
        )
    );
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));

    // Control: a typed error with a nonblank class is evidence and keeps the untyped envelope out.
    let mut c = TerminalBoundary::new();
    let out_c = feed_text(
        &mut c,
        concat!(
            "data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n",
            "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
        ),
    );
    assert_eq!(
        out_c,
        "data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n"
    );
    assert_eq!(c.terminal_seen(), None);

    // Blank fields are not evidence either.
    let mut blank = TerminalBoundary::new();
    feed_text(
        &mut blank,
        "data: {\"type\":\"error\",\"code\":\"  \",\"message\":\" \"}\n\n",
    );
    feed_text(
        &mut blank,
        "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
    );
    assert_eq!(blank.terminal_seen(), Some(TerminalKind::Failed));
}

#[test]
fn cr9872_r4_major_overflow_predicate_ignores_empty_typed_error() {
    // An empty typed error must not make the overflow predicate reject the later policy terminal.
    let mut b = TerminalBoundary::try_with_limits(4096, 1).unwrap();
    assert_eq!(b.feed(b"data: {\"type\":\"error\"}\n\n").unwrap().len(), 1);
    let frames = b
        .feed(
            concat!(
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"second\"}\n\n",
            )
            .as_bytes(),
        )
        .expect("policy terminal after an empty typed error suppresses trailing overflow");
    assert_eq!(frames.len(), 1);
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));

    // Control with qualifying typed evidence: the overflow is reported.
    let mut c = TerminalBoundary::try_with_limits(4096, 1).unwrap();
    assert_eq!(
        c.feed(b"data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n")
            .unwrap()
            .len(),
        1
    );
    let err = c
        .feed(
            concat!(
                "data: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"late\"}}\n\n",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"second\"}\n\n",
            )
            .as_bytes(),
        )
        .expect_err("untyped policy loses to classed typed evidence");
    assert_eq!(err, SseFrameError::FrameCountLimit { max_frames: 1 });
}

#[test]
fn cr9872_r4_minor_nested_message_keeps_leading_whitespace_inside_evidence_bound() {
    let pad = " ".repeat(512);
    let generic = r#"event: response.failed
data: {"type":"response.failed","response":{"status":"failed","error":{"type":"server_error","code":null,"message":"Upstream reported a non-replayable failed completion."},"last_error":{"type":"server_error","code":null,"message":"Upstream reported a non-replayable failed completion."},"retryable":false}}"#;
    for envelope in [
        format!(
            r#"{{"error":{{"message":"{pad}Blocked by our safety systems.","retryable":false}}}}"#
        ),
        format!(
            r#"{{"type":"error","error":{{"message":"{pad}Blocked by our safety systems.","retryable":false}}}}"#
        ),
    ] {
        let mut b = TerminalBoundary::new();
        let frames = b.feed(format!("data: {envelope}\n\n").as_bytes()).unwrap();
        assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
        assert_eq!(
            std::str::from_utf8(&frames[0].block).unwrap(),
            generic,
            "{envelope}"
        );
    }

    // Without padding the same copy is still recognized as a safety refusal.
    let mut b = TerminalBoundary::new();
    let frames = b
        .feed(b"data: {\"error\":{\"message\":\"Blocked by our safety systems.\",\"retryable\":false}}\n\n")
        .unwrap();
    let out = std::str::from_utf8(&frames[0].block).unwrap();
    assert!(
        out.contains(r#""type":"invalid_request_error","code":"invalid_prompt""#),
        "{out}"
    );

    // A typed envelope's own message is still trimmed (TS reads it through field()).
    let typed_root = format!(
        r#"{{"type":"error","message":"{pad}Blocked by our safety systems.","retryable":false}}"#
    );
    let mut t = TerminalBoundary::new();
    let tf = t
        .feed(format!("data: {typed_root}\n\n").as_bytes())
        .unwrap();
    let tout = std::str::from_utf8(&tf[0].block).unwrap();
    assert!(tout.contains(r#""code":"invalid_prompt""#), "{tout}");
}

#[test]
fn cr9872_r4_minor_typed_policy_rewrite_keeps_non_data_fields() {
    let mut b = TerminalBoundary::new();
    let out = feed_text(
        &mut b,
        "id: 7\nevent: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"r1\",\"incomplete_details\":{\"code\":\"cyber_policy\",\"message\":\"blocked\"}}}\n\n",
    );
    assert_eq!(
        out,
        "id: 7\nevent: response.failed\ndata: {\"type\":\"response.failed\",\"retryable\":false,\"response\":{\"id\":\"r1\",\"status\":\"failed\",\"error\":{\"type\":\"cyber_policy\",\"code\":\"cyber_policy\",\"message\":\"blocked\"},\"last_error\":{\"type\":\"cyber_policy\",\"code\":\"cyber_policy\",\"message\":\"blocked\"},\"retryable\":false}}\n\n"
    );

    // No event line: one is prepended; CRLF line endings and comment/id lines are kept.
    let mut c = TerminalBoundary::new();
    let out_c = feed_text(
        &mut c,
        ": c\r\nid: 9\r\ndata: {\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"blocked\"}\r\n\r\n",
    );
    assert_eq!(
        out_c,
        "event: response.failed\r\n: c\r\nid: 9\r\ndata: {\"code\":\"cyber_policy\",\"message\":\"blocked\",\"type\":\"response.failed\",\"retryable\":false,\"response\":{\"status\":\"failed\",\"error\":{\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"blocked\"},\"last_error\":{\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"blocked\"},\"retryable\":false}}\r\n\r\n"
    );

    // Untyped policy envelopes still get a fresh block without upstream lines.
    let mut u = TerminalBoundary::new();
    let out_u = feed_text(
        &mut u,
        "id: 7\ndata: {\"error\":{\"code\":\"cyber_policy\",\"message\":\"blocked\"}}\n\n",
    );
    assert!(
        out_u.starts_with("event: response.failed\ndata: "),
        "{out_u}"
    );
    assert!(!out_u.contains("id: 7"), "{out_u}");
}

#[test]
fn cr9872_r4_minor_policy_message_is_bounded_to_512_utf16_units() {
    let long = "a".repeat(513);
    let mut b = TerminalBoundary::new();
    let out = feed_text(
        &mut b,
        &format!(
            "data: {{\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"{long}\"}}\n\n"
        ),
    );
    assert_eq!(error_message(&out), "a".repeat(512));
    let last = out.rfind(r#""last_error":{"#).unwrap();
    assert_eq!(error_message(&out[last..]), "a".repeat(512));
    // The preserved root field is upstream metadata and is forwarded as-is (TS keeps it too).
    assert!(out.contains(&format!(r#""message":"{long}""#)));

    // TS slices UTF-16 units, leaving a lone high surrogate that JSON.stringify escapes.
    let astral = format!("{}\u{1F600}b", "a".repeat(511));
    let mut c = TerminalBoundary::new();
    let out_c = feed_text(
        &mut c,
        &format!(
            "data: {{\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"{astral}\"}}\n\n"
        ),
    );
    assert_eq!(error_message(&out_c), format!("{}\\ud83d", "a".repeat(511)));

    // Short messages are unchanged.
    let mut s = TerminalBoundary::new();
    let out_s = feed_text(
        &mut s,
        "data: {\"type\":\"error\",\"code\":\"cyber_policy\",\"message\":\"short\"}\n\n",
    );
    assert_eq!(error_message(&out_s), "short");
}

#[test]
fn cr9872_r4_minor_policy_rewrite_indexes_keys_linearly() {
    let mut keys = String::with_capacity(40_000 * 12);
    for i in 0..40_000 {
        keys.push_str(&format!("\"k{i}\":0,"));
    }
    let payload = format!(
        r#"{{"type":"response.incomplete",{keys}"response":{{"id":"r1","incomplete_details":{{"code":"cyber_policy"}}}}}}"#
    );
    let started = Instant::now();
    let mut b = TerminalBoundary::new();
    let out = feed_text(&mut b, &format!("data: {payload}\n\n"));
    let elapsed = started.elapsed();
    assert_eq!(b.terminal_seen(), Some(TerminalKind::Failed));
    assert!(out.contains(r#""k0":0,"#) && out.contains(r#""k39999":0,"#));
    assert!(
        elapsed.as_millis() < 1500,
        "policy rewrite took {elapsed:?}"
    );

    // Duplicate keys still keep first position with last value.
    let mut d = TerminalBoundary::new();
    let out_d = feed_text(
        &mut d,
        "data: {\"type\":\"error\",\"a\":1,\"b\":2,\"a\":3,\"code\":\"cyber_policy\"}\n\n",
    );
    assert!(
        out_d.contains(r#"data: {"a":3,"b":2,"code":"cyber_policy","type":"response.failed""#),
        "{out_d}"
    );
}

#![deny(unsafe_op_in_unsafe_fn)]
//! What a caller is told when the exchange with the Home breaks. Before the data request is sent the
//! answer invites a retry; once the Home may hold the turn, nothing in it may.

mod common;
use common::*;

use std::path::PathBuf;
use std::sync::atomic::Ordering;

const KEY_ID: &str = "link:replay-refusal";
const LINK_ID: &str = "lnk_0123456789abcdef";

struct Attached {
    home: MockHomeServer,
    listen_port: u16,
    ocx_home: PathBuf,
    codex_home: PathBuf,
    _scratch: Scratch,
}

impl Attached {
    fn start(label: &str) -> Self {
        let scratch = Scratch::new(label);
        let ocx_home = scratch.0.join("opencodex");
        let codex_home = scratch.0.join("codex");
        std::fs::create_dir_all(&ocx_home).unwrap();
        std::fs::create_dir_all(&codex_home).unwrap();
        let raw_token = format!("ocx_data_{}", "c".repeat(40));
        let home = MockHomeServer::start(&raw_token, KEY_ID, LINK_ID);
        let creds = format!("{{\"apiKeyId\":\"{KEY_ID}\",\"key\":\"{raw_token}\"}}");
        // A picked port is free only until something else binds it, so a lost race picks again.
        let mut attempts = 0;
        let (listen_port, code, err) = loop {
            attempts += 1;
            let port = unique_link_port();
            let (code, _, err) = run_bin(
                &ocx_home,
                &codex_home,
                port,
                &attach_args(&home.port.to_string(), LINK_ID, &port.to_string()),
                Some(creds.as_bytes()),
            );
            if code == 0 || attempts == 3 || !err.contains("child_port_busy") {
                break (port, code, err);
            }
        };
        let attached = Self {
            home,
            listen_port,
            ocx_home,
            codex_home,
            _scratch: scratch,
        };
        assert_eq!(code, 0, "attach stderr: {err}");
        attached
    }

    fn fault(&self, fault: DataFault) {
        *self.home.state.data_fault.lock().unwrap() = fault;
    }

    fn turns(&self) -> usize {
        self.home.state.turns_received.load(Ordering::SeqCst)
    }

    fn post(&self, body: &str) -> Answer {
        self.send(&format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            self.listen_port,
            body.len()
        ))
    }

    fn get_models(&self) -> Answer {
        self.send(&format!(
            "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            self.listen_port
        ))
    }

    fn send(&self, raw: &str) -> Answer {
        Answer::parse(&raw_http_exchange(self.listen_port, raw))
    }
}

impl Drop for Attached {
    fn drop(&mut self) {
        let _ = output_child(&mut child_command(
            &self.ocx_home,
            &self.codex_home,
            self.listen_port,
            &["detach"],
        ));
    }
}

#[derive(Debug)]
struct Answer {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Answer {
    fn parse(raw: &str) -> Self {
        let (head, body) = raw
            .split_once("\r\n\r\n")
            .unwrap_or_else(|| panic!("no response head in {raw:?}"));
        let mut lines = head.split("\r\n");
        let status = lines.next().unwrap().split(' ').nth(1).unwrap();
        Self {
            status: status.parse().unwrap(),
            headers: lines
                .filter_map(|line| line.split_once(": "))
                .map(|(k, v)| (k.to_ascii_lowercase(), v.to_owned()))
                .collect(),
            body: body.to_owned(),
        }
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// The answer TypeScript gives for the same failure (`tests/clients/link-ocx-child-conformance.test.ts`).
fn assert_matches_shared_case(answer: &Answer, id: &str, context: &str) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/link/ocx-child-conformance.json");
    let suite: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let case = suite["replayRefusalCases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == id)
        .unwrap_or_else(|| panic!("no shared case {id}"));
    assert_eq!(
        u64::from(answer.status),
        case["expectedStatus"].as_u64().unwrap(),
        "{context}: {answer:?}"
    );
    assert_eq!(
        answer.header("retry-after"),
        case["expectedRetryAfter"].as_str(),
        "{context}: {answer:?}"
    );
    assert_eq!(
        answer.header("x-should-retry"),
        case["expectedShouldRetry"].as_str(),
        "{context}: {answer:?}"
    );
    if let Some(body) = case["expectedBody"].as_str() {
        assert_eq!(answer.body, body, "{context}");
    }
    assert_eq!(
        answer.header("x-opencodex-link-request-id").map(str::len),
        Some(32),
        "{context}: {answer:?}"
    );
}

#[test]
fn a_turn_the_home_may_hold_is_never_answered_with_a_retry_invitation() {
    let child = Attached::start("replay-refusal");
    for (fault, case) in [
        (DataFault::DropBeforeHead, "post_transport_lost"),
        (DataFault::MalformedHead, "post_transport_lost"),
        (DataFault::DropAfterContinue, "post_transport_lost"),
        (DataFault::OversizedHead, "post_response_refused"),
        (DataFault::InvalidFraming, "post_response_refused"),
        (DataFault::OversizedBody, "post_response_refused"),
    ] {
        child.fault(fault);
        let before = child.turns();
        let answer = child.post("{\"model\":\"gpt-5\",\"input\":\"run the tool\"}");
        assert_eq!(
            child.turns(),
            before + 1,
            "{fault:?}: the Home got the turn once"
        );
        assert_matches_shared_case(&answer, case, &format!("{fault:?}"));
        assert!(!answer.body.contains("home_unreachable"), "{answer:?}");
    }

    // A body larger than the socket buffers, so the Child is still writing it when the Home leaves.
    child.fault(DataFault::DropMidBody);
    let answer = child.post(&format!("{{\"input\":\"{}\"}}", "x".repeat(16 << 20)));
    assert_matches_shared_case(&answer, "post_transport_lost", "DropMidBody");

    // A POST without a body is complete once its head is written.
    child.fault(DataFault::DropBeforeHead);
    assert_matches_shared_case(&child.post(""), "post_transport_lost", "empty body");
}

/// Windows may discard received data on a reset, which leaves the refusal as the only honest answer.
#[cfg(unix)]
#[test]
fn an_answer_sent_before_the_body_was_read_reaches_the_caller() {
    let child = Attached::start("replay-early-answer");
    child.fault(DataFault::BusyBeforeBody);
    let answer = child.post(&format!("{{\"input\":\"{}\"}}", "x".repeat(16 << 20)));
    assert_eq!(answer.status, 503, "{answer:?}");
    assert_eq!(answer.header("retry-after"), Some("7"), "{answer:?}");
    assert!(!answer.body.contains("home_unreachable"), "{answer:?}");
    assert_eq!(child.turns(), 0);
}

#[test]
fn a_home_lost_mid_stream_truncates_the_answer_and_never_starts_a_second_one() {
    let child = Attached::start("replay-mid-stream");
    child.fault(DataFault::DropMidStream);
    let answer = child.post("{\"model\":\"gpt-5\",\"input\":\"run the tool\"}");
    assert_eq!(child.turns(), 1);
    assert_eq!(answer.status, 200, "{answer:?}");
    assert_eq!(answer.header("retry-after"), None, "{answer:?}");
    // No terminating chunk: the caller sees a cut stream, and nothing is appended to it.
    assert_eq!(answer.body, "f\r\ndata: {\"a\":1}\n\n\r\n");
}

#[test]
fn a_turn_that_never_left_this_device_keeps_the_retryable_answer() {
    let mut child = Attached::start("replay-before-send");
    let turn = "{\"model\":\"gpt-5\",\"input\":\"run the tool\"}";

    child.fault(DataFault::DropDuringPreflight);
    let answer = child.post(turn);
    assert_matches_shared_case(&answer, "post_not_sent", "DropDuringPreflight");
    assert!(answer.body.contains("\"code\":\"home_unreachable\""));

    child.home.shutdown();
    let answer = child.post(turn);
    assert_matches_shared_case(&answer, "post_not_sent", "connection refused");
    assert!(answer.body.contains("\"code\":\"home_unreachable\""));
    assert_eq!(child.turns(), 0);
}

#[test]
fn a_read_that_carries_no_turn_keeps_the_retryable_answer() {
    let child = Attached::start("replay-safe-method");
    child.fault(DataFault::DropBeforeHead);
    let answer = child.get_models();
    assert_matches_shared_case(&answer, "get_transport_lost", "GET");
    assert!(answer.body.contains("\"code\":\"home_unreachable\""));

    child.fault(DataFault::OversizedHead);
    let answer = child.get_models();
    assert_eq!(answer.status, 502, "{answer:?}");
}

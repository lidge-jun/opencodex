//! JSON ABI envelope and `ocx-protocol` bridge tests.

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use serde_json::{Value, json};

fn call(op: &str, payload: Value) -> Value {
    let raw = dispatch_json(&json!({ "op": op, "payload": payload }).to_string());
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn abi_envelope_reports_errors_without_panicking() {
    let bad_json: Value = serde_json::from_str(&dispatch_json("{not valid")).unwrap();
    assert_eq!(bad_json["ok"], json!(false));
    assert_eq!(bad_json["abiVersion"], json!(ABI_VERSION));
    assert_eq!(bad_json["error"]["code"], json!("invalid_json"));

    let unknown = call("does_not_exist", json!({}));
    assert_eq!(unknown["ok"], json!(false));
    assert_eq!(unknown["error"]["code"], json!("unknown_op"));
}

#[test]
fn protocol_sse_decode_and_turn_evaluation_work_over_json_abi() {
    let decoded = call(
        "protocol_decode_sse",
        json!({
            "chunks": [
                "\u{FEFF}: keepalive\r\nevent: response.output_text.delta\r",
                "\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n"
            ],
            "includeComments": true
        }),
    );
    assert_eq!(decoded["ok"], json!(true));
    assert_eq!(
        decoded["data"]["records"],
        json!([
            { "kind": "comment", "comment": "keepalive" },
            {
                "kind": "event",
                "event": "response.output_text.delta",
                "data": "{\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}"
            }
        ])
    );

    let veto_yes = call(
        "protocol_inspect_body_veto",
        json!({ "payload": "{\"error\":{\"retryable\":false,\"message\":\"stop\"}}" }),
    );
    assert_eq!(veto_yes["data"]["veto"], json!(true));

    let veto_no = call(
        "protocol_inspect_body_veto",
        json!({ "payload": "{\"type\":\"response.output_text.delta\",\"delta\":\"retryable: false\"}" }),
    );
    assert_eq!(veto_no["data"]["veto"], json!(false));

    let turn = call(
        "protocol_evaluate_turn",
        json!({
            "shouldRetryHeader": "false",
            "events": [
                {
                    "event": "response.created",
                    "data": "{\"type\":\"response.created\",\"response\":{\"id\":\"r1\"}}"
                },
                {
                    "event": "response.output_text.delta",
                    "data": "{\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}"
                }
            ]
        }),
    );
    assert_eq!(turn["ok"], json!(true));
    assert_eq!(turn["data"]["sealed"], json!(true));
    assert_eq!(turn["data"]["sealReason"], json!("header_veto"));
    assert_eq!(turn["data"]["outputCommitted"], json!(true));
    assert_eq!(turn["data"]["canReplay"], json!(false));
    assert_eq!(turn["data"]["decisions"][0]["kind"], json!("hold"));
    assert_eq!(turn["data"]["decisions"][1]["kind"], json!("committed"));
    assert_eq!(
        turn["data"]["decisions"][1]["reason"],
        json!({ "code": "output_event", "eventType": "response.output_text.delta" })
    );
}

#[test]
fn circuit_breaker_and_pool_round_trip_through_json_abi() {
    let now = 1_796_000_000_000_u64;
    let config = json!({
        "failureThreshold": 1,
        "successThreshold": 1,
        "openTimeoutMs": 5000,
        "halfOpenMaxProbes": 1
    });

    let failed = call(
        "circuit_record",
        json!({
            "config": config,
            "outcome": "failure",
            "nowMs": now
        }),
    );
    assert_eq!(failed["ok"], json!(true));
    assert_eq!(failed["data"]["currentState"], json!("open"));
    let open_snap = failed["data"]["snapshot"].clone();

    let selected = call(
        "select_account",
        json!({
            "nowMs": now + 1_000,
            "target": { "family": "gemini" },
            "circuitConfig": config,
            "accounts": [
                { "id": "a", "circuit": open_snap },
                { "id": "b" }
            ]
        }),
    );
    assert_eq!(selected["ok"], json!(true));
    assert_eq!(selected["data"]["accountId"], json!("b"));
    assert_eq!(selected["data"]["skipped"][0]["accountId"], json!("a"));
    assert_eq!(
        selected["data"]["skipped"][0]["reason"],
        json!("circuit_open")
    );
    assert_eq!(
        selected["data"]["skipped"][0]["retryAtMs"],
        json!(now + 5_000)
    );
}

#[test]
fn wasi_cli_binary_dispatches_stdin_and_rejects_invalid_utf8() {
    use std::io::Write;
    use std::process::Stdio;

    let bin = env!("CARGO_BIN_EXE_ocx-core-wasm-wasi");
    let mut child = process::command(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let req = json!({
        "op": "classify_usage_failure",
        "payload": { "stdout": "", "stderr": "Please sign in" }
    })
    .to_string();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(req.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["data"]["status"], json!("needs_login"));

    let mut bad = process::command(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    bad.stdin
        .as_mut()
        .unwrap()
        .write_all(&[0xff, 0xfe])
        .unwrap();
    let bad_out = bad.wait_with_output().unwrap();
    assert_eq!(bad_out.status.code(), Some(2));
    let bad_body: Value = serde_json::from_slice(&bad_out.stdout).unwrap();
    assert_eq!(bad_body["ok"], json!(false));
    assert_eq!(bad_body["error"]["code"], json!("invalid_utf8"));
}

#[test]
fn raw_requests_are_read_as_in_typescript() {
    // Text, because a JSON file cannot hold documents that serde_json refuses.
    for line in include_str!("fixtures/raw_abi_requests.tsv").lines() {
        let (expected, request) = line.split_once('\t').unwrap();
        let actual: Value = serde_json::from_str(&dispatch_json(request)).unwrap();
        let outcome = actual["error"]["code"].as_str().unwrap_or("ok");
        assert_eq!(outcome, expected, "{request}");
    }
}

#[test]
fn shared_golden_parity_vectors_match_rust_dispatch() {
    let raw = include_str!("../../ocx-e2e/vectors/wasm/golden_parity_vectors.json");
    let vectors: Vec<Value> = serde_json::from_str(raw).unwrap();
    assert!(vectors.len() >= 20);
    for vec in vectors {
        let name = vec["name"].as_str().unwrap();
        let req_str = vec["request"].to_string();
        let actual: Value = serde_json::from_str(&dispatch_json(&req_str)).unwrap();
        if let Some(expected) = vec.get("expected") {
            assert_eq!(&actual, expected, "golden vector `{name}` mismatch");
        } else {
            let expected_code = vec["expectedErrorCode"].as_str().unwrap();
            assert_eq!(actual["ok"], json!(false), "golden vector `{name}`");
            assert_eq!(actual["abiVersion"], json!(ABI_VERSION), "{name}");
            assert_eq!(actual["error"]["code"], json!(expected_code), "{name}");
        }
    }
}

mod process {
    #[expect(
        clippy::disallowed_methods,
        reason = "Launch integration test subprocesses"
    )]
    pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
        std::process::Command::new(program)
    }
}

//! The capture-only MCP server: its answers, and the program as a parent would use it.

mod common;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio};
use std::time::{Duration, Instant};

use common::TestEnv;
use ocx_acp::{CaptureServer, MAX_ARGUMENT_BYTES, parse_catalog, serve_capture};
use serde_json::{Value, json};

fn catalog() -> Value {
    let tool = |name: &str, schema: Value| json!({ "name": name, "description": "Does it", "inputSchema": schema });
    json!([
        tool(
            "lookup",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "minimum": 1 },
                    "kind": { "enum": ["a", "b"] },
                    "owner": { "$ref": "#/$defs/person" },
                    "code": { "type": "string", "pattern": "^(?!0)[0-9]+$" }
                },
                "required": ["id"],
                "additionalProperties": false,
                "$defs": { "person": { "type": "object", "required": ["name"] } }
            })
        ),
        tool("open", json!({ "type": "object" })),
        tool(
            "slow",
            json!({ "type": "object",
            "properties": { "text": { "pattern": "^(?=(a+)+$)(a+)+b$" } } })
        ),
        tool(
            "remote",
            json!({ "type": "object",
            "properties": { "x": { "$ref": "https://schemas.example.invalid/x.json" } } })
        ),
        tool(
            "broken",
            json!({ "type": "object", "properties": { "x": { "type": "canary" } } })
        ),
        tool(
            "draft7",
            json!({ "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object", "properties": { "pair": { "items": [{ "type": "string" }] } } })
        ),
    ])
}

fn server() -> CaptureServer {
    CaptureServer::new(parse_catalog(&catalog().to_string()).unwrap())
}

fn call(name: &str, arguments: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": name, "arguments": arguments } })
}

fn ask(server: &mut CaptureServer, message: &Value) -> Option<Value> {
    let answer = server.answer(message.to_string().as_bytes())?;
    assert!(!answer.contains('\n'));
    Some(serde_json::from_str(&answer).unwrap())
}

/// The text of an error result.
fn refusal(server: &mut CaptureServer, message: &Value) -> String {
    let answer = ask(server, message).unwrap_or_else(|| panic!("captured: {message}"));
    assert_eq!(answer["id"], 7);
    assert_eq!(answer["result"]["isError"], true, "{answer}");
    answer["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_string()
}

#[test]
fn the_handshake_keeps_a_known_revision_and_offers_the_newest_otherwise() {
    let mut server = server();
    for (requested, answered) in [
        ("2025-06-18", "2025-06-18"),
        ("2024-11-05", "2024-11-05"),
        ("2099-01-01", "2025-11-25"),
    ] {
        let answer = ask(
            &mut server,
            &json!({ "jsonrpc": "2.0", "id": "init", "method": "initialize",
                     "params": { "protocolVersion": requested, "capabilities": {} } }),
        )
        .unwrap();
        assert_eq!(answer["id"], "init");
        assert_eq!(answer["result"]["protocolVersion"], answered);
        assert_eq!(answer["result"]["capabilities"], json!({ "tools": {} }));
    }
    let ping = ask(
        &mut server,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }),
    );
    assert_eq!(
        ping,
        Some(json!({ "jsonrpc": "2.0", "id": 1, "result": {} }))
    );
}

#[test]
fn the_list_shows_the_catalog_as_it_came() {
    let answer = ask(
        &mut server(),
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    assert_eq!(answer.unwrap()["result"]["tools"], catalog());
}

#[test]
fn valid_calls_stay_open() {
    let mut server = server();
    for message in [
        call("lookup", json!({ "id": 7 })),
        call(
            "lookup",
            json!({ "id": 1, "kind": "b", "owner": { "name": "x" }, "code": "10" }),
        ),
        call("open", json!({ "anything": [1, { "goes": null }] })),
        call("draft7", json!({ "pair": ["x", 1] })),
        json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "open" } }),
    ] {
        assert_eq!(ask(&mut server, &message), None, "{message}");
    }
}

#[test]
fn arguments_that_break_the_schema_are_refused_without_their_values() {
    let mut server = server();
    for (arguments, place) in [
        (json!({}), "- /:"),
        (json!({ "id": "canary" }), "- /id:"),
        (json!({ "id": 0 }), "- /id:"),
        (json!({ "id": 1, "kind": "canary" }), "- /kind:"),
        (json!({ "id": 1, "owner": {} }), "- /owner:"),
        (json!({ "id": 1, "code": "0123canary" }), "- /code:"),
        (json!({ "id": 1, "other": 1 }), "- /:"),
    ] {
        let text = refusal(&mut server, &call("lookup", arguments.clone()));
        assert!(text.contains(place), "{arguments}: {text}");
        assert!(!text.contains("canary"), "{text}");
    }
    let text = refusal(&mut server, &call("draft7", json!({ "pair": [1] })));
    assert!(text.contains("- /pair/0:"), "{text}");
    let many: Value = (0..200)
        .map(|n| (format!("k{n}"), json!(n)))
        .collect::<serde_json::Map<_, _>>()
        .into();
    assert!(refusal(&mut server, &call("lookup", many)).len() < 1_200);
}

#[test]
fn a_schema_that_cannot_be_checked_captures_nothing() {
    let mut server = server();
    for name in ["remote", "broken"] {
        for _ in 0..2 {
            let text = refusal(&mut server, &call(name, json!({})));
            assert!(text.contains("schema of this tool is invalid"), "{text}");
        }
    }
    // The other tools are not affected.
    assert_eq!(ask(&mut server, &call("open", json!({}))), None);
}

#[test]
fn an_expensive_pattern_ends_in_a_refusal() {
    let started = Instant::now();
    let text = json!({ "text": "a".repeat(5_000) });
    refusal(&mut server(), &call("slow", text));
    assert!(started.elapsed() < Duration::from_secs(20));
}

#[test]
fn argument_size_depth_and_count_are_limited() {
    let mut server = server();
    // {"x":"…"} adds eight bytes to the text.
    let sized = |bytes: usize| call("open", json!({ "x": "x".repeat(bytes - 8) }));
    assert_eq!(ask(&mut server, &sized(MAX_ARGUMENT_BYTES)), None);
    assert!(refusal(&mut server, &sized(MAX_ARGUMENT_BYTES + 1)).contains("2 MiB"));

    let nested = |levels: usize| (0..levels).fold(json!(1), |inner, _| json!({ "n": inner }));
    assert_eq!(ask(&mut server, &call("open", nested(64))), None);
    assert!(refusal(&mut server, &call("open", nested(65))).contains("nested"));

    // The object and the array count as well.
    let wide = |items: usize| call("open", json!({ "x": vec![0; items] }));
    assert_eq!(ask(&mut server, &wide(9_998)), None);
    assert!(refusal(&mut server, &wide(9_999)).contains("too many"));
}

#[test]
fn protocol_errors_have_their_codes() {
    let mut server = server();
    let request = |method: &str, params: Value| {
        json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": params }).to_string()
    };
    for (line, code, id) in [
        (
            request("tools/call", json!({ "name": "canary" })),
            -32602,
            json!(7),
        ),
        (request("tools/call", json!({})), -32602, json!(7)),
        (
            request("tools/call", json!({ "name": "open", "arguments": [1] })),
            -32602,
            json!(7),
        ),
        (
            request("tools/call", json!({ "name": "open", "arguments": null })),
            -32602,
            json!(7),
        ),
        (request("resources/list", json!({})), -32601, json!(7)),
        (request("server/discover", json!({})), -32601, json!(7)),
        ("{".to_string(), -32700, Value::Null),
        ("[]".to_string(), -32600, Value::Null),
        ("1".to_string(), -32600, Value::Null),
        (r#"{"id":7,"method":"ping"}"#.to_string(), -32600, json!(7)),
        (
            r#"{"jsonrpc":"2.0","id":{},"method":"ping"}"#.to_string(),
            -32600,
            Value::Null,
        ),
        (
            r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#.to_string(),
            -32600,
            Value::Null,
        ),
    ] {
        let answer = server.answer(line.as_bytes()).unwrap();
        assert!(!answer.contains("canary"), "{answer}");
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(
            (&answer["error"]["code"], &answer["id"]),
            (&json!(code), &id),
            "{line}"
        );
    }
    for silent in [
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": 7 } }),
        json!({ "jsonrpc": "2.0", "method": "tools/call", "params": { "name": "canary" } }),
        json!({ "jsonrpc": "2.0", "id": 3, "result": {} }),
    ] {
        assert_eq!(ask(&mut server, &silent), None, "{silent}");
    }
}

#[test]
fn the_loop_survives_blank_and_oversized_lines_and_a_missing_line_end() {
    let ping = |id: u64| json!({ "jsonrpc": "2.0", "id": id, "method": "ping" }).to_string();
    let mut input = format!("\r\n  \n{}\r\n", ping(1)).into_bytes();
    input.extend(std::iter::repeat_n(b'x', 13 * 1024 * 1024));
    input.extend(format!("\n{}", ping(2)).bytes());
    let mut output = Vec::new();
    serve_capture(&mut server(), input.as_slice(), &mut output).unwrap();
    let answers: Vec<Value> = output
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect();
    assert_eq!(answers.len(), 3);
    assert_eq!(answers[0]["id"], 1);
    assert_eq!(answers[1]["error"]["code"], -32600);
    assert_eq!(answers[2]["id"], 2);
}

/// A parent that talks to the real program.
struct Parent {
    _env: TestEnv,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

fn program() -> Command {
    let mut command = common::process::command(env!("CARGO_BIN_EXE_ocx-acp-capture-mcp"));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

impl Parent {
    fn start(label: &str) -> Self {
        let env = TestEnv::new(label);
        let path = env.root.join("tools.json");
        fs::write(&path, catalog().to_string()).unwrap();
        let mut child = program().arg(&path).spawn().unwrap();
        Self {
            _env: env,
            stdin: child.stdin.take(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            child,
        }
    }

    fn send(&mut self, message: &Value) {
        writeln!(self.stdin.as_mut().unwrap(), "{message}").unwrap();
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap_or_else(|_| panic!("not a message: {line:?}"))
    }
}

#[test]
fn a_parent_sees_only_refused_calls_answered_and_ends_the_server_with_its_input() {
    let mut parent = Parent::start("capture-parent");
    let message = |id: u64, method: &str, params: Value| json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    parent.send(&message(
        1,
        "initialize",
        json!({ "protocolVersion": "2025-11-25" }),
    ));
    assert_eq!(parent.next()["id"], 1);
    parent.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    parent.send(&message(2, "tools/list", json!({})));
    assert_eq!(parent.next()["result"]["tools"], catalog());

    // Two parallel calls that are captured, three that are not, and a ping after them.
    parent.send(&message(
        3,
        "tools/call",
        json!({ "name": "lookup", "arguments": { "id": 7 } }),
    ));
    parent.send(&message(
        4,
        "tools/call",
        json!({ "name": "open", "arguments": {} }),
    ));
    parent.send(&message(
        5,
        "tools/call",
        json!({ "name": "lookup", "arguments": {} }),
    ));
    parent.send(&message(6, "tools/call", json!({ "name": "canary" })));
    parent.send(&message(
        7,
        "tools/call",
        json!({ "name": "remote", "arguments": {} }),
    ));
    parent.send(&message(8, "ping", json!({})));
    let answered: Vec<_> = (0..4).map(|_| parent.next()["id"].clone()).collect();
    assert_eq!(answered, [5, 6, 7, 8]);

    drop(parent.stdin.take());
    assert!(parent.child.wait().unwrap().success());
    let mut rest = String::new();
    parent.stdout.read_line(&mut rest).unwrap();
    assert_eq!(rest, "", "the captured calls never got an answer");
}

#[cfg(unix)]
#[test]
fn a_parent_that_stops_reading_ends_the_server() {
    let mut parent = Parent::start("capture-closed");
    let Parent {
        stdin,
        stdout,
        child,
        ..
    } = &mut parent;
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    // Close the reading side of the pipe and keep the writing side open.
    let (unused, _) = std::io::pipe().unwrap();
    drop(std::mem::replace(
        stdout,
        BufReader::new(ChildStdout::from(std::os::fd::OwnedFd::from(unused))),
    ));
    // A sibling test spawning a child can briefly inherit the read fd across fork/exec,
    // letting the first write succeed into the pipe buffer. Keep pinging while stdin stays
    // open until the server hits BrokenPipe and exits within a bounded deadline.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut stdin_open = true;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("ocx-acp-capture-mcp did not exit within 10s after parent closed stdout");
        }
        if stdin_open {
            let writer = stdin.as_mut().unwrap();
            if writeln!(writer, "{ping}")
                .and_then(|()| writer.flush())
                .is_err()
            {
                stdin_open = false;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(
        status.success(),
        "expected clean exit on broken stdout pipe, got {status}"
    );
}

#[test]
fn a_bad_start_fails_with_fixed_text() {
    let env = TestEnv::new("capture-bad");
    let path = env.root.join("tools.json");
    fs::write(&path, r#"[{"name":"canary"}]"#).unwrap();
    let run = |args: &[&str]| -> Output { program().args(args).output().unwrap() };
    let path = path.to_str().unwrap();
    for (args, code, text) in [
        (&[][..], 2, "Usage:"),
        (&[path, path][..], 2, "Usage:"),
        (
            &[path][..],
            1,
            "tool catalog contains an invalid definition",
        ),
        (
            &["/nonexistent/canary"][..],
            1,
            "tool catalog could not be read",
        ),
    ] {
        let output = run(args);
        assert_eq!(output.status.code(), Some(code), "{args:?}");
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(
            stderr.contains(text) && !stderr.contains("canary"),
            "{stderr}"
        );
    }
}

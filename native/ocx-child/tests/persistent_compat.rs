//! A downgraded Home could interpret a Codex Persistent request as an ordinary max-effort
//! generation. A proof on an earlier fetch or a different socket is not sufficient.
mod common;

use common::{
    MockHomeServer, PersistentProof, Scratch, child_command, run_bin, spawn_child, wait_until,
};
use ocx_child::state::ChildPaths;
use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Child, Stdio};
use std::sync::atomic::Ordering;
use std::time::Duration;

fn connect(scratch: &Scratch, home: &MockHomeServer) -> (ChildPaths, u16) {
    let paths = ChildPaths::new(scratch.0.join("ocx"), scratch.0.join("codex"));
    fs::create_dir_all(&paths.opencodex_home).unwrap();
    fs::create_dir_all(&paths.codex_home).unwrap();
    let port = common::unique_link_port();
    let key = json!({"apiKeyId":KEY,"key":TOKEN}).to_string();
    let (code, _, err) = run_bin(
        &paths.opencodex_home,
        &paths.codex_home,
        port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            LINK,
        ],
        Some(key.as_bytes()),
    );
    assert_eq!(code, 0, "connect: {err}");
    (paths, port)
}

const TOKEN: &str = "ocx_data_cccccccccccccccccccccccccccccccccccccccc";
const KEY: &str = "link:persistent-compat";
const LINK: &str = "lnk_0123456789abcdee";
const OPUS: &str = "lab/claude-opus-5-6";
const SONNET: &str = "lab/claude-sonnet-5-6";
const OTHER: &str = "kimi/kimi-k2.7";
const NATIVE: [&str; 2] = ["gpt-6.3-astra", "other/gpt-6.3-astra"];

/// The developer message Codex adds for a mode.
fn mode(text: &str) -> Value {
    json!({"role":"developer","content":[{"type":"input_text","text":format!("<persistent_mode>\n{text}\n</persistent_mode>")}]})
}
fn ours() -> Value {
    mode("OpenCodex Persistent (proxy-managed, high effort)")
}
fn theirs() -> Value {
    mode("Keep working until the task is complete.")
}

/// Model, input and whether an unproven Home must not see it once the request selects Persistent.
/// Keep in sync with tests/clients/link-persistent.test.ts.
fn texts() -> Vec<(&'static str, Value, bool)> {
    let words = json!([{"role":"user","content":[{"type":"input_text","text":"What is OpenCodex Persistent?"}]}]);
    let replaced = mode(
        "These persistent-mode instructions replace all previously provided persistent-mode instructions.\n\nOpenCodex Persistent. New profile.",
    );
    let mut rows = vec![
        (OTHER, json!([ours()]), true),
        (OPUS, json!([ours(), theirs()]), true),
        (OPUS, json!([theirs()]), false),
        (SONNET, json!([]), false),
        (SONNET, words, false),
    ];
    for model in NATIVE {
        rows.push((model, json!([ours(), theirs()]), false));
        rows.push((model, json!([theirs(), ours()]), true));
        rows.push((model, json!([theirs(), replaced]), true));
    }
    rows
}

/// Every place that can select Persistent, apart from the header.
fn selections() -> Vec<Value> {
    vec![
        json!({"reasoning":{"effort":"disabled"}}),
        json!({"reasoning":{"effort":"persistent"}}),
        json!({"reasoning_effort":"persistent"}),
        json!({"reasoning":{"effort":"medium","experimental":{"persistent":{"deadline":"24h"}}}}),
        json!({"client_metadata":{"x-codex-turn-metadata":r#"{"reasoning_effort":"persistent"}"#}}),
    ]
}

fn with(mut body: Value, fields: &Value) -> Value {
    for (key, value) in fields.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

#[test]
fn attach_only_installs_verified_proxy_offers_and_retains_native_models() {
    let home = MockHomeServer::start(TOKEN, KEY, LINK);
    let label = "OpenCodex Persistent (medium effort)";
    let native = json!({"slug":"other/gpt-6.3-astra","supported_reasoning_levels":[{"effort":"persistent"}],
        "model_messages":{"persistent_instructions":"native"}});
    let catalog = json!({"models":[native,
        {"slug":OPUS,"default_reasoning_level":"persistent","description":format!("Opus · {label}"),
            "supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"persistent","description":label}],
            "model_messages":{"persistent_instructions":"proxy"}},
        {"slug":SONNET,"supported_reasoning_levels":[{"effort":"high"},{"effort":"persistent"}],
            "model_messages":{"persistent_turn_budget":{"deadline_template":"OpenCodex deadline: {{ deadline }}"}}},
        {"slug":OTHER,"default_reasoning_level":"medium","description":format!("Kimi · {label}"),
            "supported_reasoning_levels":[
                {"effort":"medium","description":"Model default. This model has no selectable effort."},
                {"effort":"persistent","description":label}],
            "model_messages":{"persistent_instructions":"proxy"}}
    ]});
    let raw = serde_json::to_string_pretty(&catalog).unwrap();
    *home.state.catalog_body.lock().unwrap() = Some(raw.clone());
    for proof in [
        PersistentProof::Current,
        PersistentProof::Absent,
        PersistentProof::WrongNonce,
        PersistentProof::Duplicate,
    ] {
        *home.state.persistent_proof.lock().unwrap() = proof;
        let scratch = Scratch::new("persistent-catalog");
        let (paths, _) = connect(&scratch, &home);
        let bytes = fs::read(paths.codex_catalog_path()).unwrap();
        assert_eq!(fs::read(paths.catalog_backup_file).unwrap(), bytes);
        if matches!(proof, PersistentProof::Current) {
            assert_eq!(bytes, raw.as_bytes());
        } else {
            let saved: Value = serde_json::from_slice(&bytes).unwrap();
            let rows = &saved["models"];
            assert_eq!(rows[0], native);
            assert_eq!(rows[1]["description"], "Opus", "{proof:?}");
            assert_eq!(rows[1]["default_reasoning_level"], "medium");
            assert_eq!(
                rows[1]["supported_reasoning_levels"],
                json!([{"effort":"low"},{"effort":"medium"}])
            );
            assert_eq!(
                rows[2]["supported_reasoning_levels"],
                json!([{"effort":"high"}])
            );
            assert_eq!(rows[3]["supported_reasoning_levels"], json!([]));
            assert!(rows[3].get("default_reasoning_level").is_none());
            for i in [1, 2, 3] {
                assert!(rows[i].get("model_messages").is_none());
            }
        }
    }
}

struct Foreground(Child);
impl Drop for Foreground {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn relay(scratch: &Scratch, home: &MockHomeServer) -> (Foreground, u16) {
    let (paths, port) = connect(scratch, home);
    home.state.parity_reports.lock().unwrap().clear();
    let mut cmd = child_command(
        &paths.opencodex_home,
        &paths.codex_home,
        port,
        &["serve", "--foreground", "--listen-port", &port.to_string()],
    );
    let child = Foreground(spawn_child(cmd.stdin(Stdio::null())).unwrap());
    assert!(wait_until(Duration::from_secs(10), || !home
        .state
        .parity_reports
        .lock()
        .unwrap()
        .is_empty()));
    (child, port)
}

#[test]
fn each_http_turn_needs_its_own_home_proof_before_the_first_data_header() {
    let scratch = Scratch::new("persistent-compat");
    let home = MockHomeServer::start(TOKEN, KEY, LINK);
    let (_child, port) = relay(&scratch, &home);
    let request = |metadata: &Value, body: &str, compressed: bool, allowed: bool| {
        let before = home.state.responses_heads.load(Ordering::SeqCst);
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let encoding = if compressed {
            "Content-Encoding: zstd\r\n"
        } else {
            ""
        };
        let body = if compressed { "opaque" } else { body };
        write!(client, "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-codex-turn-metadata: {metadata}\r\nX-OpenCodex-Link-Persistent: 1\r\nX-OpenCodex-Link-Persistent-Proof: caller\r\nX-OpenCodex-Link-Response-Cancel: 1\r\n{encoding}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        let (head, reply) = response.split_once("\r\n\r\n").unwrap();
        let sent = home.state.responses_heads.load(Ordering::SeqCst) - before;
        assert_eq!(sent, usize::from(allowed), "{metadata}: {body}, {head}");
        assert_eq!(
            home.state.turns_received.load(Ordering::SeqCst),
            before + sent
        );
        if allowed {
            assert!(head.starts_with("HTTP/1.1 200 "), "{head}");
            let headers = home.state.responses_headers.lock().unwrap();
            for name in [
                "x-opencodex-link-persistent",
                "x-opencodex-link-persistent-proof",
                "x-opencodex-link-response-cancel",
            ] {
                assert!(
                    !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(name)),
                    "forwarded {name}"
                );
            }
        } else {
            assert!(head.starts_with("HTTP/1.1 400 "), "{head}");
            assert!(
                head.to_ascii_lowercase()
                    .lines()
                    .any(|s| s == "x-should-retry: false")
            );
            assert_eq!(
                serde_json::from_str::<Value>(reply).unwrap()["error"]["code"],
                "provider_persistent_stopped"
            );
        }
    };
    let turn = |model: &str, effort: &str| json!({"request_kind":"turn","model":model,"reasoning_effort":effort});
    let stale = |model: &str| {
        json!({"model":model,"input":[ours()],"reasoning":{"effort":"disabled"}}).to_string()
    };
    let summary = json!({"request_kind":"compaction","compaction":{"implementation":"responses_compaction_v2"}});
    for proof in [
        PersistentProof::Current,
        PersistentProof::Absent,
        PersistentProof::WrongNonce,
        PersistentProof::Duplicate,
        PersistentProof::Current,
    ] {
        *home.state.persistent_proof.lock().unwrap() = proof;
        let supported = matches!(proof, PersistentProof::Current);
        for (model, input, stopped) in texts() {
            let allowed = supported || !stopped;
            let body = json!({"model":model,"input":input});
            for fields in selections() {
                let body = with(body.clone(), &fields).to_string();
                request(&turn(model, "persistent"), &body, false, allowed);
                request(&summary, &body, false, allowed);
            }
            // A conflicting wire effort cannot override the active Codex selection.
            let fixed = with(body, &json!({"reasoning":{"effort":"medium"}})).to_string();
            request(&turn(model, "persistent"), &fixed, false, allowed);
            // A thread keeps the text after a move to a fixed effort.
            request(&turn(model, "medium"), &fixed, false, true);
            request(&summary, &fixed, false, true);
        }
        for fields in [
            json!({}),
            json!({"reasoning":{}}),
            json!({"reasoning":{"effort":0}}),
            json!({"reasoning":{"effort":"none"}}),
        ] {
            let body = with(json!({"model":OPUS,"input":[ours()]}), &fields).to_string();
            request(&summary, &body, false, true);
        }
        let escaped = stale(OPUS).replace("OpenCodex", "\\u004fpenCodex");
        request(&turn(OPUS, "persistent"), &escaped, false, supported);
        // Only the header can be read. A summary names neither its model nor its mode there.
        let broken = stale(OPUS).trim_end_matches('}').to_owned();
        for model in [OPUS, OTHER] {
            request(&turn(model, "persistent"), "", true, supported);
            request(&turn(model, "persistent"), &broken, false, supported);
            request(&turn(model, "medium"), "", true, true);
        }
        for model in NATIVE {
            request(&turn(model, "persistent"), "", true, true);
        }
        request(&summary, "", true, true);
        request(&summary, &broken, false, true);
        request(&json!({}), &stale(OPUS), false, true);
    }
}

#[test]
fn legacy_compact_checks_the_original_mode_before_an_old_home_can_reroute_it() {
    let scratch = Scratch::new("legacy-compact");
    let home = MockHomeServer::start(TOKEN, KEY, LINK);
    let (_child, port) = relay(&scratch, &home);
    let request = |meta: Option<&Value>, body: Value, compressed: bool, allowed: bool| {
        let headers = &home.state.observed_data_headers;
        headers.lock().unwrap().clear();
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let metadata = meta
            .map(|m| format!("X-Codex-Turn-Metadata: {m}\r\n"))
            .unwrap_or_default();
        let (encoding, wire) = if compressed {
            ("Content-Encoding: zstd\r\n", "opaque".to_owned())
        } else {
            ("", body.to_string())
        };
        write!(client, "POST /v1/responses/compact HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Test-Compact: v1\r\n{metadata}{encoding}Content-Length: {}\r\n\r\n{wire}", wire.len()).unwrap();
        // v1 compact is a single non-streaming exchange. Finishing the upload
        // must not trigger the streaming Responses cancellation watcher.
        client.shutdown(std::net::Shutdown::Write).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        let (head, reply) = response.split_once("\r\n\r\n").unwrap();
        let sent = headers
            .lock()
            .unwrap()
            .iter()
            .filter(|fields| {
                fields
                    .iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case("x-test-compact") && v == "v1")
            })
            .count();
        assert_eq!(sent, usize::from(allowed), "{metadata}{wire}: {head}");
        if allowed {
            // MockHomeServer authenticates and reads the POST but has no v1
            // compact handler. Its 404 distinguishes relay from local refusal.
            assert!(head.starts_with("HTTP/1.1 404 "), "{head}");
        } else {
            assert!(head.starts_with("HTTP/1.1 400 "), "{head}");
            assert!(
                head.to_ascii_lowercase()
                    .lines()
                    .any(|s| s == "x-should-retry: false")
            );
            assert_eq!(
                serde_json::from_str::<Value>(reply).unwrap()["error"]["code"],
                "provider_persistent_stopped"
            );
        }
    };
    let summary =
        json!({"request_kind":"compaction","compaction":{"implementation":"responses_compaction"}});
    let mut selected = summary.clone();
    selected["reasoning_effort"] = json!("persistent");
    for proof in [
        PersistentProof::Absent,
        PersistentProof::Current,
        PersistentProof::WrongNonce,
        PersistentProof::Duplicate,
    ] {
        *home.state.persistent_proof.lock().unwrap() = proof;
        let supported = matches!(proof, PersistentProof::Current);
        for (model, input, stopped) in texts() {
            let allowed = supported || !stopped;
            let body = json!({"model":model,"input":input});
            for fields in selections() {
                for meta in [Some(&summary), None, Some(&json!({}))] {
                    request(meta, with(body.clone(), &fields), false, allowed);
                }
            }
            request(Some(&selected), body.clone(), false, allowed);
            for meta in [Some(&summary), None] {
                request(meta, body.clone(), false, true);
                let fixed = with(body.clone(), &json!({"reasoning":{"effort":"medium"}}));
                request(meta, fixed, false, true);
            }
        }
        for meta in [Some(&summary), Some(&selected), None] {
            request(meta, Value::Null, true, true);
            request(meta, json!({}), false, true);
        }
    }
}

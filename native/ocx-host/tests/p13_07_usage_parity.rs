//! PRD P13-07 verification: TS-exact numeric Unix-ms usage JSONL schema,
//! unknown-field preservation on read, exposed skipped/malformed line counts,
//! resilience to disk-full / IO write errors without failing active proxy
//! requests, and cross-engine TS <-> Rust append parity.

mod common;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use bytes::Bytes;
use hyper::{Method, StatusCode};
use ocx_host::state::{UsageLogWriter, unix_now_ms};
use ocx_host::usage_store::load_usage_jsonl;
use ocx_host::{HostState, start_server};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

#[tokio::test]
async fn writes_numeric_unix_ms_timestamp_and_duration_across_turns() {
    let home = TestHome::new("p1307_numeric_ts");
    let before_ms = unix_now_ms();

    let upstream = start_raw_upstream(|mut sock, req| async move {
        let body_val: Value = serde_json::from_slice(&req.body).unwrap_or_default();
        if body_val["stream"] == true {
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
            )
            .await;
            let _ = write_chunk(
                &mut sock,
                b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":11,\"output_tokens\":5,\"total_tokens\":16}}}\n\ndata: [DONE]\n\n",
            )
            .await;
            let _ = finish_chunked(&mut sock).await;
        } else {
            let body = r#"{"id":"r1","status":"completed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(upstream, upstream)).await;

    let (st1, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "a"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st1, StatusCode::OK);

    let (st2, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": true, "input": "b"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st2, StatusCode::OK);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 2);
    server.shutdown().await;

    let after_ms = unix_now_ms();
    let jsonl = fs::read_to_string(home.dir.join("usage.jsonl")).expect("usage.jsonl written");
    let lines: Vec<&str> = jsonl.lines().collect();
    assert_eq!(lines.len(), 2);

    for (idx, line) in lines.iter().enumerate() {
        let row: Value = serde_json::from_str(line).expect("valid json");
        let ts = row["timestamp"]
            .as_i64()
            .unwrap_or_else(|| panic!("row {idx} timestamp must be numeric Unix ms: {row}"));
        assert!(
            ts >= before_ms && ts <= after_ms,
            "row {idx} timestamp {ts} outside [{before_ms}, {after_ms}]"
        );
        assert!(
            row["durationMs"].as_u64().is_some(),
            "row {idx} missing numeric durationMs: {row}"
        );
        assert!(
            row["attempts"][0]["recoveryKinds"].is_array(),
            "row {idx} attempt missing recoveryKinds array: {row}"
        );
    }
}

#[tokio::test]
async fn preserves_unknown_fields_and_exposes_skipped_malformed_line_counts() {
    let home = TestHome::new("p1307_unknown_and_malformed");
    let now = unix_now_ms();

    // 1. Minimal TS formats.usage.json wire row (omits totalTokens, logicalRequestId, requestedModel, closeReason, attempts)
    let ts_minimal = json!({
        "requestId": "ts_min_1",
        "timestamp": now,
        "provider": "fixture",
        "model": "m-unicode-\n-test",
        "status": 200,
        "durationMs": 12,
        "usageStatus": "reported",
        "usage": {
            "inputTokens": 7,
            "outputTokens": 3
        }
    });

    // 2. Rich TS row with unknown top-level, usage, attempt, and spend fields
    let ts_rich = json!({
        "requestId": "ts_rich_2",
        "logicalRequestId": "ts_rich_2",
        "timestamp": now,
        "provider": "p1",
        "model": "m1",
        "status": 200,
        "durationMs": 45,
        "usageStatus": "reported",
        "client": "codex",
        "inboundProtocol": "responses",
        "apiKeyId": "key_prod_1",
        "cacheProvenance": "observed",
        "firstOutputMs": 17,
        "usage": {
            "inputTokens": 20,
            "outputTokens": 10,
            "cachedInputTokens": 6,
            "cacheReadInputTokens": 4
        },
        "attempts": [
            {
                "ordinal": 1,
                "provider": "p1",
                "model": "m1",
                "adapter": "openai-responses",
                "status": 200,
                "durationMs": 44,
                "sendCount": 1,
                "recoveryKinds": [],
                "usageStatus": "reported",
                "tierOutcome": {
                    "fastOutcome": "not-requested",
                    "confirmation": "confirmed"
                }
            }
        ],
        "spend": {
            "sends": 1,
            "settled": 1,
            "unresolved": 0,
            "policyVersion": "v2"
        }
    });

    // 3. Legacy ISO-8601 row + two malformed lines (corrupt JSON + bad timestamp type)
    let legacy_iso = json!({
        "requestId": "legacy_iso_3",
        "timestamp": "2026-12-28T00:00:00.000Z",
        "provider": "p1",
        "model": "m1",
        "status": 200,
        "usageStatus": "unreported"
    });

    let content = format!(
        "{}\n{{corrupt json\n{}\n{{\"requestId\":\"bad_ts\",\"timestamp\":true,\"provider\":\"p1\",\"model\":\"m1\",\"status\":200,\"usageStatus\":\"unreported\"}}\n{}\n\n",
        ts_minimal, ts_rich, legacy_iso
    );
    let usage_path = home.dir.join("usage.jsonl");
    fs::write(&usage_path, content).unwrap();

    // Direct reader API
    let report = load_usage_jsonl(&usage_path, now);
    assert!(report.read_error.is_none());
    assert_eq!(report.stats.loaded_lines, 3);
    assert_eq!(report.stats.malformed_lines, 2);
    assert_eq!(report.stats.skipped_lines, 2);
    assert_eq!(report.stats.oversized_lines, 0);
    assert!(!report.stats.had_read_error);
    assert_eq!(report.entries.len(), 3);
    assert_eq!(report.entries[0].usage.as_ref().unwrap().total_tokens, 10);
    assert_eq!(report.entries[1].extra["client"], "codex");
    assert_eq!(report.entries[1].extra["apiKeyId"], "key_prod_1");
    assert_eq!(
        report.entries[1].usage.as_ref().unwrap().extra["cachedInputTokens"],
        6
    );
    assert_eq!(
        report.entries[1].attempts[0].extra["tierOutcome"]["confirmation"],
        "confirmed"
    );
    assert_eq!(
        report.entries[1].spend.as_ref().unwrap().extra["policyVersion"],
        "v2"
    );

    // HostState + live HTTP /api/logs preserves unknown fields and exposes load stats
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    assert_eq!(server.state.usage_skipped_lines(), 2);
    assert_eq!(server.state.usage_malformed_lines(), 2);
    assert_eq!(server.state.usage_load_stats().loaded_lines, 3);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 3);
    assert_eq!(logs["logs"][0]["requestId"], "ts_min_1");
    assert_eq!(logs["logs"][0]["timestamp"], now);
    assert_eq!(logs["logs"][1]["client"], "codex");
    assert_eq!(logs["logs"][1]["inboundProtocol"], "responses");
    assert_eq!(logs["logs"][1]["apiKeyId"], "key_prod_1");
    assert_eq!(logs["logs"][1]["firstOutputMs"], 17);
    assert_eq!(logs["logs"][1]["usage"]["cachedInputTokens"], 6);
    assert_eq!(
        logs["logs"][1]["attempts"][0]["tierOutcome"]["confirmation"],
        "confirmed"
    );
    assert_eq!(logs["logs"][1]["spend"]["policyVersion"], "v2");

    let usage = get_admin_json(server.port(), "/api/usage?range=all").await;
    assert_eq!(usage["summary"]["requests"], 3);
    assert_eq!(usage["summary"]["inputTokens"], 27);
    assert_eq!(usage["summary"]["outputTokens"], 13);
    assert_eq!(usage["summary"]["totalTokens"], 40);
    server.shutdown().await;
}

#[tokio::test]
async fn disk_full_io_write_errors_never_fail_active_proxy_request() {
    let home = TestHome::new("p1307_disk_full");
    let upstream = start_raw_upstream(|mut sock, _| async move {
        let body = r#"{"id":"r_full","status":"completed","output_text":"ok","usage":{"input_tokens":5,"output_tokens":4,"total_tokens":9}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;

    let fail_disk = Arc::new(AtomicBool::new(true));
    let written = Arc::new(AtomicUsize::new(0));
    let fail_flag = Arc::clone(&fail_disk);
    let written_count = Arc::clone(&written);

    let writer = Arc::new(UsageLogWriter::spawn_with_sink(move |req_id, _line| {
        if fail_flag.load(Ordering::Acquire) {
            let err = io::Error::from(io::ErrorKind::StorageFull);
            return Err(format!(
                "failed to write usage.jsonl for request_id={req_id}: {err}"
            ));
        }
        written_count.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }));

    let state = HostState::new_with_usage_writer(
        make_host_config(upstream, upstream),
        home.dir.clone(),
        "test-admin-token",
        0,
        writer,
    );
    let server = start_server(Arc::clone(&state), "127.0.0.1", 0)
        .await
        .expect("start server");

    // Request 1 hits simulated ENOSPC / StorageFull in background writer, yet succeeds 200 OK.
    let (status1, _, body1) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "disk full"}).to_string(),
        )),
    )
    .await;
    assert_eq!(status1, StatusCode::OK);
    let parsed1: Value = serde_json::from_slice(&body1).unwrap();
    assert_eq!(parsed1["id"], "r_full");

    let logs1 = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs1["total"], 1);
    assert!(
        server.state.usage_write_failures() >= 1,
        "disk-full failure must be counted"
    );

    // Once disk space recovers, subsequent turns write cleanly.
    fail_disk.store(false, Ordering::Release);
    let (status2, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "recovered"}).to_string(),
        )),
    )
    .await;
    assert_eq!(status2, StatusCode::OK);
    let logs2 = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs2["total"], 2);
    assert_eq!(written.load(Ordering::Acquire), 1);

    server.shutdown().await;
}

#[tokio::test]
async fn cross_engine_ts_rust_append_parity() {
    let bun_check = common::process::command("bun").arg("--version").output();
    if !bun_check.is_ok_and(|o| o.status.success()) {
        eprintln!("skipped: bun binary not available on PATH");
        return;
    }

    let root = repo_root();
    let home = TestHome::new("p1307_ts_rust_parity");
    let upstream = start_raw_upstream(|mut sock, _| async move {
        let body = r#"{"id":"r_parity","status":"completed","usage":{"input_tokens":12,"output_tokens":8,"total_tokens":20}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;

    // Step 1: Rust serves a turn and appends to usage.jsonl
    let server1 = spawn_host(&home, make_host_config(upstream, upstream)).await;
    let (st1, _, _) = send_http(
        server1.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "rust-turn-1"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    let logs1 = get_admin_json(server1.port(), "/api/logs").await;
    let rust_req_1 = logs1["logs"][0]["requestId"].as_str().unwrap().to_owned();
    server1.shutdown().await;

    // Step 2: TypeScript reads Rust's row via src/usage/log.ts AND appends a rich TS row
    let ts_script = r#"
import { appendUsageEntry, readUsageEntries } from "./src/usage/log.ts";

const before = readUsageEntries();
if (before.length !== 1) {
  throw new Error(`expected 1 rust row, got ${before.length}`);
}
const r = before[0]!;
if (typeof r.timestamp !== "number" || !Number.isFinite(r.timestamp)) {
  throw new Error(`rust timestamp is not numeric: ${JSON.stringify(r.timestamp)}`);
}
if (typeof r.durationMs !== "number" || r.durationMs < 0) {
  throw new Error(`rust durationMs invalid: ${JSON.stringify(r.durationMs)}`);
}
if (r.usage?.inputTokens !== 12 || r.usage?.outputTokens !== 8 || r.totalTokens !== 20) {
  throw new Error(`rust usage mismatch: ${JSON.stringify(r)}`);
}
if (!r.attempts || r.attempts.length !== 1 || r.attempts[0]!.provider !== "p1") {
  throw new Error(`rust attempts mismatch: ${JSON.stringify(r.attempts)}`);
}

appendUsageEntry({
  requestId: "ts_appended_2",
  logicalRequestId: "ts_appended_2",
  timestamp: Date.now(),
  provider: "p1",
  model: "m1",
  requestedModel: "p1/m1",
  client: "codex_cli",
  inboundProtocol: "responses",
  apiKeyId: "key_cross_engine",
  cacheProvenance: "observed",
  firstOutputMs: 9,
  status: 200,
  durationMs: 31,
  usageStatus: "reported",
  usage: {
    inputTokens: 30,
    outputTokens: 15,
    cachedInputTokens: 5,
  },
  totalTokens: 45,
  attempts: [{
    ordinal: 1,
    provider: "p1",
    model: "m1",
    adapter: "openai-responses",
    status: 200,
    durationMs: 30,
    sendCount: 1,
    recoveryKinds: [],
    usageStatus: "reported",
    usage: { inputTokens: 30, outputTokens: 15, cachedInputTokens: 5 },
    totalTokens: 45,
  }],
  spend: { sends: 1, settled: 1, unresolved: 0 },
});
console.log(JSON.stringify({ rustRequestId: r.requestId, rustTimestamp: r.timestamp }));
"#;

    let out1 = common::process::command("bun")
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.dir)
        .args(["-e", ts_script])
        .output()
        .expect("run bun step 2");
    assert!(
        out1.status.success(),
        "TS read+append failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out1.stdout),
        String::from_utf8_lossy(&out1.stderr)
    );
    let step2_json: Value = serde_json::from_slice(&out1.stdout).expect("step 2 json");
    assert_eq!(step2_json["rustRequestId"], rust_req_1);

    // Step 3: Rust restarts on the same home, reads BOTH rows, preserves TS fields,
    // serves another turn, and appends row #3
    let server2 = spawn_host(&home, make_host_config(upstream, upstream)).await;
    assert_eq!(server2.state.usage_skipped_lines(), 0);
    assert_eq!(server2.state.usage_malformed_lines(), 0);

    let (st3, _, _) = send_http(
        server2.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "rust-turn-3"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st3, StatusCode::OK);

    let logs2 = get_admin_json(server2.port(), "/api/logs").await;
    assert_eq!(logs2["total"], 3);
    assert_eq!(logs2["logs"][0]["requestId"], rust_req_1);
    assert_eq!(logs2["logs"][1]["requestId"], "ts_appended_2");
    assert_eq!(logs2["logs"][1]["client"], "codex_cli");
    assert_eq!(logs2["logs"][1]["inboundProtocol"], "responses");
    assert_eq!(logs2["logs"][1]["apiKeyId"], "key_cross_engine");
    assert_eq!(logs2["logs"][1]["usage"]["cachedInputTokens"], 5);

    let usage2 = get_admin_json(server2.port(), "/api/usage?range=all").await;
    assert_eq!(usage2["summary"]["requests"], 3);
    assert_eq!(usage2["summary"]["inputTokens"], 12 + 30 + 12);
    assert_eq!(usage2["summary"]["outputTokens"], 8 + 15 + 8);
    assert_eq!(usage2["summary"]["totalTokens"], 20 + 45 + 20);
    server2.shutdown().await;

    // Step 4: TypeScript reads ALL 3 rows back (Rust -> TS -> Rust) with zero drops
    let verify_all_script = r#"
import { readUsageEntries } from "./src/usage/log.ts";

const rows = readUsageEntries();
if (rows.length !== 3) {
  throw new Error(`expected 3 combined rows, got ${rows.length}`);
}
for (const row of rows) {
  if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp)) {
    throw new Error(`non-numeric timestamp in combined log: ${JSON.stringify(row)}`);
  }
}
console.log(JSON.stringify({
  ids: rows.map(r => r.requestId),
  totalTokens: rows.reduce((acc, r) => acc + (r.totalTokens ?? 0), 0),
}));
"#;

    let out2 = common::process::command("bun")
        .current_dir(&root)
        .env("OPENCODEX_HOME", &home.dir)
        .args(["-e", verify_all_script])
        .output()
        .expect("run bun step 4");
    assert!(
        out2.status.success(),
        "TS final read failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out2.stdout),
        String::from_utf8_lossy(&out2.stderr)
    );
    let step4_json: Value = serde_json::from_slice(&out2.stdout).expect("step 4 json");
    assert_eq!(step4_json["ids"][0], rust_req_1);
    assert_eq!(step4_json["ids"][1], "ts_appended_2");
    assert_eq!(step4_json["totalTokens"], 85);
}

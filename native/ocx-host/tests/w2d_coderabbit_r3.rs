//! PR #9876 CodeRabbit round-3 regression: the serving usage snapshot is loaded after
//! the home lock, so a replacement host includes the departing host's last requests.

mod common;

use ocx_host::state::{RequestLogEntry, SpendSummary, UsageTotals};
use ocx_host::{HostConfig, HostState, start_server};

use common::{TestHome, get_admin_json, spawn_host};

fn entry(id: &str) -> RequestLogEntry {
    RequestLogEntry {
        request_id: id.to_owned(),
        logical_request_id: id.to_owned(),
        timestamp: ocx_host::state::now_iso8601_utc(),
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
        requested_model: "p1/m1".to_owned(),
        status: 200,
        terminal_status: Some("completed".to_owned()),
        close_reason: "terminal".to_owned(),
        error_code: None,
        terminal_source: Some("upstream".to_owned()),
        usage_status: "reported".to_owned(),
        usage: Some(UsageTotals::from_counts(1, 1, Some(2))),
        total_tokens: Some(2),
        attempts: vec![],
        spend: Some(SpendSummary {
            sends: 1,
            settled: 1,
            unresolved: 0,
        }),
    }
}

#[tokio::test]
async fn replacement_host_serves_history_written_after_it_was_constructed() {
    let home = TestHome::new("w2d_lock_reload");
    let host_a = spawn_host(&home, HostConfig::default()).await;
    host_a.state.record_request(entry("a1"));
    host_a.state.flush_usage_log_async().await;

    // Host B is constructed while A still owns the home. It must defer replay.
    let state_b = HostState::new(
        HostConfig::default(),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        0,
    );
    assert!(
        start_server(std::sync::Arc::clone(&state_b), "127.0.0.1", 0)
            .await
            .is_err(),
        "A holds the lock"
    );
    assert_eq!(state_b.snapshot_logs().0, 0);

    // A serves one more request, flushes it on shutdown, and releases the home.
    host_a.state.record_request(entry("a2"));
    host_a.shutdown().await;

    let host_b = start_server(state_b, "127.0.0.1", 0)
        .await
        .expect("B owns the home now");
    let logs = get_admin_json(host_b.port(), "/api/logs").await;
    assert_eq!(logs["total"], 2, "B must include A's final request: {logs}");
    assert_eq!(logs["logs"][1]["requestId"], "a2");
    let usage = get_admin_json(host_b.port(), "/api/usage?range=all").await;
    assert_eq!(usage["summary"]["requests"], 2);
    host_b.shutdown().await;
}

#[tokio::test]
async fn a_drained_owner_can_resume_direct_accounting_after_an_intervening_host() {
    let home = TestHome::new("w2d_direct_resume");
    let first = spawn_host(&home, HostConfig::default()).await;
    let original = std::sync::Arc::clone(&first.state);
    original.record_request(entry("one"));
    first.shutdown().await;
    let second = spawn_host(&home, HostConfig::default()).await;
    assert!(original.acquire_home_lock().is_err());
    second.state.record_request(entry("two"));
    second.shutdown().await;
    original.acquire_home_lock().unwrap();
    original.record_request(entry("three"));
    original.flush_usage_log_async().await;
    assert_eq!(original.usage_write_failures(), 0);
    assert!(original.is_draining());
    let summary = original.summarize_usage();
    assert_eq!((summary.requests, summary.total_tokens), (3, 6));
    original.release_home_lock();
    let verifier = spawn_host(&home, HostConfig::default()).await;
    let logs = get_admin_json(verifier.port(), "/api/logs").await;
    let ids: Vec<_> = logs["logs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["requestId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["one", "two", "three"]);
    let reloaded = verifier.state.summarize_usage();
    assert_eq!((reloaded.requests, reloaded.total_tokens), (3, 6));
    verifier.shutdown().await;
}

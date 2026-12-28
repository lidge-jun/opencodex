//! PR #9881 CodeRabbit regressions: the history reload after the home lock never
//! replaces the in-memory store with less than this host knows.
#![cfg(unix)]

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;

use ocx_host::state::{RequestLogEntry, SpendSummary, UsageTotals};
use ocx_host::{HostConfig, HostState};

use common::TestHome;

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

/// A home whose usage.jsonl already holds one row, "old".
fn home_with_history(name: &str) -> (TestHome, std::path::PathBuf) {
    let home = TestHome::new(name);
    fs::create_dir_all(&home.dir).unwrap();
    let path = home.dir.join("usage.jsonl");
    fs::write(
        &path,
        format!("{}\n", serde_json::to_string(&entry("old")).unwrap()),
    )
    .unwrap();
    (home, path)
}

fn ids(state: &HostState) -> Vec<String> {
    state
        .snapshot_logs()
        .1
        .iter()
        .map(|e| e.request_id.clone())
        .collect()
}

/// Permission bits do not bind a privileged user; such a run cannot exercise these cases.
fn permissions_bind(path: &std::path::Path) -> bool {
    fs::OpenOptions::new().append(true).open(path).is_err()
}

#[tokio::test]
async fn a_failed_write_keeps_the_in_memory_row_instead_of_reloading_without_it() {
    let (home, path) = home_with_history("cr9881_write_failed");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
    if !permissions_bind(&path) {
        eprintln!("skipped: running with privileges that ignore file modes");
        return;
    }
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    state.acquire_home_lock().unwrap();
    assert_eq!(ids(&state), ["old"]);
    // Keep the writer active so the append reaches the read-only ledger.
    state.record_request(entry("new"));
    state.flush_usage_log_async().await;
    state.release_home_lock();
    let error = state.acquire_home_lock().unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    assert!(state.usage_write_failures() >= 1);
    // The file still reads back as only "old"; reloading it would drop "new".
    assert_eq!(ids(&state), ["old", "new"]);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
}

#[test]
fn an_unreadable_history_is_kept_instead_of_replaced_by_an_empty_store() {
    let (home, path) = home_with_history("cr9881_read_failed");
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    state.acquire_home_lock().unwrap();
    state.release_home_lock();
    assert_eq!(ids(&state), ["old"]);
    // The file becomes unreadable between two ownership periods.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::File::open(&path).is_ok() {
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        eprintln!("skipped: running with privileges that ignore file modes");
        return;
    }
    let error = state.acquire_home_lock().unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    assert!(error.to_string().contains("usage.jsonl"));
    assert_eq!(state.usage_write_failures(), 0);
    assert_eq!(
        ids(&state),
        ["old"],
        "a read failure must not clear history"
    );
    let (total, _) = state.snapshot_logs();
    assert_eq!(total, 1);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    state.acquire_home_lock().unwrap();
    assert_eq!(ids(&state), ["old"]);
    state.release_home_lock();
}

#[tokio::test]
async fn a_missing_history_file_still_reloads_as_empty_and_picks_up_new_rows() {
    let home = TestHome::new("cr9881_missing");
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    state.acquire_home_lock().unwrap();
    assert!(ids(&state).is_empty());
    state.record_request(entry("first"));
    state.flush_usage_log_async().await;
    assert_eq!(state.usage_write_failures(), 0);
    state.release_home_lock();
    let fresh = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    fresh.acquire_home_lock().unwrap();
    assert_eq!(
        ids(&fresh),
        ["first"],
        "the reload reads the flushed row back"
    );
    fresh.release_home_lock();
}

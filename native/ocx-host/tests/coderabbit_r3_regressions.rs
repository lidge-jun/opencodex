//! Red-to-Green regression tests for PR #9870 CodeRabbit round-3 findings.

mod common;
use std::io::Read;
use std::process::Stdio;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use ocx_host::diagnostics;
use ocx_host::state::UsageLogWriter;

const PROBE_ENV: &str = "OCX_HOST_STDERR_BACKPRESSURE_PROBE";
const PROBE_TEST: &str = "r3_01_usage_diagnostics_do_not_block_on_full_stderr_pipe";

/// Runs inside the child process, whose stderr is a pipe the parent never drains.
fn run_stderr_backpressure_probe() {
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let writer = UsageLogWriter::spawn_with_sink(move |_req, _line| {
        let _ = release_rx.recv();
        Ok(())
    });
    // One entry stalls in the sink and 4096 fill the queue; each later entry is
    // rejected with a diagnostic, far more bytes than any pipe buffer holds.
    let rejected_at_least = 6_000u64;
    for i in 0..(4_097 + rejected_at_least) {
        writer.enqueue_line(format!("req_{i}"), "{}".to_owned());
    }
    let flush_start = Instant::now();
    assert!(!writer.flush_bounded(Duration::from_millis(50)));
    assert!(flush_start.elapsed() < Duration::from_secs(2));
    // Every rejection and the flush timeout are counted even when the diagnostic is dropped.
    assert!(
        writer.failures() > rejected_at_least,
        "failures={}",
        writer.failures()
    );
    assert!(
        diagnostics::dropped() > 0,
        "a full stderr pipe must drop diagnostics"
    );

    // The queue lock is free: another thread can still record and read failures.
    let failures_before = writer.failures();
    thread::scope(|scope| {
        scope
            .spawn(|| writer.enqueue_line("req_other".to_owned(), "{}".to_owned()))
            .join()
            .unwrap();
    });
    assert_eq!(writer.failures(), failures_before + 1);

    let _ = release_tx.send(());
    drop(release_tx);
    drop(writer);
    println!("PROBE_OK dropped={}", diagnostics::dropped());
}

#[test]
fn r3_01_usage_diagnostics_do_not_block_on_full_stderr_pipe() {
    if std::env::var_os(PROBE_ENV).is_some() {
        run_stderr_backpressure_probe();
        return;
    }
    let mut child = common::process::command(std::env::current_exe().unwrap())
        .args(["--exact", PROBE_TEST, "--nocapture", "--test-threads=1"])
        .env(PROBE_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        // Held open and never read, so the child's stderr fills like an undrained pipe.
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break Some(status);
        }
        if Instant::now() >= deadline {
            break None;
        }
        thread::sleep(Duration::from_millis(50));
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        panic!("usage writer blocked on a full stderr pipe");
    };
    let mut stdout = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    assert!(status.success(), "probe failed: {stdout}");
    assert!(stdout.contains("PROBE_OK"), "{stdout}");
}

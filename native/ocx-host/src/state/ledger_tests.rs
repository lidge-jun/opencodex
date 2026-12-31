use super::*;
use std::sync::mpsc;

struct TestLedger(PathBuf);

impl TestLedger {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let pid = std::process::id();
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        loop {
            let seq = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!("ocx-ledger-{pid}-{stamp}-{seq}"));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create test ledger: {e}"),
            }
        }
    }

    fn path(&self) -> PathBuf {
        self.0.join("usage.jsonl")
    }
}

impl Drop for TestLedger {
    fn drop(&mut self) {
        for path in [
            self.path(),
            self.0.join(HOME_LOCK_FILE),
            self.0.join(overflow::FILE),
        ] {
            let _ = fs::remove_file(path);
        }
        if let Err(e) = fs::remove_dir(&self.0)
            && !thread::panicking()
        {
            panic!("remove test ledger: {e}");
        }
    }
}

#[test]
fn replay_limit_counts_escaped_bytes_and_refuses_only_the_oversized_row() {
    let ledger = TestLedger::new();
    let state = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    state.acquire_home_lock().unwrap();
    let mut entry = super::tests::row("edge");
    let base = serde_json::to_string(&entry).unwrap().len();
    entry
        .close_reason
        .push_str(&"x".repeat(MAX_RELOAD_LINE_BYTES - base - 2));
    entry.close_reason.push('\n');
    assert_eq!(
        serde_json::to_string(&entry).unwrap().len(),
        MAX_RELOAD_LINE_BYTES
    );
    state.record_request(entry.clone());
    entry.close_reason.push('x');
    state.record_request(entry);
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(state.usage_write_failures(), 1);
    assert_eq!(state.summarize_usage().total_tokens, 6);
    assert_eq!(
        state.logs.lock().unwrap().retained_bytes,
        2 * MAX_RELOAD_LINE_BYTES + 1
    );
    state.release_home_lock();
    let (reloaded, skipped) = LogStore::load_jsonl(&ledger.path(), unix_now_ms()).unwrap();
    assert_eq!(skipped, 0);
    assert_eq!(reloaded.retained_bytes, MAX_RELOAD_LINE_BYTES);
    assert_eq!(reloaded.summary.total_tokens, 3);
    assert!(reloaded.persistence_warning);
}

#[test]
fn reloaded_rows_obey_the_same_byte_budget_and_keep_all_usage() {
    let ledger = TestLedger::new();
    let mut file = fs::File::create_new(ledger.path()).unwrap();
    let mut last_len = 0;
    let case: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/usage-retention-case.json")).unwrap();
    let ids = case["ids"].as_array().unwrap();
    for value in case["ledger"].as_array().unwrap() {
        let line = serde_json::to_string(value).unwrap();
        writeln!(file, "{line}").unwrap();
        if line == crate::usage_store::PERSISTENCE_GAP {
            continue;
        }
        let entry: RequestLogEntry = serde_json::from_value(value.clone()).unwrap();
        let usage = entry.usage.as_ref().unwrap();
        assert_eq!(usage.input_tokens, case["inputTokens"]);
        assert_eq!(usage.output_tokens, case["outputTokens"]);
        last_len = serde_json::to_string(&entry).unwrap().len();
    }
    drop(file);
    let (store, skipped) =
        LogStore::load_jsonl_with_limit(&ledger.path(), unix_now_ms(), last_len).unwrap();
    assert_eq!(skipped, 0);
    assert!(store.persistence_warning);
    assert_eq!(store.retained_bytes, last_len);
    let retained: Vec<_> = store
        .entries
        .iter()
        .map(|(row, _)| &row.request_id)
        .collect();
    assert_eq!(
        serde_json::json!(retained),
        case["rustRetainedAtLastRowBudget"]
    );
    assert_eq!(store.total_count, ids.len() as u64);
    assert_eq!(store.summary.total_tokens, case["totalTokens"]);
}

#[test]
fn retiring_a_writer_keeps_ownership_until_the_last_admitted_write() {
    let ledger = TestLedger::new();
    let path = ledger.0.join(HOME_LOCK_FILE);
    let file = fs::File::create_new(&path).unwrap();
    file.try_lock().unwrap();
    let next = fs::File::options().write(true).open(&path).unwrap();
    let (started, ready) = std::sync::mpsc::channel();
    let (advance, resume) = std::sync::mpsc::channel();
    let writer = UsageLogWriter::spawn_with_sink(move |id, _| {
        started.send(id.to_owned()).unwrap();
        resume.recv_timeout(Duration::from_secs(5)).unwrap();
        Ok(())
    });
    writer.set_home(Some(file));
    writer.enqueue_line("first".into(), "{}".into());
    writer.enqueue_line("last".into(), "{}".into());
    let timeout = Duration::from_secs(2);
    assert_eq!(ready.recv_timeout(timeout).unwrap(), "first");
    assert!(!writer.flush_bounded(Duration::ZERO));
    assert!(!writer.set_home(None));
    writer.enqueue_line("late".into(), "{}".into());
    assert_eq!(writer.failures(), 2);
    assert!(matches!(next.try_lock(), Err(fs::TryLockError::WouldBlock)));
    advance.send(()).unwrap();
    assert_eq!(ready.recv_timeout(timeout).unwrap(), "last");
    assert!(matches!(next.try_lock(), Err(fs::TryLockError::WouldBlock)));
    advance.send(()).unwrap();
    assert!(writer.flush_bounded(timeout));
    next.try_lock().unwrap();
    drop(next);
}

#[test]
fn flush_timeouts_follow_their_targets_and_only_write_loss_prevents_clean_reuse() {
    for fail_second in [false, true] {
        let ledger = TestLedger::new();
        let path = ledger.path();
        let timeout = Duration::from_secs(5);
        let (started, ready) = mpsc::channel();
        let (advance, resume) = mpsc::channel();
        let mut state = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
        let writer = UsageLogWriter::spawn_with_sink(move |id, line| {
            started.send(id.to_owned()).unwrap();
            resume.recv_timeout(timeout).unwrap();
            if fail_second && id == "second" {
                return Err("write failed".into());
            }
            let mut file = crate::usage_store::open_usage_log(&path).unwrap();
            writeln!(file, "{line}").unwrap();
            Ok(())
        });
        Arc::get_mut(&mut state).unwrap().usage_writer = Arc::new(writer);
        state.acquire_home_lock().unwrap();
        let writer = &state.usage_writer;
        state.record_request(super::tests::row("first"));
        assert_eq!(ready.recv_timeout(timeout).unwrap(), "first");
        assert!(!writer.flush_bounded(Duration::ZERO));
        state.record_request(super::tests::row("second"));
        assert!(!writer.flush_bounded(Duration::ZERO));
        assert_eq!(writer.failures(), 2);
        assert_eq!(state.usage_write_failures(), 0);
        advance.send(()).unwrap();
        assert_eq!(ready.recv_timeout(timeout).unwrap(), "second");
        assert!(state.usage_persistence_warning());

        state.record_request(super::tests::row("later"));
        advance.send(()).unwrap();
        assert_eq!(ready.recv_timeout(timeout).unwrap(), "later");
        assert_eq!(state.usage_persistence_warning(), fail_second);
        advance.send(()).unwrap();
        assert!(writer.flush_bounded(timeout));
        assert_eq!(state.usage_write_failures(), u64::from(fail_second));
        assert_eq!(writer.failures(), 2 + u64::from(fail_second));
        assert_eq!(state.usage_persistence_warning(), fail_second);
        state.release_home_lock();
        let reuse = state.acquire_home_lock();
        if fail_second {
            assert_eq!(reuse.unwrap_err().kind(), std::io::ErrorKind::InvalidInput);
        } else {
            reuse.unwrap();
            assert!(!state.usage_persistence_warning());
            state.release_home_lock();
        }
        assert_eq!(state.summarize_usage().requests, 3);
    }
}

#[test]
fn oversized_zero_send_still_counts_live_and_warns_on_reload() {
    let ledger = TestLedger::new();
    let state = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    state.acquire_home_lock().unwrap();
    let mut row = super::tests::row("oversized");
    row.usage_status = "unreported".into();
    row.usage = None;
    row.total_tokens = None;
    row.close_reason = "x".repeat(MAX_RELOAD_LINE_BYTES);
    assert_eq!(UsageKind::for_entry(&row), UsageKind::ZeroSend);
    state.record_request(row);
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(state.usage_write_failures(), 1);
    assert_eq!(state.summarize_usage().requests, 1);
    assert!(state.usage_persistence_warning());
    state.release_home_lock();
    assert!(state.acquire_home_lock().is_err());
    assert_eq!(state.summarize_usage().requests, 1);
    let (saved, skipped) = LogStore::load_jsonl(&ledger.path(), unix_now_ms()).unwrap();
    assert_eq!((saved.summary.requests, skipped), (0, 0));
    assert!(saved.persistence_warning);
}

fn stalled_writer() -> (UsageLogWriter, mpsc::Sender<()>, mpsc::Receiver<UsageKind>) {
    let (release, blocked) = mpsc::channel();
    let (sent, seen) = mpsc::channel();
    let mut first = true;
    let writer = UsageLogWriter::spawn_with_typed_sink(move |_, _, kind| {
        sent.send(kind).unwrap();
        if first {
            first = false;
            blocked.recv_timeout(Duration::from_secs(10)).unwrap();
        }
        Ok(())
    });
    (writer, release, seen)
}

#[test]
fn zero_send_byte_pressure_leaves_room_for_a_maximum_accounting_row_and_id() {
    let mut entry = super::tests::row("edge");
    entry.request_id.clear();
    let base = serde_json::to_string(&entry).unwrap().len();
    entry.request_id = "r".repeat(MAX_RELOAD_LINE_BYTES - base);
    let (bytes, line) = encode_usage_entry(&entry);
    let line = line.unwrap();
    assert_eq!(bytes, MAX_RELOAD_LINE_BYTES);
    assert!(line.capacity() <= MAX_RELOAD_LINE_BYTES);
    let id = entry.request_id.clone();
    let charge = id.capacity() + line.capacity();
    assert!(charge <= MAX_PENDING_LOG_BYTES - ZERO_SEND_PENDING_BYTES);

    let (writer, release, seen) = stalled_writer();
    let timeout = Duration::from_secs(5);
    let half = || {
        UsageLine::Request(
            String::new(),
            String::with_capacity(ZERO_SEND_PENDING_BYTES / 2),
            UsageKind::ZeroSend,
        )
    };
    writer.enqueue(half());
    assert_eq!(seen.recv_timeout(timeout).unwrap(), UsageKind::ZeroSend);
    writer.enqueue(half());
    writer.enqueue(UsageLine::Request(
        String::new(),
        "x".into(),
        UsageKind::ZeroSend,
    ));
    writer.enqueue(UsageLine::Request(id, line, UsageKind::for_entry(&entry)));
    assert_eq!(writer.failures(), 1);
    {
        let q = writer.shared.queue();
        assert_eq!(q.pending_requests, 3);
        assert_eq!(q.pending_bytes, ZERO_SEND_PENDING_BYTES + charge);
    }
    release.send(()).unwrap();
    assert!(writer.flush_bounded(timeout));
    assert_eq!(
        seen.try_iter().collect::<Vec<_>>(),
        [UsageKind::ZeroSend, UsageKind::Gap, UsageKind::Accounting]
    );
    let q = writer.shared.queue();
    assert_eq!((q.pending_bytes, q.pending_requests), (0, 0));
}

#[test]
fn stalled_accounting_charges_encoded_bytes_and_recovers_after_a_gap() {
    let mut entry = super::tests::row("settled");
    let kind = UsageKind::for_entry(&entry);
    assert_eq!(kind, UsageKind::Accounting);
    let charge = MAX_PENDING_LOG_BYTES / 8;
    let base = serde_json::to_string(&entry).unwrap().len() + entry.request_id.len();
    entry.close_reason.push_str(&"x".repeat(charge - base));
    let row = || {
        let id = entry.request_id.clone();
        let (bytes, line) = encode_usage_entry(&entry);
        assert_eq!(bytes + id.len(), charge);
        UsageLine::Request(id, line.unwrap(), kind)
    };
    let rows = (0..10).map(|_| row()).collect::<Vec<_>>();
    let (writer, release, seen) = stalled_writer();
    let timeout = Duration::from_secs(5);
    for item in rows {
        writer.enqueue(item);
    }
    assert_eq!(seen.recv_timeout(timeout).unwrap(), kind);
    {
        let q = writer.shared.queue();
        assert_eq!(q.pending_requests, 8);
        assert_eq!(q.pending_bytes, MAX_PENDING_LOG_BYTES);
    }
    assert_eq!(writer.failures(), 2);
    release.send(()).unwrap();
    assert!(writer.flush_bounded(timeout));
    let mut settled = vec![kind; 7];
    settled.push(UsageKind::Gap);
    assert_eq!(seen.try_iter().collect::<Vec<_>>(), settled);
    assert_eq!(writer.shared.queue().pending_bytes, 0);
    writer.enqueue(row());
    assert!(writer.flush_bounded(timeout));
    assert_eq!(seen.try_iter().collect::<Vec<_>>(), [kind]);
    assert_eq!(writer.failures(), 2);
}

#[test]
fn zero_send_row_pressure_preserves_accounting_slots_and_one_separate_gap() {
    let (writer, release, seen) = stalled_writer();
    let timeout = Duration::from_secs(5);
    let push = |kind| writer.enqueue(UsageLine::Request(String::new(), "{}".into(), kind));
    push(UsageKind::ZeroSend);
    assert_eq!(seen.recv_timeout(timeout).unwrap(), UsageKind::ZeroSend);
    for _ in 1..ZERO_SEND_PENDING_ROWS {
        push(UsageKind::ZeroSend);
    }
    push(UsageKind::ZeroSend);
    assert_eq!(writer.failures(), 1);
    for _ in ZERO_SEND_PENDING_ROWS..USAGE_WRITER_QUEUE_CAP {
        push(UsageKind::Accounting);
    }
    assert_eq!(writer.failures(), 1);
    push(UsageKind::Accounting);
    assert_eq!(writer.failures(), 2);
    assert_eq!(
        writer.shared.queue().pending_requests,
        USAGE_WRITER_QUEUE_CAP
    );
    release.send(()).unwrap();
    assert!(writer.flush_bounded(timeout));
    let events: Vec<_> = seen.try_iter().collect();
    assert_eq!(events.len(), USAGE_WRITER_QUEUE_CAP);
    let marker = ZERO_SEND_PENDING_ROWS - 1;
    assert!(events[..marker].iter().all(|&k| k == UsageKind::ZeroSend));
    assert_eq!(events[marker], UsageKind::Gap);
    assert!(
        events[marker + 1..]
            .iter()
            .all(|&k| k == UsageKind::Accounting)
    );
    assert_eq!(writer.shared.queue().pending_requests, 0);
}

#[test]
fn last_failed_settlement_recovers_the_warning_after_a_stalled_backlog() {
    let ledger = TestLedger::new();
    let target = ledger.path();
    let path = ledger.0.join(HOME_LOCK_FILE);
    let file = fs::File::create_new(&path).unwrap();
    file.try_lock().unwrap();
    let probe = fs::File::options().write(true).open(&path).unwrap();
    let (sent, seen) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    let timeout = Duration::from_secs(5);
    let mut online = false;
    let writer = UsageLogWriter::spawn_with_typed_sink(move |id, line, kind| {
        sent.send(id.to_owned()).unwrap();
        if id == "first" {
            blocked.recv_timeout(timeout).unwrap();
        }
        if kind == UsageKind::Accounting {
            online |= id == "last";
            return Err("settlement could not be written".to_owned());
        }
        assert!(matches!(
            probe.try_lock(),
            Err(fs::TryLockError::WouldBlock)
        ));
        if !online {
            return Err("marker unavailable".to_owned());
        }
        let mut file = crate::usage_store::open_usage_log(&target).unwrap();
        writeln!(file, "{line}").unwrap();
        Ok(())
    });
    writer.set_home(Some(file));
    writer.enqueue_line("first".into(), "{}".into());
    assert_eq!(seen.recv_timeout(timeout).unwrap(), "first");
    for id in ["middle", "last"] {
        writer.enqueue_line(id.into(), "{}".into());
    }
    writer.set_home(None);
    release.send(()).unwrap();
    assert!(writer.flush_bounded(timeout));
    assert_eq!(writer.failures(), 3);
    assert_eq!(
        seen.try_iter().collect::<Vec<_>>(),
        ["gap", "middle", "last", "gap"]
    );
    drop(writer);
    let (saved, skipped) = LogStore::load_jsonl(&ledger.path(), unix_now_ms()).unwrap();
    assert_eq!((saved.summary.requests, skipped), (0, 0));
    assert!(saved.persistence_warning);
}

#[test]
fn pending_gap_recovers_after_repair_when_only_a_marker_fits() {
    let ledger = TestLedger::new();
    let path = ledger.path();
    let kept = serde_json::to_string(&super::tests::row("kept")).unwrap();
    fs::write(&path, format!("{kept}\n")).unwrap();
    let soft = fs::metadata(&path).unwrap().len() + 64;
    let mut gap = GapState::Clean;
    let mut calls = Vec::new();
    let mut sink = |id: &str, line: &str, kind| {
        calls.push(id.to_owned());
        if calls.len() <= 2 {
            return Err("storage unavailable".to_owned());
        }
        let mut file = crate::usage_store::open_usage_log(&path).unwrap();
        append_usage_line(&mut file, line, kind, soft, soft + 1024).map_err(|e| e.to_string())
    };
    let row = "x".repeat(65);
    for id in ["offline", "repaired", "later"] {
        assert!(
            gap.append(
                &mut sink,
                Some((id, &row, UsageKind::ZeroSend)),
                false,
                || false
            )
            .is_err()
        );
    }
    assert_eq!(calls, ["offline", "gap", "repaired", "gap", "later"]);
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        format!("{kept}\n{PERSISTENCE_GAP}\n")
    );
    let (saved, skipped) = LogStore::load_jsonl(&path, unix_now_ms()).unwrap();
    assert_eq!((saved.summary.requests, skipped), (1, 0));
    assert!(saved.persistence_warning);
}

#[test]
fn zero_send_refusals_leave_space_for_sends_and_usage() {
    let ledger = TestLedger::new();
    let mut refused = super::tests::row("cooldown");
    refused.status = 429;
    refused.usage_status = "unreported".into();
    refused.usage = None;
    refused.total_tokens = None;
    let mut policy = refused.clone();
    policy.attempts.push(AttemptLog {
        ordinal: 1,
        provider: "p".into(),
        model: "m".into(),
        adapter: "a".into(),
        status: 403,
        duration_ms: 0,
        send_count: 0,
        usage_status: "unreported".into(),
        usage: None,
        total_tokens: None,
        stream_aborted: false,
        error_code: None,
        settled: false,
    });
    policy.spend = Some(compute_spend(&policy.attempts));
    assert_eq!(UsageKind::for_entry(&policy), UsageKind::ZeroSend);
    let mut sent = policy.clone();
    sent.request_id = "sent".into();
    sent.attempts[0].send_count = 1;
    assert_eq!(UsageKind::for_entry(&sent), UsageKind::Accounting);
    sent.spend = Some(compute_spend(&sent.attempts));
    let usage = super::tests::row("measured");
    let bytes = |row: &RequestLogEntry| serde_json::to_string(row).unwrap().len() as u64 + 1;
    let soft = bytes(&refused) + PERSISTENCE_GAP.len() as u64 + 1;
    let hard = soft + bytes(&sent) + bytes(&usage);
    let mut state = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    Arc::get_mut(&mut state).unwrap().usage_writer = Arc::new(UsageLogWriter::spawn_with_limits(
        ledger.0.clone(),
        soft,
        hard,
    ));
    state.acquire_home_lock().unwrap();
    state.record_request(refused.clone());
    state.record_request(refused);
    state.record_request(policy);
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(fs::metadata(ledger.path()).unwrap().len(), soft);
    assert_eq!(state.usage_write_failures(), 2);
    assert!(state.usage_persistence_warning());
    let data = fs::read_to_string(ledger.path()).unwrap();
    assert_eq!(
        data.lines().filter(|&line| line == PERSISTENCE_GAP).count(),
        1
    );

    state.record_request(sent);
    state.record_request(usage.clone());
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(state.usage_overflow(), (true, 0));
    state.record_request(usage);
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(state.usage_write_failures(), 3);
    let live = state.summarize_usage();
    assert_eq!((live.requests, live.sends, live.total_tokens), (6, 1, 6));
    state.release_home_lock();
    assert_eq!(fs::metadata(ledger.path()).unwrap().len(), hard);
    let (saved, skipped) = LogStore::load_jsonl(&ledger.path(), unix_now_ms()).unwrap();
    assert_eq!(skipped, 0);
    assert!(saved.persistence_warning);
    assert_eq!(saved.summary.requests, 3);
    assert_eq!(saved.summary.sends, 1);
    assert_eq!(saved.summary.total_tokens, 3);
    let restarted = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    restarted.acquire_home_lock().unwrap();
    let restored = restarted.summarize_usage();
    assert_eq!(
        (restored.requests, restored.sends, restored.total_tokens),
        (4, 1, 6)
    );
    assert_eq!(restarted.usage_overflow(), (true, 1));
    restarted.release_home_lock();
}

#[test]
fn opaque_sink_gets_only_caller_lines_even_after_refusal_and_failure() {
    let (send, received) = mpsc::channel();
    let writer = UsageLogWriter::spawn_with_sink(move |id, line| {
        send.send((id.to_owned(), line.to_owned())).unwrap();
        if id == "failed" {
            return Err("sink failed".into());
        }
        Ok(())
    });
    writer.enqueue_line(
        "too big".into(),
        String::with_capacity(MAX_PENDING_LOG_BYTES),
    );
    writer.enqueue_line("failed".into(), "one".into());
    writer.enqueue_line("gap".into(), PERSISTENCE_GAP.into());
    writer.enqueue_line("last".into(), "two".into());
    assert!(writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(writer.failures(), 2);
    assert_eq!(
        received.try_iter().collect::<Vec<_>>(),
        [
            ("failed".to_string(), "one".to_string()),
            ("gap".to_string(), PERSISTENCE_GAP.to_string()),
            ("last".to_string(), "two".to_string()),
        ]
    );
}

#[test]
fn opaque_admission_returns_the_original_record_on_refusal() {
    let (send, received) = mpsc::channel();
    let writer = UsageLogWriter::spawn_with_sink(move |id, line| {
        send.send((id.to_owned(), line.len())).unwrap();
        Ok(())
    });
    let budget = MAX_PENDING_LOG_BYTES;
    let too_big = "x".repeat(budget);
    let address = too_big.as_ptr();
    let (id, line) = writer.try_enqueue_line("a".into(), too_big).unwrap_err();
    assert_eq!(
        (id.as_str(), line.as_ptr(), line.len()),
        ("a", address, budget)
    );
    assert!(writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(writer.failures(), 1);
    assert!(received.try_recv().is_err());
    drop(line);
    writer.try_enqueue_line(id, "x".repeat(budget - 1)).unwrap();
    assert!(writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(received.try_recv().unwrap(), ("a".into(), budget - 1));
    assert!(received.try_recv().is_err());
    assert_eq!(writer.failures(), 1);
}

#[test]
fn opaque_records_can_exceed_the_native_replay_limit_within_the_pending_budget() {
    let (send, received) = mpsc::channel();
    let writer = UsageLogWriter::spawn_with_sink(move |_, line| {
        send.send(line.len()).unwrap();
        Ok(())
    });
    let len = MAX_RELOAD_LINE_BYTES + 1;
    writer.enqueue_line("custom".into(), "a".repeat(len));
    assert!(writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(received.try_iter().collect::<Vec<_>>(), [len]);
    assert_eq!(writer.failures(), 0);
}

async fn assert_full_ledger(state: &HostState, summarized: u64) {
    use http_body_util::BodyExt;

    for response in [
        crate::management::handle_logs(state),
        crate::management::handle_usage(state, &"/api/usage".parse().unwrap()),
    ] {
        let data = response.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(body["usageLedgerFull"], true);
        assert_eq!(body["usagePersistenceWarning"], true);
        if summarized == 0 {
            assert!(body.get("usageSummaryOnlyRequests").is_none());
        } else {
            assert_eq!(body["usageSummaryOnlyRequests"], summarized);
        }
    }
}

#[tokio::test]
async fn full_ledger_keeps_accounting_totals_across_repeated_restarts() {
    let ledger = TestLedger::new();
    let previous = super::tests::row("saved");
    let data = format!("{}\n", serde_json::to_string(&previous).unwrap());
    fs::write(ledger.path(), &data).unwrap();
    let limit = data.len() as u64 - 1;
    assert!(needs_size_warning(data.len() as u64, limit));
    assert!(usage_near_limit(MAX_USAGE_FILE_BYTES + 1));
    let mut state = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    Arc::get_mut(&mut state).unwrap().usage_writer = Arc::new(UsageLogWriter::spawn_with_limits(
        ledger.0.clone(),
        limit,
        limit,
    ));
    state.acquire_home_lock().unwrap();
    assert_eq!(state.summarize_usage().requests, 1);
    assert_eq!(state.usage_overflow(), (true, 0));
    assert_full_ledger(&state, 0).await;
    for id in ["first", "second"] {
        state.record_request(super::tests::row(id));
    }
    assert!(state.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(state.usage_write_failures(), 2);
    assert!(state.usage_persistence_warning());
    let live = state.summarize_usage();
    assert_eq!((live.requests, live.total_tokens), (3, 9));
    assert_full_ledger(&state, 2).await;
    state.release_home_lock();
    for _ in 0..2 {
        let next = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
        next.acquire_home_lock().unwrap();
        assert!(next.usage_persistence_warning());
        assert_eq!(next.usage_overflow(), (true, 2));
        assert_full_ledger(&next, 2).await;
        assert_eq!(next.summarize_usage().requests, 3);
        assert_eq!(next.summarize_usage().total_tokens, 9);
        assert_eq!(
            next.summarize_usage_range(UsageRange::Days7).0.total_tokens,
            9
        );
        let (count, rows) = next.snapshot_logs();
        assert_eq!((count, rows.len()), (3, 1));
        assert_eq!(rows[0].request_id, "saved");
        next.release_home_lock();
    }
    let snapshot = fs::read_to_string(ledger.0.join(overflow::FILE)).unwrap();
    assert!(!snapshot.contains("first") && !snapshot.contains("second"));
    assert!(!snapshot.contains("requestId") && !snapshot.contains("model"));
    assert_eq!(fs::read_to_string(ledger.path()).unwrap(), data);
}

#[test]
fn a_ledger_lock_held_through_flush_preserves_accounting_across_restart() {
    let ledger = TestLedger::new();
    let create = || HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    let host = create();
    host.acquire_home_lock().unwrap();
    let locked = crate::usage_store::open_usage_log(&ledger.path()).unwrap();
    locked.try_lock().unwrap();
    host.record_request(super::tests::row("locked"));
    assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(host.usage_write_failures(), 1);
    assert_eq!(host.usage_overflow(), (false, 1));
    drop(locked);
    assert_eq!(fs::metadata(ledger.path()).unwrap().len(), 0);
    host.release_home_lock();

    let next = create();
    next.acquire_home_lock().unwrap();
    assert_eq!(next.usage_overflow(), (false, 1));
    assert!(next.usage_persistence_warning());
    assert_eq!(next.summarize_usage().total_tokens, 3);
    assert!(next.snapshot_logs().1.is_empty());
    next.release_home_lock();
}

#[test]
fn queue_refusals_share_one_bounded_overflow_snapshot() {
    let ledger = TestLedger::new();
    let create = || HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    let host = create();
    host.acquire_home_lock().unwrap();
    host.usage_writer.shared.queue().pending_requests = USAGE_WRITER_QUEUE_CAP;
    for id in ["first", "second"] {
        host.record_request(super::tests::row(id));
        assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    }
    host.usage_writer.shared.queue().pending_requests = 0;
    host.record_request(super::tests::row("recovered"));
    assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    host.release_home_lock();
    let next = create();
    next.acquire_home_lock().unwrap();
    assert_eq!(next.usage_overflow(), (false, 2));
    assert_eq!(next.summarize_usage().requests, 3);
    assert_eq!(next.summarize_usage().total_tokens, 9);
    assert_eq!(next.snapshot_logs().1.len(), 1);
    next.release_home_lock();
}

#[test]
fn invalid_overflow_is_never_silently_replaced() {
    let ledger = TestLedger::new();
    let path = ledger.0.join(overflow::FILE);
    for bytes in [b"{".to_vec(), vec![b' '; 32 * 1024 + 1]] {
        fs::write(&path, &bytes).unwrap();
        let host = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
        assert!(host.acquire_home_lock().is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn a_gap_marker_blocked_by_tail_framing_does_not_mark_accounting_full() {
    let ledger = TestLedger::new();
    let tail = serde_json::to_string(&super::tests::row("saved")).unwrap();
    fs::write(ledger.path(), &tail).unwrap();
    let soft = (tail.len() + PERSISTENCE_GAP.len() + 1) as u64;
    let mut host = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    Arc::get_mut(&mut host).unwrap().usage_writer = Arc::new(UsageLogWriter::spawn_with_limits(
        ledger.0.clone(),
        soft,
        soft + 4096,
    ));
    host.acquire_home_lock().unwrap();
    host.usage_writer.shared.queue().pending_requests = USAGE_WRITER_QUEUE_CAP;
    host.record_request(super::tests::row("omitted"));
    assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    assert_eq!(
        fs::read_to_string(ledger.path()).unwrap(),
        format!("{tail}\n")
    );
    assert!(host.usage_persistence_warning());
    assert_eq!(host.usage_overflow(), (false, 1));
    host.usage_writer.shared.queue().pending_requests = 0;
    host.record_request(super::tests::row("still-fits"));
    assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    host.release_home_lock();

    let next = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    next.acquire_home_lock().unwrap();
    assert_eq!(next.usage_overflow(), (false, 1));
    assert_eq!(next.summarize_usage().requests, 3);
    assert_eq!(next.snapshot_logs().1.len(), 2);
    next.release_home_lock();
}

#[test]
fn management_reads_counts_before_releasing_the_recording_lock() {
    let ledger = TestLedger::new();
    let host = HostState::new(HostConfig::default(), ledger.0.clone(), "test".into(), 0);
    host.acquire_home_lock().unwrap();
    let first = host.usage_snapshot(|store| {
        assert!(matches!(
            host.logs.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        ));
        store.total_count
    });
    host.usage_writer.shared.queue().pending_requests = USAGE_WRITER_QUEUE_CAP;
    host.record_request(super::tests::row("between-reads"));
    host.usage_writer.shared.queue().pending_requests = 0;
    assert_eq!(first, ((false, 0), 0));
    assert_eq!(
        host.usage_snapshot(|store| store.summary.requests),
        ((false, 1), 1)
    );
    assert!(host.usage_writer.flush_bounded(Duration::from_secs(5)));
    host.release_home_lock();
}

#[test]
fn a_full_zero_send_region_warns_without_spending_the_reserve_on_markers() {
    let ledger = TestLedger::new();
    let path = ledger.path();
    let open = || crate::usage_store::open_usage_log(&path).unwrap();
    let soft = 128;
    let hard = 256;
    fs::write(&path, "{}\n".repeat(42)).unwrap();
    assert!(needs_size_warning(126, soft));
    append_usage_line(&mut open(), PERSISTENCE_GAP, UsageKind::Gap, soft, hard).unwrap();
    assert!(append_usage_line(&mut open(), "{}", UsageKind::ZeroSend, soft, hard).is_err());
    assert_eq!(fs::metadata(&path).unwrap().len(), 126);
    append_usage_line(&mut open(), "{}", UsageKind::Accounting, soft, hard).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().len(), 129);
}

#[test]
fn append_budget_counts_the_newline_and_preserves_prior_rows() {
    let ledger = TestLedger::new();
    let path = ledger.path();
    let open = || crate::usage_store::open_usage_log(&path).unwrap();
    let append = |limit| append_usage_line(&mut open(), "{}", UsageKind::Accounting, limit, limit);
    append(6).unwrap();
    append(6).unwrap();
    assert!(append(6).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n{}\n");
    open().write_all(b"{").unwrap();
    assert!(append(10).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n{}\n{\n");
    append(11).unwrap();
    open().write_all(b"{}").unwrap();
    append(17).unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "{}\n{}\n{\n{}\n{}\n{}\n"
    );
}

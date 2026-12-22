use super::*;

/// Reserve a fresh home atomically. A stale file or concurrent test is never reused.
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
        for path in [self.path(), self.0.join(HOME_LOCK_FILE)] {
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
    writer.set_home(None);
    writer.enqueue_line("late".into(), "{}".into());
    assert_eq!(writer.failures(), 2); // flush timeout and late admission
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
    state.record_request(usage); // No room left even for an accounting row.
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
    // Simulate a short write, followed by a complete row missing its newline.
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

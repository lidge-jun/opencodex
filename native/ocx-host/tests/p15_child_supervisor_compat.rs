#![forbid(unsafe_code)]
#![cfg(target_os = "linux")]

mod common;

use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::TestHome;
use ocx_host::child_supervisor::{
    BUN_ADAPTER_SCHEMA_VERSION, BunAdapterProvider, BunAdapterWorker, BunAdapterWorkerConfig,
    ChildKind, ChildRecord, ChildSupervisor, ManagedChildProfile, OwnerScope, ProcessObservation,
    REGISTRY_FILENAME, ReapConfig, SpawnSpec, SupervisorConfig, SupervisorError,
    compute_owner_scope, current_boot_id, observe_process, parse_registry, provable_owner_scope,
    read_registry_raw, serialize_registry, start_identity_of, write_registry_atomic,
};
use serde_json::{Value, json};

struct FixtureChild(Option<Child>);

impl FixtureChild {
    #[expect(
        clippy::disallowed_methods,
        reason = "integration test fixture process launcher"
    )]
    fn spawn_sh(script: &str) -> Self {
        let child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn /bin/sh");
        Self(Some(child))
    }

    fn pid(&self) -> u32 {
        self.0.as_ref().expect("child").id()
    }

    fn kill_and_wait(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    fn try_wait(&mut self) -> Option<std::process::ExitStatus> {
        self.0.as_mut().and_then(|c| c.try_wait().ok().flatten())
    }
}

impl Drop for FixtureChild {
    fn drop(&mut self) {
        self.kill_and_wait();
    }
}

#[test]
fn ts_and_rust_u20b_registry_schema_and_live_identity_are_compatible() {
    let home = TestHome::new("p15_ts_compat");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let boot_id = current_boot_id();

    // 1. Verify Rust compute_owner_scope & start_identity_of match TS process-holder.mjs byte-for-byte.
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("repo root")
        .to_path_buf();
    let holder_mjs = repo_root.join("src/lib/process-holder.mjs");
    if holder_mjs.is_file() {
        #[expect(
            clippy::disallowed_methods,
            reason = "verify live TS process-holder.mjs parity via bun"
        )]
        let probe = Command::new("bun")
            .args([
                "-e",
                &format!(
                    "import {{ ownerScope, startIdentityOf }} from {}; console.log(JSON.stringify({{ scope: ownerScope(), selfStart: startIdentityOf(process.ppid) }}));",
                    serde_json::to_string(&holder_mjs.to_string_lossy().as_ref()).unwrap()
                ),
            ])
            .output();
        if let Ok(output) = probe
            && output.status.success()
        {
            let parsed: Value =
                serde_json::from_slice(&output.stdout).expect("parse bun process-holder output");
            let ts_scope: OwnerScope =
                serde_json::from_value(parsed["scope"].clone()).expect("deserialize TS scope");
            assert_eq!(
                ts_scope, scope,
                "Rust OwnerScope must match TS process-holder.mjs"
            );
            let ts_parent_start = parsed["selfStart"]
                .as_str()
                .expect("TS startId for Rust test");
            let rust_self_start = start_identity_of(std::process::id()).expect("Rust self startId");
            assert_eq!(
                ts_parent_start, rust_self_start,
                "Rust start_identity_of must match TS startIdentityOf"
            );
        }
    }

    // 2. Construct an authentic TS-authored U-20b owned-processes.json (no Rust optional fields)
    //    and prove Rust parses it AND reaps the orphaned TS child after TS owner SIGKILL.
    let mut ts_owner = FixtureChild::spawn_sh("sleep 60");
    let ts_owner_pid = ts_owner.pid();
    let ts_owner_start = start_identity_of(ts_owner_pid).expect("ts owner start");
    let mut ts_orphan = FixtureChild::spawn_sh("sleep 60");
    let ts_orphan_pid = ts_orphan.pid();
    let ts_orphan_start = start_identity_of(ts_orphan_pid).expect("ts orphan start");

    let ts_json = json!({
        "schema": 1,
        "children": [
            {
                "role": "server",
                "engine": "ts",
                "pid": ts_orphan_pid,
                "startId": ts_orphan_start,
                "bootId": boot_id,
                "ownerScope": scope,
                "kind": "acp",
                "homeId": "home_ts_rust_interop",
                "writerEpoch": 4,
                "ownerPid": ts_owner_pid,
                "ownerStartId": ts_owner_start
            }
        ]
    });
    let reg_path = home.dir.join(REGISTRY_FILENAME);
    write_registry_atomic(&home.dir, &reg_path, &format!("{ts_json}\n")).expect("write TS json");

    ts_owner.kill_and_wait();

    let mut cfg = SupervisorConfig::new(&home.dir, "home_ts_rust_interop", 5);
    cfg.reap = ReapConfig {
        disable_orphan_cleanup: false,
        term_grace: Duration::from_millis(100),
        total_deadline: Duration::from_secs(2),
        poll_interval: Duration::from_millis(10),
    };
    let sup = ChildSupervisor::new(cfg).expect("rust supervisor");
    let report = sup.recover_orphans().expect("rust reaps TS orphan");
    assert_eq!(report.inspected, 1);
    assert_eq!(report.terminated, 1);
    assert_eq!(report.unconfirmed, 0);

    let deadline = Instant::now() + Duration::from_secs(2);
    while ts_orphan.try_wait().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        ts_orphan.try_wait().is_some()
            || observe_process(ts_orphan_pid, &ts_orphan_start, &scope, &scope)
                == ProcessObservation::Exited
    );

    // 3. Verify Rust-serialized records satisfy every TS owned-processes.ts parse() invariant.
    let rust_record = ChildRecord {
        role: "server".to_owned(),
        engine: "rust".to_owned(),
        pid: 4242,
        start_id: ts_orphan_start,
        boot_id: current_boot_id(),
        owner_scope: scope,
        kind: ChildKind::Cli,
        key: Some("tunnel-a".to_owned()),
        home_id: "home_ts_rust_interop".to_owned(),
        writer_epoch: 5,
        owner_pid: std::process::id(),
        owner_start_id: start_identity_of(std::process::id()).expect("self start"),
        engine_instance_id: Some("inst-001".to_owned()),
        created_at_ms: Some(1_760_000_000_000),
        boot_nonce: current_boot_id(),
        adapter_kind: Some("claude-cli".to_owned()),
        extra: Default::default(),
    };
    let raw = serialize_registry(&[rust_record]).expect("serialize rust record");
    let parsed_val: Value = serde_json::from_str(&raw).expect("valid json");
    assert_eq!(parsed_val["schema"], 1);
    let row = &parsed_val["children"][0];
    assert!(row.get("released").is_none());
    assert_eq!(row["role"], "server");
    assert_eq!(row["engine"], "rust");
    assert_eq!(row["kind"], "cli");
    assert_eq!(row["key"], "tunnel-a");
    assert_eq!(row["homeId"], "home_ts_rust_interop");
    assert_eq!(row["writerEpoch"], 5);
    assert!(row["startId"].is_string());
    assert!(row["ownerStartId"].is_string());
    assert!(row["ownerScope"].is_object());
    assert_eq!(row["engineInstanceId"], "inst-001");
    assert_eq!(row["adapterKind"], "claude-cli");
    assert_eq!(parse_registry(Some(&raw)).expect("re-parse").len(), 1);
}

#[tokio::test]
async fn bounded_concurrency_env_isolation_and_framing_safety() {
    let home = TestHome::new("p15_framing");
    let mut cfg = SupervisorConfig::new(&home.dir, "home_framing", 2);
    cfg.max_concurrent_children = 2;
    cfg.spawn_acquire_timeout = Duration::from_millis(80);
    let sup = ChildSupervisor::new(cfg).expect("supervisor");
    sup.recover_orphans().expect("recover");

    // 1. Bounded concurrency: 2 live children allowed, 3rd rejected cleanly.
    let mut s1 = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &home.dir);
    s1.args = vec!["-c".to_owned(), "sleep 30".to_owned()];
    let c1 = sup.spawn(s1).await.expect("child 1");

    let mut s2 = SpawnSpec::new(ManagedChildProfile::CodeBuddy, "/bin/sh", &home.dir);
    s2.args = vec!["-c".to_owned(), "sleep 30".to_owned()];
    let c2 = sup.spawn(s2).await.expect("child 2");

    let mut s3 = SpawnSpec::new(ManagedChildProfile::Qoder, "/bin/sh", &home.dir);
    s3.args = vec!["-c".to_owned(), "sleep 30".to_owned()];
    assert!(matches!(
        sup.spawn(s3).await,
        Err(SupervisorError::ConcurrencyLimitReached)
    ));

    c1.shutdown(Some(Duration::from_millis(100)));

    // 2. Scoped environment isolation + NDJSON framing & oversize rejection.
    let mut echo = SpawnSpec::new(ManagedChildProfile::MistralVibeAcp, "/bin/sh", &home.dir);
    echo.args = vec![
        "-c".to_owned(),
        "read line; printf '%s|%s\\n' \"$line\" \"${OCX_SCOPED_OK:-missing}:${HOME:-stripped}\""
            .to_owned(),
    ];
    echo.env
        .insert("OCX_SCOPED_OK".to_owned(), "yes".to_owned());
    echo.max_frame_bytes = 64;
    let mut c3 = sup.spawn(echo).await.expect("child 3 after permit release");

    assert!(matches!(
        c3.write_ndjson_line("bad\nline"),
        Err(SupervisorError::InvalidFrame(_))
    ));
    c3.write_ndjson_line("{\"ping\":1}").expect("write frame");
    let reply = c3
        .read_ndjson_line()
        .expect("read reply")
        .expect("reply present");
    assert_eq!(reply, "{\"ping\":1}|yes:stripped");
    c3.shutdown(Some(Duration::from_millis(100)));

    let mut flood = SpawnSpec::new(ManagedChildProfile::StepCli, "/bin/sh", &home.dir);
    flood.args = vec![
        "-c".to_owned(),
        "printf '01234567890123456789012345678901234567890123456789\\n'".to_owned(),
    ];
    flood.max_frame_bytes = 16;
    let mut c_flood = sup.spawn(flood).await.expect("spawn flood");
    assert!(matches!(
        c_flood.read_ndjson_line(),
        Err(SupervisorError::FrameTooLarge { limit: 16 })
    ));
    c_flood.shutdown(Some(Duration::from_millis(100)));
    c2.shutdown(Some(Duration::from_millis(100)));
    assert_eq!(sup.active_count(), 0);
}

#[tokio::test]
async fn bun_adapter_worker_rpc_and_timeout_cleanup_leave_zero_orphans() {
    let home = TestHome::new("p15_bun_worker");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let sup =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_bun", 2)).expect("supervisor");
    sup.recover_orphans().expect("recover");

    let script = home.dir.join("mock_worker.sh");
    fs::write(
        &script,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *"hang"*)
      sleep 60
      ;;
    *)
      printf '{"schema":1,"id":"req-1","ok":true,"result":{"provider":"%s"}}\n' "$OCX_BUN_ADAPTER_PROVIDER"
      ;;
  esac
done
"#,
    )
    .expect("write mock worker");

    for provider in BunAdapterProvider::ALL {
        let mut cfg = BunAdapterWorkerConfig::new(provider, "/bin/sh", &script, &home.dir);
        cfg.request_timeout = Duration::from_secs(2);
        cfg.grace_timeout = Duration::from_millis(150);
        let mut worker = BunAdapterWorker::spawn(&sup, cfg)
            .await
            .expect("spawn worker");
        assert_eq!(worker.provider(), provider);
        assert!(worker.is_alive());

        let resp = worker
            .call("req-1", "ping", json!({"hello": true}))
            .await
            .expect("rpc call");
        assert_eq!(resp.schema, BUN_ADAPTER_SCHEMA_VERSION);
        assert!(resp.ok);
        assert_eq!(
            resp.result.as_ref().and_then(|v| v["provider"].as_str()),
            Some(provider.as_str())
        );

        let pid = worker.pid().expect("worker pid");
        let start_id = start_identity_of(pid).expect("worker startId");
        worker.shutdown();
        assert_eq!(
            observe_process(pid, &start_id, &scope, &scope),
            ProcessObservation::Exited
        );
    }

    // Timeout on a wedged Bun adapter worker must kill & reap it immediately (0 orphans).
    let mut hang_cfg =
        BunAdapterWorkerConfig::new(BunAdapterProvider::Devin, "/bin/sh", &script, &home.dir);
    hang_cfg.request_timeout = Duration::from_millis(120);
    hang_cfg.grace_timeout = Duration::from_millis(100);
    let mut wedged = BunAdapterWorker::spawn(&sup, hang_cfg)
        .await
        .expect("spawn wedged worker");
    let wedged_pid = wedged.pid().expect("wedged pid");
    let wedged_start = start_identity_of(wedged_pid).expect("wedged startId");

    let err = wedged.call("req-hang", "hang", json!({})).await;
    assert!(matches!(
        err,
        Err(SupervisorError::RequestTimeout {
            provider: "devin",
            ..
        })
    ));
    assert_eq!(sup.active_count(), 0);
    let deadline = Instant::now() + Duration::from_secs(2);
    while observe_process(wedged_pid, &wedged_start, &scope, &scope) != ProcessObservation::Exited
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        observe_process(wedged_pid, &wedged_start, &scope, &scope),
        ProcessObservation::Exited
    );

    let reg_path = home.dir.join(REGISTRY_FILENAME);
    let after =
        parse_registry(read_registry_raw(&reg_path).expect("read").as_deref()).expect("parse");
    assert!(after.is_empty());

    // Cancelling an in-flight BunAdapterWorker::call via select! must tear down the wedged worker.
    let mut cancel_cfg =
        BunAdapterWorkerConfig::new(BunAdapterProvider::Cursor, "/bin/sh", &script, &home.dir);
    cancel_cfg.request_timeout = Duration::from_secs(30);
    let mut cancelled = BunAdapterWorker::spawn(&sup, cancel_cfg)
        .await
        .expect("spawn cancellable worker");
    let cancel_pid = cancelled.pid().expect("cancel pid");
    let cancel_start = start_identity_of(cancel_pid).expect("cancel startId");
    tokio::select! {
        _ = cancelled.call("req-cancel", "hang", json!({})) => panic!("expected cancellation"),
        _ = tokio::time::sleep(Duration::from_millis(80)) => {}
    }
    let cancel_deadline = Instant::now() + Duration::from_secs(2);
    while observe_process(cancel_pid, &cancel_start, &scope, &scope) != ProcessObservation::Exited
        && Instant::now() < cancel_deadline
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        observe_process(cancel_pid, &cancel_start, &scope, &scope),
        ProcessObservation::Exited
    );
}

#[tokio::test]
async fn dropping_supervised_child_reaps_process_and_clears_registry() {
    let home = TestHome::new("p15_drop_cleanup");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let sup =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_drop", 2)).expect("supervisor");
    sup.recover_orphans().expect("recover");

    let (pid, start_id) = {
        let mut spec = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &home.dir);
        spec.args = vec!["-c".to_owned(), "sleep 60".to_owned()];
        let child = sup.spawn(spec).await.expect("spawn");
        let pid = child.pid();
        let start_id = start_identity_of(pid).expect("startId");
        assert_eq!(sup.active_count(), 1);
        (pid, start_id)
    };

    assert_eq!(sup.active_count(), 0);
    assert_eq!(
        observe_process(pid, &start_id, &scope, &scope),
        ProcessObservation::Exited
    );
    let reg_path = home.dir.join(REGISTRY_FILENAME);
    let after =
        parse_registry(read_registry_raw(&reg_path).expect("read").as_deref()).expect("parse");
    assert!(after.is_empty());
}

#[tokio::test]
async fn fast_exit_status_and_shutdown_cached_exit_and_concurrent_duplicate_key() {
    let home = TestHome::new("p15_r1_regressions");
    let sup =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_r1", 2)).expect("supervisor");
    sup.recover_orphans().expect("recover");

    // 1. Fast-exiting child preserves its ExitStatus and leaves 0 registry entries.
    let mut fast_spec = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &home.dir);
    fast_spec.args = vec!["-c".to_owned(), "exit 7".to_owned()];
    let mut fast = sup.spawn(fast_spec).await.expect("spawn fast");
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut code = fast.try_wait().expect("try_wait").and_then(|s| s.code());
    while code.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
        code = fast.try_wait().expect("try_wait").and_then(|s| s.code());
    }
    assert_eq!(code, Some(7));

    // 2. Concurrent duplicate-key spawns admit exactly one winner and never block registry.
    let mut k1 = SpawnSpec::new(ManagedChildProfile::StepCli, "/bin/sh", &home.dir);
    k1.args = vec!["-c".to_owned(), "sleep 30".to_owned()];
    k1.key = Some("shared-key".to_owned());
    let mut k2 = k1.clone();
    k2.profile = ManagedChildProfile::Qoder;
    let (r1, r2) = tokio::join!(sup.spawn(k1), sup.spawn(k2));
    let mut winner = match (r1, r2) {
        (Ok(c), Err(SupervisorError::DuplicateLiveKey(_)))
        | (Err(SupervisorError::DuplicateLiveKey(_)), Ok(c)) => c,
        (a, b) => panic!(
            "expected one winner and one DuplicateLiveKey, got ok=({}, {})",
            a.is_ok(),
            b.is_ok()
        ),
    };
    assert!(
        !sup.is_blocked(),
        "DuplicateLiveKey must not block registry"
    );

    // 3. shutdown_all caches ExitStatus on held SupervisedChild handle.
    let rep = sup.shutdown_all(Duration::from_millis(200));
    assert_eq!(rep.total_children, 1);
    assert!(
        winner.try_wait().expect("cached try_wait").is_some(),
        "held SupervisedChild must report ExitStatus after shutdown_all"
    );
}

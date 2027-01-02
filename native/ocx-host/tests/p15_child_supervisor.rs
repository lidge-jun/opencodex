#![forbid(unsafe_code)]
#![cfg(target_os = "linux")]

mod common;

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::TestHome;
use ocx_host::child_supervisor::{
    ChildKind, ChildRecord, ChildSupervisor, ManagedChildProfile, OwnerScope, ProcessObservation,
    REGISTRY_FILENAME, ReapConfig, SpawnSpec, SupervisorConfig, SupervisorError,
    compute_owner_scope, current_boot_id, observe_process, parse_registry, provable_owner_scope,
    read_registry_raw, serialize_registry, start_identity_of, write_registry_atomic,
};

struct TestChildGuard(Option<Child>);

impl TestChildGuard {
    #[expect(
        clippy::disallowed_methods,
        reason = "integration test fixture process launcher"
    )]
    fn spawn_sh(script: &str) -> Self {
        let child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn /bin/sh test fixture");
        Self(Some(child))
    }

    fn pid(&self) -> u32 {
        self.0.as_ref().expect("live test child").id()
    }

    fn try_wait(&mut self) -> Option<std::process::ExitStatus> {
        self.0.as_mut().and_then(|c| c.try_wait().ok().flatten())
    }

    fn kill_and_wait(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for TestChildGuard {
    fn drop(&mut self) {
        self.kill_and_wait();
    }
}

fn wait_for_pid_exit(pid: u32, start_id: &str, scope: &OwnerScope, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if observe_process(pid, start_id, scope, scope) == ProcessObservation::Exited {
            return true;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    observe_process(pid, start_id, scope, scope) == ProcessObservation::Exited
}

#[tokio::test]
async fn graceful_shutdown_leaves_zero_children_and_zero_grandchildren() {
    let home = TestHome::new("p15_graceful");
    let sup = ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_graceful", 2))
        .expect("create supervisor");
    let report = sup.recover_orphans().expect("initial recover");
    assert_eq!(report.inspected, 0);

    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");

    let mut graceful_spec = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &home.dir);
    graceful_spec.args = vec!["-c".to_owned(), "sleep 60".to_owned()];
    let graceful_child = sup.spawn(graceful_spec).await.expect("spawn graceful");
    let graceful_pid = graceful_child.pid();
    let graceful_start = start_identity_of(graceful_pid).expect("graceful startId");

    let mut stubborn_spec =
        SpawnSpec::new(ManagedChildProfile::AntigravityAcp, "/bin/sh", &home.dir);
    stubborn_spec.args = vec!["-c".to_owned(), "trap '' TERM; sleep 60".to_owned()];
    stubborn_spec.grace_timeout = Duration::from_millis(120);
    let stubborn_child = sup.spawn(stubborn_spec).await.expect("spawn stubborn");
    let stubborn_pid = stubborn_child.pid();
    let stubborn_start = start_identity_of(stubborn_pid).expect("stubborn startId");

    let mut tree_spec = SpawnSpec::new(ManagedChildProfile::StepCli, "/bin/sh", &home.dir);
    tree_spec.args = vec!["-c".to_owned(), "sleep 60 & echo $!; wait".to_owned()];
    let mut tree_child = sup.spawn(tree_spec).await.expect("spawn tree");
    let tree_pid = tree_child.pid();
    let tree_start = start_identity_of(tree_pid).expect("tree startId");
    let gc_line = tree_child
        .read_ndjson_line()
        .expect("read grandchild pid")
        .expect("grandchild pid line");
    let grandchild_pid: u32 = gc_line.trim().parse().expect("parse grandchild pid");
    let grandchild_start = start_identity_of(grandchild_pid).expect("grandchild startId");

    assert_eq!(sup.active_count(), 3);

    let reg_path = home.dir.join(REGISTRY_FILENAME);
    let meta = fs::symlink_metadata(&reg_path).expect("registry stat");
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    }
    let records =
        parse_registry(read_registry_raw(&reg_path).expect("read").as_deref()).expect("parse");
    assert_eq!(records.len(), 3);
    assert!(
        records
            .iter()
            .any(|r| r.pid == graceful_pid && r.kind == ChildKind::Cli)
    );
    assert!(
        records
            .iter()
            .any(|r| r.pid == stubborn_pid && r.kind == ChildKind::Acp)
    );
    assert!(
        records
            .iter()
            .any(|r| r.pid == tree_pid && r.adapter_kind.as_deref() == Some("step-cli"))
    );

    let shutdown = sup.shutdown_all(Duration::from_millis(300));
    assert_eq!(shutdown.total_children, 3);
    assert_eq!(shutdown.reap_timeouts, 0);
    assert_eq!(sup.active_count(), 0);
    assert!(sup.is_shutting_down());

    assert!(wait_for_pid_exit(
        graceful_pid,
        &graceful_start,
        &scope,
        Duration::from_secs(2)
    ));
    assert!(wait_for_pid_exit(
        stubborn_pid,
        &stubborn_start,
        &scope,
        Duration::from_secs(2)
    ));
    assert!(wait_for_pid_exit(
        tree_pid,
        &tree_start,
        &scope,
        Duration::from_secs(2)
    ));
    assert!(wait_for_pid_exit(
        grandchild_pid,
        &grandchild_start,
        &scope,
        Duration::from_secs(2)
    ));

    let after = parse_registry(read_registry_raw(&reg_path).expect("read after").as_deref())
        .expect("parse");
    assert!(
        after.is_empty(),
        "expected 0 registry entries after shutdown"
    );

    let denied = sup
        .spawn(SpawnSpec::new(
            ManagedChildProfile::Qoder,
            "/bin/sh",
            &home.dir,
        ))
        .await;
    assert!(matches!(denied, Err(SupervisorError::ShuttingDown)));

    drop(graceful_child);
    drop(stubborn_child);
    drop(tree_child);
}

#[tokio::test]
async fn crash_recovery_reaps_orphaned_child_and_leaves_zero_orphans() {
    let home = TestHome::new("p15_crash_reap");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let boot_id = current_boot_id();

    let mut crashed_owner = TestChildGuard::spawn_sh("sleep 60");
    let owner_pid = crashed_owner.pid();
    let owner_start = start_identity_of(owner_pid).expect("owner startId");

    let mut orphan = TestChildGuard::spawn_sh("trap '' TERM; sleep 60");
    let orphan_pid = orphan.pid();
    let orphan_start = start_identity_of(orphan_pid).expect("orphan startId");

    let record = ChildRecord {
        role: "server".to_owned(),
        engine: "rust".to_owned(),
        pid: orphan_pid,
        start_id: orphan_start.clone(),
        boot_id: boot_id.clone(),
        owner_scope: scope.clone(),
        kind: ChildKind::Cli,
        key: None,
        home_id: "home_crash".to_owned(),
        writer_epoch: 1,
        owner_pid,
        owner_start_id: owner_start,
        engine_instance_id: Some("prior-crashed-instance".to_owned()),
        created_at_ms: Some(1_700_000_000_000),
        boot_nonce: boot_id,
        adapter_kind: Some("claude-cli".to_owned()),
        extra: Default::default(),
    };
    let reg_path = home.dir.join(REGISTRY_FILENAME);
    write_registry_atomic(
        &home.dir,
        &reg_path,
        &serialize_registry(&[record]).expect("serialize"),
    )
    .expect("write prior registry");

    // Simulate abrupt SIGKILL crash of the previous host owner while its child survives.
    crashed_owner.kill_and_wait();
    assert_eq!(
        observe_process(orphan_pid, &orphan_start, &scope, &scope),
        ProcessObservation::Running
    );

    let mut cfg = SupervisorConfig::new(&home.dir, "home_crash", 2);
    cfg.reap = ReapConfig {
        disable_orphan_cleanup: false,
        term_grace: Duration::from_millis(120),
        total_deadline: Duration::from_secs(2),
        poll_interval: Duration::from_millis(10),
    };
    let sup = ChildSupervisor::new(cfg).expect("new supervisor");
    let report = sup.recover_orphans().expect("recover orphans");
    assert_eq!(report.inspected, 1);
    assert_eq!(report.terminated, 1);
    assert_eq!(report.unconfirmed, 0);
    assert!(!sup.is_blocked());

    // Reap our test fixture handle and verify it was terminated by signal.
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut status = orphan.try_wait();
    while status.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
        status = orphan.try_wait();
    }
    assert!(status.is_some(), "orphan child must have exited");
    assert_eq!(
        observe_process(orphan_pid, &orphan_start, &scope, &scope),
        ProcessObservation::Exited
    );

    let after =
        parse_registry(read_registry_raw(&reg_path).expect("read").as_deref()).expect("parse");
    assert!(after.is_empty());
}

#[tokio::test]
async fn pid_reuse_live_owner_and_foreign_scope_never_kill_unrelated_process() {
    let home = TestHome::new("p15_pid_reuse");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let boot_id = current_boot_id();

    let mut dead_owner = TestChildGuard::spawn_sh("sleep 60");
    let dead_owner_pid = dead_owner.pid();
    let dead_owner_start = start_identity_of(dead_owner_pid).expect("dead owner startId");
    dead_owner.kill_and_wait();

    let mut unrelated = TestChildGuard::spawn_sh("sleep 60");
    let unrelated_pid = unrelated.pid();
    let unrelated_start = start_identity_of(unrelated_pid).expect("unrelated startId");
    let (prefix, ticks_str) = unrelated_start.rsplit_once(':').expect("linux startId");
    let wrong_start = format!(
        "{prefix}:{}",
        ticks_str.parse::<u64>().expect("ticks").saturating_add(1)
    );

    let live_owner = TestChildGuard::spawn_sh("sleep 60");
    let live_owner_pid = live_owner.pid();
    let live_owner_start = start_identity_of(live_owner_pid).expect("live owner startId");
    let mut live_owner_child = TestChildGuard::spawn_sh("sleep 60");
    let live_child_pid = live_owner_child.pid();
    let live_child_start = start_identity_of(live_child_pid).expect("live child startId");

    let mut foreign_scope = scope.clone();
    foreign_scope.pid_namespace = Some("ffffffffffffffffffffffffffffffff".to_owned());

    let records = vec![
        ChildRecord {
            role: "server".to_owned(),
            engine: "rust".to_owned(),
            pid: unrelated_pid,
            start_id: wrong_start,
            boot_id: boot_id.clone(),
            owner_scope: scope.clone(),
            kind: ChildKind::Cli,
            key: None,
            home_id: "home_reuse".to_owned(),
            writer_epoch: 1,
            owner_pid: dead_owner_pid,
            owner_start_id: dead_owner_start.clone(),
            engine_instance_id: None,
            created_at_ms: None,
            boot_nonce: None,
            adapter_kind: Some("codebuddy".to_owned()),
            extra: Default::default(),
        },
        ChildRecord {
            role: "server".to_owned(),
            engine: "rust".to_owned(),
            pid: live_child_pid,
            start_id: live_child_start.clone(),
            boot_id: boot_id.clone(),
            owner_scope: scope.clone(),
            kind: ChildKind::Acp,
            key: None,
            home_id: "home_reuse".to_owned(),
            writer_epoch: 1,
            owner_pid: live_owner_pid,
            owner_start_id: live_owner_start,
            engine_instance_id: None,
            created_at_ms: None,
            boot_nonce: None,
            adapter_kind: Some("mistral-vibe-acp".to_owned()),
            extra: Default::default(),
        },
        ChildRecord {
            role: "server".to_owned(),
            engine: "rust".to_owned(),
            pid: unrelated_pid,
            start_id: unrelated_start.clone(),
            boot_id,
            owner_scope: foreign_scope,
            kind: ChildKind::Cli,
            key: None,
            home_id: "home_reuse".to_owned(),
            writer_epoch: 1,
            owner_pid: dead_owner_pid,
            owner_start_id: dead_owner_start,
            engine_instance_id: None,
            created_at_ms: None,
            boot_nonce: None,
            adapter_kind: Some("qoder".to_owned()),
            extra: Default::default(),
        },
    ];

    let reg_path = home.dir.join(REGISTRY_FILENAME);
    write_registry_atomic(
        &home.dir,
        &reg_path,
        &serialize_registry(&records).expect("serialize"),
    )
    .expect("write");

    let sup = ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_reuse", 2))
        .expect("supervisor");
    let report = sup.recover_orphans().expect("recover");

    assert_eq!(report.inspected, 3);
    assert_eq!(report.already_exited, 1);
    assert_eq!(report.terminated, 0);
    assert_eq!(report.skipped, 2);
    assert_eq!(report.unconfirmed, 2);

    assert!(unrelated.try_wait().is_none(), "unrelated PID must survive");
    assert_eq!(start_identity_of(unrelated_pid), Some(unrelated_start));
    assert!(
        live_owner_child.try_wait().is_none(),
        "child of live owner must survive"
    );

    // Unconfirmed remaining records must suspend new managed launches (fail-closed).
    let blocked = sup
        .spawn(SpawnSpec::new(
            ManagedChildProfile::ClaudeCli,
            "/bin/sh",
            &home.dir,
        ))
        .await;
    assert!(matches!(blocked, Err(SupervisorError::CleanupUnconfirmed)));
}

#[tokio::test]
async fn symlink_corrupt_and_external_replacement_fail_closed() {
    let home = TestHome::new("p15_fail_closed");
    let reg_path = home.dir.join(REGISTRY_FILENAME);
    let decoy = home.dir.join("decoy.json");
    fs::write(&decoy, "{\"schema\":1,\"children\":[]}\n").expect("write decoy");
    std::os::unix::fs::symlink(&decoy, &reg_path).expect("create symlink");

    let sup_sym =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_sec", 2)).expect("supervisor");
    assert!(matches!(
        sup_sym.recover_orphans(),
        Err(SupervisorError::InvalidRegistry(_))
    ));
    assert!(sup_sym.is_blocked());
    let _ = fs::remove_file(&reg_path);

    fs::write(&reg_path, "{broken json").expect("write corrupt");
    let sup_corrupt =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_sec", 2)).expect("supervisor");
    assert!(matches!(
        sup_corrupt.recover_orphans(),
        Err(SupervisorError::InvalidRegistry(_))
    ));
    assert_eq!(fs::read_to_string(&reg_path).unwrap(), "{broken json");
    assert!(matches!(
        sup_corrupt
            .spawn(SpawnSpec::new(
                ManagedChildProfile::ClaudeCli,
                "/bin/sh",
                &home.dir
            ))
            .await,
        Err(SupervisorError::CleanupUnconfirmed)
    ));
    let _ = fs::remove_file(&reg_path);

    // External replacement between startup and launch must reject launch without clobbering.
    let sup_ext =
        ChildSupervisor::new(SupervisorConfig::new(&home.dir, "home_sec", 3)).expect("supervisor");
    sup_ext.recover_orphans().expect("clean recover");
    let replacement = "{\"schema\":1,\"children\":[]}\n";
    fs::write(&reg_path, replacement).expect("external write");
    let res = sup_ext
        .spawn(SpawnSpec::new(
            ManagedChildProfile::StepCli,
            "/bin/sh",
            &home.dir,
        ))
        .await;
    assert!(matches!(res, Err(SupervisorError::RegistryReplaced)));
    assert_eq!(fs::read_to_string(&reg_path).unwrap(), replacement);
    assert!(Path::new(&reg_path).is_file());
}

#[tokio::test]
async fn disable_cleanup_lockless_mode_and_late_exit_retirement() {
    let home = TestHome::new("p15_modes");
    let scope = provable_owner_scope(&compute_owner_scope()).expect("provable scope");
    let boot_id = current_boot_id();

    let mut dead_owner = TestChildGuard::spawn_sh("sleep 60");
    let dead_owner_pid = dead_owner.pid();
    let dead_owner_start = start_identity_of(dead_owner_pid).expect("owner start");
    dead_owner.kill_and_wait();

    let mut orphan = TestChildGuard::spawn_sh("sleep 60");
    let orphan_pid = orphan.pid();
    let orphan_start = start_identity_of(orphan_pid).expect("orphan start");

    let record = ChildRecord {
        role: "server".to_owned(),
        engine: "rust".to_owned(),
        pid: orphan_pid,
        start_id: orphan_start.clone(),
        boot_id,
        owner_scope: scope.clone(),
        kind: ChildKind::Ssh,
        key: Some("tun-live".to_owned()),
        home_id: "home_modes".to_owned(),
        writer_epoch: 1,
        owner_pid: dead_owner_pid,
        owner_start_id: dead_owner_start,
        engine_instance_id: None,
        created_at_ms: None,
        boot_nonce: None,
        adapter_kind: None,
        extra: Default::default(),
    };
    let reg_path = home.dir.join(REGISTRY_FILENAME);
    write_registry_atomic(
        &home.dir,
        &reg_path,
        &serialize_registry(&[record]).expect("serialize"),
    )
    .expect("write");

    // 1. disable_orphan_cleanup skips signaling, keeps record, blocks duplicate live key.
    let mut cfg_disabled = SupervisorConfig::new(&home.dir, "home_modes", 2);
    cfg_disabled.reap.disable_orphan_cleanup = true;
    let sup_disabled = ChildSupervisor::new(cfg_disabled).expect("sup disabled");
    let rep = sup_disabled.recover_orphans().expect("recover disabled");
    assert!(rep.disabled);
    assert_eq!(rep.terminated, 0);
    assert!(orphan.try_wait().is_none());

    let mut dup_spec = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &home.dir);
    dup_spec.args = vec!["-c".to_owned(), "sleep 10".to_owned()];
    dup_spec.key = Some("tun-live".to_owned());
    assert!(matches!(
        sup_disabled.spawn(dup_spec).await,
        Err(SupervisorError::DuplicateLiveKey(_))
    ));

    // 2. Lockless mode uses private owned-processes-<64-hex>.json and removes it on last exit.
    let mut cfg_lockless = SupervisorConfig::new(&home.dir, "home_modes", 2);
    cfg_lockless.lock_unsupported = true;
    let sup_lockless = ChildSupervisor::new(cfg_lockless).expect("sup lockless");
    let lockless_path = sup_lockless.registry_path().expect("lockless path");
    assert_ne!(lockless_path, reg_path);
    assert!(
        lockless_path
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("owned-processes-")
    );
    sup_lockless.recover_orphans().expect("lockless recover");
    let mut s = SpawnSpec::new(ManagedChildProfile::StepCli, "/bin/sh", &home.dir);
    s.args = vec!["-c".to_owned(), "sleep 30".to_owned()];
    let child = sup_lockless.spawn(s).await.expect("lockless spawn");
    assert!(lockless_path.is_file());
    child.shutdown(Some(Duration::from_millis(100)));
    assert!(
        !lockless_path.exists(),
        "lockless registry removed when empty"
    );
    assert!(
        orphan.try_wait().is_none(),
        "shared orphan untouched by lockless"
    );

    orphan.kill_and_wait();

    // 3. Late-exit retirement: an unconfirmed orphan blocks launches while alive,
    //    and once it exits the next spawn retires its stale record and succeeds.
    let mut late_owner = TestChildGuard::spawn_sh("sleep 60");
    let late_owner_pid = late_owner.pid();
    let late_owner_start = start_identity_of(late_owner_pid).expect("late owner start");
    let mut late_child = TestChildGuard::spawn_sh("sleep 60");
    let late_child_pid = late_child.pid();
    let late_child_start = start_identity_of(late_child_pid).expect("late child start");

    let late_home = TestHome::new("p15_late_retire");
    let late_reg_path = late_home.dir.join(REGISTRY_FILENAME);
    let late_record = ChildRecord {
        role: "server".to_owned(),
        engine: "rust".to_owned(),
        pid: late_child_pid,
        start_id: late_child_start,
        boot_id: current_boot_id(),
        owner_scope: scope,
        kind: ChildKind::Cli,
        key: None,
        home_id: "home_late".to_owned(),
        writer_epoch: 1,
        owner_pid: late_owner_pid,
        owner_start_id: late_owner_start,
        engine_instance_id: None,
        created_at_ms: None,
        boot_nonce: None,
        adapter_kind: None,
        extra: Default::default(),
    };
    write_registry_atomic(
        &late_home.dir,
        &late_reg_path,
        &serialize_registry(&[late_record]).expect("serialize late"),
    )
    .expect("write late");

    let sup_late =
        ChildSupervisor::new(SupervisorConfig::new(&late_home.dir, "home_late", 2)).expect("sup");
    let late_rep = sup_late.recover_orphans().expect("recover with live owner");
    assert_eq!(late_rep.unconfirmed, 1);
    assert!(matches!(
        sup_late
            .spawn(SpawnSpec::new(
                ManagedChildProfile::ClaudeCli,
                "/bin/sh",
                &late_home.dir
            ))
            .await,
        Err(SupervisorError::CleanupUnconfirmed)
    ));

    late_owner.kill_and_wait();
    late_child.kill_and_wait();
    let mut ok_spec = SpawnSpec::new(ManagedChildProfile::ClaudeCli, "/bin/sh", &late_home.dir);
    ok_spec.args = vec!["-c".to_owned(), "sleep 10".to_owned()];
    let admitted = sup_late
        .spawn(ok_spec)
        .await
        .expect("retired late exit admits spawn");
    admitted.shutdown(Some(Duration::from_millis(100)));
}

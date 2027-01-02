use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ocx_host::link_supervisor::operations::{
    EffectMark, EffectPhase, LinkOperation, OperationEffect, OperationKind, OperationState,
    OperationsJournal, write_operations_journal,
};
use ocx_host::link_supervisor::ssh_argv::SshLogLevel;
use ocx_host::link_supervisor::supervisor::{
    ChildExit, LinkDirection, LinkRecord, LinkStore, LinkTunnelStatus, RETRY_GRACE_MS,
    ReconnectResult, SPAWN_GRACE_MS, SshChild, SshRunner, SshRunnerError, SupervisorConfig,
    SupervisorRuntime, SystemSshRunner, TunnelSupervisor,
};
use ocx_host::link_supervisor::tunnel_state::{
    StderrClass, TunnelFailure, TunnelState, classify_ssh_stderr,
};

const KNOWN_HOSTS: &str = "/tmp/ocx-explicit-route/known_hosts";

fn hub_record(id: &str, alias: &str, routes: Option<Vec<&str>>) -> LinkRecord {
    LinkRecord {
        id: id.to_owned(),
        alias: alias.to_owned(),
        direction: LinkDirection::HubInitiated,
        host_key_fingerprint: Some("SHA256:abcdefghijklmnopqrstu".to_owned()),
        tunnel_port: 19002,
        api_key_id: format!("{id}-key"),
        created_at: "2026-11-13T00:00:00.000Z".to_owned(),
        routes: routes.map(|v| v.into_iter().map(str::to_owned).collect()),
        explicit_route: None,
        exclusive: None,
    }
}

fn client_record(id: &str) -> LinkRecord {
    LinkRecord {
        id: id.to_owned(),
        alias: format!("{id}.example"),
        direction: LinkDirection::ClientInitiated,
        host_key_fingerprint: None,
        tunnel_port: 19002,
        api_key_id: format!("{id}-key"),
        created_at: "2026-11-13T00:00:00.000Z".to_owned(),
        routes: None,
        explicit_route: None,
        exclusive: None,
    }
}

struct FakeChildState {
    argv: Vec<String>,
    killed: bool,
    pending_exit: Option<ChildExit>,
}

struct FakeChild {
    pid: u32,
    state: Arc<Mutex<FakeChildState>>,
}

impl SshChild for FakeChild {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn argv(&self) -> &[String] {
        &[]
    }
    fn try_exit(&mut self) -> Option<ChildExit> {
        self.state.lock().unwrap().pending_exit.take()
    }
    fn kill(&mut self) {
        self.state.lock().unwrap().killed = true;
    }
}

#[derive(Default)]
struct FakeRunner {
    spawned: Mutex<Vec<Arc<Mutex<FakeChildState>>>>,
    fail_spawns: Mutex<bool>,
}

impl FakeRunner {
    fn spawned_argvs(&self) -> Vec<Vec<String>> {
        self.spawned
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.lock().unwrap().argv.clone())
            .collect()
    }

    fn exit_child(&self, idx: usize, code: i32, stderr: &str) {
        let list = self.spawned.lock().unwrap();
        list[idx].lock().unwrap().pending_exit = Some(ChildExit {
            code,
            stderr: stderr.to_owned(),
        });
    }

    fn was_killed(&self, idx: usize) -> bool {
        self.spawned.lock().unwrap()[idx].lock().unwrap().killed
    }
}

impl SshRunner for FakeRunner {
    fn spawn_tunnel(&self, argv: Vec<String>) -> Result<Box<dyn SshChild>, SshRunnerError> {
        if *self.fail_spawns.lock().unwrap() {
            return Err(SshRunnerError("spawn ssh ENOENT".to_owned()));
        }
        let mut list = self.spawned.lock().unwrap();
        let pid = 500 + list.len() as u32;
        let state = Arc::new(Mutex::new(FakeChildState {
            argv,
            killed: false,
            pending_exit: None,
        }));
        list.push(Arc::clone(&state));
        Ok(Box::new(FakeChild { pid, state }))
    }
}

#[tokio::test]
async fn zero_background_timer_with_zero_hub_links_and_lifecycle_transitions() {
    let runner = Arc::new(FakeRunner::default());
    let sup = TunnelSupervisor::new(
        SupervisorConfig {
            known_hosts_path: PathBuf::from(KNOWN_HOSTS),
            operations_journal_path: None,
            log_level: SshLogLevel::Error,
        },
        runner.clone(),
    );
    let mut runtime = SupervisorRuntime::new(sup);

    // 0 links -> 0 timers.
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .start(LinkStore::default(), 0, 0.5);
    runtime.sync_background_timer(Duration::from_secs(1));
    assert!(!runtime.supervisor().lock().unwrap().has_active_timer());
    assert!(!runtime.has_background_timer());
    assert!(runner.spawned_argvs().is_empty());

    // Client-initiated only -> STILL 0 timers.
    let client_only = LinkStore {
        version: 1,
        listener_port: Some(19001),
        links: vec![client_record("lnk_0000000000000001")],
    };
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .reload(client_only, 100, 0.5);
    runtime.sync_background_timer(Duration::from_secs(1));
    assert!(!runtime.supervisor().lock().unwrap().has_active_timer());
    assert!(!runtime.has_background_timer());

    // Adding a hub-initiated link arms the timer and spawns the tunnel.
    let one_hub = LinkStore {
        version: 1,
        listener_port: Some(19001),
        links: vec![hub_record("lnk_00000000000000aa", "pen-a", None)],
    };
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .reload(one_hub, 1_000, 0.5);
    runtime.sync_background_timer(Duration::from_secs(60));
    assert!(runtime.supervisor().lock().unwrap().has_active_timer());
    assert!(runtime.has_background_timer());
    assert_eq!(runner.spawned_argvs().len(), 1);

    // Spawn grace promotes to Connected.
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .tick(1_000 + SPAWN_GRACE_MS, 0.5);
    match &runtime.supervisor().lock().unwrap().status(6_000)[0] {
        LinkTunnelStatus::HubInitiated { state, .. } => {
            assert_eq!(*state, TunnelState::Connected { since: 6_000 });
        }
        _ => panic!("expected hub-initiated status"),
    }

    // Removing the hub link immediately disarms and cancels the background timer.
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .reload(LinkStore::default(), 7_000, 0.5);
    runtime.sync_background_timer(Duration::from_secs(60));
    assert!(!runtime.supervisor().lock().unwrap().has_active_timer());
    assert!(!runtime.has_background_timer());
    assert!(runner.was_killed(0));

    runtime.shutdown(8_000).await;
}

#[test]
fn non_retryable_hostkey_stops_retries_while_transient_network_backs_off() {
    let runner = Arc::new(FakeRunner::default());
    let mut sup = TunnelSupervisor::new(
        SupervisorConfig {
            known_hosts_path: PathBuf::from(KNOWN_HOSTS),
            operations_journal_path: None,
            log_level: SshLogLevel::Error,
        },
        runner.clone(),
    );
    let store = LinkStore {
        version: 1,
        listener_port: Some(19001),
        links: vec![
            hub_record("lnk_00000000000000a1", "host-hk", None),
            hub_record("lnk_00000000000000a2", "host-net", None),
        ],
    };
    sup.start(store, 0, 0.5);
    assert_eq!(runner.spawned_argvs().len(), 2);

    runner.exit_child(0, 255, "Host key verification failed.");
    runner.exit_child(1, 255, "ssh: connect to host x port 22: Connection refused");
    sup.tick(500, 0.5);

    // Even a full day later, hostkey never retries; network retries after 1s backoff.
    sup.tick(1_500, 0.5);
    assert_eq!(runner.spawned_argvs().len(), 3);
    assert_eq!(runner.spawned_argvs()[2].last().unwrap(), "host-net");

    sup.tick(86_400_000, 0.5);
    let statuses = sup.status(86_400_000);
    match &statuses[0] {
        LinkTunnelStatus::HubInitiated { state, .. } => {
            assert_eq!(
                *state,
                TunnelState::Failed {
                    since: 500,
                    reason: TunnelFailure::Hostkey,
                    retry_at: None,
                    in_flight: None,
                    retries: None,
                    detail: None,
                }
            );
        }
        _ => panic!("expected hub-initiated"),
    }
    assert_eq!(
        runner
            .spawned_argvs()
            .iter()
            .filter(|a| a.last().map(String::as_str) == Some("host-hk"))
            .count(),
        1
    );
}

#[test]
fn multi_route_failover_and_revoke_suspension_without_turn_replay() {
    let tmp = std::env::temp_dir().join(format!(
        "ocx-p16-10-sup-{}",
        ocx_host::security::generate_csprng_hex_token().unwrap()
    ));
    let journal_path = tmp.join("link").join("operations.json");
    let runner = Arc::new(FakeRunner::default());
    let mut sup = TunnelSupervisor::new(
        SupervisorConfig {
            known_hosts_path: PathBuf::from(KNOWN_HOSTS),
            operations_journal_path: Some(journal_path.clone()),
            log_level: SshLogLevel::Error,
        },
        runner.clone(),
    );

    let store = LinkStore {
        version: 1,
        listener_port: Some(19001),
        links: vec![hub_record(
            "lnk_0123456789abcdef",
            "pen-relay",
            Some(vec!["pen-lan", "pen-relay"]),
        )],
    };
    sup.start(store, 0, 0.5);
    assert_eq!(runner.spawned_argvs().len(), 1);
    assert_eq!(runner.spawned_argvs()[0].last().unwrap(), "pen-lan");

    // Route 1 fails with auth (5 min cooldown), route 2 untried -> aggregate Network -> retry picks route 2.
    runner.exit_child(0, 255, "alice@pen-lan: Permission denied (publickey).");
    sup.tick(100, 0.5);
    assert_eq!(runner.spawned_argvs().len(), 1);
    sup.tick(1_100, 0.5);
    assert_eq!(runner.spawned_argvs().len(), 2);
    assert_eq!(runner.spawned_argvs()[1].last().unwrap(), "pen-relay");

    // P2-2: Multi-route link is NOT self-promoted by elapsed grace; only prove_multi_route promotes it.
    let gen_before = sup.connection_generation("lnk_0123456789abcdef").unwrap();
    sup.tick(1_100 + RETRY_GRACE_MS, 0.5);
    assert_eq!(
        sup.connection_generation("lnk_0123456789abcdef"),
        Some(gen_before)
    );
    match &sup.status(1_100 + RETRY_GRACE_MS)[0] {
        LinkTunnelStatus::HubInitiated { state, .. } => {
            assert!(!matches!(state, TunnelState::Connected { .. }));
        }
        _ => panic!("expected hub-initiated"),
    }
    assert!(sup.prove_multi_route("lnk_0123456789abcdef", 17_000, 0.5));
    match &sup.status(17_000)[0] {
        LinkTunnelStatus::HubInitiated { state, .. } => {
            assert_eq!(*state, TunnelState::Connected { since: 17_000 });
        }
        _ => panic!("expected hub-initiated"),
    }

    // P1-4: When all routes are cooling, manual reconnect resets cooldowns and spawns immediately.
    runner.exit_child(1, 255, "alice@pen-relay: Permission denied (publickey).");
    sup.tick(18_000, 0.5);
    assert_eq!(
        sup.reconnect("lnk_0123456789abcdef", 20_000, 0.5),
        ReconnectResult::Restarted
    );
    assert_eq!(runner.spawned_argvs().len(), 3);
    assert_ne!(
        sup.connection_generation("lnk_0123456789abcdef"),
        Some(gen_before)
    );

    // An unsettled revoke past remote_cleanup:intent suspends reconnects.
    let journal = OperationsJournal {
        version: 1,
        operations: vec![LinkOperation {
            operation_id: "rev-1".to_owned(),
            kind: OperationKind::Revoke,
            alias: "pen-relay".to_owned(),
            digest: "a".repeat(64),
            created_at: "2026-11-13T00:00:00.000Z".to_owned(),
            updated_at: "2026-11-13T00:00:00.000Z".to_owned(),
            state: OperationState::Unknown,
            reserved: None,
            link_id: Some("lnk_0123456789abcdef".to_owned()),
            effects: vec![EffectMark {
                effect: OperationEffect::RemoteCleanup,
                phase: EffectPhase::Intent,
                at: "2026-11-13T00:00:00.000Z".to_owned(),
            }],
            error: None,
            receipt: None,
            finished_at: Some("2026-11-13T00:00:01.000Z".to_owned()),
            resolved_at: None,
            child_residual: None,
        }],
    };
    write_operations_journal(&journal_path, &journal).unwrap();
    assert_eq!(
        sup.reconnect("lnk_0123456789abcdef", 21_000, 0.5),
        ReconnectResult::Suspended
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn runtime_ticker_rearms_after_self_exit_on_1_to_0_to_1_reload() {
    let runner = Arc::new(FakeRunner::default());
    let sup = TunnelSupervisor::new(
        SupervisorConfig {
            known_hosts_path: PathBuf::from(KNOWN_HOSTS),
            operations_journal_path: None,
            log_level: SshLogLevel::Error,
        },
        runner,
    );
    let mut runtime = SupervisorRuntime::new(sup);
    let one_hub = LinkStore {
        version: 1,
        listener_port: Some(19001),
        links: vec![hub_record("lnk_00000000000000cc", "pen-c", None)],
    };
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .start(one_hub.clone(), 0, 0.5);
    runtime.sync_background_timer(Duration::from_millis(5));
    assert!(runtime.has_background_timer());

    // Reload to 0 links and let the tick loop observe !has_active_timer() and exit itself.
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .reload(LinkStore::default(), 10, 0.5);
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(!runtime.has_background_timer());

    // Reload back to 1 link and re-sync: ticker must re-arm cleanly (even with Duration::ZERO).
    runtime
        .supervisor()
        .lock()
        .unwrap()
        .reload(one_hub, 50, 0.5);
    runtime.sync_background_timer(Duration::ZERO);
    assert!(runtime.has_background_timer());
    runtime.shutdown(100).await;
}

#[cfg(unix)]
#[test]
fn system_ssh_runner_filters_debug1_flood_and_drains_stderr_before_exit_returns() {
    let runner = SystemSshRunner;
    let script = concat!(
        "i=0; while [ $i -lt 1200 ]; do ",
        "printf 'debug1: connect_next: connect to 127.0.0.1 port 19001: Connection refused\\n' >&2; ",
        "i=$((i+1)); done; ",
        "printf 'Host key verification failed.\\n' >&2; exit 255"
    );
    let mut child = runner
        .spawn_tunnel(vec![
            "/bin/sh".to_owned(),
            "-c".to_owned(),
            script.to_owned(),
            "ocx".to_owned(),
            "-o".to_owned(),
            "LogLevel=DEBUG1".to_owned(),
        ])
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let exit = loop {
        if let Some(ex) = child.try_exit() {
            break ex;
        }
        assert!(std::time::Instant::now() < deadline, "child did not exit");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(exit.code, 255);
    assert!(!exit.stderr.contains("debug1:"));
    assert_eq!(classify_ssh_stderr(&exit.stderr), StderrClass::Hostkey);
}

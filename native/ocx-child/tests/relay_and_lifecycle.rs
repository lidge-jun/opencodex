#![deny(unsafe_op_in_unsafe_fn)]

#[path = "relay_and_lifecycle/authentication.rs"]
mod authentication;
mod common;
#[path = "relay_and_lifecycle/lifecycle.rs"]
mod lifecycle;
#[path = "relay_and_lifecycle/purge.rs"]
mod purge;

use common::*;

use std::fs;
use std::io::{BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
#[cfg(unix)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

#[cfg(unix)]
use ocx_child::daemon::stop_owned_daemon;
use ocx_child::http_wire::read_response_head;
use ocx_child::platform::{FileLock, process_is_alive};
use ocx_child::relay_auth::compute_child_shutdown_proof;
use ocx_child::state::ChildPaths;
#[cfg(unix)]
use ocx_child::state::{CHILD_STATE_SCHEMA, ChildStateV1};

fn scratch_root(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "ocx-child-{label}-{}-{}",
        std::process::id(),
        ocx_child::platform::random_hex(6).unwrap()
    ))
}

fn fresh_homes(label: &str) -> (PathBuf, PathBuf, PathBuf) {
    let scratch = scratch_root(label);
    let ocx_home = scratch.join("opencodex");
    let codex_home = scratch.join("codex");
    fs::create_dir_all(&ocx_home).unwrap();
    fs::create_dir_all(&codex_home).unwrap();
    (scratch, ocx_home, codex_home)
}

#[test]
fn detached_foreground_serve_refuses_to_start() {
    let scratch = scratch_root("detached");
    fs::create_dir_all(&scratch).unwrap();
    let listen_port = common::unique_link_port();
    let mut child = spawn_child(
        common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
            .args([
                "serve",
                "--foreground",
                "--listen-port",
                &listen_port.to_string(),
            ])
            .env("OPENCODEX_HOME", scratch.join("opencodex"))
            .env("CODEX_HOME", scratch.join("codex"))
            .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
            .stdout(Stdio::null())
            .stderr(Stdio::piped()),
    )
    .unwrap();
    let mut exited = false;
    for _ in 0..100 {
        if child.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !exited {
        child.kill().unwrap();
    }
    let output = child.wait_with_output().unwrap();
    let _ = fs::remove_dir_all(&scratch);
    assert!(exited, "detached foreground server did not refuse startup");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("detached"));
    assert!(TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], listen_port))).is_ok());
}

#[test]
fn direct_foreground_server_revalidates_attachment_after_binding() {
    const MARKER: &str = "OCX_TEST_DIRECT_FOREGROUND_CHILD";
    if let Some(root) = std::env::var_os(MARKER) {
        let port: u16 = common::config::var("OCX_TEST_DIRECT_FOREGROUND_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let root = std::path::PathBuf::from(root);
        let paths = ChildPaths::new(root.join("opencodex"), root.join("codex"));
        assert!(ocx_child::relay::serve_foreground(paths, port).is_err());
        return;
    }
    let scratch = scratch_root("direct");
    fs::create_dir_all(&scratch).unwrap();
    let port = common::unique_link_port();
    let mut child = spawn_child(
        common::process::command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "direct_foreground_server_revalidates_attachment_after_binding",
            ])
            .env(MARKER, &scratch)
            .env("OCX_TEST_DIRECT_FOREGROUND_PORT", port.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let mut exited = false;
    for _ in 0..100 {
        if child.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !exited {
        child.kill().unwrap();
    }
    let status = child.wait().unwrap();
    let _ = fs::remove_dir_all(&scratch);
    assert!(
        exited && status.success(),
        "detached direct server did not refuse startup"
    );
    assert!(TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_ok());
}

#[test]
fn foreground_startup_waits_for_teardown_gate_before_binding() {
    let (scratch, ocx_home, codex_home) = fresh_homes("start-gate");
    let port = common::unique_link_port();
    let raw_token = format!("ocx_data_{}", "a".repeat(40));
    let key_id = "link:rust-test";
    let link_id = "lnk_0123456789abcdef";
    let _home = MockHomeServer::start(&raw_token, key_id, link_id);
    let creds = format!(r#"{{"apiKeyId":"{key_id}","key":"{raw_token}"}}"#);
    let (connect, _, error) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &_home.port.to_string(),
            "--link-id",
            link_id,
        ],
        Some(creds.as_bytes()),
    );
    assert_eq!(connect, 0, "{error}");
    let gate = ocx_child::platform::FileLock::acquire_blocking(
        &ocx_home.join("child").join("daemon-start.lock"),
    )
    .unwrap();
    let mut child = spawn_child(
        common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
            .args(["serve", "--foreground", "--listen-port", &port.to_string()])
            .env("OPENCODEX_HOME", &ocx_home)
            .env("CODEX_HOME", &codex_home)
            .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    thread::sleep(Duration::from_millis(300));
    let bound_before_release = TcpStream::connect(("127.0.0.1", port)).is_ok();
    fs::remove_file(ocx_home.join("child").join("state.json")).unwrap();
    drop(gate);
    let mut exited = false;
    for _ in 0..100 {
        if child.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !exited {
        let _ = child.kill();
    }
    let _ = child.wait();
    let _ = run_bin(&ocx_home, &codex_home, port, &["detach"], None);
    let _ = fs::remove_dir_all(&scratch);
    assert!(
        !bound_before_release,
        "server bound before teardown gate was released"
    );
    assert!(
        exited,
        "server remained running after attachment state was removed"
    );
}

#[test]
fn detach_stops_authenticated_foreground_without_recorded_pid() {
    let (scratch, ocx_home, codex_home) = fresh_homes("foreground");
    let port = common::unique_link_port();
    let raw_token = format!("ocx_data_{}", "a".repeat(40));
    let key_id = "link:rust-test";
    let link_id = "lnk_0123456789abcdef";
    let mut home = MockHomeServer::start(&raw_token, key_id, link_id);
    let creds = format!(r#"{{"apiKeyId":"{key_id}","key":"{raw_token}"}}"#);
    let (connect, _, _) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            link_id,
        ],
        Some(creds.as_bytes()),
    );
    assert_eq!(connect, 0);
    let child = spawn_child(
        common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
            .args(["serve", "--foreground", "--listen-port", &port.to_string()])
            .env("OPENCODEX_HOME", &ocx_home)
            .env("CODEX_HOME", &codex_home)
            .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let mut ready = false;
    for _ in 0..100 {
        if TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).is_ok() {
            ready = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    let child = Arc::new(Mutex::new(child));
    let waiter_child = Arc::clone(&child);
    let waiter = thread::spawn(move || {
        loop {
            if let Some(status) = waiter_child.lock().unwrap().try_wait().unwrap() {
                break status;
            }
            thread::sleep(Duration::from_millis(10));
        }
    });
    let (detach, _, _) = run_bin(&ocx_home, &codex_home, port, &["detach"], None);
    if detach != 0 {
        let _ = child.lock().unwrap().kill();
    }
    let stopped = waiter.join().unwrap().success();
    if detach != 0 {
        let _ = run_bin(&ocx_home, &codex_home, port, &["detach"], None);
    }
    home.shutdown();
    let _ = fs::remove_dir_all(&scratch);
    assert!(ready, "foreground server never became ready");
    assert_eq!(
        detach, 0,
        "authenticated foreground server must be detachable"
    );
    assert!(stopped, "foreground daemon remained running after detach");
}

#[cfg(unix)]
#[test]
fn untrusted_health_pid_never_authorizes_signalling_an_unrelated_process() {
    use std::io::Read;

    let mut unrelated = spawn_child(
        common::process::command("/bin/sleep")
            .arg("60")
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let leaked = Arc::new(AtomicBool::new(false));
    let thread_leaked = Arc::clone(&leaked);
    let sent_after_bad_proof = Arc::new(AtomicBool::new(false));
    let thread_sent_after_bad_proof = Arc::clone(&sent_after_bad_proof);
    let claimed_pid = unrelated.id();
    let server = thread::spawn(move || {
        while !thread_stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    let _ = socket.set_read_timeout(Some(Duration::from_millis(50)));
                    let mut bytes = [0u8; 2048];
                    let count = socket.read(&mut bytes).unwrap_or(0);
                    let request = String::from_utf8_lossy(&bytes[..count]);
                    if request.contains(&"a".repeat(48)) {
                        thread_leaked.store(true, Ordering::SeqCst);
                    }
                    if request.starts_with("GET /healthz ") {
                        let body = format!(
                            r#"{{"service":"opencodex","role":"client","ephemeralChild":true,"pid":{claimed_pid},"port":{port}}}"#
                        );
                        let _ = write!(
                            socket,
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                    } else if request.starts_with("POST ") {
                        let response = format!(
                            "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nx-ocx-child-shutdown-proof: {}\r\nConnection: keep-alive\r\n\r\n",
                            "0".repeat(64),
                        );
                        let _ = socket.write_all(response.as_bytes());
                        let count = socket.read(&mut bytes).unwrap_or(0);
                        if count > 0 {
                            thread_sent_after_bad_proof.store(true, Ordering::SeqCst);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("fixture listener failed: {e}"),
            }
        }
    });
    let state = ChildStateV1 {
        schema: CHILD_STATE_SCHEMA.to_owned(),
        link_id: "lnk_0123456789abcdef".to_owned(),
        api_key_id: "link:t".to_owned(),
        token_fingerprint: "fingerprint".to_owned(),
        tunnel_port: 12345,
        listen_port: port,
        connected_at: String::new(),
        catalog_fingerprint: String::new(),
        catalog_synced_at: String::new(),
        daemon_pid: Some(unrelated.id()),
        daemon_started_at_ms: None,
        shutdown_secret: "a".repeat(48).into(),
        parity_sequence: 0,
        pending_operation: None,
        applied_settings: None,
        daemon_generation: None,
        unknown: Default::default(),
    };

    let result = stop_owned_daemon(&state);
    let survived = unrelated.try_wait().unwrap().is_none();
    stop.store(true, Ordering::SeqCst);
    server.join().unwrap();
    if survived {
        unrelated.kill().unwrap();
    }
    let _ = unrelated.wait();
    assert!(
        result.is_err(),
        "unattested listener must not be treated as stopped"
    );
    assert!(
        survived,
        "an unauthenticated health response authorized a signal"
    );
    assert!(
        !leaked.load(Ordering::SeqCst),
        "untrusted listener received the shutdown secret"
    );
    assert!(
        !sent_after_bad_proof.load(Ordering::SeqCst),
        "caller sent authorization after an invalid listener proof"
    );
}

#[cfg(unix)]
#[test]
fn child_state_debug_redacts_the_shutdown_secret_and_keeps_the_wire_format() {
    let secret = "0123456789abcdef".repeat(3);
    let state = ChildStateV1 {
        schema: CHILD_STATE_SCHEMA.to_owned(),
        link_id: "lnk_0123456789abcdef".to_owned(),
        api_key_id: "link:t".to_owned(),
        token_fingerprint: "fingerprint".to_owned(),
        tunnel_port: 12345,
        listen_port: 10100,
        connected_at: String::new(),
        catalog_fingerprint: String::new(),
        catalog_synced_at: String::new(),
        daemon_pid: None,
        daemon_started_at_ms: None,
        shutdown_secret: secret.clone().into(),
        parity_sequence: 0,
        pending_operation: None,
        applied_settings: None,
        daemon_generation: None,
        unknown: Default::default(),
    };
    let debug = format!("{state:?}");
    assert!(
        !debug.contains(&secret),
        "Debug printed the secret: {debug}"
    );
    let json: serde_json::Value = serde_json::to_value(&state).unwrap();
    assert_eq!(
        json["shutdownSecret"],
        serde_json::Value::String(secret.clone())
    );
    let back: ChildStateV1 = serde_json::from_value(json).unwrap();
    assert_eq!(back, state);
}

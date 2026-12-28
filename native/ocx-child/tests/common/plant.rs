//! A fake user home whose managed plant holds a real ocx-child, attached to a mock Home through it.
#![allow(dead_code)]

use std::fs;
use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::common::{self, MockHomeServer, Scratch, raw_http_exchange};
use ocx_child::platform::random_hex;

pub const LINK_ID: &str = "lnk_0123456789abcdef";
pub const OTHER_LINK_ID: &str = "lnk_fedcba9876543210";

pub struct Fixture {
    pub _scratch: Scratch,
    pub home: PathBuf,
    pub ocx: PathBuf,
    pub codex: PathBuf,
    pub bin_dir: PathBuf,
    pub dest: PathBuf,
    pub port: u16,
    pub mock: MockHomeServer,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = run(&self.dest, self, &["detach"], None);
        self.mock.shutdown();
    }
}

pub fn run(
    exe: &Path,
    fx: &Fixture,
    args: &[&str],
    extra_env: Option<(&str, &str)>,
) -> (i32, String, String) {
    run_in(
        exe, &fx.home, &fx.ocx, &fx.codex, fx.port, args, None, extra_env,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_in(
    exe: &Path,
    home: &Path,
    ocx: &Path,
    codex: &Path,
    port: u16,
    args: &[&str],
    stdin: Option<&[u8]>,
    extra_env: Option<(&str, &str)>,
) -> (i32, String, String) {
    let mut cmd = common::process::command(exe);
    cmd.args(args)
        .env("HOME", home)
        .env("OPENCODEX_HOME", ocx)
        .env("CODEX_HOME", codex)
        .env("OCX_CHILD_LISTEN_PORT", port.to_string())
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((k, v)) = extra_env {
        cmd.env(k, v);
    }
    let mut child = common::spawn_child(&mut cmd).unwrap();
    if let Some(input) = stdin {
        child.stdin.take().unwrap().write_all(input).unwrap();
    }
    let out = child.wait_with_output().unwrap();
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

pub fn built_bytes() -> Vec<u8> {
    fs::read(env!("CARGO_BIN_EXE_ocx-child")).unwrap()
}

/// The same program with trailing bytes: a distinct build identity that still executes.
pub fn variant_bytes(tag: &str) -> Vec<u8> {
    let mut bytes = built_bytes();
    bytes.extend_from_slice(format!("ocx-child-test-variant-{tag}").as_bytes());
    bytes
}

pub fn write_exec(path: &Path, bytes: &[u8]) {
    common::write_executable(path, bytes);
}

/// A fake user HOME with the managed plant holding \`planted\`, attached to a mock Home through it,
/// so the relay serves from the managed binary as it does on a planted machine.
/// The listen port is only proven free when it is picked, so on a busy host another process can bind
/// it before attach checks it or before the detached serve binds it. Only that case, with the port
/// verifiably held by another listener, is retried with a new port and a fresh home; any other
/// attach failure fails the test.
pub fn setup(label: &str, planted: &[u8]) -> Fixture {
    let mut last = String::new();
    for attempt in 0..3 {
        match try_setup(&format!("{label}-{attempt}"), planted) {
            Ok(fixture) => return fixture,
            Err((stderr, port)) if lost_listen_port(&stderr, port) => last = stderr,
            Err((stderr, _)) => panic!("attach through the managed plant failed: {stderr}"),
        }
    }
    panic!("attach through the managed plant kept losing its listen port: {last}");
}

/// True only when attach failed on its listen port and another listener holds that port now. A serve
/// that exited before readiness for any other reason leaves the port free, so it is not retried.
pub fn lost_listen_port(stderr: &str, port: u16) -> bool {
    let port_failure =
        stderr.contains("child_port_busy") || stderr.contains("exited before readiness");
    port_failure && std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_err()
}

pub fn try_setup(label: &str, planted: &[u8]) -> Result<Fixture, (String, u16)> {
    let scratch = Scratch::new(label);
    let home = scratch.0.join("home");
    let ocx = home.join(".opencodex");
    let codex = home.join(".codex");
    let bin_dir = home.join(".cache").join("opencodex").join("bin");
    fs::create_dir_all(&ocx).unwrap();
    fs::create_dir_all(&codex).unwrap();
    fs::create_dir_all(&bin_dir).unwrap();
    for dir in [
        home.join(".cache"),
        home.join(".cache/opencodex"),
        bin_dir.clone(),
    ] {
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let dest = bin_dir.join("ocx-child");
    write_exec(&dest, planted);
    let port = common::unique_link_port();
    let raw_token = format!("ocx_data_{}", "b".repeat(40));
    let key_id = "link:replant-test";
    let mut mock = MockHomeServer::start(&raw_token, key_id, LINK_ID);
    let creds = format!(r#"{{"apiKeyId":"{key_id}","key":"{raw_token}"}}"#);
    let tunnel = mock.port.to_string();
    let listen = port.to_string();
    let (code, _, stderr) = run_in(
        &dest,
        &home,
        &ocx,
        &codex,
        port,
        &[
            "attach",
            "--key-stdin",
            "--tunnel-port",
            &tunnel,
            "--link-id",
            LINK_ID,
            "--listen-port",
            &listen,
        ],
        Some(creds.as_bytes()),
        None,
    );
    if code != 0 {
        mock.shutdown();
        return Err((stderr, port));
    }
    Ok(Fixture {
        _scratch: scratch,
        home,
        ocx,
        codex,
        bin_dir,
        dest,
        port,
        mock,
    })
}

pub fn healthz(port: u16) -> serde_json::Value {
    let raw = raw_http_exchange(
        port,
        &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(raw.starts_with("HTTP/1.1 200"), "healthz: {raw}");
    let body = raw.split("\r\n\r\n").nth(1).unwrap_or("");
    serde_json::from_str(body).unwrap()
}

pub fn stage(fx: &Fixture, bytes: &[u8]) -> PathBuf {
    let staged = fx
        .bin_dir
        .join(format!(".ocx-child.staged-{}", random_hex(6).unwrap()));
    write_exec(&staged, bytes);
    staged
}

pub fn parse_outcome(stdout: &str) -> serde_json::Value {
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .unwrap_or("{}");
    serde_json::from_str(line).unwrap()
}

pub fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".ocx-child.old-") || n.starts_with(".ocx-child.failed-"))
        .collect()
}

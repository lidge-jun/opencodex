//! Process-level tests for the running build identity (version --json, /healthz, status --json)
//! and the lifecycle-locked replant: a staged build replaces the managed planted binary, the relay
//! restarts from it, and the running digest is proven before the old file is removed.
#![cfg(unix)]

mod common;

use std::fs;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use common::{MockHomeServer, Scratch, raw_http_exchange, wait_until};
use ocx_child::platform::{random_hex, sha256_hex};

const LINK_ID: &str = "lnk_0123456789abcdef";
const OTHER_LINK_ID: &str = "lnk_fedcba9876543210";

struct Fixture {
    _scratch: Scratch,
    home: PathBuf,
    ocx: PathBuf,
    codex: PathBuf,
    bin_dir: PathBuf,
    dest: PathBuf,
    port: u16,
    mock: MockHomeServer,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = run(&self.dest, self, &["detach"], None);
        self.mock.shutdown();
    }
}

fn run(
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
fn run_in(
    exe: &Path,
    home: &Path,
    ocx: &Path,
    codex: &Path,
    port: u16,
    args: &[&str],
    stdin: Option<&[u8]>,
    extra_env: Option<(&str, &str)>,
) -> (i32, String, String) {
    let mut cmd = Command::new(exe);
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

fn built_bytes() -> Vec<u8> {
    fs::read(env!("CARGO_BIN_EXE_ocx-child")).unwrap()
}

/// The same program with trailing bytes: a distinct build identity that still executes.
fn variant_bytes(tag: &str) -> Vec<u8> {
    let mut bytes = built_bytes();
    bytes.extend_from_slice(format!("ocx-child-test-variant-{tag}").as_bytes());
    bytes
}

fn write_exec(path: &Path, bytes: &[u8]) {
    common::write_executable(path, bytes);
}

/// A fake user HOME with the managed plant holding \`planted\`, attached to a mock Home through it,
/// so the relay serves from the managed binary as it does on a planted machine.
/// The listen port is only proven free when it is picked, so on a busy host another process can bind
/// it before attach checks it or before the detached serve binds it. Only that case, with the port
/// verifiably held by another listener, is retried with a new port and a fresh home; any other
/// attach failure fails the test.
fn setup(label: &str, planted: &[u8]) -> Fixture {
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
fn lost_listen_port(stderr: &str, port: u16) -> bool {
    let port_failure =
        stderr.contains("child_port_busy") || stderr.contains("exited before readiness");
    port_failure && std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_err()
}

fn try_setup(label: &str, planted: &[u8]) -> Result<Fixture, (String, u16)> {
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

fn healthz(port: u16) -> serde_json::Value {
    let raw = raw_http_exchange(
        port,
        &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(raw.starts_with("HTTP/1.1 200"), "healthz: {raw}");
    let body = raw.split("\r\n\r\n").nth(1).unwrap_or("");
    serde_json::from_str(body).unwrap()
}

fn stage(fx: &Fixture, bytes: &[u8]) -> PathBuf {
    let staged = fx
        .bin_dir
        .join(format!(".ocx-child.staged-{}", random_hex(6).unwrap()));
    write_exec(&staged, bytes);
    staged
}

fn parse_outcome(stdout: &str) -> serde_json::Value {
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .unwrap_or("{}");
    serde_json::from_str(line).unwrap()
}

fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".ocx-child.old-") || n.starts_with(".ocx-child.failed-"))
        .collect()
}

#[test]
fn running_identity_is_reported_by_version_json_healthz_and_status() {
    let bytes = built_bytes();
    let fx = setup("identity", &bytes);
    let expected = sha256_hex(&bytes);

    // --version keeps its one-line protocol answer, which Home inspection parses.
    let (code, out, _) = run(&fx.dest, &fx, &["--version"], None);
    assert_eq!(code, 0);
    assert_eq!(
        out.trim(),
        format!("opencodex {}", ocx_child::OCX_PROTOCOL_COMPAT_VERSION)
    );

    let (code, out, err) = run(&fx.dest, &fx, &["version", "--json"], None);
    assert_eq!(code, 0, "version --json: {err}");
    let v: serde_json::Value = serde_json::from_str(out.trim()).unwrap();
    assert_eq!(v["version"], ocx_child::OCX_PROTOCOL_COMPAT_VERSION);
    assert_eq!(v["buildVersion"], ocx_child::build_identity::BUILD_VERSION);
    assert_eq!(v["binarySha256"], expected);

    let h = healthz(fx.port);
    assert_eq!(
        h["version"],
        ocx_child::OCX_PROTOCOL_COMPAT_VERSION,
        "protocol version stays"
    );
    assert_eq!(h["buildVersion"], ocx_child::build_identity::BUILD_VERSION);
    assert_eq!(h["binarySha256"], expected);
    assert_eq!(h["exeReplaced"], false);
    assert_eq!(h["relayInFlight"], 0);
    assert!(
        h["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "shutdown-if-idle")
    );

    let (code, out, err) = run(&fx.dest, &fx, &["status", "--json"], None);
    assert_eq!(code, 0, "status --json: {err}");
    let s: serde_json::Value = serde_json::from_str(out.trim()).unwrap();
    assert_eq!(
        s["build"]["buildVersion"],
        ocx_child::build_identity::BUILD_VERSION
    );
    assert_eq!(s["build"]["binarySha256"], expected);
    assert_eq!(
        s["proxy"]["buildVersion"],
        ocx_child::build_identity::BUILD_VERSION
    );
    assert_eq!(s["proxy"]["binarySha256"], expected);
    assert_eq!(s["proxy"]["exeReplaced"], false);

    // Replacing the file the relay was launched from is visible on the running relay.
    let moved = fx.bin_dir.join("moved-aside");
    fs::rename(&fx.dest, &moved).unwrap();
    write_exec(&fx.dest, &variant_bytes("identity"));
    let h = healthz(fx.port);
    assert_eq!(
        h["binarySha256"], expected,
        "the running build keeps its own digest"
    );
    assert_eq!(h["exeReplaced"], true);
}

#[test]
fn replant_swaps_restarts_and_proves_the_running_digest() {
    let old = built_bytes();
    let fx = setup("replant-ok", &old);
    let before = healthz(fx.port);
    let new = variant_bytes("ok");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);

    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "replant failed: {out} {err}");
    let o = parse_outcome(&out);
    assert_eq!(o["outcome"], "replanted", "{o}");
    assert_eq!(o["fromSha256"], sha256_hex(&old));
    assert_eq!(o["toSha256"], new_sha);
    assert_eq!(o["buildVersion"], ocx_child::build_identity::BUILD_VERSION);

    assert_eq!(
        fs::read(&fx.dest).unwrap(),
        new,
        "the managed plant holds the new build"
    );
    assert!(!staged.exists(), "the staged file became the plant");
    assert!(
        leftovers(&fx.bin_dir).is_empty(),
        "old build removed: {:?}",
        leftovers(&fx.bin_dir)
    );
    let after = healthz(fx.port);
    assert_eq!(
        after["binarySha256"], new_sha,
        "the relay runs the new build"
    );
    assert_ne!(after["pid"], before["pid"], "the relay restarted");
    assert_eq!(o["pid"], after["pid"]);

    // A second replant of the same build is up to date and leaves the relay alone.
    let staged = stage(&fx, &new);
    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "up-to-date");
    assert_eq!(healthz(fx.port)["pid"], after["pid"]);
}

#[test]
fn replant_refuses_another_link_or_a_mismatched_digest_without_changing_anything() {
    let old = built_bytes();
    let fx = setup("replant-refuse", &old);
    let before = healthz(fx.port);
    let new = variant_bytes("refuse");
    let new_sha = sha256_hex(&new);

    let staged = stage(&fx, &new);
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            OTHER_LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 5, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "child-link-mismatch");

    let wrong = sha256_hex(b"not the staged bytes");
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &wrong,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 4, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "staged-digest-mismatch");

    // A staged build outside the managed directory never replaces anything.
    let outside = fx.home.join("ocx-child-elsewhere");
    write_exec(&outside, &new);
    let (code, out, _) = run(
        &outside,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 3, "{out}");

    assert_eq!(fs::read(&fx.dest).unwrap(), old);
    assert_eq!(healthz(fx.port)["pid"], before["pid"]);
}

#[test]
fn replant_refuses_while_a_relayed_request_is_in_flight_unless_told_to_ignore_activity() {
    let old = built_bytes();
    let fx = setup("replant-busy", &old);
    let before = healthz(fx.port);
    // A model request whose body never finishes keeps one relayed request in flight.
    let mut held = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], fx.port))).unwrap();
    write!(
        held,
        "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{{",
        fx.port
    )
    .unwrap();
    held.flush().unwrap();
    assert!(
        wait_until(Duration::from_secs(5), || healthz(fx.port)["relayInFlight"]
            == 1),
        "request never counted"
    );

    let new = variant_bytes("busy");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 6, "{out}");
    let o = parse_outcome(&out);
    assert_eq!(o["outcome"], "refused");
    assert_eq!(o["reason"], "relay-busy");
    assert_eq!(fs::read(&fx.dest).unwrap(), old, "nothing swapped");
    let still = healthz(fx.port);
    assert_eq!(still["pid"], before["pid"], "the busy relay kept running");
    assert_eq!(still["relayInFlight"], 1);

    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--ignore-activity",
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "replanted");
    assert_eq!(healthz(fx.port)["binarySha256"], new_sha);
    drop(held);
}

#[test]
fn replant_rolls_back_to_the_old_build_when_the_new_one_fails_verification() {
    let old = variant_bytes("old");
    let fx = setup("replant-rollback", &old);
    let new = variant_bytes("new");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);

    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        Some(("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY", "1")),
    );
    assert_eq!(code, 7, "{out} {err}");
    let o = parse_outcome(&out);
    assert_eq!(o["outcome"], "rolled-back", "{o}");
    assert_eq!(
        fs::read(&fx.dest).unwrap(),
        old,
        "the old build is back in place"
    );
    let h = healthz(fx.port);
    assert_eq!(
        h["binarySha256"],
        sha256_hex(&old),
        "the relay runs the old build again"
    );
    assert_eq!(h["exeReplaced"], false);
    assert!(
        leftovers(&fx.bin_dir).is_empty(),
        "{:?}",
        leftovers(&fx.bin_dir)
    );
}

#[test]
fn replant_restarts_a_relay_still_running_an_older_image_of_the_current_plant() {
    let old = built_bytes();
    let fx = setup("replant-stale-relay", &old);
    let new = variant_bytes("stale");
    let new_sha = sha256_hex(&new);
    // The plant already holds the new build, but the relay still runs the old image.
    let tmp = fx.bin_dir.join("incoming");
    write_exec(&tmp, &new);
    fs::rename(&tmp, &fx.dest).unwrap();
    let before = healthz(fx.port);
    assert_eq!(before["exeReplaced"], true);

    let staged = stage(&fx, &new);
    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(
        parse_outcome(&out)["outcome"],
        "restarted",
        "never up-to-date on the plant digest alone"
    );
    let after = healthz(fx.port);
    assert_eq!(after["binarySha256"], new_sha);
    assert_eq!(after["exeReplaced"], false);
    assert_ne!(after["pid"], before["pid"]);
}

#[test]
fn replant_refuses_while_another_relay_runs_from_the_shared_plant() {
    let old = built_bytes();
    let fx = setup("replant-shared", &old);
    // Another home's relay serving from the same plant holds the in-use lock shared.
    let other = ocx_child::platform::FileLock::try_acquire_shared_in_existing_dir(
        &fx.bin_dir.join(ocx_child::platform::PLANT_IN_USE_LOCK),
    )
    .unwrap();
    let new = variant_bytes("shared");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 6, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "plant-in-use");
    assert_eq!(
        fs::read(&fx.dest).unwrap(),
        old,
        "the shared plant was not replaced"
    );
    let h = healthz(fx.port);
    assert_eq!(
        h["binarySha256"],
        sha256_hex(&old),
        "this home's relay runs again, unchanged"
    );
    drop(other);
}

#[test]
fn install_plant_waits_for_the_plant_transaction_lock() {
    let old = built_bytes();
    let fx = setup("install-plant", &old);
    let held = ocx_child::platform::FileLock::acquire_in_existing_dir(
        &fx.bin_dir.join(ocx_child::platform::PLANT_TRANSACTION_LOCK),
        true,
    )
    .unwrap();
    let new = variant_bytes("install");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let mut install = Command::new(&staged);
    install
        .args(["install-plant", "--sha256", &new_sha, "--json"])
        .env("HOME", &fx.home)
        .env("OPENCODEX_HOME", &fx.ocx)
        .env("CODEX_HOME", &fx.codex)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = common::spawn_child(&mut install).unwrap();
    std::thread::sleep(Duration::from_millis(600));
    assert!(
        child.try_wait().unwrap().is_none(),
        "install-plant must wait for a running replant or purge"
    );
    assert_eq!(fs::read(&fx.dest).unwrap(), old);
    drop(held);
    let out = child.wait_with_output().unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(
        parse_outcome(&String::from_utf8_lossy(&out.stdout))["outcome"],
        "installed"
    );
    assert_eq!(fs::read(&fx.dest).unwrap(), new);
}

#[test]
fn a_relay_that_cannot_restart_after_a_refusal_is_reported_down_never_busy() {
    let old = built_bytes();
    let fx = setup("replant-restart-fail", &old);
    let other = ocx_child::platform::FileLock::try_acquire_shared_in_existing_dir(
        &fx.bin_dir.join(ocx_child::platform::PLANT_IN_USE_LOCK),
    )
    .unwrap();
    let new = variant_bytes("restart-fail");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        Some(("OCX_CHILD_TEST_REPLANT_FAIL_RESTART", "1")),
    );
    assert_eq!(code, 1, "{out}");
    let o = parse_outcome(&out);
    assert_eq!(o["outcome"], "failed");
    assert!(
        o["reason"]
            .as_str()
            .unwrap()
            .starts_with("relay-restart-failed"),
        "{o}"
    );
    drop(other);
}

#[test]
fn a_replant_removes_only_the_old_copy_its_own_transaction_recorded() {
    let old = built_bytes();
    let fx = setup("replant-old-copies", &old);
    // An old copy no transaction record names (placed by hand): never this replant's to remove.
    let stale = fx.bin_dir.join(".ocx-child.old-unrecorded");
    write_exec(&stale, &old);
    let new = variant_bytes("copies");
    let new_sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, _, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            OTHER_LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 5);
    assert!(
        stale.exists(),
        "a refused replant never removes a rollback image"
    );
    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &new_sha,
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(
        leftovers(&fx.bin_dir),
        vec![".ocx-child.old-unrecorded".to_owned()],
        "only its own old copy went"
    );
}

#[test]
fn install_plant_creates_a_fresh_plant_under_the_transaction_lock() {
    let scratch = Scratch::new("install-fresh");
    let home = scratch.0.join("home");
    let bin_dir = home.join(".cache").join("opencodex").join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let bytes = variant_bytes("fresh");
    let staged = bin_dir.join(format!(".ocx-child.staged-{}", random_hex(6).unwrap()));
    write_exec(&staged, &bytes);
    let mut install = Command::new(&staged);
    install
        .args(["install-plant", "--sha256", &sha256_hex(&bytes), "--json"])
        .env("HOME", &home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out = common::spawn_child(&mut install)
        .unwrap()
        .wait_with_output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    assert_eq!(fs::read(bin_dir.join("ocx-child")).unwrap(), bytes);
    assert!(!staged.exists());
}

/// The state a replant leaves when it dies between its swap and its proof: the record, the old
/// image kept aside, and the new build in place while the relay still runs the old image.
fn simulate_interrupted_replant(fx: &Fixture, old: &[u8], new: &[u8]) -> PathBuf {
    let kept = fx.bin_dir.join(".ocx-child.old-interrupted");
    write_exec(&kept, old);
    fs::write(
        fx.bin_dir.join(ocx_child::replant::TRANSACTION_RECORD),
        format!(
            "old=.ocx-child.old-interrupted\nfrom={}\nto={}\n",
            sha256_hex(old),
            sha256_hex(new)
        ),
    )
    .unwrap();
    let incoming = fx.bin_dir.join("incoming");
    write_exec(&incoming, new);
    fs::rename(&incoming, &fx.dest).unwrap();
    kept
}

#[test]
fn an_interrupted_replant_is_settled_first_and_rolls_back_to_its_recorded_image() {
    let old = variant_bytes("txn-old");
    let fx = setup("replant-interrupted", &old);
    let new = variant_bytes("txn-new");
    let kept = simulate_interrupted_replant(&fx, &old, &new);
    let record = fx.bin_dir.join(ocx_child::replant::TRANSACTION_RECORD);

    // Nothing else may change the plant until that transaction is settled.
    let other = variant_bytes("txn-other");
    let staged = stage(&fx, &other);
    let (code, out, _) = run(
        &staged,
        &fx,
        &["install-plant", "--sha256", &sha256_hex(&other), "--json"],
        None,
    );
    assert_eq!(code, 6, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "replant-recovery-pending");
    let (code, out, _) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &sha256_hex(&other),
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 6, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "replant-recovery-pending");

    // Retrying the recorded build that cannot prove itself restores the recorded old image.
    let staged = stage(&fx, &new);
    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &sha256_hex(&new),
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        Some(("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY", "1")),
    );
    assert_eq!(code, 7, "{out} {err}");
    assert_eq!(fs::read(&fx.dest).unwrap(), old);
    assert!(!kept.exists() && !record.exists());
    assert_eq!(healthz(fx.port)["binarySha256"], sha256_hex(&old));

    // The same interruption retried with a build that proves itself completes and cleans up.
    let kept = simulate_interrupted_replant(&fx, &old, &new);
    let staged = stage(&fx, &new);
    let (code, out, err) = run(
        &staged,
        &fx,
        &[
            "replant",
            "--sha256",
            &sha256_hex(&new),
            "--expect-link",
            LINK_ID,
            "--json",
        ],
        None,
    );
    assert_eq!(code, 0, "{out} {err}");
    assert!(!kept.exists() && !record.exists());
    assert_eq!(healthz(fx.port)["binarySha256"], sha256_hex(&new));
}

/// The replant tests write fresh executables and run them from several test threads at once. A fork
/// on one thread used to inherit another thread's still-open write descriptor, so executing the newly
/// written file failed with ETXTBSY ("Text file busy"). Writes and spawns now exclude each other.
#[test]
fn executables_written_and_run_from_parallel_threads_are_never_busy() {
    let scratch = Scratch::new("exec-busy");
    let mut bytes = fs::read("/bin/true").unwrap();
    // A multi-megabyte image, like the real builds, keeps each write open long enough to race.
    bytes.resize(bytes.len() + 4 * 1024 * 1024, 0);
    let workers: Vec<_> = (0..8)
        .map(|worker| {
            let dir = scratch.0.clone();
            let bytes = bytes.clone();
            std::thread::spawn(move || {
                for round in 0..24 {
                    let exe = dir.join(format!("busy-{worker}-{round}"));
                    common::write_executable(&exe, &bytes);
                    let mut cmd = Command::new(&exe);
                    cmd.stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    let status = common::spawn_child(&mut cmd)
                        .unwrap_or_else(|e| panic!("worker {worker} round {round}: {e}"))
                        .wait()
                        .unwrap();
                    assert!(status.success());
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
}

/// Parallel tests used to be handed the same loopback listen port, because a picked port is only
/// checked free and then released; the later detached serve then exited before readiness.
#[test]
fn listen_ports_handed_to_parallel_tests_are_never_reused() {
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                (0..32)
                    .map(|_| common::unique_link_port())
                    .collect::<Vec<u16>>()
            })
        })
        .collect();
    let ports: Vec<u16> = workers
        .into_iter()
        .flat_map(|worker| worker.join().unwrap())
        .collect();
    let distinct: std::collections::BTreeSet<u16> = ports.iter().copied().collect();
    assert_eq!(
        distinct.len(),
        ports.len(),
        "a listen port was handed out twice"
    );
}

/// The fixture retries an attach only when another listener verifiably holds its port.
#[test]
fn only_a_listen_port_held_by_another_listener_is_retried() {
    let port = common::unique_link_port();
    let exited = "ocx-child serve exited before readiness: exit status: 1";
    let busy = "ocx-child-conflict:child_port_busy: attach refused: 127.0.0.1 is already in use";
    assert!(
        !lost_listen_port(exited, port),
        "a serve that died with its port free is a real failure"
    );
    let held = std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
    assert!(lost_listen_port(exited, port));
    assert!(lost_listen_port(busy, port));
    assert!(!lost_listen_port("invalid credential encoding", port));
    drop(held);
}

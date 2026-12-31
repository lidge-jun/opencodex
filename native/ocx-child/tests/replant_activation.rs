//! The moment a replant activates a build: idleness is decided again there, a locked plant leaves
//! the Child on the build it had, and a lost answer or an unreadable record changes nothing.
#![cfg(unix)]

mod common;
#[path = "common/plant.rs"]
mod plant;

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::JoinHandle;
use std::time::Duration;

use common::{Barrier, wait_until};
use ocx_child::platform::sha256_hex;
use ocx_child::replant::TRANSACTION_RECORD;
use plant::*;

const LOCKED: &str = "OCX_CHILD_TEST_REPLANT_LOCKED_PLANT";

fn replant_args(sha: &str) -> [&str; 6] {
    [
        "replant",
        "--sha256",
        sha,
        "--expect-link",
        LINK_ID,
        "--json",
    ]
}

fn replant_command(fx: &Fixture, staged: &Path, args: &[&str]) -> Command {
    let mut cmd = common::process::command(staged);
    cmd.args(args)
        .env("HOME", &fx.home)
        .env("OPENCODEX_HOME", &fx.ocx)
        .env("CODEX_HOME", &fx.codex)
        .env("OCX_CHILD_LISTEN_PORT", fx.port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

/// A turn whose body never finishes stays in flight until the socket is dropped.
fn hold_turn(port: u16) -> TcpStream {
    let mut held = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
    write!(
        held,
        "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{{"
    )
    .unwrap();
    held.flush().unwrap();
    assert!(
        wait_until(Duration::from_secs(5), || healthz(port)["relayInFlight"]
            == 1),
        "the turn never counted"
    );
    held
}

fn serving(port: u16) -> bool {
    ocx_child::daemon::probe_local_healthz(port, Duration::from_millis(300)).is_some()
}

fn records(fx: &Fixture) -> (Vec<u8>, Vec<u8>) {
    let child = fx.ocx.join("child");
    (
        fs::read(child.join("state.json")).unwrap(),
        fs::read(child.join("codex-journal.json")).unwrap(),
    )
}

/// A relay started by hand. Its exit is collected at once, so it never lingers as a zombie that
/// still counts as running.
struct ByHand {
    pid: u32,
    exited: JoinHandle<()>,
}

/// Stop a replant after it stopped the relay, start one by hand the way an operator can (it takes
/// no lifecycle lock), and let the replant go on once `during` has run.
fn replant_past_a_relay_started_by_hand<T>(
    fx: &Fixture,
    staged: &Path,
    args: &[&str],
    during: impl FnOnce() -> T,
) -> (i32, serde_json::Value, ByHand, T) {
    let cmd = replant_command(fx, staged, args);
    paused_replant(fx, cmd, "replant-before-activation", || {
        let by_hand = serve_by_hand(fx);
        (by_hand, during())
    })
}

/// Run a replant and hold it at `point`, where this home has no relay, while `during` runs.
fn paused_replant<T, R>(
    fx: &Fixture,
    mut cmd: Command,
    point: &str,
    during: impl FnOnce() -> (T, R),
) -> (i32, serde_json::Value, T, R) {
    let barrier = Barrier::new(&fx.home, "activation");
    barrier.apply(&mut cmd, point);
    let replant = common::spawn_child(&mut cmd).unwrap();
    assert!(
        barrier.wait_reached(point, Duration::from_secs(20)),
        "replant never reached {point}"
    );
    assert!(!serving(fx.port), "the relay was not stopped");
    let (first, second) = during();
    barrier.release(point);
    let out = replant.wait_with_output().unwrap();
    (
        out.status.code().unwrap_or(-1),
        parse_outcome(&String::from_utf8_lossy(&out.stdout)),
        first,
        second,
    )
}

fn serve_by_hand(fx: &Fixture) -> ByHand {
    let mut serve = common::child_command(&fx.ocx, &fx.codex, fx.port, &["serve", "--foreground"]);
    serve
        .env("HOME", &fx.home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = common::spawn_child(&mut serve).unwrap();
    let by_hand = ByHand {
        pid: child.id(),
        exited: std::thread::spawn(move || drop(child.wait())),
    };
    assert!(
        wait_until(Duration::from_secs(10), || serving(fx.port)),
        "the relay started by hand never served"
    );
    by_hand
}

fn assert_plant_untouched(fx: &Fixture, staged: &Path, old: &[u8]) {
    assert_eq!(fs::read(&fx.dest).unwrap(), old, "the plant was swapped");
    assert!(staged.exists(), "the staged build was used up");
    assert!(leftovers(&fx.bin_dir).is_empty());
    assert!(!fx.bin_dir.join(TRANSACTION_RECORD).exists());
}

#[test]
fn a_turn_that_begins_before_the_swap_blocks_it() {
    let old = built_bytes();
    let fx = setup("activation-turn", &old);
    let new = variant_bytes("activation-turn");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, o, by_hand, held) =
        replant_past_a_relay_started_by_hand(&fx, &staged, &replant_args(&sha), || {
            hold_turn(fx.port)
        });

    assert_eq!(code, 6, "{o}");
    assert_eq!(o["outcome"], "refused", "{o}");
    assert_eq!(o["reason"], "relay-busy", "{o}");
    assert_plant_untouched(&fx, &staged, &old);
    // The turn is still running on the relay that took it.
    let h = healthz(fx.port);
    assert_eq!(h["pid"], by_hand.pid);
    assert_eq!(h["relayInFlight"], 1);
    drop(held);
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    by_hand.exited.join().unwrap();
}

#[test]
fn an_idle_relay_this_replant_did_not_stop_blocks_the_swap_until_the_operator_overrides_it() {
    let old = built_bytes();
    let fx = setup("activation-idle", &old);
    let new = variant_bytes("activation-idle");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, o, by_hand, ()) =
        replant_past_a_relay_started_by_hand(&fx, &staged, &replant_args(&sha), || ());
    assert_eq!(code, 6, "{o}");
    assert_eq!(o["reason"], "activity-unknown", "{o}");
    assert_plant_untouched(&fx, &staged, &old);
    assert_eq!(healthz(fx.port)["pid"], by_hand.pid);
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    by_hand.exited.join().unwrap();

    let mut args = replant_args(&sha).to_vec();
    args.push("--ignore-activity");
    fs::remove_dir_all(fx.home.join("barrier-activation")).unwrap();
    let (code, o, by_hand, ()) = replant_past_a_relay_started_by_hand(&fx, &staged, &args, || ());
    assert_eq!(code, 0, "{o}");
    assert_eq!(o["outcome"], "replanted", "{o}");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
    by_hand.exited.join().unwrap();
}

/// An agent that answers the handshake and then thinks until its marker file appears.
fn slow_agent(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let agent = dir.join("slow-agy");
    let (prompted, go) = (dir.join("prompted"), dir.join("go"));
    let script = r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
[ "$1" = "acp" ] || exit 1
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1","configOptions":[{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{"value":"gemini-3.8-flash","name":"g"}]}]}}\n' "$id" ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{"value":"gemini-3.8-flash","name":"g"}]}]}}\n' "$id" ;;
    *'"method":"session/prompt"'*)
      : > "@PROMPTED@"
      while [ ! -e "@GO@" ]; do sleep 0.05; done
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"answered-locally"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}}\n' "$id"
      exit 0 ;;
  esac
done
"#
    .replace("@PROMPTED@", prompted.to_str().unwrap())
    .replace("@GO@", go.to_str().unwrap());
    write_exec(&agent, script.as_bytes());
    (agent, prompted, go)
}

#[test]
fn a_local_acp_turn_during_a_home_outage_blocks_the_replant() {
    let old = built_bytes();
    let mut fx = setup("activation-acp", &old);
    let (agent, prompted, go) = slow_agent(&fx.home);
    // Restart the relay with the local fallback on, then take the Home away.
    let mut restart = replant_command(&fx, &fx.dest, &["restart"]);
    restart
        .env("OCX_CHILD_ACP_LOCAL_FALLBACK", "1")
        .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
        .env("OCX_CHILD_ACP_BINARY", &agent)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    assert!(
        common::spawn_child(&mut restart)
            .unwrap()
            .wait()
            .unwrap()
            .success()
    );
    fx.mock.shutdown();

    let port = fx.port;
    let turn = std::thread::spawn(move || {
        let body = br#"{"model":"antigravity-acp/gemini-3.8-flash","input":"hi"}"#;
        let mut s = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        write!(
            s,
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .unwrap();
        s.write_all(body).unwrap();
        let mut answer = String::new();
        let _ = s.read_to_string(&mut answer);
        answer
    });
    assert!(
        wait_until(Duration::from_secs(15), || prompted.exists()),
        "the turn never reached the local agent"
    );

    let new = variant_bytes("activation-acp");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let before = healthz(fx.port);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    let after = healthz(fx.port);
    fs::write(&go, b"").unwrap();
    let answer = turn.join().unwrap();

    assert_eq!(code, 6, "{out} {err}");
    assert_eq!(parse_outcome(&out)["reason"], "relay-busy", "{out}");
    assert_plant_untouched(&fx, &staged, &old);
    assert_eq!(after["pid"], before["pid"]);
    assert!(answer.contains("answered-locally"), "{answer}");
}

#[test]
fn a_replant_whose_answer_is_lost_settles_and_the_next_one_reports_it() {
    let fx = setup("activation-lost", &built_bytes());
    let new = variant_bytes("activation-lost");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let mut cmd = replant_command(&fx, &staged, &replant_args(&sha));
    let mut child = common::spawn_child(&mut cmd).unwrap();
    // The SSH session is gone: nobody reads what the Child says from here on.
    drop(child.stdout.take());
    drop(child.stderr.take());
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(0), "a lost answer changed the outcome");
    assert_eq!(fs::read(&fx.dest).unwrap(), new);
    assert!(!fx.bin_dir.join(TRANSACTION_RECORD).exists());
    assert!(leftovers(&fx.bin_dir).is_empty());
    let running = healthz(fx.port);
    assert_eq!(running["binarySha256"], sha);

    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "up-to-date");
    assert_eq!(healthz(fx.port)["pid"], running["pid"]);
}

#[test]
fn a_plant_locked_at_the_swap_leaves_the_child_on_its_old_build() {
    let old = built_bytes();
    let fx = setup("activation-locked", &old);
    let new = variant_bytes("activation-locked");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let saved = records(&fx).1;
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), Some((LOCKED, "swap")));
    assert_eq!(code, 1, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "failed", "{out}");
    assert_plant_untouched(&fx, &staged, &old);
    assert_eq!(records(&fx).1, saved);
    assert_eq!(healthz(fx.port)["binarySha256"], sha256_hex(&old));

    // Once the lock is gone the same staged build goes in.
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
}

#[test]
fn a_plant_locked_at_the_rollback_keeps_the_old_build_until_a_retry_settles_it() {
    let old = variant_bytes("rollback-locked-old");
    let fx = setup("activation-rollback", &old);
    let new = variant_bytes("rollback-locked-new");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let mut cmd = replant_command(&fx, &staged, &replant_args(&sha));
    cmd.env(LOCKED, "rollback")
        .env("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY", "1");
    let out = common::output_child(&mut cmd).unwrap();
    let o = parse_outcome(&String::from_utf8_lossy(&out.stdout));
    assert_eq!(out.status.code(), Some(1), "{o}");
    assert!(
        o["reason"].as_str().unwrap().starts_with("rollback-failed"),
        "{o}"
    );
    let kept = leftovers(&fx.bin_dir);
    assert_eq!(kept.len(), 1, "the old build is the only way back");
    assert_eq!(fs::read(fx.bin_dir.join(&kept[0])).unwrap(), old);
    assert!(fx.bin_dir.join(TRANSACTION_RECORD).exists());

    // The Child still has a relay, on the build that is in place.
    assert_eq!(healthz(fx.port)["binarySha256"], sha);

    // The next replant settles that transaction: the running relay proves the build after all.
    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "up-to-date");
    assert!(leftovers(&fx.bin_dir).is_empty());
    assert!(!fx.bin_dir.join(TRANSACTION_RECORD).exists());
}

/// A replant whose new build fails its proof, so that it goes back.
fn failing_replant(fx: &Fixture, staged: &Path, sha: &str) -> Command {
    let mut cmd = replant_command(fx, staged, &replant_args(sha));
    cmd.env("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY", "1");
    cmd
}

#[test]
fn a_relay_started_by_hand_before_the_rollback_keeps_the_new_build_in_place() {
    let old = variant_bytes("hand-old");
    let fx = setup("rollback-hand", &old);
    let new = variant_bytes("hand-new");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let cmd = failing_replant(&fx, &staged, &sha);
    let (code, o, by_hand, held) = paused_replant(&fx, cmd, "replant-before-rollback", || {
        (serve_by_hand(&fx), hold_turn(fx.port))
    });
    assert_eq!(code, 6, "{o}");
    assert_eq!(o["reason"], "activity-unknown", "{o}");
    assert_eq!(fs::read(&fx.dest).unwrap(), new, "went back mid-turn");
    assert_eq!(healthz(fx.port)["pid"], by_hand.pid);
    assert_eq!(healthz(fx.port)["relayInFlight"], 1);
    assert_eq!(leftovers(&fx.bin_dir).len(), 1);
    assert!(fx.bin_dir.join(TRANSACTION_RECORD).exists());
    drop(held);
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    by_hand.exited.join().unwrap();
}

#[test]
fn a_port_taken_before_the_rollback_is_reported_as_no_relay() {
    let fx = setup("rollback-port", &variant_bytes("port-old"));
    let new = variant_bytes("port-new");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let cmd = failing_replant(&fx, &staged, &sha);
    let (code, o, taken, ()) = paused_replant(&fx, cmd, "replant-before-rollback", || {
        let port = SocketAddr::from(([127, 0, 0, 1], fx.port));
        (std::net::TcpListener::bind(port).unwrap(), ())
    });
    assert_eq!(code, 1, "{o}");
    let reason = o["reason"].as_str().unwrap();
    assert!(reason.starts_with("relay-restart-failed"), "{o}");
    assert!(fx.bin_dir.join(TRANSACTION_RECORD).exists());
    drop(taken);
    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
}

#[test]
fn a_restart_of_the_same_build_that_fails_says_the_relay_is_down() {
    let build = built_bytes();
    let fx = setup("restart-down", &build);
    let sha = sha256_hex(&build);
    // The plant already holds this build but no relay runs, so there is only a restart to do.
    let pid = healthz(fx.port)["pid"].to_string();
    assert!(
        common::process::command("kill")
            .arg(&pid)
            .status()
            .unwrap()
            .success()
    );
    assert!(wait_until(Duration::from_secs(5), || !serving(fx.port)));
    let staged = stage(&fx, &build);
    let fail = Some(("OCX_CHILD_TEST_REPLANT_FAIL_RESTART", "1"));
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), fail);
    assert_eq!(code, 1, "{out} {err}");
    let o = parse_outcome(&out);
    let reason = o["reason"].as_str().unwrap();
    assert!(reason.starts_with("relay-restart-failed"), "{o}");
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "restarted");
}

#[test]
fn a_relay_that_stops_without_its_answer_arriving_counts_as_stopped() {
    let fx = setup("lost-shutdown", &built_bytes());
    let mut restart = replant_command(&fx, &fx.dest, &["restart"]);
    restart
        .env("OCX_CHILD_TEST_LOSE_SHUTDOWN_REPLY", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut restart = common::spawn_child(&mut restart).unwrap();
    assert!(restart.wait().unwrap().success());
    let new = variant_bytes("lost-shutdown");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
}

#[test]
fn a_stop_that_fails_with_no_relay_left_says_so() {
    let old = built_bytes();
    let fx = setup("stop-down", &old);
    let pid = healthz(fx.port)["pid"].to_string();
    assert!(
        common::process::command("kill")
            .arg(&pid)
            .status()
            .unwrap()
            .success()
    );
    assert!(wait_until(Duration::from_secs(5), || !serving(fx.port)));
    // Something else holds the port, so neither a stop nor a restart can be confirmed.
    let port = SocketAddr::from(([127, 0, 0, 1], fx.port));
    let taken = std::net::TcpListener::bind(port).unwrap();
    let new = variant_bytes("stop-down");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let mut args = replant_args(&sha).to_vec();
    args.push("--ignore-activity");
    let (code, out, err) = run(&staged, &fx, &args, None);
    drop(taken);
    assert_eq!(code, 1, "{out} {err}");
    let o = parse_outcome(&out);
    let reason = o["reason"].as_str().unwrap();
    assert!(reason.starts_with("relay-restart-failed"), "{o}");
    assert_plant_untouched(&fx, &staged, &old);
}

#[test]
fn a_locked_rollback_that_cannot_restart_either_says_the_relay_is_down() {
    let fx = setup("activation-down", &variant_bytes("down-old"));
    let new = variant_bytes("down-new");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let mut cmd = replant_command(&fx, &staged, &replant_args(&sha));
    cmd.env(LOCKED, "rollback")
        .env("OCX_CHILD_TEST_REPLANT_FAIL_RESTART", "1");
    let out = common::output_child(&mut cmd).unwrap();
    let o = parse_outcome(&String::from_utf8_lossy(&out.stdout));
    assert_eq!(out.status.code(), Some(1), "{o}");
    let reason = o["reason"].as_str().unwrap();
    assert!(reason.starts_with("rollback-relay-down"), "{o}");
    assert!(!serving(fx.port));
    // The advice the Home gives works: the next replant settles it.
    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
}

#[test]
fn a_build_that_cannot_read_the_childs_records_never_stops_its_relay() {
    let old = built_bytes();
    let fx = setup("activation-records", &old);
    let new = variant_bytes("activation-records");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let before = healthz(fx.port);
    let child = fx.ocx.join("child");
    for (file, reason) in [
        ("state.json", "child-state-unreadable"),
        ("codex-journal.json", "child-journal-unreadable"),
    ] {
        let path = child.join(file);
        let good = fs::read(&path).unwrap();
        let text = String::from_utf8(good.clone()).unwrap();
        for bad in [text.replacen("/1\"", "/2\"", 1), "{not json".to_owned()] {
            fs::write(&path, &bad).unwrap();
            let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
            assert_eq!(code, 8, "{file}: {out} {err}");
            let o = parse_outcome(&out);
            assert_eq!(o["outcome"], "refused", "{o}");
            assert_eq!(o["reason"], reason, "{o}");
            assert_eq!(
                fs::read_to_string(&path).unwrap(),
                bad,
                "{file} was changed"
            );
            assert_plant_untouched(&fx, &staged, &old);
            assert_eq!(healthz(fx.port)["pid"], before["pid"], "{file}");
        }
        fs::write(&path, good).unwrap();
    }
}

/// The real downgrade: this build is planted and running, and the Home sends the v2.100.38 build.
/// OCX_CHILD_N1_BIN names that build: `cargo build --locked` of native/ocx-child at the tag, with
/// OCX_CHILD_BUILD_VERSION=2.100.38.
#[test]
#[ignore = "needs OCX_CHILD_N1_BIN, an ocx-child built from v2.100.38"]
fn the_v2_100_38_build_replants_itself_over_this_one() {
    let n1 = fs::read(std::env::var_os("OCX_CHILD_N1_BIN").expect("OCX_CHILD_N1_BIN")).unwrap();
    let fx = setup("activation-n1", &built_bytes());
    let (code, _, err) = run(&fx.dest, &fx, &["sync"], None);
    assert_eq!(code, 0, "{err}");
    let sha = sha256_hex(&n1);
    let staged = stage(&fx, &n1);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "replanted");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
    // It keeps working on those records, and this build takes over again.
    let (code, _, err) = run(&fx.dest, &fx, &["sync"], None);
    assert_eq!(code, 0, "{err}");
    let back = built_bytes();
    let staged = stage(&fx, &back);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha256_hex(&back)), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(healthz(fx.port)["binarySha256"], sha256_hex(&back));
}

/// The installed plant puts an older staged build in place, because that build would not ask again.
fn swapped_by_the_plant<'a>(sha: &'a str, staged: &'a Path) -> Vec<&'a str> {
    let mut args = replant_args(sha).to_vec();
    args.extend(["--staged", staged.file_name().unwrap().to_str().unwrap()]);
    args
}

#[test]
fn only_the_installed_plant_swaps_a_named_build() {
    let old = built_bytes();
    let fx = setup("named-staged", &old);
    assert_eq!(
        run(&fx.dest, &fx, &["replant", "--supports-staged"], None).0,
        0
    );
    let new = variant_bytes("named-staged");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let args = swapped_by_the_plant(&sha, &staged);
    // The staged build itself, a name outside the managed directory and another digest are refused.
    let (code, out, _) = run(&staged, &fx, &args, None);
    assert_eq!(code, 3, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "not-the-managed-plant");
    for name in ["../.ocx-child.staged-1", "ocx-child", ".ocx-child.staged-"] {
        let mut args = replant_args(&sha).to_vec();
        args.extend(["--staged", name]);
        let (code, out, _) = run(&fx.dest, &fx, &args, None);
        assert_eq!(code, 3, "{name}: {out}");
    }
    let other = sha256_hex(b"other");
    let (code, out, _) = run(&fx.dest, &fx, &swapped_by_the_plant(&other, &staged), None);
    assert_eq!(code, 4, "{out}");
    assert_plant_untouched(&fx, &staged, &old);
    let (code, out, err) = run(&fx.dest, &fx, &args, None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "replanted");
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
}

#[test]
fn a_replant_record_that_cannot_be_read_is_kept_and_stops_every_swap() {
    let old = built_bytes();
    let fx = setup("record-damaged", &old);
    let new = variant_bytes("record-damaged");
    let sha = sha256_hex(&new);
    let record = fx.bin_dir.join(TRANSACTION_RECORD);
    let kept = fx.bin_dir.join(".ocx-child.old-kept");
    write_exec(&kept, b"the build to go back to");
    let whole = format!("old=.ocx-child.old-kept\nfrom={sha}\nto={sha}\n");
    let relay = healthz(fx.port)["pid"].clone();
    let refused = |label: &str| {
        let staged = stage(&fx, &new);
        for args in [
            &replant_args(&sha)[..],
            &["install-plant", "--sha256", &sha, "--json"],
        ] {
            let (code, out, err) = run(&staged, &fx, args, None);
            assert_eq!(code, 8, "{label}: {out} {err}");
            assert_eq!(parse_outcome(&out)["reason"], "replant-record-unreadable");
            assert!(err.contains("it was kept"), "{err}");
        }
        assert_eq!(fs::read(&fx.dest).unwrap(), old);
        assert_eq!(fs::read(&kept).unwrap(), b"the build to go back to");
        assert_eq!(healthz(fx.port)["pid"], relay, "{label} stopped the relay");
        fs::remove_file(staged).unwrap();
    };
    let oversized = format!("{whole}{}", " ".repeat(4096));
    for damaged in [
        "",
        "not a record",
        &whole[..whole.len() - 8],
        &whole.replace("old=.ocx-child.old-", "old=../"),
        &oversized,
    ] {
        fs::write(&record, damaged).unwrap();
        refused(damaged);
        assert_eq!(fs::read(&record).unwrap(), damaged.as_bytes());
    }
    fs::write(&record, b"\xff\xfe").unwrap();
    refused("not text");
    fs::remove_file(&record).unwrap();
    fs::create_dir(&record).unwrap();
    refused("a directory");
    fs::remove_dir(&record).unwrap();

    // The record is whole but what it names is not a build.
    fs::write(&record, whole.replace("old-kept", "old-folder")).unwrap();
    fs::create_dir(fx.bin_dir.join(".ocx-child.old-folder")).unwrap();
    let staged = stage(&fx, &new);
    let (code, out, _) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 8, "{out}");
    assert!(record.exists());

    // The build it names is gone and nothing proves the one in place.
    for to in [sha.clone(), sha256_hex(&old)] {
        let gone = format!("old=.ocx-child.old-gone\nfrom={sha}\nto={to}\n");
        fs::write(&record, &gone).unwrap();
        let proven = to == sha256_hex(&old);
        let mut serve = fs::read(&fx.dest).unwrap();
        if proven {
            // The relay runs another image than the plant, as after a crash before its restart.
            let copy = fx.bin_dir.join("copy");
            write_exec(&copy, &serve);
            fs::rename(&copy, &fx.dest).unwrap();
            serve = fs::read(&fx.dest).unwrap();
        }
        let (code, out, _) = run(&staged, &fx, &replant_args(&sha), None);
        assert_eq!(code, 8, "{out}");
        assert_eq!(fs::read_to_string(&record).unwrap(), gone);
        assert_eq!(fs::read(&fx.dest).unwrap(), serve);
    }
    // Once the relay proves the build in place, that swap is over and the next one goes on.
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    let args = replant_args(&sha);
    let (code, out, err) = run(&staged, &fx, &args, Some((LOCKED, "swap")));
    assert_eq!(code, 1, "{out} {err}");
    assert!(!record.exists());
    fs::write(&record, "damaged").unwrap();

    // With the record moved away, as the Home says, the same build goes in.
    fs::remove_file(&record).unwrap();
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
}

/// The way back to v2.100.38, whose own replant stops the relay and swaps without asking again.
#[test]
#[ignore = "needs OCX_CHILD_N1_BIN, an ocx-child built from v2.100.38"]
fn going_back_to_v2_100_38_asks_again_before_the_swap() {
    let n1 = fs::read(std::env::var_os("OCX_CHILD_N1_BIN").expect("OCX_CHILD_N1_BIN")).unwrap();
    let old = built_bytes();
    let fx = setup("back-turn", &old);
    let sha = sha256_hex(&n1);
    let staged = stage(&fx, &n1);
    // What the Home's script asks: v2.100.38 cannot, the installed build can.
    let probe = ["replant", "--supports-staged"];
    assert_eq!(run(&staged, &fx, &probe, None).0, 2);
    assert_eq!(run(&fx.dest, &fx, &probe, None).0, 0);
    let args = swapped_by_the_plant(&sha, &staged);

    let cmd = replant_command(&fx, &fx.dest, &args);
    let (code, o, by_hand, held) = paused_replant(&fx, cmd, "replant-before-activation", || {
        (serve_by_hand(&fx), hold_turn(fx.port))
    });
    assert_eq!(code, 6, "{o}");
    assert_eq!(o["reason"], "relay-busy", "{o}");
    assert_plant_untouched(&fx, &staged, &old);
    assert_eq!(healthz(fx.port)["pid"], by_hand.pid);
    assert_eq!(healthz(fx.port)["relayInFlight"], 1);
    drop(held);
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    by_hand.exited.join().unwrap();

    // Idle, it goes back, and the answer names the build that runs, not the one that swapped it.
    let (code, out, err) = run(&fx.dest, &fx, &args, None);
    assert_eq!(code, 0, "{out} {err}");
    let running = healthz(fx.port);
    assert_eq!(running["binarySha256"], sha);
    assert_eq!(parse_outcome(&out)["buildVersion"], running["buildVersion"]);
    // What the Home's check reads later (src/link/child-running-version.ts).
    let status = |fx: &Fixture| -> serde_json::Value {
        serde_json::from_str(&run(&fx.dest, fx, &["status", "--json"], None).1).unwrap()
    };
    let asked = status(&fx);
    assert_eq!(asked["proxy"]["running"], true);
    assert_eq!(asked["proxy"]["buildVersion"], running["buildVersion"]);
    assert_eq!(asked["proxy"]["exeReplaced"], false);
    assert_eq!(asked["proxy"]["binarySha256"], sha);
    assert_eq!(asked["build"]["binarySha256"], sha);
    assert_eq!(asked["proxy"]["pid"], running["pid"]);
    assert!(asked["runtimeStartedAt"].is_u64());
    assert_eq!(asked["connection"]["link"]["linkId"], LINK_ID);
    // Another home of this user put another build there: this relay's version no longer counts.
    let shared = fx.bin_dir.join("shared");
    write_exec(&shared, &old);
    fs::rename(&shared, &fx.dest).unwrap();
    assert_eq!(status(&fx)["proxy"]["exeReplaced"], true);
    assert_ne!(
        running["buildVersion"],
        ocx_child::build_identity::BUILD_VERSION,
        "build OCX_CHILD_N1_BIN with OCX_CHILD_BUILD_VERSION=2.100.38"
    );

    // A record v2.100.38 cannot read sends the Child back to the build that can, unchanged.
    let fx = setup("back-refused", &old);
    let state = fx.ocx.join("child").join("state.json");
    let mut newer: serde_json::Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    newer["fromANewerBuild"] = serde_json::json!({"kept": true});
    fs::write(&state, serde_json::to_vec(&newer).unwrap()).unwrap();
    let staged = stage(&fx, &n1);
    let (code, out, err) = run(&fx.dest, &fx, &swapped_by_the_plant(&sha, &staged), None);
    assert_eq!(code, 7, "{out} {err}");
    assert_eq!(fs::read(&fx.dest).unwrap(), old);
    assert_eq!(healthz(fx.port)["binarySha256"], sha256_hex(&old));
    let after: serde_json::Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    assert_eq!(after["fromANewerBuild"], newer["fromANewerBuild"]);
}

/// A crash after the older build went in: it cannot read the state, and its relay never started.
#[test]
#[ignore = "needs OCX_CHILD_N1_BIN, an ocx-child built from v2.100.38"]
fn a_swap_to_v2_100_38_that_was_cut_off_is_finished_by_a_build_that_reads_the_state() {
    let n1 = fs::read(std::env::var_os("OCX_CHILD_N1_BIN").expect("OCX_CHILD_N1_BIN")).unwrap();
    let old = built_bytes();
    // The build that was there before, and one the Child never had.
    for (label, next) in [("same", old.clone()), ("other", variant_bytes("after-cut"))] {
        let fx = setup(&format!("back-cut-{label}"), &old);
        let state = fx.ocx.join("child").join("state.json");
        let mut newer: serde_json::Value =
            serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
        newer["fromANewerBuild"] = serde_json::json!(1);
        fs::write(&state, serde_json::to_vec(&newer).unwrap()).unwrap();
        let pid = healthz(fx.port)["pid"].to_string();
        assert!(
            common::process::command("kill")
                .arg(&pid)
                .status()
                .unwrap()
                .success()
        );
        assert!(wait_until(Duration::from_secs(5), || !serving(fx.port)));
        let kept = fx.bin_dir.join(".ocx-child.old-cut");
        write_exec(&kept, &old);
        let in_place = stage(&fx, &n1);
        fs::rename(in_place, &fx.dest).unwrap();
        let record = fx.bin_dir.join(TRANSACTION_RECORD);
        fs::write(
            &record,
            format!(
                "old=.ocx-child.old-cut\nfrom={}\nto={}\n",
                sha256_hex(&old),
                sha256_hex(&n1)
            ),
        )
        .unwrap();

        // A locked plant keeps the only build to go back to.
        let sha = sha256_hex(&next);
        let mut args = replant_args(&sha).to_vec();
        args.push("--ignore-activity");
        let staged = stage(&fx, &next);
        let (code, out, _) = run(&staged, &fx, &args, Some((LOCKED, "swap")));
        assert_eq!(code, 1, "{out}");
        assert_eq!(fs::read(&kept).unwrap(), old);
        assert!(record.exists());

        let (code, out, err) = run(&staged, &fx, &args, None);
        assert_eq!(code, 0, "{label}: {out} {err}");
        assert_eq!(healthz(fx.port)["binarySha256"], sha);
        assert!(!kept.exists() && !record.exists());
        let after: serde_json::Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
        assert_eq!(after["fromANewerBuild"], 1);
    }
}

#[test]
fn a_record_that_cannot_be_removed_keeps_the_old_build_until_it_can() {
    let old = built_bytes();
    let fx = setup("settle-kept", &old);
    let new = variant_bytes("settle-kept");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let keep = Some(("OCX_CHILD_TEST_REPLANT_KEEP_RECORD", "1"));
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), keep);
    assert_eq!(code, 0, "{out} {err}");
    assert!(err.contains("the next replant settles it"), "{err}");
    let kept = leftovers(&fx.bin_dir);
    assert_eq!(kept.len(), 1, "the record names a build that is gone");
    assert_eq!(fs::read(fx.bin_dir.join(&kept[0])).unwrap(), old);
    let staged = stage(&fx, &new);
    let (code, out, err) = run(&staged, &fx, &replant_args(&sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert_eq!(parse_outcome(&out)["outcome"], "up-to-date");
    assert!(leftovers(&fx.bin_dir).is_empty());
    assert!(!fx.bin_dir.join(TRANSACTION_RECORD).exists());
}

#[test]
fn a_damaged_old_build_never_goes_back_into_the_plant() {
    let old = variant_bytes("damaged-old");
    let fx = setup("old-damaged", &old);
    let new = variant_bytes("damaged-new");
    let sha = sha256_hex(&new);
    let staged = stage(&fx, &new);
    let cmd = failing_replant(&fx, &staged, &sha);
    let (code, o, (), kept) = paused_replant(&fx, cmd, "replant-before-rollback", || {
        let kept = fx.bin_dir.join(&leftovers(&fx.bin_dir)[0]);
        // Another file, as a copy on a system without hard links would be.
        fs::remove_file(&kept).unwrap();
        write_exec(&kept, &old[..old.len() / 2]);
        ((), kept)
    });
    assert_eq!(code, 1, "{o}");
    let reason = o["reason"].as_str().unwrap();
    assert!(reason.starts_with("rollback-failed"), "{o}");
    // The new build stays and serves, and everything is kept.
    assert_eq!(fs::read(&fx.dest).unwrap(), new);
    assert_eq!(healthz(fx.port)["binarySha256"], sha);
    let record = fx.bin_dir.join(TRANSACTION_RECORD);
    assert!(kept.exists() && record.exists());

    // Without a relay to prove the plant, the next replant refuses to build on that copy.
    let pid = healthz(fx.port)["pid"].to_string();
    assert!(
        common::process::command("kill")
            .arg(&pid)
            .status()
            .unwrap()
            .success()
    );
    assert!(wait_until(Duration::from_secs(5), || !serving(fx.port)));
    let next = variant_bytes("damaged-next");
    let next_sha = sha256_hex(&next);
    let staged = stage(&fx, &next);
    let (code, out, _) = run(&staged, &fx, &replant_args(&next_sha), None);
    assert_eq!(code, 8, "{out}");
    assert_eq!(parse_outcome(&out)["reason"], "replant-record-unreadable");
    assert!(kept.exists() && record.exists());
    // Once the relay proves the build in place, the old one is no longer needed.
    assert_eq!(run(&fx.dest, &fx, &["restart"], None).0, 0);
    let (code, out, err) = run(&staged, &fx, &replant_args(&next_sha), None);
    assert_eq!(code, 0, "{out} {err}");
    assert!(!kept.exists() && !record.exists());
}

/// The two answers that must not count for the Home's check (src/link/child-running-version.ts).
#[test]
fn status_tells_a_relay_of_another_copy_and_one_the_state_does_not_name() {
    let fx = setup("status-owner", &built_bytes());
    let status = || -> serde_json::Value {
        serde_json::from_str(&run(&fx.dest, &fx, &["status", "--json"], None).1).unwrap()
    };
    let attached = status();
    assert!(attached["runtimeStartedAt"].is_u64(), "{attached}");
    assert_eq!(
        attached["proxy"]["binarySha256"],
        attached["build"]["binarySha256"]
    );
    let pid = attached["proxy"]["pid"].to_string();
    assert!(
        common::process::command("kill")
            .arg(&pid)
            .status()
            .unwrap()
            .success()
    );
    assert!(wait_until(Duration::from_secs(5), || !serving(fx.port)));

    // A state without a relay, as attach --no-daemon leaves it, and a relay of another copy.
    let path = fx.ocx.join("child").join("state.json");
    let mut state: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for field in ["daemonPid", "daemonStartedAtMs"] {
        assert!(!state[field].is_null(), "{field} is not in {state}");
        state[field] = serde_json::Value::Null;
    }
    fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
    let copy = fx.home.join("another-copy");
    write_exec(&copy, &variant_bytes("status-owner"));
    let mut serve = replant_command(&fx, &copy, &["serve", "--foreground"]);
    serve.stdout(Stdio::null()).stderr(Stdio::null());
    let mut relay = common::spawn_child(&mut serve).unwrap();
    assert!(wait_until(Duration::from_secs(10), || serving(fx.port)));
    let other = status();
    let _ = relay.kill();
    let _ = relay.wait();
    assert_eq!(other["proxy"]["running"], true, "{other}");
    assert_eq!(other["proxy"]["exeReplaced"], false);
    assert!(other["runtimeStartedAt"].is_null(), "{other}");
    assert_ne!(
        other["proxy"]["binarySha256"],
        other["build"]["binarySha256"]
    );
}

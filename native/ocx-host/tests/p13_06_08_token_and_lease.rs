//! PRD P13-06 (Admin Token Parity) and P13-08 (Shared Home Lease, WriterLease & Identity).

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use ocx_host::config::{HostConfig, load_or_create_admin_token};
use ocx_host::errors::{BindError, HostError};
use ocx_host::identity::{
    RUNTIME_API_REVISION, RUNTIME_ENGINE, RUNTIME_PORT_FILE, RUNTIME_STATE_SCHEMA, RuntimeIdentity,
    read_runtime_port,
};
use ocx_host::lease::{
    FENCE_DATABASE_FILENAME, HOME_LEASE_DESCRIPTOR_FILENAME, HOME_LEASE_FILENAME,
    SPEND_LEDGER_OWNER_FILENAME, WriterLease, read_home_lease_descriptor,
};
use ocx_host::security::{
    ADMIN_TOKEN_LEN, ADMIN_TOKEN_PREFIX, generate_admin_token, is_legacy_hex_token,
    is_valid_admin_token,
};
use sha2::{Digest, Sha256};

use common::{TestHome, find_bun, spawn_host};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf()
}

fn snapshot_dir(dir: &Path) -> BTreeMap<String, (usize, String)> {
    let mut out = BTreeMap::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_file() {
            let bytes = fs::read(&path).unwrap_or_default();
            let hash = format!("{:x}", Sha256::digest(&bytes));
            out.insert(name, (bytes.len(), hash));
        }
    }
    out
}

#[test]
fn p13_06_generates_ts_exact_token_repairs_0644_honors_env_and_refuses_legacy_hex() {
    let home = TestHome::new("p13_06_token");
    let tok_path = home.dir.join("admin-api-token");

    // 1. Fresh creation produces TS-exact ocx_admin_<43 base64url chars> with 0600 perms.
    let created = load_or_create_admin_token(&home.dir, None).expect("create admin token");
    assert_eq!(created.len(), ADMIN_TOKEN_LEN);
    assert!(created.expose_secret().starts_with(ADMIN_TOKEN_PREFIX));
    assert!(is_valid_admin_token(created.expose_secret()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&tok_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // 2. Loose 0644 permissions are repaired to 0600 on read, matching TS chmodSync.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tok_path, fs::Permissions::from_mode(0o644)).unwrap();
        let reloaded = load_or_create_admin_token(&home.dir, None).expect("repair and reload");
        assert_eq!(reloaded, created);
        let repaired_mode = fs::metadata(&tok_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(repaired_mode, 0o600);
    }

    // 3. Env var override is honored without overwriting or clobbering the disk file.
    let disk_before = fs::read(&tok_path).unwrap();
    let hex_env = "a".repeat(64);
    let env_tok = load_or_create_admin_token(&home.dir, Some(&hex_env)).expect("honor env token");
    assert_eq!(env_tok.expose_secret(), hex_env);
    assert_eq!(
        fs::read(&tok_path).unwrap(),
        disk_before,
        "env var override must never overwrite disk file"
    );

    // 4. Legacy 64-char hex token on disk is refused with actionable message without clobbering.
    let legacy_hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert!(is_legacy_hex_token(legacy_hex));
    fs::write(&tok_path, format!("{legacy_hex}\n")).unwrap();
    let legacy_bytes = fs::read(&tok_path).unwrap();
    let err = load_or_create_admin_token(&home.dir, None).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    let msg = err.to_string();
    assert!(
        msg.contains("legacy")
            && msg.contains("ocx_admin_")
            && msg.contains("OPENCODEX_ADMIN_AUTH_TOKEN"),
        "expected actionable legacy-hex error, got: {msg}"
    );
    assert_eq!(
        fs::read(&tok_path).unwrap(),
        legacy_bytes,
        "refused legacy hex token file must not be clobbered"
    );

    // 5. Env var still works even when disk file has a legacy hex token, without touching disk.
    let env_override_tok = generate_admin_token().unwrap();
    let loaded = load_or_create_admin_token(&home.dir, Some(&env_override_tok)).unwrap();
    assert_eq!(loaded.expose_secret(), env_override_tok);
    assert_eq!(fs::read(&tok_path).unwrap(), legacy_bytes);

    // 6. Hardlinked token file and symlinked home directory are refused.
    #[cfg(unix)]
    {
        let valid_tok = generate_admin_token().unwrap();
        fs::write(&tok_path, format!("{valid_tok}\n")).unwrap();
        let hardlink = home.dir.join("admin-api-token-hardlink");
        fs::hard_link(&tok_path, &hardlink).unwrap();
        assert_eq!(
            load_or_create_admin_token(&home.dir, None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        fs::remove_file(&hardlink).unwrap();

        let sym_parent = TestHome::new("p13_06_sym_home");
        let sym_home = sym_parent.dir.join("linked-home");
        std::os::unix::fs::symlink(&home.dir, &sym_home).unwrap();
        assert_eq!(
            load_or_create_admin_token(&sym_home, None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
    }
}

#[tokio::test]
async fn p13_08_publishes_runtime_port_identity_and_deletes_legacy_lock_and_secret_files() {
    let home = TestHome::new("p13_08_identity");
    let server = spawn_host(&home, HostConfig::default()).await;

    assert!(home.dir.join(HOME_LEASE_FILENAME).exists());
    assert!(home.dir.join(HOME_LEASE_DESCRIPTOR_FILENAME).exists());
    assert!(home.dir.join(SPEND_LEDGER_OWNER_FILENAME).exists());
    assert!(home.dir.join(FENCE_DATABASE_FILENAME).exists());
    assert!(home.dir.join(RUNTIME_PORT_FILE).exists());
    assert!(!home.dir.join("ocx-host.lock").exists());
    assert!(!home.dir.join("attestation-secret").exists());

    let rt = read_runtime_port(&home.dir).expect("runtime-port.json");
    let id = RuntimeIdentity::current();
    assert_eq!(rt.engine, RUNTIME_ENGINE);
    assert_eq!(rt.version, id.version);
    assert_eq!(rt.build_sha, id.build_sha);
    assert_eq!(rt.api_revision, RUNTIME_API_REVISION);
    assert_eq!(rt.state_schema, RUNTIME_STATE_SCHEMA);
    assert_eq!(rt.pid, std::process::id());
    assert_eq!(rt.port, server.port());
    assert!(ocx_host::attestation::is_base64url_256(
        &rt.attestation_secret
    ));

    let desc = read_home_lease_descriptor(&home.dir).expect("home-lease.json");
    assert_eq!(desc.schema, 1);
    assert_eq!(desc.role, "server");
    assert_eq!(desc.engine, "rust");
    assert_eq!(desc.pid, std::process::id());
    assert_eq!(desc.writer_epoch, 1);
    let home_id = desc.home_id.clone();

    server.shutdown().await;
    assert!(!home.dir.join(RUNTIME_PORT_FILE).exists());
    assert!(!home.dir.join(HOME_LEASE_DESCRIPTOR_FILENAME).exists());

    // Restarting on the same home preserves homeId and bumps writerEpoch to 2.
    let server2 = spawn_host(&home, HostConfig::default()).await;
    let desc2 = read_home_lease_descriptor(&home.dir).expect("home-lease.json after restart");
    assert_eq!(desc2.home_id, home_id);
    assert_eq!(desc2.writer_epoch, 2);
    server2.shutdown().await;
}

#[test]
fn p13_08_ts_to_rust_mutual_exclusion_with_zero_byte_mutation_by_loser() {
    let Some(bun) = find_bun() else {
        eprintln!("skipped: bun not found on PATH");
        return;
    };
    let home = TestHome::new("p13_08_ts_to_rust");
    let signal_dir = TestHome::new("p13_08_ts_signals");
    let held_flag = signal_dir.dir.join("held.json");
    let release_flag = signal_dir.dir.join("release");

    let script = r#"
import { writeFileSync, existsSync } from "node:fs";
import { acquireSpendLedgerServerLifecycle } from "./src/server/index/spend-ledger-lifecycle.ts";
import { readHomeLeaseDescriptor } from "./src/runtime/home-lease-descriptor.ts";

const home = process.env.OPENCODEX_HOME!;
const heldFlag = process.env.TEST_HELD_FLAG!;
const releaseFlag = process.env.TEST_RELEASE_FLAG!;

const lifecycle = acquireSpendLedgerServerLifecycle(home);
const desc = readHomeLeaseDescriptor(home);
writeFileSync(heldFlag, JSON.stringify({ homeId: desc?.homeId, writerEpoch: desc?.writerEpoch }));
while (!existsSync(releaseFlag)) {
  await Bun.sleep(20);
}
lifecycle.release();
"#;

    let mut ts_child = common::process::command(&bun)
        .args(["-e", script])
        .current_dir(repo_root())
        .env("OPENCODEX_HOME", &home.dir)
        .env("TEST_HELD_FLAG", &held_flag)
        .env("TEST_RELEASE_FLAG", &release_flag)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn bun TS lease holder");

    let deadline = Instant::now() + Duration::from_secs(10);
    while !held_flag.exists() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for TS lease holder"
        );
        if let Ok(Some(status)) = ts_child.try_wait() {
            let out = ts_child.wait_with_output().unwrap();
            panic!(
                "TS lease holder exited early ({status}): stdout={} stderr={}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let ts_meta: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&held_flag).unwrap()).unwrap();
    let ts_home_id = ts_meta["homeId"].as_str().expect("TS homeId").to_owned();
    assert_eq!(ts_meta["writerEpoch"].as_i64(), Some(1));

    // Snapshot every single file & byte hash in home BEFORE Rust attempts to acquire.
    let before = snapshot_dir(&home.dir);

    // 1. Direct Rust WriterLease attempt must fail immediately with HomeAlreadyLocked.
    let err = WriterLease::acquire_with_wait(&home.dir, 200).unwrap_err();
    assert!(
        matches!(err, HostError::Bind(BindError::HomeAlreadyLocked)),
        "expected HomeAlreadyLocked, got: {err:?}"
    );
    assert_eq!(
        snapshot_dir(&home.dir),
        before,
        "Rust loser must cause ZERO byte mutation to home"
    );

    // 2. Real ocx-host binary attempt WITHOUT OPENCODEX_ADMIN_AUTH_TOKEN against the TS-owned home
    // must exit 1 with ZERO byte mutation (must NOT create admin-api-token before failing the lease).
    let rust_out = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .args(["start", "--port", "0"])
        .env("OPENCODEX_HOME", &home.dir)
        .env_remove("OPENCODEX_ADMIN_AUTH_TOKEN")
        .output()
        .expect("run ocx-host loser");
    assert_eq!(
        rust_out.status.code(),
        Some(1),
        "ocx-host loser must exit 1, stderr={}",
        String::from_utf8_lossy(&rust_out.stderr)
    );
    assert!(
        !home.dir.join("admin-api-token").exists(),
        "ocx-host loser must never create admin-api-token inside a contended home"
    );
    assert_eq!(
        snapshot_dir(&home.dir),
        before,
        "ocx-host binary loser must cause ZERO byte mutation to home"
    );

    // Release TS lease and verify Rust acquires cleanly with bumped epoch & preserved homeId.
    fs::write(&release_flag, b"go").unwrap();
    let ts_status = ts_child.wait().expect("wait TS child");
    assert!(ts_status.success(), "TS child exit: {ts_status}");

    let rust_lease = WriterLease::acquire(&home.dir).expect("Rust acquires after TS release");
    assert_eq!(rust_lease.home_id(), ts_home_id);
    assert_eq!(rust_lease.writer_epoch(), 2);
    rust_lease.release();
}

#[test]
fn p13_08_rust_to_ts_mutual_exclusion_with_zero_byte_mutation_by_loser() {
    use std::io::{BufRead, BufReader};

    let Some(bun) = find_bun() else {
        eprintln!("skipped: bun not found on PATH");
        return;
    };
    let home = TestHome::new("p13_08_rust_to_ts");

    // Run the real ocx-host binary in its own OS process so POSIX fcntl locks
    // are isolated from parent-process file snapshotting.
    let mut rust_child = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .args(["start", "--port", "0"])
        .env("OPENCODEX_HOME", &home.dir)
        .env(
            "OPENCODEX_ADMIN_AUTH_TOKEN",
            "ocx_admin_0123456789012345678901234567890123456789012",
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ocx-host server");

    let mut reader = BufReader::new(rust_child.stdout.take().unwrap());
    let mut ready_line = String::new();
    reader.read_line(&mut ready_line).expect("read READY line");
    assert!(
        ready_line.starts_with("READY "),
        "expected READY line, got: {ready_line:?}"
    );

    let rust_desc = read_home_lease_descriptor(&home.dir).expect("Rust home-lease.json");
    let rust_home_id = rust_desc.home_id.clone();
    assert_eq!(rust_desc.writer_epoch, 1);

    // Snapshot every single file & byte hash in home BEFORE TS attempts to acquire.
    let before = snapshot_dir(&home.dir);

    let ts_probe = r#"
import { acquireSpendLedgerServerLifecycle } from "./src/server/index/spend-ledger-lifecycle.ts";
import { readHomeLeaseDescriptor } from "./src/runtime/home-lease-descriptor.ts";

const home = process.env.OPENCODEX_HOME!;
try {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  const desc = readHomeLeaseDescriptor(home);
  lifecycle.release();
  console.log(JSON.stringify({ ok: true, homeId: desc?.homeId, writerEpoch: desc?.writerEpoch }));
} catch (err: any) {
  console.log(JSON.stringify({ ok: false, code: err?.code ?? "UNKNOWN", message: err?.message ?? String(err) }));
  process.exit(42);
}
"#;

    let out = common::process::command(&bun)
        .args(["-e", ts_probe])
        .current_dir(repo_root())
        .env("OPENCODEX_HOME", &home.dir)
        .output()
        .expect("run TS loser");
    assert_eq!(
        out.status.code(),
        Some(42),
        "TS loser must be refused; stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: serde_json::Value =
        serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).expect("valid json");
    assert_eq!(parsed["code"], "HOME_LEASE_BUSY", "{parsed}");
    assert_eq!(
        snapshot_dir(&home.dir),
        before,
        "TS loser must cause ZERO byte mutation to Rust-owned home"
    );

    // Shut down Rust server cleanly via SIGTERM; TS must now acquire with epoch 2 and identical homeId.
    #[cfg(unix)]
    {
        let term = common::process::command("kill")
            .args(["-TERM", &rust_child.id().to_string()])
            .status()
            .expect("send SIGTERM to ocx-host");
        assert!(term.success());
    }
    #[cfg(not(unix))]
    {
        let _ = rust_child.kill();
    }
    let rust_exit = rust_child.wait().expect("wait ocx-host exit");
    assert!(rust_exit.success(), "ocx-host clean exit: {rust_exit}");
    assert!(!home.dir.join(RUNTIME_PORT_FILE).exists());
    assert!(!home.dir.join(HOME_LEASE_DESCRIPTOR_FILENAME).exists());

    let out2 = common::process::command(&bun)
        .args(["-e", ts_probe])
        .current_dir(repo_root())
        .env("OPENCODEX_HOME", &home.dir)
        .output()
        .expect("run TS after Rust shutdown");
    assert!(
        out2.status.success(),
        "TS must acquire after Rust release; stdout={} stderr={}",
        String::from_utf8_lossy(&out2.stdout),
        String::from_utf8_lossy(&out2.stderr)
    );
    let parsed2: serde_json::Value =
        serde_json::from_str(String::from_utf8_lossy(&out2.stdout).trim()).expect("valid json");
    assert_eq!(parsed2["ok"], true);
    assert_eq!(parsed2["homeId"], rust_home_id);
    assert_eq!(parsed2["writerEpoch"], 2);
}

#[test]
fn p13_08_legacy_pre_u20_spend_ledger_owner_blocks_rust_without_leaving_artifacts() {
    let Some(bun) = find_bun() else {
        eprintln!("skipped: bun not found on PATH");
        return;
    };
    let home = TestHome::new("p13_08_legacy_spend");
    let signal_dir = TestHome::new("p13_08_legacy_signals");
    let held_flag = signal_dir.dir.join("held");
    let release_flag = signal_dir.dir.join("release");

    // Simulate a pre-U-20 legacy server that ONLY locks spend-ledger-owner.sqlite.
    let legacy_script = r#"
import { Database } from "bun:sqlite";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const home = process.env.OPENCODEX_HOME!;
const db = new Database(join(home, "spend-ledger-owner.sqlite"), { create: true });
db.exec("PRAGMA locking_mode = NORMAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
writeFileSync(process.env.TEST_HELD_FLAG!, "held");
while (!existsSync(process.env.TEST_RELEASE_FLAG!)) {
  await Bun.sleep(20);
}
db.exec("ROLLBACK");
db.close();
"#;

    let mut child = common::process::command(&bun)
        .args(["-e", legacy_script])
        .current_dir(repo_root())
        .env("OPENCODEX_HOME", &home.dir)
        .env("TEST_HELD_FLAG", &held_flag)
        .env("TEST_RELEASE_FLAG", &release_flag)
        .spawn()
        .expect("spawn legacy spend-ledger holder");

    let deadline = Instant::now() + Duration::from_secs(10);
    while !held_flag.exists() {
        assert!(Instant::now() < deadline, "legacy holder did not lock");
        std::thread::sleep(Duration::from_millis(20));
    }

    let before = snapshot_dir(&home.dir);
    let err = WriterLease::acquire_with_wait(&home.dir, 100).unwrap_err();
    assert!(
        matches!(err, HostError::Bind(BindError::SpendLedgerBusy)),
        "expected SpendLedgerBusy, got: {err:?}"
    );
    assert!(
        !home.dir.join(HOME_LEASE_FILENAME).exists(),
        "must not leave home-lease.sqlite when spend-ledger-owner.sqlite is held"
    );
    assert!(
        !home.dir.join(HOME_LEASE_DESCRIPTOR_FILENAME).exists(),
        "must not leave home-lease.json when spend-ledger-owner.sqlite is held"
    );
    assert_eq!(
        snapshot_dir(&home.dir),
        before,
        "loser against legacy server must leave zero mutations"
    );

    fs::write(&release_flag, b"go").unwrap();
    assert!(child.wait().unwrap().success());

    // Once legacy server exits, Rust acquires both locks cleanly.
    let lease = WriterLease::acquire(&home.dir).expect("acquire after legacy exit");
    assert!(home.dir.join(HOME_LEASE_FILENAME).exists());
    assert!(home.dir.join(SPEND_LEDGER_OWNER_FILENAME).exists());
    lease.release();
}

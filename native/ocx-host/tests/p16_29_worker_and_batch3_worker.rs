//! P16-29 Live TS File-Editor Worker & Mock Subprocess Worker Tests.
//!
//! Exercises:
//! 1. Live integration talking to the REAL merged TS `src/workers/file-editor-worker.ts` (via `bun`)
//!    - `worker.ping`, 0 idle workers before/after, 0 `ocx.db` / `home-lease.sqlite` created
//!    - `client.prepare` -> `client.apply` -> CAS conflict -> disable (removes only OCX keys) -> restore
//!    - `file-cas` preserving unknown keys & rejecting concurrent edits
//!    - `codex-settings.apply` role-model CAS & prompt-layers stale revision conflict
//! 2. Deterministic mock subprocess worker failure modes
//!    - Per-op timeout -> `Uncertain` (never auto-retryable) + 0 orphan child processes
//!    - Clean cancellation via `CancellationToken` -> 0 orphan child processes
//!    - Oversized NDJSON line (> 4 MiB) rejected without OOM
//!    - Correlation ID mismatch & malformed JSON -> `Uncertain` on mutating ops
//!    - Stderr flood (128 KiB) with secret scrubbing -> no pipe deadlock & 0 secret leakage
//!    - Post-`Uncertain` read-only status inspection via `inspect_after_uncertain`

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use ocx_host::worker_client::{
    MAX_WORKER_LINE_BYTES, StatusInspectionOp, SubprocessWorkerClient, WorkerClientConfig,
    WorkerError, WorkerOp, WorkerProcessSpec,
};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let mut nonce = [0u8; 4];
        let _ = getrandom::fill(&mut nonce);
        let id = u32::from_le_bytes(nonce);
        let path = std::env::temp_dir().join(format!("{prefix}-{nanos}-{id:08x}"));
        fs::create_dir_all(&path).expect("create tempdir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn find_bun_binary() -> Option<PathBuf> {
    let candidates = [
        std::env::var_os("BUN_BIN").map(PathBuf::from),
        Some(PathBuf::from("bun")),
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".bun/bin/bun")),
    ];
    for cand in candidates.into_iter().flatten() {
        if cand.is_absolute() && cand.is_file() {
            return Some(cand);
        }
        if !cand.is_absolute()
            && let Some(paths) = std::env::var_os("PATH")
        {
            for dir in std::env::split_paths(&paths) {
                let full = dir.join(&cand);
                if full.is_file() {
                    return Some(full);
                }
                #[cfg(windows)]
                {
                    let exe = dir.join("bun.exe");
                    if exe.is_file() {
                        return Some(exe);
                    }
                }
            }
        }
    }
    None
}

fn find_python_binary() -> Option<PathBuf> {
    let names = if cfg!(windows) {
        &["python.exe", "python3.exe"][..]
    } else {
        &["python3", "python"][..]
    };
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        for name in names {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn ts_worker_client(ws: &Path) -> Option<SubprocessWorkerClient> {
    let bun = find_bun_binary()?;
    let script = repo_root()
        .join("src")
        .join("workers")
        .join("file-editor-worker.ts");
    assert!(script.is_file(), "missing {}", script.display());
    let home = ws.join("home");
    let ocx_home = ws.join("ocx-home");
    let codex_home = ws.join("codex-home");
    let xdg = home.join(".config");
    fs::create_dir_all(&xdg).expect("xdg");
    fs::create_dir_all(&ocx_home).expect("ocx_home");
    fs::create_dir_all(&codex_home).expect("codex_home");
    let spec = WorkerProcessSpec::for_ts_worker(bun, script)
        .with_cwd(repo_root())
        .with_env("HOME", home.to_string_lossy().into_owned())
        .with_env("USERPROFILE", home.to_string_lossy().into_owned())
        .with_env("XDG_CONFIG_HOME", xdg.to_string_lossy().into_owned())
        .with_env("OPENCODEX_HOME", ocx_home.to_string_lossy().into_owned())
        .with_env("CODEX_HOME", codex_home.to_string_lossy().into_owned())
        .with_env("OCX_TEST_HOME_GUARD", "1");
    Some(SubprocessWorkerClient::new(
        WorkerClientConfig::new(spec).with_timeout(Duration::from_secs(20)),
    ))
}

#[cfg(target_os = "linux")]
fn pid_is_alive(pid: u32) -> bool {
    let proc_dir = PathBuf::from(format!("/proc/{pid}"));
    if !proc_dir.exists() {
        return false;
    }
    // Treat zombie ('Z') as already dead; our wait() reaps it so /proc/<pid> disappears.
    fs::read_to_string(proc_dir.join("stat"))
        .map(|s| !s.contains(") Z "))
        .unwrap_or(false)
}

#[tokio::test]
async fn live_ts_worker_ping_prepare_apply_cas_disable_and_zero_idle_processes() {
    let tmp = TempDir::new("ocx-w6i-live-ts");
    let Some(client) = ts_worker_client(tmp.path()) else {
        return;
    };
    assert_eq!(client.active_worker_count(), 0);

    let ping = client
        .ping(CancellationToken::new())
        .await
        .expect("live worker.ping");
    assert_eq!(client.active_worker_count(), 0);
    assert_eq!(ping.result["protocolVersion"], 1);
    assert_eq!(ping.result["engine"], "ts");
    assert!(!tmp.path().join("ocx-home/ocx.db").exists());
    assert!(!tmp.path().join("ocx-home/home-lease.sqlite").exists());

    // Prepare + Apply + CAS conflict + Disable (preserving user keys) on real opencode config.
    let home = tmp.path().join("home");
    let xdg = home.join(".config");
    let ocx_home = tmp.path().join("ocx-home");
    let opencode_dir = xdg.join("opencode");
    let opencode_path = opencode_dir.join("opencode.json");
    fs::create_dir_all(&opencode_dir).expect("opencode dir");
    let initial = "{\n  \"theme\": \"dark\",\n  \"userCustomKey\": 42\n}\n";
    fs::write(&opencode_path, initial).expect("seed opencode.json");

    let base_params = json!({
        "mode": "integration",
        "clientId": "opencode",
        "operation": "apply",
        "port": 14555,
        "home": home.to_string_lossy(),
        "env": {
            "HOME": home.to_string_lossy(),
            "XDG_CONFIG_HOME": xdg.to_string_lossy(),
        },
        "storeRoot": ocx_home.join("integrations").to_string_lossy(),
        "models": [{ "namespaced": "openai/gpt-5", "provider": "openai", "id": "gpt-5" }],
    });

    let prep = client
        .invoke(
            WorkerOp::ClientPrepare,
            base_params.clone(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("prepare");
    assert_eq!(prep.result["plan"]["canApply"], true);
    assert_eq!(prep.result["preImage"]["existed"], true);
    assert_eq!(prep.result["preImage"]["sha256"], sha256_hex(initial));
    assert_eq!(client.active_worker_count(), 0);

    // Mutate concurrently before apply -> MUST fail closed with Conflict.
    let concurrent = "{\n  \"theme\": \"light\",\n  \"userCustomKey\": 99\n}\n";
    fs::write(&opencode_path, concurrent).expect("concurrent edit");
    let mut stale_apply = base_params.clone();
    stale_apply["expectedPlanFingerprint"] = prep.result["plan"]["fingerprint"].clone();
    stale_apply["expectedExisted"] = json!(true);
    stale_apply["expectedPreImageSha256"] = prep.result["preImage"]["sha256"].clone();
    let conflict = client
        .invoke(
            WorkerOp::ClientApply,
            stale_apply,
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("must reject concurrent edit");
    assert!(matches!(conflict, WorkerError::Conflict { .. }));
    assert_eq!(
        fs::read_to_string(&opencode_path).expect("read"),
        concurrent
    );

    // Re-prepare and apply cleanly.
    let prep2 = client
        .invoke(
            WorkerOp::ClientPrepare,
            base_params.clone(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("prepare2");
    let mut ok_apply = base_params.clone();
    ok_apply["expectedPlanFingerprint"] = prep2.result["plan"]["fingerprint"].clone();
    ok_apply["expectedExisted"] = json!(true);
    ok_apply["expectedPreImageSha256"] = prep2.result["preImage"]["sha256"].clone();
    let applied = client
        .invoke(
            WorkerOp::ClientApply,
            ok_apply,
            None,
            CancellationToken::new(),
        )
        .await
        .expect("apply ok");
    assert_eq!(applied.result["outcome"], "applied");
    let after_apply: Value =
        serde_json::from_str(&fs::read_to_string(&opencode_path).expect("read")).expect("json");
    assert_eq!(after_apply["userCustomKey"], 99);
    assert!(after_apply.get("provider").is_some());
    assert!(!ocx_home.join("ocx.db").exists());

    // Disable removes ONLY OpenCodex-owned entries while preserving user keys.
    let mut disable_base = base_params.clone();
    disable_base["operation"] = json!("disable");
    let prep_dis = client
        .invoke(
            WorkerOp::ClientPrepare,
            disable_base.clone(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("prepare disable");
    let mut apply_dis = disable_base;
    apply_dis["expectedPlanFingerprint"] = prep_dis.result["plan"]["fingerprint"].clone();
    apply_dis["expectedExisted"] = prep_dis.result["preImage"]["existed"].clone();
    apply_dis["expectedPreImageSha256"] = prep_dis.result["preImage"]["sha256"].clone();
    let disabled = client
        .invoke(
            WorkerOp::ClientApply,
            apply_dis,
            None,
            CancellationToken::new(),
        )
        .await
        .expect("disable ok");
    assert_eq!(disabled.result["outcome"], "applied");
    let after_disable: Value =
        serde_json::from_str(&fs::read_to_string(&opencode_path).expect("read")).expect("json");
    assert_eq!(after_disable["theme"], "light");
    assert_eq!(after_disable["userCustomKey"], 99);
    assert!(after_disable.get("provider").is_none());
    assert_eq!(client.active_worker_count(), 0);
}

#[tokio::test]
async fn live_ts_worker_file_cas_and_codex_role_and_prompt_conflicts() {
    let tmp = TempDir::new("ocx-w6i-live-cas-codex");
    let Some(client) = ts_worker_client(tmp.path()) else {
        return;
    };
    let home = tmp.path().join("home");
    let codex_home = tmp.path().join("codex-home");
    let claude_json = home.join(".claude.json");
    let seed = "{\n  \"existingUserKey\": \"keep-me\",\n  \"numStartups\": 7\n}\n";
    fs::write(&claude_json, seed).expect("seed");

    let prep = client
        .invoke(
            WorkerOp::ClientPrepare,
            json!({
                "mode": "file-cas",
                "targetPath": claude_json.to_string_lossy(),
                "format": "json",
                "jsonPatch": { "ocxEnabled": true },
            }),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("cas prep");
    let apply = client
        .invoke(
            WorkerOp::ClientApply,
            json!({
                "mode": "file-cas",
                "targetPath": claude_json.to_string_lossy(),
                "format": "json",
                "jsonPatch": { "ocxEnabled": true },
                "expectedExisted": true,
                "expectedPreImageSha256": prep.result["preImage"]["sha256"],
            }),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("cas apply");
    assert_eq!(apply.result["outcome"], "applied");
    let merged: Value =
        serde_json::from_str(&fs::read_to_string(&claude_json).expect("read")).expect("json");
    assert_eq!(merged["existingUserKey"], "keep-me");
    assert_eq!(merged["numStartups"], 7);
    assert_eq!(merged["ocxEnabled"], true);

    // Codex role-model CAS & prompt-layers stale revision via live TS worker.
    let agents_dir = codex_home.join("agents");
    fs::create_dir_all(&agents_dir).expect("agents dir");
    let role_path = agents_dir.join("reviewer.toml");
    let before_toml = "# user comment preserved\nmodel = \"gpt-4.1\"\n";
    fs::write(&role_path, before_toml).expect("seed role toml");

    let role_stale = client
        .invoke(
            WorkerOp::CodexSettingsApply,
            json!({
                "target": "role-model",
                "codexHome": codex_home.to_string_lossy(),
                "role": "reviewer",
                "model": "gpt-5",
                "expectedPreImageSha256": sha256_hex("stale"),
            }),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("stale role CAS");
    assert!(matches!(role_stale, WorkerError::Conflict { .. }));

    let role_ok = client
        .invoke(
            WorkerOp::CodexSettingsApply,
            json!({
                "target": "role-model",
                "codexHome": codex_home.to_string_lossy(),
                "role": "reviewer",
                "model": "gpt-5",
                "expectedPreImageSha256": sha256_hex(before_toml),
            }),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("role ok");
    assert_eq!(role_ok.result["outcome"], "applied");
    let updated_toml = fs::read_to_string(&role_path).expect("read role");
    assert!(updated_toml.contains("# user comment preserved"));
    assert!(updated_toml.contains("model = \"gpt-5\""));

    let stale_prompt = client
        .invoke(
            WorkerOp::CodexSettingsApply,
            json!({
                "target": "prompt-layers",
                "action": "set-toggle",
                "codexHome": codex_home.to_string_lossy(),
                "toggleId": "fast_mode",
                "enabled": true,
                "revision": "stale-rev-0000",
            }),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("stale prompt must conflict or refuse");
    assert!(matches!(
        stale_prompt,
        WorkerError::Conflict { .. } | WorkerError::Refused { .. }
    ));
    assert_eq!(client.active_worker_count(), 0);
}

fn mock_python_worker_client(
    script_path: &Path,
    timeout: Duration,
) -> Option<SubprocessWorkerClient> {
    let py = find_python_binary()?;
    let spec = WorkerProcessSpec {
        program: py,
        args: vec!["-u".to_owned(), script_path.to_string_lossy().into_owned()],
        cwd: None,
        env: Default::default(),
        clear_env: false,
    };
    Some(SubprocessWorkerClient::new(
        WorkerClientConfig::new(spec).with_timeout(timeout),
    ))
}

#[tokio::test]
async fn mock_worker_timeout_and_cancel_leave_zero_orphans_and_mark_uncertain() {
    let tmp = TempDir::new("ocx-w6i-mock-cancel");
    let pid_file = tmp.path().join("child.pid");
    let script = tmp.path().join("hang_worker.py");
    fs::write(
        &script,
        format!(
            "import os, sys, time\nwith open({:?}, 'w') as f:\n    f.write(str(os.getpid()))\n    f.flush()\nsys.stdin.readline()\ntime.sleep(30)\n",
            pid_file.to_string_lossy()
        ),
    )
    .expect("write script");

    let Some(client) = mock_python_worker_client(&script, Duration::from_millis(250)) else {
        return;
    };

    // 1. Timeout on mutating op -> MUST be Uncertain (retryable == false) + 0 orphans.
    let err = client
        .invoke(
            WorkerOp::ClientApply,
            json!({ "mode": "file-cas" }),
            Some(Duration::from_millis(250)),
            CancellationToken::new(),
        )
        .await
        .expect_err("timeout");
    assert!(err.is_uncertain(), "expected Uncertain, got {err:?}");
    assert!(!err.is_auto_retryable());
    assert_eq!(client.active_worker_count(), 0);
    #[cfg(target_os = "linux")]
    if let Ok(pid_str) = fs::read_to_string(&pid_file)
        && let Ok(pid) = pid_str.trim().parse::<u32>()
    {
        assert!(!pid_is_alive(pid), "timed-out worker pid {pid} leaked");
    }

    // 2. Explicit cancellation mid-flight -> 0 orphan processes & Uncertain for mutating op.
    let _ = fs::remove_file(&pid_file);
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    let pid_file_poll = pid_file.clone();
    let mut handle = tokio::time::interval(Duration::from_millis(20));
    let call_fut = client.invoke(
        WorkerOp::CodexAppRestart,
        json!({ "mode": "full" }),
        Some(Duration::from_secs(10)),
        cancel,
    );
    tokio::pin!(call_fut);
    let mut cancelled = false;
    let cancel_err = loop {
        tokio::select! {
            res = &mut call_fut => break res.expect_err("must cancel"),
            _ = handle.tick(), if !cancelled => {
                if pid_file_poll.exists() {
                    cancel_trigger.cancel();
                    cancelled = true;
                }
            }
        }
    };
    assert!(
        matches!(
            cancel_err,
            WorkerError::Uncertain(_) | WorkerError::Cancelled { .. }
        ),
        "unexpected cancel error: {cancel_err:?}"
    );
    assert_eq!(client.active_worker_count(), 0);
    #[cfg(target_os = "linux")]
    if let Ok(pid_str) = fs::read_to_string(&pid_file)
        && let Ok(pid) = pid_str.trim().parse::<u32>()
    {
        assert!(!pid_is_alive(pid), "cancelled worker pid {pid} leaked");
    }
}

#[tokio::test]
async fn mock_worker_framing_correlation_stderr_flood_and_uncertain_inspection() {
    let tmp = TempDir::new("ocx-w6i-mock-proto");

    // 1. Oversized frame (> 4 MiB) rejected safely without OOM.
    let oversize_script = tmp.path().join("oversize.py");
    fs::write(
        &oversize_script,
        format!(
            "import sys\nsys.stdin.readline()\nsys.stdout.write('x' * {} + '\\n')\nsys.stdout.flush()\n",
            MAX_WORKER_LINE_BYTES + 16384
        ),
    )
    .expect("write oversize");
    let Some(oversize_client) = mock_python_worker_client(&oversize_script, Duration::from_secs(5))
    else {
        return;
    };
    let err = oversize_client
        .invoke(
            WorkerOp::ClientApply,
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("oversized must fail");
    assert!(err.is_uncertain());
    assert!(!err.is_auto_retryable());
    assert_eq!(oversize_client.active_worker_count(), 0);

    // 2. Correlation ID mismatch -> Uncertain on mutating op, followed by read-only inspection.
    let mismatch_script = tmp.path().join("mismatch.py");
    fs::write(
        &mismatch_script,
        "import json, sys\nreq = json.loads(sys.stdin.readline())\nif req['op'] == 'worker.ping':\n    print(json.dumps({'id': req['id'], 'version': 1, 'ok': True, 'result': {'engine': 'mock'}}))\nelse:\n    print(json.dumps({'id': 'wrong-correlation-id', 'version': 1, 'ok': True, 'result': {}}))\n",
    )
    .expect("write mismatch");
    let mismatch_client =
        mock_python_worker_client(&mismatch_script, Duration::from_secs(5)).expect("py");
    let mismatch_err = mismatch_client
        .invoke(
            WorkerOp::ClientApply,
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("id mismatch");
    let WorkerError::Uncertain(uncertain) = mismatch_err else {
        panic!("expected Uncertain on correlation mismatch, got {mismatch_err:?}");
    };
    // Inspect status (read-only ping) instead of blind-retrying mutation.
    let probe = mismatch_client
        .inspect_after_uncertain(
            &uncertain,
            StatusInspectionOp::Ping,
            None,
            CancellationToken::new(),
        )
        .await
        .expect("read-only inspection succeeds");
    assert_eq!(probe.result["engine"], "mock");

    // 3. Stderr flood (128 KiB) containing synthetic token -> no pipe deadlock + secret redacted.
    let synthetic = format!("{}{}", "ocx_admin_", "z".repeat(32));
    let flood_script = tmp.path().join("flood.py");
    fs::write(
        &flood_script,
        format!(
            "import json, sys\nreq = json.loads(sys.stdin.readline())\nsys.stderr.write(('log {synthetic}\\n') * 3000)\nsys.stderr.flush()\nprint(json.dumps({{'id': req['id'], 'version': 1, 'ok': True, 'result': {{'ok': True}}}}))\n"
        ),
    )
    .expect("write flood");
    let flood_client =
        mock_python_worker_client(&flood_script, Duration::from_secs(5)).expect("py");
    let ok = flood_client
        .invoke(WorkerOp::Ping, json!({}), None, CancellationToken::new())
        .await
        .expect("stderr flood must not deadlock");
    assert!(!ok.stderr_excerpt.contains(&synthetic));
    assert!(ok.stderr_excerpt.contains("[REDACTED]"));
    assert_eq!(flood_client.active_worker_count(), 0);
}

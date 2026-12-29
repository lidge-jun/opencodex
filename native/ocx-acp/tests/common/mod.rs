#![allow(dead_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ocx_acp::{
    AGY_ACP_DELEGATION_ENV, AcpClientConfig, ChatMessage, PolicySignals, SessionOwnerKey,
    TurnRequest, current_host_env,
};
use serde_json::Value;

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

pub fn fake_agy_fixture_path() -> PathBuf {
    let path = repo_root()
        .join("tests")
        .join("fixtures")
        .join("agy-acp")
        .join("fake-agy.ts");
    assert!(
        path.is_file(),
        "missing fake-agy.ts fixture at {}",
        path.display()
    );
    path
}

pub fn resolve_bun_binary() -> PathBuf {
    // resolve_program leaves a bare name to the operating system on Windows, where the file is bun.exe.
    #[cfg(windows)]
    if let Some(found) = std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join("bun.exe"))
            .find(|candidate| candidate.is_absolute() && candidate.is_file())
    }) {
        return found;
    }
    if let Ok(resolved) =
        ocx_acp::resolve_program(Path::new("bun"), std::env::var_os("PATH").as_deref(), None)
        && resolved.is_absolute()
    {
        return resolved;
    }
    if let Some(home) = std::env::var_os("HOME") {
        let candidate = PathBuf::from(home).join(".bun").join("bin").join("bun");
        if candidate.is_absolute()
            && let Ok(resolved) = ocx_acp::resolve_program(&candidate, None, None)
            && candidate.is_file()
        {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if fs::metadata(&candidate)
                    .map(|m| m.permissions().mode() & 0o111 != 0)
                    .unwrap_or(false)
                {
                    return resolved;
                }
            }
            #[cfg(not(unix))]
            return resolved;
        }
    }
    panic!("runnable absolute bun executable not found on PATH or $HOME/.bun/bin/bun");
}

pub fn shell_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub struct TestEnv {
    pub root: PathBuf,
    pub opencodex_home: PathBuf,
    pub temp_root: PathBuf,
    pub args_file: PathBuf,
    pub version_file: PathBuf,
    pub wrapper: PathBuf,
}

impl TestEnv {
    pub fn new(label: &str) -> Self {
        let seq = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("ocx-acp-test-{label}-{pid}-{seq}-{nanos}"));
        let opencodex_home = root.join("home");
        let temp_root = root.join("work");
        fs::create_dir_all(&opencodex_home).expect("create home");
        fs::create_dir_all(&temp_root).expect("create temp_root");

        let args_file = root.join("args.jsonl");
        let version_file = root.join("version.json");
        let wrapper = root.join("agy");

        let env = Self {
            root,
            opencodex_home,
            temp_root,
            args_file,
            version_file,
            wrapper,
        };
        env.install_fake_agy_wrapper();
        env
    }

    pub fn install_fake_agy_wrapper(&self) {
        let bun = resolve_bun_binary();
        let fixture = fake_agy_fixture_path();
        let script = format!(
            "#!/bin/sh\nAGY_FAKE_ARGS_FILE={} AGY_FAKE_VERSION_FILE={} exec {} {} \"$@\"\n",
            shell_literal(&self.args_file.to_string_lossy()),
            shell_literal(&self.version_file.to_string_lossy()),
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&fixture.to_string_lossy()),
        );
        self.write_executable(&self.wrapper, &script);
    }

    pub fn install_custom_bun_script(
        &self,
        name: &str,
        ts_source: &str,
        extra_env: &[(&str, String)],
    ) -> PathBuf {
        let script_path = self.root.join(format!("{name}.ts"));
        fs::write(&script_path, ts_source).expect("write ts script");
        let wrapper_path = self.root.join(format!("wrap-{name}"));
        let bun = resolve_bun_binary();
        let mut env_prefix = format!(
            "AGY_FAKE_ARGS_FILE={} AGY_FAKE_VERSION_FILE={} ",
            shell_literal(&self.args_file.to_string_lossy()),
            shell_literal(&self.version_file.to_string_lossy()),
        );
        for (k, v) in extra_env {
            env_prefix.push_str(&format!("{k}={} ", shell_literal(v)));
        }
        let sh = format!(
            "#!/bin/sh\n{env_prefix}exec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&script_path.to_string_lossy()),
        );
        self.write_executable(&wrapper_path, &sh);
        wrapper_path
    }

    pub fn write_executable(&self, path: &Path, content: &str) {
        fs::write(path, content).expect("write wrapper");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod 755");
        }
    }

    pub fn config(&self) -> AcpClientConfig {
        self.config_with_binary(&self.wrapper)
    }

    pub fn config_with_binary(&self, binary: &Path) -> AcpClientConfig {
        let mut cfg = AcpClientConfig::new(binary, &self.opencodex_home);
        // A developer shell may carry the opt-out; tests set the admission mode themselves.
        let mut host_env = current_host_env();
        host_env.remove(AGY_ACP_DELEGATION_ENV);
        cfg.host_env_override = Some(host_env);
        cfg.temp_root = Some(self.temp_root.clone());
        cfg.turn_timeout = Duration::from_secs(20);
        cfg.version_timeout = Duration::from_secs(10);
        cfg.cancel_grace = Duration::from_millis(300);
        cfg.kill_grace = Duration::from_millis(300);
        cfg.reap_timeout = Duration::from_secs(5);
        cfg
    }

    pub fn recorded_launches(&self) -> Vec<(Vec<String>, String)> {
        if !self.args_file.exists() {
            return Vec::new();
        }
        let text = fs::read_to_string(&self.args_file).unwrap_or_default();
        text.lines()
            .filter(|l| !l.trim().is_empty())
            .map(|line| {
                let v: Value = serde_json::from_str(line).expect("valid args jsonl");
                let args = v["args"]
                    .as_array()
                    .expect("args array")
                    .iter()
                    .map(|a| a.as_str().unwrap_or_default().to_string())
                    .collect();
                let cwd = v["cwd"].as_str().unwrap_or_default().to_string();
                (args, cwd)
            })
            .collect()
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn interactive_request(prompt: &str, owner: Option<&str>) -> TurnRequest {
    TurnRequest {
        model: "antigravity-acp/gemini-4-argon".to_string(),
        reasoning_effort: None,
        system_prompt: None,
        messages: vec![ChatMessage::user(prompt)],
        policy: PolicySignals::local_interactive(),
        session_owner: owner.and_then(|o| SessionOwnerKey::http(o, Some("thread-1"))),
    }
}

/// Wait for a script to write its complete PID line.
pub async fn wait_for_pid(file: &Path) -> u32 {
    for _ in 0..1000 {
        if let Ok(text) = fs::read_to_string(file)
            && text.ends_with('\n')
        {
            return text.trim().parse().expect("a PID");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no PID in {}", file.display());
}

pub async fn wait_until_gone(pid: u32) {
    for _ in 0..500 {
        if !ocx_acp::is_pid_alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("process {pid} is still running");
}

/// The per-test Tokio runtime tears down outstanding loopback and cancellation fixtures.
#[expect(clippy::disallowed_methods, reason = "Test runtime owns fixture tasks")]
pub fn spawn_fixture<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(future)
}

pub mod process {
    #[expect(
        clippy::disallowed_methods,
        reason = "Launch integration test subprocesses"
    )]
    pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
        std::process::Command::new(program)
    }
}

pub mod config {
    #[expect(
        clippy::disallowed_methods,
        reason = "Read the process fixture configuration"
    )]
    pub fn var(key: &str) -> Result<String, std::env::VarError> {
        std::env::var(key)
    }
}

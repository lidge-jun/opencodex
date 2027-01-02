//! One bounded conversation with an official CLI that answers usage questions over stdio.
//!
//! The Claude, Codex and Muse probes share this runner. It starts the CLI in a private empty
//! workspace with an allowlisted environment that carries no API key, exchanges JSON lines,
//! and has the process tree gone before it returns. The CLI is asked to end by closing its
//! input, because a CLI killed while it renews its sign-in could lose that sign-in.

use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsString;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::time::Instant;

use crate::codec::NdjsonLineDecoder;
use crate::env::{ProxyConfig, agy_acp_network_env, current_host_env, host_lookup};
use crate::launch::WorkspaceGuard;
use crate::process::{LaunchSpec, ManagedChild, ReapOptions, TurnWorkspace, resolve_program};
use crate::usage_antigravity::{DEFAULT_USAGE_BUDGET, find_exe};
use crate::usage_wire::now_ms;
use ocx_core_wasm::quota::{QuotaGroup, QuotaSource, QuotaStatus, UnifiedAccountQuota};

/// How long a CLI that has answered may take to end by itself.
const EXIT_WAIT: Duration = Duration::from_secs(3);

/// Variables a CLI may need to find its own sign-in. None of them is a credential: on macOS
/// the keychain entry is looked up by `USER`, and on Linux the keyring is reached over D-Bus.
const SIGN_IN_ENV_KEYS: [&str; 4] = [
    "USER",
    "LOGNAME",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
];

/// Settings shared by the probes that ask a CLI.
#[derive(Clone)]
pub struct CliProbeSettings {
    /// The CLI: an absolute path, or a bare name looked up on `PATH`. On Windows it has to be an
    /// `.exe`.
    pub binary: PathBuf,
    /// Child workspaces are never created inside this directory.
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    /// Directory of a named account profile. `None` reads the CLI's default sign-in.
    pub profile: Option<PathBuf>,
    pub proxy: ProxyConfig,
    /// Replaces the process environment that the CLI inherits from.
    pub host_env_override: Option<BTreeMap<String, String>>,
    /// Bounds the conversation. Ending the CLI can add three seconds and `reap.timeout`.
    pub budget: Duration,
    pub reap: ReapOptions,
}

/// Leaves out the environment and the proxy, because both can hold credentials.
impl fmt::Debug for CliProbeSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CliProbeSettings")
            .field("binary", &self.binary)
            .field("profile", &self.profile)
            .field("budget", &self.budget)
            .finish_non_exhaustive()
    }
}

impl CliProbeSettings {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            binary: binary.into(),
            opencodex_home: opencodex_home.into(),
            temp_root: None,
            profile: None,
            proxy: ProxyConfig::default(),
            host_env_override: None,
            budget: DEFAULT_USAGE_BUDGET,
            reap: ReapOptions::default(),
        }
    }
}

/// Why a check gave no quota. The detail is fixed text, never provider output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbeFailure {
    pub(crate) status: QuotaStatus,
    pub(crate) detail: String,
}

impl ProbeFailure {
    pub(crate) fn new(status: QuotaStatus, detail: impl Into<String>) -> Self {
        Self {
            status,
            detail: detail.into(),
        }
    }

    pub(crate) fn unavailable(detail: impl Into<String>) -> Self {
        Self::new(QuotaStatus::Unavailable, detail)
    }

    pub(crate) fn needs_login(detail: impl Into<String>) -> Self {
        Self::new(QuotaStatus::NeedsLogin, detail)
    }

    pub(crate) fn error(detail: impl Into<String>) -> Self {
        Self::new(QuotaStatus::Error, detail)
    }
}

/// The wire answer for the outcome of one check that ends now.
pub(crate) fn account_quota(
    provider: &str,
    source: QuotaSource,
    outcome: Result<Vec<QuotaGroup>, ProbeFailure>,
) -> UnifiedAccountQuota {
    let (status, source, groups, detail) = match outcome {
        Ok(groups) => (QuotaStatus::Ok, Some(source), groups, None),
        Err(failure) => (failure.status, None, Vec::new(), Some(failure.detail)),
    };
    UnifiedAccountQuota {
        provider: provider.to_string(),
        status,
        source,
        checked_at_ms: now_ms(),
        groups,
        refused: None,
        detail,
        stale: false,
    }
}

/// An existing profile directory as an absolute path. A missing profile must never fall back
/// to the default sign-in. The path is not canonicalized, because Windows would turn it into
/// a verbatim path.
pub(crate) fn resolve_profile(dir: &Path) -> Result<String, ProbeFailure> {
    std::path::absolute(dir)
        .ok()
        .filter(|path| path.is_dir())
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| ProbeFailure::unavailable("the profile directory is not usable"))
}

/// What to start and how to name it in messages.
pub(crate) struct CliLaunch {
    /// Product name, for example `Claude Code CLI`.
    pub(crate) name: &'static str,
    pub(crate) args: Vec<String>,
    /// Host variables to pass on besides the shared allowlist.
    pub(crate) inherit: &'static [&'static str],
    /// Changes the environment last. Receives the profile directory when there is one.
    pub(crate) adjust: fn(&mut BTreeMap<String, String>, Option<&str>),
}

/// Start the CLI, let `talk` hold the conversation, and end the CLI.
pub(crate) async fn converse<T>(
    settings: &CliProbeSettings,
    launch: CliLaunch,
    talk: impl AsyncFnOnce(&mut JsonLines) -> Result<T, ProbeFailure>,
) -> Result<T, ProbeFailure> {
    let deadline = Instant::now() + settings.budget;
    let name = launch.name;
    let profile = settings
        .profile
        .as_deref()
        .map(resolve_profile)
        .transpose()?;
    let host_env = settings
        .host_env_override
        .clone()
        .unwrap_or_else(current_host_env);
    let program = find_program(&settings.binary, &host_env)
        .ok_or_else(|| ProbeFailure::unavailable(format!("{name} not found")))?;

    let workspace = TurnWorkspace::create(&settings.opencodex_home, settings.temp_root.as_deref())
        .map_err(|_| ProbeFailure::error("a private workspace could not be created"))?;
    let guard = WorkspaceGuard::new(workspace.clone());
    let spec = LaunchSpec {
        program,
        args: launch.args,
        cwd: workspace.dir.clone(),
        env: child_env(settings, &workspace, &host_env, |env| {
            for key in SIGN_IN_ENV_KEYS.iter().chain(launch.inherit) {
                if let Some(value) = host_env.get(*key).filter(|value| !value.is_empty()) {
                    env.insert((*key).to_string(), value.clone());
                }
            }
            (launch.adjust)(env, profile.as_deref());
        })?,
    };

    let mut child = ManagedChild::spawn(&spec)
        .map_err(|_| ProbeFailure::unavailable(format!("{name} could not be started")))?;
    let (Some(stdin), Some(stdout)) = (child.take_stdin(), child.take_stdout()) else {
        return Err(ProbeFailure::error(format!("{name} has no stdio")));
    };
    let mut lines = JsonLines::new(name, stdin, stdout);
    let answer = tokio::time::timeout_at(deadline, talk(&mut lines)).await;
    if answer.is_ok() {
        lines.finish(&mut child).await;
    }
    if child.reap_process_tree(settings.reap).await.is_err() {
        // A process that could not be confirmed gone may still use its workspace.
        guard.keep();
        return Err(ProbeFailure::error(format!(
            "the {name} process could not be cleaned up"
        )));
    }
    answer.unwrap_or_else(|_| {
        Err(ProbeFailure::unavailable(format!(
            "the {name} usage check timed out"
        )))
    })
}

/// The program is not canonicalized: version managers install one shim under many names and
/// tell them apart by the name they are started with. Windows batch launchers are refused,
/// because they lose the empty arguments that keep tools and settings out of the CLI. OpenCodex's
/// own `claude` command is passed over, because it would ask the proxy's account.
fn find_program(binary: &Path, host_env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let mut search = host_lookup(host_env, "PATH").map(OsString::from);
    if let Some(path) = search.as_mut().filter(|_| !binary.is_absolute()) {
        let dirs: Vec<PathBuf> = std::env::split_paths(path)
            .filter(|dir| !is_claude_shim(&dir.join(binary)))
            .collect();
        // An empty search path would mean the current directory.
        if dirs.is_empty() {
            return None;
        }
        *path = std::env::join_paths(dirs).ok()?;
    }
    let search = search.as_deref();
    let path = if cfg!(windows) && !binary.is_absolute() {
        find_exe(binary, search?)?
    } else {
        resolve_program(binary, search, None).ok()?
    };
    let usable = path.is_absolute() && path.is_file();
    (usable && !is_batch_launcher(&path) && !is_claude_shim(&path)).then_some(path)
}

/// The command that `ocx claude-shim` installs names itself in its second line.
fn is_claude_shim(path: &Path) -> bool {
    const MARKER: &[u8] = b"# OpenCodex Claude command shim";
    let mut start = Vec::new();
    path.is_file()
        && File::open(path).is_ok_and(|file| file.take(160).read_to_end(&mut start).is_ok())
        && start.windows(MARKER.len()).any(|bytes| bytes == MARKER)
}

fn is_batch_launcher(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

fn child_env(
    settings: &CliProbeSettings,
    workspace: &TurnWorkspace,
    host_env: &BTreeMap<String, String>,
    adjust: impl FnOnce(&mut BTreeMap<String, String>),
) -> Result<BTreeMap<String, String>, ProbeFailure> {
    let mut env = agy_acp_network_env(&workspace.tmp, &settings.proxy, host_env)
        .map_err(|_| ProbeFailure::error("the proxy configuration is invalid"))?;
    env.retain(|key, _| !key.starts_with("AGY_"));
    adjust(&mut env);
    Ok(env)
}

/// The JSON lines of a running CLI.
pub(crate) struct JsonLines {
    name: &'static str,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    decoder: NdjsonLineDecoder,
    ready: VecDeque<Value>,
}

impl JsonLines {
    fn new(name: &'static str, stdin: ChildStdin, stdout: ChildStdout) -> Self {
        Self {
            name,
            stdin: Some(stdin),
            stdout,
            decoder: NdjsonLineDecoder::new(),
            ready: VecDeque::new(),
        }
    }

    pub(crate) async fn send(&mut self, frame: &Value) -> Result<(), ProbeFailure> {
        let closed = || ProbeFailure::error(format!("{} closed its input", self.name));
        let stdin = self.stdin.as_mut().ok_or_else(closed)?;
        let line = format!("{frame}\n");
        match stdin.write_all(line.as_bytes()).await {
            Ok(()) => stdin.flush().await.map_err(|_| closed()),
            Err(_) => Err(closed()),
        }
    }

    /// The next frame for which `pick` gives a value. Other frames are dropped.
    pub(crate) async fn wait_for<T>(
        &mut self,
        mut pick: impl FnMut(Value) -> Option<T>,
    ) -> Result<T, ProbeFailure> {
        loop {
            while let Some(frame) = self.ready.pop_front() {
                if let Some(value) = pick(frame) {
                    return Ok(value);
                }
            }
            let mut buf = [0; 16 * 1024];
            let read = self.stdout.read(&mut buf).await.unwrap_or(0);
            if read == 0 {
                return Err(ProbeFailure::error(format!(
                    "{} ended without a usage answer",
                    self.name
                )));
            }
            let frames = self.decoder.push_bytes(&buf[..read]).map_err(|_| {
                ProbeFailure::error(format!("{} printed something other than JSON", self.name))
            })?;
            self.ready.extend(frames);
        }
    }

    /// Send a JSON-RPC request and wait for its answer: `Ok` with the result, `Err` with the
    /// error object. Codex leaves the `jsonrpc` member out and ignores it when present.
    pub(crate) async fn request(
        &mut self,
        id: u64,
        method: &str,
        params: Option<Value>,
    ) -> Result<Result<Value, Value>, ProbeFailure> {
        let mut frame = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": method });
        if let Some(params) = params {
            frame["params"] = params;
        }
        self.send(&frame).await?;
        self.wait_for(|mut frame| {
            // A request from the CLI can carry the same id, but it names a method.
            if frame.get("id").and_then(Value::as_u64) != Some(id) || frame.get("method").is_some()
            {
                return None;
            }
            match frame.get_mut("result") {
                Some(result) => Some(Ok(result.take())),
                None => Some(Err(frame
                    .get_mut("error")
                    .map(Value::take)
                    .unwrap_or_default())),
            }
        })
        .await
    }

    /// Close the CLI's input and give it time to end. Its output is read meanwhile, so that it
    /// never blocks on a full pipe.
    async fn finish(&mut self, child: &mut ManagedChild) {
        self.stdin = None;
        let _ = tokio::time::timeout(EXIT_WAIT, async {
            let mut sink = [0; 16 * 1024];
            while self.stdout.read(&mut sink).await.is_ok_and(|read| read > 0) {}
            while !child.has_leader_exited() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
    }
}

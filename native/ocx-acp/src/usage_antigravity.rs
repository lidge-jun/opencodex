//! Antigravity account quota, read through the official CLI's own usage commands.
//!
//! The probe runs `agy usage --json` and falls back to
//! `agy -p /usage --output-format json --print-timeout 25s`. It opens no token file and
//! calls no Google endpoint itself. Every child runs in a private empty workspace with an
//! allowlisted environment, and its process tree is gone before the probe returns.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::time::Instant;

use crate::binary::{
    VersionProbeResult, parse_agy_version, read_executable_identity, run_version_probe,
    version_at_least,
};
use crate::env::{ProxyConfig, agy_acp_network_env, current_host_env, host_lookup};
use crate::launch::WorkspaceGuard;
use crate::process::{LaunchSpec, ManagedChild, ReapOptions, TurnWorkspace, resolve_program};
use crate::usage_wire::now_ms;
use ocx_core_wasm::quota::{
    QuotaGroup, QuotaSource, QuotaStatus, UnifiedAccountQuota, UsageParseError,
    classify_usage_failure, parse_usage_output,
};

pub const ANTIGRAVITY_PROVIDER: &str = "antigravity";
/// First release that answers `-p /usage` locally. An older CLI could send it to a model
/// and spend quota, so it is never asked.
pub const AGY_USAGE_MIN_VERSION: (u32, u32, u32) = (1, 5, 20);
/// Time limit for the version check, the usage command, and its fallback together.
pub const DEFAULT_USAGE_BUDGET: Duration = Duration::from_secs(30);

const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const PRINT_TIMEOUT: &str = "25s";
const APP_DATA_DIR: &str = "antigravity-cli";
const MAX_USAGE_STDOUT_BYTES: usize = 256 * 1024;
const MAX_USAGE_STDERR_BYTES: usize = 32 * 1024;

#[derive(Clone)]
pub struct AntigravityUsageProbe {
    /// The `agy` executable: an absolute path, or a bare name looked up on `PATH`.
    pub binary: PathBuf,
    /// Child workspaces are never created inside this directory.
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    /// Directory of a named account profile. `None` reads the CLI's default login.
    pub profile: Option<PathBuf>,
    pub proxy: ProxyConfig,
    /// Replaces the process environment that children inherit from.
    pub host_env_override: Option<BTreeMap<String, String>>,
    /// Bounds all commands together. Confirming a killed process tree can add up to
    /// `reap.timeout`.
    pub budget: Duration,
    pub reap: ReapOptions,
}

/// Leaves out the environment and the proxy, because both can hold credentials.
impl fmt::Debug for AntigravityUsageProbe {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AntigravityUsageProbe")
            .field("binary", &self.binary)
            .field("profile", &self.profile)
            .field("budget", &self.budget)
            .finish_non_exhaustive()
    }
}

impl AntigravityUsageProbe {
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

    /// Check the account once. Every failure is a status with a fixed detail text.
    pub async fn run(&self) -> UnifiedAccountQuota {
        let (status, source, groups, detail) = match self.check().await {
            Ok((source, groups)) => (QuotaStatus::Ok, Some(source), groups, None),
            Err(failure) => (
                failure.status,
                failure.source,
                Vec::new(),
                Some(failure.detail),
            ),
        };
        UnifiedAccountQuota {
            provider: ANTIGRAVITY_PROVIDER.to_string(),
            status,
            source,
            checked_at_ms: now_ms(),
            groups,
            refused: None,
            detail,
            stale: false,
        }
    }

    async fn check(&self) -> Result<(QuotaSource, Vec<QuotaGroup>), Failure> {
        let deadline = Instant::now() + self.budget;
        // A missing profile must not fall back to the default login.
        let profile = match &self.profile {
            Some(dir) => Some(resolve_profile(dir)?),
            None => None,
        };
        let host_env = self
            .host_env_override
            .clone()
            .unwrap_or_else(current_host_env);
        let binary = locate(&self.binary, &host_env)
            .and_then(|path| read_executable_identity(&path))
            .ok_or_else(|| Failure::unavailable("Antigravity CLI not found"))?
            .path;
        self.require_usage_version(&binary, &host_env).await?;

        let workspace = TurnWorkspace::create(&self.opencodex_home, self.temp_root.as_deref())
            .map_err(|_| Failure::error("a private workspace could not be created"))?;
        let guard = WorkspaceGuard::new(workspace.clone());
        let result = self
            .query(&binary, &host_env, profile.as_deref(), &workspace, deadline)
            .await;
        // A process tree that could not be confirmed gone may still use its workspace.
        if matches!(&result, Err(failure) if failure.workspace_in_use) {
            guard.keep();
        }
        result
    }

    async fn require_usage_version(
        &self,
        binary: &Path,
        host_env: &BTreeMap<String, String>,
    ) -> Result<(), Failure> {
        let verdict = run_version_probe(
            binary,
            &self.opencodex_home,
            self.temp_root.as_deref(),
            host_env,
            VERSION_TIMEOUT.min(self.budget),
            self.reap,
        )
        .await;
        let version = match verdict {
            VersionProbeResult::Ok { version } | VersionProbeResult::TooOld { version } => version,
            VersionProbeResult::Unreadable => {
                return Err(Failure::unavailable(
                    "the Antigravity CLI version could not be read",
                ));
            }
        };
        if parse_agy_version(&version)
            .is_some_and(|found| version_at_least(found, AGY_USAGE_MIN_VERSION))
        {
            return Ok(());
        }
        let (major, minor, patch) = AGY_USAGE_MIN_VERSION;
        Err(Failure::unavailable(format!(
            "Antigravity CLI {major}.{minor}.{patch} or newer is required; found {version}"
        )))
    }

    async fn query(
        &self,
        binary: &Path,
        host_env: &BTreeMap<String, String>,
        profile: Option<&str>,
        workspace: &TurnWorkspace,
        deadline: Instant,
    ) -> Result<(QuotaSource, Vec<QuotaGroup>), Failure> {
        let mut env = agy_acp_network_env(&workspace.tmp, &self.proxy, host_env)
            .map_err(|err| Failure::error(err.message))?;
        if let Some(dir) = profile {
            // A named profile keeps its login in its own directory. The default login may be
            // in the OS keychain, where forcing file storage would make it look signed out.
            env.insert("GEMINI_HOME".to_string(), dir.to_string());
            env.insert(
                "AGY_CLI_FORCE_FILE_TOKEN_STORAGE".to_string(),
                "true".to_string(),
            );
        }
        let mut last = Failure::error("the Antigravity usage command failed");
        for source in [QuotaSource::AgyUsageJson, QuotaSource::AgyPrintUsage] {
            let spec = LaunchSpec {
                program: binary.to_path_buf(),
                args: usage_args(source, profile),
                cwd: workspace.dir.clone(),
                env: env.clone(),
            };
            let output = run_bounded(&spec, deadline, self.reap).await?;
            let status = match parse_usage_output(&output.stdout, source) {
                Ok(groups) if output.success => return Ok((source, groups)),
                Err(UsageParseError::ModelTurn) => {
                    return Err(Failure::error(
                        "the Antigravity CLI ran a model turn instead of the usage command",
                    )
                    .from(source));
                }
                _ => classify_usage_failure(&output.stdout, &output.stderr),
            };
            let failure = match status {
                QuotaStatus::NeedsLogin => {
                    Failure::new(status, "the Antigravity account is not signed in")
                }
                QuotaStatus::NotEligible => {
                    Failure::new(status, "the account is not eligible for Antigravity")
                }
                _ => Failure::error("the Antigravity CLI returned no usage answer"),
            };
            last = failure.from(source);
            // Another command cannot change the state of the account.
            if status != QuotaStatus::Error {
                break;
            }
        }
        Err(last)
    }
}

#[derive(Debug)]
struct Failure {
    status: QuotaStatus,
    source: Option<QuotaSource>,
    detail: String,
    workspace_in_use: bool,
}

impl Failure {
    fn new(status: QuotaStatus, detail: impl Into<String>) -> Self {
        Self {
            status,
            source: None,
            detail: detail.into(),
            workspace_in_use: false,
        }
    }

    fn unavailable(detail: impl Into<String>) -> Self {
        Self::new(QuotaStatus::Unavailable, detail)
    }

    fn error(detail: impl Into<String>) -> Self {
        Self::new(QuotaStatus::Error, detail)
    }

    fn from(mut self, source: QuotaSource) -> Self {
        self.source = Some(source);
        self
    }
}

/// Arguments of one usage command, scoped to `profile` when there is one. These top-level
/// flags are spelled with underscores, unlike the ones of `agy acp`.
fn usage_args(source: QuotaSource, profile: Option<&str>) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(dir) = profile {
        args.extend(["--gemini_dir", dir, "--app_data_dir", APP_DATA_DIR]);
    }
    if source == QuotaSource::AgyUsageJson {
        args.extend(["usage", "--json"]);
    } else {
        args.extend([
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            PRINT_TIMEOUT,
        ]);
    }
    args.into_iter().map(str::to_string).collect()
}

/// Children run in their own directory, so a relative profile is resolved here. The path is
/// not canonicalized, because Windows would turn it into a verbatim path.
fn resolve_profile(dir: &Path) -> Result<String, Failure> {
    std::path::absolute(dir)
        .ok()
        .filter(|path| path.is_dir())
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| Failure::unavailable("the Antigravity profile directory is not usable"))
}

/// Windows needs its own search: the shared resolver leaves a bare name alone there, which
/// would then mean a file in the current directory.
fn locate(binary: &Path, host_env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let search = host_lookup(host_env, "PATH").map(OsStr::new);
    if cfg!(windows) && !binary.is_absolute() {
        find_exe(binary, search?)
    } else {
        resolve_program(binary, search, None).ok()
    }
}

pub(crate) fn find_exe(name: &Path, search: &OsStr) -> Option<PathBuf> {
    if name.file_name() != Some(name.as_os_str()) {
        return None;
    }
    let mut file = name.as_os_str().to_os_string();
    if !name
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        file.push(".exe");
    }
    std::env::split_paths(search)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&file))
        .find(|path| path.is_file())
}

struct CommandOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Run one command to its end or to `deadline`, then confirm its process tree is gone.
async fn run_bounded(
    spec: &LaunchSpec,
    deadline: Instant,
    reap: ReapOptions,
) -> Result<CommandOutput, Failure> {
    let timed_out = || Failure::unavailable("the Antigravity usage check timed out");
    if Instant::now() >= deadline {
        return Err(timed_out());
    }
    let mut child = ManagedChild::spawn_capturing_stderr(spec, MAX_USAGE_STDERR_BYTES)
        .map_err(|_| Failure::unavailable("the Antigravity CLI could not be started"))?;
    drop(child.take_stdin());
    let stdout = child.take_stdout();
    let read = tokio::time::timeout_at(deadline, async {
        let mut buf = Vec::new();
        if let Some(out) = stdout {
            // One byte over the limit tells an oversized answer from a full one.
            let limit = MAX_USAGE_STDOUT_BYTES as u64 + 1;
            out.take(limit).read_to_end(&mut buf).await.ok()?;
        }
        if buf.len() > MAX_USAGE_STDOUT_BYTES {
            return None;
        }
        // Observe the exit without reaping, so the group is signalled while its ID is held.
        while !child.has_leader_exited() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Some(buf)
    })
    .await;
    let reap = ReapOptions {
        grace: Duration::ZERO,
        ..reap
    };
    let exit = child.reap_process_tree(reap).await.map_err(|_| Failure {
        workspace_in_use: true,
        ..Failure::error("the Antigravity CLI process could not be cleaned up")
    })?;
    let stdout = read
        .map_err(|_| timed_out())?
        .ok_or_else(|| Failure::error("the Antigravity usage answer could not be read"))?;
    Ok(CommandOutput {
        success: exit.is_some_and(|status| status.success()),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: child.captured_stderr(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn exe_lookup_uses_only_absolute_path_entries() {
        let root = std::env::temp_dir().join(format!("ocx-acp-find-exe-{}", std::process::id()));
        let (decoy, full) = (root.join("decoy"), root.join("full"));
        for dir in [&decoy, &full] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("agy.exe"), "").unwrap();
        }
        std::fs::write(full.join("agy-1.6.exe"), "").unwrap();
        // A relative entry that does lead to a match, climbing from the working directory.
        let depth = std::env::current_dir().unwrap().components().count() - 1;
        let climb: PathBuf = std::iter::repeat_n("..", depth).collect();
        let relative = climb.join(decoy.strip_prefix("/").unwrap());
        assert!(relative.join("agy.exe").is_file());
        let search = std::env::join_paths([&relative, &root, &full]).unwrap();
        let results = ["agy", "agy.exe", "agy-1.6", "other", "../full/agy"]
            .map(|name| find_exe(Path::new(name), &search));
        std::fs::remove_dir_all(&root).unwrap();
        let agy = Some(full.join("agy.exe"));
        assert_eq!(
            results,
            [agy.clone(), agy, Some(full.join("agy-1.6.exe")), None, None]
        );
    }

    #[test]
    fn both_commands_scope_a_named_profile() {
        assert_eq!(
            usage_args(QuotaSource::AgyUsageJson, None),
            ["usage", "--json"]
        );
        assert_eq!(
            usage_args(QuotaSource::AgyUsageJson, Some("/profiles/work")).join(" "),
            "--gemini_dir /profiles/work --app_data_dir antigravity-cli usage --json"
        );
        assert_eq!(
            usage_args(QuotaSource::AgyPrintUsage, Some("/profiles/work")).join(" "),
            "--gemini_dir /profiles/work --app_data_dir antigravity-cli \
             -p /usage --output-format json --print-timeout 25s"
        );
    }
}

//! Antigravity CLI binary identity, version parsing, and cached `--version` probe.
//!
//! Mirrors `src/adapters/agy-acp/binary.ts`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use tokio::io::AsyncReadExt;

use crate::env::agy_acp_probe_env;
use crate::launch::WorkspaceGuard;
use crate::process::{LaunchSpec, ManagedChild, ReapOptions, TurnWorkspace, resolve_program};

pub const AGY_ACP_MIN_VERSION: (u32, u32, u32) = (1, 5, 3);
pub const MAX_AGY_VERSION_OUTPUT_LENGTH: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutableIdentity {
    pub path: PathBuf,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VersionProbeResult {
    Ok { version: String },
    TooOld { version: String },
    Unreadable,
}

/// Read canonical path and file identity (`dev`, `ino`, `len`, `mtime`, `ctime`) so a replaced
/// binary invalidates any cached version verdict. Bare names resolve via `PATH`.
pub fn read_executable_identity(binary: &Path) -> Option<ExecutableIdentity> {
    let resolved = if binary.is_absolute() {
        binary.to_path_buf()
    } else {
        let host_path = std::env::var_os("PATH");
        resolve_program(binary, host_path.as_deref(), None).ok()?
    };
    let path = std::fs::canonicalize(&resolved).ok()?;
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (dev, ino, ctime, ctime_ns) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
    };
    #[cfg(not(unix))]
    let (dev, ino, ctime, ctime_ns) = (0u64, 0u64, 0i64, 0i64);

    let fingerprint = format!(
        "{}\0{dev}\0{ino}\0{}\0{mtime_ns}\0{ctime}.{ctime_ns}",
        path.display(),
        meta.len()
    );
    Some(ExecutableIdentity { path, fingerprint })
}

/// Parse `agy --version` output: a single line matching `(v|agy_acp_server_)?X.Y.Z(-pre)?(+build)?`.
pub fn parse_agy_version(output: &str) -> Option<(u32, u32, u32)> {
    if output.len() > MAX_AGY_VERSION_OUTPUT_LENGTH {
        return None;
    }
    let trimmed = output.trim();
    let rest = trimmed
        .strip_prefix("agy_acp_server_")
        .or_else(|| trimmed.strip_prefix('v'))
        .unwrap_or(trimmed);

    // Split optional `+build` first (at most one `+`), then optional `-prerelease`.
    let (before_build, build) = match rest.split_once('+') {
        Some((head, tail)) => (head, Some(tail)),
        None => (rest, None),
    };
    if let Some(b) = build
        && !is_valid_semver_section(b)
    {
        return None;
    }
    let (core, prerelease) = match before_build.split_once('-') {
        Some((head, tail)) => (head, Some(tail)),
        None => (before_build, None),
    };
    if let Some(pre) = prerelease
        && !is_valid_semver_section(pre)
    {
        return None;
    }

    let mut parts = core.split('.');
    let major = parse_component(parts.next()?)?;
    let minor = parse_component(parts.next()?)?;
    let patch = parse_component(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_component(s: &str) -> Option<u32> {
    if s.is_empty() || s.len() > 4 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn is_valid_semver_section(section: &str) -> bool {
    !section.is_empty()
        && section.split('.').all(|seg| {
            !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub const fn version_at_least(found: (u32, u32, u32), min: (u32, u32, u32)) -> bool {
    if found.0 != min.0 {
        return found.0 > min.0;
    }
    if found.1 != min.1 {
        return found.1 > min.1;
    }
    found.2 >= min.2
}

/// Execute `binary --version` in a private offline workspace with `agy_acp_probe_env`.
pub async fn run_version_probe(
    binary: &Path,
    opencodex_home: &Path,
    temp_root: Option<&Path>,
    host_env: &BTreeMap<String, String>,
    timeout: Duration,
    reap_opts: ReapOptions,
) -> VersionProbeResult {
    if reap_opts.timeout.is_zero() {
        return VersionProbeResult::Unreadable;
    }
    let Some(initial) = read_executable_identity(binary) else {
        return VersionProbeResult::Unreadable;
    };
    let Ok(workspace) = TurnWorkspace::create(opencodex_home, temp_root) else {
        return VersionProbeResult::Unreadable;
    };
    let env = agy_acp_probe_env(&workspace.tmp, host_env);
    let spec = LaunchSpec {
        program: initial.path.clone(),
        args: vec!["--version".to_string()],
        cwd: workspace.dir.clone(),
        env,
    };
    let guard = WorkspaceGuard::new(workspace);
    let Ok(mut child) = ManagedChild::spawn(&spec) else {
        if let Some(workspace) = guard.release() {
            let _ = workspace.remove_after_spawn_error().await;
        }
        return VersionProbeResult::Unreadable;
    };
    // Close stdin immediately so `--version` never blocks on input.
    let _ = child.take_stdin();
    let stdout = child.take_stdout();

    let raw_output = tokio::time::timeout(timeout, async {
        let mut buf = Vec::new();
        if let Some(mut out) = stdout {
            let mut chunk = [0u8; 1024];
            loop {
                match out.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() + n > MAX_AGY_VERSION_OUTPUT_LENGTH {
                            return None;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    Err(_) => return None,
                }
            }
        }
        // Observe exit WITHOUT reaping so reap_process_tree safely signals the pinned PGID first.
        while !child.has_leader_exited() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        String::from_utf8(buf).ok()
    })
    .await
    .ok()
    .flatten();

    let reap_res = child.reap_process_tree(reap_opts).await;
    let output = match reap_res {
        Ok(Some(status)) if status.success() => raw_output,
        Ok(_) => None,
        Err(_) => {
            guard.keep();
            return VersionProbeResult::Unreadable;
        }
    };
    drop(guard);

    if read_executable_identity(binary)
        .as_ref()
        .map(|i| &i.fingerprint)
        != Some(&initial.fingerprint)
    {
        return VersionProbeResult::Unreadable;
    }

    let Some(raw) = output else {
        return VersionProbeResult::Unreadable;
    };
    let Some(parsed) = parse_agy_version(&raw) else {
        return VersionProbeResult::Unreadable;
    };
    let version = format!("{}.{}.{}", parsed.0, parsed.1, parsed.2);
    if version_at_least(parsed, AGY_ACP_MIN_VERSION) {
        VersionProbeResult::Ok { version }
    } else {
        VersionProbeResult::TooOld { version }
    }
}

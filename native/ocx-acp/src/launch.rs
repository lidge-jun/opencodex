//! Safe process launch primitives: crate-wide spawn lock, Unix absolute program
//! pre-resolution, `ETXTBSY` retry, and isolated private workspaces.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The Claude module from goat2 looks for its helper here.
pub(crate) use crate::port_seams::launch_parse as parse;

const TEXT_BUSY_PAUSES: [Duration; 2] = [Duration::ZERO, Duration::from_millis(5)];

static SPAWN_LOCK: Mutex<()> = Mutex::new(());
static WORKSPACE_SEQ: AtomicU64 = AtomicU64::new(1);

thread_local! {
    static SPAWN_HELD: Cell<bool> = const { Cell::new(false) };
}

struct SpawnHeldGuard;

impl SpawnHeldGuard {
    fn enter() -> Self {
        if SPAWN_HELD.with(|held| held.replace(true)) {
            panic!("ocx-acp spawn_locked: nested spawn call on the same thread");
        }
        Self
    }
}

impl Drop for SpawnHeldGuard {
    fn drop(&mut self) {
        SPAWN_HELD.with(|held| held.set(false));
    }
}

/// Run a single child spawn under the crate-wide spawn lock to prevent macOS CLOEXEC FD leaks.
pub fn spawn_locked<T>(spawn: impl FnOnce() -> T) -> T {
    let _mark = SpawnHeldGuard::enter();
    let _guard = SPAWN_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    spawn()
}

/// Pre-resolve `program` to an absolute path on Unix so std stays on `posix_spawn`
/// even when child `PATH` differs or `cwd` is set.
pub fn resolve_program(
    program: &Path,
    child_path: Option<&OsStr>,
    cwd: Option<&Path>,
) -> io::Result<PathBuf> {
    let text = program.as_os_str();
    if !cfg!(unix) || program.is_absolute() || text.is_empty() {
        return Ok(program.to_path_buf());
    }
    let child_cwd = || -> io::Result<PathBuf> {
        match cwd {
            Some(dir) if dir.is_absolute() => Ok(dir.to_path_buf()),
            Some(dir) => Ok(std::env::current_dir()?.join(dir)),
            None => std::env::current_dir(),
        }
    };
    if text.to_string_lossy().contains('/') {
        return Ok(child_cwd()?.join(program));
    }
    let default_path = OsString::from("/usr/bin:/bin");
    let search = child_path.unwrap_or(default_path.as_os_str());
    let mut denied = false;
    for entry in std::env::split_paths(search) {
        let dir = if entry.as_os_str().is_empty() {
            child_cwd()?
        } else if entry.is_relative() {
            child_cwd()?.join(entry)
        } else {
            entry
        };
        let candidate = dir.join(program);
        match check_executable(&candidate) {
            Candidate::Runs => return Ok(candidate),
            Candidate::Denied => denied = true,
            Candidate::Missing => {}
        }
    }
    Err(if denied {
        io::Error::new(io::ErrorKind::PermissionDenied, "program is not executable")
    } else {
        io::Error::new(io::ErrorKind::NotFound, "program not found on PATH")
    })
}

enum Candidate {
    Runs,
    Denied,
    Missing,
}

fn check_executable(path: &Path) -> Candidate {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => return Candidate::Denied,
        Err(_) => return Candidate::Missing,
    };
    if !meta.is_file() {
        return Candidate::Denied;
    }
    #[cfg(unix)]
    {
        match rustix::fs::access(path, rustix::fs::Access::EXEC_OK) {
            Ok(()) => Candidate::Runs,
            Err(_) => Candidate::Denied,
        }
    }
    #[cfg(not(unix))]
    {
        Candidate::Runs
    }
}

pub(crate) fn spawn_retrying_text_busy<T>(
    mut spawn: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    for pause in TEXT_BUSY_PAUSES {
        match spawn_locked(&mut spawn) {
            Err(err) if err.kind() == io::ErrorKind::ExecutableFileBusy => {
                if pause.is_zero() {
                    std::thread::yield_now();
                } else {
                    std::thread::sleep(pause);
                }
            }
            done => return done,
        }
    }
    spawn_locked(spawn)
}

fn is_inside(child: &Path, parent: &Path) -> bool {
    child == parent || child.starts_with(parent)
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir(path)
    }
}

/// Private per-turn workspace guaranteed to live outside `opencodex_home` with `0700` mode on Unix.
#[derive(Debug, Clone)]
pub struct TurnWorkspace {
    pub dir: PathBuf,
    pub tmp: PathBuf,
}

impl TurnWorkspace {
    pub fn create(opencodex_home: &Path, temp_root: Option<&Path>) -> io::Result<Self> {
        let base_raw = temp_root
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir);
        let root = std::fs::canonicalize(&base_raw)?;
        let home_real =
            std::fs::canonicalize(opencodex_home).unwrap_or_else(|_| opencodex_home.to_path_buf());
        if is_inside(&root, &home_real) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "agy acp workspace would be inside the OpenCodex home",
            ));
        }

        let seq = WORKSPACE_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let created = root.join(format!("ocx-agy-acp-{pid}-{seq}-{nanos}"));
        create_private_dir(&created)?;

        let result = (|| -> io::Result<Self> {
            let dir = std::fs::canonicalize(&created)?;
            if is_inside(&dir, &home_real) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "agy acp workspace would be inside the OpenCodex home",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            }
            let tmp = dir.join(".tmp");
            create_private_dir(&tmp)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(Self { dir, tmp })
        })();

        if result.is_err() {
            let _ = std::fs::remove_dir_all(&created);
        }
        result
    }

    /// Remove workspace directory, treating ONLY `NotFound` as successful absence.
    /// Never uses `Path::exists()`, which would mask `PermissionDenied` on an unreadable parent.
    pub fn remove(&self) -> io::Result<()> {
        let mut last_err = None;
        for attempt in 0..3 {
            match std::fs::remove_dir_all(&self.dir) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(err) => {
                    last_err = Some(err);
                    if attempt < 2 {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| io::Error::other("workspace cleanup failed")))
    }

    pub(crate) async fn remove_after_spawn_error(self) -> io::Result<()> {
        #[cfg(windows)]
        {
            // Job assignment can fail after creation. The suspended child is terminated
            // asynchronously and Windows may briefly keep its current directory in use.
            tokio::task::spawn_blocking(move || {
                let mut result = self.remove();
                for delay_ms in [50, 100, 200] {
                    if result.is_ok() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(delay_ms));
                    result = self.remove();
                }
                result
            })
            .await
            .map_err(io::Error::other)?
        }
        #[cfg(not(windows))]
        self.remove()
    }
}

/// Removes a probe workspace when it goes out of scope, also when the probe's future is
/// dropped. Declare it before the child, so that the child is killed first.
pub(crate) struct WorkspaceGuard(Option<TurnWorkspace>);

impl WorkspaceGuard {
    pub(crate) fn new(workspace: TurnWorkspace) -> Self {
        Self(Some(workspace))
    }

    /// Leave the workspace on disk because a process may still use it.
    pub(crate) fn keep(self) {
        let _ = self.release();
    }

    /// Hand the workspace back for a different cleanup.
    pub(crate) fn release(mut self) -> Option<TurnWorkspace> {
        self.0.take()
    }
}

impl Drop for WorkspaceGuard {
    fn drop(&mut self) {
        if let Some(workspace) = &self.0 {
            let _ = workspace.remove();
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    #[tokio::test]
    async fn failed_launch_waits_for_a_delayed_windows_handle_release() {
        let root = std::env::temp_dir();
        let workspace = TurnWorkspace::create(&root.join("ocx-home"), Some(&root)).unwrap();
        let handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(workspace.dir.join("held"))
            .unwrap();
        let cleanup = workspace.clone();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            drop(handle);
        });
        let result = workspace.remove_after_spawn_error().await;
        release.join().unwrap();
        let removed = !cleanup.dir.try_exists().unwrap();
        cleanup.remove().unwrap();
        result.unwrap();
        assert!(removed);
    }
}

#[derive(Debug, Clone)]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy)]
pub struct ReapOptions {
    pub grace: Duration,
    pub timeout: Duration,
}

impl Default for ReapOptions {
    fn default() -> Self {
        Self {
            grace: Duration::from_secs(2),
            timeout: Duration::from_secs(5),
        }
    }
}

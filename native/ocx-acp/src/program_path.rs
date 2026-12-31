// Trimmed copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-acp/src/process.rs (MIT).
// Left out: everything except the search for the program to start.
// Changed: std's own split of PATH, rustix for the access check, and errors with a text.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};

/// Pre-resolve `program` to an absolute path on Unix so std stays on `posix_spawn`
/// even when child `PATH` differs or `cwd` is set.
pub(crate) fn resolve_program(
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

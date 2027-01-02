use crate::error::CredentialError;
use crate::hash::random_hex;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

const SQLITE_SIDECAR_SUFFIXES: &[&str] = &["-journal", "-wal", "-shm"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathPresence {
    Absent,
    RegularFile,
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), CredentialError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CredentialError::Io(format!(
                    "refusing symlink directory: {}",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(CredentialError::Io(format!(
                    "path is not a directory: {}",
                    dir.display()
                )));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dir).map_err(|create_err| {
                CredentialError::Io(format!("create_dir_all {}: {create_err}", dir.display()))
            })?;
        }
        Err(err) => {
            return Err(CredentialError::Io(format!(
                "lstat dir {}: {err}",
                dir.display()
            )));
        }
    }
    #[cfg(unix)]
    {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|err| CredentialError::Io(format!("chmod 0700 {}: {err}", dir.display())))?;
    }
    Ok(())
}

/// Inspects `path` via `lstat` without following symlinks. Rejects symlinks, non-regular files,
/// and hard-linked files (`nlink > 1` on Unix). Only `NotFound` is treated as absent.
pub fn inspect_private_file(path: &Path) -> Result<PathPresence, CredentialError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(CredentialError::Io(format!(
            "refusing symlink path: {}",
            path.display()
        ))),
        Ok(meta) if !meta.file_type().is_file() => Err(CredentialError::Io(format!(
            "refusing non-regular file path: {}",
            path.display()
        ))),
        #[cfg(unix)]
        Ok(meta) if meta.nlink() > 1 => Err(CredentialError::Io(format!(
            "refusing hard-linked file path: {}",
            path.display()
        ))),
        Ok(_) => Ok(PathPresence::RegularFile),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(PathPresence::Absent),
        Err(err) => Err(CredentialError::Io(format!(
            "lstat {}: {err}",
            path.display()
        ))),
    }
}

pub fn assert_not_symlink(path: &Path) -> Result<(), CredentialError> {
    let _ = inspect_private_file(path)?;
    Ok(())
}

pub fn assert_private_sqlite_path(path: &Path) -> Result<PathPresence, CredentialError> {
    let presence = inspect_private_file(path)?;
    let raw = path.as_os_str();
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let mut sidecar = raw.to_os_string();
        sidecar.push(suffix);
        let _ = inspect_private_file(Path::new(&sidecar))?;
    }
    Ok(presence)
}

/// Pre-creates a private `0600` SQLite file atomically before SQLite opens it so no world-readable
/// window exists. Returns `true` if this call created the file.
pub fn prepare_private_sqlite_file(path: &Path) -> Result<bool, CredentialError> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    if assert_private_sqlite_path(path)? == PathPresence::RegularFile {
        harden_file_0600(path)?;
        return Ok(false);
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    match opts.open(path) {
        Ok(file) => {
            harden_open_file_0600(&file, path)?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = assert_private_sqlite_path(path)?;
            harden_file_0600(path)?;
            Ok(false)
        }
        Err(err) => Err(CredentialError::Io(format!(
            "create private sqlite {}: {err}",
            path.display()
        ))),
    }
}

pub fn harden_file_0600(path: &Path) -> Result<(), CredentialError> {
    if inspect_private_file(path)? == PathPresence::RegularFile {
        #[cfg(unix)]
        {
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
                CredentialError::Io(format!("chmod 0600 {}: {err}", path.display()))
            })?;
        }
    }
    Ok(())
}

pub fn harden_open_file_0600(file: &File, path: &Path) -> Result<(), CredentialError> {
    #[cfg(unix)]
    {
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|err| CredentialError::Io(format!("fchmod 0600 {}: {err}", path.display())))?;
    }
    #[cfg(not(unix))]
    {
        let _ = (file, path);
    }
    Ok(())
}

pub fn sync_parent_dir(path: &Path) -> Result<(), CredentialError> {
    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            let dir = File::open(parent).map_err(|err| {
                CredentialError::Io(format!("open dir {}: {err}", parent.display()))
            })?;
            dir.sync_all().map_err(|err| {
                CredentialError::Io(format!("fsync dir {}: {err}", parent.display()))
            })?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

pub fn open_private_rw_file(path: &Path) -> Result<File, CredentialError> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    assert_not_symlink(path)?;
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let file = opts
        .open(path)
        .map_err(|err| CredentialError::Io(format!("open {}: {err}", path.display())))?;
    harden_open_file_0600(&file, path)?;
    Ok(file)
}

pub fn atomic_write_0600_durable(path: &Path, bytes: &[u8]) -> Result<(), CredentialError> {
    let parent = path.parent().ok_or_else(|| {
        CredentialError::InvalidInput(format!("path has no parent directory: {}", path.display()))
    })?;
    ensure_private_dir(parent)?;
    assert_not_symlink(path)?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            CredentialError::InvalidInput(format!("invalid file name: {}", path.display()))
        })?;
    let tmp_path = temp_sibling_path(parent, file_name)?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut tmp = opts
        .open(&tmp_path)
        .map_err(|err| CredentialError::Io(format!("create temp {}: {err}", tmp_path.display())))?;

    let write_res = (|| -> Result<(), CredentialError> {
        harden_open_file_0600(&tmp, &tmp_path)?;
        tmp.write_all(bytes).map_err(|err| {
            CredentialError::Io(format!("write temp {}: {err}", tmp_path.display()))
        })?;
        tmp.sync_all().map_err(|err| {
            CredentialError::Io(format!("fsync temp {}: {err}", tmp_path.display()))
        })?;
        Ok(())
    })();

    drop(tmp);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CredentialError::Io(format!(
            "rename {} -> {}: {err}",
            tmp_path.display(),
            path.display()
        )));
    }

    sync_parent_dir(path)?;
    Ok(())
}

fn temp_sibling_path(parent: &Path, file_name: &str) -> Result<PathBuf, CredentialError> {
    let suffix = random_hex(8)?;
    Ok(parent.join(format!(".{file_name}.tmp.{suffix}")))
}

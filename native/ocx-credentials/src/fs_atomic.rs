use crate::error::CredentialError;
use crate::hash::random_hex;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub fn ensure_private_dir(dir: &Path) -> Result<(), CredentialError> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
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
    } else {
        fs::create_dir_all(dir).map_err(|err| {
            CredentialError::Io(format!("create_dir_all {}: {err}", dir.display()))
        })?;
    }
    #[cfg(unix)]
    {
        let perms = fs::Permissions::from_mode(0o700);
        fs::set_permissions(dir, perms)
            .map_err(|err| CredentialError::Io(format!("chmod 0700 {}: {err}", dir.display())))?;
    }
    Ok(())
}

pub fn assert_not_symlink(path: &Path) -> Result<(), CredentialError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(CredentialError::Io(format!(
            "refusing symlink path: {}",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(CredentialError::Io(format!(
            "lstat {}: {err}",
            path.display()
        ))),
    }
}

pub fn harden_file_0600(path: &Path) -> Result<(), CredentialError> {
    assert_not_symlink(path)?;
    #[cfg(unix)]
    {
        if path.exists() {
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
                CredentialError::Io(format!("chmod 0600 {}: {err}", path.display()))
            })?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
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
    harden_file_0600(path)?;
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

    #[cfg(unix)]
    {
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(CredentialError::Io(format!(
                "chmod 0600 temp {}: {err}",
                tmp_path.display()
            )));
        }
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

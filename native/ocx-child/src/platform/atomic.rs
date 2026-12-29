use std::fs;
#[cfg(unix)]
use std::fs::File;
#[cfg(not(windows))]
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(windows)]
use super::windows_private_acl;
use super::{random_hex, reject_symlink};

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    reject_symlink(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder
                .create(dir)
                .map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
        }
        reject_symlink(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("failed to chmod 0700 {}: {e}", dir.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
        reject_symlink(dir)?;
        #[cfg(windows)]
        windows_private_acl::harden_and_verify(dir, true)?;
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn sync_parent_directory(parent: &Path) -> Result<(), String> {
    let directory =
        File::open(parent).map_err(|e| format!("failed to open parent directory: {e}"))?;
    directory
        .sync_all()
        .map_err(|e| format!("failed to sync parent directory: {e}"))
}

pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    ensure_private_dir(parent)?;
    reject_symlink(path)?;
    let nonce = random_hex(8)?;
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state");
    let tmp = parent.join(format!(".{file_name}.tmp.{}.{nonce}", std::process::id()));
    replace_file(path, parent, tmp, bytes, 0o600)
}

pub fn write_regular_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    reject_symlink(path)?;
    #[cfg(unix)]
    let preserved_mode = fs::metadata(path).ok().map(|m| {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o777
    });
    let nonce = random_hex(8)?;
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(
        ".{file_name}.ocx-child.tmp.{}.{nonce}",
        std::process::id()
    ));
    #[cfg(unix)]
    let mode = preserved_mode.unwrap_or(0o600);
    #[cfg(not(unix))]
    let mode = 0o600;
    replace_file(path, parent, tmp, bytes, mode)
}

fn replace_file(
    path: &Path,
    _parent: &Path,
    tmp: PathBuf,
    bytes: &[u8],
    _unix_mode: u32,
) -> Result<(), String> {
    #[cfg(windows)]
    let mut f = windows_private_acl::create_private_file(&tmp)?;
    #[cfg(not(windows))]
    let mut f = {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(_unix_mode);
        }
        opts.open(&tmp)
            .map_err(|e| format!("failed to create temp file {}: {e}", tmp.display()))?
    };
    if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed writing {}: {e}", tmp.display()));
    }
    drop(f);
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!(
            "failed renaming {} -> {}: {e}",
            tmp.display(),
            path.display()
        ));
    }
    #[cfg(unix)]
    sync_parent_directory(_parent)?;
    Ok(())
}

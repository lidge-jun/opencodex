//! Cross-platform private directory, file permission, atomic write, and hashing primitives.
#![forbid(unsafe_code)]

use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn ensure_private_dir(path: &Path) -> io::Result<()> {
    ensure_not_symlink(path)?;
    fs::create_dir_all(path)?;
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing non-directory or symbolic link at storage directory",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub fn ensure_no_symlink_components(root: &Path, target: &Path) -> io::Result<()> {
    ensure_not_symlink(root)?;
    let rel = target.strip_prefix(root).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "storage path escapes root directory",
        )
    })?;
    let mut current = root.to_path_buf();
    for component in rel.components() {
        current.push(component);
        ensure_not_symlink(&current)?;
    }
    Ok(())
}

pub fn set_private_file_permissions(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

pub fn ensure_not_symlink(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "refusing symbolic link at storage path",
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

pub fn file_size(path: &Path) -> io::Result<Option<u64>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(meta.len())),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub fn sync_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        let dir = File::open(path)?;
        dir.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => {
            ensure_private_dir(dir)?;
            dir
        }
        Some(_) => Path::new("."),
        None => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "target path has no parent directory",
            ));
        }
    };
    ensure_not_symlink(path)?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let pid = std::process::id();
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));

    let write_result = (|| -> io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp_path, path)?;
        sync_dir(parent)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    write_result
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    encode_lower_hex(&digest)
}

pub fn sha256_lf_normalized(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    sha256_bytes(normalized.as_bytes())
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    Ok(encode_lower_hex(&digest))
}

fn encode_lower_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn atomic_write_creates_private_file_and_hashes_match() {
        let dir = tempdir().expect("tempdir");
        let target = dir.path().join("nested").join("state.bin");
        let payload = b"hello\nworld\n";
        atomic_write_private(&target, payload).expect("atomic write");

        assert_eq!(fs::read(&target).expect("read"), payload);
        assert_eq!(
            sha256_file(&target).expect("sha256_file"),
            sha256_bytes(payload)
        );
        assert_eq!(
            file_size(&target).expect("size"),
            Some(payload.len() as u64)
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::metadata(&target).expect("meta").permissions().mode() & 0o777;
            let dir_mode = fs::metadata(target.parent().expect("parent"))
                .expect("dir meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(file_mode, 0o600);
            assert_eq!(dir_mode, 0o700);
        }
    }

    #[test]
    fn lf_normalized_sha256_matches_crlf_and_lf() {
        let lf = "CREATE TABLE a (id INTEGER) STRICT;\n";
        let crlf = "CREATE TABLE a (id INTEGER) STRICT;\r\n";
        assert_eq!(sha256_lf_normalized(lf), sha256_lf_normalized(crlf));
        assert_eq!(sha256_lf_normalized(lf), sha256_bytes(lf.as_bytes()));
    }

    #[test]
    fn file_size_returns_none_for_missing_path() {
        let dir = tempdir().expect("tempdir");
        assert_eq!(
            file_size(&dir.path().join("absent.db")).expect("size"),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_not_symlink_rejects_symlink() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().expect("tempdir");
        let real = dir.path().join("real.db");
        let link = dir.path().join("link.db");
        fs::write(&real, b"data").expect("write");
        symlink(&real, &link).expect("symlink");

        assert!(ensure_not_symlink(&real).is_ok());
        assert!(ensure_not_symlink(&link).is_err());
    }
}

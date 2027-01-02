use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "dragonfly"
))]
const O_NOFOLLOW: i32 = 0x0100;

#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "m68k"
    )
))]
const O_NOFOLLOW: i32 = 0x8000;

#[cfg(any(
    all(
        any(target_os = "linux", target_os = "android"),
        not(any(
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "m68k"
        ))
    ),
    target_os = "solaris",
    target_os = "illumos"
))]
const O_NOFOLLOW: i32 = 0x2_0000;

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

pub(crate) fn sha256_parts_hex(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hex_encode(&hasher.finalize())
}

pub(crate) fn csprng_bytes(out: &mut [u8]) -> io::Result<()> {
    getrandom::fill(out).map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))
}

pub(crate) fn csprng_hex(byte_len: usize) -> io::Result<String> {
    let mut buf = vec![0u8; byte_len];
    csprng_bytes(&mut buf)?;
    Ok(hex_encode(&buf))
}

pub(crate) fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

pub(crate) fn reject_symlink(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "refusing symlinked path",
        )),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

pub(crate) fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    reject_symlink(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(dir)?;
        }
        reject_symlink(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
        reject_symlink(dir)?;
    }
    Ok(())
}

pub(crate) fn sync_dir_best_effort(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(file) = File::open(dir) {
            let _ = file.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

fn open_nofollow_opts(opts: &mut OpenOptions) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
}

#[derive(Debug)]
pub(crate) enum SafeReadError {
    NotFound,
    TooLarge,
    InsecureOrSymlink,
    Io,
}

/// Open a regular file with `O_NOFOLLOW` / `FILE_FLAG_OPEN_REPARSE_POINT`, verify `(dev, ino)`
/// TOCTOU identity, optional `0600` mode, and read up to `max_bytes`.
pub(crate) fn read_regular_nofollow(
    path: &Path,
    max_bytes: u64,
    require_private_mode: bool,
) -> Result<Vec<u8>, SafeReadError> {
    let lmeta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(SafeReadError::NotFound),
        Err(_) => return Err(SafeReadError::Io),
    };
    if is_symlink_or_reparse(&lmeta) || !lmeta.file_type().is_file() {
        return Err(SafeReadError::InsecureOrSymlink);
    }
    if lmeta.len() > max_bytes {
        return Err(SafeReadError::TooLarge);
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    open_nofollow_opts(&mut opts);
    let file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(SafeReadError::NotFound),
        Err(err) => return Err(classify_open_error(err)),
    };
    let fmeta = file.metadata().map_err(|_| SafeReadError::Io)?;
    if is_symlink_or_reparse(&fmeta) || !fmeta.file_type().is_file() {
        return Err(SafeReadError::InsecureOrSymlink);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(SafeReadError::InsecureOrSymlink);
        }
        if require_private_mode && (fmeta.mode() & 0o077) != 0 {
            return Err(SafeReadError::InsecureOrSymlink);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = require_private_mode;
    }
    if fmeta.len() > max_bytes {
        return Err(SafeReadError::TooLarge);
    }
    let mut buf = Vec::with_capacity(fmeta.len().min(65_536) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| SafeReadError::Io)?;
    if buf.len() as u64 > max_bytes {
        return Err(SafeReadError::TooLarge);
    }
    Ok(buf)
}

/// Read up to `max_bytes` from the start of a regular file without following symlinks.
pub(crate) fn read_leading_nofollow(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let lmeta = fs::symlink_metadata(path)?;
    if is_symlink_or_reparse(&lmeta) || !lmeta.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "refusing non-regular or symlinked file",
        ));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    open_nofollow_opts(&mut opts);
    let file = opts.open(path)?;
    let fmeta = file.metadata()?;
    if is_symlink_or_reparse(&fmeta) || !fmeta.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "refusing non-regular or symlinked file",
        ));
    }
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf)?;
    Ok(buf)
}

fn classify_open_error(err: io::Error) -> SafeReadError {
    #[cfg(unix)]
    {
        if matches!(err.raw_os_error(), Some(40 | 62)) {
            return SafeReadError::InsecureOrSymlink;
        }
    }
    let _ = err;
    SafeReadError::Io
}

pub(crate) fn write_private_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    ensure_private_dir(parent)?;
    reject_symlink(path)?;
    let suffix = csprng_hex(8)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state");
    let tmp = parent.join(format!(".{name}.ocx.{}.{suffix}.tmp", std::process::id()));
    let write_res: io::Result<()> = (|| {
        let mut file = create_private_new(&tmp)?;
        file.write_all(bytes)?;
        enforce_private_file_mode(&file)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    sync_dir_best_effort(parent);
    Ok(())
}

pub(crate) fn create_private_new(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts.open(path)
}

pub(crate) fn enforce_private_file_mode(file: &File) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
    Ok(())
}

pub(crate) fn publish_private_no_replace(temp_path: &Path, dest_path: &Path) -> io::Result<()> {
    match fs::hard_link(temp_path, dest_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Err(err),
        Err(err) if can_use_exclusive_copy_fallback(&err) => {
            let mut src = File::open(temp_path)?;
            let mut dst = create_private_new(dest_path)?;
            let copy_res: io::Result<()> = (|| {
                io::copy(&mut src, &mut dst)?;
                enforce_private_file_mode(&dst)?;
                dst.sync_all()?;
                Ok(())
            })();
            if let Err(copy_err) = copy_res {
                drop(dst);
                let _ = fs::remove_file(dest_path);
                return Err(copy_err);
            }
            Ok(())
        }
        Err(err) => Err(err),
    }
}

fn can_use_exclusive_copy_fallback(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::PermissionDenied
            | io::ErrorKind::Unsupported
            | io::ErrorKind::CrossesDevices
    )
}

/// Append a prepared NDJSON chunk to a delta journal with `O_NOFOLLOW`, `0600` mode enforcement,
/// `(dev, ino)` verification, and complete-record newline verification.
pub(crate) fn append_private_nofollow(
    journal_path: &Path,
    chunk: &[u8],
    create_new: bool,
) -> io::Result<bool> {
    if chunk.is_empty() {
        return Ok(true);
    }
    let parent = journal_path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "journal path has no parent"))?;
    ensure_private_dir(parent)?;

    if create_new {
        match fs::remove_file(journal_path) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Ok(false),
        }
        let mut file = match create_private_new(journal_path) {
            Ok(f) => f,
            Err(_) => return Ok(false),
        };
        if enforce_private_file_mode(&file).is_err() {
            return Ok(false);
        }
        let opened = file.metadata()?;
        let linked = fs::symlink_metadata(journal_path)?;
        if !opened.file_type().is_file()
            || !linked.file_type().is_file()
            || is_symlink_or_reparse(&linked)
        {
            return Ok(false);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if opened.dev() != linked.dev() || opened.ino() != linked.ino() {
                return Ok(false);
            }
        }
        file.write_all(chunk)?;
        file.sync_all()?;
        sync_dir_best_effort(parent);
        return Ok(true);
    }

    let before = match fs::symlink_metadata(journal_path) {
        Ok(m) => m,
        Err(_) => return Ok(false),
    };
    if !before.file_type().is_file() || is_symlink_or_reparse(&before) {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (before.mode() & 0o777) != 0o600 {
            return Ok(false);
        }
    }
    let mut opts = OpenOptions::new();
    opts.read(true).append(true);
    open_nofollow_opts(&mut opts);
    let mut file = match opts.open(journal_path) {
        Ok(f) => f,
        Err(_) => return Ok(false),
    };
    let opened = file.metadata()?;
    if !opened.file_type().is_file() || is_symlink_or_reparse(&opened) {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != before.dev()
            || opened.ino() != before.ino()
            || (opened.mode() & 0o777) != 0o600
        {
            return Ok(false);
        }
    }
    let len = opened.len();
    if len > 0 {
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0u8; 1];
        file.read_exact(&mut last)?;
        if last[0] != b'\n' {
            return Ok(false);
        }
    }
    file.write_all(chunk)?;
    file.sync_all()?;
    Ok(true)
}

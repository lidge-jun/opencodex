use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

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
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

#[derive(Debug)]
pub enum PrivateFsError {
    SymlinkRefused(PathBuf),
    NotRegularFile(PathBuf),
    FileTooLarge { path: PathBuf, limit: u64 },
    InvalidUtf8(PathBuf),
    Io(io::Error),
}

impl fmt::Display for PrivateFsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SymlinkRefused(p) => write!(f, "refusing symlinked path: {}", p.display()),
            Self::NotRegularFile(p) => write!(f, "refusing non-regular file: {}", p.display()),
            Self::FileTooLarge { path, limit } => {
                write!(f, "{} exceeds {} byte limit", path.display(), limit)
            }
            Self::InvalidUtf8(p) => write!(f, "{} is not valid UTF-8", p.display()),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for PrivateFsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for PrivateFsError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreRevision {
    pub seq: u64,
    pub content_sha256: Option<[u8; 32]>,
}

pub fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn csprng_hex(byte_len: usize) -> Result<String, PrivateFsError> {
    let mut buf = vec![0u8; byte_len];
    getrandom::fill(&mut buf)
        .map_err(|err| PrivateFsError::Io(io::Error::other(format!("OS CSPRNG failure: {err}"))))?;
    let mut out = String::with_capacity(byte_len * 2);
    for b in buf {
        out.push(HEX_LOWER[(b >> 4) as usize] as char);
        out.push(HEX_LOWER[(b & 0x0f) as usize] as char);
    }
    Ok(out)
}

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

pub fn reject_symlink(path: &Path) -> Result<(), PrivateFsError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
                }
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(PrivateFsError::Io(err)),
    }
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), PrivateFsError> {
    reject_symlink(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        reject_symlink(dir)?;
        let meta = fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return Err(PrivateFsError::Io(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} exists and is not a directory", dir.display()),
            )));
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
        reject_symlink(dir)?;
        let meta = fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return Err(PrivateFsError::Io(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} exists and is not a directory", dir.display()),
            )));
        }
    }
    Ok(())
}

pub fn read_private_file_bounded(
    path: &Path,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, PrivateFsError> {
    if let Some(parent) = path.parent() {
        reject_symlink(parent)?;
    }
    let lstat = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(PrivateFsError::Io(err)),
    };
    if lstat.file_type().is_symlink() {
        return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if lstat.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
        }
    }
    if !lstat.file_type().is_file() {
        return Err(PrivateFsError::NotRegularFile(path.to_path_buf()));
    }
    if lstat.len() > max_bytes {
        return Err(PrivateFsError::FileTooLarge {
            path: path.to_path_buf(),
            limit: max_bytes,
        });
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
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
    let file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        #[cfg(unix)]
        Err(err) if is_eloop(&err) => {
            return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
        }
        Err(err) => return Err(PrivateFsError::Io(err)),
    };

    let fd_meta = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if fd_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PrivateFsError::SymlinkRefused(path.to_path_buf()));
        }
    }
    if !fd_meta.file_type().is_file() {
        return Err(PrivateFsError::NotRegularFile(path.to_path_buf()));
    }
    if fd_meta.len() > max_bytes {
        return Err(PrivateFsError::FileTooLarge {
            path: path.to_path_buf(),
            limit: max_bytes,
        });
    }

    let mut buf = Vec::with_capacity(fd_meta.len().min(max_bytes) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)?;
    if buf.len() as u64 > max_bytes {
        return Err(PrivateFsError::FileTooLarge {
            path: path.to_path_buf(),
            limit: max_bytes,
        });
    }
    Ok(Some(buf))
}

pub fn read_private_utf8_bounded(
    path: &Path,
    max_bytes: u64,
) -> Result<Option<(String, [u8; 32])>, PrivateFsError> {
    let Some(bytes) = read_private_file_bounded(path, max_bytes)? else {
        return Ok(None);
    };
    let digest = sha256_bytes(&bytes);
    let text =
        String::from_utf8(bytes).map_err(|_| PrivateFsError::InvalidUtf8(path.to_path_buf()))?;
    Ok(Some((text, digest)))
}

pub fn write_private_file_atomic(path: &Path, bytes: &[u8]) -> Result<[u8; 32], PrivateFsError> {
    let parent = path.parent().ok_or_else(|| {
        PrivateFsError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("path has no parent: {}", path.display()),
        ))
    })?;
    ensure_private_dir(parent)?;
    reject_symlink(path)?;

    let nonce = csprng_hex(8)?;
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("state");
    let tmp = parent.join(format!(".{file_name}.tmp.{}.{nonce}", std::process::id()));

    let write_res: Result<(), PrivateFsError> = (|| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(O_NOFOLLOW);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }

    if let Err(err) = reject_symlink(path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(PrivateFsError::Io(err));
    }

    #[cfg(unix)]
    sync_parent_dir(parent)?;

    Ok(sha256_bytes(bytes))
}

#[cfg(unix)]
fn sync_parent_dir(parent: &Path) -> Result<(), PrivateFsError> {
    let dir = fs::File::open(parent)?;
    dir.sync_all()?;
    Ok(())
}

#[cfg(unix)]
fn is_eloop(err: &io::Error) -> bool {
    #[cfg(target_os = "freebsd")]
    {
        // FreeBSD returns EMLINK (31) or ELOOP (62) on O_NOFOLLOW.
        matches!(err.raw_os_error(), Some(31 | 62))
    }
    #[cfg(target_os = "netbsd")]
    {
        // NetBSD returns EFTYPE (79) or ELOOP (62) on O_NOFOLLOW.
        matches!(err.raw_os_error(), Some(62 | 79))
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    {
        err.raw_os_error() == Some(62)
    }
    #[cfg(not(any(
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "macos",
        target_os = "ios",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    {
        err.raw_os_error() == Some(40)
    }
}

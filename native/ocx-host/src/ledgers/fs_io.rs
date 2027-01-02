use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

#[cfg(unix)]
use std::sync::OnceLock;

/// `O_NOFOLLOW` per OS/arch, matching `native/ocx-child/src/platform.rs`.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrivateFileRefusal {
    SymbolicLink,
    NotRegularFile,
    ExtraHardLink,
    ForeignOwner,
}

impl std::fmt::Display for PrivateFileRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let label = match self {
            Self::SymbolicLink => "symbolic-link",
            Self::NotRegularFile => "not-regular-file",
            Self::ExtraHardLink => "extra-hard-link",
            Self::ForeignOwner => "foreign-owner",
        };
        f.write_str(label)
    }
}

#[derive(Debug)]
pub enum PrivateIoError {
    Refused(PrivateFileRefusal),
    Io(io::Error),
}

impl std::fmt::Display for PrivateIoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => write!(f, "private ledger file refused ({reason})"),
            Self::Io(err) => write!(f, "ledger I/O error: {err}"),
        }
    }
}

impl std::error::Error for PrivateIoError {}

impl From<io::Error> for PrivateIoError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

pub fn random_hex(byte_len: usize) -> io::Result<String> {
    let mut bytes = vec![0u8; byte_len];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    Ok(hex_encode(&bytes))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode(&digest)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(unix)]
fn current_euid(anchor_dir: &Path) -> io::Result<u32> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    static CACHED_EUID: OnceLock<u32> = OnceLock::new();
    if let Some(&uid) = CACHED_EUID.get() {
        return Ok(uid);
    }
    let probe_dir = if anchor_dir.is_dir() {
        anchor_dir.to_path_buf()
    } else {
        std::env::temp_dir()
    };
    let nonce = random_hex(8)?;
    let probe = probe_dir.join(format!(".ocx-euid-probe-{}-{nonce}", std::process::id()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&probe)?;
    let uid = file.metadata()?.uid();
    drop(file);
    let _ = fs::remove_file(&probe);
    let _ = CACHED_EUID.set(uid);
    Ok(uid)
}

pub fn reject_symlink_or_reparse(path: &Path) -> Result<(), PrivateIoError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(PrivateIoError::Io(err)),
    };
    if meta.file_type().is_symlink() {
        return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
        }
    }
    Ok(())
}

pub fn entry_exists(path: &Path) -> Result<bool, PrivateIoError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(PrivateIoError::Io(err)),
    }
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), PrivateIoError> {
    reject_symlink_or_reparse(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !entry_exists(dir)? {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(dir)?;
        }
        reject_symlink_or_reparse(dir)?;
        let meta = fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::NotRegularFile));
        }
        if (meta.permissions().mode() & 0o777) != 0o700 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
        reject_symlink_or_reparse(dir)?;
    }
    Ok(())
}

pub fn assert_safe_private_file(path: &Path) -> Result<(), PrivateIoError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
        }
    }
    if !meta.file_type().is_file() {
        return Err(PrivateIoError::Refused(PrivateFileRefusal::NotRegularFile));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::ExtraHardLink));
        }
        let anchor = path.parent().unwrap_or_else(|| Path::new("."));
        if meta.uid() != current_euid(anchor)? {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::ForeignOwner));
        }
    }
    Ok(())
}

pub fn harden_private_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::symlink_metadata(path)
            && (meta.permissions().mode() & 0o777) != 0o600
        {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub fn sync_parent_directory(parent: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        let dir = File::open(parent)?;
        dir.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        Ok(())
    }
}

pub(crate) fn verify_opened_private_handle(file: &File, path: &Path) -> Result<(), PrivateIoError> {
    let fd_meta = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if fd_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
        }
    }
    if !fd_meta.file_type().is_file() {
        return Err(PrivateIoError::Refused(PrivateFileRefusal::NotRegularFile));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let path_meta = fs::symlink_metadata(path)?;
        if fd_meta.dev() != path_meta.dev() || fd_meta.ino() != path_meta.ino() {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::SymbolicLink));
        }
        if fd_meta.nlink() != 1 {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::ExtraHardLink));
        }
        let anchor = path.parent().unwrap_or_else(|| Path::new("."));
        if fd_meta.uid() != current_euid(anchor)? {
            return Err(PrivateIoError::Refused(PrivateFileRefusal::ForeignOwner));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Open an existing private file without following symlinks or Windows reparse points.
pub fn open_private_readonly(path: &Path) -> Result<Option<File>, PrivateIoError> {
    if !entry_exists(path)? {
        return Ok(None);
    }
    assert_safe_private_file(path)?;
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
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(PrivateIoError::Io(err)),
    };
    verify_opened_private_handle(&file, path)?;
    Ok(Some(file))
}

pub fn read_private_utf8(path: &Path, max_bytes: u64) -> Result<Option<String>, PrivateIoError> {
    let Some(file) = open_private_readonly(path)? else {
        return Ok(None);
    };
    let len = file.metadata()?.len();
    if len > max_bytes {
        return Err(PrivateIoError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            "ledger file exceeds maximum size",
        )));
    }
    let mut raw = Vec::with_capacity(len as usize);
    file.take(max_bytes + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > max_bytes {
        return Err(PrivateIoError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            "ledger file exceeds maximum size",
        )));
    }
    let text = String::from_utf8(raw).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidData, "ledger file is not valid UTF-8")
    })?;
    Ok(Some(text))
}

pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), PrivateIoError> {
    let parent = path.parent().ok_or_else(|| {
        PrivateIoError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ledger path has no parent directory",
        ))
    })?;
    ensure_private_dir(parent)?;
    if entry_exists(path)? {
        assert_safe_private_file(path)?;
    }
    let nonce = random_hex(8)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("ledger");
    let tmp = parent.join(format!(".{file_name}.tmp.{}.{nonce}", std::process::id()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp)?;
    let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(PrivateIoError::Io(err));
    }
    harden_private_file(&tmp);
    if let Err(err) = assert_safe_private_file(&tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(PrivateIoError::Io(err));
    }
    sync_parent_directory(parent)?;
    harden_private_file(path);
    Ok(())
}

pub fn append_private_line(path: &Path, line: &str) -> Result<(), PrivateIoError> {
    let parent = path.parent().ok_or_else(|| {
        PrivateIoError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ledger path has no parent directory",
        ))
    })?;
    ensure_private_dir(parent)?;
    let existed = entry_exists(path)?;
    if existed {
        assert_safe_private_file(path)?;
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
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
    let mut file = opts.open(path)?;
    verify_opened_private_handle(&file, path)?;
    let mut buf = String::with_capacity(line.len() + 1);
    buf.push_str(line);
    buf.push('\n');
    file.write_all(buf.as_bytes())?;
    file.sync_all()?;
    drop(file);
    assert_safe_private_file(path)?;
    if !existed {
        sync_parent_directory(parent)?;
    }
    harden_private_file(path);
    Ok(())
}

/// Exclusive OS-backed sidecar file lock using Rust 1.89+ `File::try_lock()`.
/// The lockfile is never unlinked while held so concurrent openers always contend on one inode.
pub struct SidecarLock {
    file: File,
    _path: PathBuf,
}

#[derive(Debug)]
pub enum SidecarLockError {
    Busy,
    Io(PrivateIoError),
}

impl std::fmt::Display for SidecarLockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => f.write_str("ledger lock is held by another process"),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for SidecarLockError {}

impl SidecarLock {
    pub fn try_acquire(lock_path: &Path) -> Result<Self, SidecarLockError> {
        let parent = lock_path.parent().ok_or_else(|| {
            SidecarLockError::Io(PrivateIoError::Io(io::Error::new(
                io::ErrorKind::InvalidInput,
                "lock path has no parent directory",
            )))
        })?;
        ensure_private_dir(parent).map_err(SidecarLockError::Io)?;
        if entry_exists(lock_path).map_err(SidecarLockError::Io)? {
            assert_safe_private_file(lock_path).map_err(SidecarLockError::Io)?;
        }
        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).truncate(false);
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
        let file = opts
            .open(lock_path)
            .map_err(|err| SidecarLockError::Io(PrivateIoError::Io(err)))?;
        verify_opened_private_handle(&file, lock_path).map_err(SidecarLockError::Io)?;
        harden_private_file(lock_path);
        match file.try_lock() {
            Ok(()) => Ok(Self {
                file,
                _path: lock_path.to_path_buf(),
            }),
            Err(fs::TryLockError::WouldBlock) => Err(SidecarLockError::Busy),
            Err(fs::TryLockError::Error(err)) => Err(SidecarLockError::Io(PrivateIoError::Io(err))),
        }
    }
}

impl Drop for SidecarLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

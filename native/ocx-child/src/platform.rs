use std::fs::{self, File, OpenOptions};
#[cfg(unix)]
use std::io::Read;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub use crate::directory_identity::{DirectoryIdentity, directory_identity};

mod atomic;
mod secrets;
#[cfg(windows)]
mod windows_private_acl;

#[cfg(unix)]
pub(crate) use atomic::sync_parent_directory;
pub use atomic::{ensure_private_dir, write_private_atomic, write_regular_atomic};
pub use secrets::{
    SecretBytes, SecretString, constant_time_eq, hex_decode_lower, hex_encode, sha256_bytes,
    sha256_hex, volatile_zero_bytes,
};

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1_760_000_000_000)
}

/// Formats epoch milliseconds as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_iso8601_utc(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    // Convert epoch days to the Gregorian calendar.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(unix)]
unsafe extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn setsid() -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
    fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
}

/// Reap `pid` if it is an exited child of this process, waiting at most `timeout`. A process that
/// started its own relay (replant) must do this before another start checks the old PID is gone:
/// an unreaped child still answers kill(pid, 0).
#[cfg(unix)]
pub fn reap_exited_child(pid: u32, timeout: std::time::Duration) {
    const WNOHANG: i32 = 1;
    let Ok(pid) = i32::try_from(pid) else { return };
    if pid <= 0 {
        return;
    }
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let mut status = 0i32;
        // SAFETY: waitpid with a valid out-pointer; WNOHANG never blocks. Returns -1 (ECHILD) when
        // pid is not our child, which ends the loop.
        let rc = unsafe { waitpid(pid, &mut status, WNOHANG) };
        if rc != 0 || std::time::Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[cfg(not(unix))]
pub fn reap_exited_child(_pid: u32, _timeout: std::time::Duration) {}

#[cfg(windows)]
#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: *mut std::ffi::c_void,
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LockFileEx(
        file: *mut std::ffi::c_void,
        flags: u32,
        reserved: u32,
        bytes_low: u32,
        bytes_high: u32,
        overlapped: *mut Overlapped,
    ) -> i32;
    fn UnlockFileEx(
        file: *mut std::ffi::c_void,
        reserved: u32,
        bytes_low: u32,
        bytes_high: u32,
        overlapped: *mut Overlapped,
    ) -> i32;
    fn OpenProcess(
        desired_access: u32,
        inherit_handle: i32,
        process_id: u32,
    ) -> *mut std::ffi::c_void;
    fn WaitForSingleObject(handle: *mut std::ffi::c_void, milliseconds: u32) -> u32;
    fn CloseHandle(object: *mut std::ffi::c_void) -> i32;
}

#[cfg(windows)]
#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(
        algorithm: *mut std::ffi::c_void,
        buffer: *mut u8,
        bytes: u32,
        flags: u32,
    ) -> i32;
}

pub fn fill_random_bytes(dest: &mut [u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        let mut f =
            File::open("/dev/urandom").map_err(|e| format!("failed to open /dev/urandom: {e}"))?;
        f.read_exact(dest)
            .map_err(|e| format!("failed to read /dev/urandom: {e}"))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        // SAFETY: `dest` is a valid mutable slice of `dest.len()` bytes.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                dest.as_mut_ptr(),
                dest.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(format!(
                "BCryptGenRandom failed with NTSTATUS 0x{status:08x}"
            ));
        }
        Ok(())
    }
}

pub fn random_hex(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    fill_random_bytes(&mut buf)?;
    Ok(hex_encode(&buf))
}

/// `O_NOFOLLOW` for the open(2) flags of this target, from the libc crate's definitions.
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

pub fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("refusing symlinked path: {}", path.display()))
        }
        #[cfg(windows)]
        Ok(meta) => {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(format!("refusing reparse point: {}", path.display()));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("failed to inspect {}: {e}", path.display())),
    }
}

pub struct FileLock {
    file: File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockAcquireError {
    Busy,
    Io,
}

/// What a lock acquisition does with the lock file's parent directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockParentAction {
    /// The parent is missing and ocx-child creates it, private, as its own directory.
    CreatePrivate,
    /// The parent already exists; its permissions are never changed. It may be an
    /// `OPENCODEX_HOME` shared with a full OpenCodex install, or `CODEX_HOME`.
    UseExisting,
    Refuse,
}

/// `parent` is the parent's metadata, or `None` when it does not exist.
pub fn lock_parent_action(parent: Option<&fs::Metadata>, create_missing: bool) -> LockParentAction {
    match parent {
        None if create_missing => LockParentAction::CreatePrivate,
        None => LockParentAction::Refuse,
        Some(meta) if meta.is_dir() => LockParentAction::UseExisting,
        Some(_) => LockParentAction::Refuse,
    }
}

/// Create `dir` private (`0700`, or a protected owner-only DACL on Windows) if it is missing.
/// Returns whether this call created it. A directory that already exists, including one another
/// process creates concurrently, is left exactly as it is.
pub fn create_private_dir_if_missing(dir: &Path) -> Result<bool, String> {
    if let Some(ancestor) = dir.parent().filter(|p| !p.as_os_str().is_empty()) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(ancestor)
                .map_err(|e| format!("failed to create {}: {e}", ancestor.display()))?;
        }
        #[cfg(not(unix))]
        fs::create_dir_all(ancestor)
            .map_err(|e| format!("failed to create {}: {e}", ancestor.display()))?;
    }
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(dir)
    };
    #[cfg(not(unix))]
    let created = fs::DirBuilder::new().create(dir);
    match created {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return if fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
                Ok(false)
            } else {
                Err(format!("{} exists and is not a directory", dir.display()))
            };
        }
        Err(e) => return Err(format!("failed to create {}: {e}", dir.display())),
    }
    reject_symlink(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("failed to chmod 0700 {}: {e}", dir.display()))?;
    }
    #[cfg(windows)]
    windows_private_acl::harden_and_verify(dir, true)?;
    Ok(true)
}

impl FileLock {
    /// Lock `path`, creating its parent private only if it is missing. An existing parent keeps
    /// its permissions; the lock file itself is created owner-only.
    pub fn try_acquire_nonblocking(path: &Path) -> Result<Self, LockAcquireError> {
        Self::acquire_inner(path, false, true, false)
    }

    pub fn acquire_blocking(path: &Path) -> Result<Self, LockAcquireError> {
        Self::acquire_inner(path, true, true, false)
    }

    /// Lock a file inside a directory the caller does not own (such as `CODEX_HOME`), leaving
    /// the directory's permissions untouched. The lock file itself is created private.
    pub fn acquire_in_existing_dir(path: &Path, blocking: bool) -> Result<Self, LockAcquireError> {
        Self::acquire_inner(path, blocking, false, false)
    }

    /// A shared (reader) lock on a file inside an existing directory, never blocking: many
    /// holders at once, refused only while someone holds it exclusively.
    pub fn try_acquire_shared_in_existing_dir(path: &Path) -> Result<Self, LockAcquireError> {
        Self::acquire_inner(path, false, false, true)
    }

    fn acquire_inner(
        path: &Path,
        blocking: bool,
        create_missing_parent: bool,
        shared: bool,
    ) -> Result<Self, LockAcquireError> {
        let parent = path.parent().ok_or(LockAcquireError::Io)?;
        // A symlinked parent is refused rather than followed, as ensure_private_dir did.
        let parent_meta = fs::symlink_metadata(parent).ok();
        match lock_parent_action(parent_meta.as_ref(), create_missing_parent) {
            LockParentAction::CreatePrivate => {
                create_private_dir_if_missing(parent).map_err(|_| LockAcquireError::Io)?;
            }
            LockParentAction::UseExisting => {}
            LockParentAction::Refuse => return Err(LockAcquireError::Io),
        }
        reject_symlink(path).map_err(|_| LockAcquireError::Io)?;
        crate::test_hooks::barrier("lock-before-open");
        #[cfg(windows)]
        let existed = path.exists();
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(O_NOFOLLOW);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = opts.open(path).map_err(|_| LockAcquireError::Io)?;
        // The open did not follow a link; refuse anything that is not a plain file anyway.
        let metadata = file.metadata().map_err(|_| LockAcquireError::Io)?;
        if !metadata.is_file() {
            return Err(LockAcquireError::Io);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(LockAcquireError::Io);
            }
            let private = if existed {
                windows_private_acl::verify_private_file(path)
            } else {
                windows_private_acl::harden_and_verify(path, false)
            };
            private.map_err(|_| LockAcquireError::Io)?;
        }
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            const LOCK_SH: i32 = 1;
            const LOCK_EX: i32 = 2;
            const LOCK_NB: i32 = 4;
            let mode = if shared { LOCK_SH } else { LOCK_EX };
            let op = if blocking { mode } else { mode | LOCK_NB };
            // SAFETY: `file` owns a valid open descriptor.
            let rc = unsafe { flock(file.as_raw_fd(), op) };
            if rc != 0 {
                return Err(LockAcquireError::Busy);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            const LOCKFILE_FAIL_IMMEDIATELY: u32 = 1;
            const LOCKFILE_EXCLUSIVE_LOCK: u32 = 2;
            let mode = if shared { 0 } else { LOCKFILE_EXCLUSIVE_LOCK };
            let flags = if blocking {
                mode
            } else {
                mode | LOCKFILE_FAIL_IMMEDIATELY
            };
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                event: std::ptr::null_mut(),
            };
            // SAFETY: `file` owns a valid open Win32 file handle and `ov` is stack-valid.
            let ok = unsafe { LockFileEx(file.as_raw_handle(), flags, 0, 1, 0, &mut ov) };
            if ok == 0 {
                return Err(LockAcquireError::Busy);
            }
        }
        Ok(Self { file })
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            const LOCK_UN: i32 = 8;
            // SAFETY: `self.file` is still open until Drop returns.
            let _ = unsafe { flock(self.file.as_raw_fd(), LOCK_UN) };
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                event: std::ptr::null_mut(),
            };
            // SAFETY: `self.file` is still open until Drop returns.
            let _ = unsafe { UnlockFileEx(self.file.as_raw_handle(), 0, 1, 0, &mut ov) };
        }
    }
}

#[cfg(windows)]
mod windows_serve;

/// Spawn `serve --foreground --lifecycle-start` and write `start_line` to its stdin, which
/// stays open: the caller later writes the commit line or drops it to make the child exit.
pub fn spawn_detached_serve(
    exe: &Path,
    opencodex_home: &Path,
    codex_home: &Path,
    listen_port: u16,
    start_line: &[u8],
) -> Result<std::process::Child, String> {
    #[expect(
        clippy::disallowed_methods,
        reason = "Platform launcher owns the detached serve process"
    )]
    let mut cmd = Command::new(exe);
    cmd.arg("serve")
        .arg("--foreground")
        .arg("--lifecycle-start")
        .arg("--listen-port")
        .arg(listen_port.to_string())
        .env("OPENCODEX_HOME", opencodex_home)
        .env("CODEX_HOME", codex_home)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::test_hooks::strip_barrier_env(&mut cmd);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid()` is async-signal-safe in the forked child before exec.
        unsafe {
            #[expect(
                clippy::disallowed_methods,
                reason = "PH-14 expires 2027-06-30: detach with setsid before exec"
            )]
            cmd.pre_exec(|| {
                let _ = setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    windows_serve::configure(&mut cmd);

    #[cfg(windows)]
    let spawn_error = windows_serve::spawn_error;
    #[cfg(not(windows))]
    let spawn_error = |e| format!("failed to spawn detached ocx-child serve: {e}");
    let mut child = cmd.spawn().map_err(spawn_error)?;
    let write_result = match child.stdin.as_mut() {
        Some(stdin) => stdin.write_all(start_line).and_then(|()| stdin.flush()),
        None => Err(std::io::Error::other("missing child stdin")),
    };
    if let Err(e) = write_result {
        let cleanup = child.kill().and_then(|()| child.wait().map(|_| ()));
        return Err(format!(
            "failed to authorize spawned child: {e}; cleanup: {cleanup:?}"
        ));
    }
    Ok(child)
}

pub fn process_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // SAFETY: `kill(pid, 0)` sends no signal and probes process existence.
        let rc = unsafe { kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(1) // EPERM
    }
    #[cfg(windows)]
    {
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const WAIT_TIMEOUT: u32 = 258;
        // SAFETY: Opens a temporary SYNCHRONIZE handle for `pid` and closes it immediately.
        unsafe {
            let h = OpenProcess(SYNCHRONIZE, 0, pid);
            if h.is_null() {
                return false;
            }
            let state = WaitForSingleObject(h, 0);
            CloseHandle(h);
            state == WAIT_TIMEOUT
        }
    }
}

pub fn resolve_user_home() -> PathBuf {
    if let Some(h) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(h);
    }
    if let Some(h) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        return PathBuf::from(h);
    }
    PathBuf::from(".")
}

pub fn resolve_opencodex_home() -> PathBuf {
    if let Some(custom) = std::env::var_os("OPENCODEX_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    resolve_user_home().join(".opencodex")
}

pub fn resolve_codex_home() -> PathBuf {
    if let Some(custom) = std::env::var_os("CODEX_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    resolve_user_home().join(".codex")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PurgeExecutableOutcome {
    Removed,
    SkippedUnmanagedPath,
    /// Another ocx-child relay (of any OpenCodex home) runs from the planted binary.
    InUse,
}

/// Lock file beside the managed planted binary. Every relay serving from that binary holds it
/// shared for its lifetime; a purge takes it exclusively, without waiting, and keeps the binary
/// when it cannot. The binary is one per OS user, shared by every ocx-child home of that user.
pub const PLANT_IN_USE_LOCK: &str = ".ocx-child-in-use.lock";

/// Lock file beside the managed planted binary that serialises every change to it: replant and
/// install-plant hold it for their whole run, purge before it removes the plant.
pub const PLANT_TRANSACTION_LOCK: &str = ".ocx-child-replant.lock";

/// Hold the planted binary's in-use lock shared when `exe_path` is the managed planted binary.
/// Refuses while a purge holds it, so a relay never starts from a binary being removed. "Managed"
/// is decided by the path (the managed directory and name), never by the file still existing: a
/// relay whose binary a purge removed just before it took the lock finds it gone and refuses.
pub fn hold_managed_plant_in_use(
    exe_path: &Path,
    user_home: &Path,
    local_appdata: Option<&Path>,
) -> Result<Option<FileLock>, String> {
    // Linux names an unlinked executable "<path> (deleted)" in /proc/self/exe.
    let unlinked = exe_path
        .to_str()
        .and_then(|p| p.strip_suffix(" (deleted)"))
        .map(PathBuf::from);
    let exe_path = unlinked.as_deref().unwrap_or(exe_path);
    if !is_managed_plant_location(exe_path, user_home, local_appdata)? {
        return Ok(None);
    }
    let parent = exe_path
        .parent()
        .ok_or_else(|| "missing parent".to_owned())?;
    let lock = match FileLock::try_acquire_shared_in_existing_dir(&parent.join(PLANT_IN_USE_LOCK)) {
        Ok(lock) => lock,
        Err(LockAcquireError::Busy) => {
            return Err("the planted ocx-child is being purged".to_owned());
        }
        Err(LockAcquireError::Io) => {
            return Err("cannot open the planted ocx-child in-use lock".to_owned());
        }
    };
    if unlinked.is_some() || !fs::symlink_metadata(exe_path).is_ok_and(|m| m.file_type().is_file())
    {
        return Err("the planted ocx-child was purged".to_owned());
    }
    Ok(Some(lock))
}

fn reject_managed_subpath_symlinks(root: &Path, components: &[&str]) -> Result<PathBuf, String> {
    let mut cur = root.to_path_buf();
    for comp in components {
        cur.push(comp);
        reject_symlink(&cur)?;
    }
    Ok(cur)
}

pub fn is_managed_plant_executable(
    exe_path: &Path,
    user_home: &Path,
    local_appdata: Option<&Path>,
) -> Result<bool, String> {
    reject_symlink(exe_path)?;
    if !fs::symlink_metadata(exe_path).is_ok_and(|m| m.file_type().is_file()) {
        return Ok(false);
    }
    is_managed_plant_location(exe_path, user_home, local_appdata)
}

/// `exe_path` names the managed planted binary (its directory and file name), whether or not the
/// file is there.
pub fn is_managed_plant_location(
    exe_path: &Path,
    user_home: &Path,
    local_appdata: Option<&Path>,
) -> Result<bool, String> {
    reject_symlink(exe_path)?;
    let Some(parent) = exe_path.parent() else {
        return Ok(false);
    };
    reject_symlink(parent)?;
    let expected_name = if cfg!(windows) {
        "ocx-child.exe"
    } else {
        "ocx-child"
    };
    if exe_path.file_name().and_then(|n| n.to_str()) != Some(expected_name) {
        return Ok(false);
    }
    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("failed canonicalizing {}: {e}", parent.display()))?;
    let cache_bin = reject_managed_subpath_symlinks(user_home, &[".cache", "opencodex", "bin"])?;
    if fs::canonicalize(&cache_bin).ok().as_ref() == Some(&canon_parent) {
        return Ok(true);
    }
    if let Some(appdata) = local_appdata {
        let win_bin = reject_managed_subpath_symlinks(appdata, &["opencodex", "bin"])?;
        if fs::canonicalize(&win_bin).ok().as_ref() == Some(&canon_parent) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn purge_managed_executable(
    exe_path: &Path,
    user_home: &Path,
    local_appdata: Option<&Path>,
) -> Result<PurgeExecutableOutcome, String> {
    if !is_managed_plant_executable(exe_path, user_home, local_appdata)? {
        return Ok(PurgeExecutableOutcome::SkippedUnmanagedPath);
    }
    let in_use_path = exe_path
        .parent()
        .ok_or_else(|| "missing parent".to_owned())?
        .join(PLANT_IN_USE_LOCK);
    // Serialised with replant and install-plant, so a purge never removes a plant mid-swap.
    let transaction_path = in_use_path.with_file_name(PLANT_TRANSACTION_LOCK);
    let _transaction = FileLock::acquire_in_existing_dir(&transaction_path, true)
        .map_err(|_| "cannot open the planted ocx-child transaction lock".to_owned())?;
    let _exclusive = match FileLock::acquire_in_existing_dir(&in_use_path, false) {
        Ok(lock) => lock,
        Err(LockAcquireError::Busy) => return Ok(PurgeExecutableOutcome::InUse),
        Err(LockAcquireError::Io) => {
            return Err("cannot open the planted ocx-child in-use lock".to_owned());
        }
    };
    crate::test_hooks::barrier("purge-holding-in-use");
    // The lock file stays: unlinking it while held would let a relay lock a fresh file of the same
    // name and keep serving while the binary goes. The emptied directory therefore stays as well.
    #[cfg(unix)]
    {
        fs::remove_file(exe_path).map_err(|e| {
            format!(
                "failed removing planted ocx-child {}: {e}",
                exe_path.display()
            )
        })?;
        let _ = exe_path.parent().map(fs::remove_dir);
        let _ = exe_path.parent().and_then(Path::parent).map(fs::remove_dir);
        Ok(PurgeExecutableOutcome::Removed)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        let parent = exe_path
            .parent()
            .ok_or_else(|| "missing parent".to_owned())?;
        let trashed = parent.join(format!(".ocx-child.purge.{}.old", std::process::id()));
        let _ = fs::remove_file(&trashed);
        fs::rename(exe_path, &trashed)
            .map_err(|e| format!("failed renaming planted ocx-child for purge: {e}"))?;
        #[expect(
            clippy::disallowed_methods,
            reason = "Windows platform cleanup must run after this executable exits"
        )]
        let _ = Command::new("cmd.exe")
            .args([
                "/d",
                "/c",
                "ping -n 2 127.0.0.1 >nul & del /f /q \"%OCX_PURGE_TARGET%\"",
            ])
            .env("OCX_PURGE_TARGET", &trashed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn();
        Ok(PurgeExecutableOutcome::Removed)
    }
}

#[cfg(test)]
mod lock_parent_tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn scratch() -> Scratch {
        let dir = std::env::temp_dir().join(format!(
            "ocx-child-lock-parent-{}-{}",
            std::process::id(),
            random_hex(6).unwrap()
        ));
        fs::create_dir(&dir).unwrap();
        Scratch(dir)
    }

    #[test]
    fn only_a_missing_parent_is_created_and_an_existing_one_is_never_touched() {
        let root = scratch();
        let file = root.0.join("plain-file");
        fs::write(&file, b"x").unwrap();
        let dir_meta = fs::symlink_metadata(&root.0).unwrap();
        let file_meta = fs::symlink_metadata(&file).unwrap();
        assert_eq!(
            lock_parent_action(None, true),
            LockParentAction::CreatePrivate
        );
        assert_eq!(lock_parent_action(None, false), LockParentAction::Refuse);
        for create in [true, false] {
            assert_eq!(
                lock_parent_action(Some(&dir_meta), create),
                LockParentAction::UseExisting
            );
            assert_eq!(
                lock_parent_action(Some(&file_meta), create),
                LockParentAction::Refuse
            );
        }
    }

    #[test]
    fn create_private_dir_if_missing_reports_creation_and_keeps_existing_modes() {
        let root = scratch();
        let created = root.0.join("new").join("home");
        assert!(create_private_dir_if_missing(&created).unwrap());
        assert!(!create_private_dir_if_missing(&created).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&created), 0o700);
            let shared = root.0.join("shared");
            fs::create_dir(&shared).unwrap();
            fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(!create_private_dir_if_missing(&shared).unwrap());
            let lock = FileLock::acquire_blocking(&shared.join("child.lock")).unwrap();
            drop(lock);
            assert_eq!(mode(&shared), 0o755);
            assert_eq!(mode(&shared.join("child.lock")), 0o600);
        }
    }
}
#[cfg(test)]
mod managed_plant_in_use_tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn managed_home() -> (Scratch, PathBuf) {
        let home = std::env::temp_dir().join(format!(
            "ocx-child-plant-in-use-{}-{}",
            std::process::id(),
            random_hex(6).unwrap()
        ));
        let bin = home.join(".cache").join("opencodex").join("bin");
        fs::create_dir_all(&bin).unwrap();
        let exe = bin.join(if cfg!(windows) {
            "ocx-child.exe"
        } else {
            "ocx-child"
        });
        (Scratch(home), exe)
    }

    #[test]
    fn a_relay_whose_managed_binary_is_gone_refuses_instead_of_serving_unlocked() {
        let (home, exe) = managed_home();
        assert_eq!(
            hold_managed_plant_in_use(&exe, &home.0, None)
                .err()
                .as_deref(),
            Some("the planted ocx-child was purged")
        );
        fs::write(&exe, b"binary").unwrap();
        assert!(
            hold_managed_plant_in_use(&exe, &home.0, None)
                .unwrap()
                .is_some()
        );
        #[cfg(target_os = "linux")]
        {
            // /proc/self/exe after the binary was unlinked.
            let deleted = PathBuf::from(format!("{} (deleted)", exe.display()));
            assert_eq!(
                hold_managed_plant_in_use(&deleted, &home.0, None)
                    .err()
                    .as_deref(),
                Some("the planted ocx-child was purged")
            );
        }
    }

    #[test]
    fn a_binary_outside_the_managed_directory_holds_nothing() {
        let (home, _) = managed_home();
        let elsewhere = home.0.join("ocx-child");
        fs::write(&elsewhere, b"binary").unwrap();
        assert!(
            hold_managed_plant_in_use(&elsewhere, &home.0, None)
                .unwrap()
                .is_none()
        );
    }
}

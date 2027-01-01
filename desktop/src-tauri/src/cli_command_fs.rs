//! OS-backed lock, ACL verification, and atomic file primitives for Desktop's terminal command.

use std::{
    fs,
    io::{Read, Write},
    path::Path,
};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, String>;

pub(crate) const JOURNAL_LIMIT: usize = 8 * 1024 * 1024;

pub(crate) fn io<T>(value: std::io::Result<T>) -> Result<T> {
    value.map_err(|_| "io-failed".into())
}

pub(crate) struct LockGuard {
    pub(crate) file: fs::File,
}

impl LockGuard {
    fn unlock(&self) -> i32 {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: `self.file` owns a live fd; LOCK_UN (8) releases the shared file description
            // even if a forked child retains a duplicate descriptor.
            unsafe { flock(self.file.as_raw_fd(), 8) }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            let mut v = Overlapped::zero();
            // SAFETY: `self.file` owns a live handle; `v` is a valid zeroed OVERLAPPED struct.
            unsafe { UnlockFileEx(self.file.as_raw_handle(), 0, 1, 0, &mut v) }
        }
    }

    #[cfg(test)]
    pub(crate) fn release_for_test(&self) -> i32 {
        self.unlock()
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = self.unlock();
    }
}

#[cfg(windows)]
#[repr(C)]
struct Overlapped {
    internal: usize,
    high: usize,
    offset: u32,
    offset_high: u32,
    event: *mut std::ffi::c_void,
}

#[cfg(windows)]
impl Overlapped {
    fn zero() -> Self {
        Self {
            internal: 0,
            high: 0,
            offset: 0,
            offset_high: 0,
            event: std::ptr::null_mut(),
        }
    }
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LockFileEx(
        h: *mut std::ffi::c_void,
        flags: u32,
        reserved: u32,
        low: u32,
        high: u32,
        overlapped: *mut Overlapped,
    ) -> i32;
    fn UnlockFileEx(
        h: *mut std::ffi::c_void,
        reserved: u32,
        low: u32,
        high: u32,
        overlapped: *mut Overlapped,
    ) -> i32;
}

#[cfg(unix)]
unsafe extern "C" {
    fn geteuid() -> u32;
    fn flock(fd: i32, op: i32) -> i32;
}

#[cfg(target_os = "macos")]
mod acl {
    use super::*;
    use std::{
        ffi::{c_void, CString},
        os::unix::ffi::OsStrExt,
    };

    const EXTENDED: i32 = 0x100;

    unsafe extern "C" {
        fn acl_get_file(path: *const i8, kind: i32) -> *mut c_void;
        fn acl_get_entry(acl: *mut c_void, entry_id: i32, entry: *mut *mut c_void) -> i32;
        fn acl_set_file(path: *const i8, kind: i32, acl: *mut c_void) -> i32;
        fn acl_init(count: i32) -> *mut c_void;
        fn acl_free(acl: *mut c_void) -> i32;
    }

    fn name(path: &Path) -> Result<CString> {
        CString::new(path.as_os_str().as_bytes()).map_err(|_| "private-acl-unsafe".into())
    }

    pub fn present(path: &Path) -> Result<bool> {
        // NULL/ENOENT denotes no ACL only on an existing, non-symlink path.
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.file_type().is_symlink() {
            return Err("private-acl-unsafe".into());
        }
        let path = name(path)?;
        // SAFETY: `path` is a valid NUL-terminated CString; `acl_get_file` allocates an ACL or returns NULL.
        let acl = unsafe { acl_get_file(path.as_ptr(), EXTENDED) };
        if acl.is_null() {
            return if std::io::Error::last_os_error().raw_os_error() == Some(2) {
                Ok(false)
            } else {
                Err("private-acl-unsafe".into())
            };
        }
        let mut entry = std::ptr::null_mut();
        // Darwin returns 0 for an entry and -1/EINVAL for an empty ACL.
        // SAFETY: `acl` is a non-null handle returned by `acl_get_file`; `entry` is a valid out-pointer.
        let result = unsafe { acl_get_entry(acl, 0, &mut entry) };
        let errno = std::io::Error::last_os_error().raw_os_error();
        // SAFETY: `acl` was returned by `acl_get_file` and is freed exactly once here.
        let freed = unsafe { acl_free(acl) };
        if freed != 0 {
            return Err("private-acl-unsafe".into());
        }
        match (result, errno) {
            (0, _) => Ok(true),
            (-1, Some(22)) => Ok(false),
            _ => Err("private-acl-unsafe".into()),
        }
    }

    pub fn clear(path: &Path) -> Result<()> {
        let path = name(path)?;
        // SAFETY: `acl_init(0)` allocates an empty ACL handle or returns NULL on failure.
        let acl = unsafe { acl_init(0) };
        if acl.is_null() {
            return Err("private-acl-unsafe".into());
        }
        // SAFETY: `path` is a valid CString and `acl` is a non-null handle from `acl_init`.
        let result = unsafe { acl_set_file(path.as_ptr(), EXTENDED, acl) };
        // SAFETY: `acl` was allocated by `acl_init` and is freed exactly once here.
        let freed = unsafe { acl_free(acl) };
        if result != 0 || freed != 0 {
            Err("private-acl-unsafe".into())
        } else {
            Ok(())
        }
    }
}

#[cfg(target_os = "linux")]
mod acl {
    use super::*;
    use std::{
        ffi::{c_void, CString},
        os::unix::ffi::OsStrExt,
    };

    const NAMES: [&[u8]; 2] = [b"system.posix_acl_access\0", b"system.posix_acl_default\0"];

    unsafe extern "C" {
        fn getxattr(path: *const i8, name: *const i8, value: *mut c_void, size: usize) -> isize;
        fn removexattr(path: *const i8, name: *const i8) -> i32;
    }

    fn name(path: &Path) -> Result<CString> {
        CString::new(path.as_os_str().as_bytes()).map_err(|_| "private-acl-unsafe".into())
    }

    pub fn present(path: &Path) -> Result<bool> {
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.file_type().is_symlink() {
            return Err("private-acl-unsafe".into());
        }
        let path = name(path)?;
        for attr in NAMES {
            // SAFETY: `path` and `attr` are NUL-terminated; passing NULL buffer with size 0 queries length only.
            let n =
                unsafe { getxattr(path.as_ptr(), attr.as_ptr().cast(), std::ptr::null_mut(), 0) };
            if n >= 0 {
                return Ok(true);
            }
            if !matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(61 | 95)
            ) {
                return Err("private-acl-unsafe".into());
            }
        }
        Ok(false)
    }

    pub fn clear(path: &Path) -> Result<()> {
        let path = name(path)?;
        for attr in NAMES {
            // SAFETY: `path` and `attr` are valid NUL-terminated C strings.
            if unsafe { removexattr(path.as_ptr(), attr.as_ptr().cast()) } != 0
                && !matches!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(61 | 95)
                )
            {
                return Err("private-acl-unsafe".into());
            }
        }
        Ok(())
    }
}

pub fn rc_acl_check(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("rc-acl-present".into()),
        Ok(_) => {}
    }
    #[cfg(unix)]
    if acl::present(path).map_err(|_| "rc-acl-present")? {
        return Err("rc-acl-present".into());
    }
    Ok(())
}

pub(crate) fn private_check(path: &Path, directory: bool, mode: u32, root: bool) -> Result<()> {
    check(path, directory).map_err(|_| "private-acl-unsafe")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.mode() & 0o777 != mode || acl::present(path)? {
            return Err("private-acl-unsafe".into());
        }
        let _ = root;
    }
    #[cfg(windows)]
    {
        let _ = mode;
        crate::cli_command_windows::private_acl::verify(path, root)?;
    }
    Ok(())
}

fn harden_new(path: &Path, directory: bool) -> Result<()> {
    #[cfg(unix)]
    {
        acl::clear(path)?;
        if acl::present(path)? {
            return Err("private-acl-unsafe".into());
        }
        let _ = directory;
    }
    #[cfg(windows)]
    crate::cli_command_windows::private_acl::harden(path, directory)?;
    Ok(())
}

pub fn check(path: &Path, directory: bool) -> Result<()> {
    let m = io(fs::symlink_metadata(path))?;
    for parent in path.ancestors().skip(1) {
        if fs::symlink_metadata(parent)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(true)
        {
            return Err("unsafe-parent".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if fs::symlink_metadata(parent)
                .map(|m| m.file_attributes() & 0x400 != 0)
                .unwrap_or(true)
            {
                return Err("unsafe-parent".into());
            }
        }
    }
    if m.file_type().is_symlink() || (directory && !m.is_dir()) || (!directory && !m.is_file()) {
        return Err("unsafe-file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: `geteuid` takes no pointers and is always safe to call on Unix.
        if m.uid() != unsafe { geteuid() } {
            return Err("foreign-owner".into());
        }
        if m.mode() & 0o222 == 0 {
            return Err("read-only".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Err("unsafe-file".into());
        }
    }
    if (!directory || cfg!(not(windows))) && m.permissions().readonly() {
        return Err("read-only".into());
    }
    Ok(())
}

pub fn private_dir(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => private_check(path, true, 0o700, true)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let mut b = fs::DirBuilder::new();
                b.mode(0o700);
                io(b.create(path))?;
            }
            #[cfg(not(unix))]
            io(fs::create_dir(path))?;
            harden_new(path, true)?;
        }
        Err(_) => return Err("io-failed".into()),
    }
    private_check(path, true, 0o700, true)
}

fn read_limited(path: &Path, limit: usize, reason: &str) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("io-failed".into()),
        Ok(m) if m.len() > limit as u64 => return Err(reason.into()),
        Ok(_) => check(path, false)?,
    }
    let mut f = io(fs::File::open(path))?;
    let mut out = Vec::new();
    io((&mut f).take(limit as u64 + 1).read_to_end(&mut out))?;
    if out.len() > limit {
        return Err(reason.into());
    }
    Ok(Some(out))
}

pub fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    read_limited(path, JOURNAL_LIMIT, "rc-too-large")
}

pub(crate) fn private_bytes(path: &Path, limit: usize, reason: &str) -> Result<Option<Vec<u8>>> {
    let bytes = read_limited(path, limit, reason)?;
    if bytes.is_some() {
        private_check(path, false, 0o600, false)?;
    }
    Ok(bytes)
}

pub(crate) fn sync_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    io(fs::File::open(path).and_then(|f| f.sync_all()))?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn new_file(path: &Path, mode: u32) -> Result<fs::File> {
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(mode);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // The file inherits the folder's entries until harden_new; a handle opened before then would
        // keep reading what is written later.
        o.share_mode(0);
        let _ = mode;
    }
    let file = io(o.open(path))?;
    harden_new(path, false)?;
    Ok(file)
}

#[cfg(windows)]
fn replace(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(a: *const u16, b: *const u16, flags: u32) -> i32;
    }
    let a: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let b: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `a` and `b` are NUL-terminated UTF-16 paths; flags are MOVEFILE_REPLACE_EXISTING | WRITE_THROUGH.
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), 0x1 | 0x8) } == 0 {
        Err("rename-failed".into())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace(from: &Path, to: &Path) -> Result<()> {
    io(fs::rename(from, to))
}

pub fn atomic(path: &Path, before: Option<&[u8]>, after: &[u8], mode: u32) -> Result<()> {
    #[cfg(unix)]
    let _executable_write = (mode & 0o111 != 0).then(crate::process_spawn::executable_write);
    let parent = path.parent().ok_or("unsafe-file")?;
    check(parent, true)?;
    rc_acl_check(path)?;
    let tmp = parent.join(format!(".ocx-cli-{}", Uuid::new_v4()));
    let result = (|| {
        let original = fs::symlink_metadata(path).ok();
        let mut f = new_file(&tmp, mode)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            io(f.set_permissions(fs::Permissions::from_mode(mode)))?;
        }
        io(f.write_all(after))?;
        io(f.sync_all())?;
        let observed = fs::symlink_metadata(path).ok();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if original
                .as_ref()
                .map(|m| (m.dev(), m.ino(), m.mode(), m.mtime(), m.mtime_nsec()))
                != observed
                    .as_ref()
                    .map(|m| (m.dev(), m.ino(), m.mode(), m.mtime(), m.mtime_nsec()))
            {
                return Err("concurrent-edit".into());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if original
                .as_ref()
                .map(|m| (m.creation_time(), m.last_write_time(), m.file_attributes()))
                != observed
                    .as_ref()
                    .map(|m| (m.creation_time(), m.last_write_time(), m.file_attributes()))
            {
                return Err("concurrent-edit".into());
            }
        }
        rc_acl_check(path)?;
        if read_bytes(path)?.as_deref() != before {
            return Err("concurrent-edit".into());
        }
        // Publish only after closing the writer so a terminal never executes an open write handle.
        drop(f);
        replace(&tmp, path)?;
        #[cfg(unix)]
        io(fs::File::open(parent).and_then(|f| f.sync_all()))?;
        Ok(())
    })();
    let _ = fs::remove_file(tmp);
    result
}

pub(crate) fn lock(root: &Path) -> Result<LockGuard> {
    let p = root.join("cli.lock");
    let existed = fs::symlink_metadata(&p).is_ok();
    if fs::symlink_metadata(&p).is_ok() {
        check(&p, false)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if io(fs::metadata(&p))?.permissions().mode() & 0o777 != 0o600 {
                return Err("lock-permissions".into());
            }
        }
    }
    let mut o = fs::OpenOptions::new();
    o.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let f = io(o.open(&p))?;
    if !existed {
        harden_new(&p, false)?;
    }
    private_check(&p, false, 0o600, false)?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: `f` owns a live fd; LOCK_EX | LOCK_NB (2 | 4) provides nonblocking exclusion.
        if unsafe { flock(f.as_raw_fd(), 2 | 4) } != 0 {
            return Err("lock-busy".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let mut v = Overlapped::zero();
        // SAFETY: `f` owns a live handle; flags are LOCKFILE_FAIL_IMMEDIATELY | LOCKFILE_EXCLUSIVE_LOCK.
        if unsafe { LockFileEx(f.as_raw_handle(), 1 | 2, 0, 1, 0, &mut v) } == 0 {
            return Err("lock-busy".into());
        }
    }
    // A failed acquisition must only close its own file, never unlock another owner.
    Ok(LockGuard { file: f })
}

#[cfg(test)]
#[path = "cli_command_fs_tests.rs"]
pub(crate) mod tests;

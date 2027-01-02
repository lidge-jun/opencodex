pub mod alias_lock;
pub mod compensation;
pub mod explicit_route;
pub mod operations;
mod operations_parse;
pub mod route_select;
pub mod ssh_argv;
pub mod ssh_runner;
pub mod supervisor;
pub mod supervisor_runtime;
pub mod tunnel_state;

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use crate::combo_cooldown::days_from_civil;
use crate::security::write_secret_file_atomic;

#[cfg(all(
    unix,
    any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )
))]
pub(crate) const O_NOFOLLOW: i32 = 0x0100;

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
pub(crate) const O_NOFOLLOW: i32 = 0x8000;

#[cfg(all(
    unix,
    any(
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
    )
))]
pub(crate) const O_NOFOLLOW: i32 = 0x2_0000;

#[cfg(unix)]
pub(crate) fn current_euid() -> io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    use std::sync::OnceLock;

    static EUID: OnceLock<u32> = OnceLock::new();
    if let Some(&uid) = EUID.get() {
        return Ok(uid);
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let uid = fs::metadata("/proc/self")?.uid();
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let uid = {
        use std::os::unix::fs::OpenOptionsExt;
        let suffix = crate::security::generate_csprng_hex_token()?;
        let probe = std::env::temp_dir().join(format!(".ocx-uid-probe-{}", &suffix[..16]));
        let file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&probe)?;
        let uid = file.metadata()?.uid();
        drop(file);
        let _ = fs::remove_file(&probe);
        uid
    };
    let _ = EUID.set(uid);
    Ok(uid)
}

pub(crate) fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        let meta = fs::symlink_metadata(dir)?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "private directory must not be a symlink",
            ));
        }
        if meta.uid() != current_euid()? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "private directory is owned by another user",
            ));
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
        let meta = fs::symlink_metadata(dir)?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "private directory must not be a symlink",
            ));
        }
    }
    Ok(())
}

pub(crate) fn open_private_regular_file(path: &Path, parent_dir: &Path) -> io::Result<File> {
    ensure_private_dir(parent_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(O_NOFOLLOW)
            .open(path)?;
        let lstat = fs::symlink_metadata(path)?;
        let fstat = file.metadata()?;
        if lstat.file_type().is_symlink()
            || !lstat.file_type().is_file()
            || !fstat.file_type().is_file()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "private file must be a regular file",
            ));
        }
        if fstat.dev() != lstat.dev() || fstat.ino() != lstat.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "private file changed during open",
            ));
        }
        if fstat.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "private file must not be hard-linked",
            ));
        }
        if fstat.uid() != current_euid()? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "private file is owned by another user",
            ));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.file_type().is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "private file must be a regular file",
                ));
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(path)
    }
}

/// Serializes read-modify-write sections on shared link state files (`operations.json`,
/// `compensation.json`) across threads and processes using a process mutex plus an OS
/// advisory file lock on a private `.link-mutation.lock` file (never unlinked).
pub(crate) fn with_link_mutation_lock<T, E, F>(target_path: &Path, action: F) -> Result<T, E>
where
    F: FnOnce() -> Result<T, E>,
    E: From<io::Error>,
{
    static PROCESS_MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _in_proc = PROCESS_MUTATION_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let parent = target_path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target path has no parent"))?;
    let lock_path = parent.join(".link-mutation.lock");
    let file = open_private_regular_file(&lock_path, parent)?;
    file.lock()?;
    let result = action();
    let _ = file.unlock();
    result
}

pub(crate) fn atomic_write_private_file(path: &Path, content: &str) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target path has no parent"))?;
    ensure_private_dir(parent)?;
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.file_type().is_file() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "refusing symlinked or non-regular target file",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    write_secret_file_atomic(parent, path, content)
}

pub fn parse_iso8601_ms(ts: &str) -> Option<i64> {
    let b = ts.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || (b[10] != b'T' && b[10] != b't')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let parse_digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let s = ts.get(range)?;
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse::<i64>().ok())?
    };
    let year = parse_digits(0..4)?;
    let month = parse_digits(5..7)?;
    let day = parse_digits(8..10)?;
    let hour = parse_digits(11..13)?;
    let minute = parse_digits(14..16)?;
    let second = parse_digits(17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut rest = &ts[19..];
    let millis = if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|c| c.is_ascii_digit()).count();
        if frac_len == 0 || frac_len > 9 {
            return None;
        }
        let frac = &after_dot[..frac_len];
        rest = &after_dot[frac_len..];
        let padded = format!("{frac:0<3}");
        padded[..3].parse::<i64>().ok()?
    } else {
        0
    };
    let tz_offset_secs = match rest {
        "Z" | "z" => 0i64,
        _ => {
            let sign = match rest.as_bytes().first() {
                Some(b'+') => 1i64,
                Some(b'-') => -1i64,
                _ => return None,
            };
            let tz = &rest[1..];
            if tz.len() != 5 || tz.as_bytes()[2] != b':' {
                return None;
            }
            let tz_h = tz[0..2]
                .bytes()
                .all(|c| c.is_ascii_digit())
                .then(|| tz[0..2].parse::<i64>().ok())??;
            let tz_m = tz[3..5]
                .bytes()
                .all(|c| c.is_ascii_digit())
                .then(|| tz[3..5].parse::<i64>().ok())??;
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            sign * (tz_h * 3600 + tz_m * 60)
        }
    };
    let secs = days_from_civil(year, month, day)
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(tz_offset_secs)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

pub fn format_iso8601_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

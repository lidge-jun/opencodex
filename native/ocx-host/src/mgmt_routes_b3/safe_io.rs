//! Safe host-private I/O helpers, cross-platform `O_NOFOLLOW` bounded passive
//! readers, identifier validators, and secret/path sanitization for Batch 3.
//!
//! Architectural boundary: `ocx-host` NEVER directly opens for write any user
//! client config file or `CODEX_HOME` file. All write helpers here are strictly
//! confined to host-owned state directories under `$OPENCODEX_HOME`.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::worker_client::sanitize_worker_text;

pub const MAX_PASSIVE_READ_BYTES: usize = 4 * 1024 * 1024;

pub const INTEGRATION_CLIENT_IDS: [&str; 28] = [
    "qoder",
    "qoder-cn",
    "workbuddy",
    "workbuddy-ai",
    "opencode",
    "pi",
    "omp",
    "hermes",
    "openclaw",
    "kimi",
    "gajae",
    "dsh",
    "dsh-tui",
    "mcode",
    "zcode",
    "commandcode",
    "prime",
    "aside",
    "raycast",
    "omo",
    "cline",
    "kilo",
    "droid",
    "gentle-shell",
    "t3code",
    "github-copilot-app",
    "github-copilot",
    "gemini-cli",
];

pub const NATIVE_INTEGRATION_CLIENT_IDS: [&str; 4] = ["claude", "claude-desktop", "codex", "grok"];
pub const GATEWAY_CLIENT_IDS: [&str; 2] = ["antigravity", "agy"];

/// Cross-platform `O_NOFOLLOW` matching `native/ocx-child/src/platform.rs`.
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

#[cfg(unix)]
const O_NONBLOCK: i32 = {
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    {
        0x0004
    }
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(target_arch = "mips", target_arch = "mips64")
    ))]
    {
        0x0080
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
        all(
            any(target_os = "linux", target_os = "android"),
            any(target_arch = "mips", target_arch = "mips64")
        )
    )))]
    {
        0x0800
    }
};

pub fn is_valid_integration_client_id(id: &str) -> bool {
    INTEGRATION_CLIENT_IDS.contains(&id)
}

pub fn is_valid_native_integration_client_id(id: &str) -> bool {
    NATIVE_INTEGRATION_CLIENT_IDS.contains(&id)
}

pub fn is_valid_gateway_client_id(id: &str) -> bool {
    GATEWAY_CLIENT_IDS.contains(&id)
}

pub fn is_safe_path_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains('\0')
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn is_valid_op_id(op_id: &str) -> bool {
    (1..=128).contains(&op_id.len())
        && is_safe_path_component(op_id)
        && op_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn is_valid_uuid_job_id(job_id: &str) -> bool {
    job_id.len() == 36
        && job_id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

pub fn is_valid_plan_id(plan_id: &str) -> bool {
    (8..=128).contains(&plan_id.len())
        && plan_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn parse_aside_profile_id(raw: &str) -> Option<u64> {
    if raw.is_empty() || (raw.len() > 1 && raw.starts_with('0')) {
        return None;
    }
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

pub fn is_valid_role_name(role: &str) -> bool {
    !role.trim().is_empty()
        && role.len() <= 128
        && is_safe_path_component(role)
        && !role.contains("..")
}

pub fn is_valid_role_batch(batch: &str) -> bool {
    (1..=64).contains(&batch.len())
        && batch
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Exact 16-hex SHA-256 prefix matching TS `src/integrations/ownership.ts:fingerprint()`.
pub fn fingerprint16(bytes: &[u8]) -> String {
    let full = sha256_hex(bytes);
    full[..16].to_owned()
}

pub fn generate_uuid_v4_like() -> String {
    let mut raw = [0u8; 16];
    let _ = getrandom::fill(&mut raw);
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        raw[0],
        raw[1],
        raw[2],
        raw[3],
        raw[4],
        raw[5],
        raw[6],
        raw[7],
        raw[8],
        raw[9],
        raw[10],
        raw[11],
        raw[12],
        raw[13],
        raw[14],
        raw[15]
    )
}

pub fn sanitize_public_error(msg: &str) -> String {
    sanitize_worker_text(msg)
}

pub fn reject_symlink_path(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing symlink path",
        )),
        #[cfg(windows)]
        Ok(meta) => {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "refusing reparse point",
                ));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

pub fn open_readonly_nofollow(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "target is not a regular file",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "target is a reparse point",
            ));
        }
    }
    Ok(file)
}

/// Read a regular file with `O_NOFOLLOW`, rejecting symlinks, non-regular files,
/// and files exceeding `max_bytes`.
pub fn read_bounded_regular_file_nofollow(path: &Path, max_bytes: usize) -> io::Result<Vec<u8>> {
    let file = open_readonly_nofollow(path)?;
    let mut buf = Vec::new();
    let limit = max_bytes as u64 + 1;
    file.take(limit).read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("file exceeds maximum allowed size of {max_bytes} bytes"),
        ));
    }
    Ok(buf)
}

/// Resolve and validate every intermediate directory under `root` is a non-symlink
/// directory before returning the joined path.
pub fn resolve_contained_no_symlink(root: &Path, segments: &[&str]) -> io::Result<PathBuf> {
    if segments.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "empty relative path",
        ));
    }
    reject_symlink_path(root)?;
    let mut cur = root.to_path_buf();
    for (idx, seg) in segments.iter().enumerate() {
        if !is_safe_path_component(seg) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe path segment",
            ));
        }
        cur.push(seg);
        let is_leaf = idx + 1 == segments.len();
        if !is_leaf {
            match fs::symlink_metadata(&cur) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "intermediate path is not a real directory",
                        ));
                    }
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        if meta.file_attributes() & 0x400 != 0 {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidInput,
                                "intermediate directory is a reparse point",
                            ));
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
    }
    Ok(cur)
}

pub fn read_bounded_contained_file(
    root: &Path,
    segments: &[&str],
    max_bytes: usize,
) -> io::Result<Vec<u8>> {
    let target = resolve_contained_no_symlink(root, segments)?;
    read_bounded_regular_file_nofollow(&target, max_bytes)
}

/// Atomically write a host-private state file strictly inside `root` (e.g.
/// `$OPENCODEX_HOME/host-worker-intents` or `$OPENCODEX_HOME/integrations`).
/// Never used for user client configs or `CODEX_HOME`.
pub fn atomic_write_host_state_file(
    root: &Path,
    segments: &[&str],
    bytes: &[u8],
) -> io::Result<PathBuf> {
    let target = resolve_contained_no_symlink(root, segments)?;
    if let Some(parent) = target.parent() {
        ensure_private_dir_chain(root, parent)?;
    }
    reject_symlink_path(&target)?;
    let nonce = generate_uuid_v4_like();
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid filename"))?;
    let tmp_path = target.with_file_name(format!(".{file_name}.ocx-host.{nonce}.tmp"));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut tmp = opts.open(&tmp_path)?;
    if let Err(err) = tmp.write_all(bytes).and_then(|()| tmp.sync_all()) {
        drop(tmp);
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    drop(tmp);
    if let Err(err) = fs::rename(&tmp_path, &target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(target)
}

/// Append a single JSON line with leading + trailing `\n` and `fsync`, matching
/// `src/integrations/journal.ts:appendJournalLine` for crash-safe TS interop.
pub fn append_host_journal_line(
    root: &Path,
    segments: &[&str],
    json_line: &str,
) -> io::Result<PathBuf> {
    let target = resolve_contained_no_symlink(root, segments)?;
    if let Some(parent) = target.parent() {
        ensure_private_dir_chain(root, parent)?;
    }
    reject_symlink_path(&target)?;
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = opts.open(&target)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "journal target is not a regular file",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "journal target is a reparse point",
            ));
        }
    }
    let payload = format!("\n{json_line}\n");
    file.write_all(payload.as_bytes())?;
    let _ = file.sync_all();
    Ok(target)
}

fn ensure_private_dir_chain(root: &Path, target_dir: &Path) -> io::Result<()> {
    if !target_dir.starts_with(root) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "directory escapes host state root",
        ));
    }
    fs::create_dir_all(target_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target_dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

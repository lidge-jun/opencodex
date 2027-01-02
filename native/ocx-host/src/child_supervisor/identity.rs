use std::fmt::Write as _;
use std::fs;
#[cfg(target_os = "linux")]
use std::io;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg(target_os = "linux")]
use crate::security::generate_uuid_v4;

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "dragonfly"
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
pub(crate) const O_NOFOLLOW: i32 = 0x2_0000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid_namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unprovable: Option<bool>,
}

impl OwnerScope {
    pub fn unprovable() -> Self {
        Self {
            unprovable: Some(true),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessObservation {
    Running,
    Exited,
    Unknown,
}

pub fn is_valid_pid(pid: u32) -> bool {
    pid > 0 && pid <= i32::MAX as u32
}

pub fn is_valid_child_pid(pid: u32) -> bool {
    pid > 1 && pid <= i32::MAX as u32
}

pub fn scope_digest(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            hasher.update([0u8]);
        }
        hasher.update(part.as_bytes());
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn init_pid_namespace_scope() -> &'static str {
    static INIT: OnceLock<String> = OnceLock::new();
    INIT.get_or_init(|| scope_digest(&["pid", "pid:[4026531836]"]))
}

pub fn root_overlay_upperdir_from_mountinfo(mountinfo: &str) -> Option<String> {
    let mut upperdir = None;
    for line in mountinfo.split('\n') {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        if left.split(' ').nth(4) != Some("/") {
            continue;
        }
        let mut right_fields = right.split(' ');
        let fstype = right_fields.next().unwrap_or("");
        let _source = right_fields.next();
        let super_options = right_fields.next().unwrap_or("");
        upperdir = if fstype == "overlay" {
            super_options
                .split(',')
                .find_map(|opt| opt.strip_prefix("upperdir="))
                .filter(|val| !val.is_empty() && has_64_hex_segment(val))
                .map(str::to_owned)
        } else {
            None
        };
    }
    upperdir
}

fn has_64_hex_segment(path: &str) -> bool {
    let mut segments = path.split('/');
    let _first = segments.next();
    let mut prev = segments.next();
    for next in segments {
        if let Some(candidate) = prev
            && candidate.len() == 64
            && candidate
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return true;
        }
        prev = Some(next);
    }
    false
}

fn is_lower_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return false;
        }
    }
    true
}

#[cfg(target_os = "linux")]
fn is_valid_ns_link(raw: &str, prefix: &str) -> bool {
    let Some(rest) = raw.strip_prefix(prefix) else {
        return false;
    };
    let Some(digits) = rest.strip_suffix(']') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_ticks(raw: &str, max_digits: usize, allow_zero: bool) -> bool {
    if raw.is_empty() || raw.len() > max_digits || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if raw == "0" {
        return allow_zero;
    }
    !raw.starts_with('0')
}

pub fn is_valid_start_id(raw: &str) -> bool {
    if raw.len() > 80 {
        return false;
    }
    if let Some(rest) = raw.strip_prefix("linux:") {
        let Some((boot, ticks)) = rest.split_once(':') else {
            return false;
        };
        return is_lower_uuid(boot) && is_valid_ticks(ticks, 20, true);
    }
    if let Some(rest) = raw.strip_prefix("darwin:") {
        let Some((sec, usec)) = rest.split_once(':') else {
            return false;
        };
        return is_valid_ticks(sec, 20, false) && is_valid_ticks(usec, 6, true);
    }
    if let Some(ticks) = raw.strip_prefix("win32:") {
        return is_valid_ticks(ticks, 19, false);
    }
    false
}

pub fn current_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let trimmed = boot.trim();
        is_lower_uuid(trimmed).then(|| trimmed.to_owned())
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

fn read_hostname() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        fs::read_to_string("/proc/sys/kernel/hostname")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    }
    #[cfg(not(target_os = "linux"))]
    {
        fs::read_to_string("/etc/hostname")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    }
}

pub fn compute_owner_scope() -> OwnerScope {
    #[cfg(target_os = "linux")]
    {
        let Some(hostname) = read_hostname() else {
            let nonce = generate_uuid_v4().unwrap_or_else(|_| "unknown".to_owned());
            return OwnerScope {
                host: Some(scope_digest(&["unverifiable", &nonce])),
                ..OwnerScope::default()
            };
        };
        let boot = current_boot_id();
        let network = fs::read_link("/proc/self/ns/net")
            .ok()
            .and_then(|p| p.into_os_string().into_string().ok())
            .filter(|s| is_valid_ns_link(s, "net:["));
        let pid_ns = fs::read_link("/proc/self/ns/pid")
            .ok()
            .and_then(|p| p.into_os_string().into_string().ok())
            .filter(|s| is_valid_ns_link(s, "pid:["));
        let container = fs::read_to_string("/proc/self/mountinfo")
            .ok()
            .and_then(|m| root_overlay_upperdir_from_mountinfo(&m));

        let mut scope = OwnerScope {
            host: Some(scope_digest(&["linux", &hostname])),
            ..OwnerScope::default()
        };
        if let (Some(b), Some(n)) = (boot.as_deref(), network.as_deref()) {
            scope.boot = Some(scope_digest(&["boot", b]));
            scope.network = Some(scope_digest(&["net", n]));
        }
        if let Some(c) = container.as_deref() {
            scope.container = Some(scope_digest(&["container", c]));
        }
        if scope.network.is_none() && scope.container.is_none() {
            let nonce = generate_uuid_v4().unwrap_or_else(|_| "unknown".to_owned());
            return OwnerScope {
                host: Some(scope_digest(&["unverifiable", &nonce])),
                ..OwnerScope::default()
            };
        }
        if let Some(p) = pid_ns.as_deref() {
            scope.pid_namespace = Some(scope_digest(&["pid", p]));
        }
        scope
    }
    #[cfg(not(target_os = "linux"))]
    {
        let platform = if cfg!(target_os = "macos") {
            "darwin"
        } else if cfg!(windows) {
            "win32"
        } else {
            std::env::consts::OS
        };
        match read_hostname() {
            Some(hostname) => OwnerScope {
                host: Some(scope_digest(&[platform, &hostname])),
                ..OwnerScope::default()
            },
            None => OwnerScope::unprovable(),
        }
    }
}

pub fn same_pid_space(recorded: &OwnerScope, own: &OwnerScope) -> bool {
    if recorded.unprovable == Some(true) || own.unprovable == Some(true) {
        return false;
    }
    let Some(own_host) = own.host.as_deref() else {
        return false;
    };
    if recorded.host.as_deref() != Some(own_host) {
        return false;
    }
    if own.network.is_none() && own.container.is_none() {
        return recorded.boot.is_none()
            && recorded.network.is_none()
            && recorded.container.is_none()
            && recorded.pid_namespace.is_none();
    }
    let Some(own_pid_ns) = own.pid_namespace.as_deref() else {
        return false;
    };
    if recorded.pid_namespace.as_deref() != Some(own_pid_ns) {
        return false;
    }
    own_pid_ns == init_pid_namespace_scope() || (own.boot.is_some() && recorded.boot == own.boot)
}

pub fn provable_owner_scope(own: &OwnerScope) -> Option<OwnerScope> {
    if cfg!(target_os = "linux") && own.pid_namespace.is_none() {
        return None;
    }
    same_pid_space(own, own).then(|| own.clone())
}

#[cfg(target_os = "linux")]
fn parse_linux_proc_stat(pid: u32, stat: &str, boot_id: &str) -> Option<(bool, String)> {
    let prefix = format!("{pid} (");
    if !stat.starts_with(&prefix) {
        return None;
    }
    let end = stat.rfind(") ")?;
    let after = &stat[end + 2..];
    let defunct = matches!(after.as_bytes().first(), Some(b'Z' | b'X'));
    let ticks = after.split_ascii_whitespace().nth(19)?;
    if !is_valid_ticks(ticks, 20, true) || !is_lower_uuid(boot_id) {
        return None;
    }
    Some((defunct, format!("linux:{boot_id}:{ticks}")))
}

pub fn start_identity_of(pid: u32) -> Option<String> {
    if !is_valid_pid(pid) {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let boot = current_boot_id()?;
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (_, start_id) = parse_linux_proc_stat(pid, &stat, &boot)?;
        Some(start_id)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn is_process_defunct_linux(pid: u32) -> bool {
    let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    let prefix = format!("{pid} (");
    if !stat.starts_with(&prefix) {
        return false;
    }
    let Some(end) = stat.rfind(") ") else {
        return false;
    };
    matches!(stat.as_bytes().get(end + 2), Some(b'Z' | b'X'))
}

pub fn observe_process(
    pid: u32,
    recorded_start_id: &str,
    recorded_scope: &OwnerScope,
    own_scope: &OwnerScope,
) -> ProcessObservation {
    if !is_valid_pid(pid)
        || !is_valid_start_id(recorded_start_id)
        || !same_pid_space(recorded_scope, own_scope)
    {
        return ProcessObservation::Unknown;
    }
    #[cfg(target_os = "linux")]
    {
        let Some(boot) = current_boot_id() else {
            return ProcessObservation::Unknown;
        };
        let Some(rest) = recorded_start_id.strip_prefix("linux:") else {
            return ProcessObservation::Unknown;
        };
        if let Some((recorded_boot, _)) = rest.split_once(':')
            && recorded_boot != boot
        {
            return ProcessObservation::Exited;
        }
        match fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => {
                let Some((defunct, current_id)) = parse_linux_proc_stat(pid, &stat, &boot) else {
                    return ProcessObservation::Unknown;
                };
                if current_id != recorded_start_id || defunct {
                    ProcessObservation::Exited
                } else {
                    ProcessObservation::Running
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if super::cleanup::probe_pid_eperm_or_alive_unix(pid) {
                    ProcessObservation::Unknown
                } else {
                    ProcessObservation::Exited
                }
            }
            Err(_) => ProcessObservation::Unknown,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pid, recorded_start_id);
        ProcessObservation::Unknown
    }
}

pub fn lockless_owner_filename(
    scope: &OwnerScope,
    pid: u32,
    start_id: &str,
    boot_id: Option<&str>,
    writer_epoch: u64,
) -> Result<String, super::SupervisorError> {
    let payload = serde_json::to_vec(&(scope, pid, start_id, boot_id, writer_epoch))
        .map_err(|e| super::SupervisorError::Io(format!("serialize lockless owner key: {e}")))?;
    let digest = Sha256::digest(&payload);
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(format!("owned-processes-{hex}.json"))
}

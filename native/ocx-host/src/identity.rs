//! Runtime identity, owner-scope calculation, and `runtime-port.json` publication.
//!
//! Matches the TypeScript authority in `src/config/process-state.ts`,
//! `src/lib/process-holder.mjs`, and `src/server/runtime-capabilities.ts`.

use std::fmt;
use std::fs;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::attestation::is_base64url_256;
use crate::management::{BUILD_SHA, VERSION};
use crate::secret::REDACTED;
use crate::security::write_secret_file_atomic;

pub const RUNTIME_PORT_FILE: &str = "runtime-port.json";
pub const RUNTIME_ENGINE: &str = "rust";
pub const RUNTIME_API_REVISION: u32 = 1;
pub const RUNTIME_STATE_SCHEMA: u32 = 1;

const MAX_RUNTIME_PORT_BYTES: u64 = 32 * 1024;
const INIT_PID_NS_INODE: &str = "pid:[4026531836]";

/// Canonical identity of this `ocx-host` build and state schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeIdentity {
    pub engine: String,
    pub version: String,
    pub build_sha: String,
    pub api_revision: u32,
    pub state_schema: u32,
}

impl RuntimeIdentity {
    pub fn current() -> Self {
        Self {
            engine: RUNTIME_ENGINE.to_owned(),
            version: VERSION.to_owned(),
            build_sha: BUILD_SHA.to_owned(),
            api_revision: RUNTIME_API_REVISION,
            state_schema: RUNTIME_STATE_SCHEMA,
        }
    }

    /// Build SHA as `Option<&str>`, returning `None` when unknown (matches TS `buildSha: string | null`).
    pub fn optional_build_sha(&self) -> Option<&str> {
        let trimmed = self.build_sha.trim();
        if trimmed.is_empty() || trimmed == "unknown" {
            None
        } else {
            Some(trimmed)
        }
    }
}

/// Process record published to `$OPENCODEX_HOME/runtime-port.json` once the
/// listener is bound and the `WriterLease` is held.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePortRecord {
    pub engine: String,
    pub version: String,
    pub build_sha: String,
    pub api_revision: u32,
    pub state_schema: u32,
    pub pid: u32,
    pub port: u16,
    pub hostname: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<String>,
    pub attestation_secret: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_scope: Option<Value>,
}

impl fmt::Debug for RuntimePortRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RuntimePortRecord")
            .field("engine", &self.engine)
            .field("version", &self.version)
            .field("build_sha", &self.build_sha)
            .field("api_revision", &self.api_revision)
            .field("state_schema", &self.state_schema)
            .field("pid", &self.pid)
            .field("port", &self.port)
            .field("hostname", &self.hostname)
            .field("start_time", &self.start_time)
            .field("attestation_secret", &REDACTED)
            .field("owner_scope", &self.owner_scope)
            .finish()
    }
}

impl RuntimePortRecord {
    pub fn for_current_process(port: u16, hostname: &str, attestation_secret: String) -> Self {
        let identity = RuntimeIdentity::current();
        Self {
            engine: identity.engine,
            version: identity.version,
            build_sha: identity.build_sha,
            api_revision: identity.api_revision,
            state_schema: identity.state_schema,
            pid: std::process::id(),
            port,
            hostname: hostname.to_owned(),
            start_time: self_start_identity(),
            attestation_secret,
            owner_scope: Some(self_owner_scope()),
        }
    }
}

/// Atomically publish `$OPENCODEX_HOME/runtime-port.json` with `0600` permissions.
pub fn write_runtime_port(home: &Path, record: &RuntimePortRecord) -> io::Result<()> {
    if !is_base64url_256(&record.attestation_secret) || record.pid == 0 || record.port == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid runtime-port.json record",
        ));
    }
    fs::create_dir_all(home)?;
    let mut payload = serde_json::to_string_pretty(record)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    payload.push('\n');
    write_secret_file_atomic(home, &home.join(RUNTIME_PORT_FILE), &payload)
}

/// Read and parse `$OPENCODEX_HOME/runtime-port.json`, bounded to 32 KiB.
pub fn read_runtime_port(home: &Path) -> Option<RuntimePortRecord> {
    let path = home.join(RUNTIME_PORT_FILE);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.file_type().is_file()
        || meta.file_type().is_symlink()
        || meta.len() > MAX_RUNTIME_PORT_BYTES
    {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    serde_json::from_str::<RuntimePortRecord>(&text).ok()
}

/// Snapshot-guarded removal: deletes `runtime-port.json` only if it still names
/// `(expected_pid, expected_secret)` so a departing host can never remove a
/// replacement's record.
pub fn remove_runtime_port_if_owned(home: &Path, expected_pid: u32, expected_secret: &str) {
    let Some(current) = read_runtime_port(home) else {
        return;
    };
    if current.pid == expected_pid && current.attestation_secret == expected_secret {
        let _ = fs::remove_file(home.join(RUNTIME_PORT_FILE));
    }
}

pub(crate) fn scope_digest(parts: &[&str]) -> String {
    let joined = parts.join("\0");
    let digest = Sha256::digest(joined.as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub(crate) fn init_pid_namespace_scope() -> String {
    scope_digest(&["pid", INIT_PID_NS_INODE])
}

/// Linux OS boot UUID, or `None` on non-Linux platforms (matches `home-lease-descriptor.ts`).
pub fn current_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let raw = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let trimmed = raw.trim();
        if is_uuid_lower_36(trimmed) {
            Some(trimmed.to_owned())
        } else {
            None
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// OS creation identity for `pid`, matching `startIdentityOf` in `src/lib/process-holder.mjs`:
/// `linux:<boot_id>:<starttime_ticks>` on Linux.
pub fn start_identity_of(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let prefix = format!("{pid} (");
        if !stat.starts_with(&prefix) {
            return None;
        }
        let end = stat.rfind(") ")?;
        let ticks = stat[end + 2..].split_whitespace().nth(19)?;
        if ticks.is_empty() || ticks.len() > 20 || !ticks.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let boot = current_boot_id()?;
        Some(format!("linux:{boot}:{ticks}"))
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

pub fn self_start_identity() -> Option<String> {
    start_identity_of(std::process::id())
}

/// Computes `ownerScope` using the exact digest rules of `src/lib/process-holder.mjs`.
pub fn self_owner_scope() -> Value {
    #[cfg(target_os = "linux")]
    {
        let host_name = fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|s| s.trim().to_owned())
            .unwrap_or_default();
        let boot = current_boot_id();
        let network = fs::read_link("/proc/self/ns/net")
            .ok()
            .and_then(|p| p.to_str().map(str::to_owned))
            .filter(|s| is_ns_link(s, "net"));
        let pid_ns = fs::read_link("/proc/self/ns/pid")
            .ok()
            .and_then(|p| p.to_str().map(str::to_owned))
            .filter(|s| is_ns_link(s, "pid"));
        let container = fs::read_to_string("/proc/self/mountinfo")
            .ok()
            .and_then(|text| root_overlay_upperdir_from_mountinfo(&text));

        let mut scope = Map::new();
        scope.insert("host".into(), json!(scope_digest(&["linux", &host_name])));
        if let (Some(boot_id), Some(net_ns)) = (boot.as_deref(), network.as_deref()) {
            scope.insert("boot".into(), json!(scope_digest(&["boot", boot_id])));
            scope.insert("network".into(), json!(scope_digest(&["net", net_ns])));
        }
        if let Some(upper) = container.as_deref() {
            scope.insert(
                "container".into(),
                json!(scope_digest(&["container", upper])),
            );
        }
        if !scope.contains_key("network") && !scope.contains_key("container") {
            let fallback = crate::security::generate_uuid_v4()
                .unwrap_or_else(|_| format!("pid-{}", std::process::id()));
            return json!({ "host": scope_digest(&["unverifiable", &fallback]) });
        }
        if let Some(pid_ns_val) = pid_ns.as_deref() {
            scope.insert(
                "pidNamespace".into(),
                json!(scope_digest(&["pid", pid_ns_val])),
            );
        } else {
            return json!({ "unprovable": true });
        }
        Value::Object(scope)
    }
    #[cfg(not(target_os = "linux"))]
    {
        json!({ "unprovable": true })
    }
}

pub(crate) fn same_pid_space(recorded: Option<&Value>, own: &Value) -> bool {
    let (Some(rec), Some(own_obj)) = (recorded.and_then(Value::as_object), own.as_object()) else {
        return false;
    };
    let (Some(rec_host), Some(own_host)) = (
        rec.get("host").and_then(Value::as_str),
        own_obj.get("host").and_then(Value::as_str),
    ) else {
        return false;
    };
    if rec_host != own_host {
        return false;
    }
    if !own_obj.contains_key("network") && !own_obj.contains_key("container") {
        return !rec.contains_key("boot")
            && !rec.contains_key("network")
            && !rec.contains_key("container")
            && !rec.contains_key("pidNamespace");
    }
    let Some(own_pid_ns) = own_obj.get("pidNamespace").and_then(Value::as_str) else {
        return false;
    };
    if rec.get("pidNamespace").and_then(Value::as_str) != Some(own_pid_ns) {
        return false;
    }
    if own_pid_ns == init_pid_namespace_scope() {
        return true;
    }
    own_obj
        .get("boot")
        .and_then(Value::as_str)
        .is_some_and(|b| rec.get("boot").and_then(Value::as_str) == Some(b))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HolderLiveness {
    Running,
    Exited,
    Unknown,
}

/// Observe whether a recorded process holder is still alive in the same PID space.
pub(crate) fn observe_holder_liveness(
    pid: u32,
    start_id: Option<&str>,
    recorded_scope: Option<&Value>,
    released: bool,
) -> HolderLiveness {
    if released {
        return HolderLiveness::Exited;
    }
    if pid == 0 {
        return HolderLiveness::Unknown;
    }
    #[cfg(target_os = "linux")]
    {
        let own_scope = self_owner_scope();
        let scoped = recorded_scope.is_some_and(|v| !v.is_null());
        let in_pid_space = scoped && same_pid_space(recorded_scope, &own_scope);
        let stat_path = format!("/proc/{pid}/stat");
        let stat = match fs::read_to_string(&stat_path) {
            Ok(text) => text,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return if !scoped || in_pid_space {
                    HolderLiveness::Exited
                } else {
                    HolderLiveness::Unknown
                };
            }
            Err(_) => return HolderLiveness::Unknown,
        };
        if !in_pid_space {
            return HolderLiveness::Unknown;
        }
        let Some(end) = stat.rfind(") ") else {
            return HolderLiveness::Unknown;
        };
        let after = &stat[end + 2..];
        if after.starts_with('Z') || after.starts_with('X') {
            return HolderLiveness::Exited;
        }
        let Some(expected_start) = start_id else {
            return HolderLiveness::Unknown;
        };
        match start_identity_of(pid) {
            Some(current) if current == expected_start => HolderLiveness::Running,
            Some(_) => HolderLiveness::Exited,
            None => HolderLiveness::Unknown,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (start_id, recorded_scope);
        HolderLiveness::Unknown
    }
}

#[cfg(target_os = "linux")]
fn is_uuid_lower_36(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

#[cfg(target_os = "linux")]
fn is_ns_link(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .and_then(|s| s.strip_prefix(":["))
        .and_then(|s| s.strip_suffix(']'))
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(target_os = "linux")]
pub(crate) fn root_overlay_upperdir_from_mountinfo(mountinfo: &str) -> Option<String> {
    let mut upperdir = None;
    for line in mountinfo.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        if left.split(' ').nth(4) != Some("/") {
            continue;
        }
        let mut right_parts = right.split(' ');
        let fstype = right_parts.next().unwrap_or("");
        let _source = right_parts.next();
        let super_opts = right_parts.next().unwrap_or("");
        if fstype != "overlay" {
            upperdir = None;
            continue;
        }
        let found = super_opts
            .split(',')
            .find_map(|opt| opt.strip_prefix("upperdir="))
            .filter(|path| has_64_hex_segment(path))
            .map(str::to_owned);
        upperdir = found;
    }
    upperdir
}

#[cfg(target_os = "linux")]
fn has_64_hex_segment(path: &str) -> bool {
    path.split('/')
        .any(|seg| seg.len() == 64 && seg.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

#[cfg(test)]
mod tests {
    use super::{
        RUNTIME_API_REVISION, RUNTIME_ENGINE, RUNTIME_STATE_SCHEMA, RuntimeIdentity,
        init_pid_namespace_scope, scope_digest,
    };

    #[test]
    fn runtime_identity_exposes_canonical_fields() {
        let id = RuntimeIdentity::current();
        assert_eq!(id.engine, RUNTIME_ENGINE);
        assert_eq!(id.api_revision, RUNTIME_API_REVISION);
        assert_eq!(id.state_schema, RUNTIME_STATE_SCHEMA);
        assert!(!id.version.is_empty());
        assert!(!id.build_sha.is_empty());
    }

    #[test]
    fn scope_digest_matches_ts_sha256_prefix() {
        // Matches `createHash("sha256").update("pid\0pid:[4026531836]").digest("hex").slice(0, 32)`
        assert_eq!(
            init_pid_namespace_scope(),
            scope_digest(&["pid", "pid:[4026531836]"])
        );
        assert_eq!(init_pid_namespace_scope().len(), 32);
    }
}

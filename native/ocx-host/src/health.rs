//! `/healthz`, `/readyz`, real OS `/api/system/memory` metrics, and package-replacement
//! integrity guard (`src/server/index/serve-options.ts`, `src/server/management/system-routes.ts`,
//! `src/lib/package-tree-integrity.ts`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;
#[cfg(not(unix))]
use std::time::UNIX_EPOCH;

use hyper::header::{HOST, HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, Response, StatusCode};
use serde_json::json;

use crate::attestation;
use crate::management::{
    BUILD_SHA, BUILD_SHA_SOURCE, RespBody, VERSION, build_dirty, json_response,
};
use crate::state::HostState;

pub const PACKAGE_TREE_RECHECK_MS: u64 = 1_000;
pub const PACKAGE_TREE_CHANGED_MESSAGE: &str = "OpenCodex package files changed while this proxy was running; it restarts on its own, or run 'ocx restart' ('ocx service restart' for a background service).";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PackageTreeObservation {
    pub device: u64,
    pub inode: u64,
    pub mtime_ns: i128,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageGuardStatus {
    Ok,
    Replaced,
    Unreadable,
}

impl PackageGuardStatus {
    pub fn is_ok(self) -> bool {
        self == Self::Ok
    }
}

struct GuardInner {
    watch_path: Option<PathBuf>,
    boot: Option<PackageTreeObservation>,
    last_ok_at: Option<Instant>,
    recheck_ms: u64,
}

/// Watches a package manifest or binary path for in-place rewrite or atomic replacement,
/// matching `src/lib/package-tree-integrity.ts` (comparing `(dev, ino, mtime_ns, size)`,
/// never `ctime` so metadata-only `chmod`/`chown` never false-triggers).
pub struct PackageReplacementGuard {
    inner: Mutex<GuardInner>,
}

impl Default for PackageReplacementGuard {
    fn default() -> Self {
        Self {
            inner: Mutex::new(GuardInner {
                watch_path: None,
                boot: None,
                last_ok_at: None,
                recheck_ms: PACKAGE_TREE_RECHECK_MS,
            }),
        }
    }
}

impl PackageReplacementGuard {
    pub fn watch_path(&self, path: PathBuf, recheck_ms: u64) {
        let boot = observe_path(&path);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.watch_path = Some(path);
        inner.boot = boot;
        inner.last_ok_at = None;
        inner.recheck_ms = recheck_ms;
    }

    pub fn disarm(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.watch_path = None;
        inner.boot = None;
        inner.last_ok_at = None;
    }

    pub fn status(&self) -> PackageGuardStatus {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref path) = inner.watch_path else {
            return PackageGuardStatus::Ok;
        };
        let now = Instant::now();
        if let Some(last_ok) = inner.last_ok_at
            && now.duration_since(last_ok).as_millis() < u128::from(inner.recheck_ms)
        {
            return PackageGuardStatus::Ok;
        }
        let Some(boot) = inner.boot else {
            return PackageGuardStatus::Unreadable;
        };
        let Some(current) = observe_path(path) else {
            inner.last_ok_at = None;
            return PackageGuardStatus::Unreadable;
        };
        if current != boot {
            inner.last_ok_at = None;
            return PackageGuardStatus::Replaced;
        }
        inner.last_ok_at = Some(now);
        PackageGuardStatus::Ok
    }

    pub fn installed_version(&self) -> Option<String> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let path = inner.watch_path.as_ref()?;
        read_manifest_version(path)
    }
}

pub fn observe_path(path: &Path) -> Option<PackageTreeObservation> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    #[cfg(unix)]
    let (device, inode, mtime_ns) = {
        use std::os::unix::fs::MetadataExt;
        let ns = i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec());
        (meta.dev(), meta.ino(), ns)
    };
    #[cfg(not(unix))]
    let (device, inode, mtime_ns) = {
        let ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as i128);
        (0u64, 0u64, ns)
    };
    Some(PackageTreeObservation {
        device,
        inode,
        mtime_ns,
        size,
    })
}

fn read_manifest_version(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&text).ok()?;
    let ver = val.get("version")?.as_str()?;
    is_valid_semver(ver).then(|| ver.to_owned())
}

fn is_valid_semver(ver: &str) -> bool {
    if ver.is_empty() || ver.len() > 64 {
        return false;
    }
    let core = ver.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<_> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && ver
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
}

fn attach_attestation_proof(resp: &mut Response<RespBody>, state: &HostState, headers: &HeaderMap) {
    let challenge = headers
        .get(attestation::CHALLENGE_HEADER)
        .and_then(|v| v.to_str().ok());
    if let (Some(secret), Some(challenge)) = (state.attestation_secret(), challenge)
        && let Some(proof) = attestation::proof(secret, challenge, std::process::id(), state.port())
        && let Ok(value) = HeaderValue::from_str(&proof)
    {
        resp.headers_mut().insert(attestation::PROOF_HEADER, value);
    }
}

/// `GET /healthz`. A valid `x-opencodex-attestation-challenge` adds
/// `x-opencodex-attestation-proof`; an invalid one is ignored (`serve-options.ts:612-636`).
pub fn handle_healthz(state: &HostState, headers: &HeaderMap) -> Response<RespBody> {
    let mut resp = json_response(
        StatusCode::OK,
        &json!({
            "status": "ok",
            "service": "opencodex",
            "version": VERSION,
            "uptime": state.uptime_secs(),
            "pid": std::process::id(),
            "port": state.port(),
            "engine": "rust-m1",
            "buildSha": BUILD_SHA,
            "buildShaSource": BUILD_SHA_SOURCE,
            "buildDirty": build_dirty(),
        }),
    );
    attach_attestation_proof(&mut resp, state, headers);
    resp
}

/// 503 fence emitted when the watched package tree was replaced or became unreadable.
/// Keeps `/healthz` attestation working so the CLI can verify ownership before restarting.
pub fn handle_package_replaced_response(
    state: &HostState,
    path: &str,
    is_healthz: bool,
    is_readyz: bool,
    is_ollama: bool,
    headers: &HeaderMap,
) -> Response<RespBody> {
    let mut resp = if is_healthz || is_readyz {
        let mut body = json!({
            "status": "restart_required",
            "service": "opencodex",
            "version": VERSION,
            "uptime": state.uptime_secs(),
            "pid": std::process::id(),
            "port": state.port(),
            "error": {
                "code": "package_tree_changed",
                "message": PACKAGE_TREE_CHANGED_MESSAGE,
            },
        });
        if is_healthz && let Some(obj) = body.as_object_mut() {
            obj.insert("engine".into(), json!("rust-m1"));
            obj.insert("restartCapability".into(), json!("v1"));
            if let Some(ver) = state.package_guard().installed_version() {
                obj.insert("installedVersion".into(), json!(ver));
            }
        }
        json_response(StatusCode::SERVICE_UNAVAILABLE, &body)
    } else if is_ollama {
        json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "error": PACKAGE_TREE_CHANGED_MESSAGE }),
        )
    } else {
        let _ = path;
        json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({
                "error": {
                    "type": "server_error",
                    "code": "package_tree_changed",
                    "message": PACKAGE_TREE_CHANGED_MESSAGE,
                }
            }),
        )
    };
    resp.headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from_static("5"));
    if is_healthz {
        attach_attestation_proof(&mut resp, state, headers);
    }
    resp
}

/// The decoded readiness path (`/readyz` or `/readyz/`), compared after
/// `decodeURIComponent` so `/readyz%2F` cannot reach another route. Malformed
/// encoding is not a readiness path (`serve-options.ts:359-369`).
pub fn readyz_path(raw_path: &str) -> Option<&'static str> {
    let decoded = percent_decode_path(raw_path)?;
    match decoded.as_str() {
        "/readyz" => Some("/readyz"),
        "/readyz/" => Some("/readyz/"),
        _ => None,
    }
}

fn percent_decode_path(raw: &str) -> Option<String> {
    if !raw.contains('%') {
        return Some(raw.to_owned());
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex_nibble(*bytes.get(i + 1)?)?;
            let lo = hex_nibble(*bytes.get(i + 2)?)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// `GET /readyz`: `ready` is 200; `pending` (draining) is 503 with `Retry-After: 1`.
pub fn handle_readyz(state: &HostState, headers: &HeaderMap) -> Response<RespBody> {
    let draining = state.is_draining();
    let management_url = headers
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .map(|host| format!("http://{host}"));
    let mut resp = json_response(
        if draining {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::OK
        },
        &json!({
            "service": "opencodex",
            "version": VERSION,
            "uptime": state.uptime_secs(),
            "pid": std::process::id(),
            "port": state.port(),
            "status": if draining { "pending" } else { "ready" },
            "protocol": 1,
            "minimumClientProtocol": 1,
            "managementUrl": management_url,
            "features": [],
        }),
    );
    if draining {
        resp.headers_mut()
            .insert(RETRY_AFTER, HeaderValue::from_static("1"));
    }
    resp
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ProcessMemoryMetrics {
    pub rss: u64,
    pub virtual_bytes: u64,
    pub vm_hwm_bytes: u64,
    pub vm_data_bytes: u64,
}

/// Safe (`#![forbid(unsafe_code)]`) process memory reader.
/// On Linux reads `/proc/self/status` (`VmRSS`, `VmSize`, `VmHWM`, `VmData`),
/// falling back to `/proc/self/statm`.
pub fn read_process_memory_metrics() -> ProcessMemoryMetrics {
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = fs::read_to_string("/proc/self/status") {
            let parsed = parse_proc_self_status(&text);
            if parsed.rss > 0 || parsed.virtual_bytes > 0 {
                return parsed;
            }
        }
        if let Ok(statm) = fs::read_to_string("/proc/self/statm") {
            return parse_proc_self_statm(&statm, 4096);
        }
        ProcessMemoryMetrics::default()
    }
    #[cfg(not(target_os = "linux"))]
    {
        ProcessMemoryMetrics::default()
    }
}

pub fn parse_proc_self_status(text: &str) -> ProcessMemoryMetrics {
    let mut out = ProcessMemoryMetrics::default();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            out.rss = parse_proc_kib_to_bytes(rest);
        } else if let Some(rest) = line.strip_prefix("VmSize:") {
            out.virtual_bytes = parse_proc_kib_to_bytes(rest);
        } else if let Some(rest) = line.strip_prefix("VmHWM:") {
            out.vm_hwm_bytes = parse_proc_kib_to_bytes(rest);
        } else if let Some(rest) = line.strip_prefix("VmData:") {
            out.vm_data_bytes = parse_proc_kib_to_bytes(rest);
        }
    }
    out
}

pub fn parse_proc_self_statm(text: &str, page_size: u64) -> ProcessMemoryMetrics {
    let mut parts = text.split_whitespace();
    let vsize_pages = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let rss_pages = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    ProcessMemoryMetrics {
        rss: rss_pages.saturating_mul(page_size),
        virtual_bytes: vsize_pages.saturating_mul(page_size),
        vm_hwm_bytes: 0,
        vm_data_bytes: 0,
    }
}

fn parse_proc_kib_to_bytes(raw: &str) -> u64 {
    let mut tokens = raw.split_whitespace();
    let value = tokens
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let unit = tokens.next().unwrap_or("kB");
    if unit.eq_ignore_ascii_case("kb") {
        value.saturating_mul(1024)
    } else if unit.eq_ignore_ascii_case("mb") {
        value.saturating_mul(1024 * 1024)
    } else {
        value
    }
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        std::env::consts::OS
    }
}

/// `GET /api/system/memory` — scalar-only runtime & OS memory introspection
/// (no paths, no tokens, no account identifiers).
pub fn handle_system_memory(state: &HostState) -> Response<RespBody> {
    let mem = read_process_memory_metrics();
    let budget_total = crate::config::request_body_budget();
    let budget_available = state.request_body_available_bytes();
    let budget_in_use = budget_total.saturating_sub(budget_available) as u64;
    let observed_bytes = mem.rss.max(budget_in_use);
    let observed_metric = if mem.rss >= budget_in_use {
        "rss"
    } else {
        "external"
    };
    json_response(
        StatusCode::OK,
        &json!({
            "pid": std::process::id(),
            "platform": platform_name(),
            "engine": "rust-m1",
            "uptimeSeconds": state.uptime_secs(),
            "rss": mem.rss,
            "virtualBytes": mem.virtual_bytes,
            "vmHwmBytes": mem.vm_hwm_bytes,
            "vmDataBytes": mem.vm_data_bytes,
            "heapUsed": mem.vm_data_bytes,
            "heapTotal": mem.virtual_bytes,
            "external": budget_in_use,
            "arrayBuffers": budget_in_use,
            "observedBytes": observed_bytes,
            "observedMetric": observed_metric,
            "activeTurnCount": state.active_turn_count(),
            "inMemoryLogCount": state.in_memory_log_count(),
            "requestBodyBudgetBytes": budget_total,
            "requestBodyAvailableBytes": budget_available,
            "isDraining": state.is_draining(),
        }),
    )
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    use super::read_process_memory_metrics;
    use super::{
        PackageGuardStatus, PackageReplacementGuard, parse_proc_self_statm, parse_proc_self_status,
    };

    #[test]
    fn parses_proc_self_status_and_statm() {
        let status = "Name:\tocx-host\nVmSize:\t   123456 kB\nVmHWM:\t    50000 kB\nVmRSS:\t    40960 kB\nVmData:\t    12000 kB\n";
        let m = parse_proc_self_status(status);
        assert_eq!(m.rss, 40960 * 1024);
        assert_eq!(m.virtual_bytes, 123456 * 1024);
        assert_eq!(m.vm_hwm_bytes, 50000 * 1024);
        assert_eq!(m.vm_data_bytes, 12000 * 1024);

        let statm = parse_proc_self_statm("1000 250 100 10 0 200 0\n", 4096);
        assert_eq!(statm.virtual_bytes, 1000 * 4096);
        assert_eq!(statm.rss, 250 * 4096);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_reads_real_nonzero_rss() {
        let m = read_process_memory_metrics();
        assert!(m.rss > 0, "expected real nonzero RSS on Linux, got {m:?}");
        assert!(m.virtual_bytes >= m.rss);
    }

    #[test]
    fn package_replacement_guard_detects_replacement_and_removal() {
        let dir = std::env::temp_dir().join(format!(
            "ocx-pkg-guard-test-{}",
            crate::security::generate_uuid_v4().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = dir.join("package.json");
        std::fs::write(&manifest, r#"{"version":"1.0.0"}"#).unwrap();

        let guard = PackageReplacementGuard::default();
        guard.watch_path(manifest.clone(), 0);
        assert_eq!(guard.status(), PackageGuardStatus::Ok);

        // Atomic rename replacement changes inode + content.
        let tmp = dir.join("package.json.new");
        std::fs::write(&tmp, r#"{"version":"1.0.1"}"#).unwrap();
        std::fs::rename(&tmp, &manifest).unwrap();
        assert_eq!(guard.status(), PackageGuardStatus::Replaced);
        assert_eq!(guard.installed_version().as_deref(), Some("1.0.1"));

        // Removal reports unreadable.
        std::fs::remove_file(&manifest).unwrap();
        assert_eq!(guard.status(), PackageGuardStatus::Unreadable);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

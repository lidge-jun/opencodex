//! GUI pairing grant issuance, single-use redemption, rate limiting, and
//! local CLI pairing intent consumption (`src/server/gui-session.ts`,
//! `src/server/gui-pair-delivery.ts`, `src/lib/gui-pair-intent.ts`).

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use hyper::Method;
use hyper::header::{AUTHORIZATION, HeaderMap, ORIGIN};
use serde::Serialize;

use crate::attestation::is_base64url_256;
use crate::auth::capability::{
    DESKTOP_GUI_PAIR_PATH, GUI_PAIR_BROWSER_ORIGIN_HEADER, GUI_PAIR_CAPABILITY_HEADER,
    sha256_base64url,
};
use crate::auth::origin::{
    is_pairing_transport_permitted, is_remote_gui_browser_origin_allowed,
    management_request_origin, single_header_str,
};
use crate::auth::peer::{
    desktop_gui_binding, desktop_gui_origin, peer_is_exact_loopback, runtime_role,
    standalone_gui_pairing_origin_for, standalone_pairing_peer_allowed,
};
use crate::auth::session::{
    GuiSessionBootstrap, GuiSessionIssuance, GuiSessionStore, generate_prefixed_token,
    is_valid_prefixed_token, open_readonly_nofollow, sha256_hex,
};
use crate::config::HostConfig;
use crate::peer_scope::{
    ProxyDeclaration, RequestIngress, RequestPeerSnapshot, canonical_gui_browser_origin,
    canonical_http_origin, has_desktop_forwarding_headers,
};
use crate::secret::{REDACTED, constant_time_eq_bytes};

pub const GUI_PAIR_INTENT_HEADER: &str = "x-opencodex-gui-pair-intent";
pub const GUI_PAIRING_GRANT_TTL_MS: i64 = 5 * 60_000;
pub const GUI_PAIRING_EXCHANGE_BODY_LIMIT: usize = 4 * 1024;
const GUI_PAIRING_GRANT_LIMIT: usize = 128;
const GUI_PAIRING_GRANT_RATE_LIMIT: usize = 8;
const GUI_PAIRING_GRANT_RATE_WINDOW_MS: i64 = 60_000;
const PAIRING_SOURCE_WINDOW_MS: i64 = 10 * 60_000;
const PAIRING_SOURCE_FAILURE_LIMIT: u32 = 10;
const PAIRING_SOURCE_LIMIT: usize = 1024;
const PAIRING_GRANT_FAILURE_LIMIT: u32 = 5;

#[derive(Debug, Clone)]
pub struct GuiPairingGrantRecord {
    pub server_origin: String,
    pub browser_origin: String,
    pub expires_at: i64,
    pub failed_attempts: u32,
    pub local_pairing: bool,
    pub desktop_purpose: bool,
    pub desktop_binding: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedPairingGrant {
    pub grant: String,
    pub browser_origin: String,
    pub server_origin: String,
    pub expires_at: i64,
}

impl fmt::Debug for CreatedPairingGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedPairingGrant")
            .field("grant", &REDACTED)
            .field("browser_origin", &self.browser_origin)
            .field("server_origin", &self.server_origin)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreatePairingError {
    OriginNotAllowed,
    IntentRequired,
    RateLimited,
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingRefusalReason {
    Grant,
    Source,
    Capacity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairingAttemptRefusal {
    pub retry_after_seconds: u64,
    pub reason: PairingRefusalReason,
}

#[derive(Debug)]
pub enum ConsumePairingOutcome {
    Session(GuiSessionBootstrap),
    RateLimited(PairingAttemptRefusal),
    Unauthorized,
}

#[derive(Default)]
struct PairingInner {
    grants: HashMap<String, GuiPairingGrantRecord>,
    creations: Vec<i64>,
    source_failures: HashMap<String, (u32, i64)>,
}

#[derive(Default)]
pub struct GuiPairingStore {
    inner: Mutex<PairingInner>,
}

impl GuiPairingStore {
    #[allow(clippy::too_many_arguments)]
    pub fn create_grant(
        &self,
        browser_origin: &str,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        effective_port: u16,
        now_ms: i64,
        desktop_purpose: bool,
    ) -> Result<CreatedPairingGrant, CreatePairingError> {
        let canonical_browser = canonical_gui_browser_origin(browser_origin)
            .filter(|c| c == browser_origin)
            .ok_or(CreatePairingError::OriginNotAllowed)?;
        let local_origin = if desktop_purpose {
            desktop_gui_origin(config, effective_port, browser_origin)
        } else {
            standalone_gui_pairing_origin_for(config, effective_port, Some(&canonical_browser))
        };
        let local_pairing = local_origin.as_deref() == Some(canonical_browser.as_str());
        let server_origin = if runtime_role(config) == "hub" {
            config
                .hub
                .as_ref()
                .and_then(|h| h.management_public_origin.as_deref())
                .and_then(canonical_http_origin)
        } else {
            local_origin
        }
        .ok_or(CreatePairingError::OriginNotAllowed)?;

        let allowed = standalone_pairing_peer_allowed(config, peer)
            && (!desktop_purpose || local_pairing)
            && if runtime_role(config) == "hub" {
                is_remote_gui_browser_origin_allowed(&canonical_browser, config)
            } else {
                local_pairing
            };
        if !allowed {
            return Err(CreatePairingError::OriginNotAllowed);
        }

        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.grants.retain(|_, g| g.expires_at > now_ms);
        inner
            .creations
            .retain(|&t| t > now_ms.saturating_sub(GUI_PAIRING_GRANT_RATE_WINDOW_MS));
        if inner.creations.len() >= GUI_PAIRING_GRANT_RATE_LIMIT
            || inner.grants.len() >= GUI_PAIRING_GRANT_LIMIT
        {
            return Err(CreatePairingError::RateLimited);
        }
        inner.creations.push(now_ms);

        let grant = generate_prefixed_token("ocx_pair_").ok_or(CreatePairingError::Internal)?;
        let digest = sha256_base64url(grant.as_bytes());
        let expires_at = now_ms.saturating_add(GUI_PAIRING_GRANT_TTL_MS);
        inner.grants.insert(
            digest,
            GuiPairingGrantRecord {
                server_origin: server_origin.clone(),
                browser_origin: canonical_browser.clone(),
                expires_at,
                failed_attempts: 0,
                local_pairing,
                desktop_purpose,
                desktop_binding: desktop_purpose
                    .then(|| desktop_gui_binding(config, effective_port)),
            },
        );
        Ok(CreatedPairingGrant {
            grant,
            browser_origin: canonical_browser,
            server_origin,
            expires_at,
        })
    }

    /// `deliverGuiPairingGrant` (`src/server/gui-pair-delivery.ts`).
    #[allow(clippy::too_many_arguments)]
    pub fn deliver_grant(
        &self,
        path: &str,
        headers: &HeaderMap,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        effective_port: u16,
        home_dir: &Path,
        now_ms: i64,
    ) -> Result<CreatedPairingGrant, CreatePairingError> {
        let origin = single_header_str(headers, GUI_PAIR_BROWSER_ORIGIN_HEADER)
            .ok()
            .flatten()
            .unwrap_or("");
        let desktop = path == DESKTOP_GUI_PAIR_PATH;
        if desktop
            && (has_desktop_forwarding_headers(headers)
                || desktop_gui_origin(config, effective_port, origin).as_deref() != Some(origin))
        {
            return Err(CreatePairingError::IntentRequired);
        }
        if runtime_role(config) != "hub" {
            if !standalone_pairing_peer_allowed(config, peer) {
                return Err(CreatePairingError::OriginNotAllowed);
            }
            let origin_ok = if desktop {
                desktop_gui_origin(config, effective_port, origin).as_deref() == Some(origin)
            } else {
                standalone_gui_pairing_origin_for(config, effective_port, Some(origin)).as_deref()
                    == Some(origin)
            };
            let capability = single_header_str(headers, GUI_PAIR_CAPABILITY_HEADER)
                .ok()
                .flatten();
            let intent = single_header_str(headers, GUI_PAIR_INTENT_HEADER)
                .ok()
                .flatten();
            if !origin_ok || !consume_gui_pair_intent(capability, intent, home_dir) {
                return Err(CreatePairingError::IntentRequired);
            }
        }
        self.create_grant(origin, peer, config, effective_port, now_ms, desktop)
    }

    /// `consumeGuiPairingGrant` (`src/server/gui-session.ts:347-444`).
    /// Checks transport scheme BEFORE grant lookup so plaintext never burns a valid grant.
    #[allow(clippy::too_many_arguments)]
    pub fn consume_grant(
        &self,
        method: &Method,
        headers: &HeaderMap,
        grant: &str,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        declared: &ProxyDeclaration,
        effective_port: u16,
        sessions: &GuiSessionStore,
        now_ms: i64,
    ) -> ConsumePairingOutcome {
        let raw_origin = single_header_str(headers, ORIGIN.as_str()).ok().flatten();
        let canonical_browser = raw_origin.and_then(canonical_gui_browser_origin);
        let local_origin =
            standalone_gui_pairing_origin_for(config, effective_port, canonical_browser.as_deref());
        if *method != Method::POST
            || has_alternate_credential(headers)
            || (runtime_role(config) != "hub" && local_origin.is_none())
        {
            return ConsumePairingOutcome::Unauthorized;
        }
        // Scheme check FIRST, before looking up or deleting the single-use grant!
        let Some(destination) = management_request_origin(peer, headers, config, declared) else {
            return ConsumePairingOutcome::Unauthorized;
        };
        if !is_pairing_transport_permitted(&destination) {
            return ConsumePairingOutcome::Unauthorized;
        }
        if !is_valid_prefixed_token(grant, "ocx_pair_") {
            return ConsumePairingOutcome::Unauthorized;
        }
        let Some(browser_origin) = canonical_browser else {
            return ConsumePairingOutcome::Unauthorized;
        };
        if let Some(ref local_orig) = local_origin
            && (destination != *local_orig
                || browser_origin != *local_orig
                || peer.ingress != RequestIngress::Public
                || !standalone_pairing_peer_allowed(config, peer)
                || !peer_is_exact_loopback(peer))
        {
            return ConsumePairingOutcome::Unauthorized;
        }

        let source_key = pairing_source_key(peer, headers);
        let digest = sha256_base64url(grant.as_bytes());
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        if !inner.grants.contains_key(&digest) {
            let origin_allowed = match &local_origin {
                Some(lo) => browser_origin == *lo,
                None => is_remote_gui_browser_origin_allowed(&browser_origin, config),
            };
            if !origin_allowed {
                return ConsumePairingOutcome::Unauthorized;
            }
            return match record_source_failure(&mut inner.source_failures, source_key, now_ms) {
                Some(refusal) => ConsumePairingOutcome::RateLimited(refusal),
                None => ConsumePairingOutcome::Unauthorized,
            };
        }

        let record = inner.grants.get(&digest).expect("checked above").clone();
        if record.desktop_purpose {
            return ConsumePairingOutcome::Unauthorized;
        }
        let role_ok = if record.local_pairing {
            local_origin.as_deref() == Some(record.server_origin.as_str())
        } else {
            runtime_role(config) == "hub"
        };
        if !role_ok {
            return ConsumePairingOutcome::Unauthorized;
        }
        if record.expires_at <= now_ms {
            inner.grants.remove(&digest);
            return ConsumePairingOutcome::Unauthorized;
        }
        if browser_origin != record.browser_origin {
            let next_failures = {
                let entry = inner.grants.get_mut(&digest).expect("checked above");
                entry.failed_attempts = entry.failed_attempts.saturating_add(1);
                entry.failed_attempts
            };
            let source_refusal =
                record_source_failure(&mut inner.source_failures, source_key, now_ms);
            if next_failures >= PAIRING_GRANT_FAILURE_LIMIT {
                inner.grants.remove(&digest);
                return ConsumePairingOutcome::RateLimited(PairingAttemptRefusal {
                    retry_after_seconds: 1,
                    reason: PairingRefusalReason::Grant,
                });
            }
            return match source_refusal {
                Some(refusal) => ConsumePairingOutcome::RateLimited(refusal),
                None => ConsumePairingOutcome::Unauthorized,
            };
        }
        if destination != record.server_origin
            || !is_pairing_transport_permitted(&record.server_origin)
        {
            return ConsumePairingOutcome::Unauthorized;
        }
        inner.grants.remove(&digest);
        drop(inner);

        match sessions.mint(
            record.server_origin,
            record.browser_origin,
            GuiSessionIssuance::Pairing,
            now_ms,
            record.local_pairing,
            None,
        ) {
            Some(boot) => ConsumePairingOutcome::Session(boot),
            None => ConsumePairingOutcome::Unauthorized,
        }
    }

    /// Consume a Desktop-purpose grant on an existing session (`authorizeDesktopSession`).
    pub fn consume_desktop_grant(
        &self,
        grant: &str,
        expected_server_origin: &str,
        expected_browser_origin: &str,
        expected_binding: &str,
        now_ms: i64,
    ) -> bool {
        if !is_valid_prefixed_token(grant, "ocx_pair_") {
            return false;
        }
        let digest = sha256_base64url(grant.as_bytes());
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = inner.grants.get(&digest) else {
            return false;
        };
        if !rec.desktop_purpose
            || rec.desktop_binding.as_deref() != Some(expected_binding)
            || rec.expires_at <= now_ms
            || rec.server_origin != expected_server_origin
            || rec.browser_origin != expected_browser_origin
        {
            return false;
        }
        inner.grants.remove(&digest);
        true
    }
}

fn has_alternate_credential(headers: &HeaderMap) -> bool {
    headers.contains_key(AUTHORIZATION)
        || headers.contains_key("x-opencodex-api-key")
        || headers.contains_key("x-api-key")
}

fn pairing_source_key(peer: &RequestPeerSnapshot, headers: &HeaderMap) -> String {
    let identity = if peer.ingress == RequestIngress::HubManagement
        && let Ok(Some(user)) = single_header_str(headers, "tailscale-user-login")
        && !user.is_empty()
    {
        format!("tailscale:{user}")
    } else if let Some(ip) = peer.peer_ip {
        format!("peer:{ip}")
    } else {
        "anonymous".to_owned()
    };
    sha256_base64url(identity.as_bytes())
}

fn record_source_failure(
    map: &mut HashMap<String, (u32, i64)>,
    key: String,
    now_ms: i64,
) -> Option<PairingAttemptRefusal> {
    map.retain(|_, (_, started)| started.saturating_add(PAIRING_SOURCE_WINDOW_MS) > now_ms);
    if !map.contains_key(&key) {
        if map.len() >= PAIRING_SOURCE_LIMIT {
            return Some(PairingAttemptRefusal {
                retry_after_seconds: 1,
                reason: PairingRefusalReason::Capacity,
            });
        }
        map.insert(key.clone(), (0, now_ms));
    }
    let (failures, started) = map.get_mut(&key).expect("inserted above");
    *failures = failures.saturating_add(1);
    if *failures < PAIRING_SOURCE_FAILURE_LIMIT {
        return None;
    }
    let remaining_ms = started
        .saturating_add(PAIRING_SOURCE_WINDOW_MS)
        .saturating_sub(now_ms)
        .max(1);
    let secs = (remaining_ms as u64).div_ceil(1000);
    Some(PairingAttemptRefusal {
        retry_after_seconds: secs,
        reason: PairingRefusalReason::Source,
    })
}

/// Strict pairing exchange JSON body parser: exact 1 key `{"grant":"ocx_pair_<43>"}`.
pub fn parse_strict_pairing_body(bytes: &[u8]) -> Option<String> {
    let val: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let obj = val.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    let grant = obj.get("grant")?.as_str()?;
    Some(grant.to_owned())
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct EntryIdentity {
    dev: u64,
    ino: u64,
    ctime_ns: i128,
}

#[cfg(unix)]
fn entry_identity(meta: &fs::Metadata) -> EntryIdentity {
    use std::os::unix::fs::MetadataExt;
    EntryIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        ctime_ns: i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec()),
    }
}

#[cfg(unix)]
fn is_safe_owned_dir(meta: &fs::Metadata, expected_uid: Option<u32>) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.file_type().is_dir()
        && !meta.file_type().is_symlink()
        && (meta.mode() & 0o022) == 0
        && expected_uid.is_none_or(|uid| meta.uid() == uid)
}

#[cfg(not(unix))]
fn is_safe_owned_dir(meta: &fs::Metadata, _expected_uid: Option<u32>) -> bool {
    meta.file_type().is_dir() && !meta.file_type().is_symlink()
}

#[cfg(target_os = "linux")]
fn current_process_uid() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata("/proc/self").ok().map(|m| m.uid())
}

#[cfg(not(target_os = "linux"))]
fn current_process_uid() -> Option<u32> {
    None
}

struct ConsumeLockGuard {
    path: PathBuf,
    #[cfg(unix)]
    identity: EntryIdentity,
}

impl Drop for ConsumeLockGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            if let Ok(meta) = fs::symlink_metadata(&self.path)
                && entry_identity(&meta) == self.identity
            {
                let _ = fs::remove_dir(&self.path);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = fs::remove_dir(&self.path);
        }
    }
}

/// `consumeGuiPairIntent` (`src/lib/gui-pair-intent.ts:124-169`).
pub fn consume_gui_pair_intent(
    capability: Option<&str>,
    proof: Option<&str>,
    home_dir: &Path,
) -> bool {
    let (Some(capability), Some(proof)) = (capability, proof) else {
        return false;
    };
    if !is_base64url_256(capability) || !is_base64url_256(proof) {
        return false;
    }
    let process_uid = current_process_uid();
    let Ok(home_meta) = fs::symlink_metadata(home_dir) else {
        return false;
    };
    if !is_safe_owned_dir(&home_meta, process_uid) {
        return false;
    }
    #[cfg(unix)]
    let expected_uid = {
        use std::os::unix::fs::MetadataExt;
        Some(process_uid.unwrap_or_else(|| home_meta.uid()))
    };
    #[cfg(not(unix))]
    let expected_uid: Option<u32> = None;

    let dir = home_dir.join("gui-pair-intents");
    let Ok(parent_meta) = fs::symlink_metadata(&dir) else {
        return false;
    };
    if !is_safe_owned_dir(&parent_meta, expected_uid) {
        return false;
    }

    let name = sha256_hex(format!("opencodex-gui-pair-intent-v1\n{capability}").as_bytes());
    let path = dir.join(name);
    let lock_path = dir.join(format!(
        "{}.consuming",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("")
    ));
    if fs::create_dir(&lock_path).is_err() {
        return false;
    }
    #[cfg(unix)]
    let _lock_guard = {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o700));
        let Ok(lock_meta) = fs::symlink_metadata(&lock_path) else {
            return false;
        };
        if !is_safe_owned_dir(&lock_meta, expected_uid) {
            return false;
        }
        ConsumeLockGuard {
            path: lock_path,
            identity: entry_identity(&lock_meta),
        }
    };
    #[cfg(not(unix))]
    let _lock_guard = ConsumeLockGuard { path: lock_path };

    let Ok(locked_parent) = fs::symlink_metadata(&dir) else {
        return false;
    };
    if !is_safe_owned_dir(&locked_parent, expected_uid) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if locked_parent.dev() != parent_meta.dev() || locked_parent.ino() != parent_meta.ino() {
            return false;
        }
    }

    let Ok(before) = fs::symlink_metadata(&path) else {
        return false;
    };
    if !before.file_type().is_file() || before.file_type().is_symlink() || before.len() != 65 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.nlink() != 1
            || (before.mode() & 0o022) != 0
            || expected_uid.is_some_and(|uid| before.uid() != uid)
        {
            return false;
        }
    }

    let Ok(file) = open_readonly_nofollow(&path) else {
        return false;
    };
    let Ok(opened) = file.metadata() else {
        return false;
    };
    if !opened.file_type().is_file() {
        return false;
    }
    #[cfg(unix)]
    let opened_id = {
        let before_id = entry_identity(&before);
        let id = entry_identity(&opened);
        if id != before_id {
            return false;
        }
        id
    };
    let mut buf = Vec::with_capacity(66);
    if (&file).take(66).read_to_end(&mut buf).is_err() || buf.len() != 65 {
        return false;
    }
    let expected = format!("{}\n", sha256_hex(proof.as_bytes()));
    if !constant_time_eq_bytes(&buf, expected.as_bytes()) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(after) = file.metadata() else {
            return false;
        };
        let Ok(lstat_after) = fs::symlink_metadata(&path) else {
            return false;
        };
        let Ok(parent_after) = fs::symlink_metadata(&dir) else {
            return false;
        };
        if entry_identity(&after) != opened_id
            || entry_identity(&lstat_after) != opened_id
            || parent_after.dev() != parent_meta.dev()
            || parent_after.ino() != parent_meta.ino()
        {
            return false;
        }
    }
    drop(file);
    fs::remove_file(&path).is_ok()
}

#[cfg(test)]
mod tests {
    use super::{CreatedPairingGrant, consume_gui_pair_intent};
    use crate::attestation;
    use crate::auth::session::sha256_hex;
    use crate::secret::REDACTED;

    #[test]
    fn created_pairing_grant_redacts_secret_in_debug() {
        let grant = CreatedPairingGrant {
            grant: format!("ocx_pair_{}", attestation::create_secret().unwrap()),
            browser_origin: "http://127.0.0.1:10100".to_owned(),
            server_origin: "http://127.0.0.1:10100".to_owned(),
            expires_at: 1_700_000_000_000,
        };
        let dbg = format!("{grant:?}");
        assert!(dbg.contains(REDACTED), "{dbg}");
        assert!(!dbg.contains("ocx_pair_"), "{dbg}");
        assert!(!dbg.contains(&grant.grant), "{dbg}");
    }

    #[cfg(unix)]
    #[test]
    fn consume_gui_pair_intent_rejects_group_writable_and_fails_closed_on_unlink_error() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!(
            "ocx-intent-test-{}",
            crate::security::generate_uuid_v4().unwrap()
        ));
        let intent_dir = base.join("gui-pair-intents");
        std::fs::create_dir_all(&intent_dir).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&intent_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        let cap = attestation::create_secret().unwrap();
        let proof = attestation::create_secret().unwrap();
        let name = sha256_hex(format!("opencodex-gui-pair-intent-v1\n{cap}").as_bytes());
        let path = intent_dir.join(name);
        std::fs::write(&path, format!("{}\n", sha256_hex(proof.as_bytes()))).unwrap();

        // Group-writable intent file must be refused.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o620)).unwrap();
        assert!(!consume_gui_pair_intent(Some(&cap), Some(&proof), &base));

        // Group-writable home directory must be refused.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o720)).unwrap();
        assert!(!consume_gui_pair_intent(Some(&cap), Some(&proof), &base));

        // Valid permissions succeed once and remove file (and lock dir).
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(consume_gui_pair_intent(Some(&cap), Some(&proof), &base));
        assert!(!path.exists());
        assert!(!consume_gui_pair_intent(Some(&cap), Some(&proof), &base));

        let _ = std::fs::remove_dir_all(&base);
    }
}

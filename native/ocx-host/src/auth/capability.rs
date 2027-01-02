//! All 7 process-scoped one-time local capability tokens with exact TS HMAC-SHA256
//! payloads and per-kind bounded replay sets (cap 256 per kind, reject when full).

use std::collections::HashMap;
use std::sync::Mutex;

use hyper::header::{CONTENT_LENGTH, ORIGIN, TRANSFER_ENCODING};
use hyper::{HeaderMap, Method, Uri};
use sha2::{Digest, Sha256};

use crate::attestation::{base64url_encode, hmac_sha256, is_base64url_256};
use crate::auth::origin::single_header_str;
use crate::auth::principal::ManagementPrincipal;
use crate::peer_scope::canonical_gui_browser_origin;
use crate::secret::constant_time_eq_bytes;

pub const CAPABILITY_REPLAY_LIMIT: usize = 256;
pub const CAPABILITY_TTL_MS: i64 = 10_000;
pub const SYSTEM_RESTART_REPLAY_TTL_MS: i64 = 60_000;
pub const CAPABILITY_BODY_LIMIT: usize = 1024;

pub const CAPABILITIES_PROOF_HEADER: &str = "x-opencodex-capabilities-proof";
pub const SYSTEM_CAPABILITIES_PATH: &str = "/api/system/capabilities";

pub const LOCAL_EXPECTED_PID_HEADER: &str = "x-opencodex-local-expected-pid";
pub const LOCAL_NONCE_HEADER: &str = "x-opencodex-local-nonce";
pub const LOCAL_EXPIRES_AT_HEADER: &str = "x-opencodex-local-expires-at";
pub const LOCAL_CAPABILITY_HEADER: &str = "x-opencodex-local-capability";

pub const ACCOUNT_SWITCH_BODY_HEADER: &str = "x-opencodex-account-switch-sha256";
pub const DESKTOP_SNAPSHOT_BODY_HEADER: &str = "x-opencodex-desktop-snapshot-sha256";
pub const DESKTOP_SNAPSHOT_PATH: &str = "/api/update/desktop-snapshot";

pub const PROVIDER_RELOAD_PATH: &str = "/api/providers/reload";
pub const PROVIDER_RELOAD_EXPECTED_PID_HEADER: &str = "x-opencodex-provider-reload-expected-pid";
pub const PROVIDER_RELOAD_NONCE_HEADER: &str = "x-opencodex-provider-reload-nonce";
pub const PROVIDER_RELOAD_EXPIRES_AT_HEADER: &str = "x-opencodex-provider-reload-expires-at";
pub const PROVIDER_RELOAD_NAME_HEADER: &str = "x-opencodex-provider-reload-name";
pub const PROVIDER_RELOAD_CAPABILITY_HEADER: &str = "x-opencodex-provider-reload-capability";

pub const ASIDE_SYNC_PATH: &str = "/api/client-integrations/aside/sync";
pub const ASIDE_SYNC_EXPECTED_PID_HEADER: &str = "x-opencodex-aside-sync-expected-pid";
pub const ASIDE_SYNC_NONCE_HEADER: &str = "x-opencodex-aside-sync-nonce";
pub const ASIDE_SYNC_EXPIRES_AT_HEADER: &str = "x-opencodex-aside-sync-expires-at";
pub const ASIDE_SYNC_CAPABILITY_HEADER: &str = "x-opencodex-aside-sync-capability";

pub const GUI_PAIR_PATH: &str = "/api/gui/pairing-grants";
pub const DESKTOP_GUI_PAIR_PATH: &str = "/api/gui/desktop-pairing-grants";
pub const GUI_PAIR_EXPECTED_PID_HEADER: &str = "x-opencodex-gui-pair-expected-pid";
pub const GUI_PAIR_NONCE_HEADER: &str = "x-opencodex-gui-pair-nonce";
pub const GUI_PAIR_EXPIRES_AT_HEADER: &str = "x-opencodex-gui-pair-expires-at";
pub const GUI_PAIR_BROWSER_ORIGIN_HEADER: &str = "x-opencodex-gui-pair-origin";
pub const GUI_PAIR_CAPABILITY_HEADER: &str = "x-opencodex-gui-pair-capability";

pub const SYSTEM_RESTART_PATH: &str = "/api/system/restart";
pub const SYSTEM_RESTART_EXPECTED_PID_HEADER: &str = "x-opencodex-restart-expected-pid";
pub const SYSTEM_RESTART_NONCE_HEADER: &str = "x-opencodex-restart-nonce";
pub const SYSTEM_RESTART_CAPABILITY_HEADER: &str = "x-opencodex-restart-capability";

pub const LOCAL_MANAGEMENT_READ_PATHS: [&str; 15] = [
    "/api/codex-auth/accounts",
    "/api/codex-auth/active",
    "/api/oauth/accounts",
    "/api/providers/keys",
    "/api/config",
    "/api/system/capabilities",
    "/api/system/memory",
    "/api/system/runtime",
    "/api/companion/settings",
    "/api/usage",
    "/api/startup-health",
    "/api/provider-quotas",
    "/api/usage/timeline",
    "/api/stop",
    "/api/native-main-profiles/admission",
];

pub const LOCAL_ACCOUNT_SWITCH_PATHS: [&str; 3] = [
    "/api/codex-auth/active",
    "/api/oauth/accounts/active",
    "/api/providers/keys/active",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityKind {
    LocalRead,
    LocalAccountSwitch,
    LocalProviderReload,
    LocalAsideSync,
    LocalDesktopSnapshot,
    GuiPair,
    SystemRestart,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedCapability {
    pub principal: ManagementPrincipal,
    pub body_digest: Option<String>,
    pub local_read_nonce: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct LocalAuthContext<'a> {
    pub attestation_secret: &'a str,
    pub pid: u32,
    pub port: u16,
    pub now_ms: i64,
}

#[derive(Default)]
struct ReplayBucket {
    consumed: HashMap<String, i64>,
}

impl ReplayBucket {
    fn try_consume(&mut self, key: String, retained_until: i64, now_ms: i64) -> bool {
        self.consumed.retain(|_, until| *until > now_ms);
        if self.consumed.contains_key(&key) || self.consumed.len() >= CAPABILITY_REPLAY_LIMIT {
            return false;
        }
        self.consumed.insert(key, retained_until);
        true
    }
}

/// Per-kind bounded replay sets (cap 256 each; reject when full).
#[derive(Default)]
pub struct CapabilityReplayGuard {
    local_read: Mutex<ReplayBucket>,
    local_account_switch: Mutex<ReplayBucket>,
    local_provider_reload: Mutex<ReplayBucket>,
    local_aside_sync: Mutex<ReplayBucket>,
    local_desktop_snapshot: Mutex<ReplayBucket>,
    gui_pair: Mutex<ReplayBucket>,
    system_restart: Mutex<ReplayBucket>,
}

impl CapabilityReplayGuard {
    fn bucket(&self, kind: CapabilityKind) -> &Mutex<ReplayBucket> {
        match kind {
            CapabilityKind::LocalRead => &self.local_read,
            CapabilityKind::LocalAccountSwitch => &self.local_account_switch,
            CapabilityKind::LocalProviderReload => &self.local_provider_reload,
            CapabilityKind::LocalAsideSync => &self.local_aside_sync,
            CapabilityKind::LocalDesktopSnapshot => &self.local_desktop_snapshot,
            CapabilityKind::GuiPair => &self.gui_pair,
            CapabilityKind::SystemRestart => &self.system_restart,
        }
    }

    fn consume(&self, kind: CapabilityKind, key: String, retained_until: i64, now_ms: i64) -> bool {
        let mut guard = self.bucket(kind).lock().unwrap_or_else(|e| e.into_inner());
        guard.try_consume(key, retained_until, now_ms)
    }

    fn check_and_consume(
        &self,
        kind: CapabilityKind,
        expected: Option<String>,
        actual: &str,
        replay_key: String,
        retained_until: i64,
        now_ms: i64,
    ) -> bool {
        constant_time_cap_eq(expected, actual)
            && self.consume(kind, replay_key, retained_until, now_ms)
    }

    /// Evaluate all 7 one-time capability kinds once for an incoming request.
    pub fn verify_and_consume_once(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        self.try_system_restart(method, uri, headers, local)
            .or_else(|| self.try_local_aside_sync(method, uri, headers, local))
            .or_else(|| self.try_local_provider_reload(method, uri, headers, local))
            .or_else(|| self.try_local_desktop_snapshot(method, uri, headers, local))
            .or_else(|| self.try_local_account_switch(method, uri, headers, local))
            .or_else(|| self.try_local_read(method, uri, headers, local))
            .or_else(|| self.try_gui_pair(method, uri, headers, local))
    }

    fn try_system_restart(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::POST || uri.path() != SYSTEM_RESTART_PATH || uri.query().is_some() {
            return None;
        }
        let pid_hdr = single_header_str(headers, SYSTEM_RESTART_EXPECTED_PID_HEADER).ok()??;
        if parse_positive_pid(pid_hdr) != Some(local.pid) {
            return None;
        }
        let nonce = single_header_str(headers, SYSTEM_RESTART_NONCE_HEADER).ok()??;
        let cap = single_header_str(headers, SYSTEM_RESTART_CAPABILITY_HEADER).ok()??;
        let expected = create_system_restart_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            local.pid,
            local.port,
        );
        let until = local.now_ms.saturating_add(SYSTEM_RESTART_REPLAY_TTL_MS);
        self.check_and_consume(
            CapabilityKind::SystemRestart,
            expected,
            cap,
            cap.to_owned(),
            until,
            local.now_ms,
        )
        .then_some(VerifiedCapability {
            principal: ManagementPrincipal::SystemRestartCapability,
            body_digest: None,
            local_read_nonce: None,
        })
    }

    fn try_local_read(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::GET || !is_local_management_read_path(uri.path()) {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            LOCAL_EXPECTED_PID_HEADER,
            LOCAL_NONCE_HEADER,
            LOCAL_EXPIRES_AT_HEADER,
            LOCAL_CAPABILITY_HEADER,
        )?;
        let pq = match uri.query() {
            Some(q) => format!("{}?{q}", uri.path()),
            None => uri.path().to_owned(),
        };
        let expected = create_local_read_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            &pq,
            local.pid,
            local.port,
            exp,
        );
        self.check_and_consume(
            CapabilityKind::LocalRead,
            expected,
            cap,
            cap.to_owned(),
            exp,
            local.now_ms,
        )
        .then(|| VerifiedCapability {
            principal: ManagementPrincipal::LocalReadCapability,
            body_digest: None,
            local_read_nonce: Some(nonce.to_owned()),
        })
    }

    fn try_local_account_switch(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::PUT
            || !is_local_account_switch_path(uri.path())
            || uri.query().is_some()
            || headers.contains_key(ORIGIN)
        {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            LOCAL_EXPECTED_PID_HEADER,
            LOCAL_NONCE_HEADER,
            LOCAL_EXPIRES_AT_HEADER,
            LOCAL_CAPABILITY_HEADER,
        )?;
        let digest = single_header_str(headers, ACCOUNT_SWITCH_BODY_HEADER).ok()??;
        let expected = create_local_account_switch_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            local.pid,
            local.port,
            exp,
            digest,
        );
        self.check_and_consume(
            CapabilityKind::LocalAccountSwitch,
            expected,
            cap,
            cap.to_owned(),
            exp,
            local.now_ms,
        )
        .then(|| VerifiedCapability {
            principal: ManagementPrincipal::LocalAccountSwitchCapability,
            body_digest: Some(digest.to_owned()),
            local_read_nonce: None,
        })
    }

    fn try_local_desktop_snapshot(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::POST
            || uri.path() != DESKTOP_SNAPSHOT_PATH
            || uri.query().is_some()
            || headers.contains_key(ORIGIN)
        {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            LOCAL_EXPECTED_PID_HEADER,
            LOCAL_NONCE_HEADER,
            LOCAL_EXPIRES_AT_HEADER,
            LOCAL_CAPABILITY_HEADER,
        )?;
        let digest = single_header_str(headers, DESKTOP_SNAPSHOT_BODY_HEADER).ok()??;
        let expected = create_local_desktop_snapshot_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            local.pid,
            local.port,
            exp,
            digest,
        );
        self.check_and_consume(
            CapabilityKind::LocalDesktopSnapshot,
            expected,
            cap,
            cap.to_owned(),
            exp,
            local.now_ms,
        )
        .then(|| VerifiedCapability {
            principal: ManagementPrincipal::LocalDesktopSnapshotCapability,
            body_digest: Some(digest.to_owned()),
            local_read_nonce: None,
        })
    }

    fn try_local_provider_reload(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::POST
            || uri.path() != PROVIDER_RELOAD_PATH
            || uri.query().is_some()
            || !has_zero_body_framing(headers)
        {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            PROVIDER_RELOAD_EXPECTED_PID_HEADER,
            PROVIDER_RELOAD_NONCE_HEADER,
            PROVIDER_RELOAD_EXPIRES_AT_HEADER,
            PROVIDER_RELOAD_CAPABILITY_HEADER,
        )?;
        let name = single_header_str(headers, PROVIDER_RELOAD_NAME_HEADER).ok()??;
        let expected = create_local_provider_reload_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            name,
            local.pid,
            local.port,
            exp,
        );
        self.check_and_consume(
            CapabilityKind::LocalProviderReload,
            expected,
            cap,
            cap.to_owned(),
            exp,
            local.now_ms,
        )
        .then_some(VerifiedCapability {
            principal: ManagementPrincipal::LocalProviderReloadCapability,
            body_digest: None,
            local_read_nonce: None,
        })
    }

    fn try_local_aside_sync(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::POST || uri.path() != ASIDE_SYNC_PATH || uri.query().is_some() {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            ASIDE_SYNC_EXPECTED_PID_HEADER,
            ASIDE_SYNC_NONCE_HEADER,
            ASIDE_SYNC_EXPIRES_AT_HEADER,
            ASIDE_SYNC_CAPABILITY_HEADER,
        )?;
        let expected = create_local_aside_sync_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            local.pid,
            local.port,
            exp,
        );
        self.check_and_consume(
            CapabilityKind::LocalAsideSync,
            expected,
            cap,
            cap.to_owned(),
            exp,
            local.now_ms,
        )
        .then_some(VerifiedCapability {
            principal: ManagementPrincipal::LocalAsideSyncCapability,
            body_digest: None,
            local_read_nonce: None,
        })
    }

    fn try_gui_pair(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        local: LocalAuthContext<'_>,
    ) -> Option<VerifiedCapability> {
        if *method != Method::POST
            || (uri.path() != GUI_PAIR_PATH && uri.path() != DESKTOP_GUI_PAIR_PATH)
            || uri.query().is_some()
            || !has_zero_body_framing(headers)
        {
            return None;
        }
        let (nonce, exp, cap) = extract_expiring_headers(
            headers,
            local,
            GUI_PAIR_EXPECTED_PID_HEADER,
            GUI_PAIR_NONCE_HEADER,
            GUI_PAIR_EXPIRES_AT_HEADER,
            GUI_PAIR_CAPABILITY_HEADER,
        )?;
        let browser_origin = single_header_str(headers, GUI_PAIR_BROWSER_ORIGIN_HEADER).ok()??;
        let expected = create_gui_pair_capability(
            local.attestation_secret,
            nonce,
            method.as_str(),
            uri.path(),
            browser_origin,
            local.pid,
            local.port,
            exp,
        );
        let replay_key = sha256_base64url(cap.as_bytes());
        self.check_and_consume(
            CapabilityKind::GuiPair,
            expected,
            cap,
            replay_key,
            exp,
            local.now_ms,
        )
        .then_some(VerifiedCapability {
            principal: ManagementPrincipal::GuiPairCapability,
            body_digest: None,
            local_read_nonce: None,
        })
    }

    #[cfg(test)]
    pub fn bucket_len(&self, kind: CapabilityKind) -> usize {
        self.bucket(kind)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .consumed
            .len()
    }
}

fn has_zero_body_framing(headers: &HeaderMap) -> bool {
    single_header_str(headers, CONTENT_LENGTH.as_str())
        .ok()
        .flatten()
        == Some("0")
        && !headers.contains_key(TRANSFER_ENCODING)
}

fn extract_expiring_headers<'a>(
    headers: &'a HeaderMap,
    local: LocalAuthContext<'_>,
    pid_h: &str,
    nonce_h: &str,
    exp_h: &str,
    cap_h: &str,
) -> Option<(&'a str, i64, &'a str)> {
    if parse_positive_pid(single_header_str(headers, pid_h).ok()??) != Some(local.pid) {
        return None;
    }
    let exp = parse_positive_i64(single_header_str(headers, exp_h).ok()??)?;
    if !valid_expiry(exp, local.now_ms) {
        return None;
    }
    let nonce = single_header_str(headers, nonce_h).ok()??;
    let cap = single_header_str(headers, cap_h).ok()??;
    Some((nonce, exp, cap))
}

pub fn sha256_base64url(bytes: &[u8]) -> String {
    base64url_encode(&Sha256::digest(bytes))
}

pub fn verify_body_digest(expected_digest: &str, body: &[u8]) -> bool {
    body.len() <= CAPABILITY_BODY_LIMIT
        && constant_time_eq_bytes(
            expected_digest.as_bytes(),
            sha256_base64url(body).as_bytes(),
        )
}

pub fn is_local_management_read_path(path: &str) -> bool {
    LOCAL_MANAGEMENT_READ_PATHS.contains(&path)
}

pub fn is_local_account_switch_path(path: &str) -> bool {
    LOCAL_ACCOUNT_SWITCH_PATHS.contains(&path)
}

pub fn is_local_provider_reload_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b[b.len() - 1].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

pub fn parse_positive_pid(raw: &str) -> Option<u32> {
    (!raw.is_empty() && !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw.parse::<u32>().ok().filter(|&p| p > 0))
        .flatten()
}

fn parse_positive_i64(raw: &str) -> Option<i64> {
    (!raw.is_empty() && !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw.parse::<i64>().ok().filter(|&v| v > 0))
        .flatten()
}

fn valid_expiry(expires_at: i64, now_ms: i64) -> bool {
    expires_at > now_ms && expires_at <= now_ms.saturating_add(CAPABILITY_TTL_MS)
}

fn sign_payload(secret: &str, payload: &str) -> Option<String> {
    is_base64url_256(secret)
        .then(|| base64url_encode(&hmac_sha256(secret.as_bytes(), payload.as_bytes())))
}

fn constant_time_cap_eq(expected: Option<String>, actual: &str) -> bool {
    is_base64url_256(actual)
        && expected.is_some_and(|exp| constant_time_eq_bytes(exp.as_bytes(), actual.as_bytes()))
}

pub fn create_local_read_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path_and_query: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
) -> Option<String> {
    let pathname = path_and_query.split('?').next().unwrap_or("");
    if !is_base64url_256(nonce)
        || method != "GET"
        || !is_local_management_read_path(pathname)
        || pid == 0
        || port == 0
        || expires_at <= 0
    {
        return None;
    }
    let payload = format!(
        "opencodex-local-management-read-v1\n{nonce}\n{method}\n{path_and_query}\n{pid}\n{port}\n{expires_at}"
    );
    sign_payload(secret, &payload)
}

#[allow(clippy::too_many_arguments)]
pub fn create_local_account_switch_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
    body_digest: &str,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "PUT"
        || !is_local_account_switch_path(path)
        || pid == 0
        || port == 0
        || expires_at <= 0
        || !is_base64url_256(body_digest)
    {
        return None;
    }
    let payload = format!(
        "opencodex-local-account-switch-v1\n{nonce}\n{method}\n{path}\n{pid}\n{port}\n{expires_at}\n{body_digest}"
    );
    sign_payload(secret, &payload)
}

#[allow(clippy::too_many_arguments)]
pub fn create_local_desktop_snapshot_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
    body_digest: &str,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "POST"
        || path != DESKTOP_SNAPSHOT_PATH
        || pid == 0
        || port == 0
        || expires_at <= 0
        || !is_base64url_256(body_digest)
    {
        return None;
    }
    let payload = format!(
        "opencodex-local-desktop-snapshot-v1\n{nonce}\n{method}\n{path}\n{pid}\n{port}\n{expires_at}\n{body_digest}"
    );
    sign_payload(secret, &payload)
}

#[allow(clippy::too_many_arguments)]
pub fn create_local_provider_reload_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    name: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "POST"
        || path != PROVIDER_RELOAD_PATH
        || !is_local_provider_reload_name(name)
        || pid == 0
        || port == 0
        || expires_at <= 0
    {
        return None;
    }
    let payload = format!(
        "opencodex-local-provider-reload-v1\n{nonce}\n{method}\n{path}\n{name}\n{pid}\n{port}\n{expires_at}"
    );
    sign_payload(secret, &payload)
}

pub fn create_local_aside_sync_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "POST"
        || path != ASIDE_SYNC_PATH
        || pid == 0
        || port == 0
        || expires_at <= 0
    {
        return None;
    }
    let payload = format!(
        "opencodex-local-aside-sync-v1\n{nonce}\n{method}\n{path}\n{pid}\n{port}\n{expires_at}"
    );
    sign_payload(secret, &payload)
}

#[allow(clippy::too_many_arguments)]
pub fn create_gui_pair_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    browser_origin: &str,
    pid: u32,
    port: u16,
    expires_at: i64,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "POST"
        || (path != GUI_PAIR_PATH && path != DESKTOP_GUI_PAIR_PATH)
        || canonical_gui_browser_origin(browser_origin).as_deref() != Some(browser_origin)
        || pid == 0
        || port == 0
        || expires_at <= 0
    {
        return None;
    }
    let payload = format!(
        "opencodex-gui-pair-v1\n{nonce}\n{method}\n{path}\n{browser_origin}\n{pid}\n{port}\n{expires_at}"
    );
    sign_payload(secret, &payload)
}

pub fn create_system_restart_capability(
    secret: &str,
    nonce: &str,
    method: &str,
    path: &str,
    pid: u32,
    port: u16,
) -> Option<String> {
    if !is_base64url_256(nonce)
        || method != "POST"
        || path != SYSTEM_RESTART_PATH
        || pid == 0
        || port == 0
    {
        return None;
    }
    let payload = format!("opencodex-system-restart-v1\n{nonce}\n{method}\n{path}\n{pid}\n{port}");
    sign_payload(secret, &payload)
}

/// `capabilitiesProof` (`src/lib/runtime-capability-proof.ts:6-12`):
/// HMAC-SHA256 over `"opencodex-capabilities-v1\n{nonce}\nGET\n/api/system/capabilities\n{pid}\n{port}\n{status}\n"`
/// followed by the exact response body bytes.
pub fn create_capabilities_proof(
    secret: &str,
    nonce: &str,
    pid: u32,
    port: u16,
    status: u16,
    body: &[u8],
) -> Option<String> {
    if !is_base64url_256(secret) || !is_base64url_256(nonce) || pid == 0 || port == 0 {
        return None;
    }
    let prefix = format!(
        "opencodex-capabilities-v1\n{nonce}\nGET\n{SYSTEM_CAPABILITIES_PATH}\n{pid}\n{port}\n{status}\n"
    );
    let mut payload = Vec::with_capacity(prefix.len() + body.len());
    payload.extend_from_slice(prefix.as_bytes());
    payload.extend_from_slice(body);
    Some(base64url_encode(&hmac_sha256(secret.as_bytes(), &payload)))
}

#[cfg(test)]
mod tests {
    use hyper::{HeaderMap, Method, Uri};

    use super::{
        CAPABILITY_REPLAY_LIMIT, CapabilityKind, CapabilityReplayGuard, LOCAL_CAPABILITY_HEADER,
        LOCAL_EXPECTED_PID_HEADER, LOCAL_EXPIRES_AT_HEADER, LOCAL_NONCE_HEADER, LocalAuthContext,
        create_local_read_capability,
    };
    use crate::attestation::base64url_encode;

    fn test_nonce(i: usize) -> String {
        let mut bytes = [0u8; 32];
        bytes[0..8].copy_from_slice(&(i as u64).to_le_bytes());
        base64url_encode(&bytes)
    }

    #[test]
    fn replay_set_rejects_reuse_and_rejects_when_full_at_256() {
        let secret = base64url_encode(&[7u8; 32]);
        let guard = CapabilityReplayGuard::default();
        let now = 1_700_000_000_000i64;
        let exp = now + 5_000;
        let uri = Uri::from_static("/api/config");
        let ctx = LocalAuthContext {
            attestation_secret: &secret,
            pid: 4242,
            port: 10100,
            now_ms: now,
        };

        let make_headers = |i: usize| {
            let nonce = test_nonce(i);
            let cap = create_local_read_capability(
                &secret,
                &nonce,
                "GET",
                "/api/config",
                4242,
                10100,
                exp,
            )
            .unwrap();
            let mut h = HeaderMap::new();
            h.insert(LOCAL_EXPECTED_PID_HEADER, "4242".parse().unwrap());
            h.insert(LOCAL_NONCE_HEADER, nonce.parse().unwrap());
            h.insert(LOCAL_EXPIRES_AT_HEADER, exp.to_string().parse().unwrap());
            h.insert(LOCAL_CAPABILITY_HEADER, cap.parse().unwrap());
            h
        };

        let h0 = make_headers(0);
        assert!(
            guard
                .verify_and_consume_once(&Method::GET, &uri, &h0, ctx)
                .is_some()
        );
        assert!(
            guard
                .verify_and_consume_once(&Method::GET, &uri, &h0, ctx)
                .is_none()
        );
        for i in 1..CAPABILITY_REPLAY_LIMIT {
            assert!(
                guard
                    .verify_and_consume_once(&Method::GET, &uri, &make_headers(i), ctx)
                    .is_some(),
                "slot {i}"
            );
        }
        assert_eq!(guard.bucket_len(CapabilityKind::LocalRead), 256);
        assert!(
            guard
                .verify_and_consume_once(&Method::GET, &uri, &make_headers(999), ctx)
                .is_none()
        );
    }
}

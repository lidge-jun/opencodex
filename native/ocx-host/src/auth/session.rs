//! GUI session store, origin/CSRF-bound session authorization, bootstrap HTML,
//! and remembered-device reading from `$OPENCODEX_HOME/dashboard-sessions.json`
//! (`src/server/gui-session.ts`, `src/server/persistent-gui-session.ts`,
//! `src/server/gui-static.ts`).

use std::collections::VecDeque;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;

use bytes::Bytes;
use hyper::header::{
    CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, HeaderMap, HeaderValue, ORIGIN, PRAGMA, USER_AGENT,
};
use hyper::{Method, Response, StatusCode};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::attestation::{base64url_encode, is_base64url_256};
use crate::auth::csrf::validate_gui_session_csrf;
use crate::auth::origin::{
    apply_browser_security_headers, dashboard_proxy_origin, is_allowed_management_origin,
    is_api_auth_required, is_loopback_hostname, is_remote_gui_browser_origin_allowed,
    management_request_origin, parse_http_host, single_header_str,
};
use crate::auth::peer::{
    desktop_gui_binding, desktop_gui_origin, runtime_role, standalone_gui_pairing_origin_for,
    standalone_pairing_peer_allowed,
};
use crate::config::HostConfig;
use crate::management::{RespBody, full_bytes_body};
use crate::peer_scope::{
    ProxyDeclaration, RequestIngress, RequestPeerSnapshot, canonical_gui_browser_origin,
    canonical_http_origin, has_desktop_forwarding_headers,
};
use crate::secret::{REDACTED, SecretString, constant_time_eq_bytes};

pub const LOOPBACK_GUI_SESSION_TTL_MS: i64 = 5 * 60_000;
pub const REMOTE_GUI_SESSION_TTL_MS: i64 = 12 * 60 * 60_000;
pub const GUI_SESSION_LIMIT: usize = 128;

const REMEMBERED_RECORD_LIMIT: usize = 128;
const REMEMBERED_STORE_LIMIT: u64 = 128 * 1024;
const DESKTOP_AUTH_TTL_MS: i64 = 5 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuiSessionIssuance {
    Loopback,
    RememberedAdmin,
    TailscaleIdentity,
    Pairing,
}

impl GuiSessionIssuance {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Loopback => "loopback",
            Self::RememberedAdmin => "remembered-admin",
            Self::TailscaleIdentity => "tailscale-identity",
            Self::Pairing => "pairing",
        }
    }
}

#[derive(Clone)]
pub struct GuiSessionRecord {
    pub token: SecretString,
    pub server_origin: String,
    pub browser_origin: String,
    pub csrf_token: SecretString,
    pub expires_at: i64,
    pub issuance: GuiSessionIssuance,
    pub local_pairing: bool,
    pub persistent_digest: Option<String>,
    pub persistent_expires_at: Option<i64>,
    pub desktop_authorized_until: Option<i64>,
    pub desktop_binding: Option<String>,
}

impl fmt::Debug for GuiSessionRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GuiSessionRecord")
            .field("token", &REDACTED)
            .field("server_origin", &self.server_origin)
            .field("browser_origin", &self.browser_origin)
            .field("csrf_token", &REDACTED)
            .field("expires_at", &self.expires_at)
            .field("issuance", &self.issuance)
            .field("local_pairing", &self.local_pairing)
            .finish()
    }
}

#[derive(Clone)]
pub struct GuiSessionBootstrap {
    pub token: SecretString,
    pub server_origin: String,
    pub browser_origin: String,
    pub csrf_token: SecretString,
    pub expires_at: i64,
    pub issuance: GuiSessionIssuance,
}

impl fmt::Debug for GuiSessionBootstrap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GuiSessionBootstrap")
            .field("token", &REDACTED)
            .field("server_origin", &self.server_origin)
            .field("browser_origin", &self.browser_origin)
            .field("csrf_token", &REDACTED)
            .field("expires_at", &self.expires_at)
            .field("issuance", &self.issuance)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedGuiSession {
    pub issuance: GuiSessionIssuance,
    pub server_origin: String,
    pub browser_origin: String,
    pub desktop_authorized: bool,
}

#[derive(Default)]
pub struct GuiSessionStore {
    sessions: Mutex<VecDeque<GuiSessionRecord>>,
}

impl GuiSessionStore {
    pub fn mint(
        &self,
        server_origin: String,
        browser_origin: String,
        issuance: GuiSessionIssuance,
        now_ms: i64,
        local_pairing: bool,
        persistent: Option<(String, i64)>,
    ) -> Option<GuiSessionBootstrap> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.retain(|s| s.expires_at > now_ms);
        while sessions.len() >= GUI_SESSION_LIMIT {
            sessions.pop_front();
        }
        let token = generate_prefixed_token("ocx_session_")?;
        let csrf = generate_random_b64url_32()?;
        let ttl = if issuance == GuiSessionIssuance::Loopback || local_pairing {
            LOOPBACK_GUI_SESSION_TTL_MS
        } else {
            REMOTE_GUI_SESSION_TTL_MS
        };
        let mut expires_at = now_ms.saturating_add(ttl);
        let (persistent_digest, persistent_expires_at) = match persistent {
            Some((digest, p_exp)) => {
                expires_at = expires_at.min(p_exp);
                (Some(digest), Some(p_exp))
            }
            None => (None, None),
        };
        let record = GuiSessionRecord {
            token: SecretString::new(&token),
            server_origin: server_origin.clone(),
            browser_origin: browser_origin.clone(),
            csrf_token: SecretString::new(&csrf),
            expires_at,
            issuance,
            local_pairing,
            persistent_digest,
            persistent_expires_at,
            desktop_authorized_until: None,
            desktop_binding: None,
        };
        sessions.push_back(record);
        Some(GuiSessionBootstrap {
            token: SecretString::new(token),
            server_origin,
            browser_origin,
            csrf_token: SecretString::new(csrf),
            expires_at,
            issuance,
        })
    }

    /// `issueGuiSession` (`src/server/management-auth.ts` + `src/server/gui-session.ts`).
    #[allow(clippy::too_many_arguments)]
    pub fn issue_session(
        &self,
        method: &Method,
        headers: &HeaderMap,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        declared: &ProxyDeclaration,
        home_dir: &Path,
        admin_token: &str,
        now_ms: i64,
    ) -> Option<GuiSessionBootstrap> {
        if *method != Method::GET {
            return None;
        }
        if let Some(resumed) = self.resume_remembered_device(
            method,
            headers,
            peer,
            config,
            declared,
            home_dir,
            admin_token,
            now_ms,
        ) {
            return Some(resumed);
        }
        let host = single_header_str(headers, HOST.as_str()).ok()??;
        let (hostname, _) = parse_http_host(host)?;

        if !is_api_auth_required(config) {
            if !is_loopback_hostname(&hostname)
                || !is_allowed_management_origin(peer, headers, config, declared)
            {
                return None;
            }
            let origin = management_request_origin(peer, headers, config, declared)?;
            return self.mint(
                origin.clone(),
                origin,
                GuiSessionIssuance::Loopback,
                now_ms,
                false,
                None,
            );
        }

        if runtime_role(config) != "hub"
            || peer.ingress != RequestIngress::HubManagement
            || !tailscale_login_allowed(headers, config)
            || !is_allowed_management_origin(peer, headers, config, declared)
        {
            return None;
        }
        let server_origin = management_request_origin(peer, headers, config, declared)?;
        if !server_origin.starts_with("https://") {
            return None;
        }
        let raw_browser = single_header_str(headers, ORIGIN.as_str())
            .ok()?
            .unwrap_or(&server_origin);
        let browser_origin = canonical_gui_browser_origin(raw_browser)?;
        if !is_remote_gui_browser_origin_allowed(&browser_origin, config) {
            return None;
        }
        self.mint(
            server_origin,
            browser_origin,
            GuiSessionIssuance::TailscaleIdentity,
            now_ms,
            false,
            None,
        )
    }

    /// `authorizeGuiSessionRequest` + `rememberedGuiSessionIsCurrent`.
    #[allow(clippy::too_many_arguments)]
    pub fn authorize_request(
        &self,
        credential: &str,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        declared: &ProxyDeclaration,
        effective_port: u16,
        home_dir: &Path,
        admin_token: &str,
        now_ms: i64,
    ) -> Option<AuthorizedGuiSession> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let idx = sessions.iter().position(|s| {
            constant_time_eq_bytes(credential.as_bytes(), s.token.expose_secret().as_bytes())
        })?;

        if sessions[idx].expires_at <= now_ms {
            sessions.remove(idx);
            return None;
        }
        if sessions[idx].local_pairing
            && standalone_gui_pairing_origin_for(
                config,
                effective_port,
                Some(&sessions[idx].server_origin),
            )
            .is_none()
        {
            sessions.remove(idx);
            return None;
        }
        if sessions[idx].local_pairing && !standalone_pairing_peer_allowed(config, peer) {
            return None;
        }
        let current_origin = management_request_origin(peer, headers, config, declared)?;
        if current_origin != sessions[idx].server_origin {
            return None;
        }
        if validate_gui_session_csrf(
            method,
            headers,
            &sessions[idx].browser_origin,
            sessions[idx].csrf_token.expose_secret(),
        )
        .is_err()
        {
            return None;
        }

        if let Some(persistent_digest) = sessions[idx].persistent_digest.clone() {
            let revoking = *method == Method::POST && path == "/api/session/logout";
            if !remembered_device_is_current(
                &persistent_digest,
                headers,
                peer,
                config,
                declared,
                home_dir,
                admin_token,
                now_ms,
                revoking,
            ) {
                return None;
            }
        }

        // Slide expiry for remote/remembered sessions (bounded by persistent_expires_at).
        let rec = &mut sessions[idx];
        if rec.issuance != GuiSessionIssuance::Loopback && !rec.local_pairing {
            let next = now_ms.saturating_add(REMOTE_GUI_SESSION_TTL_MS);
            rec.expires_at = rec.persistent_expires_at.map_or(next, |cap| next.min(cap));
        }

        let desktop_authorized = rec.desktop_authorized_until.is_some_and(|until| {
            until > now_ms
                && rec.desktop_binding.as_deref()
                    == Some(desktop_gui_binding(config, effective_port).as_str())
                && desktop_gui_origin(config, effective_port, &rec.server_origin).as_deref()
                    == Some(rec.server_origin.as_str())
                && !has_desktop_forwarding_headers(headers)
        });

        Some(AuthorizedGuiSession {
            issuance: rec.issuance,
            server_origin: rec.server_origin.clone(),
            browser_origin: rec.browser_origin.clone(),
            desktop_authorized,
        })
    }

    pub fn grant_desktop_authority(&self, credential: &str, binding: String, now_ms: i64) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = sessions.iter_mut().find(|s| {
            constant_time_eq_bytes(credential.as_bytes(), s.token.expose_secret().as_bytes())
        }) else {
            return false;
        };
        rec.desktop_authorized_until = Some(
            now_ms
                .saturating_add(DESKTOP_AUTH_TTL_MS)
                .min(rec.expires_at),
        );
        rec.desktop_binding = Some(binding);
        true
    }

    pub fn revoke(&self, credential: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(idx) = sessions.iter().position(|s| {
            constant_time_eq_bytes(credential.as_bytes(), s.token.expose_secret().as_bytes())
        }) {
            sessions.remove(idx);
            true
        } else {
            false
        }
    }

    /// `resumeGuiDevice` (`src/server/persistent-gui-session.ts:121-132`).
    #[allow(clippy::too_many_arguments)]
    pub fn resume_remembered_device(
        &self,
        method: &Method,
        headers: &HeaderMap,
        peer: &RequestPeerSnapshot,
        config: &HostConfig,
        declared: &ProxyDeclaration,
        home_dir: &Path,
        admin_token: &str,
        now_ms: i64,
    ) -> Option<GuiSessionBootstrap> {
        if *method != Method::GET {
            return None;
        }
        let origin = direct_origin(headers, peer, config, declared)?;
        let digest = device_cookie_digest(headers, &origin)?;
        let proof = single_header_str(headers, "x-opencodex-device-proof").ok()??;
        if !is_valid_prefixed_token(proof, "ocx_proof_") {
            return None;
        }
        let records = read_remembered_device_records(home_dir).ok()?;
        let proof_hash = sha256_hex(proof.as_bytes());
        let admin_hash = sha256_hex(admin_token.as_bytes());
        let ua_hash = sha256_hex(
            single_header_str(headers, USER_AGENT.as_str())
                .ok()
                .flatten()
                .unwrap_or("")
                .as_bytes(),
        );
        let row = records.into_iter().find(|r| {
            constant_time_eq_bytes(r.digest.as_bytes(), digest.as_bytes())
                && constant_time_eq_bytes(r.proof.as_bytes(), proof_hash.as_bytes())
                && r.server_origin == origin
                && constant_time_eq_bytes(r.credential.as_bytes(), admin_hash.as_bytes())
                && constant_time_eq_bytes(r.user_agent.as_bytes(), ua_hash.as_bytes())
                && r.expires_at > now_ms
        })?;
        self.mint(
            row.server_origin.clone(),
            row.server_origin,
            GuiSessionIssuance::RememberedAdmin,
            now_ms,
            false,
            Some((row.digest, row.expires_at)),
        )
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberedDeviceRecord {
    pub digest: String,
    pub credential: String,
    pub proof: String,
    pub server_origin: String,
    pub user_agent: String,
    pub expires_at: i64,
}

#[allow(clippy::too_many_arguments)]
fn remembered_device_is_current(
    persistent_digest: &str,
    headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    config: &HostConfig,
    declared: &ProxyDeclaration,
    home_dir: &Path,
    admin_token: &str,
    now_ms: i64,
    ignore_user_agent: bool,
) -> bool {
    let Some(origin) = direct_origin(headers, peer, config, declared) else {
        return false;
    };
    let Some(cookie_digest) = device_cookie_digest(headers, &origin) else {
        return false;
    };
    if !constant_time_eq_bytes(cookie_digest.as_bytes(), persistent_digest.as_bytes()) {
        return false;
    }
    let Ok(records) = read_remembered_device_records(home_dir) else {
        return false;
    };
    let admin_hash = sha256_hex(admin_token.as_bytes());
    let ua_hash = sha256_hex(
        single_header_str(headers, USER_AGENT.as_str())
            .ok()
            .flatten()
            .unwrap_or("")
            .as_bytes(),
    );
    records.iter().any(|r| {
        constant_time_eq_bytes(r.digest.as_bytes(), persistent_digest.as_bytes())
            && r.server_origin == origin
            && constant_time_eq_bytes(r.credential.as_bytes(), admin_hash.as_bytes())
            && (ignore_user_agent
                || constant_time_eq_bytes(r.user_agent.as_bytes(), ua_hash.as_bytes()))
            && r.expires_at > now_ms
    })
}

/// `directOrigin` (`src/server/persistent-gui-session.ts:24-39`).
pub fn direct_origin(
    headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    config: &HostConfig,
    declared: &ProxyDeclaration,
) -> Option<String> {
    let origin = management_request_origin(peer, headers, config, declared)?;
    let host = single_header_str(headers, HOST.as_str()).ok()??;
    let req_origin = canonical_http_origin(&format!("http://{host}"))?;
    let trusted_hub = peer.ingress == RequestIngress::HubManagement;
    let proxied =
        dashboard_proxy_origin(peer, headers, config, declared).as_deref() == Some(origin.as_str());
    if req_origin != origin && !trusted_hub && !proxied {
        return None;
    }
    let https = origin.starts_with("https://");
    let loopback_http = origin
        .strip_prefix("http://")
        .and_then(parse_http_host)
        .is_some_and(|(h, _)| is_loopback_hostname(&h));
    if !https && !loopback_http {
        return None;
    }
    if let Some(browser) = single_header_str(headers, ORIGIN.as_str()).ok()?
        && browser != origin
    {
        return None;
    }
    if let Some(site) = single_header_str(headers, "sec-fetch-site").ok()?
        && !site.is_empty()
        && site != "same-origin"
        && site != "none"
    {
        return None;
    }
    Some(origin)
}

pub fn device_cookie_name(origin: &str) -> String {
    let prefix = if origin.starts_with("https:") {
        "__Host-"
    } else {
        ""
    };
    let h = sha256_hex(origin.as_bytes());
    format!("{prefix}ocx_dashboard_{}", &h[..16])
}

pub fn device_cookie_digest(headers: &HeaderMap, origin: &str) -> Option<String> {
    let name = device_cookie_name(origin);
    let prefix = format!("{name}=");
    let mut matches = Vec::new();
    for val in headers.get_all(COOKIE) {
        let Ok(s) = val.to_str() else {
            return None;
        };
        for part in s.split(';') {
            let trimmed = part.trim();
            if let Some(tok) = trimmed.strip_prefix(&prefix) {
                matches.push(tok);
            }
        }
    }
    if matches.len() != 1 {
        return None;
    }
    let tok = matches[0];
    is_valid_prefixed_token(tok, "ocx_device_").then(|| sha256_hex(tok.as_bytes()))
}

/// Safe read of `$OPENCODEX_HOME/dashboard-sessions.json` matching `readRecords`
/// (`src/server/persistent-gui-session.ts:57-87`): rejects symlinks, hardlinks
/// (`nlink != 1`), mid-open swaps `(dev, ino)`, >128 KiB files, mid-read growth,
/// >128 records, and malformed fields.
pub fn read_remembered_device_records(
    home_dir: &Path,
) -> Result<Vec<RememberedDeviceRecord>, String> {
    let path = home_dir.join("dashboard-sessions.json");
    let entry = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("stat failed: {err}")),
    };
    if entry.file_type().is_symlink()
        || !entry.file_type().is_file()
        || entry.len() > REMEMBERED_STORE_LIMIT
    {
        return Err("unsafe dashboard session store".to_owned());
    }
    let file = open_readonly_nofollow(&path).map_err(|e| format!("open failed: {e}"))?;
    let stat = file.metadata().map_err(|e| format!("fstat failed: {e}"))?;
    if !stat.file_type().is_file() || stat.len() > REMEMBERED_STORE_LIMIT {
        return Err("unsafe dashboard session store".to_owned());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if stat.nlink() != 1 || stat.dev() != entry.dev() || stat.ino() != entry.ino() {
            return Err("unsafe dashboard session store".to_owned());
        }
    }
    let expected_len = stat.len() as usize;
    let mut bytes = Vec::with_capacity(expected_len.saturating_add(1));
    file.take(stat.len().saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;
    if bytes.len() > expected_len {
        return Err("dashboard session store changed during read".to_owned());
    }
    let rows: Vec<RememberedDeviceRecord> =
        serde_json::from_slice(&bytes).map_err(|_| "invalid dashboard session store".to_owned())?;
    if rows.len() > REMEMBERED_RECORD_LIMIT {
        return Err("invalid dashboard session store".to_owned());
    }
    for row in &rows {
        if !is_sha256_hex(&row.digest)
            || !is_sha256_hex(&row.credential)
            || !is_sha256_hex(&row.proof)
            || !is_sha256_hex(&row.user_agent)
            || row.server_origin.len() > 2048
            || row.expires_at <= 0
            || canonical_http_origin(&row.server_origin).as_deref() != Some(&row.server_origin)
        {
            return Err("invalid dashboard session record".to_owned());
        }
    }
    Ok(rows)
}

pub(crate) fn open_readonly_nofollow(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flags = nofollow_nonblock_flags();
        if flags != 0 {
            opts.custom_flags(flags);
        }
    }
    opts.open(path)
}

#[cfg(unix)]
fn nofollow_nonblock_flags() -> i32 {
    #[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86")))]
    {
        0x20000 | 0x800
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        0x10000 | 0x800
    }
    #[cfg(target_os = "macos")]
    {
        0x0100 | 0x0004
    }
    #[cfg(not(any(
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")
        ),
        target_os = "macos"
    )))]
    {
        0
    }
}

fn tailscale_login_allowed(headers: &HeaderMap, config: &HostConfig) -> bool {
    let Ok(Some(login)) = single_header_str(headers, "tailscale-user-login") else {
        return false;
    };
    config
        .remote_gui
        .as_ref()
        .is_some_and(|rg| rg.allowed_tailscale_users.iter().any(|u| u == login))
}

fn escape_html_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// `serveSessionBootstrap` (`src/server/gui-static.ts:154-159`).
pub fn session_bootstrap_response(session: &GuiSessionBootstrap) -> Response<RespBody> {
    let html = format!(
        concat!(
            "<!doctype html><html><head><meta charset=\"utf-8\">",
            "<meta name=\"opencodex-session-token\" content=\"{}\">",
            "<meta name=\"opencodex-session-csrf\" content=\"{}\">",
            "<meta name=\"opencodex-session-origin\" content=\"{}\">",
            "<meta name=\"opencodex-session-server-origin\" content=\"{}\">",
            "</head><body></body></html>"
        ),
        escape_html_attr(session.token.expose_secret()),
        escape_html_attr(session.csrf_token.expose_secret()),
        escape_html_attr(&session.browser_origin),
        escape_html_attr(&session.server_origin),
    );
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/html")
        .header(CACHE_CONTROL, "no-store")
        .header(PRAGMA, "no-cache")
        .body(full_bytes_body(Bytes::from(html)))
        .expect("valid session bootstrap response");
    apply_browser_security_headers(&mut resp);
    resp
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

pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_prefixed_token(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(is_base64url_256)
}

pub fn generate_random_b64url_32() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(base64url_encode(&bytes))
}

pub fn generate_prefixed_token(prefix: &str) -> Option<String> {
    let suffix = generate_random_b64url_32()?;
    Some(format!("{prefix}{suffix}"))
}

#[allow(dead_code)]
fn _assert_header_value_unused(_: HeaderValue) {}

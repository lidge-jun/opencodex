//! GUI pairing grant issuance, single-use redemption, rate limiting, and
//! local CLI pairing intent consumption (`src/server/gui-session.ts`,
//! `src/server/gui-pair-delivery.ts`, `src/lib/gui-pair-intent.ts`).

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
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
use crate::secret::constant_time_eq_bytes;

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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedPairingGrant {
    pub grant: String,
    pub browser_origin: String,
    pub server_origin: String,
    pub expires_at: i64,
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
    let dir = home_dir.join("gui-pair-intents");
    let dir_meta = match fs::symlink_metadata(&dir) {
        Ok(m) if m.file_type().is_dir() && !m.file_type().is_symlink() => m,
        _ => return false,
    };
    let name = sha256_hex(format!("opencodex-gui-pair-intent-v1\n{capability}").as_bytes());
    let path = dir.join(name);
    let before = match fs::symlink_metadata(&path) {
        Ok(m) if m.file_type().is_file() && !m.file_type().is_symlink() && m.len() == 65 => m,
        _ => return false,
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (dir_meta.mode() & 0o022) != 0 || before.nlink() != 1 || (before.mode() & 0o022) != 0 {
            return false;
        }
    }
    #[cfg(not(unix))]
    let _ = dir_meta;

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
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != before.dev() || opened.ino() != before.ino() {
            return false;
        }
    }
    let mut buf = Vec::with_capacity(66);
    if file.take(66).read_to_end(&mut buf).is_err() || buf.len() != 65 {
        return false;
    }
    let expected = format!("{}\n", sha256_hex(proof.as_bytes()));
    if !constant_time_eq_bytes(&buf, expected.as_bytes()) {
        return false;
    }
    let _ = fs::remove_file(&path);
    true
}

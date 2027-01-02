//! Management authentication, origin/CSRF policy, peer anti-spoofing,
//! GUI sessions, pairing grants, remembered devices, and one-time capabilities.

pub mod capability;
pub mod csrf;
pub mod origin;
pub mod pairing;
pub mod peer;
pub mod principal;
pub mod session;

use std::path::Path;

use hyper::{HeaderMap, Method, Uri};

use crate::auth::capability::{CapabilityReplayGuard, LocalAuthContext};
use crate::auth::pairing::GuiPairingStore;
use crate::auth::principal::{
    ManagementPrincipal, extract_management_credential, is_opencode_catalog_request,
    opencode_catalog_token,
};
use crate::auth::session::{GuiSessionIssuance, GuiSessionStore};
use crate::config::HostConfig;
use crate::peer_scope::{ProxyDeclaration, RequestPeerSnapshot};
use crate::secret::constant_time_eq_bytes;

/// Process-wide management auth runtime owned by `HostState`.
#[derive(Default)]
pub struct ManagementAuthRuntime {
    pub sessions: GuiSessionStore,
    pub pairing: GuiPairingStore,
    pub capabilities: CapabilityReplayGuard,
}

/// Single-pass admission result computed at most once per HTTP request.
/// Handlers read this instead of re-verifying one-time capabilities or replay maps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestAdmission {
    pub principal: ManagementPrincipal,
    pub gui_issuance: Option<GuiSessionIssuance>,
    pub desktop_authorized: bool,
    pub verified_body_digest: Option<String>,
    pub local_read_nonce: Option<String>,
}

/// Resolve and consume management authentication **at most once per request**,
/// matching `resolveManagementAdmission` (`src/server/management-auth.ts:585-614`).
#[allow(clippy::too_many_arguments)]
pub fn resolve_request_admission(
    runtime: &ManagementAuthRuntime,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    config: &HostConfig,
    declared: &ProxyDeclaration,
    home_dir: &Path,
    admin_token: &str,
    attestation_secret: Option<&str>,
    pid: u32,
    effective_port: u16,
    now_ms: i64,
) -> Option<RequestAdmission> {
    if let Some(secret) = attestation_secret {
        let local = LocalAuthContext {
            attestation_secret: secret,
            pid,
            port: effective_port,
            now_ms,
        };
        if let Some(cap) = runtime
            .capabilities
            .verify_and_consume_once(method, uri, headers, local)
        {
            return Some(RequestAdmission {
                principal: cap.principal,
                gui_issuance: None,
                desktop_authorized: false,
                verified_body_digest: cap.body_digest,
                local_read_nonce: cap.local_read_nonce,
            });
        }
    }

    let credential = extract_management_credential(headers)?;
    if constant_time_eq_bytes(credential.as_bytes(), admin_token.as_bytes()) {
        return Some(RequestAdmission {
            principal: ManagementPrincipal::AdminToken,
            gui_issuance: None,
            desktop_authorized: false,
            verified_body_digest: None,
            local_read_nonce: None,
        });
    }

    if is_opencode_catalog_request(method, uri) {
        let catalog_tok = opencode_catalog_token(admin_token);
        if constant_time_eq_bytes(credential.as_bytes(), catalog_tok.as_bytes()) {
            return Some(RequestAdmission {
                principal: ManagementPrincipal::OpencodeCatalogToken,
                gui_issuance: None,
                desktop_authorized: false,
                verified_body_digest: None,
                local_read_nonce: None,
            });
        }
    }

    let session = runtime.sessions.authorize_request(
        &credential,
        method,
        uri.path(),
        headers,
        peer,
        config,
        declared,
        effective_port,
        home_dir,
        admin_token,
        now_ms,
    )?;
    Some(RequestAdmission {
        principal: ManagementPrincipal::GuiSession,
        gui_issuance: Some(session.issuance),
        desktop_authorized: session.desktop_authorized,
        verified_body_digest: None,
        local_read_nonce: None,
    })
}

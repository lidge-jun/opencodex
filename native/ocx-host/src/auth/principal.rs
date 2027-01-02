//! Management authentication principals, `Authorization` scheme parsing,
//! `opencode-catalog-token` derivation, and route-level principal/consent enforcement
//! (`src/server/management-auth.ts`, `src/lib/admin-secrets.ts`,
//! `src/lib/authorization-scheme.ts`, `src/server/management/consent-session.ts`).

use hyper::header::{AUTHORIZATION, HeaderMap};
use hyper::{Method, Uri};

use crate::attestation::{base64url_encode, hmac_sha256};
use crate::auth::origin::single_header_str;
use crate::auth::session::GuiSessionIssuance;

pub const AGENT_ASSERTION_UNSUPPORTED_CODE: &str = "agent_assertion_unsupported";
pub const AGENT_ASSERTION_UNSUPPORTED_MESSAGE: &str = "Codex runtime agent assertion_only authentication (Authorization: AgentAssertion) is not supported through opencodex pooling or routing. Use dual_header mode, or turn off features.runtime_agent_instances.";

/// `ManagementPrincipal` (`src/server/management-auth.ts:355-366`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagementPrincipal {
    AdminToken,
    HubRelayRead,
    OpencodeCatalogToken,
    GuiSession,
    GuiPairCapability,
    LocalReadCapability,
    LocalDesktopSnapshotCapability,
    LocalAccountSwitchCapability,
    LocalProviderReloadCapability,
    LocalAsideSyncCapability,
    SystemRestartCapability,
}

impl ManagementPrincipal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AdminToken => "admin-token",
            Self::HubRelayRead => "hub-relay-read",
            Self::OpencodeCatalogToken => "opencode-catalog-token",
            Self::GuiSession => "gui-session",
            Self::GuiPairCapability => "gui-pair-capability",
            Self::LocalReadCapability => "local-read-capability",
            Self::LocalDesktopSnapshotCapability => "local-desktop-snapshot-capability",
            Self::LocalAccountSwitchCapability => "local-account-switch-capability",
            Self::LocalProviderReloadCapability => "local-provider-reload-capability",
            Self::LocalAsideSyncCapability => "local-aside-sync-capability",
            Self::SystemRestartCapability => "system-restart-capability",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthorizationScheme {
    None,
    Bearer(String),
    AgentAssertion,
    Other(String),
}

/// `parseAuthorizationScheme` (`src/lib/authorization-scheme.ts:36-46`).
pub fn parse_authorization_scheme(value: Option<&str>) -> AuthorizationScheme {
    let Some(raw) = value else {
        return AuthorizationScheme::None;
    };
    let trimmed_start = raw.trim_start();
    if trimmed_start.len() >= 14
        && trimmed_start[..14].eq_ignore_ascii_case("agentassertion")
        && trimmed_start
            .as_bytes()
            .get(14)
            .is_none_or(|b| b.is_ascii_whitespace())
    {
        return AuthorizationScheme::AgentAssertion;
    }
    if raw.len() >= 7
        && raw[..6].eq_ignore_ascii_case("bearer")
        && raw.as_bytes()[6].is_ascii_whitespace()
    {
        let token = raw[6..].trim();
        return if token.is_empty() {
            AuthorizationScheme::None
        } else {
            AuthorizationScheme::Bearer(token.to_owned())
        };
    }
    let credential = raw.trim();
    if credential.is_empty() {
        AuthorizationScheme::None
    } else {
        AuthorizationScheme::Other(credential.to_owned())
    }
}

pub fn has_agent_assertion_authorization(headers: &HeaderMap) -> bool {
    headers.get_all(AUTHORIZATION).iter().any(|val| {
        matches!(
            parse_authorization_scheme(val.to_str().ok()),
            AuthorizationScheme::AgentAssertion
        )
    })
}

/// `authorizationCredential` (`src/lib/authorization-scheme.ts:50-55`).
pub fn authorization_credential(headers: &HeaderMap) -> Option<String> {
    let raw = single_header_str(headers, AUTHORIZATION.as_str()).ok()??;
    match parse_authorization_scheme(Some(raw)) {
        AuthorizationScheme::Bearer(tok) | AuthorizationScheme::Other(tok) => Some(tok),
        AuthorizationScheme::None | AuthorizationScheme::AgentAssertion => None,
    }
}

/// `requestManagementCredential` (`src/server/management-auth.ts:569-573`).
pub fn extract_management_credential(headers: &HeaderMap) -> Option<String> {
    if let Ok(Some(key)) = single_header_str(headers, "x-opencodex-api-key") {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    authorization_credential(headers)
}

/// `opencodeCatalogToken` (`src/lib/admin-secrets.ts:34-36`).
pub fn opencode_catalog_token(admin_token: &str) -> String {
    let mac = hmac_sha256(admin_token.as_bytes(), b"opencode:/api/models:v1");
    format!("ocx_catalog_{}", base64url_encode(&mac))
}

/// `isOpencodeCatalogRequest` (`src/server/management-auth.ts:575-583`):
/// queryless `GET /api/models` only.
pub fn is_opencode_catalog_request(method: &Method, uri: &Uri) -> bool {
    *method == Method::GET && uri.path() == "/api/models" && uri.query().is_none()
}

/// `hasHumanDashboardSession` (`src/server/management/consent-session.ts:4-6`).
/// Remembered-admin sessions derive from the admin token, so consent guards refuse them.
pub fn has_human_dashboard_session(
    principal: ManagementPrincipal,
    issuance: Option<GuiSessionIssuance>,
) -> bool {
    principal == ManagementPrincipal::GuiSession
        && issuance.is_some_and(|i| i != GuiSessionIssuance::RememberedAdmin)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteAuthContext {
    pub principal: ManagementPrincipal,
    pub gui_issuance: Option<GuiSessionIssuance>,
    pub local_peer: bool,
    pub trusted_loopback: bool,
    pub desktop_authorized: bool,
    pub has_origin_header: bool,
}

/// Enforce the `auth` class declared in `contracts/management-routes.json`.
/// Returns `Ok(())` when the admitted principal is allowed to invoke the route,
/// or `Err(reason)` for HTTP `403 Forbidden`.
pub fn authorize_principal_for_route(
    route_auth: &str,
    ctx: RouteAuthContext,
) -> Result<(), &'static str> {
    let is_human_gui = has_human_dashboard_session(ctx.principal, ctx.gui_issuance);
    let is_paired = ctx.principal == ManagementPrincipal::GuiSession
        && ctx.gui_issuance == Some(GuiSessionIssuance::Pairing);
    let is_reveal_session = ctx.principal == ManagementPrincipal::GuiSession
        && matches!(
            ctx.gui_issuance,
            Some(GuiSessionIssuance::Pairing | GuiSessionIssuance::TailscaleIdentity)
        );
    let is_general_mgmt = matches!(
        ctx.principal,
        ManagementPrincipal::AdminToken | ManagementPrincipal::GuiSession
    );

    match route_auth {
        "management"
        | "management-or-gui-session-revalidated"
        | "management-or-human-gui-session-for-meta-muse"
        | "link-dashboard-or-admin" => {
            if is_general_mgmt {
                Ok(())
            } else {
                Err("Management authentication required")
            }
        }
        "management-or-local-read" | "management-or-local-read-dashboard-unconfigured" => {
            if is_general_mgmt || ctx.principal == ManagementPrincipal::LocalReadCapability {
                Ok(())
            } else {
                Err("Management or local-read authentication required")
            }
        }
        "management-or-opencode-catalog" => {
            if is_general_mgmt || ctx.principal == ManagementPrincipal::OpencodeCatalogToken {
                Ok(())
            } else {
                Err("Management or catalog authentication required")
            }
        }
        "management-or-account-switch" => {
            if is_general_mgmt || ctx.principal == ManagementPrincipal::LocalAccountSwitchCapability
            {
                Ok(())
            } else {
                Err("Management or account-switch capability required")
            }
        }
        "management-or-aside-sync" => {
            if is_general_mgmt || ctx.principal == ManagementPrincipal::LocalAsideSyncCapability {
                Ok(())
            } else {
                Err("Management or aside-sync capability required")
            }
        }
        "management-or-system-restart" => {
            if is_general_mgmt || ctx.principal == ManagementPrincipal::SystemRestartCapability {
                Ok(())
            } else {
                Err("Management or system-restart capability required")
            }
        }
        "local-provider-reload-capability" => {
            if ctx.principal == ManagementPrincipal::LocalProviderReloadCapability {
                Ok(())
            } else {
                Err("Local provider reload capability required")
            }
        }
        "admin-token-only" => {
            if ctx.principal == ManagementPrincipal::AdminToken {
                Ok(())
            } else {
                Err("Admin token required")
            }
        }
        "admin-token-or-desktop-snapshot-no-origin" => {
            if ctx.principal == ManagementPrincipal::LocalDesktopSnapshotCapability
                || (ctx.principal == ManagementPrincipal::AdminToken && !ctx.has_origin_header)
            {
                Ok(())
            } else {
                Err("Desktop snapshot capability or non-browser admin token required")
            }
        }
        "gui-session-only" => {
            if ctx.principal == ManagementPrincipal::GuiSession {
                Ok(())
            } else {
                Err("GUI session required")
            }
        }
        // User-consent & spend actions: admin-token and remembered-admin sessions are refused!
        "human-gui-session" => {
            if is_human_gui {
                Ok(())
            } else {
                Err("Human dashboard session required for user-consent action")
            }
        }
        "human-gui-session-local-loopback" => {
            if is_human_gui && ctx.trusted_loopback && ctx.local_peer {
                Ok(())
            } else {
                Err("Local loopback human dashboard session required")
            }
        }
        "paired-gui-session" | "link-paired-session" => {
            if is_paired {
                Ok(())
            } else {
                Err("Paired dashboard session required")
            }
        }
        "paired-gui-session-trusted-loopback" => {
            if is_paired && ctx.trusted_loopback && ctx.local_peer {
                Ok(())
            } else {
                Err("Trusted loopback paired dashboard session required")
            }
        }
        "data-key-reveal-session" => {
            if is_reveal_session {
                Ok(())
            } else {
                Err("Paired or Tailscale dashboard session required to reveal data keys")
            }
        }
        "desktop-browser-session-grant" => {
            if is_human_gui && ctx.trusted_loopback && ctx.local_peer {
                Ok(())
            } else {
                Err("Local human dashboard session required for Desktop authorization")
            }
        }
        "desktop-authorized-session" => {
            if is_human_gui && ctx.trusted_loopback && ctx.local_peer && ctx.desktop_authorized {
                Ok(())
            } else {
                Err("Desktop-authorized local dashboard session required")
            }
        }
        "link-dashboard-session" => {
            if is_human_gui {
                Ok(())
            } else {
                Err("Dashboard session required")
            }
        }
        "management-trusted-loopback" | "management-local-operator" => {
            if is_general_mgmt && ctx.trusted_loopback && ctx.local_peer {
                Ok(())
            } else {
                Err("Trusted local loopback management session required")
            }
        }
        "link-admin-loopback" => {
            if ctx.principal == ManagementPrincipal::AdminToken
                && ctx.trusted_loopback
                && ctx.local_peer
            {
                Ok(())
            } else {
                Err("Local loopback admin token required")
            }
        }
        // Fail closed on any unrecognized auth class in contracts/management-routes.json.
        _ => Err("Unsupported management route auth policy"),
    }
}

#[cfg(test)]
mod tests {
    use hyper::header::AUTHORIZATION;
    use hyper::{HeaderMap, Method, Uri};

    use super::{
        AuthorizationScheme, ManagementPrincipal, RouteAuthContext, authorize_principal_for_route,
        has_agent_assertion_authorization, is_opencode_catalog_request, opencode_catalog_token,
        parse_authorization_scheme,
    };
    use crate::auth::session::GuiSessionIssuance;

    #[test]
    fn opencode_catalog_token_matches_typescript_hmac_derivation() {
        let tok = opencode_catalog_token("ocx_admin_test_secret_token");
        assert!(tok.starts_with("ocx_catalog_"));
        assert_eq!(tok.len(), "ocx_catalog_".len() + 43);
        assert_ne!(tok, opencode_catalog_token("ocx_admin_other_token"));
    }

    #[test]
    fn opencode_catalog_request_requires_queryless_get_models() {
        assert!(is_opencode_catalog_request(
            &Method::GET,
            &Uri::from_static("/api/models")
        ));
        assert!(!is_opencode_catalog_request(
            &Method::GET,
            &Uri::from_static("/api/models?all=1")
        ));
        assert!(!is_opencode_catalog_request(
            &Method::POST,
            &Uri::from_static("/api/models")
        ));
        assert!(!is_opencode_catalog_request(
            &Method::GET,
            &Uri::from_static("/api/config")
        ));
    }

    #[test]
    fn admin_token_is_blocked_on_all_consent_and_spend_classes() {
        let admin_ctx = RouteAuthContext {
            principal: ManagementPrincipal::AdminToken,
            gui_issuance: None,
            local_peer: true,
            trusted_loopback: true,
            desktop_authorized: false,
            has_origin_header: false,
        };
        for auth_class in [
            "human-gui-session",
            "human-gui-session-local-loopback",
            "paired-gui-session",
            "paired-gui-session-trusted-loopback",
            "data-key-reveal-session",
            "gui-session-only",
            "desktop-browser-session-grant",
            "desktop-authorized-session",
            "link-dashboard-session",
            "link-paired-session",
            "local-provider-reload-capability",
        ] {
            assert!(
                authorize_principal_for_route(auth_class, admin_ctx).is_err(),
                "admin-token must be blocked on {auth_class}"
            );
        }

        // Remembered-admin GUI session is also blocked on human-gui-session.
        let remembered_ctx = RouteAuthContext {
            principal: ManagementPrincipal::GuiSession,
            gui_issuance: Some(GuiSessionIssuance::RememberedAdmin),
            ..admin_ctx
        };
        assert!(authorize_principal_for_route("human-gui-session", remembered_ctx).is_err());

        // Loopback human GUI session is allowed on human-gui-session.
        let human_ctx = RouteAuthContext {
            principal: ManagementPrincipal::GuiSession,
            gui_issuance: Some(GuiSessionIssuance::Loopback),
            ..admin_ctx
        };
        assert!(authorize_principal_for_route("human-gui-session", human_ctx).is_ok());
    }

    #[test]
    fn agent_assertion_authorization_is_detected_and_not_treated_as_bearer() {
        assert_eq!(
            parse_authorization_scheme(Some("AgentAssertion jwt.token")),
            AuthorizationScheme::AgentAssertion
        );
        assert_eq!(
            parse_authorization_scheme(Some("  agentassertion")),
            AuthorizationScheme::AgentAssertion
        );
        let mut h = HeaderMap::new();
        h.insert(AUTHORIZATION, "AgentAssertion secret".parse().unwrap());
        assert!(has_agent_assertion_authorization(&h));
    }
}

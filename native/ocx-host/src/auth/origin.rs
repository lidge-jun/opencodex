//! Exact Origin, Host, CORS, and security-header policy matching
//! `src/server/auth-cors-origin.ts`.

use hyper::Response;
use hyper::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, HOST,
    HeaderMap, HeaderName, HeaderValue, ORIGIN, VARY,
};

use crate::auth::peer::runtime_role;
use crate::config::HostConfig;
use crate::management::RespBody;
use crate::peer_scope::{
    ProxyDeclaration, RequestIngress, RequestPeerSnapshot, canonical_gui_browser_origin,
    canonical_http_origin, canonical_https_only_origin, forwarded_authority_host,
};

pub const HEADER_X_FRAME_OPTIONS: HeaderName = HeaderName::from_static("x-frame-options");
pub const HEADER_CONTENT_SECURITY_POLICY: HeaderName =
    HeaderName::from_static("content-security-policy");

const CORS_ALLOW_METHODS: &str = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const STATIC_ALLOWED_REQUEST_HEADERS: &str = "Content-Type, Authorization, X-OpenCodex-API-Key, X-Api-Key, Anthropic-Version, Anthropic-Beta, ChatGPT-Account-Id, OpenAI-Alpha, X-Session-Id, Session-Id, Thread-Id, Originator, X-OAI-Attestation";
const MANAGEMENT_ALLOWED_REQUEST_HEADERS: &str = "Content-Type, Authorization, X-OpenCodex-API-Key, X-Api-Key, Anthropic-Version, Anthropic-Beta, ChatGPT-Account-Id, OpenAI-Alpha, X-Session-Id, Session-Id, Thread-Id, Originator, X-OAI-Attestation, X-OpenCodex-GUI-Origin, X-OpenCodex-CSRF-Token, X-OpenCodex-Expected-Build";
const CORS_VARY: &str = "Origin, Access-Control-Request-Headers";

pub fn is_loopback_hostname(hostname: &str) -> bool {
    let normalized = hostname.trim().to_ascii_lowercase();
    let stripped = normalized.strip_suffix('.').unwrap_or(&normalized);
    matches!(stripped, "" | "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

pub fn is_api_auth_required(config: &HostConfig) -> bool {
    !is_loopback_hostname(&config.hostname)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SingleHeaderError;

/// Extract a single UTF-8 header value. Returns `Err(SingleHeaderError)` if duplicated or non-UTF-8.
pub fn single_header_str<'a>(
    headers: &'a HeaderMap,
    name: &str,
) -> Result<Option<&'a str>, SingleHeaderError> {
    let mut iter = headers.get_all(name).iter();
    let Some(first) = iter.next() else {
        return Ok(None);
    };
    if iter.next().is_some() {
        return Err(SingleHeaderError);
    }
    first.to_str().map(Some).map_err(|_| SingleHeaderError)
}

fn single_forwarded_value<'a>(
    headers: &'a HeaderMap,
    name: &str,
) -> Result<Option<&'a str>, SingleHeaderError> {
    let Some(raw) = single_header_str(headers, name)? else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(',') {
        return Err(SingleHeaderError);
    }
    Ok(Some(trimmed))
}

/// Parse an HTTP `Host` header (`hostname`, optional `port`). Rejects userinfo,
/// path, query, fragment, whitespace, and invalid ports.
pub fn parse_http_host(raw: &str) -> Option<(String, Option<u16>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\') || c.is_whitespace())
    {
        return None;
    }
    let origin = canonical_http_origin(&format!("http://{trimmed}"))?;
    let authority = origin.strip_prefix("http://")?;
    if let Some(after) = authority.strip_prefix('[') {
        let end = after.find(']')?;
        let host = authority[..end + 2].to_ascii_lowercase();
        let rest = &after[end + 1..];
        let port = match rest.strip_prefix(':') {
            None if rest.is_empty() => None,
            Some(p) => Some(p.parse::<u16>().ok()?),
            _ => return None,
        };
        Some((host, port))
    } else {
        match authority.rfind(':') {
            Some(i) => Some((
                authority[..i].to_ascii_lowercase(),
                Some(authority[i + 1..].parse::<u16>().ok()?),
            )),
            None => Some((authority.to_ascii_lowercase(), None)),
        }
    }
}

pub fn is_loopback_origin_value(raw: &str) -> bool {
    let Some(origin) = canonical_http_origin(raw) else {
        return false;
    };
    let authority = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .unwrap_or("");
    parse_http_host(authority).is_some_and(|(host, _)| is_loopback_hostname(&host))
}

fn comparable_origin(value: &str) -> Option<String> {
    canonical_gui_browser_origin(value)
}

pub fn is_extra_allowed_origin(origin: &str, config: &HostConfig) -> bool {
    if config.cors_allow_origins.is_empty() {
        return false;
    }
    let parsed_origin = comparable_origin(origin);
    config.cors_allow_origins.iter().any(|allowed| {
        let parsed_allowed = comparable_origin(allowed);
        match (&parsed_origin, &parsed_allowed) {
            (Some(o), Some(a)) => a == o,
            _ => allowed == origin,
        }
    })
}

/// `dashboardProxyOrigin` (`src/server/auth-cors-origin.ts:64-78`).
pub fn dashboard_proxy_origin(
    peer: &RequestPeerSnapshot,
    headers: &HeaderMap,
    config: &HostConfig,
    declared: &ProxyDeclaration,
) -> Option<String> {
    if peer.ingress != RequestIngress::Public {
        return None;
    }
    let ProxyDeclaration::Declared(settings) = declared else {
        return None;
    };
    let peer_ip = peer.peer_ip?;
    if runtime_role(config) != "standalone" || !is_api_auth_required(config) {
        return None;
    }
    if !settings.addresses.contains(&peer_ip) {
        return None;
    }
    let forwarded_host = single_forwarded_value(headers, "x-forwarded-host").ok()?;
    let forwarded_proto = single_forwarded_value(headers, "x-forwarded-proto").ok()?;
    if let Some(fh) = forwarded_host
        && forwarded_authority_host(fh).as_deref() != Some(settings.host.as_str())
    {
        return None;
    }
    if let Some(fp) = forwarded_proto
        && !fp.eq_ignore_ascii_case("https")
    {
        return None;
    }
    if settings.trust_headers.contains(&"x-forwarded-proto") && forwarded_proto.is_none() {
        return None;
    }
    let authority = if settings.trust_headers.contains(&"x-forwarded-host") {
        forwarded_host?
    } else {
        single_header_str(headers, HOST.as_str()).ok()??
    };
    (forwarded_authority_host(authority).as_deref() == Some(settings.host.as_str()))
        .then(|| settings.origin.clone())
}

/// `managementRequestOrigin` (`src/server/auth-cors-origin.ts:166-215`).
pub fn management_request_origin(
    peer: &RequestPeerSnapshot,
    headers: &HeaderMap,
    config: &HostConfig,
    declared: &ProxyDeclaration,
) -> Option<String> {
    if let Some(proxied) = dashboard_proxy_origin(peer, headers, config, declared) {
        return Some(proxied);
    }
    let host = single_header_str(headers, HOST.as_str()).ok()??;
    let (hostname, _) = parse_http_host(host)?;
    if is_loopback_hostname(&hostname) {
        return canonical_http_origin(&format!("http://{host}"));
    }
    if peer.ingress == RequestIngress::HubManagement {
        if runtime_role(config) != "hub" {
            return None;
        }
        let configured = config
            .hub
            .as_ref()
            .and_then(|h| h.management_public_origin.as_deref())?;
        let canonical = canonical_https_only_origin(configured)?;
        let expected_host = canonical.strip_prefix("https://")?;
        if forwarded_authority_host(host).as_deref() != Some(expected_host) {
            return None;
        }
        return Some(canonical);
    }
    if !is_api_auth_required(config) {
        return None;
    }
    if runtime_role(config) == "hub"
        && let Some(raw_pub) = config
            .hub
            .as_ref()
            .and_then(|h| h.management_public_origin.as_deref())
        && let Some(canonical) = canonical_http_origin(raw_pub)
    {
        return Some(canonical);
    }
    canonical_http_origin(&format!("http://{host}"))
}

/// `isAllowedManagementOrigin` (`src/server/auth-cors-origin.ts:217-223`).
pub fn is_allowed_management_origin(
    peer: &RequestPeerSnapshot,
    headers: &HeaderMap,
    config: &HostConfig,
    declared: &ProxyDeclaration,
) -> bool {
    let Some(request_origin) = management_request_origin(peer, headers, config, declared) else {
        return false;
    };
    let Ok(origin) = single_header_str(headers, ORIGIN.as_str()) else {
        return false;
    };
    match origin {
        None => true,
        Some(origin) => origin == request_origin || is_extra_allowed_origin(origin, config),
    }
}

/// `isAllowedRequestOrigin` (`src/server/auth-cors-origin.ts:126-133`) for data-plane routes.
pub fn is_allowed_request_origin(headers: &HeaderMap, config: &HostConfig) -> bool {
    let Ok(host) = single_header_str(headers, HOST.as_str()) else {
        return false;
    };
    let Ok(origin) = single_header_str(headers, ORIGIN.as_str()) else {
        return false;
    };
    if !is_api_auth_required(config) {
        let host_ok = host.is_some_and(|h| {
            parse_http_host(h).is_some_and(|(hostname, _)| is_loopback_hostname(&hostname))
        });
        if !host_ok {
            return false;
        }
        return match origin {
            None => true,
            Some(o) => is_loopback_origin_value(o) || is_extra_allowed_origin(o, config),
        };
    }
    let Some(o) = origin else {
        return true;
    };
    let same_origin = host
        .and_then(|h| canonical_http_origin(&format!("http://{h}")))
        .is_some_and(|req_origin| o == req_origin);
    is_loopback_origin_value(o) || same_origin || is_extra_allowed_origin(o, config)
}

/// `isPairingTransportPermitted` (`src/server/gui-session.ts:446-455`).
pub fn is_pairing_transport_permitted(origin: &str) -> bool {
    let Some(canonical) = canonical_http_origin(origin) else {
        return false;
    };
    if canonical.starts_with("https://") {
        return true;
    }
    let Some(authority) = canonical.strip_prefix("http://") else {
        return false;
    };
    parse_http_host(authority).is_some_and(|(hostname, _)| is_loopback_hostname(&hostname))
}

/// `isRemoteGuiBrowserOriginAllowed` (`src/server/gui-session.ts:110-116`).
pub fn is_remote_gui_browser_origin_allowed(browser_origin: &str, config: &HostConfig) -> bool {
    let Some(canonical) = canonical_gui_browser_origin(browser_origin) else {
        return false;
    };
    if canonical != browser_origin {
        return false;
    }
    if let Some(pub_origin) = config
        .hub
        .as_ref()
        .and_then(|h| h.management_public_origin.as_deref())
        .and_then(canonical_http_origin)
        && pub_origin == canonical
    {
        return true;
    }
    config
        .cors_allow_origins
        .iter()
        .any(|value| canonical_gui_browser_origin(value).as_deref() == Some(canonical.as_str()))
}

pub fn apply_browser_security_headers(resp: &mut Response<RespBody>) {
    let headers = resp.headers_mut();
    headers.insert(HEADER_X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        HEADER_CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
}

pub fn apply_management_cors_headers(
    resp: &mut Response<RespBody>,
    req_headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    config: &HostConfig,
    declared: &ProxyDeclaration,
    port: u16,
) {
    let allow_origin = single_header_str(req_headers, ORIGIN.as_str())
        .ok()
        .flatten()
        .filter(|_| is_allowed_management_origin(peer, req_headers, config, declared))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("http://localhost:{port}"));
    let headers = resp.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&allow_origin) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(MANAGEMENT_ALLOWED_REQUEST_HEADERS),
    );
    headers.insert(VARY, HeaderValue::from_static(CORS_VARY));
    apply_browser_security_headers(resp);
}

pub fn apply_data_plane_cors(
    resp: &mut Response<RespBody>,
    req_headers: &HeaderMap,
    config: &HostConfig,
    port: u16,
) {
    let origin_allowed = single_header_str(req_headers, ORIGIN.as_str())
        .ok()
        .flatten()
        .filter(|_| is_allowed_request_origin(req_headers, config));
    let allow_origin = origin_allowed
        .map(str::to_owned)
        .unwrap_or_else(|| format!("http://localhost:{port}"));
    let headers = resp.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&allow_origin) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(STATIC_ALLOWED_REQUEST_HEADERS),
    );
    headers.insert(VARY, HeaderValue::from_static(CORS_VARY));
    apply_browser_security_headers(resp);
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use hyper::HeaderMap;
    use hyper::header::{HOST, ORIGIN};
    use serde_json::json;

    use super::{
        dashboard_proxy_origin, is_allowed_management_origin, is_pairing_transport_permitted,
        management_request_origin,
    };
    use crate::config::{HostConfig, HubConfig};
    use crate::peer_scope::{ProxyDeclaration, RequestIngress, RequestPeerSnapshot};

    #[test]
    fn trusted_proxy_origin_requires_matching_peer_and_https_proto() {
        let cfg = HostConfig {
            hostname: "0.0.0.0".to_owned(),
            dashboard_trusted_proxy: Some(json!({
                "origin": "https://dash.example.com",
                "proxyAddresses": ["10.0.0.2"],
                "trustHeaders": ["x-forwarded-host", "x-forwarded-proto"],
            })),
            ..HostConfig::default()
        };
        let declared = ProxyDeclaration::from_config(cfg.dashboard_trusted_proxy.as_ref());
        let mut headers = HeaderMap::new();
        headers.insert(HOST, "127.0.0.1:10100".parse().unwrap());
        headers.insert("x-forwarded-host", "dash.example.com".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert(ORIGIN, "https://dash.example.com".parse().unwrap());

        let good_peer = RequestPeerSnapshot {
            local: false,
            peer_ip: Some("10.0.0.2".parse::<IpAddr>().unwrap()),
            ingress: RequestIngress::Public,
        };
        assert_eq!(
            dashboard_proxy_origin(&good_peer, &headers, &cfg, &declared).as_deref(),
            Some("https://dash.example.com")
        );
        assert!(is_allowed_management_origin(
            &good_peer, &headers, &cfg, &declared
        ));

        let wrong_peer = RequestPeerSnapshot {
            local: false,
            peer_ip: Some("10.0.0.99".parse::<IpAddr>().unwrap()),
            ingress: RequestIngress::Public,
        };
        assert_eq!(
            dashboard_proxy_origin(&wrong_peer, &headers, &cfg, &declared),
            None
        );
        assert!(!is_allowed_management_origin(
            &wrong_peer,
            &headers,
            &cfg,
            &declared
        ));

        headers.insert("x-forwarded-proto", "http".parse().unwrap());
        assert_eq!(
            dashboard_proxy_origin(&good_peer, &headers, &cfg, &declared),
            None
        );
    }

    #[test]
    fn hub_management_origin_binds_to_public_https_origin() {
        let cfg = HostConfig {
            hostname: "0.0.0.0".to_owned(),
            runtime_role: Some("hub".to_owned()),
            hub: Some(HubConfig {
                management_public_origin: Some("https://hub.example.test".to_owned()),
            }),
            ..HostConfig::default()
        };
        let declared = ProxyDeclaration::None;
        let peer = RequestPeerSnapshot {
            local: false,
            peer_ip: Some("127.0.0.1".parse().unwrap()),
            ingress: RequestIngress::HubManagement,
        };
        let mut headers = HeaderMap::new();
        headers.insert(HOST, "hub.example.test".parse().unwrap());
        headers.insert(ORIGIN, "https://hub.example.test".parse().unwrap());
        assert_eq!(
            management_request_origin(&peer, &headers, &cfg, &declared).as_deref(),
            Some("https://hub.example.test")
        );
        assert!(is_allowed_management_origin(
            &peer, &headers, &cfg, &declared
        ));

        headers.insert(ORIGIN, "https://evil.example".parse().unwrap());
        assert!(!is_allowed_management_origin(
            &peer, &headers, &cfg, &declared
        ));
    }

    #[test]
    fn pairing_transport_allows_only_https_or_loopback_http() {
        assert!(is_pairing_transport_permitted("https://hub.example.test"));
        assert!(is_pairing_transport_permitted("http://127.0.0.1:10100"));
        assert!(is_pairing_transport_permitted("http://localhost:10100"));
        assert!(is_pairing_transport_permitted("http://[::1]:10100"));
        assert!(!is_pairing_transport_permitted("http://hub.example.test"));
        assert!(!is_pairing_transport_permitted("http://192.168.1.5:10100"));
    }
}

//! Peer scope and anti-spoofing checks (`src/lib/request-peer-scope.ts`,
//! `src/lib/desktop-gui-origin.ts`, `src/server/index/serve-contract.ts`).
//!
//! Kernel peer identity (`RequestPeerSnapshot.peer_ip`) is captured once from
//! `TcpListener::accept()` and can never be promoted to loopback by any HTTP header.

use std::net::IpAddr;

use hyper::HeaderMap;

use crate::auth::origin::is_loopback_hostname;
use crate::config::HostConfig;
use crate::peer_scope::{
    ProxyDeclaration, RequestIngress, RequestPeerSnapshot, canonical_http_origin,
    has_desktop_forwarding_headers, has_forwarding_headers, is_exact_loopback,
};

pub fn is_wildcard_hostname(hostname: &str) -> bool {
    let trimmed = hostname.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    matches!(unbracketed, "0.0.0.0" | "::" | "::0" | "0:0:0:0:0:0:0:0")
}

pub fn runtime_role(config: &HostConfig) -> &str {
    config.runtime_role.as_deref().unwrap_or("standalone")
}

pub fn is_wildcard_standalone(config: &HostConfig) -> bool {
    runtime_role(config) == "standalone" && is_wildcard_hostname(&config.hostname)
}

fn format_http_origin(host: &str, port: u16) -> String {
    if port == 80 {
        format!("http://{host}")
    } else {
        format!("http://{host}:{port}")
    }
}

/// `standaloneGuiPairingOrigin` (`src/lib/gui-pair-capability.ts`).
pub fn standalone_gui_pairing_origin(config: &HostConfig, effective_port: u16) -> Option<String> {
    if runtime_role(config) != "standalone" || effective_port == 0 {
        return None;
    }
    let host = config.hostname.trim();
    let authority_host = match host {
        "127.0.0.1" => "127.0.0.1",
        "::1" | "[::1]" => "[::1]",
        _ => return None,
    };
    Some(format_http_origin(authority_host, effective_port))
}

/// `standaloneGuiPairingOriginFor` (`src/lib/gui-pair-capability.ts`).
pub fn standalone_gui_pairing_origin_for(
    config: &HostConfig,
    effective_port: u16,
    requested: Option<&str>,
) -> Option<String> {
    let requested = requested?;
    if effective_port == 0 {
        return None;
    }
    if !is_wildcard_standalone(config) {
        let single = standalone_gui_pairing_origin(config, effective_port)?;
        return (single == requested).then_some(single);
    }
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .map(|h| format_http_origin(h, effective_port))
        .find(|candidate| candidate == requested)
}

/// `desktopGuiBinding` (`src/lib/desktop-gui-origin.ts`).
pub fn desktop_gui_binding(config: &HostConfig, effective_port: u16) -> String {
    serde_json::json!([runtime_role(config), config.hostname, effective_port]).to_string()
}

/// `desktopGuiOrigin` (`src/lib/desktop-gui-origin.ts`).
pub fn desktop_gui_origin(config: &HostConfig, effective_port: u16, value: &str) -> Option<String> {
    if runtime_role(config) != "standalone" || effective_port == 0 {
        return None;
    }
    let bind = config.hostname.trim();
    if bind != "127.0.0.1" && bind != "::1" {
        return None;
    }
    if canonical_http_origin(value).as_deref() != Some(value) {
        return None;
    }
    let expected_literal =
        format_http_origin(if bind == "::1" { "[::1]" } else { bind }, effective_port);
    let expected_localhost = format_http_origin("localhost", effective_port);
    if value == expected_literal || value == expected_localhost {
        Some(value.to_owned())
    } else {
        None
    }
}

/// True iff the kernel-observed TCP peer is exact loopback (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`).
/// HTTP headers can never satisfy this check.
pub fn peer_is_exact_loopback(peer: &RequestPeerSnapshot) -> bool {
    peer.peer_ip.is_some_and(is_exact_loopback)
}

/// `standalonePairingPeerAllowed` (`src/server/gui-session.ts`).
pub fn standalone_pairing_peer_allowed(config: &HostConfig, peer: &RequestPeerSnapshot) -> bool {
    if !is_wildcard_standalone(config) {
        return true;
    }
    peer.local && peer_is_exact_loopback(peer)
}

/// `trustedLoopbackForIngress` (`src/server/index/serve-contract.ts`).
pub fn trusted_loopback_for_ingress(
    peer: &RequestPeerSnapshot,
    bind_hostname: &str,
    declared: &ProxyDeclaration,
    headers: &HeaderMap,
) -> bool {
    if matches!(
        peer.ingress,
        RequestIngress::UnauthenticatedLoopback | RequestIngress::LocalControl
    ) {
        return true;
    }
    if peer.ingress != RequestIngress::Public {
        return false;
    }
    if is_loopback_hostname(bind_hostname) {
        return peer_is_exact_loopback(peer) && !has_forwarding_headers(headers);
    }
    let Some(peer_ip) = peer.peer_ip else {
        return false;
    };
    let bind_is_127 = bind_hostname
        .parse::<IpAddr>()
        .is_ok_and(|ip| matches!(ip, IpAddr::V4(v4) if v4.octets()[0] == 127));
    if !bind_is_127 {
        return false;
    }
    let peer_is_127 = matches!(peer_ip, IpAddr::V4(v4) if v4.octets()[0] == 127);
    let declared_peer = match declared {
        ProxyDeclaration::None => false,
        ProxyDeclaration::Declared(proxy) => proxy.addresses.contains(&peer_ip),
        ProxyDeclaration::Invalid => true,
    };
    peer_is_127
        && !declared_peer
        && !has_forwarding_headers(headers)
        && !has_desktop_forwarding_headers(headers)
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use hyper::HeaderMap;

    use super::{peer_is_exact_loopback, standalone_pairing_peer_allowed};
    use crate::config::HostConfig;
    use crate::peer_scope::{ProxyDeclaration, RequestIngress, RequestPeerSnapshot};

    #[test]
    fn remote_peer_cannot_spoof_loopback_via_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "127.0.0.1".parse().unwrap());
        headers.insert("x-real-ip", "127.0.0.1".parse().unwrap());
        headers.insert("host", "127.0.0.1:10100".parse().unwrap());
        let remote: IpAddr = "203.0.113.42".parse().unwrap();
        let snap = RequestPeerSnapshot::from_peer(
            Some(remote),
            RequestIngress::Public,
            &ProxyDeclaration::None,
            &headers,
        );
        assert!(!snap.local);
        assert!(!peer_is_exact_loopback(&snap));

        let cfg = HostConfig {
            hostname: "0.0.0.0".to_owned(),
            ..HostConfig::default()
        };
        assert!(!standalone_pairing_peer_allowed(&cfg, &snap));
    }

    #[test]
    fn forwarding_headers_demote_loopback_peer_to_non_local() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "127.0.0.1".parse().unwrap());
        let loopback: IpAddr = "127.0.0.1".parse().unwrap();
        let snap = RequestPeerSnapshot::from_peer(
            Some(loopback),
            RequestIngress::Public,
            &ProxyDeclaration::None,
            &headers,
        );
        assert!(!snap.local);
        assert!(peer_is_exact_loopback(&snap));
        let cfg = HostConfig {
            hostname: "0.0.0.0".to_owned(),
            ..HostConfig::default()
        };
        assert!(!standalone_pairing_peer_allowed(&cfg, &snap));
    }
}

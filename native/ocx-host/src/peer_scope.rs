//! Request peer classification and `dashboardTrustedProxy`, matching
//! `src/lib/request-peer-scope.ts` and `src/config/dashboard-trusted-proxy.ts`.
//!
//! A request is local only when the kernel-observed peer is exactly loopback, no
//! reverse-proxy forwarding header is present, and the peer is not a declared
//! dashboard proxy. A same-machine proxy reaches the listener from loopback, so a
//! declared `proxyAddresses: ["127.0.0.1"]` makes every such request remote. That
//! keeps a relayed client from passing local-only policy (`agy_acp_local_only`).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use hyper::HeaderMap;
use serde_json::Value;

pub const MAX_DASHBOARD_PROXY_ADDRESSES: usize = 16;
const TRUSTABLE_HEADERS: [&str; 2] = ["x-forwarded-host", "x-forwarded-proto"];
/// `FORWARDING_HEADERS` in `request-peer-scope.ts`.
const FORWARDING_HEADERS: [&str; 14] = [
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-port",
    "x-real-ip",
    "x-client-ip",
    "true-client-ip",
    "cf-connecting-ip",
    "fastly-client-ip",
    "x-original-forwarded-for",
    "tailscale-user-login",
    "tailscale-user-name",
    "via",
];

/// Parsed `dashboardTrustedProxy`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashboardTrustedProxy {
    /// Canonical `https://host[:port]` origin.
    pub origin: String,
    /// Canonical `host[:port]` authority (without default `:443`).
    pub host: String,
    /// Normalized proxy peer addresses.
    pub addresses: Vec<IpAddr>,
    pub trust_headers: Vec<&'static str>,
}

/// What the configuration declares. A malformed declaration fails closed: every
/// peer is treated as remote (TypeScript drops it at load; this host also refuses
/// to start with one, see `HostConfig::validate`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyDeclaration {
    None,
    Declared(DashboardTrustedProxy),
    Invalid,
}

impl ProxyDeclaration {
    pub fn from_config(value: Option<&Value>) -> Self {
        match value {
            None => Self::None,
            Some(raw) => parse_dashboard_trusted_proxy(raw).map_or(Self::Invalid, Self::Declared),
        }
    }
}

/// Which listener accepted the request (`src/server/index/serve-contract.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RequestIngress {
    #[default]
    Public,
    UnauthenticatedLoopback,
    HubManagement,
    LocalControl,
}

/// Fixed per-request peer fact, stored in the request's extensions by the listener.
/// `peer_ip` comes exclusively from the kernel socket address, never from HTTP headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestPeerSnapshot {
    pub local: bool,
    pub peer_ip: Option<IpAddr>,
    pub ingress: RequestIngress,
}

impl RequestPeerSnapshot {
    pub fn from_peer(
        peer: Option<IpAddr>,
        ingress: RequestIngress,
        declared: &ProxyDeclaration,
        headers: &HeaderMap,
    ) -> Self {
        let local = matches!(
            ingress,
            RequestIngress::Public | RequestIngress::UnauthenticatedLoopback
        ) && is_local_client_on_ingress(peer, ingress, declared, headers);
        Self {
            local,
            peer_ip: peer.map(canonical_ip),
            ingress,
        }
    }
}

/// `normalizeProxyAddress`: an IP literal, with IPv4-mapped IPv6 read as IPv4.
pub fn normalize_proxy_address(value: &str) -> Option<IpAddr> {
    let raw = value.trim();
    let ip: IpAddr = raw.parse().ok()?;
    Some(canonical_ip(ip))
}

pub fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    }
}

/// `parseDashboardTrustedProxy`: the parsed setting, or why it is unusable.
pub fn parse_dashboard_trusted_proxy(value: &Value) -> Result<DashboardTrustedProxy, String> {
    let record = value.as_object().ok_or("must be an object")?;
    if let Some(key) = record
        .keys()
        .find(|k| !matches!(k.as_str(), "origin" | "proxyAddresses" | "trustHeaders"))
    {
        return Err(format!("contains an unsupported field: {key}"));
    }
    let origin = record
        .get("origin")
        .and_then(Value::as_str)
        .ok_or_else(|| "origin must be one exact https origin (no wildcards)".to_owned())
        .and_then(canonical_https_origin)?;
    let addresses = match record.get("proxyAddresses").and_then(Value::as_array) {
        Some(list) if !list.is_empty() && list.len() <= MAX_DASHBOARD_PROXY_ADDRESSES => list,
        _ => {
            return Err(format!(
                "proxyAddresses must list 1 to {MAX_DASHBOARD_PROXY_ADDRESSES} proxy IP addresses"
            ));
        }
    };
    let mut parsed = Vec::with_capacity(addresses.len());
    for entry in addresses {
        let ip = entry.as_str().and_then(normalize_proxy_address).ok_or(
            "proxyAddresses must be exact IP addresses (no ranges, wildcards, or host names)",
        )?;
        if !parsed.contains(&ip) {
            parsed.push(ip);
        }
    }
    let mut trust_headers = Vec::new();
    match record.get("trustHeaders") {
        None => {}
        Some(Value::Array(list)) => {
            for header in list {
                let name = header
                    .as_str()
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                let known = TRUSTABLE_HEADERS.iter().find(|h| **h == name).ok_or(
                    "trustHeaders may contain only x-forwarded-host and x-forwarded-proto",
                )?;
                if !trust_headers.contains(known) {
                    trust_headers.push(*known);
                }
            }
        }
        Some(_) => return Err("trustHeaders must be a list".to_owned()),
    }
    let host = origin
        .strip_prefix("https://")
        .unwrap_or(&origin)
        .to_owned();
    Ok(DashboardTrustedProxy {
        origin,
        host,
        addresses: parsed,
        trust_headers,
    })
}

/// An exact `https://host[:port]` origin with no credentials, path, query, fragment,
/// wildcard or percent-encoding; returned lowercased without the default port.
fn canonical_https_origin(raw: &str) -> Result<String, String> {
    const SHAPE: &str = "origin must be an origin without credentials, path, query, or fragment";
    if raw.contains('*') || raw.contains('%') {
        return Err("origin must be one exact https origin (no wildcards)".to_owned());
    }
    let lower = raw.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .ok_or("origin must use https")?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\') || c.is_whitespace())
    {
        return Err(SHAPE.to_owned());
    }
    let (host, port) = split_host_port(authority).ok_or(SHAPE)?;
    if host.is_empty() {
        return Err(SHAPE.to_owned());
    }
    let host = if host.starts_with('[') {
        host.to_owned()
    } else {
        url_domain_to_ascii(host).ok_or(SHAPE)?
    };
    Ok(match port {
        Some(p) if p != 443 => format!("https://{host}:{p}"),
        _ => format!("https://{host}"),
    })
}

/// The host `new URL` serializes for an unbracketed domain: UTS #46 mapping and
/// Punycode under the URL forbidden-code-point deny list (`https://bücher.example`
/// becomes `xn--bcher-kva.example`). `None` for anything the URL host parser rejects,
/// such as `foo:bar` or `foo^bar`.
fn url_domain_to_ascii(host: &str) -> Option<String> {
    let ascii = idna::domain_to_ascii_cow(host.as_bytes(), idna::AsciiDenyList::URL).ok()?;
    // A host whose last label is a number is an IPv4 address to the URL parser, which
    // serializes it dotted-quad (`１２７。１` -> `127.0.0.1`) or rejects it (`９９９。１`).
    if ends_in_a_number(&ascii) {
        return parse_whatwg_ipv4(&ascii).map(|ip| ip.to_string());
    }
    (!ascii.is_empty() && is_plain_url_host(&ascii)).then(|| ascii.into_owned())
}

/// WHATWG URL "ends in a number checker".
fn ends_in_a_number(host: &str) -> bool {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.last() == Some(&"") {
        if parts.len() == 1 {
            return false;
        }
        parts.pop();
    }
    let last = parts.last().copied().unwrap_or("");
    (!last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()))
        || parse_ipv4_number(last).is_some()
}

/// WHATWG URL "IPv4 number parser": decimal, `0x` hex, or leading-zero octal.
fn parse_ipv4_number(input: &str) -> Option<u64> {
    if input.is_empty() {
        return None;
    }
    let (digits, radix) = if let Some(hex) = input
        .strip_prefix("0x")
        .or_else(|| input.strip_prefix("0X"))
    {
        (hex, 16)
    } else if input.len() > 1 && input.starts_with('0') {
        (&input[1..], 8)
    } else {
        (input, 10)
    };
    if digits.is_empty() {
        return Some(0);
    }
    if !digits.chars().all(|c| c.is_digit(radix)) {
        return None;
    }
    // The syntax is valid, so the only failure left is overflow. That is still a number
    // (out of range, refused by the IPv4 parser), never a domain label. Leading zeros
    // carry no value: `0x` + 30 zeros + `7f000001` is 127.0.0.1 to `new URL`.
    let significant = digits.trim_start_matches('0');
    if significant.is_empty() {
        return Some(0);
    }
    Some(u64::from_str_radix(significant, radix).unwrap_or(u64::MAX))
}

/// WHATWG URL "IPv4 parser".
fn parse_whatwg_ipv4(host: &str) -> Option<std::net::Ipv4Addr> {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.last() == Some(&"") && parts.len() > 1 {
        parts.pop();
    }
    if parts.len() > 4 {
        return None;
    }
    let numbers: Vec<u64> = parts
        .iter()
        .map(|p| parse_ipv4_number(p))
        .collect::<Option<_>>()?;
    let (last, rest) = numbers.split_last()?;
    if rest.iter().any(|n| *n > 255) || *last >= 256u64.pow(5 - numbers.len() as u32) {
        return None;
    }
    let mut ipv4 = *last;
    for (i, n) in rest.iter().enumerate() {
        ipv4 += n * 256u64.pow(3 - i as u32);
    }
    Some(std::net::Ipv4Addr::from(u32::try_from(ipv4).ok()?))
}

/// ASCII with none of the WHATWG forbidden domain code points (`:`, `^`, `|`, `<`,
/// `>`, brackets, controls and the rest); a second guard after IDNA processing.
fn is_plain_url_host(host: &str) -> bool {
    host.bytes().all(|b| {
        b.is_ascii_graphic()
            && !matches!(
                b,
                b'#' | b'%'
                    | b'/'
                    | b':'
                    | b'<'
                    | b'>'
                    | b'?'
                    | b'@'
                    | b'['
                    | b'\\'
                    | b']'
                    | b'^'
                    | b'|'
            )
    })
}

fn split_host_port(authority: &str) -> Option<(&str, Option<u16>)> {
    let (host, port) = if let Some(after) = authority.strip_prefix('[') {
        let end = after.find(']')?;
        let host = &authority[..end + 2];
        host[1..host.len() - 1].parse::<Ipv6Addr>().ok()?;
        (host, &after[end + 1..])
    } else {
        match authority.rfind(':') {
            Some(i) => (&authority[..i], &authority[i..]),
            None => (authority, ""),
        }
    };
    let port = match port.strip_prefix(':') {
        None if port.is_empty() => None,
        Some("") => None,
        Some(digits) if digits.bytes().all(|b| b.is_ascii_digit()) => Some(digits.parse().ok()?),
        _ => return None,
    };
    Some((host, port))
}

/// Canonical `http(s)://host[:port]` origin with no credentials, path, query or fragment.
pub fn canonical_http_origin(raw: &str) -> Option<String> {
    if raw != raw.trim() {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    let (scheme, default_port, rest) = if let Some(r) = lower.strip_prefix("https://") {
        ("https", 443u16, r)
    } else if let Some(r) = lower.strip_prefix("http://") {
        ("http", 80u16, r)
    } else {
        return None;
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\') || c.is_whitespace())
    {
        return None;
    }
    let (host, port) = split_host_port(authority)?;
    if host.is_empty() {
        return None;
    }
    let host = if host.starts_with('[') {
        host.to_owned()
    } else {
        url_domain_to_ascii(host)?
    };
    Some(match port {
        Some(p) if p != default_port => format!("{scheme}://{host}:{p}"),
        _ => format!("{scheme}://{host}"),
    })
}

/// Canonical `https://host[:port]` origin (no credentials, path, query or fragment).
pub fn canonical_https_only_origin(raw: &str) -> Option<String> {
    canonical_http_origin(raw).filter(|origin| origin.starts_with("https://"))
}

/// Canonical browser origin (`src/lib/gui-pair-capability.ts` `canonicalGuiBrowserOrigin`).
/// Accepts `http://`, `https://`, or custom app schemes (`tauri://localhost`, etc.)
/// without credentials, path (beyond optional `/`), query, or fragment.
pub fn canonical_gui_browser_origin(raw: &str) -> Option<String> {
    if raw != raw.trim() || raw.is_empty() {
        return None;
    }
    if raw.starts_with("http://")
        || raw.starts_with("https://")
        || raw.starts_with("HTTP://")
        || raw.starts_with("HTTPS://")
    {
        return canonical_http_origin(raw);
    }
    let sep = raw.find("://")?;
    let scheme = &raw[..sep];
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let rest = &raw[sep + 3..];
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\') || c.is_whitespace())
    {
        return None;
    }
    let (host, port) = split_host_port(authority)?;
    if host.is_empty() {
        return None;
    }
    let host = if host.starts_with('[') {
        host.to_ascii_lowercase()
    } else {
        url_domain_to_ascii(&host.to_ascii_lowercase())?
    };
    let lower_scheme = scheme.to_ascii_lowercase();
    Some(match port {
        Some(p) => format!("{lower_scheme}://{host}:{p}"),
        None => format!("{lower_scheme}://{host}"),
    })
}

/// Parse an authority host (`host[:port]`) as `new URL("https://" + value).host`.
pub fn forwarded_authority_host(value: &str) -> Option<String> {
    let origin = canonical_https_only_origin(&format!("https://{value}"))?;
    Some(
        origin
            .strip_prefix("https://")
            .unwrap_or(&origin)
            .to_owned(),
    )
}

pub fn is_exact_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
        IpAddr::V6(v6) => {
            v6 == Ipv6Addr::LOCALHOST || v6.to_ipv4_mapped() == Some(Ipv4Addr::LOCALHOST)
        }
    }
}

pub fn has_forwarding_headers(headers: &HeaderMap) -> bool {
    FORWARDING_HEADERS
        .iter()
        .any(|name| headers.contains_key(*name))
}

pub fn has_desktop_forwarding_headers(headers: &HeaderMap) -> bool {
    headers.keys().any(|name| {
        let s = name.as_str();
        s == "forwarded"
            || s == "x-real-ip"
            || s.starts_with("x-forwarded-")
            || s.starts_with("tailscale-")
    })
}

pub fn is_local_client_on_ingress(
    peer: Option<IpAddr>,
    ingress: RequestIngress,
    declared: &ProxyDeclaration,
    headers: &HeaderMap,
) -> bool {
    let Some(peer) = peer else {
        return false;
    };
    let relayed = has_forwarding_headers(headers);
    let declared_peer = ingress == RequestIngress::Public
        && match declared {
            ProxyDeclaration::None => false,
            ProxyDeclaration::Declared(proxy) => proxy.addresses.contains(&canonical_ip(peer)),
            ProxyDeclaration::Invalid => true,
        };
    is_exact_loopback(peer) && !relayed && !declared_peer
}

/// `classifyRequestPeer` for this host's single local listener.
pub fn is_local_client(
    peer: Option<IpAddr>,
    declared: &ProxyDeclaration,
    headers: &HeaderMap,
) -> bool {
    is_local_client_on_ingress(peer, RequestIngress::Public, declared, headers)
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use hyper::HeaderMap;
    use serde_json::json;

    use super::{ProxyDeclaration, is_local_client, parse_dashboard_trusted_proxy};

    fn ip(s: &str) -> Option<IpAddr> {
        Some(s.parse().unwrap())
    }

    #[test]
    fn declared_loopback_proxy_makes_loopback_peers_remote() {
        let empty = HeaderMap::new();
        let none = ProxyDeclaration::None;
        assert!(is_local_client(ip("127.0.0.1"), &none, &empty));
        assert!(is_local_client(ip("::1"), &none, &empty));
        assert!(is_local_client(ip("::ffff:127.0.0.1"), &none, &empty));
        assert!(!is_local_client(ip("127.0.0.2"), &none, &empty));
        assert!(!is_local_client(ip("192.168.1.5"), &none, &empty));
        assert!(!is_local_client(None, &none, &empty));

        let declared = ProxyDeclaration::from_config(Some(&json!({
            "origin": "https://dash.example.com",
            "proxyAddresses": ["127.0.0.1"],
        })));
        assert!(matches!(declared, ProxyDeclaration::Declared(_)));
        assert!(!is_local_client(ip("127.0.0.1"), &declared, &empty));
        assert!(!is_local_client(ip("::ffff:127.0.0.1"), &declared, &empty));
        // A loopback peer that is not the declared proxy is still local.
        assert!(is_local_client(ip("::1"), &declared, &empty));

        // A malformed declaration declares every peer a proxy (fail closed).
        let invalid = ProxyDeclaration::from_config(Some(&json!({ "origin": "http://x" })));
        assert_eq!(invalid, ProxyDeclaration::Invalid);
        assert!(!is_local_client(ip("127.0.0.1"), &invalid, &empty));
    }

    #[test]
    fn forwarding_headers_make_a_loopback_peer_remote() {
        for name in [
            "x-forwarded-for",
            "forwarded",
            "via",
            "cf-connecting-ip",
            "tailscale-user-login",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(name, "1.2.3.4".parse().unwrap());
            assert!(
                !is_local_client(ip("127.0.0.1"), &ProxyDeclaration::None, &headers),
                "{name}"
            );
        }
    }

    #[test]
    fn numeric_origin_hosts_follow_the_whatwg_ipv4_parser() {
        // Expected values from `new URL(origin).origin` (Bun/Node WHATWG URL).
        let zero_padded = format!("https://0x{}7f000001", "0".repeat(30));
        let long_hex = format!("https://0x{}", "f".repeat(40));
        let cases: [(&str, Option<&str>); 22] = [
            ("https://１２７。１", Some("https://127.0.0.1")),
            ("https://９９９。１", None),
            ("https://0x7f.1", Some("https://127.0.0.1")),
            ("https://127.1", Some("https://127.0.0.1")),
            ("https://0177.0.0.1", Some("https://127.0.0.1")),
            ("https://1.2.3.4.5", None),
            ("https://1.2.3.4.", Some("https://1.2.3.4")),
            ("https://4294967295", Some("https://255.255.255.255")),
            ("https://4294967296", None),
            ("https://0x", Some("https://0.0.0.0")),
            ("https://a.0x1", None),
            ("https://1.0x", Some("https://1.0.0.0")),
            (
                "https://bücher.example",
                Some("https://xn--bcher-kva.example"),
            ),
            ("https://example.123", None),
            ("https://08.1", None),
            ("https://1..2", None),
            ("https://0x100.1", None),
            // Valid hex digits that overflow u64 are an out-of-range number, not a domain.
            ("https://0xfffffffffffffffff", None),
            ("https://1.0xfffffffffffffffff", None),
            (long_hex.as_str(), None),
            (zero_padded.as_str(), Some("https://127.0.0.1")),
            ("https://0xffffffff", Some("https://255.255.255.255")),
        ];
        for (origin, expected) in cases {
            let parsed = parse_dashboard_trusted_proxy(&json!({
                "origin": origin,
                "proxyAddresses": ["127.0.0.1"],
            }));
            assert_eq!(
                parsed.ok().map(|p| p.origin),
                expected.map(str::to_owned),
                "{origin}"
            );
        }
    }

    #[test]
    fn parses_like_the_typescript_schema() {
        let ok = parse_dashboard_trusted_proxy(&json!({
            "origin": "HTTPS://Dash.Example.com:443/",
            "proxyAddresses": ["::ffff:10.0.0.1", " 10.0.0.1 ", "::1"],
            "trustHeaders": ["X-Forwarded-Host"],
        }))
        .unwrap();
        assert_eq!(ok.origin, "https://dash.example.com");
        assert_eq!(
            ok.addresses,
            vec![
                "10.0.0.1".parse::<IpAddr>().unwrap(),
                "::1".parse().unwrap()
            ]
        );
        assert_eq!(ok.trust_headers, vec!["x-forwarded-host"]);
        for bad in [
            json!([]),
            json!({ "origin": "https://a.example", "proxyAddresses": ["10.0.0.1"], "extra": 1 }),
            json!({ "origin": "http://a.example", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://*.example", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://%2A.example", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://u:p@a.example", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://a.example/path", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://a.example?q", "proxyAddresses": ["10.0.0.1"] }),
            json!({ "origin": "https://a.example", "proxyAddresses": [] }),
            json!({ "origin": "https://a.example", "proxyAddresses": ["10.0.0.0/8"] }),
            json!({ "origin": "https://a.example", "proxyAddresses": ["proxy.local"] }),
            json!({ "origin": "https://a.example", "proxyAddresses": vec!["10.0.0.1"; 17] }),
            json!({ "origin": "https://a.example", "proxyAddresses": ["10.0.0.1"], "trustHeaders": ["x-real-ip"] }),
            json!({ "origin": "https://a.example", "proxyAddresses": ["10.0.0.1"], "trustHeaders": "x-forwarded-host" }),
        ] {
            assert!(parse_dashboard_trusted_proxy(&bad).is_err(), "{bad}");
        }
    }
}

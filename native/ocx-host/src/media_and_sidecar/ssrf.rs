//! SSRF destination policy and DNS-pinned public HTTPS validation (P14-45).
//!
//! Mirrors `src/lib/destination-policy.ts` and `tests/images/artifacts-ssrf.test.ts`.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const BLOCKED_METADATA_HOSTS: &[&str] = &[
    "instance-data.ec2.internal",
    "metadata.azure.internal",
    "metadata.google.internal",
];
const NAT64_WELL_KNOWN_PREFIX: [u16; 6] = [0x0064, 0xff9b, 0, 0, 0, 0];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DestinationKind {
    Public,
    Hostname,
    Localhost,
    Loopback,
    Private,
    LinkLocal,
    Unspecified,
    Metadata,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DestinationAssessment {
    pub kind: DestinationKind,
    pub detail: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedAddress {
    pub address: IpAddr,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPublicDestination {
    pub hostname: String,
    pub addresses: Vec<PinnedAddress>,
    pub private_network: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
    pub scheme: String,
    pub host: String,
    pub has_credentials: bool,
}

pub fn parse_url_basic(raw: &str) -> Option<ParsedUrl> {
    let trimmed = raw.trim();
    let (scheme_raw, rest) = trimmed.split_once("://")?;
    if scheme_raw.is_empty()
        || !scheme_raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        || !scheme_raw.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    let authority_end = rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return None;
    }
    let (has_credentials, host_port) = match authority.rsplit_once('@') {
        Some((userinfo, hp)) => (!userinfo.is_empty(), hp),
        None => (false, authority),
    };
    let host_raw = if host_port.starts_with('[') {
        let end = host_port.find(']')?;
        let after = &host_port[end + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty()
                || !port_str.bytes().all(|b| b.is_ascii_digit())
                || port_str.parse::<u16>().is_err()
            {
                return None;
            }
        }
        &host_port[..=end]
    } else {
        match host_port.rsplit_once(':') {
            Some((h, p))
                if !p.is_empty()
                    && p.bytes().all(|b| b.is_ascii_digit())
                    && p.parse::<u16>().is_ok() =>
            {
                h
            }
            Some((_, _)) => return None,
            None => host_port,
        }
    };
    if host_raw.is_empty() || host_raw.chars().any(char::is_whitespace) {
        return None;
    }
    Some(ParsedUrl {
        scheme: scheme_raw.to_ascii_lowercase(),
        host: host_raw.to_string(),
        has_credentials,
    })
}

fn normalize_hostname(host: &str) -> String {
    let lower = host.trim().to_ascii_lowercase();
    let no_dot = lower.trim_end_matches('.');
    no_dot
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(no_dot)
        .to_string()
}

fn parse_whatwg_ipv4_number(part: &str) -> Option<u64> {
    if part.is_empty() || part.starts_with(['+', '-']) {
        return None;
    }
    let (radix, digits) =
        if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
            if hex.starts_with(['+', '-']) {
                return None;
            }
            (16, if hex.is_empty() { "0" } else { hex })
        } else if part.len() >= 2 && part.starts_with('0') {
            let oct = &part[1..];
            if oct.starts_with(['+', '-']) {
                return None;
            }
            (8, oct)
        } else {
            (10, part)
        };
    u64::from_str_radix(digits, radix).ok()
}

/// WHATWG URL IPv4 parser: expands shorthand (`127.1`), hex (`0x7f.0.0.1`), octal, and decimal (`2130706433`).
fn parse_whatwg_ipv4(host: &str) -> Option<Ipv4Addr> {
    if host.is_empty() {
        return None;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    let mut nums = Vec::with_capacity(parts.len());
    for part in &parts {
        nums.push(parse_whatwg_ipv4_number(part)?);
    }
    let last = *nums.last()?;
    let limit = 1u64 << (8 * (5 - nums.len()));
    if last >= limit {
        return None;
    }
    for &n in &nums[..nums.len() - 1] {
        if n > 255 {
            return None;
        }
    }
    let mut value = last;
    for (idx, &n) in nums[..nums.len() - 1].iter().enumerate() {
        value += n << (8 * (3 - idx));
    }
    u32::try_from(value).ok().map(Ipv4Addr::from)
}

pub fn classify_ipv4(ip: Ipv4Addr) -> DestinationAssessment {
    let [a, b, c, d] = ip.octets();
    if (a == 100 && b == 100 && c == 100 && d == 200)
        || (a == 169 && b == 254 && c == 169 && d == 254)
        || (a == 169 && b == 254 && c == 170 && d == 2)
    {
        return DestinationAssessment {
            kind: DestinationKind::Metadata,
            detail: "blocked metadata endpoint",
        };
    }
    if a == 127 {
        return DestinationAssessment {
            kind: DestinationKind::Loopback,
            detail: "loopback address",
        };
    }
    if a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
    {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "private-network address",
        };
    }
    if a == 169 && b == 254 {
        return DestinationAssessment {
            kind: DestinationKind::LinkLocal,
            detail: "link-local address",
        };
    }
    if a == 0 {
        return DestinationAssessment {
            kind: DestinationKind::Unspecified,
            detail: "unspecified address",
        };
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "reserved address",
        };
    }
    if a == 198 && (b == 18 || b == 19) {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "benchmark address",
        };
    }
    if (a == 198 && b == 51 && c == 100) || (a == 203 && b == 0 && c == 113) {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "documentation address",
        };
    }
    if a >= 224 {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "multicast/reserved address",
        };
    }
    DestinationAssessment {
        kind: DestinationKind::Public,
        detail: "public IP",
    }
}

pub fn classify_ipv6(ip: Ipv6Addr) -> DestinationAssessment {
    let segs = ip.segments();
    if segs == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
        return DestinationAssessment {
            kind: DestinationKind::Metadata,
            detail: "blocked metadata endpoint",
        };
    }
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return classify_ipv4(mapped);
    }
    if segs[..6] == NAT64_WELL_KNOWN_PREFIX {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return classify_ipv4(embedded);
    }
    if ip.is_loopback() {
        return DestinationAssessment {
            kind: DestinationKind::Loopback,
            detail: "loopback address",
        };
    }
    if ip.is_unspecified() {
        return DestinationAssessment {
            kind: DestinationKind::Unspecified,
            detail: "unspecified address",
        };
    }
    let first = segs[0];
    if first >= 0xff00 {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "multicast address",
        };
    }
    if (0xfe80..=0xfebf).contains(&first) {
        return DestinationAssessment {
            kind: DestinationKind::LinkLocal,
            detail: "link-local address",
        };
    }
    if (0xfec0..=0xfeff).contains(&first) {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "site-local address",
        };
    }
    if (0xfc00..=0xfdff).contains(&first) {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "private-network address",
        };
    }
    if first == 0x2001 && segs[1] == 0x0db8 {
        return DestinationAssessment {
            kind: DestinationKind::Private,
            detail: "documentation address",
        };
    }
    if (0x2000..=0x3fff).contains(&first) {
        return DestinationAssessment {
            kind: DestinationKind::Public,
            detail: "public IP",
        };
    }
    DestinationAssessment {
        kind: DestinationKind::Private,
        detail: "non-global address",
    }
}

pub fn classify_ip(ip: IpAddr) -> DestinationAssessment {
    match ip {
        IpAddr::V4(v4) => classify_ipv4(v4),
        IpAddr::V6(v6) => classify_ipv6(v6),
    }
}

pub fn assess_url_destination(url: &str) -> Option<DestinationAssessment> {
    let parsed = parse_url_basic(url)?;
    let hostname = normalize_hostname(&parsed.host);
    if hostname.is_empty() {
        return None;
    }
    if BLOCKED_METADATA_HOSTS.contains(&hostname.as_str()) {
        return Some(DestinationAssessment {
            kind: DestinationKind::Metadata,
            detail: "blocked metadata endpoint",
        });
    }
    if hostname == "localhost" || hostname.ends_with(".localhost") {
        return Some(DestinationAssessment {
            kind: DestinationKind::Localhost,
            detail: "localhost destination",
        });
    }
    if let Ok(v6) = hostname.parse::<Ipv6Addr>() {
        return Some(classify_ipv6(v6));
    }
    if let Some(v4) = parse_whatwg_ipv4(&hostname) {
        return Some(classify_ipv4(v4));
    }
    Some(DestinationAssessment {
        kind: DestinationKind::Hostname,
        detail: "hostname destination",
    })
}

pub trait DnsResolver: Send + Sync {
    fn resolve(&self, hostname: &str) -> Result<Vec<IpAddr>, String>;
}

pub fn resolve_public_addresses(
    url: &str,
    context: &str,
    allow_private_network: bool,
    resolver: &dyn DnsResolver,
) -> Result<ResolvedPublicDestination, String> {
    let parsed = parse_url_basic(url).ok_or_else(|| format!("{context} URL is not valid"))?;
    let hostname = normalize_hostname(&parsed.host);
    if hostname.is_empty() {
        return Err(format!("{context} URL has no hostname"));
    }
    let assessment =
        assess_url_destination(url).ok_or_else(|| format!("{context} URL is not valid"))?;
    let mut private_network = false;
    if !matches!(
        assessment.kind,
        DestinationKind::Public | DestinationKind::Hostname
    ) {
        let allowed_private = allow_private_network
            && matches!(
                assessment.kind,
                DestinationKind::Localhost | DestinationKind::Loopback | DestinationKind::Private
            );
        if !allowed_private {
            return Err(format!("{context} URL targets {}", assessment.detail));
        }
        private_network = true;
    }
    if let Ok(v6) = hostname.parse::<Ipv6Addr>() {
        return Ok(ResolvedPublicDestination {
            hostname,
            addresses: vec![PinnedAddress {
                address: IpAddr::V6(v6),
            }],
            private_network,
        });
    }
    if let Some(v4) = parse_whatwg_ipv4(&hostname) {
        return Ok(ResolvedPublicDestination {
            hostname,
            addresses: vec![PinnedAddress {
                address: IpAddr::V4(v4),
            }],
            private_network,
        });
    }
    let resolved = resolver
        .resolve(&hostname)
        .map_err(|_| format!("{context} URL hostname {hostname} could not be resolved"))?;
    if resolved.is_empty() {
        return Err(format!(
            "{context} URL hostname {hostname} could not be resolved"
        ));
    }
    let mut validated = Vec::with_capacity(resolved.len());
    for ip in resolved {
        let a = classify_ip(ip);
        if a.kind != DestinationKind::Public {
            let allowed_private = allow_private_network
                && matches!(a.kind, DestinationKind::Loopback | DestinationKind::Private);
            if !allowed_private {
                return Err(format!(
                    "{context} URL hostname {hostname} resolves to {} ({ip})",
                    a.detail
                ));
            }
            private_network = true;
        }
        validated.push(PinnedAddress { address: ip });
    }
    Ok(ResolvedPublicDestination {
        hostname,
        addresses: validated,
        private_network,
    })
}

pub fn pick_pinned_address(addresses: &[PinnedAddress]) -> Option<PinnedAddress> {
    addresses
        .iter()
        .find(|a| a.address.is_ipv4())
        .or_else(|| addresses.first())
        .cloned()
}

pub fn validate_public_https_download(
    url: &str,
    context: &str,
    resolver: &dyn DnsResolver,
) -> Result<PinnedAddress, String> {
    let parsed = parse_url_basic(url).ok_or_else(|| format!("{context} URL is not valid"))?;
    if parsed.scheme != "https" {
        return Err(format!(
            "{context} URL must use HTTPS, got {}:",
            parsed.scheme
        ));
    }
    let resolved = resolve_public_addresses(url, context, false, resolver)?;
    pick_pinned_address(&resolved.addresses)
        .ok_or_else(|| format!("{context} URL resolved no usable addresses"))
}

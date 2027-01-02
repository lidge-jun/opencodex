//! UTS #46 IDNA host normalization, WHATWG IPv4 parsing, and endpoint host pinning.

use std::net::{IpAddr, Ipv4Addr};

use hyper::header::HeaderValue;

use crate::security::is_restricted_hostname;

use super::transport::{HostPinPolicy, TransportError, ValidatedEndpoint};

/// Validate scheme, userinfo, fragment, UTS #46 IDNA ASCII host, port, and pin policy.
/// Rejects lookalike hosts, homographs, fullwidth/hex/octal IPv4 aliases, and non-HTTPS.
pub fn validate_pinned_url(
    raw_url: &str,
    policy: &HostPinPolicy,
) -> Result<ValidatedEndpoint, TransportError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed.contains('#')
        || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(TransportError::HostRejected("malformed URL or fragment"));
    }
    let (https, default_port, rest) = if let Some(rest) = trimmed.strip_prefix("https://") {
        (true, 443u16, rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        (false, 80u16, rest)
    } else {
        return Err(TransportError::HostRejected("unsupported URL scheme"));
    };

    let (authority, raw_path) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('\\')
        || authority.contains('%')
    {
        return Err(TransportError::HostRejected(
            "userinfo or forbidden characters in authority",
        ));
    }

    let (raw_host, explicit_port) = split_authority(authority)?;
    let port = explicit_port.unwrap_or(default_port);

    let normalized_host =
        if let Some(bracketed) = raw_host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            let v6: std::net::Ipv6Addr = bracketed
                .parse()
                .map_err(|_| TransportError::HostRejected("invalid IPv6 literal"))?;
            v6.to_string()
        } else {
            normalize_url_host(raw_host)
                .ok_or(TransportError::HostRejected("invalid or lookalike host"))?
        };

    let path_and_query = if raw_path.is_empty() {
        "/".to_owned()
    } else if raw_path.starts_with('?') {
        format!("/{raw_path}")
    } else {
        raw_path.to_owned()
    };
    if path_and_query.starts_with("//")
        || hyper::Uri::try_from(path_and_query.as_str())
            .map(|u| u.scheme().is_some() || u.authority().is_some())
            .unwrap_or(true)
    {
        return Err(TransportError::HostRejected("invalid request target path"));
    }

    enforce_host_pin_policy(&normalized_host, https, explicit_port, port, policy)?;

    let host_header = if port == default_port {
        if normalized_host.contains(':') {
            format!("[{normalized_host}]")
        } else {
            normalized_host.clone()
        }
    } else if normalized_host.contains(':') {
        format!("[{normalized_host}]:{port}")
    } else {
        format!("{normalized_host}:{port}")
    };
    if HeaderValue::from_str(&host_header).is_err() {
        return Err(TransportError::HostRejected("invalid Host header"));
    }

    Ok(ValidatedEndpoint {
        https,
        host: normalized_host,
        port,
        host_header,
        path_and_query,
    })
}

fn enforce_host_pin_policy(
    host: &str,
    https: bool,
    explicit_port: Option<u16>,
    port: u16,
    policy: &HostPinPolicy,
) -> Result<(), TransportError> {
    match policy {
        HostPinPolicy::ExactHttps(allowed) => {
            if !https {
                return Err(TransportError::HostRejected("HTTPS required"));
            }
            if explicit_port.is_some_and(|p| p != 443) || port != 443 {
                return Err(TransportError::HostRejected("non-default port forbidden"));
            }
            if !allowed.contains(&host) {
                return Err(TransportError::HostRejected("host not in pin allowlist"));
            }
            Ok(())
        }
        HostPinPolicy::ExactHttpsOwned(allowed) => {
            if !https {
                return Err(TransportError::HostRejected("HTTPS required"));
            }
            if explicit_port.is_some_and(|p| p != 443) || port != 443 {
                return Err(TransportError::HostRejected("non-default port forbidden"));
            }
            if !allowed.iter().any(|candidate| candidate == host) {
                return Err(TransportError::HostRejected("host not in pin allowlist"));
            }
            Ok(())
        }
        HostPinPolicy::PublicHttpsOriginOnly => {
            if !https {
                return Err(TransportError::HostRejected("HTTPS required"));
            }
            if explicit_port.is_some_and(|p| p != 443) || port != 443 {
                return Err(TransportError::HostRejected("non-default port forbidden"));
            }
            if is_restricted_hostname(host) || host.parse::<IpAddr>().is_ok() {
                return Err(TransportError::HostRejected(
                    "restricted or IP-literal host forbidden",
                ));
            }
            Ok(())
        }
        HostPinPolicy::LoopbackTestOnly => {
            let is_loopback =
                host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
            if !is_loopback {
                return Err(TransportError::HostRejected(
                    "loopback test policy rejected non-loopback host",
                ));
            }
            Ok(())
        }
    }
}

/// UTS #46 IDNA + WHATWG IPv4 normalization matching `peer_scope.rs`.
pub fn normalize_url_host(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.ends_with('.') {
        return None;
    }
    let ascii = idna::domain_to_ascii_cow(raw.as_bytes(), idna::AsciiDenyList::URL).ok()?;
    if ascii.is_empty() || ascii.ends_with('.') {
        return None;
    }
    if ends_in_number(&ascii) {
        return parse_whatwg_ipv4(&ascii).map(|ip| ip.to_string());
    }
    is_plain_url_host(&ascii).then(|| ascii.to_ascii_lowercase())
}

fn split_authority(authority: &str) -> Result<(&str, Option<u16>), TransportError> {
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest
            .find(']')
            .ok_or(TransportError::HostRejected("unterminated IPv6 bracket"))?;
        let host = &authority[..end + 2];
        let after = &rest[end + 1..];
        let port = parse_optional_port(after)?;
        return Ok((host, port));
    }
    match authority.rfind(':') {
        Some(idx) => Ok((&authority[..idx], parse_optional_port(&authority[idx..])?)),
        None => Ok((authority, None)),
    }
}

fn parse_optional_port(suffix: &str) -> Result<Option<u16>, TransportError> {
    if suffix.is_empty() {
        return Ok(None);
    }
    let digits = suffix
        .strip_prefix(':')
        .ok_or(TransportError::HostRejected("malformed port separator"))?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(TransportError::HostRejected("invalid port number"));
    }
    let port = digits
        .parse::<u16>()
        .map_err(|_| TransportError::HostRejected("port out of range"))?;
    if port == 0 {
        return Err(TransportError::HostRejected("port zero forbidden"));
    }
    Ok(Some(port))
}

fn ends_in_number(host: &str) -> bool {
    let last = host.rsplit('.').next().unwrap_or("");
    (!last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()))
        || parse_ipv4_number(last).is_some()
}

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
    let significant = digits.trim_start_matches('0');
    if significant.is_empty() {
        return Some(0);
    }
    Some(u64::from_str_radix(significant, radix).unwrap_or(u64::MAX))
}

fn parse_whatwg_ipv4(host: &str) -> Option<Ipv4Addr> {
    let parts: Vec<&str> = host.split('.').collect();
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
    Some(Ipv4Addr::from(u32::try_from(ipv4).ok()?))
}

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

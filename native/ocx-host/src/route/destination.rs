use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::route::{
    CODEX_FORWARD_BASE_URL, RefusalReason, RegistryCatalog, RouteProviderConfig, RouteRefusal,
    has_brace_template, provider_matches_registry_transport_with_static_guards, split_http_scheme,
};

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
    InvalidHost,
}

pub struct EffectiveProviderFields {
    pub adapter: String,
    pub base_url: String,
    pub auth_mode: Option<String>,
    pub google_mode: Option<String>,
    pub key_optional: bool,
}

pub fn normalized_strict_base_url(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let (scheme, rest) = split_http_scheme(trimmed)?;
    let (authority, path_and_more) = match rest.find(['/', '\\', '?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.contains('@')
        || path_and_more.contains('\\')
        || path_and_more.contains('?')
        || path_and_more.contains('#')
    {
        return None;
    }
    let host = extract_lower_authority(scheme, authority)?;
    let path = path_and_more.trim_end_matches('/');
    Some(format!("{scheme}://{host}{path}"))
}

fn extract_lower_authority(scheme: &str, authority: &str) -> Option<String> {
    if authority.is_empty() {
        return None;
    }
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']')?;
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let p = after.strip_prefix(':')?;
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(p)
        };
        (authority[..=end + 1].to_ascii_lowercase(), port)
    } else if let Some((h, p)) = authority.rsplit_once(':')
        && !p.is_empty()
        && p.bytes().all(|b| b.is_ascii_digit())
    {
        (h.to_ascii_lowercase(), Some(p))
    } else {
        (authority.to_ascii_lowercase(), None)
    };
    let default_port =
        (scheme == "https" && port == Some("443")) || (scheme == "http" && port == Some("80"));
    match port {
        Some(p) if !default_port => Some(format!("{host}:{p}")),
        _ => Some(host),
    }
}

pub fn is_canonical_openai_forward_provider(provider: &RouteProviderConfig) -> bool {
    provider.adapter == "openai-responses"
        && provider.auth_mode.as_deref() == Some("forward")
        && normalized_strict_base_url(&provider.base_url).as_deref() == Some(CODEX_FORWARD_BASE_URL)
}

pub fn is_canonical_openai_account_provider(provider: &RouteProviderConfig) -> bool {
    let effective_auth = provider.auth_mode.as_deref().unwrap_or("forward");
    provider.adapter == "openai-responses"
        && effective_auth == "forward"
        && normalized_strict_base_url(&provider.base_url).as_deref() == Some(CODEX_FORWARD_BASE_URL)
}

fn classify_ipv4(ip: Ipv4Addr) -> (DestinationKind, &'static str) {
    let [a, b, c, d] = ip.octets();
    if (a == 100 && b == 100 && c == 100 && d == 200)
        || (a == 169 && b == 254 && c == 169 && d == 254)
        || (a == 169 && b == 254 && c == 170 && d == 2)
    {
        return (DestinationKind::Metadata, "blocked metadata endpoint");
    }
    if a == 127 {
        return (DestinationKind::Loopback, "loopback address");
    }
    if a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
    {
        return (DestinationKind::Private, "private-network address");
    }
    if a == 169 && b == 254 {
        return (DestinationKind::LinkLocal, "link-local address");
    }
    if a == 0 {
        return (DestinationKind::Unspecified, "unspecified address");
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return (DestinationKind::Private, "reserved address");
    }
    if a == 198 && (b == 18 || b == 19) {
        return (DestinationKind::Private, "benchmark address");
    }
    if (a == 198 && b == 51 && c == 100) || (a == 203 && b == 0 && c == 113) {
        return (DestinationKind::Private, "documentation address");
    }
    if a >= 224 {
        return (DestinationKind::Private, "multicast/reserved address");
    }
    (DestinationKind::Public, "public IP")
}

fn classify_ipv6(ip: Ipv6Addr) -> (DestinationKind, &'static str) {
    let segs = ip.segments();
    if segs == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
        return (DestinationKind::Metadata, "blocked metadata endpoint");
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return classify_ipv4(v4);
    }
    if segs[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return classify_ipv4(v4);
    }
    if ip.is_loopback() {
        return (DestinationKind::Loopback, "loopback address");
    }
    if ip.is_unspecified() {
        return (DestinationKind::Unspecified, "unspecified address");
    }
    let head = segs[0];
    if head >= 0xff00 {
        return (DestinationKind::Private, "multicast address");
    }
    if (0xfe80..=0xfebf).contains(&head) {
        return (DestinationKind::LinkLocal, "link-local address");
    }
    if (0xfec0..=0xfeff).contains(&head) {
        return (DestinationKind::Private, "site-local address");
    }
    if (0xfc00..=0xfdff).contains(&head) {
        return (DestinationKind::Private, "private-network address");
    }
    if head == 0x2001 && segs[1] == 0x0db8 {
        return (DestinationKind::Private, "documentation address");
    }
    if (0x2000..=0x3fff).contains(&head) {
        return (DestinationKind::Public, "public IP");
    }
    (DestinationKind::Private, "non-global address")
}

fn split_any_url_scheme(value: &str) -> Option<(String, &str)> {
    let colon = value.find("://")?;
    let scheme = &value[..colon];
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    Some((scheme.to_ascii_lowercase(), &value[colon + 3..]))
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    if !input.contains('%') {
        return Some(input.to_owned());
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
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

fn parse_whatwg_ipv4(host: &str) -> Option<Ipv4Addr> {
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

enum ParsedHost {
    Ip(IpAddr),
    Domain(String),
    Invalid,
}

fn parse_url_host(base_url: &str) -> Option<(String, ParsedHost)> {
    let (scheme, rest) = split_any_url_scheme(base_url.trim())?;
    let is_special = matches!(scheme.as_str(), "http" | "https" | "ws" | "wss" | "ftp");
    let authority = if is_special {
        rest.split(['/', '\\', '?', '#']).next()?
    } else {
        rest.split(['/', '?', '#']).next()?
    };
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if hostport.is_empty() {
        return Some((scheme, ParsedHost::Invalid));
    }
    if let Some(after_open) = hostport.strip_prefix('[') {
        let Some((inside, after_close)) = after_open.split_once(']') else {
            return Some((scheme, ParsedHost::Invalid));
        };
        if !after_close.is_empty()
            && !after_close
                .strip_prefix(':')
                .is_some_and(|p| p.bytes().all(|b| b.is_ascii_digit()))
        {
            return Some((scheme, ParsedHost::Invalid));
        }
        let addr_only = inside.split('%').next().unwrap_or(inside);
        return match addr_only.parse::<Ipv6Addr>() {
            Ok(v6) => Some((scheme, ParsedHost::Ip(IpAddr::V6(v6)))),
            Err(_) => Some((scheme, ParsedHost::Invalid)),
        };
    }
    let raw_host = match hostport.rsplit_once(':') {
        Some((h, p)) if p.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => hostport,
    };
    let Some(decoded) = percent_decode_utf8(raw_host) else {
        return Some((scheme, ParsedHost::Invalid));
    };
    let Ok(ascii) = idna::domain_to_ascii_cow(decoded.as_bytes(), idna::AsciiDenyList::URL) else {
        return Some((scheme, ParsedHost::Invalid));
    };
    if ends_in_a_number(&ascii) {
        return match parse_whatwg_ipv4(&ascii) {
            Some(v4) => Some((scheme, ParsedHost::Ip(IpAddr::V4(v4)))),
            None => Some((scheme, ParsedHost::Invalid)),
        };
    }
    let norm = ascii.trim_end_matches('.').to_ascii_lowercase();
    if norm.is_empty() || !is_plain_url_host(&norm) {
        return Some((scheme, ParsedHost::Invalid));
    }
    Some((scheme, ParsedHost::Domain(norm)))
}

fn assess_destination(base_url: &str) -> Option<(String, DestinationKind, &'static str)> {
    let (scheme, parsed) = parse_url_host(base_url)?;
    match parsed {
        ParsedHost::Invalid => Some((scheme, DestinationKind::InvalidHost, "invalid hostname")),
        ParsedHost::Ip(IpAddr::V4(v4)) => {
            let (kind, detail) = classify_ipv4(v4);
            Some((scheme, kind, detail))
        }
        ParsedHost::Ip(IpAddr::V6(v6)) => {
            let (kind, detail) = classify_ipv6(v6);
            Some((scheme, kind, detail))
        }
        ParsedHost::Domain(host) => {
            if matches!(
                host.as_str(),
                "instance-data.ec2.internal"
                    | "metadata.azure.internal"
                    | "metadata.google.internal"
            ) {
                return Some((
                    scheme,
                    DestinationKind::Metadata,
                    "blocked metadata endpoint",
                ));
            }
            if host == "localhost" || host.ends_with(".localhost") {
                return Some((scheme, DestinationKind::Localhost, "localhost destination"));
            }
            Some((scheme, DestinationKind::Hostname, "hostname destination"))
        }
    }
}

fn provider_allows_private_network(
    provider_name: &str,
    provider: &RouteProviderConfig,
    registry: &RegistryCatalog,
) -> bool {
    provider.allow_private_network == Some(true)
        || registry
            .find(provider_name)
            .is_some_and(|e| e.allow_private_network_by_default)
}

pub fn validate_provider_destination(
    provider_name: &str,
    effective_base_url: &str,
    provider: &RouteProviderConfig,
    registry: &RegistryCatalog,
    requested_model: &str,
) -> Result<(), RouteRefusal> {
    let Some((scheme, kind, detail)) = assess_destination(effective_base_url) else {
        return Ok(());
    };
    let allows_private = provider_allows_private_network(provider_name, provider, registry);
    if scheme == "http"
        && registry
            .find(provider_name)
            .is_some_and(|e| e.auth_kind == "oauth" && e.allow_base_url_override)
    {
        let local = matches!(
            kind,
            DestinationKind::Localhost | DestinationKind::Loopback | DestinationKind::Private
        );
        if !(local && allows_private) {
            return Err(RouteRefusal::simple(
                RefusalReason::DestinationBlocked,
                403,
                "invalid_request_error",
                requested_model,
                format!(
                    "provider {provider_name} baseUrl must use https: this provider sends OAuth credentials to its endpoint, and http is allowed only for loopback/private relays"
                ),
            ));
        }
    }
    match kind {
        DestinationKind::Public | DestinationKind::Hostname => Ok(()),
        DestinationKind::Metadata => Err(RouteRefusal::simple(
            RefusalReason::DestinationBlocked,
            403,
            "invalid_request_error",
            requested_model,
            format!("provider {provider_name} baseUrl targets a blocked metadata endpoint"),
        )),
        DestinationKind::InvalidHost => Err(RouteRefusal::simple(
            RefusalReason::DestinationBlocked,
            403,
            "invalid_request_error",
            requested_model,
            format!("provider {provider_name} baseUrl has an invalid hostname"),
        )),
        _ if allows_private => Ok(()),
        _ => Err(RouteRefusal::simple(
            RefusalReason::DestinationBlocked,
            403,
            "invalid_request_error",
            requested_model,
            format!(
                "provider {provider_name} baseUrl points to a {detail}; set allowPrivateNetwork:true only for intentionally local/self-hosted providers"
            ),
        )),
    }
}

pub fn resolve_routed_provider(
    provider_name: &str,
    provider: &RouteProviderConfig,
    registry: &RegistryCatalog,
    requested_model: &str,
) -> Result<EffectiveProviderFields, RouteRefusal> {
    let entry = registry.find(provider_name);
    let transport_matched = entry.is_some()
        && provider_matches_registry_transport_with_static_guards(
            provider_name,
            provider,
            registry,
        );
    let is_vertex_forward = provider.auth_mode.as_deref() == Some("forward")
        && ((provider.adapter == "google" && provider.google_mode.as_deref() == Some("vertex"))
            || (transport_matched
                && entry.is_some_and(|e| {
                    e.adapter == "google"
                        && provider.google_mode.as_deref().or(e.google_mode.as_deref())
                            == Some("vertex")
                })));
    if is_vertex_forward {
        return Err(RouteRefusal::simple(
            RefusalReason::VertexForwardUnsupported,
            400,
            "invalid_request_error",
            requested_model,
            "Vertex does not support forward authentication",
        ));
    }
    if !transport_matched {
        validate_provider_destination(
            provider_name,
            &provider.base_url,
            provider,
            registry,
            requested_model,
        )?;
        return Ok(EffectiveProviderFields {
            adapter: provider.adapter.clone(),
            base_url: provider.base_url.clone(),
            auth_mode: provider.auth_mode.clone(),
            google_mode: provider.google_mode.clone(),
            key_optional: provider.key_optional == Some(true),
        });
    }
    let entry = entry.expect("transport_matched implies registry entry exists");
    let user_base = provider.base_url.trim();
    let user_resolved = !user_base.is_empty() && !has_brace_template(user_base);
    if entry.allow_base_url_override && !user_resolved {
        return Err(RouteRefusal::simple(
            RefusalReason::InvalidBaseUrl,
            400,
            "invalid_request_error",
            requested_model,
            format!(
                "Invalid baseUrl for provider \"{provider_name}\": expected a nonblank URL without unresolved placeholders"
            ),
        ));
    }
    let effective_base_url =
        if (entry.has_template_base_url() || entry.allow_base_url_override) && user_resolved {
            user_base.to_owned()
        } else {
            entry.base_url.clone()
        };
    validate_provider_destination(
        provider_name,
        &effective_base_url,
        provider,
        registry,
        requested_model,
    )?;
    let explicit_key_override = entry.auth_kind == "oauth"
        && entry.allow_key_auth_override
        && provider.auth_mode.as_deref() == Some("key");
    let repair_mimo = provider_name == "mimo-free"
        && matches!(provider.auth_mode.as_deref(), None | Some("local"));
    let canonical_auth = if explicit_key_override || repair_mimo {
        Some("key".to_owned())
    } else if matches!(entry.auth_kind.as_str(), "forward" | "oauth") {
        Some(entry.auth_kind.clone())
    } else if provider.auth_mode.as_deref() == Some("forward") {
        None
    } else {
        provider.auth_mode.clone()
    };
    let google_mode = provider
        .google_mode
        .clone()
        .or_else(|| entry.google_mode.clone());
    Ok(EffectiveProviderFields {
        adapter: entry.adapter.clone(),
        base_url: effective_base_url,
        auth_mode: canonical_auth,
        google_mode,
        key_optional: provider.key_optional.unwrap_or(entry.key_optional),
    })
}

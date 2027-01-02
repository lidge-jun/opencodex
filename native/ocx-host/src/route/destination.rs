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
    let (authority, path_and_more) = match rest.find(['/', '?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.contains('@') || path_and_more.contains('?') || path_and_more.contains('#') {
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
    if (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
    {
        return (DestinationKind::Private, "reserved address");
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

fn extract_hostname(base_url: &str) -> Option<(&'static str, String)> {
    let (scheme, rest) = split_http_scheme(base_url.trim())?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let raw_host = if let Some(after_open) = hostport.strip_prefix('[') {
        after_open.split(']').next()?
    } else if let Some((h, p)) = hostport.rsplit_once(':')
        && !p.is_empty()
        && p.bytes().all(|b| b.is_ascii_digit())
    {
        h
    } else {
        hostport
    };
    let norm = raw_host
        .trim()
        .to_ascii_lowercase()
        .trim_end_matches('.')
        .to_owned();
    (!norm.is_empty()).then_some((scheme, norm))
}

fn assess_destination(base_url: &str) -> Option<(&'static str, DestinationKind, &'static str)> {
    let (scheme, host) = extract_hostname(base_url)?;
    if matches!(
        host.as_str(),
        "instance-data.ec2.internal" | "metadata.azure.internal" | "metadata.google.internal"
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
    if let Ok(ip) = host.parse::<IpAddr>() {
        let (kind, detail) = match ip {
            IpAddr::V4(v4) => classify_ipv4(v4),
            IpAddr::V6(v6) => classify_ipv6(v6),
        };
        return Some((scheme, kind, detail));
    }
    Some((scheme, DestinationKind::Hostname, "hostname destination"))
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
                    "provider {provider_name} baseUrl must use https: this provider sends OAuth credentials to its endpoint"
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

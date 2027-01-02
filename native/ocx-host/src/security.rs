use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;

use crate::attestation::{base64url_encode, is_base64url_256};
use crate::errors::AuthError;
use crate::secret::SecretString;

const MAX_ADMIN_TOKEN_FILE_BYTES: u64 = 512;
pub const ADMIN_TOKEN_PREFIX: &str = "ocx_admin_";
pub const ADMIN_TOKEN_LEN: usize = ADMIN_TOKEN_PREFIX.len() + 43;

/// P0-SEC-1: Normalize `localhost` -> `127.0.0.1` and reject every non-loopback
/// bind target (`0.0.0.0`, `::`, LAN IPs, arbitrary hostnames) before binding.
pub fn resolve_loopback_bind_ip(hostname: &str) -> io::Result<IpAddr> {
    let trimmed = hostname.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    if unbracketed.eq_ignore_ascii_case("localhost") {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    if let Ok(ip) = unbracketed.parse::<IpAddr>()
        && ip.is_loopback()
    {
        return Ok(ip);
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("refusing non-loopback bind address '{hostname}'"),
    ))
}

/// Generate a TS-exact management token (`ocx_admin_` + 43-char unpadded base64url
/// from 32 OS CSPRNG bytes), matching `src/server/management-auth.ts`.
pub fn generate_admin_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    Ok(format!("{ADMIN_TOKEN_PREFIX}{}", base64url_encode(&bytes)))
}

/// Matches TS `/^ocx_admin_[A-Za-z0-9_-]{43}$/`.
pub fn is_valid_admin_token(token: &str) -> bool {
    token
        .strip_prefix(ADMIN_TOKEN_PREFIX)
        .is_some_and(is_base64url_256)
}

/// Detects legacy 64-character hex tokens previously minted by early `ocx-host` builds.
pub fn is_legacy_hex_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

fn generate_random_suffix() -> io::Result<String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    Ok(base64url_encode(&bytes))
}

/// A random version 4 UUID from the OS CSPRNG, written like `crypto.randomUUID()`.
pub fn generate_uuid_v4() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (i, b) in bytes.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

/// Ensure an admin token can be carried unchanged in HTTP headers
/// (`Authorization: Bearer <token>` and `x-opencodex-api-key: <token>`).
pub fn validate_header_token(trimmed: &str) -> io::Result<()> {
    if trimmed.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::EmptyToken.to_string(),
        ));
    }
    if !trimmed.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::InvalidHeaderChars.to_string(),
        ));
    }
    Ok(())
}

fn read_existing_admin_token(token_path: &Path) -> io::Result<SecretString> {
    let meta = fs::symlink_metadata(token_path)?;
    if meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenSymlink.to_string(),
        ));
    }
    if !meta.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenNotRegularFile.to_string(),
        ));
    }
    if meta.len() > MAX_ADMIN_TOKEN_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenTooLarge {
                max_bytes: MAX_ADMIN_TOKEN_FILE_BYTES,
            }
            .to_string(),
        ));
    }
    let file = File::open(token_path)?;
    let fd_meta = file.metadata()?;
    if !fd_meta.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenNotRegularFile.to_string(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                AuthError::TokenSymlinkRace.to_string(),
            ));
        }
        if fd_meta.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                AuthError::TokenNotRegularFile.to_string(),
            ));
        }
        #[cfg(target_os = "linux")]
        if let Ok(self_meta) = fs::metadata("/proc/self")
            && fd_meta.uid() != self_meta.uid()
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                AuthError::TokenInsecurePermissions.to_string(),
            ));
        }
        // Repair loose permissions (e.g. 0644) to 0600 on the verified fd, matching TS chmodSync.
        if (fd_meta.mode() & 0o777) != 0o600 {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
    }
    if fd_meta.len() > MAX_ADMIN_TOKEN_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenTooLarge {
                max_bytes: MAX_ADMIN_TOKEN_FILE_BYTES,
            }
            .to_string(),
        ));
    }
    let mut raw = Vec::new();
    file.take(MAX_ADMIN_TOKEN_FILE_BYTES + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_ADMIN_TOKEN_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenTooLarge {
                max_bytes: MAX_ADMIN_TOKEN_FILE_BYTES,
            }
            .to_string(),
        ));
    }
    let existing = String::from_utf8(raw).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenInvalidUtf8.to_string(),
        )
    })?;
    let trimmed = existing.trim();
    if is_valid_admin_token(trimmed) {
        return Ok(SecretString::new(trimmed));
    }
    if is_legacy_hex_token(trimmed) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            AuthError::TokenLegacyHexFormat.to_string(),
        ));
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        AuthError::TokenInvalidFormat.to_string(),
    ))
}

/// Load or atomically create `$OPENCODEX_HOME/admin-api-token` matching TS
/// `src/server/management-auth.ts`:
/// - Honors `OPENCODEX_ADMIN_AUTH_TOKEN` without reading or overwriting the disk file.
/// - Repairs loose Unix permissions (such as `0644`) to `0600` on the verified fd.
/// - Generates and validates `ocx_admin_<43 base64url chars>` tokens.
/// - Refuses legacy 64-char hex or malformed tokens with an actionable error without clobbering.
pub fn load_or_create_admin_token(
    home: &Path,
    env_override: Option<&str>,
) -> io::Result<SecretString> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            validate_header_token(trimmed)?;
            return Ok(SecretString::new(trimmed));
        }
    }
    ensure_private_home_dir(home)?;
    let token_path = home.join("admin-api-token");
    match read_existing_admin_token(&token_path) {
        Ok(token) => return Ok(token),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }

    let token = generate_admin_token()?;
    let payload = format!("{token}\n");
    let created = create_secret_file_exclusive(home, &token_path, &payload)?;
    if !created {
        return read_existing_admin_token(&token_path);
    }
    Ok(SecretString::new(token))
}

pub(crate) fn ensure_private_home_dir(home: &Path) -> io::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(home)
        && (meta.file_type().is_symlink() || !meta.file_type().is_dir())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "OPENCODEX_HOME must be a regular directory",
        ));
    }
    fs::create_dir_all(home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(home)?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "OPENCODEX_HOME must be a regular directory",
            ));
        }
        if (meta.permissions().mode() & 0o777) != 0o700 {
            fs::set_permissions(home, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

/// Publish a new secret file without clobbering a concurrent creator (mirrors TS `linkSync`).
/// Returns `Ok(true)` if we created `target`, or `Ok(false)` if `target` already existed.
fn create_secret_file_exclusive(home: &Path, target: &Path, content: &str) -> io::Result<bool> {
    let suffix = generate_random_suffix()?;
    let tmp_path = {
        let name = target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("secret");
        home.join(format!(".{name}.tmp.{suffix}"))
    };
    write_temp_secret_file(&tmp_path, content)?;
    let link_res = fs::hard_link(&tmp_path, target);
    match link_res {
        Ok(()) => {
            let _ = fs::remove_file(&tmp_path);
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(&tmp_path);
            Ok(false)
        }
        Err(err) if err.kind() == io::ErrorKind::Unsupported => {
            if let Err(rename_err) = fs::rename(&tmp_path, target) {
                let _ = fs::remove_file(&tmp_path);
                return Err(rename_err);
            }
            Ok(true)
        }
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            Err(err)
        }
    }
}

fn write_temp_secret_file(tmp_path: &Path, content: &str) -> io::Result<()> {
    let write_res: io::Result<()> = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.sync_all()?;
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            Ok(())
        }
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(tmp_path);
        return Err(err);
    }
    Ok(())
}

pub(crate) fn write_secret_file_atomic(
    home: &Path,
    target: &Path,
    content: &str,
) -> io::Result<()> {
    let suffix = generate_random_suffix()?;
    let tmp_path = {
        let name = target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("secret");
        home.join(format!(".{name}.tmp.{suffix}"))
    };
    write_temp_secret_file(&tmp_path, content)?;
    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// P1-SEC-3: Returns true if an IP belongs to loopback, private, link-local,
/// CGNAT (`100.64.0.0/10`), unspecified, multicast, documentation, reserved,
/// or an IPv4-mapped/compatible IPv6 wrapping any restricted IPv4 range.
pub fn is_restricted_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_restricted_ipv4(v4),
        IpAddr::V6(v6) => is_restricted_ipv6(v6),
    }
}

fn is_restricted_ipv4(v4: Ipv4Addr) -> bool {
    let oct = v4.octets();
    let is_cgnat = oct[0] == 100 && (oct[1] & 0b1100_0000) == 64;
    let is_this_network = oct[0] == 0;
    let is_benchmark = oct[0] == 198 && (oct[1] & 0xfe) == 18;
    let is_reserved = oct[0] >= 240;
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || is_cgnat
        || is_this_network
        || is_benchmark
        || is_reserved
}

fn is_restricted_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_restricted_ipv4(mapped);
    }
    let segs = v6.segments();
    // IPv4-compatible IPv6 (`::a.b.c.d`).
    if segs[0..6] == [0, 0, 0, 0, 0, 0] && (segs[6] != 0 || segs[7] > 1) {
        return is_restricted_ipv4(ipv4_from_u16_pair(segs[6], segs[7]));
    }
    // IPv4-translated (`::ffff:0:a.b.c.d`) and NAT64 well-known (`64:ff9b::/96`) / local (`64:ff9b:1::/48`).
    if (segs[0..6] == [0, 0, 0, 0, 0xffff, 0])
        || (segs[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0])
        || (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001)
    {
        return true;
    }
    // 6to4 (`2002::/16`) embedding any restricted IPv4, or deprecated site-local (`fec0::/10`).
    if segs[0] == 0x2002 && is_restricted_ipv4(ipv4_from_u16_pair(segs[1], segs[2])) {
        return true;
    }
    let is_site_local = (segs[0] & 0xffc0) == 0xfec0;
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_unique_local()
        || v6.is_unicast_link_local()
        || v6.is_multicast()
        || is_site_local
}

fn ipv4_from_u16_pair(hi: u16, lo: u16) -> Ipv4Addr {
    Ipv4Addr::new(
        (hi >> 8) as u8,
        (hi & 0xff) as u8,
        (lo >> 8) as u8,
        (lo & 0xff) as u8,
    )
}

/// P1-SEC-3: Hostname-level SSRF pre-check catching `localhost`, trailing-dot
/// `localhost.`, `.local`/`.internal`, and restricted IP literals.
pub fn is_restricted_hostname(host: &str) -> bool {
    let trimmed = host.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    let normalized = unbracketed.trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty()
        || normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        return is_restricted_ip(ip);
    }
    false
}

/// P1-SEC-4: Validate that a `Host` header names a loopback host (`127.0.0.1`,
/// `localhost`, `[::1]`, or another loopback IP literal) with optional port.
pub fn is_loopback_host_header(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('@') {
        return false;
    }
    let host_part = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return false;
        };
        let after = &rest[end + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return false;
            };
            if !is_valid_port_digits(port_str) {
                return false;
            }
        }
        &rest[..end]
    } else if let Some((h, port_str)) = trimmed.rsplit_once(':') {
        if !is_valid_port_digits(port_str) {
            return false;
        }
        h
    } else {
        trimmed
    };

    if host_part.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host_part.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn is_valid_port_digits(port_str: &str) -> bool {
    !port_str.is_empty()
        && port_str.bytes().all(|b| b.is_ascii_digit())
        && port_str.parse::<u16>().is_ok()
}

/// P1-SEC-4: Validate that an `Origin` header uses `http://` or `https://` and
/// targets a loopback host with no path/query/fragment.
pub fn is_loopback_origin_header(raw: &str) -> bool {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"));
    let Some(authority) = rest else {
        return false;
    };
    if authority.contains('/') || authority.contains('?') || authority.contains('#') {
        return false;
    }
    is_loopback_host_header(authority)
}

/// P1-SEC-4: Validate `Content-Type` media type is `application/json`.
pub fn is_json_content_type(raw: Option<&str>) -> bool {
    let Some(ct) = raw else {
        return false;
    };
    ct.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("application/json")
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    use super::{
        ADMIN_TOKEN_LEN, ADMIN_TOKEN_PREFIX, generate_admin_token, is_json_content_type,
        is_legacy_hex_token, is_loopback_host_header, is_loopback_origin_header,
        is_restricted_hostname, is_restricted_ip, is_valid_admin_token, resolve_loopback_bind_ip,
    };

    #[test]
    fn enforces_loopback_only_bind_addresses() {
        assert_eq!(
            resolve_loopback_bind_ip("localhost").unwrap(),
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        );
        assert_eq!(
            resolve_loopback_bind_ip("127.0.0.1").unwrap(),
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        );
        assert_eq!(
            resolve_loopback_bind_ip("::1").unwrap(),
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        );
        assert_eq!(
            resolve_loopback_bind_ip("[::1]").unwrap(),
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        );
        for bad in [
            "0.0.0.0",
            "::",
            "192.168.1.5",
            "10.0.0.1",
            "example.com",
            "",
        ] {
            assert!(
                resolve_loopback_bind_ip(bad).is_err(),
                "should reject {bad}"
            );
        }
    }

    #[test]
    fn generates_distinct_ts_exact_admin_tokens() {
        let t1 = generate_admin_token().unwrap();
        let t2 = generate_admin_token().unwrap();
        assert_eq!(t1.len(), ADMIN_TOKEN_LEN);
        assert_eq!(t2.len(), ADMIN_TOKEN_LEN);
        assert!(t1.starts_with(ADMIN_TOKEN_PREFIX));
        assert!(is_valid_admin_token(&t1));
        assert!(is_valid_admin_token(&t2));
        assert_ne!(t1, t2);
        assert!(!is_valid_admin_token(&"a".repeat(64)));
        assert!(is_legacy_hex_token(&"a".repeat(64)));
    }

    #[test]
    fn blocks_ssrf_cgnat_mapped_ipv6_and_trailing_dot_localhost() {
        for restricted in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.254",
            "0.0.0.0",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:100.64.0.1",
            "::ffff:169.254.169.254",
            "fc00::1",
            "fe80::1",
            "64:ff9b::127.0.0.1",
            "64:ff9b::169.254.169.254",
            "2002:7f00:0001::1",
            "fec0::1",
        ] {
            let ip: IpAddr = restricted.parse().unwrap();
            assert!(is_restricted_ip(ip), "expected restricted IP: {restricted}");
        }
        assert!(!is_restricted_ip("8.8.8.8".parse().unwrap()));
        assert!(!is_restricted_ip("100.128.0.1".parse().unwrap()));
        assert!(is_restricted_hostname("localhost."));
        assert!(is_restricted_hostname("sub.localhost."));
        assert!(!is_restricted_hostname("api.openai.com"));
    }

    #[test]
    fn validates_loopback_host_origin_and_json_content_type() {
        assert!(is_loopback_host_header("127.0.0.1:8080"));
        assert!(is_loopback_host_header("localhost:3000"));
        assert!(is_loopback_host_header("[::1]:8080"));
        assert!(!is_loopback_host_header("evil.com:8080"));
        assert!(!is_loopback_host_header("192.168.1.10:8080"));
        assert!(!is_loopback_host_header("localhost.evil.com"));
        assert!(!is_loopback_host_header("127.0.0.1:+8080"));

        assert!(is_loopback_origin_header("http://localhost:3000"));
        assert!(is_loopback_origin_header("http://127.0.0.1:8080"));
        assert!(is_loopback_origin_header("https://[::1]:8443"));
        assert!(!is_loopback_origin_header("https://evil.com"));
        assert!(!is_loopback_origin_header("null"));

        assert!(is_json_content_type(Some("application/json")));
        assert!(is_json_content_type(Some(
            "application/json; charset=utf-8"
        )));
        assert!(!is_json_content_type(Some("text/plain")));
        assert!(!is_json_content_type(None));
    }
}

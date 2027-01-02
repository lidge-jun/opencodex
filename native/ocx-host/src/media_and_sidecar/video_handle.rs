//! TS-compatible AES-256-GCM + HMAC-SHA256-KDF video handle sealing, opening,
//! principal binding, and 0600 key-file persistence (P14-61).
//!
//! Wire-compatible with `src/server/video-handle.ts`.

use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::attestation::{base64url_encode, hmac_sha256};
use crate::media_and_sidecar::aes_gcm::{
    AES256_KEY_BYTES, GCM_NONCE_BYTES, GCM_TAG_BYTES, aes256_gcm_decrypt, aes256_gcm_encrypt,
};

pub const VIDEO_HANDLE_PREFIX: &str = "video_ocx_";
pub const VIDEO_HANDLE_KEY_FILE: &str = "video-handle-key";
pub const MAX_HANDLE_PROVIDER_BYTES: usize = 128;
pub const MAX_HANDLE_MODEL_BYTES: usize = 256;
pub const MAX_HANDLE_LENGTH: usize = 8192;

const KEY_DERIVATION_LABEL: &[u8] = b"ocx-video-handle:v2:aes-256-gcm";
const AAD_PREFIX: &str = "ocx-video-handle:v2\n";

pub fn is_usable_upstream_video_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id != "."
        && id != ".."
        && !id.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

pub fn video_handle_claims_error(provider: &str, model: Option<&str>) -> Option<String> {
    if provider.len() > MAX_HANDLE_PROVIDER_BYTES {
        return Some("provider name is too long".to_string());
    }
    if let Some(m) = model
        && m.len() > MAX_HANDLE_MODEL_BYTES
    {
        return Some(format!(
            "model must be at most {MAX_HANDLE_MODEL_BYTES} bytes"
        ));
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoAdmissionKind {
    Loopback,
    Configured { key_id: String },
    Environment,
}

fn extract_bearer(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once(|c: char| c.is_ascii_whitespace())?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() || token.bytes().any(|b| b.is_ascii_whitespace() || b == b',') {
        return None;
    }
    Some(token)
}

/// Exact principal derivation matching `videoHandlePrincipal` in `src/server/video-handle.ts`.
pub fn video_handle_principal(
    admission: &VideoAdmissionKind,
    x_opencodex_api_key: Option<&str>,
    authorization: Option<&str>,
    x_api_key: Option<&str>,
) -> Option<String> {
    if matches!(admission, VideoAdmissionKind::Loopback) {
        return Some("loopback".to_string());
    }
    let secret = x_opencodex_api_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| authorization.and_then(extract_bearer))
        .or_else(|| x_api_key.map(str::trim).filter(|s| !s.is_empty()))?;
    let digest = Sha256::digest(secret.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut hex, "{b:02x}");
    }
    match admission {
        VideoAdmissionKind::Configured { key_id } => Some(format!("configured:{key_id}:{hex}")),
        VideoAdmissionKind::Environment => Some(format!("environment::{hex}")),
        VideoAdmissionKind::Loopback => Some("loopback".to_string()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoHandleClaims {
    pub provider: String,
    pub upstream_id: String,
    pub model: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct WireHandlePayload {
    v: u8,
    p: String,
    u: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    m: Option<String>,
}

fn derive_encryption_key(secret: &[u8]) -> [u8; AES256_KEY_BYTES] {
    hmac_sha256(secret, KEY_DERIVATION_LABEL)
}

fn associated_data(principal: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(AAD_PREFIX.len() + principal.len());
    aad.extend_from_slice(AAD_PREFIX.as_bytes());
    aad.extend_from_slice(principal.as_bytes());
    aad
}

pub fn base64url_decode_canonical(encoded: &str) -> Option<Vec<u8>> {
    if encoded.is_empty()
        || !encoded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let rem = encoded.len() % 4;
    if rem == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((encoded.len() / 4) * 3 + rem.saturating_sub(1));
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    };
    let bytes = encoded.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let left = bytes.len() - i;
        let a = val(bytes[i])?;
        let b = val(bytes[i + 1])?;
        out.push((a << 2) | (b >> 4));
        if left >= 3 {
            let c = val(bytes[i + 2])?;
            out.push((b << 4) | (c >> 2));
            if left >= 4 {
                let d = val(bytes[i + 3])?;
                out.push((c << 6) | d);
            }
        }
        i += 4;
    }
    if base64url_encode(&out) != encoded {
        return None;
    }
    Some(out)
}

/// Seals video handle claims using a fresh CSPRNG 96-bit nonce (wire-identical to TS `sealVideoHandle`).
pub fn seal_video_handle(
    claims: &VideoHandleClaims,
    principal: &str,
    master_secret: &[u8],
) -> Result<String, String> {
    let mut nonce = [0u8; GCM_NONCE_BYTES];
    getrandom::fill(&mut nonce).map_err(|err| format!("OS CSPRNG failure: {err}"))?;
    seal_video_handle_with_nonce(claims, principal, master_secret, &nonce)
}

/// Deterministic helper for vector tests and `seal_video_handle`.
pub fn seal_video_handle_with_nonce(
    claims: &VideoHandleClaims,
    principal: &str,
    master_secret: &[u8],
    nonce: &[u8; GCM_NONCE_BYTES],
) -> Result<String, String> {
    let payload = WireHandlePayload {
        v: 2,
        p: claims.provider.clone(),
        u: claims.upstream_id.clone(),
        m: claims.model.clone(),
    };
    let plaintext = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
    let key = derive_encryption_key(master_secret);
    let aad = associated_data(principal);
    let (ct, tag) = aes256_gcm_encrypt(&key, nonce, &aad, &plaintext);
    let mut sealed = Vec::with_capacity(GCM_NONCE_BYTES + ct.len() + GCM_TAG_BYTES);
    sealed.extend_from_slice(nonce);
    sealed.extend_from_slice(&ct);
    sealed.extend_from_slice(&tag);
    let handle = format!("{VIDEO_HANDLE_PREFIX}{}", base64url_encode(&sealed));
    if handle.len() > MAX_HANDLE_LENGTH {
        return Err("video handle exceeds its length bound".to_string());
    }
    Ok(handle)
}

/// Opens and authenticates a TS- or Rust-minted `video_ocx_*` handle for `principal`.
pub fn open_video_handle(
    handle: &str,
    principal: &str,
    master_secret: &[u8],
) -> Option<VideoHandleClaims> {
    if handle.len() > MAX_HANDLE_LENGTH {
        return None;
    }
    let encoded = handle.strip_prefix(VIDEO_HANDLE_PREFIX)?;
    let sealed = base64url_decode_canonical(encoded)?;
    if sealed.len() <= GCM_NONCE_BYTES + GCM_TAG_BYTES {
        return None;
    }
    let nonce: [u8; GCM_NONCE_BYTES] = sealed[..GCM_NONCE_BYTES].try_into().ok()?;
    let tag_start = sealed.len() - GCM_TAG_BYTES;
    let ciphertext = &sealed[GCM_NONCE_BYTES..tag_start];
    let tag: [u8; GCM_TAG_BYTES] = sealed[tag_start..].try_into().ok()?;
    let key = derive_encryption_key(master_secret);
    let aad = associated_data(principal);
    let plaintext = aes256_gcm_decrypt(&key, &nonce, &aad, ciphertext, &tag)?;
    let parsed: WireHandlePayload = serde_json::from_slice(&plaintext).ok()?;
    if parsed.v != 2 || parsed.p.is_empty() || !is_usable_upstream_video_id(&parsed.u) {
        return None;
    }
    Some(VideoHandleClaims {
        provider: parsed.p,
        upstream_id: parsed.u,
        model: parsed.m,
    })
}

fn decode_hex_32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 || !text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in text.as_bytes().chunks_exact(2).enumerate() {
        let hi = (chunk[0] as char).to_digit(16)? as u8;
        let lo = (chunk[1] as char).to_digit(16)? as u8;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

#[cfg(target_os = "linux")]
fn current_process_uid() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata("/proc/self").ok().map(|m| m.uid())
}

#[cfg(not(target_os = "linux"))]
fn current_process_uid() -> Option<u32> {
    None
}

fn read_video_handle_key_file(path: &Path) -> io::Result<Option<[u8; 32]>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "video handle key is unavailable: key file is a symbolic link",
        ));
    }
    if !meta.file_type().is_file() || meta.len() > 256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "video handle key is unavailable: key file is not a small regular file",
        ));
    }
    let file = crate::auth::session::open_readonly_nofollow(path)?;
    let fd_meta = file.metadata()?;
    if !fd_meta.file_type().is_file() || fd_meta.len() > 256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "video handle key is unavailable: key file is not a small regular file",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "video handle key is unavailable: key file changed during open",
            ));
        }
        if (fd_meta.mode() & 0o077) != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "video handle key is unavailable: key file is readable by other users; expected mode 0600",
            ));
        }
        let expected_uid = current_process_uid().or_else(|| {
            path.parent()
                .and_then(|p| fs::symlink_metadata(p).ok())
                .map(|m| m.uid())
        });
        if let Some(uid) = expected_uid
            && fd_meta.uid() != uid
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "video handle key is unavailable: key file is owned by another user",
            ));
        }
    }
    let mut buf = String::new();
    file.take(257).read_to_string(&mut buf)?;
    if buf.len() > 256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "video handle key is unavailable: key file is not a small regular file",
        ));
    }
    let key = decode_hex_32(buf.trim()).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "video handle key is unavailable: key file is not a 32-byte hex key",
        )
    })?;
    Ok(Some(key))
}

/// Fail-closed load or atomic `0600` hard-link publish of `video-handle-key`.
pub fn load_or_create_video_handle_key(config_dir: &Path) -> io::Result<[u8; 32]> {
    let path = config_dir.join(VIDEO_HANDLE_KEY_FILE);
    if let Some(existing) = read_video_handle_key_file(&path)? {
        return Ok(existing);
    }
    let mut dir_builder = fs::DirBuilder::new();
    dir_builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir_builder.mode(0o700);
    }
    dir_builder.create(config_dir)?;
    let mut suffix_bytes = [0u8; 8];
    let mut key_bytes = [0u8; 32];
    getrandom::fill(&mut suffix_bytes)
        .and_then(|_| getrandom::fill(&mut key_bytes))
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    let mut suffix = String::with_capacity(16);
    for b in suffix_bytes {
        let _ = write!(&mut suffix, "{b:02x}");
    }
    let mut hex_key = String::with_capacity(65);
    for b in key_bytes {
        let _ = write!(&mut hex_key, "{b:02x}");
    }
    hex_key.push('\n');
    let temp = config_dir.join(format!(".{VIDEO_HANDLE_KEY_FILE}.{suffix}.tmp"));
    let publish = (|| -> io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f: File = opts.open(&temp)?;
        f.write_all(hex_key.as_bytes())?;
        f.sync_all()?;
        drop(f);
        match fs::hard_link(&temp, &path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(e) => Err(e),
        }
    })();
    let _ = fs::remove_file(&temp);
    publish?;
    read_video_handle_key_file(&path)?.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "video handle key is unavailable: key file disappeared after creation",
        )
    })
}

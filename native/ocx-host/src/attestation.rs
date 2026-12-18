//! Local management attestation matching `src/lib/local-management-attestation.ts`.
//!
//! `GET /healthz` with `x-opencodex-attestation-challenge: <43-char base64url>` answers
//! `x-opencodex-attestation-proof = base64url(HMAC-SHA256(secret,
//! "opencodex-local-management-v1\n{challenge}\n{pid}\n{port}"))`. The secret is the
//! 43-character base64url text itself (Node `createHmac("sha256", secret)` keys on its
//! UTF-8 bytes). It is created per process, written `0600` under the home directory
//! for local verifiers only after this process owns its listener, and never served.

use std::io;
use std::path::Path;

use sha2::{Digest, Sha256};

pub const CHALLENGE_HEADER: &str = "x-opencodex-attestation-challenge";
pub const PROOF_HEADER: &str = "x-opencodex-attestation-proof";
/// File under the home directory holding this process's secret.
pub const SECRET_FILE: &str = "attestation-secret";

const PAYLOAD_PREFIX: &str = "opencodex-local-management-v1";
const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const SHA256_BLOCK: usize = 64;

/// `/^[A-Za-z0-9_-]{43}$/`: the unpadded base64url form of 32 bytes.
pub fn is_base64url_256(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Unpadded base64url (`Buffer.toString("base64url")`).
pub fn base64url_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let symbols = chunk.len() + 1;
        for i in 0..symbols {
            out.push(B64URL[((n >> (18 - 6 * i)) & 0x3f) as usize] as char);
        }
    }
    out
}

/// RFC 2104 HMAC over SHA-256.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; SHA256_BLOCK];
    if key.len() > SHA256_BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; SHA256_BLOCK];
    let mut opad = [0x5cu8; SHA256_BLOCK];
    for i in 0..SHA256_BLOCK {
        ipad[i] ^= block[i];
        opad[i] ^= block[i];
    }
    let inner = Sha256::new()
        .chain_update(ipad)
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(opad)
        .chain_update(inner)
        .finalize()
        .into()
}

/// A fresh 32-byte secret from the OS CSPRNG, base64url encoded.
pub fn create_secret() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("OS CSPRNG failure: {err}")))?;
    Ok(base64url_encode(&bytes))
}

/// Write `secret` `0600` (atomic replace) for local verifiers. Call only after the
/// listener is bound: a host that fails to start must not replace a running host's file.
pub fn store_secret(home: &Path, secret: &str) -> io::Result<()> {
    std::fs::create_dir_all(home)?;
    crate::security::write_secret_file_atomic(home, &home.join(SECRET_FILE), secret)
}

/// `createLocalAttestationProof`: `None` for a malformed secret, challenge, pid or port.
pub fn proof(secret: &str, challenge: &str, pid: u32, port: u16) -> Option<String> {
    if !is_base64url_256(secret) || !is_base64url_256(challenge) || pid == 0 || port == 0 {
        return None;
    }
    let payload = format!("{PAYLOAD_PREFIX}\n{challenge}\n{pid}\n{port}");
    Some(base64url_encode(&hmac_sha256(
        secret.as_bytes(),
        payload.as_bytes(),
    )))
}

#[cfg(test)]
mod tests {
    use super::{base64url_encode, hmac_sha256, is_base64url_256, proof};

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn hmac_matches_rfc_4231_vectors() {
        // Test case 2 (short key) and test case 6 (key longer than one block).
        assert_eq!(
            hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(
            hex(&hmac_sha256(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn proof_matches_typescript_authority() {
        // Values from createLocalAttestationProof in src/lib/local-management-attestation.ts.
        let bytes: Vec<u8> = (0u8..32).collect();
        let secret = base64url_encode(&bytes);
        assert_eq!(secret, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        let challenge = base64url_encode(&(32u8..64).collect::<Vec<_>>());
        assert_eq!(
            proof(&secret, &challenge, 4242, 10100).as_deref(),
            Some("X-S6x4Re6O-d_DYYhw3rLDsAElRbb_9K_CJhIRc9WWY")
        );
        assert_eq!(proof(&secret, &format!("{challenge}A"), 4242, 10100), None);
        assert_eq!(proof(&secret, &challenge, 4242, 0), None);
        assert_eq!(proof(&secret, &challenge, 0, 10100), None);
        assert_eq!(proof("short", &challenge, 4242, 10100), None);
        assert!(!is_base64url_256(&format!("{}=", &challenge[..42])));
    }

    #[test]
    fn base64url_handles_partial_groups() {
        assert_eq!(base64url_encode(b""), "");
        assert_eq!(base64url_encode(b"f"), "Zg");
        assert_eq!(base64url_encode(b"fo"), "Zm8");
        assert_eq!(base64url_encode(b"foo"), "Zm9v");
        assert_eq!(base64url_encode(&[0xfb, 0xff]), "-_8");
    }
}

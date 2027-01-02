//! Pure safe Rust AES-256-GCM (NIST FIPS 197 + SP 800-38D).
//!
//! Used by `videos.rs` to achieve exact wire parity with Node/Bun's
//! `createCipheriv("aes-256-gcm", ...)` in `src/server/video-handle.ts`
//! without adding any external Cargo dependencies.

use crate::secret::constant_time_eq_bytes;

pub const AES256_KEY_BYTES: usize = 32;
pub const GCM_NONCE_BYTES: usize = 12;
pub const GCM_TAG_BYTES: usize = 16;

const SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

const RCON: [u8; 8] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];

fn expand_aes256_key(key: &[u8; AES256_KEY_BYTES]) -> [[u8; 16]; 15] {
    let mut w = [[0u8; 4]; 60];
    for (i, chunk) in key.chunks_exact(4).enumerate() {
        w[i] = [chunk[0], chunk[1], chunk[2], chunk[3]];
    }
    for i in 8..60 {
        let mut temp = w[i - 1];
        if i % 8 == 0 {
            temp = [
                SBOX[usize::from(temp[1])] ^ RCON[i / 8 - 1],
                SBOX[usize::from(temp[2])],
                SBOX[usize::from(temp[3])],
                SBOX[usize::from(temp[0])],
            ];
        } else if i % 8 == 4 {
            temp = [
                SBOX[usize::from(temp[0])],
                SBOX[usize::from(temp[1])],
                SBOX[usize::from(temp[2])],
                SBOX[usize::from(temp[3])],
            ];
        }
        let prev = w[i - 8];
        w[i] = [
            prev[0] ^ temp[0],
            prev[1] ^ temp[1],
            prev[2] ^ temp[2],
            prev[3] ^ temp[3],
        ];
    }
    let mut round_keys = [[0u8; 16]; 15];
    for (r, rk) in round_keys.iter_mut().enumerate() {
        for c in 0..4 {
            rk[4 * c..4 * c + 4].copy_from_slice(&w[4 * r + c]);
        }
    }
    round_keys
}

#[inline]
fn xtime(x: u8) -> u8 {
    let shifted = x << 1;
    let mask = 0u8.wrapping_sub(x >> 7);
    shifted ^ (0x1b & mask)
}

fn aes256_encrypt_block(round_keys: &[[u8; 16]; 15], input: [u8; 16]) -> [u8; 16] {
    let mut s = input;
    for (byte, rk) in s.iter_mut().zip(round_keys[0].iter()) {
        *byte ^= *rk;
    }
    for (round, rk) in round_keys.iter().enumerate().skip(1) {
        for byte in &mut s {
            *byte = SBOX[usize::from(*byte)];
        }
        // ShiftRows (column-major state layout)
        let t1 = s[1];
        s[1] = s[5];
        s[5] = s[9];
        s[9] = s[13];
        s[13] = t1;
        s.swap(2, 10);
        s.swap(6, 14);
        let t3 = s[15];
        s[15] = s[11];
        s[11] = s[7];
        s[7] = s[3];
        s[3] = t3;

        if round < 14 {
            for col in 0..4 {
                let i = col * 4;
                let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
                let t = a0 ^ a1 ^ a2 ^ a3;
                s[i] ^= t ^ xtime(a0 ^ a1);
                s[i + 1] ^= t ^ xtime(a1 ^ a2);
                s[i + 2] ^= t ^ xtime(a2 ^ a3);
                s[i + 3] ^= t ^ xtime(a3 ^ a0);
            }
        }
        for (byte, k) in s.iter_mut().zip(rk.iter()) {
            *byte ^= *k;
        }
    }
    s
}

/// Multiplication in GF(2^128) with polynomial x^128 + x^7 + x^2 + x + 1 (NIST SP 800-38D §6.3).
fn gf128_mul(x: u128, y: u128) -> u128 {
    const R: u128 = 0xe100_0000_0000_0000_0000_0000_0000_0000;
    let mut z: u128 = 0;
    let mut v = y;
    for i in 0..128 {
        let bit = (x >> (127 - i)) & 1;
        let mask = 0u128.wrapping_sub(bit);
        z ^= v & mask;
        let lsb = v & 1;
        v >>= 1;
        v ^= R & 0u128.wrapping_sub(lsb);
    }
    z
}

fn ghash_update(h: u128, acc: &mut u128, data: &[u8]) {
    for chunk in data.chunks(16) {
        let mut block = [0u8; 16];
        block[..chunk.len()].copy_from_slice(chunk);
        *acc = gf128_mul(*acc ^ u128::from_be_bytes(block), h);
    }
}

fn ghash(h: u128, aad: &[u8], ciphertext: &[u8]) -> [u8; 16] {
    let mut acc: u128 = 0;
    ghash_update(h, &mut acc, aad);
    ghash_update(h, &mut acc, ciphertext);
    let mut lens = [0u8; 16];
    let aad_bits = (aad.len() as u64).saturating_mul(8);
    let ct_bits = (ciphertext.len() as u64).saturating_mul(8);
    lens[..8].copy_from_slice(&aad_bits.to_be_bytes());
    lens[8..].copy_from_slice(&ct_bits.to_be_bytes());
    acc = gf128_mul(acc ^ u128::from_be_bytes(lens), h);
    acc.to_be_bytes()
}

fn gctr(round_keys: &[[u8; 16]; 15], icb: [u8; 16], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut counter = u32::from_be_bytes([icb[12], icb[13], icb[14], icb[15]]);
    let mut block = icb;
    for chunk in data.chunks(16) {
        block[12..16].copy_from_slice(&counter.to_be_bytes());
        let keystream = aes256_encrypt_block(round_keys, block);
        for (&d, &k) in chunk.iter().zip(keystream.iter()) {
            out.push(d ^ k);
        }
        counter = counter.wrapping_add(1);
    }
    out
}

/// Encrypt plaintext with AES-256-GCM, returning `(ciphertext, tag)`.
pub fn aes256_gcm_encrypt(
    key: &[u8; AES256_KEY_BYTES],
    nonce: &[u8; GCM_NONCE_BYTES],
    aad: &[u8],
    plaintext: &[u8],
) -> (Vec<u8>, [u8; GCM_TAG_BYTES]) {
    let rk = expand_aes256_key(key);
    let h = u128::from_be_bytes(aes256_encrypt_block(&rk, [0u8; 16]));
    let mut j0 = [0u8; 16];
    j0[..12].copy_from_slice(nonce);
    j0[15] = 1;
    let mut icb = j0;
    icb[15] = 2;
    let ciphertext = gctr(&rk, icb, plaintext);
    let s = ghash(h, aad, &ciphertext);
    let e_j0 = aes256_encrypt_block(&rk, j0);
    let mut tag = [0u8; 16];
    for i in 0..16 {
        tag[i] = s[i] ^ e_j0[i];
    }
    (ciphertext, tag)
}

/// Decrypt and authenticate ciphertext with AES-256-GCM. Returns `None` on tag mismatch.
pub fn aes256_gcm_decrypt(
    key: &[u8; AES256_KEY_BYTES],
    nonce: &[u8; GCM_NONCE_BYTES],
    aad: &[u8],
    ciphertext: &[u8],
    tag: &[u8; GCM_TAG_BYTES],
) -> Option<Vec<u8>> {
    let rk = expand_aes256_key(key);
    let h = u128::from_be_bytes(aes256_encrypt_block(&rk, [0u8; 16]));
    let mut j0 = [0u8; 16];
    j0[..12].copy_from_slice(nonce);
    j0[15] = 1;
    let s = ghash(h, aad, ciphertext);
    let e_j0 = aes256_encrypt_block(&rk, j0);
    let mut expected_tag = [0u8; 16];
    for i in 0..16 {
        expected_tag[i] = s[i] ^ e_j0[i];
    }
    if !constant_time_eq_bytes(&expected_tag, tag) {
        return None;
    }
    let mut icb = j0;
    icb[15] = 2;
    Some(gctr(&rk, icb, ciphertext))
}

#[cfg(test)]
mod tests {
    use super::{aes256_gcm_decrypt, aes256_gcm_encrypt};

    #[test]
    fn nist_sp800_38d_test_case_14() {
        // NIST GCM Test Case 14 (AES-256, 96-bit IV, 128-bit plaintext, empty AAD).
        let key = [0u8; 32];
        let nonce = [0u8; 12];
        let pt = [0u8; 16];
        let (ct, tag) = aes256_gcm_encrypt(&key, &nonce, b"", &pt);
        assert_eq!(
            ct,
            [
                0xce, 0xa7, 0x40, 0x3d, 0x4d, 0x60, 0x6b, 0x6e, 0x07, 0x4e, 0xc5, 0xd3, 0xba, 0xf3,
                0x9d, 0x18
            ]
        );
        assert_eq!(
            tag,
            [
                0xd0, 0xd1, 0xc8, 0xa7, 0x99, 0x99, 0x6b, 0xf0, 0x26, 0x5b, 0x98, 0xb5, 0xd4, 0x8a,
                0xb9, 0x19
            ]
        );
        let recovered = aes256_gcm_decrypt(&key, &nonce, b"", &ct, &tag).expect("valid tag");
        assert_eq!(recovered, pt);
    }

    #[test]
    fn rejects_tampered_aad_or_ciphertext() {
        let key = [0x42u8; 32];
        let nonce = [0x11u8; 12];
        let (mut ct, tag) = aes256_gcm_encrypt(&key, &nonce, b"aad-v1", b"secret payload");
        assert!(aes256_gcm_decrypt(&key, &nonce, b"aad-v2", &ct, &tag).is_none());
        ct[0] ^= 1;
        assert!(aes256_gcm_decrypt(&key, &nonce, b"aad-v1", &ct, &tag).is_none());
    }
}

const ENCODE_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut idx = 0;
    while idx < bytes.len() {
        let b0 = bytes[idx];
        let b1 = bytes.get(idx + 1).copied();
        let b2 = bytes.get(idx + 2).copied();
        out.push(ENCODE_TABLE[(b0 >> 2) as usize] as char);
        out.push(ENCODE_TABLE[(((b0 & 0x03) << 4) | (b1.unwrap_or(0) >> 4)) as usize] as char);
        match b1 {
            Some(v1) => {
                out.push(
                    ENCODE_TABLE[(((v1 & 0x0f) << 2) | (b2.unwrap_or(0) >> 6)) as usize] as char,
                );
                match b2 {
                    Some(v2) => out.push(ENCODE_TABLE[(v2 & 0x3f) as usize] as char),
                    None => out.push('='),
                }
            }
            None => {
                out.push('=');
                out.push('=');
            }
        }
        idx += 3;
    }
    out
}

fn decode_std_char(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Validates and decodes strict canonical padded standard base64 (exact round-trip with
/// `encode_base64`, rejecting whitespace, unpadded input, or non-zero trailing pad bits).
pub(crate) fn decode_base64_canonical(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    if bytes.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let chunks = bytes.len() / 4;
    for chunk_idx in 0..chunks {
        let base = chunk_idx * 4;
        let is_last = chunk_idx + 1 == chunks;
        let c0 = decode_std_char(bytes[base])?;
        let c1 = decode_std_char(bytes[base + 1])?;
        let b2 = bytes[base + 2];
        let b3 = bytes[base + 3];
        if b2 == b'=' {
            if !is_last || b3 != b'=' || (c1 & 0x0f) != 0 {
                return None;
            }
            out.push((c0 << 2) | (c1 >> 4));
        } else if b3 == b'=' {
            if !is_last {
                return None;
            }
            let c2 = decode_std_char(b2)?;
            if (c2 & 0x03) != 0 {
                return None;
            }
            out.push((c0 << 2) | (c1 >> 4));
            out.push((c1 << 4) | (c2 >> 2));
        } else {
            let c2 = decode_std_char(b2)?;
            let c3 = decode_std_char(b3)?;
            out.push((c0 << 2) | (c1 >> 4));
            out.push((c1 << 4) | (c2 >> 2));
            out.push((c2 << 6) | c3);
        }
    }
    Some(out)
}

/// Decodes standard/URL-safe base64 matching Node/Bun `Buffer.from(s, "base64")` behavior
/// (ignores non-base64 bytes, stops at `=`).
pub(crate) fn decode_base64_lenient(input: &str) -> Vec<u8> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b == b'=' {
            break;
        }
        let v = match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        };
        if let Some(d) = v {
            vals.push(d);
        }
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 1 < vals.len() {
        let a = vals[i];
        let b = vals[i + 1];
        out.push((a << 2) | (b >> 4));
        if i + 2 < vals.len() {
            let c = vals[i + 2];
            out.push((b << 4) | (c >> 2));
            if i + 3 < vals.len() {
                let d = vals[i + 3];
                out.push((c << 6) | d);
            }
        }
        i += 4;
    }
    out
}

pub(crate) fn is_valid_gemini_base64(input: &str) -> bool {
    if input.is_empty() {
        return false;
    }
    let bytes = input.as_bytes();
    let pad_start = bytes.iter().position(|&b| b == b'=').unwrap_or(bytes.len());
    if pad_start == 0 {
        return false;
    }
    let pad_len = bytes.len() - pad_start;
    if pad_len > 2 || !bytes[pad_start..].iter().all(|&b| b == b'=') {
        return false;
    }
    bytes[..pad_start]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'-'))
}

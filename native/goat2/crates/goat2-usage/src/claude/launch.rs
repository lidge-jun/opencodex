//! The auto-compact window value Claude's launch settings accept.

/// Base-10 integer (optionally with a `k`/`K` or `m`/`M` multiplier suffix) in
/// `100_000..=1_000_000` with no sign or leading zeros.
pub fn valid_auto_compact_window(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('0') {
        return None;
    }
    let (digits, mult) = match trimmed.as_bytes().last().copied() {
        Some(b'k' | b'K') => (&trimmed[..trimmed.len() - 1], 1_000u64),
        Some(b'm' | b'M') => (&trimmed[..trimmed.len() - 1], 1_000_000u64),
        _ => (trimmed, 1u64),
    };
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(mult))
        .filter(|n| (100_000..=1_000_000).contains(n))
}

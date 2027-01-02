use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

pub const MIN_LINK_PORT: u16 = 1024;
pub const MAX_LINK_ROUTES: usize = 8;

const EXPLICIT_ROUTE_MAX_COMMAND: usize = 1024;
const EXPLICIT_ROUTE_MAX_WORDS: usize = 32;
const EXPLICIT_ROUTE_MAX_IDENTITY_FILE: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExplicitRoute {
    pub proxy_command: String,
    pub user: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
}

pub fn is_valid_link_id(value: &str) -> bool {
    let Some(hex) = value.strip_prefix("lnk_") else {
        return false;
    };
    hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_ssh_alias(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 253 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphanumeric() || first == b'_') {
        return false;
    }
    bytes[1..].iter().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'.' | b'_' | b'@' | b'%' | b'+' | b':' | b'[' | b']' | b'-'
            )
    })
}

pub fn is_valid_host_key_fingerprint(value: &str) -> bool {
    let Some((algo, digest)) = value.split_once(':') else {
        return false;
    };
    if algo.is_empty()
        || !algo
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return false;
    }
    (16..=128).contains(&digest.len())
        && digest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

/// Refuses raw secret key shapes so `links.json` only stores key references (`apiKeyId`).
pub fn looks_like_raw_api_key(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.starts_with("ocx_data_")
        || lower.starts_with("ocx_live_")
        || lower.starts_with("ocx_admin_")
        || lower.starts_with("sk-")
        || lower.starts_with("bearer ")
        || lower.starts_with("xoxb-")
        || lower.starts_with("ghp_")
}

pub fn is_valid_api_key_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 256 || looks_like_raw_api_key(value) {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn is_valid_link_port(port: u16) -> bool {
    port >= MIN_LINK_PORT
}

pub fn is_valid_listener_port(port: u16) -> bool {
    port >= 1
}

pub fn is_valid_attempt_token(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_instance_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn validate_explicit_route(route: &ExplicitRoute) -> bool {
    if route.port == 0
        || !is_valid_ssh_user(&route.user)
        || !is_valid_proxy_command(&route.proxy_command)
    {
        return false;
    }
    route
        .identity_file
        .as_deref()
        .is_none_or(is_valid_identity_file)
}

fn is_program_path(value: &str) -> bool {
    value.strip_prefix('/').is_some_and(|rest| {
        rest.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'/' | b'-'))
    })
}

fn is_proxy_word(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let first = bytes[0];
    let first_ok = first.is_ascii_alphanumeric()
        || matches!(first, b'.' | b'_' | b'/' | b':' | b'@' | b'+' | b',' | b'-');
    first_ok
        && bytes[1..].iter().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'.' | b'_' | b'/' | b':' | b'@' | b'+' | b',' | b'=' | b'-'
                )
        })
}

fn is_valid_proxy_command(value: &str) -> bool {
    if value.is_empty() || value.len() > EXPLICIT_ROUTE_MAX_COMMAND {
        return false;
    }
    let words: Vec<&str> = value.split(' ').collect();
    words.len() <= EXPLICIT_ROUTE_MAX_WORDS
        && is_program_path(words[0])
        && words[1..].iter().all(|w| is_proxy_word(w))
}

fn is_valid_ssh_user(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_valid_identity_file(value: &str) -> bool {
    value.len() >= 2
        && value.len() <= EXPLICIT_ROUTE_MAX_IDENTITY_FILE
        && is_program_path(value)
        && value[1..]
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Parses ISO-8601 UTC/offset timestamps into Unix milliseconds for strict schema checks.
pub fn parse_iso8601_timestamp_ms(value: &str) -> Option<i64> {
    if !value.is_ascii() || value.len() < 10 || value.len() > 64 {
        return None;
    }
    let bytes = value.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = parse_fixed_u32(&value[0..4])? as i64;
    let month = parse_fixed_u32(&value[5..7])? as i64;
    let day = parse_fixed_u32(&value[8..10])? as i64;
    if !(1..=12).contains(&month) || !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    let base_days = crate::combo_cooldown::days_from_civil(year, month, day);
    if value.len() == 10 {
        return base_days.checked_mul(86_400_000);
    }
    if bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ' {
        return None;
    }
    if value.len() < 19 || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let hour = parse_fixed_u32(&value[11..13])? as i64;
    let minute = parse_fixed_u32(&value[14..16])? as i64;
    let second = parse_fixed_u32(&value[17..19])? as i64;
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let mut rest = &value[19..];
    let mut millis = 0i64;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len == 0 || digits_len > 9 {
            return None;
        }
        let frac = &after_dot[..digits_len];
        millis = match digits_len {
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            _ => frac[..3].parse::<i64>().ok()?,
        };
        rest = &after_dot[digits_len..];
    }
    let offset_secs = if rest == "Z" || rest == "z" || rest.is_empty() {
        0i64
    } else if rest.len() == 6
        && (rest.starts_with('+') || rest.starts_with('-'))
        && rest.as_bytes()[3] == b':'
    {
        let sign = if rest.starts_with('+') { 1i64 } else { -1i64 };
        let oh = parse_fixed_u32(&rest[1..3])? as i64;
        let om = parse_fixed_u32(&rest[4..6])? as i64;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    let secs = base_days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(offset_secs)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

fn parse_fixed_u32(s: &str) -> Option<u32> {
    s.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| s.parse().ok())
        .flatten()
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Exact port of `src/lib/strict-semver.ts` (SemVer 2.0.0 with unbounded decimal comparison).
#[derive(Debug, Clone)]
pub struct StrictSemver {
    pub raw: String,
    core: [String; 3],
    prerelease: Vec<PrereleaseId>,
}

impl PartialEq for StrictSemver {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for StrictSemver {}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseId {
    Numeric(String),
    Alphanumeric(String),
}

impl StrictSemver {
    pub fn parse(value: &str) -> Option<Self> {
        Self::parse_bounded(value, 128)
    }

    pub fn parse_bounded(value: &str, max_len: usize) -> Option<Self> {
        if value.is_empty() || value.len() > max_len {
            return None;
        }
        let (without_build, build) = match value.split_once('+') {
            Some((left, right)) => (left, Some(right)),
            None => (value, None),
        };
        if let Some(meta) = build
            && !is_valid_build_metadata(meta)
        {
            return None;
        }
        let (core_str, pre_str) = match without_build.split_once('-') {
            Some((left, right)) => (left, Some(right)),
            None => (without_build, None),
        };
        let mut core_iter = core_str.split('.');
        let major = core_iter.next()?;
        let minor = core_iter.next()?;
        let patch = core_iter.next()?;
        if core_iter.next().is_some()
            || !is_canonical_numeric(major)
            || !is_canonical_numeric(minor)
            || !is_canonical_numeric(patch)
        {
            return None;
        }
        let mut prerelease = Vec::new();
        if let Some(pre) = pre_str {
            if pre.is_empty() {
                return None;
            }
            for part in pre.split('.') {
                if part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return None;
                }
                if part.bytes().all(|b| b.is_ascii_digit()) {
                    if !is_canonical_numeric(part) {
                        return None;
                    }
                    prerelease.push(PrereleaseId::Numeric(part.to_owned()));
                } else {
                    prerelease.push(PrereleaseId::Alphanumeric(part.to_owned()));
                }
            }
        }
        Some(Self {
            raw: value.to_owned(),
            core: [major.to_owned(), minor.to_owned(), patch.to_owned()],
            prerelease,
        })
    }
}

impl Ord for StrictSemver {
    fn cmp(&self, other: &Self) -> Ordering {
        for i in 0..3 {
            let ord = cmp_decimal_str(&self.core[i], &other.core[i]);
            if ord != Ordering::Equal {
                return ord;
            }
        }
        match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (a, b) in self.prerelease.iter().zip(other.prerelease.iter()) {
                    let ord = match (a, b) {
                        (PrereleaseId::Numeric(x), PrereleaseId::Numeric(y)) => {
                            cmp_decimal_str(x, y)
                        }
                        (PrereleaseId::Numeric(_), PrereleaseId::Alphanumeric(_)) => Ordering::Less,
                        (PrereleaseId::Alphanumeric(_), PrereleaseId::Numeric(_)) => {
                            Ordering::Greater
                        }
                        (PrereleaseId::Alphanumeric(x), PrereleaseId::Alphanumeric(y)) => x.cmp(y),
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                self.prerelease.len().cmp(&other.prerelease.len())
            }
        }
    }
}

impl PartialOrd for StrictSemver {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn is_canonical_numeric(part: &str) -> bool {
    !part.is_empty()
        && part.bytes().all(|b| b.is_ascii_digit())
        && (part.len() == 1 || !part.starts_with('0'))
}

fn is_valid_build_metadata(meta: &str) -> bool {
    !meta.is_empty()
        && meta.split('.').all(|part| {
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn cmp_decimal_str(a: &str, b: &str) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};

use super::crypto_codec::{
    base64url_decode_no_pad, base64url_encode_no_pad, constant_time_eq, hex_decode_lower,
    hmac_sha256_hex,
};
use super::validation::{is_valid_api_key_id, is_valid_link_id, is_valid_sha256_hex};

pub const LINK_RELAY_ACP_QUOTA_HEADER: &str = "x-opencodex-link-acp-quota";
pub const LINK_RELAY_ACP_QUOTA_PROOF_HEADER: &str = "x-opencodex-link-acp-quota-proof";
pub const CHILD_ACP_QUOTA_SCHEMA: &str = "ocx.child.acp_quota/1";
pub const MAX_CHILD_ACP_QUOTA_BYTES: usize = 4_096;
pub const MAX_CHILD_ACP_QUOTA_LINKS: usize = 256;
pub const CHILD_ACP_QUOTA_FRESH_MS: i64 = 5 * 60_000;

const MAX_GROUPS: usize = 8;
const MAX_BUCKETS: usize = 8;
const MAX_PROVIDER_CHARS: usize = 64;
const MAX_NAME_CHARS: usize = 80;
const MAX_DETAIL_CHARS: usize = 160;
const MAX_EPOCH_MS: u64 = 8_640_000_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    Ok,
    NeedsLogin,
    NotEligible,
    Unavailable,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    AgyUsageJson,
    AgyPrintUsage,
    ClaudeGetUsage,
    CodexRateLimits,
    GrokBillingCredits,
    MuseUsageRead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaFamily {
    Gemini,
    ClaudeGpt,
    Grok,
    Muse,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaWindow {
    FiveHour,
    Weekly,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildAcpQuotaBucket {
    pub id: String,
    pub window: QuotaWindow,
    pub remaining_fraction: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildAcpQuotaGroup {
    pub family: QuotaFamily,
    pub name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub informational: bool,
    pub buckets: Vec<ChildAcpQuotaBucket>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildAcpQuotaAdvert {
    pub schema: String,
    pub provider: String,
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<QuotaSource>,
    pub checked_at_ms: u64,
    #[serde(default)]
    pub groups: Vec<ChildAcpQuotaGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl ChildAcpQuotaAdvert {
    pub fn validate(&self) -> bool {
        if self.schema != CHILD_ACP_QUOTA_SCHEMA
            || !is_bounded_text(&self.provider, MAX_PROVIDER_CHARS)
            || self.provider.is_empty()
            || self.checked_at_ms > MAX_EPOCH_MS
            || self.groups.len() > MAX_GROUPS
            || (self.status != QuotaStatus::Ok && !self.groups.is_empty())
        {
            return false;
        }
        if let Some(detail) = &self.detail
            && !is_bounded_text(detail, MAX_DETAIL_CHARS)
        {
            return false;
        }
        for group in &self.groups {
            if !is_bounded_text(&group.name, MAX_NAME_CHARS) || group.buckets.len() > MAX_BUCKETS {
                return false;
            }
            for bucket in &group.buckets {
                if bucket.id.is_empty()
                    || !is_bounded_text(&bucket.id, MAX_NAME_CHARS)
                    || !bucket.remaining_fraction.is_finite()
                    || !(0.0..=1.0).contains(&bucket.remaining_fraction)
                    || bucket.reset_at_ms.is_some_and(|ms| ms > MAX_EPOCH_MS)
                {
                    return false;
                }
            }
        }
        true
    }
}

fn is_bounded_text(value: &str, max_chars: usize) -> bool {
    value.chars().count() <= max_chars && !value.chars().any(char::is_control)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChildAcpQuotaStatus {
    pub provider: String,
    pub status: QuotaStatus,
    pub source: Option<QuotaSource>,
    pub detail: Option<String>,
    pub groups: Vec<ChildAcpQuotaGroup>,
    pub received_at_ms: i64,
    pub age_ms: i64,
    pub fresh: bool,
}

pub fn encode_child_acp_quota(advert: &ChildAcpQuotaAdvert) -> Option<String> {
    if !advert.validate() {
        return None;
    }
    let json = serde_json::to_vec(advert).ok()?;
    let encoded = base64url_encode_no_pad(&json);
    (!encoded.is_empty() && encoded.len() <= MAX_CHILD_ACP_QUOTA_BYTES).then_some(encoded)
}

pub fn decode_child_acp_quota(encoded: &str) -> Option<ChildAcpQuotaAdvert> {
    if encoded.is_empty() || encoded.len() > MAX_CHILD_ACP_QUOTA_BYTES {
        return None;
    }
    let bytes = base64url_decode_no_pad(encoded)?;
    let text = std::str::from_utf8(&bytes).ok()?;
    let advert: ChildAcpQuotaAdvert = serde_json::from_str(text).ok()?;
    advert.validate().then_some(advert)
}

/// HMAC-SHA256 matching `childAcpQuotaProof` (`src/link/child-quota-advert.ts`) and `ocx-child`.
pub fn child_acp_quota_proof(
    fingerprint_hex: &str,
    key_id: &str,
    link_id: &str,
    nonce: &str,
    encoded: &str,
) -> Option<String> {
    if !is_valid_sha256_hex(fingerprint_hex)
        || !is_valid_api_key_id(key_id)
        || !is_valid_link_id(link_id)
        || !is_valid_sha256_hex(nonce)
        || encoded.is_empty()
        || encoded.len() > MAX_CHILD_ACP_QUOTA_BYTES
        || !encoded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let key = hex_decode_lower(fingerprint_hex)?;
    Some(hmac_sha256_hex(
        &key,
        &[
            b"opencodex-link-acp-quota-v1\0",
            key_id.as_bytes(),
            b"\0",
            link_id.as_bytes(),
            b"\0",
            nonce.as_bytes(),
            b"\0",
            encoded.as_bytes(),
        ],
    ))
}

pub fn verify_child_acp_quota_headers(
    headers: &[(String, String)],
    fingerprint_hex: &str,
    key_id: &str,
    link_id: &str,
    nonce: &str,
) -> Option<ChildAcpQuotaAdvert> {
    let encoded = single_header(headers, LINK_RELAY_ACP_QUOTA_HEADER)?;
    let proof = single_header(headers, LINK_RELAY_ACP_QUOTA_PROOF_HEADER)?;
    let expected = child_acp_quota_proof(fingerprint_hex, key_id, link_id, nonce, encoded)?;
    if !is_valid_sha256_hex(proof) || !constant_time_eq(proof.as_bytes(), expected.as_bytes()) {
        return None;
    }
    decode_child_acp_quota(encoded)
}

fn single_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut matches = headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name));
    let first = matches.next()?;
    matches.next().is_none().then_some(first.1.as_str())
}

/// Home-side in-memory book preserving every Child-reported quota snapshot verbatim (display-only).
#[derive(Debug, Default)]
pub struct ChildQuotaBook {
    entries: BTreeMap<String, (ChildAcpQuotaAdvert, i64)>,
    lru_order: VecDeque<String>,
}

impl ChildQuotaBook {
    pub fn record(
        &mut self,
        link_id: impl Into<String>,
        advert: ChildAcpQuotaAdvert,
        now_ms: i64,
    ) -> bool {
        if !advert.validate() {
            return false;
        }
        let link_id = link_id.into();
        self.lru_order.retain(|id| id != &link_id);
        self.entries.insert(link_id.clone(), (advert, now_ms));
        self.lru_order.push_back(link_id);
        while self.entries.len() > MAX_CHILD_ACP_QUOTA_LINKS {
            if let Some(evicted) = self.lru_order.pop_front() {
                self.entries.remove(&evicted);
            }
        }
        true
    }

    pub fn status(&self, link_id: &str, now_ms: i64) -> Option<ChildAcpQuotaStatus> {
        let (advert, received_at_ms) = self.entries.get(link_id)?;
        let age = now_ms.saturating_sub(*received_at_ms);
        Some(ChildAcpQuotaStatus {
            provider: advert.provider.clone(),
            status: advert.status,
            source: advert.source,
            detail: advert.detail.clone(),
            groups: advert.groups.clone(),
            received_at_ms: *received_at_ms,
            age_ms: age.max(0),
            fresh: (0..=CHILD_ACP_QUOTA_FRESH_MS).contains(&age),
        })
    }

    pub fn forget(&mut self, link_id: &str) {
        self.entries.remove(link_id);
        self.lru_order.retain(|id| id != link_id);
    }

    pub fn retain(&mut self, live_link_ids: &BTreeSet<String>) {
        self.entries.retain(|id, _| live_link_ids.contains(id));
        self.lru_order.retain(|id| live_link_ids.contains(id));
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

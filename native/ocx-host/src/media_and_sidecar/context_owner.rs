//! Per-principal, per-destination context-session ownership registry (P14-48).
//!
//! Mirrors `src/codex/context-owner.ts`.

use std::collections::HashMap;
use std::fmt::Write as _;

use crate::attestation::hmac_sha256;
use crate::media_and_sidecar::images_artifacts::parse_url_basic;

pub const CONTEXT_OWNER_TTL_MS: i64 = 24 * 60 * 60_000;
pub const CONTEXT_OWNER_MAX_ENTRIES: usize = 2048;
pub const CONTEXT_OWNER_MAX_BYTES: usize = 1024 * 1024;

pub fn is_valid_context_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextOwnerKind {
    Stored,
    Caller,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextSessionOwner {
    pub kind: ContextOwnerKind,
    pub account_id: Option<String>,
    pub physical_identity: Option<String>,
    pub user_identity: Option<String>,
    pub caller_credential_identity: String,
    pub ambiguous: bool,
}

#[derive(Debug, Clone)]
pub struct ContextOwnerObservation {
    pub principal_id: String,
    pub root_session_id: String,
    pub destination_url: String,
    pub kind: ContextOwnerKind,
    pub account_id: Option<String>,
    pub chatgpt_account_id: Option<String>,
    pub stable_user_id: Option<String>,
    pub user_claim_conflict: bool,
    pub outbound_bearer: String,
}

#[derive(Debug, Clone)]
pub struct ContextOutboundEvidence<'a> {
    pub chatgpt_account_id: Option<&'a str>,
    pub stable_user_id: Option<&'a str>,
    pub user_claim_conflict: bool,
    pub outbound_bearer: &'a str,
}

struct OwnerEntry {
    owner: ContextSessionOwner,
    destination_digest: String,
    touched_at_ms: i64,
    approx_bytes: usize,
    seq: u64,
}

pub struct ContextSessionOwnerStore {
    salt: [u8; 32],
    entries: HashMap<String, OwnerEntry>,
    total_bytes: usize,
    next_seq: u64,
}

impl ContextSessionOwnerStore {
    pub fn new() -> Result<Self, String> {
        let mut salt = [0u8; 32];
        getrandom::fill(&mut salt).map_err(|e| format!("OS CSPRNG failure: {e}"))?;
        Ok(Self::with_salt(salt))
    }

    pub fn with_salt(salt: [u8; 32]) -> Self {
        Self {
            salt,
            entries: HashMap::new(),
            total_bytes: 0,
            next_seq: 1,
        }
    }

    fn digest(&self, domain: &str, value: &str) -> String {
        let mut msg = Vec::with_capacity(domain.len() + 1 + value.len());
        msg.extend_from_slice(domain.as_bytes());
        msg.push(0);
        msg.extend_from_slice(value.as_bytes());
        let mac = hmac_sha256(&self.salt, &msg);
        let mut out = String::with_capacity(64);
        for b in mac {
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }

    fn destination_digest(&self, destination: &str) -> Option<String> {
        if destination.is_empty() || destination.len() > 4096 || destination.contains('#') {
            return None;
        }
        let parsed = parse_url_basic(destination)?;
        if (parsed.scheme != "http" && parsed.scheme != "https") || parsed.has_credentials {
            return None;
        }
        let trimmed = destination.trim();
        let after_scheme = trimmed.split_once("://")?.1;
        let auth_end = after_scheme
            .find(['/', '\\', '?', '#'])
            .unwrap_or(after_scheme.len());
        let authority = after_scheme[..auth_end].to_ascii_lowercase();
        let normalized_auth = match (
            parsed.scheme.as_str(),
            authority.strip_suffix(":80"),
            authority.strip_suffix(":443"),
        ) {
            ("http", Some(h), _) => h.to_string(),
            ("https", _, Some(h)) => h.to_string(),
            _ => authority,
        };
        let rest = after_scheme[auth_end..].trim_end_matches('/');
        let canonical = format!("{}://{normalized_auth}{rest}", parsed.scheme);
        Some(self.digest("destination", &canonical))
    }

    fn caller_credential_digest(&self, bearer: &str, account_id: Option<&str>) -> Option<String> {
        if bearer.is_empty()
            || bearer.len() > 32_768
            || bearer.bytes().any(|b| b.is_ascii_whitespace())
        {
            return None;
        }
        if let Some(acc) = account_id
            && !is_valid_context_id(acc)
        {
            return None;
        }
        let serialized = serde_json::to_string(&(bearer, account_id)).ok()?;
        Some(self.digest("caller-credential", &serialized))
    }

    fn sweep(&mut self, now_ms: i64) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| {
                now_ms < e.touched_at_ms || now_ms - e.touched_at_ms >= CONTEXT_OWNER_TTL_MS
            })
            .map(|(k, _)| k.clone())
            .collect();
        for k in expired {
            if let Some(removed) = self.entries.remove(&k) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }
    }

    fn same_owner_identity(prior: &ContextSessionOwner, next: &ContextSessionOwner) -> bool {
        if prior.kind != next.kind || prior.physical_identity != next.physical_identity {
            return false;
        }
        match (&prior.user_identity, &next.user_identity) {
            (Some(a), Some(b)) => a == b,
            _ => prior.caller_credential_identity == next.caller_credential_identity,
        }
    }

    pub fn record(&mut self, obs: &ContextOwnerObservation, now_ms: i64) {
        if obs.principal_id.is_empty() || !is_valid_context_id(&obs.root_session_id) {
            return;
        }
        let Some(dest_digest) = self.destination_digest(&obs.destination_url) else {
            return;
        };
        let Some(cred_digest) =
            self.caller_credential_digest(&obs.outbound_bearer, obs.chatgpt_account_id.as_deref())
        else {
            return;
        };
        let key = self.digest(
            "root-session",
            &format!("{}\0{}", obs.principal_id, obs.root_session_id),
        );
        if obs.user_claim_conflict {
            if let Some(existing) = self.entries.get_mut(&key)
                && !existing.owner.ambiguous
            {
                existing.owner.ambiguous = true;
                existing.touched_at_ms = now_ms;
            }
            return;
        }
        let physical = obs
            .chatgpt_account_id
            .as_deref()
            .filter(|a| is_valid_context_id(a))
            .map(|a| self.digest("physical-account", a));
        if obs.kind == ContextOwnerKind::Stored
            && (physical.is_none() || !obs.account_id.as_deref().is_some_and(is_valid_context_id))
        {
            return;
        }
        let user_identity = obs
            .stable_user_id
            .as_deref()
            .filter(|u| !u.is_empty())
            .map(|u| self.digest("native-user", u));

        let mut owner = ContextSessionOwner {
            kind: obs.kind,
            account_id: obs.account_id.clone(),
            physical_identity: physical,
            user_identity,
            caller_credential_identity: cred_digest,
            ambiguous: false,
        };
        self.sweep(now_ms);
        let owner_dest = if let Some(prior) = self.entries.get(&key) {
            if prior.owner.ambiguous
                || prior.destination_digest != dest_digest
                || !Self::same_owner_identity(&prior.owner, &owner)
            {
                owner = ContextSessionOwner {
                    ambiguous: true,
                    ..prior.owner.clone()
                };
            }
            prior.destination_digest.clone()
        } else {
            dest_digest
        };
        let approx_bytes = key.len() + owner_dest.len() + 256;
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.approx_bytes);
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.entries.insert(
            key,
            OwnerEntry {
                owner,
                destination_digest: owner_dest,
                touched_at_ms: now_ms,
                approx_bytes,
                seq,
            },
        );
        self.total_bytes += approx_bytes;
        while self.entries.len() > CONTEXT_OWNER_MAX_ENTRIES
            || self.total_bytes > CONTEXT_OWNER_MAX_BYTES
        {
            let oldest_key = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.seq)
                .map(|(k, _)| k.clone());
            let Some(k) = oldest_key else { break };
            if let Some(removed) = self.entries.remove(&k) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }
    }

    pub fn get(
        &mut self,
        principal_id: &str,
        session_id: &str,
        destination_url: &str,
        now_ms: i64,
    ) -> Option<ContextSessionOwner> {
        if principal_id.is_empty() || !is_valid_context_id(session_id) {
            return None;
        }
        let dest_digest = self.destination_digest(destination_url)?;
        self.sweep(now_ms);
        let key = self.digest("root-session", &format!("{principal_id}\0{session_id}"));
        let entry = self.entries.get_mut(&key)?;
        if entry.destination_digest != dest_digest {
            return None;
        }
        entry.touched_at_ms = now_ms;
        entry.seq = self.next_seq;
        self.next_seq += 1;
        Some(entry.owner.clone())
    }

    pub fn matches_outbound(
        &self,
        owner: &ContextSessionOwner,
        evidence: &ContextOutboundEvidence<'_>,
    ) -> bool {
        if owner.ambiguous || evidence.user_claim_conflict {
            return false;
        }
        let phys = evidence
            .chatgpt_account_id
            .filter(|a| is_valid_context_id(a))
            .map(|a| self.digest("physical-account", a));
        if owner.physical_identity != phys {
            return false;
        }
        let user = evidence
            .stable_user_id
            .filter(|u| !u.is_empty())
            .map(|u| self.digest("native-user", u));
        if owner.user_identity != user {
            return false;
        }
        if owner.kind == ContextOwnerKind::Stored && owner.user_identity.is_some() {
            return true;
        }
        self.caller_credential_digest(evidence.outbound_bearer, evidence.chatgpt_account_id)
            .is_some_and(|d| d == owner.caller_credential_identity)
    }
}

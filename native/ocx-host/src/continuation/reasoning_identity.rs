use std::collections::HashMap;
use std::io;

use crate::attestation::hmac_sha256;
use crate::secret::constant_time_eq_bytes;

use super::owner::valid_replay_owner_key;
use super::private_fs::{csprng_bytes, hex_encode, sha256_hex, sha256_parts_hex};

const CREDENTIAL_HEADER_NAMES: [&str; 13] = [
    "authorization",
    "api-key",
    "chatgpt-account-id",
    "cookie",
    "openai-organization",
    "openai-project",
    "proxy-authorization",
    "x-api-key",
    "x-api-token",
    "x-auth-token",
    "x-goog-api-key",
    "x-openai-organization",
    "x-openai-project",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeReasoningOwner {
    pub destination: String,
    pub credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReasoningReplayIdentity {
    pub provider_name: String,
    pub provider_destination_identity: String,
    pub provider_destination_durable_identity: Option<String>,
    pub adapter_name: String,
    pub model_id: String,
    pub credential_identity: String,
    pub credential_durable_identity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReasoningReplayScope {
    pub client_principal_id: Option<String>,
    pub client_thread_id: Option<String>,
    pub current: Option<ReasoningReplayIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialKind {
    Key,
    OAuth,
    Codex,
}

impl CredentialKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::OAuth => "oauth",
            Self::Codex => "codex",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CodexCredentialArgs<'a> {
    pub authorization: Option<&'a str>,
    pub chatgpt_account_id: Option<&'a str>,
    pub account_id: Option<&'a str>,
    pub credential_generation: Option<&'a str>,
    pub writer_generation: Option<&'a str>,
    pub headers: Option<&'a HashMap<String, String>>,
}

pub(crate) fn non_empty(value: Option<&str>) -> Option<&str> {
    let s = value?;
    (!s.trim().is_empty()).then_some(s)
}

pub fn native_reasoning_tag(
    owner: Option<&NativeReasoningOwner>,
    blob: &str,
    salt: Option<&[u8]>,
) -> Option<String> {
    let owner = owner?;
    let salt = salt.filter(|s| s.len() >= 16)?;
    if blob.is_empty() {
        return None;
    }
    let blob_hash = sha256_hex(blob.as_bytes());
    let tuple = serde_json::to_string(&[&owner.destination, &owner.credential, &blob_hash]).ok()?;
    let mut msg = Vec::with_capacity(17 + tuple.len());
    msg.extend_from_slice(b"native-reasoning\0");
    msg.extend_from_slice(tuple.as_bytes());
    Some(hex_encode(&hmac_sha256(salt, &msg)))
}

pub fn native_reasoning_tag_matches(expected: Option<&str>, presented: Option<&str>) -> bool {
    let (Some(exp), Some(pres)) = (expected, presented) else {
        return false;
    };
    if !valid_replay_owner_key(exp) || !valid_replay_owner_key(pres) {
        return false;
    }
    constant_time_eq_bytes(exp.as_bytes(), pres.as_bytes())
}

pub fn reasoning_ciphertext_fingerprint(blob: &str) -> String {
    sha256_parts_hex(&[b"reasoning-ciphertext\0", blob.as_bytes()])
}

pub(crate) fn credential_header_overrides(
    headers: Option<&HashMap<String, String>>,
) -> Vec<(String, String)> {
    let Some(map) = headers else {
        return Vec::new();
    };
    let mut pairs: Vec<(String, String)> = map
        .iter()
        .filter_map(|(name, value)| {
            let lowered = name.trim().to_ascii_lowercase();
            if CREDENTIAL_HEADER_NAMES.contains(&lowered.as_str()) && !value.trim().is_empty() {
                Some((lowered, value.clone()))
            } else {
                None
            }
        })
        .collect();
    pairs.sort_by(|a, b| {
        a.0.cmp(&b.0).then_with(|| {
            a.1.to_ascii_lowercase()
                .cmp(&b.1.to_ascii_lowercase())
                .then_with(|| a.1.cmp(&b.1))
        })
    });
    pairs
}

pub fn durable_replay_destination_identity(base_url: Option<&str>) -> Option<String> {
    let raw = non_empty(base_url)?;
    let canonical = raw.trim().trim_end_matches('/');
    Some(format!(
        "destination:{}",
        sha256_parts_hex(&[b"destination\0", canonical.as_bytes()])
    ))
}

pub fn durable_replay_credential_identity(
    kind: CredentialKind,
    material: Option<&str>,
    headers: Option<&HashMap<String, String>>,
    salt: Option<&[u8]>,
) -> Option<String> {
    let material = non_empty(material)?;
    let salt = salt.filter(|s| s.len() >= 16)?;
    let overrides = credential_header_overrides(headers);
    let tuple = serde_json::to_string(&(material, overrides)).ok()?;
    let mut msg = Vec::with_capacity(20 + tuple.len());
    msg.extend_from_slice(b"credential\0");
    msg.extend_from_slice(kind.as_str().as_bytes());
    msg.push(0);
    msg.extend_from_slice(tuple.as_bytes());
    Some(format!(
        "credential:{}",
        hex_encode(&hmac_sha256(salt, &msg))
    ))
}

#[derive(Debug, Clone)]
pub struct ReasoningIdentityHasher {
    key: [u8; 32],
}

impl ReasoningIdentityHasher {
    pub fn new() -> io::Result<Self> {
        let mut key = [0u8; 32];
        csprng_bytes(&mut key)?;
        Ok(Self { key })
    }

    pub fn from_key_for_tests(key: [u8; 32]) -> Self {
        Self { key }
    }

    fn process_local_identity(&self, domain: &str, material: &str) -> String {
        let mut msg = Vec::with_capacity(domain.len() + 1 + material.len());
        msg.extend_from_slice(domain.as_bytes());
        msg.push(0);
        msg.extend_from_slice(material.as_bytes());
        hex_encode(&hmac_sha256(&self.key, &msg))
    }

    pub fn destination_identity(&self, base_url: Option<&str>) -> Option<String> {
        let raw = non_empty(base_url)?;
        let canonical = raw.trim().trim_end_matches('/');
        Some(format!(
            "destination:{}",
            self.process_local_identity("destination", canonical)
        ))
    }

    pub fn credential_identity(
        &self,
        kind: CredentialKind,
        material: Option<&str>,
        headers: Option<&HashMap<String, String>>,
    ) -> Option<String> {
        let material = non_empty(material)?;
        let overrides = credential_header_overrides(headers);
        let payload = serde_json::to_string(&(material, overrides)).ok()?;
        let domain = format!("credential:{}", kind.as_str());
        Some(format!(
            "{}:{}",
            kind.as_str(),
            self.process_local_identity(&domain, &payload)
        ))
    }

    pub fn codex_credential_identity(&self, args: &CodexCredentialArgs<'_>) -> Option<String> {
        let overrides = credential_header_overrides(args.headers);
        let configured_auth = overrides
            .iter()
            .find(|(name, _)| name == "authorization")
            .map(|(_, v)| v.as_str());
        let authorization = non_empty(args.authorization).or(configured_auth)?;
        let material = serde_json::to_string(&[
            authorization,
            non_empty(args.chatgpt_account_id).unwrap_or(""),
            non_empty(args.account_id).unwrap_or(""),
            args.credential_generation.unwrap_or(""),
            args.writer_generation.unwrap_or(""),
        ])
        .ok()?;
        self.credential_identity(CredentialKind::Codex, Some(&material), args.headers)
    }

    pub fn oauth_credential_identity(
        &self,
        account_id: Option<&str>,
        generation: Option<&str>,
        headers: Option<&HashMap<String, String>>,
    ) -> Option<String> {
        let acct = non_empty(account_id)?;
        let generation_id = non_empty(generation)?;
        let material = format!("{acct}\0{generation_id}");
        self.credential_identity(CredentialKind::OAuth, Some(&material), headers)
    }

    pub fn key_credential_identity(
        &self,
        api_key: Option<&str>,
        headers: Option<&HashMap<String, String>>,
    ) -> Option<String> {
        let key = non_empty(api_key)?;
        self.credential_identity(CredentialKind::Key, Some(key), headers)
    }
}

pub(crate) fn tuple_for_identity(id: &ReasoningReplayIdentity) -> Option<[&str; 5]> {
    Some([
        non_empty(Some(&id.provider_name))?,
        non_empty(Some(&id.provider_destination_identity))?,
        non_empty(Some(&id.adapter_name))?,
        non_empty(Some(&id.model_id))?,
        non_empty(Some(&id.credential_identity))?,
    ])
}

pub(crate) fn tuple_for_serving_identity(id: &ReasoningReplayIdentity) -> Option<[&str; 5]> {
    Some([
        non_empty(Some(&id.provider_name))?,
        non_empty(id.provider_destination_durable_identity.as_deref())?,
        non_empty(Some(&id.adapter_name))?,
        non_empty(Some(&id.model_id))?,
        non_empty(id.credential_durable_identity.as_deref())?,
    ])
}

pub fn bind_reasoning_replay_scope(
    scope: &mut ReasoningReplayScope,
    identity: Option<ReasoningReplayIdentity>,
) {
    let Some(id) = identity else {
        scope.current = None;
        return;
    };
    if non_empty(scope.client_thread_id.as_deref()).is_none() || tuple_for_identity(&id).is_none() {
        scope.current = None;
        return;
    }
    scope.current = Some(id);
}

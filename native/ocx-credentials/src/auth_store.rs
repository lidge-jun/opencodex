use crate::error::CredentialError;
use crate::fs_atomic::{
    PathPresence, atomic_write_0600_durable, harden_file_0600, inspect_private_file,
};
use crate::hash::{credential_generation, credential_grant, new_account_id, used_token_digest};
use crate::lock::{DEFAULT_STORE_LOCK_TIMEOUT, acquire_store_lock};
use crate::ownership::{OwnershipClaim, hold_shared_ownership};
use crate::redaction::REDACTED_LITERAL;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const AUTH_STORE_FILENAME: &str = "auth.json";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthCredentials {
    pub refresh: String,
    pub access: String,
    pub expires: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(rename = "accountId", skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(rename = "organizationName", skip_serializing_if = "Option::is_none")]
    pub organization_name: Option<String>,
    #[serde(rename = "projectId", skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(rename = "apiBaseUrl", skip_serializing_if = "Option::is_none")]
    pub api_base_url: Option<String>,
    #[serde(rename = "githubCopilotHost", skip_serializing_if = "Option::is_none")]
    pub github_copilot_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workbuddy: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub m365: Option<Value>,
    #[serde(rename = "anthropicIdentity", skip_serializing_if = "Option::is_none")]
    pub anthropic_identity: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl fmt::Debug for OAuthCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthCredentials")
            .field("refresh", &REDACTED_LITERAL)
            .field("access", &REDACTED_LITERAL)
            .field("expires", &self.expires)
            .field("email", &self.email)
            .field("account_id", &self.account_id)
            .field("source", &self.source)
            .field("plan", &self.plan)
            .field("github_copilot_host", &self.github_copilot_host)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthAccount {
    pub id: String,
    pub login_id: Option<String>,
    pub credential: OAuthCredentials,
    pub needs_reauth: bool,
    pub needs_verification: bool,
    pub paused: bool,
    pub generation: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthAccountSet {
    pub active_account_id: String,
    pub accounts: Vec<AuthAccount>,
}

#[derive(Clone)]
pub struct AuthStoreSnapshot {
    pub raw: Map<String, Value>,
    pub providers: BTreeMap<String, AuthAccountSet>,
}

impl fmt::Debug for AuthStoreSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let raw_keys: Vec<&str> = self.raw.keys().map(String::as_str).collect();
        f.debug_struct("AuthStoreSnapshot")
            .field("providers", &self.providers)
            .field("raw_keys", &raw_keys)
            .finish()
    }
}

impl AuthStoreSnapshot {
    pub fn find_account(&self, provider: &str, account_id: &str) -> Option<&AuthAccount> {
        self.providers
            .get(provider)?
            .accounts
            .iter()
            .find(|acc| acc.id == account_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthCasOutcome {
    Applied { new_generation: String },
    AlreadyApplied { generation: String },
    AccountMissing,
    GenerationMismatch { current_generation: String },
}

pub fn auth_store_path(home: &Path) -> PathBuf {
    home.join(AUTH_STORE_FILENAME)
}

fn parse_i64_field(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    value.as_f64().and_then(|f| {
        if f.is_finite() && f.fract() == 0.0 {
            Some(f as i64)
        } else {
            None
        }
    })
}

fn parse_credential(value: &Value) -> Option<OAuthCredentials> {
    let obj = value.as_object()?;
    let refresh = obj.get("refresh")?.as_str()?.to_owned();
    let access = obj.get("access")?.as_str()?.to_owned();
    let expires = parse_i64_field(obj.get("expires")?)?;
    let mut extra = Map::new();
    for (k, v) in obj {
        if !matches!(
            k.as_str(),
            "refresh"
                | "access"
                | "expires"
                | "email"
                | "accountId"
                | "source"
                | "plan"
                | "organizationName"
                | "projectId"
                | "apiBaseUrl"
                | "githubCopilotHost"
                | "workbuddy"
                | "m365"
                | "anthropicIdentity"
        ) {
            extra.insert(k.clone(), v.clone());
        }
    }
    Some(OAuthCredentials {
        refresh,
        access,
        expires,
        email: obj
            .get("email")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        account_id: obj
            .get("accountId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        source: obj
            .get("source")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        plan: obj
            .get("plan")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        organization_name: obj
            .get("organizationName")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        project_id: obj
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        api_base_url: obj
            .get("apiBaseUrl")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        github_copilot_host: obj
            .get("githubCopilotHost")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        workbuddy: obj.get("workbuddy").filter(|v| v.is_object()).cloned(),
        m365: obj.get("m365").filter(|v| v.is_object()).cloned(),
        anthropic_identity: obj
            .get("anthropicIdentity")
            .filter(|v| v.is_object())
            .cloned(),
        extra,
    })
}

fn parse_used_token_pause(rev: &str) -> Option<(&str, bool, bool, &str)> {
    let rest = rev.strip_prefix("ocx-used-token:")?;
    let mut parts = rest.splitn(3, ':');
    let digest = parts.next()?;
    let flags = parts.next()?;
    let orig = parts.next()?;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let (real_needs_login, by_user) = match flags {
        "" => (false, false),
        "l" => (true, false),
        "p" => (false, true),
        "lp" => (true, true),
        _ => return None,
    };
    Some((digest, real_needs_login, by_user, orig))
}

fn effective_needs_reauth(account_obj: &Map<String, Value>, refresh: &str) -> bool {
    let mut needs_reauth = account_obj
        .get("needsReauth")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(rev) = account_obj.get("pauseRevision").and_then(Value::as_str)
        && let Some((digest, real_needs_login, _by_user, _orig)) = parse_used_token_pause(rev)
        && digest == used_token_digest(refresh)
        && !real_needs_login
    {
        needs_reauth = false;
    }
    needs_reauth
}

fn parse_account_entry(entry: &Value) -> Result<Option<AuthAccount>, CredentialError> {
    let Some(obj) = entry.as_object() else {
        return Ok(None);
    };
    let Some(id) = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let Some(cred_val) = obj.get("credential") else {
        return Ok(None);
    };
    let Some(credential) = parse_credential(cred_val) else {
        return Ok(None);
    };
    let generation = credential_generation(&credential)?;
    let login_id = obj
        .get("loginId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut needs_reauth = obj
        .get("needsReauth")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let needs_verification = obj
        .get("needsReauthReason")
        .and_then(Value::as_str)
        .is_some_and(|r| r == "verify_account");
    let mut paused = obj.get("paused").and_then(Value::as_bool).unwrap_or(false);

    // Strip synthetic used-token pause shim written for pre-OCP1 releases (withoutUsedTokenPause).
    if let Some(rev) = obj.get("pauseRevision").and_then(Value::as_str)
        && let Some((digest, real_needs_login, by_user, _orig)) = parse_used_token_pause(rev)
    {
        if !by_user {
            paused = false;
        }
        if digest == used_token_digest(&credential.refresh) && !real_needs_login {
            needs_reauth = false;
        }
    }

    Ok(Some(AuthAccount {
        id: id.to_owned(),
        login_id,
        credential,
        needs_reauth,
        needs_verification,
        paused,
        generation,
    }))
}

pub fn read_auth_store(home: &Path) -> Result<AuthStoreSnapshot, CredentialError> {
    let path = auth_store_path(home);
    match inspect_private_file(&path) {
        Ok(PathPresence::Absent) => {
            return Ok(AuthStoreSnapshot {
                raw: Map::new(),
                providers: BTreeMap::new(),
            });
        }
        Ok(PathPresence::RegularFile) => {}
        Err(err) => {
            return Err(CredentialError::StoreUnreadable {
                path: path.display().to_string(),
                message: err.to_string(),
            });
        }
    }
    let _ = harden_file_0600(&path);
    let raw_bytes = fs::read(&path).map_err(|err| CredentialError::StoreUnreadable {
        path: path.display().to_string(),
        message: err.to_string(),
    })?;
    let text = std::str::from_utf8(&raw_bytes).map_err(|err| CredentialError::StoreUnreadable {
        path: path.display().to_string(),
        message: format!("invalid utf-8: {err}"),
    })?;
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(text);
    let parsed: Value =
        serde_json::from_str(stripped).map_err(|err| CredentialError::StoreUnreadable {
            path: path.display().to_string(),
            message: format!("invalid json: {err}"),
        })?;
    let Some(root) = parsed.as_object() else {
        return Err(CredentialError::StoreUnreadable {
            path: path.display().to_string(),
            message: "root JSON value is not an object".to_owned(),
        });
    };

    let mut providers = BTreeMap::new();
    for (provider, value) in root {
        let Some(obj) = value.as_object() else {
            continue;
        };
        if let Some(arr) = obj.get("accounts").and_then(Value::as_array) {
            let mut accounts = Vec::with_capacity(arr.len());
            for entry in arr {
                if let Some(account) = parse_account_entry(entry)? {
                    accounts.push(account);
                }
            }
            if !accounts.is_empty() {
                let active = obj
                    .get("activeAccountId")
                    .and_then(Value::as_str)
                    .filter(|id| accounts.iter().any(|acc| acc.id == *id))
                    .unwrap_or(&accounts[0].id)
                    .to_owned();
                providers.insert(
                    provider.clone(),
                    AuthAccountSet {
                        active_account_id: active,
                        accounts,
                    },
                );
            }
        } else if let Some(cred) = parse_credential(value) {
            let id = new_account_id(
                cred.account_id.as_deref(),
                cred.email.as_deref(),
                &cred.refresh,
            );
            let generation = credential_generation(&cred)?;
            providers.insert(
                provider.clone(),
                AuthAccountSet {
                    active_account_id: id.clone(),
                    accounts: vec![AuthAccount {
                        id,
                        login_id: None,
                        credential: cred,
                        needs_reauth: false,
                        needs_verification: false,
                        paused: false,
                        generation,
                    }],
                },
            );
        }
    }

    Ok(AuthStoreSnapshot {
        raw: root.clone(),
        providers,
    })
}

pub fn write_auth_store_atomic(
    home: &Path,
    raw: &Map<String, Value>,
) -> Result<(), CredentialError> {
    let path = auth_store_path(home);
    let mut rendered = serde_json::to_string_pretty(&Value::Object(raw.clone()))
        .map_err(|err| CredentialError::Io(format!("serialize {AUTH_STORE_FILENAME}: {err}")))?;
    rendered.push('\n');
    atomic_write_0600_durable(&path, rendered.as_bytes())
}

pub struct AuthCasUpdate<'a> {
    pub provider: &'a str,
    pub account_id: &'a str,
    pub expected_login_id: Option<&'a str>,
    pub expected_generation: &'a str,
    /// Optional `(issuer, base_grant)` allowing safe CAS retry if another hashed field changed
    /// while the same login still holds the base refresh token.
    pub expected_base_grant: Option<(&'a str, &'a str)>,
    pub new_refresh: &'a str,
    pub new_access: &'a str,
    pub new_expires: i64,
    pub partial: bool,
    pub clear_mark: bool,
    pub needs_login: bool,
    pub extra: Option<&'a Map<String, Value>>,
    pub ownership: Option<&'a OwnershipClaim>,
}

pub fn cas_update_auth_account(
    home: &Path,
    update: &AuthCasUpdate<'_>,
) -> Result<AuthCasOutcome, CredentialError> {
    let _store_lock = acquire_store_lock(home, "auth", DEFAULT_STORE_LOCK_TIMEOUT)?;
    let mut snapshot = read_auth_store(home)?;
    let Some(provider_val) = snapshot.raw.get_mut(update.provider) else {
        return Ok(AuthCasOutcome::AccountMissing);
    };

    if provider_val
        .as_object()
        .is_some_and(|obj| obj.get("accounts").is_none())
        && let Some(current_cred) = parse_credential(provider_val)
    {
        let derived_id = new_account_id(
            current_cred.account_id.as_deref(),
            current_cred.email.as_deref(),
            &current_cred.refresh,
        );
        if derived_id != update.account_id {
            return Ok(AuthCasOutcome::AccountMissing);
        }
        let current_gen = credential_generation(&current_cred)?;
        if update.expected_login_id.is_some() {
            return Ok(AuthCasOutcome::GenerationMismatch {
                current_generation: current_gen,
            });
        }
        let already_matches = current_cred.refresh == update.new_refresh
            && current_cred.access == update.new_access
            && current_cred.expires == update.new_expires
            && !update.needs_login;
        if already_matches {
            return Ok(AuthCasOutcome::AlreadyApplied {
                generation: current_gen,
            });
        }
        let holds_base = update.expected_base_grant.is_some_and(|(issuer, base)| {
            !current_cred.refresh.is_empty()
                && credential_grant(issuer, &current_cred.refresh)
                    .ok()
                    .as_deref()
                    == Some(base)
        });
        if current_gen != update.expected_generation && !holds_base {
            return Ok(AuthCasOutcome::GenerationMismatch {
                current_generation: current_gen,
            });
        }
        let Some(provider_obj) = provider_val.as_object_mut() else {
            return Ok(AuthCasOutcome::AccountMissing);
        };
        provider_obj.insert(
            "refresh".to_owned(),
            Value::String(update.new_refresh.to_owned()),
        );
        provider_obj.insert(
            "access".to_owned(),
            Value::String(update.new_access.to_owned()),
        );
        provider_obj.insert("expires".to_owned(), Value::from(update.new_expires));
        if let Some(extra) = update.extra {
            for (key, value) in extra {
                if !matches!(key.as_str(), "refresh" | "access" | "expires") {
                    provider_obj.insert(key.clone(), value.clone());
                }
            }
        }
        let updated_cred = parse_credential(provider_val).ok_or_else(|| {
            CredentialError::InvalidInput("updated legacy auth credential is invalid".to_owned())
        })?;
        let new_generation = credential_generation(&updated_cred)?;
        if update.needs_login {
            let legacy_cred_val = provider_val.clone();
            let mut account_obj = Map::new();
            account_obj.insert("id".to_owned(), Value::String(derived_id.clone()));
            account_obj.insert("credential".to_owned(), legacy_cred_val);
            account_obj.insert("needsReauth".to_owned(), Value::Bool(true));
            let mut set_obj = Map::new();
            set_obj.insert("activeAccountId".to_owned(), Value::String(derived_id));
            set_obj.insert(
                "accounts".to_owned(),
                Value::Array(vec![Value::Object(account_obj)]),
            );
            *provider_val = Value::Object(set_obj);
        }
        let _ownership_guard = match update.ownership {
            Some(claim) => Some(hold_shared_ownership(home, claim)?),
            None => None,
        };
        write_auth_store_atomic(home, &snapshot.raw)?;
        return Ok(AuthCasOutcome::Applied { new_generation });
    }

    let Some(provider_obj) = provider_val.as_object_mut() else {
        return Ok(AuthCasOutcome::AccountMissing);
    };

    let target_account_obj = if let Some(accounts) = provider_obj
        .get_mut("accounts")
        .and_then(Value::as_array_mut)
    {
        accounts.iter_mut().find_map(|entry| {
            let obj = entry.as_object_mut()?;
            if obj.get("id").and_then(Value::as_str) == Some(update.account_id) {
                Some(obj)
            } else {
                None
            }
        })
    } else {
        None
    };

    let Some(account_obj) = target_account_obj else {
        return Ok(AuthCasOutcome::AccountMissing);
    };

    let current_login_id = account_obj
        .get("loginId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if update.expected_login_id != current_login_id {
        let current_gen = account_obj
            .get("credential")
            .and_then(parse_credential)
            .map(|c| credential_generation(&c))
            .transpose()?
            .unwrap_or_default();
        return Ok(AuthCasOutcome::GenerationMismatch {
            current_generation: current_gen,
        });
    }

    let needs_verification_already =
        account_obj.get("needsReauthReason").and_then(Value::as_str) == Some("verify_account");
    let Some(current_cred) = account_obj.get("credential").and_then(parse_credential) else {
        return Ok(AuthCasOutcome::AccountMissing);
    };
    let needs_reauth_already = effective_needs_reauth(account_obj, &current_cred.refresh);
    let has_synthetic_pause = account_obj
        .get("pauseRevision")
        .and_then(Value::as_str)
        .and_then(parse_used_token_pause)
        .is_some();
    let current_gen = credential_generation(&current_cred)?;

    let already_matches = current_cred.refresh == update.new_refresh
        && current_cred.access == update.new_access
        && current_cred.expires == update.new_expires;
    let should_clear_reauth = update.clear_mark
        && !update.partial
        && !update.needs_login
        && needs_reauth_already
        && !needs_verification_already;
    if already_matches
        && (!update.needs_login || needs_reauth_already)
        && !should_clear_reauth
        && !has_synthetic_pause
    {
        return Ok(AuthCasOutcome::AlreadyApplied {
            generation: current_gen,
        });
    }
    let holds_base = update.expected_base_grant.is_some_and(|(issuer, base)| {
        !current_cred.refresh.is_empty()
            && credential_grant(issuer, &current_cred.refresh)
                .ok()
                .as_deref()
                == Some(base)
    });
    if current_gen != update.expected_generation && !holds_base {
        return Ok(AuthCasOutcome::GenerationMismatch {
            current_generation: current_gen,
        });
    }

    let Some(cred_val) = account_obj.get_mut("credential") else {
        return Ok(AuthCasOutcome::AccountMissing);
    };
    let Some(cred_obj) = cred_val.as_object_mut() else {
        return Ok(AuthCasOutcome::AccountMissing);
    };
    cred_obj.insert(
        "refresh".to_owned(),
        Value::String(update.new_refresh.to_owned()),
    );
    cred_obj.insert(
        "access".to_owned(),
        Value::String(update.new_access.to_owned()),
    );
    cred_obj.insert("expires".to_owned(), Value::from(update.new_expires));
    if let Some(extra) = update.extra {
        for (key, value) in extra {
            if !matches!(key.as_str(), "refresh" | "access" | "expires") {
                cred_obj.insert(key.clone(), value.clone());
            }
        }
    }

    let updated_cred = parse_credential(cred_val).ok_or_else(|| {
        CredentialError::InvalidInput("updated auth credential is invalid".to_owned())
    })?;
    let new_generation = credential_generation(&updated_cred)?;

    account_obj.remove("refreshAttentionGeneration");
    clear_synthetic_used_token_pause(account_obj, &current_cred.refresh);
    if update.needs_login {
        account_obj.insert("needsReauth".to_owned(), Value::Bool(true));
    } else if update.clear_mark
        && !update.partial
        && account_obj.get("needsReauthReason").and_then(Value::as_str) != Some("verify_account")
    {
        account_obj.remove("needsReauth");
        account_obj.remove("needsReauthReason");
    }

    let _ownership_guard = match update.ownership {
        Some(claim) => Some(hold_shared_ownership(home, claim)?),
        None => None,
    };
    write_auth_store_atomic(home, &snapshot.raw)?;
    Ok(AuthCasOutcome::Applied { new_generation })
}

fn clear_synthetic_used_token_pause(account_obj: &mut Map<String, Value>, old_refresh: &str) {
    account_obj.remove("usedTokenPause");
    let Some(rev) = account_obj
        .get("pauseRevision")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    else {
        return;
    };
    let Some((digest, real_needs_login, by_user, orig_rev)) = parse_used_token_pause(&rev) else {
        return;
    };
    if orig_rev.is_empty() {
        account_obj.remove("pauseRevision");
    } else {
        account_obj.insert(
            "pauseRevision".to_owned(),
            Value::String(orig_rev.to_owned()),
        );
    }
    if !by_user {
        account_obj.remove("paused");
        account_obj.remove("pauseDetails");
        account_obj.remove("pauseEvidence");
    }
    if digest == used_token_digest(old_refresh)
        && !real_needs_login
        && account_obj.get("needsReauthReason").and_then(Value::as_str) != Some("verify_account")
    {
        account_obj.remove("needsReauth");
    }
}

pub fn mark_auth_account_needs_reauth(
    home: &Path,
    provider: &str,
    account_id: &str,
    expected_login_id: Option<&str>,
    expected_generation: &str,
    ownership: Option<&OwnershipClaim>,
) -> Result<bool, CredentialError> {
    mark_auth_account_needs_reauth_with_grant(
        home,
        provider,
        account_id,
        expected_login_id,
        expected_generation,
        None,
        ownership,
    )
}

pub fn mark_auth_account_needs_reauth_with_grant(
    home: &Path,
    provider: &str,
    account_id: &str,
    expected_login_id: Option<&str>,
    expected_generation: &str,
    expected_base_grant: Option<(&str, &str)>,
    ownership: Option<&OwnershipClaim>,
) -> Result<bool, CredentialError> {
    let _store_lock = acquire_store_lock(home, "auth", DEFAULT_STORE_LOCK_TIMEOUT)?;
    let mut snapshot = read_auth_store(home)?;
    let Some(provider_val) = snapshot.raw.get_mut(provider) else {
        return Ok(false);
    };
    let Some(accounts) = provider_val
        .as_object_mut()
        .and_then(|p| p.get_mut("accounts"))
        .and_then(Value::as_array_mut)
    else {
        // Legacy single-credential entry: upgrade to multi-account wrapper so needsReauth is durable.
        let Some(current_cred) = parse_credential(provider_val) else {
            return Ok(false);
        };
        let derived_id = new_account_id(
            current_cred.account_id.as_deref(),
            current_cred.email.as_deref(),
            &current_cred.refresh,
        );
        if derived_id != account_id || expected_login_id.is_some() {
            return Ok(false);
        }
        let current_gen = credential_generation(&current_cred)?;
        let holds_base = expected_base_grant.is_some_and(|(issuer, base)| {
            !current_cred.refresh.is_empty()
                && credential_grant(issuer, &current_cred.refresh)
                    .ok()
                    .as_deref()
                    == Some(base)
        });
        if current_gen != expected_generation && !holds_base {
            return Ok(false);
        }
        let legacy_cred_val = provider_val.clone();
        let mut account_obj = Map::new();
        account_obj.insert("id".to_owned(), Value::String(derived_id.clone()));
        account_obj.insert("credential".to_owned(), legacy_cred_val);
        account_obj.insert("needsReauth".to_owned(), Value::Bool(true));
        let mut set_obj = Map::new();
        set_obj.insert("activeAccountId".to_owned(), Value::String(derived_id));
        set_obj.insert(
            "accounts".to_owned(),
            Value::Array(vec![Value::Object(account_obj)]),
        );
        *provider_val = Value::Object(set_obj);
        let _ownership_guard = match ownership {
            Some(claim) => Some(hold_shared_ownership(home, claim)?),
            None => None,
        };
        write_auth_store_atomic(home, &snapshot.raw)?;
        return Ok(true);
    };
    let Some(account_obj) = accounts.iter_mut().find_map(|entry| {
        let obj = entry.as_object_mut()?;
        (obj.get("id").and_then(Value::as_str) == Some(account_id)).then_some(obj)
    }) else {
        return Ok(false);
    };
    let current_login_id = account_obj
        .get("loginId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if expected_login_id != current_login_id {
        return Ok(false);
    }
    let Some(cred) = account_obj.get("credential").and_then(parse_credential) else {
        return Ok(false);
    };
    let holds_base = expected_base_grant.is_some_and(|(issuer, base)| {
        !cred.refresh.is_empty()
            && credential_grant(issuer, &cred.refresh).ok().as_deref() == Some(base)
    });
    if credential_generation(&cred)? != expected_generation && !holds_base {
        return Ok(false);
    }
    account_obj.insert("needsReauth".to_owned(), Value::Bool(true));
    if let Some(rev) = account_obj
        .get("pauseRevision")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        && let Some((digest, real_needs_login, by_user, orig_rev)) = parse_used_token_pause(&rev)
        && digest == used_token_digest(&cred.refresh)
        && !real_needs_login
    {
        let p_flag = if by_user { "p" } else { "" };
        account_obj.insert(
            "pauseRevision".to_owned(),
            Value::String(format!("ocx-used-token:{digest}:l{p_flag}:{orig_rev}")),
        );
    }
    let _ownership_guard = match ownership {
        Some(claim) => Some(hold_shared_ownership(home, claim)?),
        None => None,
    };
    write_auth_store_atomic(home, &snapshot.raw)?;
    Ok(true)
}

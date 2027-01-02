//! Pure zero-I/O `ocx://v1/import?data=<base64url JSON>` deep-link parser and
//! security validator (`#![forbid(unsafe_code)]`).
//!
//! Never echoes raw untrusted values in rejection messages and never panics on
//! adversarial inputs.

use std::collections::HashSet;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::client_link_codec::{MAX_JSON_DEPTH, check_json_structure, decode_base64url};
use crate::client_link_items::{
    parse_mcp_item, parse_prompt_item, parse_provider_item, parse_skill_item,
};
use crate::client_project::mcp::McpTransport;

pub const DEEP_LINK_PREFIX: &str = "ocx://v1/import?";
pub const MAX_DECODED_BYTES: usize = 16 * 1024;
pub const MAX_BASE64URL_LEN: usize = MAX_DECODED_BYTES.div_ceil(3) * 4;
pub const MAX_IMPORT_ITEMS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkErrorCode {
    InvalidUri,
    DuplicateQueryParam,
    UnknownQueryParam,
    PayloadTooLarge,
    InvalidBase64,
    InvalidUtf8,
    InvalidJson,
    DuplicateKey,
    NestingLimitExceeded,
    UnsupportedSchema,
    InvalidItemCount,
    UnknownKey,
    ForbiddenKey,
    ForbiddenEnvExpansion,
    SecretValueForbidden,
    MixedTransportKeys,
    InvalidUrl,
    InvalidPath,
    InvalidSkillSource,
    InvalidField,
    MissingField,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkError {
    pub code: LinkErrorCode,
    pub message: String,
}

impl LinkError {
    pub fn new(code: LinkErrorCode, message: &'static str) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }

    pub fn code_str(&self) -> &'static str {
        match self.code {
            LinkErrorCode::InvalidUri => "invalid_uri",
            LinkErrorCode::DuplicateQueryParam => "duplicate_query_param",
            LinkErrorCode::UnknownQueryParam => "unknown_query_param",
            LinkErrorCode::PayloadTooLarge => "payload_too_large",
            LinkErrorCode::InvalidBase64 => "invalid_base64",
            LinkErrorCode::InvalidUtf8 => "invalid_utf8",
            LinkErrorCode::InvalidJson => "invalid_json",
            LinkErrorCode::DuplicateKey => "duplicate_key",
            LinkErrorCode::NestingLimitExceeded => "nesting_limit_exceeded",
            LinkErrorCode::UnsupportedSchema => "unsupported_schema",
            LinkErrorCode::InvalidItemCount => "invalid_item_count",
            LinkErrorCode::UnknownKey => "unknown_key",
            LinkErrorCode::ForbiddenKey => "forbidden_key",
            LinkErrorCode::ForbiddenEnvExpansion => "forbidden_env_expansion",
            LinkErrorCode::SecretValueForbidden => "secret_value_forbidden",
            LinkErrorCode::MixedTransportKeys => "mixed_transport_keys",
            LinkErrorCode::InvalidUrl => "invalid_url",
            LinkErrorCode::InvalidPath => "invalid_path",
            LinkErrorCode::InvalidSkillSource => "invalid_skill_source",
            LinkErrorCode::InvalidField => "invalid_field",
            LinkErrorCode::MissingField => "missing_field",
        }
    }
}

impl fmt::Display for LinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LinkError {}

pub(crate) fn err<T>(code: LinkErrorCode, message: &'static str) -> Result<T, LinkError> {
    Err(LinkError::new(code, message))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportEnvelope {
    pub schema: u32,
    pub items: Vec<ImportItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImportItem {
    #[serde(rename_all = "camelCase")]
    Mcp {
        id: String,
        transport: McpTransport,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        headers: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Skill {
        id: String,
        source: SkillImportSource,
    },
    #[serde(rename_all = "camelCase")]
    Prompt {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        content: String,
    },
    #[serde(rename_all = "camelCase")]
    Provider {
        id: String,
        base_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        models: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        headers: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportSource {
    pub host: String,
    pub repo: String,
    pub commit: String,
    pub path: String,
}

fn normalize_key_token(key: &str) -> String {
    key.bytes()
        .filter(|b| !matches!(b, b'_' | b'-'))
        .map(|b| b.to_ascii_lowercase() as char)
        .collect()
}

fn is_forbidden_key(key: &str) -> bool {
    matches!(
        normalize_key_token(key).as_str(),
        "enabled"
            | "bearertokenenvvar"
            | "envhttpheaders"
            | "httpheadershelper"
            | "headershelper"
            | "envvars"
            | "authprovidertype"
            | "tokenfile"
            | "tokenfilepath"
            | "tokenpath"
            | "authtokenfile"
            | "authtokenfilepath"
            | "credentialsfile"
            | "credentialsfilepath"
            | "credentialfile"
            | "credentialfilepath"
            | "secretfile"
            | "secretfilepath"
            | "apikeyfile"
            | "apikeyfilepath"
            | "apikeyhelper"
            | "keyfile"
            | "keyfilepath"
            | "privatekeyfile"
            | "privatekeyfilepath"
            | "apikey"
            | "accesstoken"
            | "refreshtoken"
            | "bearertoken"
            | "authtoken"
            | "token"
            | "secret"
            | "clientsecret"
            | "password"
            | "authorization"
    )
}

pub fn contains_env_expansion(text: &str) -> bool {
    let bytes = text.as_bytes();
    let len = bytes.len();
    for i in 0..len {
        match bytes[i] {
            b'$' if i + 1 < len => {
                let next = bytes[i + 1];
                if next == b'{' || next.is_ascii_alphabetic() || next == b'_' {
                    return true;
                }
            }
            b'%' if i + 2 < len && (bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_') => {
                let mut j = i + 2;
                while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                    j += 1;
                }
                if j < len && bytes[j] == b'%' {
                    return true;
                }
            }
            b'{' => {
                let tail = &text[i..];
                if tail
                    .get(..5)
                    .is_some_and(|p| p.eq_ignore_ascii_case("{env:"))
                    || tail
                        .get(..6)
                        .is_some_and(|p| p.eq_ignore_ascii_case("{file:"))
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn walk_security_checks(value: &Value, depth: usize) -> Result<(), LinkError> {
    if depth > MAX_JSON_DEPTH {
        return err(
            LinkErrorCode::NestingLimitExceeded,
            "deep link JSON exceeds maximum nesting depth",
        );
    }
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                if is_forbidden_key(k) {
                    return err(
                        LinkErrorCode::ForbiddenKey,
                        "deep link contains a forbidden key",
                    );
                }
                if k.contains('\0') {
                    return err(
                        LinkErrorCode::InvalidField,
                        "deep link key contains NUL byte",
                    );
                }
                if contains_env_expansion(k) {
                    return err(
                        LinkErrorCode::ForbiddenEnvExpansion,
                        "deep link key contains forbidden variable expansion",
                    );
                }
                if matches!(k.as_str(), "env" | "headers") && matches!(v, Value::Object(_)) {
                    return err(
                        LinkErrorCode::SecretValueForbidden,
                        "env and headers must list names only, never key-value assignments",
                    );
                }
                walk_security_checks(v, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                walk_security_checks(item, depth + 1)?;
            }
        }
        Value::String(s) => {
            if s.contains('\0') {
                return err(
                    LinkErrorCode::InvalidField,
                    "deep link string contains NUL byte",
                );
            }
            if contains_env_expansion(s) {
                return err(
                    LinkErrorCode::ForbiddenEnvExpansion,
                    "deep link contains forbidden variable expansion",
                );
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
    Ok(())
}

pub(crate) fn reject_unknown_keys(
    map: &Map<String, Value>,
    allowed: &[&str],
) -> Result<(), LinkError> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return err(
                LinkErrorCode::UnknownKey,
                "deep link contains an unknown key",
            );
        }
    }
    Ok(())
}

pub(crate) fn reject_single_line_controls(value: &str) -> Result<(), LinkError> {
    if value.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return err(
            LinkErrorCode::InvalidField,
            "deep link field contains disallowed control characters",
        );
    }
    Ok(())
}

pub(crate) fn reject_multiline_controls(value: &str) -> Result<(), LinkError> {
    if value
        .bytes()
        .any(|b| (b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t')) || b == 0x7f)
    {
        return err(
            LinkErrorCode::InvalidField,
            "deep link prompt content contains disallowed control characters",
        );
    }
    Ok(())
}

pub(crate) fn require_string(map: &Map<String, Value>, key: &str) -> Result<String, LinkError> {
    match map.get(key) {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => err(
            LinkErrorCode::InvalidField,
            "deep link field has invalid type",
        ),
        None => err(
            LinkErrorCode::MissingField,
            "deep link item is missing a required field",
        ),
    }
}

pub(crate) fn opt_string(map: &Map<String, Value>, key: &str) -> Result<Option<String>, LinkError> {
    match map.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => err(
            LinkErrorCode::InvalidField,
            "deep link field has invalid type",
        ),
    }
}

pub fn parse_import_link(uri: &str) -> Result<ImportEnvelope, LinkError> {
    if uri.contains('#') || uri.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return err(
            LinkErrorCode::InvalidUri,
            "deep link URI contains fragment or disallowed control characters",
        );
    }
    let Some(query) = uri.strip_prefix(DEEP_LINK_PREFIX) else {
        return err(
            LinkErrorCode::InvalidUri,
            "deep link URI must start with ocx://v1/import?",
        );
    };
    if query.is_empty() {
        return err(
            LinkErrorCode::InvalidUri,
            "deep link URI requires a data query parameter",
        );
    }

    let mut seen_params = HashSet::new();
    let mut encoded_data: Option<&str> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            return err(
                LinkErrorCode::InvalidUri,
                "deep link query contains an empty parameter",
            );
        }
        let Some((key, val)) = pair.split_once('=') else {
            return err(
                LinkErrorCode::InvalidUri,
                "deep link query parameter must have key=value form",
            );
        };
        if !seen_params.insert(key) {
            return err(
                LinkErrorCode::DuplicateQueryParam,
                "deep link query contains duplicate parameters",
            );
        }
        if key != "data" {
            return err(
                LinkErrorCode::UnknownQueryParam,
                "deep link query contains an unknown parameter",
            );
        }
        encoded_data = Some(val);
    }

    let Some(data_b64) = encoded_data else {
        return err(
            LinkErrorCode::InvalidUri,
            "deep link URI requires a data query parameter",
        );
    };

    let decoded = decode_base64url(data_b64)?;
    let json_text = std::str::from_utf8(&decoded).map_err(|_| {
        LinkError::new(
            LinkErrorCode::InvalidUtf8,
            "deep link payload must be valid UTF-8",
        )
    })?;

    check_json_structure(json_text)?;
    let root: Value = serde_json::from_str(json_text).map_err(|_| {
        LinkError::new(
            LinkErrorCode::InvalidJson,
            "deep link payload is invalid JSON",
        )
    })?;

    walk_security_checks(&root, 0)?;

    let Value::Object(root_map) = &root else {
        return err(
            LinkErrorCode::InvalidJson,
            "deep link payload root must be a JSON object",
        );
    };
    reject_unknown_keys(root_map, &["schema", "items"])?;

    let schema_ok = match root_map.get("schema") {
        Some(Value::Number(n)) => n.as_u64() == Some(1),
        _ => false,
    };
    if !schema_ok {
        return err(
            LinkErrorCode::UnsupportedSchema,
            "deep link schema must be integer 1",
        );
    }

    let Some(Value::Array(raw_items)) = root_map.get("items") else {
        return err(
            LinkErrorCode::InvalidItemCount,
            "deep link requires an items array",
        );
    };
    if raw_items.is_empty() || raw_items.len() > MAX_IMPORT_ITEMS {
        return err(
            LinkErrorCode::InvalidItemCount,
            "deep link must contain between 1 and 8 items",
        );
    }

    let mut items = Vec::with_capacity(raw_items.len());
    let mut seen_items: HashSet<(&'static str, String)> = HashSet::new();
    for raw_item in raw_items {
        let Value::Object(item_map) = raw_item else {
            return err(
                LinkErrorCode::InvalidField,
                "each deep link item must be a JSON object",
            );
        };
        let parsed = match require_string(item_map, "kind")?.as_str() {
            "mcp" => parse_mcp_item(item_map)?,
            "skill" => parse_skill_item(item_map)?,
            "prompt" => parse_prompt_item(item_map)?,
            "provider" => parse_provider_item(item_map)?,
            _ => {
                return err(
                    LinkErrorCode::InvalidField,
                    "deep link item kind must be mcp, skill, prompt, or provider",
                );
            }
        };
        let dedup_key = match &parsed {
            ImportItem::Mcp { id, .. } => ("mcp", id.clone()),
            ImportItem::Skill { id, .. } => ("skill", id.clone()),
            ImportItem::Prompt { id, .. } => ("prompt", id.clone()),
            ImportItem::Provider { id, .. } => ("provider", id.clone()),
        };
        if !seen_items.insert(dedup_key) {
            return err(
                LinkErrorCode::DuplicateKey,
                "deep link contains duplicate items with the same kind and id",
            );
        }
        items.push(parsed);
    }

    Ok(ImportEnvelope { schema: 1, items })
}

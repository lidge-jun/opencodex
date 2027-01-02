//! Per-kind item validators (`mcp`, `skill`, `prompt`, `provider`) for `client_link`.

use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::client_link::{
    ImportItem, LinkError, LinkErrorCode, SkillImportSource, err, opt_string,
    reject_multiline_controls, reject_single_line_controls, reject_unknown_keys, require_string,
};
use crate::client_project::fence::validate_prompt_id;
use crate::client_project::frontmatter::{validate_relative_path, validate_skill_name};
use crate::client_project::mcp::{McpTransport, validate_http_url, validate_server_id};

const MAX_LIST_LEN: usize = 128;
const MAX_MODELS_LEN: usize = 64;

fn is_unc_path(value: &str) -> bool {
    matches!(
        value.trim_start().as_bytes(),
        [b'/' | b'\\', b'/' | b'\\', ..]
    )
}

fn parse_env_name_list(map: &Map<String, Value>, key: &str) -> Result<Vec<String>, LinkError> {
    let Some(raw) = map.get(key) else {
        return Ok(Vec::new());
    };
    let Value::Array(items) = raw else {
        return err(
            LinkErrorCode::SecretValueForbidden,
            "env must list variable names only, never key-value assignments",
        );
    };
    if items.len() > MAX_LIST_LEN {
        return err(
            LinkErrorCode::InvalidField,
            "env name list exceeds maximum length",
        );
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(name) = item.as_str() else {
            return err(
                LinkErrorCode::SecretValueForbidden,
                "env entries must be variable name strings only",
            );
        };
        if name.contains('=') || name.bytes().any(|b| b.is_ascii_whitespace()) {
            return err(
                LinkErrorCode::SecretValueForbidden,
                "env entries must be variable names only, without values",
            );
        }
        let mut bytes = name.bytes();
        let valid_first = bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
        if !valid_first || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return err(
                LinkErrorCode::InvalidField,
                "env entry is not a valid environment variable name",
            );
        }
        if !seen.insert(name.to_string()) {
            return err(
                LinkErrorCode::DuplicateKey,
                "env name list contains duplicate entries",
            );
        }
        out.push(name.to_string());
    }
    Ok(out)
}

fn parse_header_name_list(map: &Map<String, Value>, key: &str) -> Result<Vec<String>, LinkError> {
    let Some(raw) = map.get(key) else {
        return Ok(Vec::new());
    };
    let Value::Array(items) = raw else {
        return err(
            LinkErrorCode::SecretValueForbidden,
            "headers must list header names only, never key-value assignments",
        );
    };
    if items.len() > MAX_LIST_LEN {
        return err(
            LinkErrorCode::InvalidField,
            "headers name list exceeds maximum length",
        );
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(name) = item.as_str() else {
            return err(
                LinkErrorCode::SecretValueForbidden,
                "headers entries must be header name strings only",
            );
        };
        if name.contains(':') || name.contains('=') || name.bytes().any(|b| b.is_ascii_whitespace())
        {
            return err(
                LinkErrorCode::SecretValueForbidden,
                "headers entries must be header names only, without values",
            );
        }
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return err(
                LinkErrorCode::InvalidField,
                "header entry is not a valid HTTP header name",
            );
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            return err(
                LinkErrorCode::DuplicateKey,
                "headers name list contains duplicate entries",
            );
        }
        out.push(name.to_string());
    }
    Ok(out)
}

fn validate_absolute_cwd(cwd: &str) -> Result<(), LinkError> {
    reject_single_line_controls(cwd)?;
    if cwd.is_empty() || cwd.len() > 1024 || cwd != cwd.trim() {
        return err(
            LinkErrorCode::InvalidPath,
            "cwd must be a non-empty bounded absolute path without surrounding whitespace",
        );
    }
    if is_unc_path(cwd) {
        return err(LinkErrorCode::InvalidPath, "UNC paths are not allowed");
    }
    let bytes = cwd.as_bytes();
    let is_posix_abs = bytes[0] == b'/';
    let is_win_abs = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if !is_posix_abs && !is_win_abs {
        return err(LinkErrorCode::InvalidPath, "cwd must be an absolute path");
    }
    if is_posix_abs && cwd.contains('\\') {
        return err(
            LinkErrorCode::InvalidPath,
            "POSIX cwd must not contain backslashes",
        );
    }
    let tail = if is_posix_abs { &cwd[1..] } else { &cwd[3..] };
    for seg in tail.split(['/', '\\']) {
        if seg == ".." || seg == "." {
            return err(
                LinkErrorCode::InvalidPath,
                "cwd must not contain dot traversal segments",
            );
        }
    }
    Ok(())
}

pub(crate) fn parse_mcp_item(map: &Map<String, Value>) -> Result<ImportItem, LinkError> {
    reject_unknown_keys(
        map,
        &[
            "kind",
            "id",
            "transport",
            "command",
            "args",
            "cwd",
            "env",
            "url",
            "headers",
        ],
    )?;
    let id = require_string(map, "id")?;
    validate_server_id(&id)
        .map_err(|_| LinkError::new(LinkErrorCode::InvalidField, "invalid MCP server id"))?;

    let has_stdio = map.contains_key("command")
        || map.contains_key("args")
        || map.contains_key("cwd")
        || map.contains_key("env");
    let has_remote = map.contains_key("url") || map.contains_key("headers");
    if has_stdio && has_remote {
        return err(
            LinkErrorCode::MixedTransportKeys,
            "MCP item cannot mix stdio keys with HTTP/SSE keys",
        );
    }

    let transport = match require_string(map, "transport")?.as_str() {
        "stdio" => McpTransport::Stdio,
        "http" => McpTransport::Http,
        "sse" => McpTransport::Sse,
        _ => {
            return err(
                LinkErrorCode::InvalidField,
                "MCP transport must be stdio, http, or sse",
            );
        }
    };

    match transport {
        McpTransport::Stdio => {
            if has_remote {
                return err(
                    LinkErrorCode::MixedTransportKeys,
                    "stdio MCP item cannot specify url or headers",
                );
            }
            let command = require_string(map, "command")?;
            reject_single_line_controls(&command)?;
            if command.trim().is_empty() || command != command.trim() {
                return err(
                    LinkErrorCode::InvalidField,
                    "MCP command must be non-empty without surrounding whitespace",
                );
            }
            if is_unc_path(&command) {
                return err(LinkErrorCode::InvalidPath, "UNC paths are not allowed");
            }
            let mut args = Vec::new();
            if let Some(raw_args) = map.get("args") {
                let Value::Array(items) = raw_args else {
                    return err(
                        LinkErrorCode::InvalidField,
                        "MCP args must be an array of strings",
                    );
                };
                if items.len() > MAX_LIST_LEN {
                    return err(
                        LinkErrorCode::InvalidField,
                        "MCP args exceed maximum length",
                    );
                }
                for item in items {
                    let Some(arg) = item.as_str() else {
                        return err(LinkErrorCode::InvalidField, "MCP arg must be a string");
                    };
                    reject_single_line_controls(arg)?;
                    if is_unc_path(arg) {
                        return err(LinkErrorCode::InvalidPath, "UNC paths are not allowed");
                    }
                    args.push(arg.to_string());
                }
            }
            let cwd = opt_string(map, "cwd")?;
            if let Some(ref cwd_val) = cwd {
                validate_absolute_cwd(cwd_val)?;
            }
            let env = parse_env_name_list(map, "env")?;
            Ok(ImportItem::Mcp {
                id,
                transport,
                command: Some(command),
                args,
                cwd,
                env,
                url: None,
                headers: Vec::new(),
            })
        }
        McpTransport::Http | McpTransport::Sse => {
            if has_stdio {
                return err(
                    LinkErrorCode::MixedTransportKeys,
                    "remote MCP item cannot specify stdio keys",
                );
            }
            let url = require_string(map, "url")?;
            validate_http_url(&url).map_err(|_| {
                LinkError::new(
                    LinkErrorCode::InvalidUrl,
                    "URL must use http or https scheme without credentials",
                )
            })?;
            let headers = parse_header_name_list(map, "headers")?;
            Ok(ImportItem::Mcp {
                id,
                transport,
                command: None,
                args: Vec::new(),
                cwd: None,
                env: Vec::new(),
                url: Some(url),
                headers,
            })
        }
    }
}

fn validate_github_repo(repo: &str) -> Result<(), LinkError> {
    if repo.is_empty() || repo.len() > 200 {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill source repository must be owner/repo",
        );
    }
    let Some((owner, name)) = repo.split_once('/') else {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill source repository must be owner/repo",
        );
    };
    if owner.is_empty() || name.is_empty() || name.contains('/') {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill source repository must contain exactly one slash",
        );
    }
    for part in [owner, name] {
        if part == "."
            || part == ".."
            || part.starts_with('.')
            || part.ends_with('.')
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return err(
                LinkErrorCode::InvalidSkillSource,
                "skill source repository contains invalid characters",
            );
        }
    }
    Ok(())
}

pub(crate) fn parse_skill_item(map: &Map<String, Value>) -> Result<ImportItem, LinkError> {
    reject_unknown_keys(map, &["kind", "id", "source"])?;
    let id = require_string(map, "id")?;
    validate_skill_name(&id)
        .map_err(|_| LinkError::new(LinkErrorCode::InvalidField, "invalid skill id"))?;
    let Some(Value::Object(src)) = map.get("source") else {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill item requires a source object",
        );
    };
    reject_unknown_keys(src, &["host", "repo", "commit", "path"])?;
    let host = require_string(src, "host")?;
    if host != "github.com" {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill source host must be github.com",
        );
    }
    let repo = require_string(src, "repo")?;
    validate_github_repo(&repo)?;
    let commit = require_string(src, "commit")?;
    if commit.len() != 40
        || !commit
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return err(
            LinkErrorCode::InvalidSkillSource,
            "skill source commit must be a 40-character lowercase hex SHA",
        );
    }
    let path = require_string(src, "path")?;
    validate_relative_path(&path).map_err(|_| {
        LinkError::new(
            LinkErrorCode::InvalidSkillSource,
            "skill source path must be a safe relative path",
        )
    })?;
    Ok(ImportItem::Skill {
        id,
        source: SkillImportSource {
            host,
            repo,
            commit,
            path,
        },
    })
}

pub(crate) fn parse_prompt_item(map: &Map<String, Value>) -> Result<ImportItem, LinkError> {
    reject_unknown_keys(map, &["kind", "id", "title", "content"])?;
    let id = require_string(map, "id")?;
    validate_prompt_id(&id)
        .map_err(|_| LinkError::new(LinkErrorCode::InvalidField, "invalid prompt id"))?;
    let title = opt_string(map, "title")?;
    if let Some(ref t) = title {
        reject_single_line_controls(t)?;
        if t.trim().is_empty() || t.len() > 128 {
            return err(
                LinkErrorCode::InvalidField,
                "prompt title must be 1..=128 characters",
            );
        }
    }
    let content = require_string(map, "content")?;
    reject_multiline_controls(&content)?;
    if content.trim().is_empty() {
        return err(
            LinkErrorCode::InvalidField,
            "prompt content must be non-empty",
        );
    }
    if content.contains("<!-- opencodex:begin") || content.contains("<!-- opencodex:end") {
        return err(
            LinkErrorCode::InvalidField,
            "prompt content must not contain opencodex fence markers",
        );
    }
    Ok(ImportItem::Prompt { id, title, content })
}

pub(crate) fn parse_provider_item(map: &Map<String, Value>) -> Result<ImportItem, LinkError> {
    reject_unknown_keys(
        map,
        &[
            "kind", "id", "baseUrl", "protocol", "models", "headers", "env",
        ],
    )?;
    let id = require_string(map, "id")?;
    validate_server_id(&id)
        .map_err(|_| LinkError::new(LinkErrorCode::InvalidField, "invalid provider id"))?;
    let base_url = require_string(map, "baseUrl")?;
    validate_http_url(&base_url).map_err(|_| {
        LinkError::new(
            LinkErrorCode::InvalidUrl,
            "provider baseUrl must use http or https scheme without credentials",
        )
    })?;
    let protocol = opt_string(map, "protocol")?;
    if let Some(ref proto) = protocol
        && !matches!(
            proto.as_str(),
            "openai-responses" | "openai-chat" | "anthropic-messages" | "gemini"
        )
    {
        return err(
            LinkErrorCode::InvalidField,
            "provider protocol is unsupported",
        );
    }
    let mut models = Vec::new();
    if let Some(raw_models) = map.get("models") {
        let Value::Array(items) = raw_models else {
            return err(
                LinkErrorCode::InvalidField,
                "provider models must be an array of strings",
            );
        };
        if items.len() > MAX_MODELS_LEN {
            return err(
                LinkErrorCode::InvalidField,
                "provider models list exceeds maximum length",
            );
        }
        for item in items {
            let Some(m) = item.as_str() else {
                return err(
                    LinkErrorCode::InvalidField,
                    "provider model entry must be a string",
                );
            };
            reject_single_line_controls(m)?;
            if m.is_empty() || m.len() > 128 || m.bytes().any(|b| b.is_ascii_whitespace()) {
                return err(
                    LinkErrorCode::InvalidField,
                    "provider model entry is invalid",
                );
            }
            models.push(m.to_string());
        }
    }
    let headers = parse_header_name_list(map, "headers")?;
    let env = parse_env_name_list(map, "env")?;
    Ok(ImportItem::Provider {
        id,
        base_url,
        protocol,
        models,
        headers,
        env,
    })
}

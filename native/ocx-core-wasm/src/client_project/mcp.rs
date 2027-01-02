//! Canonical MCP server format and pure 8-client projection.
//!
//! Covers Claude Code, Codex, Gemini CLI, Grok Build, OpenCode, OpenClaw,
//! Hermes, and Kimi Code with strict unknown-key and mixed-transport rejection.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::mcp_parse::{
    parse_opt_bool, parse_opt_string, parse_opt_string_map, parse_opt_string_vec,
    reject_unknown_keys, require_object,
};
use super::{ProjectError, ProjectErrorCode};

const MAX_ID_LEN: usize = 128;
const MAX_ARGS: usize = 128;
const MAX_MAP_ENTRIES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum McpClientId {
    #[serde(rename = "claude")]
    Claude,
    #[serde(rename = "codex")]
    Codex,
    #[serde(rename = "gemini-cli")]
    GeminiCli,
    #[serde(rename = "grok")]
    Grok,
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(rename = "openclaw")]
    OpenClaw,
    #[serde(rename = "hermes")]
    Hermes,
    #[serde(rename = "kimi")]
    Kimi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpConfigFormat {
    Json,
    Jsonc,
    Json5,
    Toml,
    Yaml,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTransport {
    Stdio,
    Http,
    Sse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CanonicalMcpServer {
    pub transport: McpTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProjection {
    pub client: McpClientId,
    pub format: McpConfigFormat,
    pub target_path: Vec<String>,
    pub entry: Value,
}

impl McpClientId {
    pub const ALL: [Self; 8] = [
        Self::Claude,
        Self::Codex,
        Self::GeminiCli,
        Self::Grok,
        Self::OpenCode,
        Self::OpenClaw,
        Self::Hermes,
        Self::Kimi,
    ];

    pub fn config_format(self) -> McpConfigFormat {
        match self {
            Self::Claude | Self::GeminiCli | Self::Kimi => McpConfigFormat::Json,
            Self::OpenCode => McpConfigFormat::Jsonc,
            Self::OpenClaw => McpConfigFormat::Json5,
            Self::Codex | Self::Grok => McpConfigFormat::Toml,
            Self::Hermes => McpConfigFormat::Yaml,
        }
    }

    pub fn container_path(self) -> &'static [&'static str] {
        match self {
            Self::Claude | Self::GeminiCli | Self::Kimi => &["mcpServers"],
            Self::Codex | Self::Grok | Self::Hermes => &["mcp_servers"],
            Self::OpenCode => &["mcp"],
            Self::OpenClaw => &["mcp", "servers"],
        }
    }
}

pub fn validate_server_id(server_id: &str) -> Result<(), ProjectError> {
    if server_id.is_empty() || server_id.len() > MAX_ID_LEN {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "MCP server id must be 1..=128 ASCII characters",
        ));
    }
    if server_id.starts_with('.') || server_id == ".." {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "MCP server id cannot start with a dot",
        ));
    }
    if !server_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "MCP server id contains disallowed characters",
        ));
    }
    Ok(())
}

fn reject_control_chars(value: &str, field: &str) -> Result<(), ProjectError> {
    if value.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            format!("{field} contains disallowed control characters"),
        ));
    }
    Ok(())
}

pub fn validate_http_url(url: &str) -> Result<(), ProjectError> {
    reject_control_chars(url, "url")?;
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "url must be a non-empty http or https URL without whitespace",
        ));
    }
    let rest = if let Some(r) = url.strip_prefix("https://") {
        r
    } else if let Some(r) = url.strip_prefix("http://") {
        r
    } else {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "url must use http or https scheme",
        ));
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "url authority must include a host and must not contain userinfo or backslashes",
        ));
    }
    let parse_port = |port: &str| -> Result<(), ProjectError> {
        let parsed = port.parse::<u16>().map_err(|_| {
            ProjectError::new(ProjectErrorCode::InvalidField, "url port must be 1..=65535")
        })?;
        if parsed == 0 {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "url port must be 1..=65535",
            ));
        }
        Ok(())
    };
    let host = if authority.starts_with('[') {
        let Some(end) = authority.find(']') else {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "url IPv6 host is malformed",
            ));
        };
        let tail = &authority[end + 1..];
        if !tail.is_empty() {
            let Some(port) = tail.strip_prefix(':') else {
                return Err(ProjectError::new(
                    ProjectErrorCode::InvalidField,
                    "url port is malformed",
                ));
            };
            parse_port(port)?;
        }
        let ipv6 = &authority[1..end];
        if ipv6.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "url IPv6 host is invalid",
            ));
        }
        ipv6
    } else {
        let host_part = if let Some((h, port)) = authority.split_once(':') {
            parse_port(port)?;
            h
        } else {
            authority
        };
        if host_part.is_empty()
            || host_part.chars().any(|c| {
                matches!(
                    c,
                    ':' | '[' | ']' | '\\' | '%' | '<' | '>' | '"' | '{' | '}' | '|' | '^' | '`'
                )
            })
        {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "url host is invalid",
            ));
        }
        host_part
    };
    if host.is_empty() {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "url host must be non-empty",
        ));
    }
    Ok(())
}

fn validate_env_map(env: &BTreeMap<String, String>) -> Result<(), ProjectError> {
    if env.len() > MAX_MAP_ENTRIES {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "env exceeds maximum entry count",
        ));
    }
    for (k, v) in env {
        let mut bytes = k.bytes();
        let valid_first = bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
        let valid_rest = bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !valid_first || !valid_rest {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "env key must be a valid environment variable identifier",
            ));
        }
        reject_control_chars(v, "env value")?;
    }
    Ok(())
}

fn validate_headers_map(headers: &BTreeMap<String, String>) -> Result<(), ProjectError> {
    if headers.len() > MAX_MAP_ENTRIES {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "headers exceed maximum entry count",
        ));
    }
    for (k, v) in headers {
        if k.is_empty()
            || !k
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "header name contains disallowed characters",
            ));
        }
        reject_control_chars(v, "header value")?;
    }
    Ok(())
}

pub fn validate_canonical_mcp_server(server: &CanonicalMcpServer) -> Result<(), ProjectError> {
    let has_stdio_keys = server.command.is_some()
        || !server.args.is_empty()
        || !server.env.is_empty()
        || server.cwd.is_some();
    let has_remote_keys = server.url.is_some() || !server.headers.is_empty();

    if has_stdio_keys && has_remote_keys {
        return Err(ProjectError::new(
            ProjectErrorCode::MixedTransportKeys,
            "cannot mix stdio keys with HTTP/SSE keys",
        ));
    }

    match server.transport {
        McpTransport::Stdio => {
            if has_remote_keys {
                return Err(ProjectError::new(
                    ProjectErrorCode::MixedTransportKeys,
                    "stdio transport cannot specify url or headers",
                ));
            }
            let Some(command) = server.command.as_deref() else {
                return Err(ProjectError::new(
                    ProjectErrorCode::MissingField,
                    "stdio transport requires command",
                ));
            };
            if command.trim().is_empty() {
                return Err(ProjectError::new(
                    ProjectErrorCode::InvalidField,
                    "command must be non-empty",
                ));
            }
            reject_control_chars(command, "command")?;
            if server.args.len() > MAX_ARGS {
                return Err(ProjectError::new(
                    ProjectErrorCode::InvalidField,
                    "args exceed maximum length",
                ));
            }
            for arg in &server.args {
                reject_control_chars(arg, "arg")?;
            }
            if let Some(cwd) = server.cwd.as_deref() {
                if cwd.trim().is_empty() {
                    return Err(ProjectError::new(
                        ProjectErrorCode::InvalidField,
                        "cwd must be non-empty when specified",
                    ));
                }
                reject_control_chars(cwd, "cwd")?;
            }
            validate_env_map(&server.env)?;
        }
        McpTransport::Http | McpTransport::Sse => {
            if has_stdio_keys {
                return Err(ProjectError::new(
                    ProjectErrorCode::MixedTransportKeys,
                    "remote transport cannot specify command, args, env, or cwd",
                ));
            }
            let Some(url) = server.url.as_deref() else {
                return Err(ProjectError::new(
                    ProjectErrorCode::MissingField,
                    "remote transport requires url",
                ));
            };
            validate_http_url(url)?;
            validate_headers_map(&server.headers)?;
        }
    }
    Ok(())
}

pub fn parse_canonical_mcp_server(value: &Value) -> Result<CanonicalMcpServer, ProjectError> {
    let map = require_object(value)?;
    reject_unknown_keys(
        map,
        &[
            "transport",
            "command",
            "args",
            "env",
            "cwd",
            "url",
            "headers",
            "enabled",
        ],
    )?;

    let has_stdio = map.contains_key("command")
        || map.contains_key("args")
        || map.contains_key("env")
        || map.contains_key("cwd");
    let has_remote = map.contains_key("url") || map.contains_key("headers");
    if has_stdio && has_remote {
        return Err(ProjectError::new(
            ProjectErrorCode::MixedTransportKeys,
            "cannot mix stdio keys with HTTP/SSE keys",
        ));
    }

    let transport = match parse_opt_string(map, "transport")?.as_deref() {
        Some("stdio") => McpTransport::Stdio,
        Some("http") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        Some(_) => {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "transport must be stdio, http, or sse",
            ));
        }
        None => {
            return Err(ProjectError::new(
                ProjectErrorCode::MissingField,
                "canonical MCP server requires transport",
            ));
        }
    };

    let server = CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: parse_opt_string(map, "cwd")?,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: parse_opt_bool(map, "enabled")?,
    };
    validate_canonical_mcp_server(&server)?;
    Ok(server)
}

fn string_map_to_json(entries: &BTreeMap<String, String>) -> Value {
    let mut obj = Map::new();
    for (k, v) in entries {
        obj.insert(k.clone(), Value::String(v.clone()));
    }
    Value::Object(obj)
}

fn reject_disabled_without_native_toggle(enabled: Option<bool>) -> Result<(), ProjectError> {
    if enabled == Some(false) {
        return Err(ProjectError::new(
            ProjectErrorCode::UnsupportedField,
            "client does not support an entry-level enabled toggle",
        ));
    }
    Ok(())
}

fn reject_unsupported_cwd(cwd: &Option<String>) -> Result<(), ProjectError> {
    if cwd.is_some() {
        return Err(ProjectError::new(
            ProjectErrorCode::UnsupportedField,
            "client does not support cwd on stdio MCP entries",
        ));
    }
    Ok(())
}

fn insert_common_stdio(
    obj: &mut Map<String, Value>,
    server: &CanonicalMcpServer,
    allow_cwd: bool,
) -> Result<(), ProjectError> {
    let command = server.command.as_deref().ok_or_else(|| {
        ProjectError::new(
            ProjectErrorCode::MissingField,
            "stdio transport requires command",
        )
    })?;
    obj.insert("command".to_string(), Value::String(command.to_string()));
    if !server.args.is_empty() {
        obj.insert(
            "args".to_string(),
            Value::Array(server.args.iter().cloned().map(Value::String).collect()),
        );
    }
    if !server.env.is_empty() {
        obj.insert("env".to_string(), string_map_to_json(&server.env));
    }
    if allow_cwd {
        if let Some(cwd) = &server.cwd {
            obj.insert("cwd".to_string(), Value::String(cwd.clone()));
        }
    } else {
        reject_unsupported_cwd(&server.cwd)?;
    }
    Ok(())
}

pub fn project_mcp_server(
    client: McpClientId,
    server_id: &str,
    server: &CanonicalMcpServer,
) -> Result<McpProjection, ProjectError> {
    validate_server_id(server_id)?;
    validate_canonical_mcp_server(server)?;

    let mut obj = Map::new();
    match client {
        McpClientId::Claude => {
            reject_disabled_without_native_toggle(server.enabled)?;
            match server.transport {
                McpTransport::Stdio => {
                    obj.insert("type".to_string(), Value::String("stdio".to_string()));
                    insert_common_stdio(&mut obj, server, false)?;
                }
                McpTransport::Http | McpTransport::Sse => {
                    let kind = if server.transport == McpTransport::Http {
                        "http"
                    } else {
                        "sse"
                    };
                    obj.insert("type".to_string(), Value::String(kind.to_string()));
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
        }
        McpClientId::Codex => {
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, true)?,
                McpTransport::Http => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert(
                            "http_headers".to_string(),
                            string_map_to_json(&server.headers),
                        );
                    }
                }
                McpTransport::Sse => {
                    return Err(ProjectError::new(
                        ProjectErrorCode::UnsupportedTransport,
                        "Codex supports stdio and streamable HTTP, not SSE",
                    ));
                }
            }
            if let Some(enabled) = server.enabled {
                obj.insert("enabled".to_string(), Value::Bool(enabled));
            }
        }
        McpClientId::GeminiCli => {
            reject_disabled_without_native_toggle(server.enabled)?;
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, true)?,
                McpTransport::Http => {
                    obj.insert(
                        "httpUrl".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
                McpTransport::Sse => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
        }
        McpClientId::Grok => {
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, true)?,
                McpTransport::Http => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
                McpTransport::Sse => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    obj.insert("transport".to_string(), Value::String("sse".to_string()));
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
            if let Some(enabled) = server.enabled {
                obj.insert("enabled".to_string(), Value::Bool(enabled));
            }
        }
        McpClientId::OpenCode => {
            match server.transport {
                McpTransport::Stdio => {
                    reject_unsupported_cwd(&server.cwd)?;
                    let mut argv = Vec::with_capacity(1 + server.args.len());
                    argv.push(Value::String(server.command.clone().unwrap_or_default()));
                    argv.extend(server.args.iter().cloned().map(Value::String));
                    obj.insert("type".to_string(), Value::String("local".to_string()));
                    obj.insert("command".to_string(), Value::Array(argv));
                    if !server.env.is_empty() {
                        obj.insert("environment".to_string(), string_map_to_json(&server.env));
                    }
                }
                McpTransport::Http | McpTransport::Sse => {
                    obj.insert("type".to_string(), Value::String("remote".to_string()));
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
            if let Some(enabled) = server.enabled {
                obj.insert("enabled".to_string(), Value::Bool(enabled));
            }
        }
        McpClientId::OpenClaw => {
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, true)?,
                McpTransport::Http => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    obj.insert(
                        "transport".to_string(),
                        Value::String("streamable-http".to_string()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
                McpTransport::Sse => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    obj.insert("transport".to_string(), Value::String("sse".to_string()));
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
            if let Some(enabled) = server.enabled {
                obj.insert("enabled".to_string(), Value::Bool(enabled));
            }
        }
        McpClientId::Hermes => {
            reject_disabled_without_native_toggle(server.enabled)?;
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, false)?,
                McpTransport::Http | McpTransport::Sse => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
        }
        McpClientId::Kimi => {
            reject_disabled_without_native_toggle(server.enabled)?;
            match server.transport {
                McpTransport::Stdio => insert_common_stdio(&mut obj, server, false)?,
                McpTransport::Http => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    obj.insert("transport".to_string(), Value::String("http".to_string()));
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
                McpTransport::Sse => {
                    obj.insert(
                        "url".to_string(),
                        Value::String(server.url.clone().unwrap_or_default()),
                    );
                    obj.insert("transport".to_string(), Value::String("sse".to_string()));
                    if !server.headers.is_empty() {
                        obj.insert("headers".to_string(), string_map_to_json(&server.headers));
                    }
                }
            }
        }
    }

    let mut target_path: Vec<String> = client
        .container_path()
        .iter()
        .map(|segment| (*segment).to_string())
        .collect();
    target_path.push(server_id.to_string());

    Ok(McpProjection {
        client,
        format: client.config_format(),
        target_path,
        entry: Value::Object(obj),
    })
}

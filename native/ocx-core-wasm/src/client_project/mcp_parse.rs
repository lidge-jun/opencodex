//! Client-native MCP entry parsers for all 8 supported clients.

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::mcp::{CanonicalMcpServer, McpClientId, McpTransport, validate_canonical_mcp_server};
use super::{ProjectError, ProjectErrorCode};

pub(crate) fn require_object(value: &Value) -> Result<&Map<String, Value>, ProjectError> {
    value.as_object().ok_or_else(|| {
        ProjectError::new(
            ProjectErrorCode::InvalidField,
            "MCP server entry must be a JSON object",
        )
    })
}

pub(crate) fn reject_unknown_keys(
    map: &Map<String, Value>,
    allowed: &[&str],
) -> Result<(), ProjectError> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ProjectError::new(
                ProjectErrorCode::UnknownKey,
                "MCP server entry contains an unknown key",
            ));
        }
    }
    Ok(())
}

pub(crate) fn parse_opt_string(
    map: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ProjectError> {
    match map.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            format!("{key} must be a string"),
        )),
    }
}

pub(crate) fn parse_opt_bool(
    map: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, ProjectError> {
    match map.get(key) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            format!("{key} must be a boolean"),
        )),
    }
}

pub(crate) fn parse_opt_string_vec(
    map: &Map<String, Value>,
    key: &str,
) -> Result<Vec<String>, ProjectError> {
    match map.get(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(s) = item.as_str() else {
                    return Err(ProjectError::new(
                        ProjectErrorCode::InvalidField,
                        format!("{key} entries must be strings"),
                    ));
                };
                out.push(s.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            format!("{key} must be an array of strings"),
        )),
    }
}

pub(crate) fn parse_opt_string_map(
    map: &Map<String, Value>,
    key: &str,
) -> Result<BTreeMap<String, String>, ProjectError> {
    match map.get(key) {
        None => Ok(BTreeMap::new()),
        Some(Value::Object(entries)) => {
            let mut out = BTreeMap::new();
            for (k, v) in entries {
                let Some(s) = v.as_str() else {
                    return Err(ProjectError::new(
                        ProjectErrorCode::InvalidField,
                        format!("{key} values must be strings"),
                    ));
                };
                out.insert(k.clone(), s.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            format!("{key} must be a string map"),
        )),
    }
}

pub fn parse_client_mcp_entry(
    client: McpClientId,
    entry: &Value,
) -> Result<CanonicalMcpServer, ProjectError> {
    let map = require_object(entry)?;
    let server = match client {
        McpClientId::Claude => parse_claude_entry(map)?,
        McpClientId::Codex => parse_codex_entry(map)?,
        McpClientId::GeminiCli => parse_gemini_entry(map)?,
        McpClientId::Grok => parse_grok_entry(map)?,
        McpClientId::OpenCode => parse_opencode_entry(map)?,
        McpClientId::OpenClaw => parse_openclaw_entry(map)?,
        McpClientId::Hermes => parse_hermes_entry(map)?,
        McpClientId::Kimi => parse_kimi_entry(map)?,
    };
    validate_canonical_mcp_server(&server)?;
    Ok(server)
}

fn check_no_mixed(
    map: &Map<String, Value>,
    stdio_keys: &[&str],
    remote_keys: &[&str],
) -> Result<(), ProjectError> {
    let has_stdio = stdio_keys.iter().any(|k| map.contains_key(*k));
    let has_remote = remote_keys.iter().any(|k| map.contains_key(*k));
    if has_stdio && has_remote {
        return Err(ProjectError::new(
            ProjectErrorCode::MixedTransportKeys,
            "cannot mix stdio keys with HTTP/SSE keys",
        ));
    }
    Ok(())
}

fn parse_claude_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(map, &["type", "command", "args", "env", "url", "headers"])?;
    check_no_mixed(map, &["command", "args", "env"], &["url", "headers"])?;
    let transport = match parse_opt_string(map, "type")?.as_deref() {
        Some("stdio") => McpTransport::Stdio,
        Some("http") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        None if map.contains_key("command") => McpTransport::Stdio,
        None => {
            return Err(ProjectError::new(
                ProjectErrorCode::MissingField,
                "Claude MCP entry requires type or command",
            ));
        }
        Some(_) => {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "Claude MCP type must be stdio, http, or sse",
            ));
        }
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: None,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: None,
    })
}

fn parse_codex_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(
        map,
        &[
            "command",
            "args",
            "env",
            "cwd",
            "url",
            "http_headers",
            "enabled",
        ],
    )?;
    check_no_mixed(
        map,
        &["command", "args", "env", "cwd"],
        &["url", "http_headers"],
    )?;
    let transport = if map.contains_key("url") {
        McpTransport::Http
    } else if map.contains_key("command") {
        McpTransport::Stdio
    } else {
        return Err(ProjectError::new(
            ProjectErrorCode::MissingField,
            "Codex MCP entry requires command or url",
        ));
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: parse_opt_string(map, "cwd")?,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "http_headers")?,
        enabled: parse_opt_bool(map, "enabled")?,
    })
}

fn parse_gemini_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(
        map,
        &["command", "args", "env", "cwd", "httpUrl", "url", "headers"],
    )?;
    check_no_mixed(
        map,
        &["command", "args", "env", "cwd"],
        &["httpUrl", "url", "headers"],
    )?;
    if map.contains_key("httpUrl") && map.contains_key("url") {
        return Err(ProjectError::new(
            ProjectErrorCode::MixedTransportKeys,
            "Gemini MCP entry cannot set both httpUrl and url",
        ));
    }
    let (transport, url) = if let Some(http_url) = parse_opt_string(map, "httpUrl")? {
        (McpTransport::Http, Some(http_url))
    } else if let Some(sse_url) = parse_opt_string(map, "url")? {
        (McpTransport::Sse, Some(sse_url))
    } else if map.contains_key("command") {
        (McpTransport::Stdio, None)
    } else {
        return Err(ProjectError::new(
            ProjectErrorCode::MissingField,
            "Gemini MCP entry requires command, httpUrl, or url",
        ));
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: parse_opt_string(map, "cwd")?,
        url,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: None,
    })
}

fn parse_grok_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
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
    check_no_mixed(map, &["command", "args", "env", "cwd"], &["url", "headers"])?;
    let transport = match parse_opt_string(map, "transport")?.as_deref() {
        Some("stdio") => McpTransport::Stdio,
        Some("http") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        None if map.contains_key("url") => McpTransport::Http,
        None if map.contains_key("command") => McpTransport::Stdio,
        None => {
            return Err(ProjectError::new(
                ProjectErrorCode::MissingField,
                "Grok MCP entry requires command or url",
            ));
        }
        Some(_) => {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "Grok MCP transport must be stdio, http, or sse",
            ));
        }
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: parse_opt_string(map, "cwd")?,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: parse_opt_bool(map, "enabled")?,
    })
}

fn parse_opencode_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(
        map,
        &[
            "type",
            "command",
            "environment",
            "url",
            "headers",
            "enabled",
        ],
    )?;
    check_no_mixed(map, &["command", "environment"], &["url", "headers"])?;
    let kind = parse_opt_string(map, "type")?;
    let enabled = parse_opt_bool(map, "enabled")?;
    match kind.as_deref() {
        Some("local") => {
            if map.contains_key("url") || map.contains_key("headers") {
                return Err(ProjectError::new(
                    ProjectErrorCode::MixedTransportKeys,
                    "OpenCode local MCP entry cannot specify url or headers",
                ));
            }
            let argv = parse_opt_string_vec(map, "command")?;
            let mut iter = argv.into_iter();
            Ok(CanonicalMcpServer {
                transport: McpTransport::Stdio,
                command: iter.next(),
                args: iter.collect(),
                env: parse_opt_string_map(map, "environment")?,
                cwd: None,
                url: None,
                headers: BTreeMap::new(),
                enabled,
            })
        }
        Some("remote") => {
            if map.contains_key("command") || map.contains_key("environment") {
                return Err(ProjectError::new(
                    ProjectErrorCode::MixedTransportKeys,
                    "OpenCode remote MCP entry cannot specify command or environment",
                ));
            }
            Ok(CanonicalMcpServer {
                transport: McpTransport::Http,
                command: None,
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: None,
                url: parse_opt_string(map, "url")?,
                headers: parse_opt_string_map(map, "headers")?,
                enabled,
            })
        }
        None => Err(ProjectError::new(
            ProjectErrorCode::MissingField,
            "OpenCode MCP entry requires type",
        )),
        Some(_) => Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "OpenCode MCP type must be local or remote",
        )),
    }
}

fn parse_openclaw_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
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
    check_no_mixed(map, &["command", "args", "env", "cwd"], &["url", "headers"])?;
    let transport = match parse_opt_string(map, "transport")?.as_deref() {
        Some("stdio") => McpTransport::Stdio,
        Some("streamable-http") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        None if map.contains_key("url") => McpTransport::Sse,
        None if map.contains_key("command") => McpTransport::Stdio,
        None => {
            return Err(ProjectError::new(
                ProjectErrorCode::MissingField,
                "OpenClaw MCP entry requires command or url",
            ));
        }
        Some(_) => {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "OpenClaw MCP transport must be stdio, streamable-http, or sse",
            ));
        }
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: parse_opt_string(map, "cwd")?,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: parse_opt_bool(map, "enabled")?,
    })
}

fn parse_hermes_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(map, &["command", "args", "env", "url", "headers"])?;
    check_no_mixed(map, &["command", "args", "env"], &["url", "headers"])?;
    let transport = if map.contains_key("url") {
        McpTransport::Http
    } else if map.contains_key("command") {
        McpTransport::Stdio
    } else {
        return Err(ProjectError::new(
            ProjectErrorCode::MissingField,
            "Hermes MCP entry requires command or url",
        ));
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: None,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: None,
    })
}

fn parse_kimi_entry(map: &Map<String, Value>) -> Result<CanonicalMcpServer, ProjectError> {
    reject_unknown_keys(
        map,
        &["transport", "command", "args", "env", "url", "headers"],
    )?;
    check_no_mixed(map, &["command", "args", "env"], &["url", "headers"])?;
    let transport = match parse_opt_string(map, "transport")?.as_deref() {
        Some("stdio") => McpTransport::Stdio,
        Some("http") => McpTransport::Http,
        Some("sse") => McpTransport::Sse,
        None if map.contains_key("url") => McpTransport::Http,
        None if map.contains_key("command") => McpTransport::Stdio,
        None => {
            return Err(ProjectError::new(
                ProjectErrorCode::MissingField,
                "Kimi MCP entry requires command or url",
            ));
        }
        Some(_) => {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidField,
                "Kimi MCP transport must be stdio, http, or sse",
            ));
        }
    };
    Ok(CanonicalMcpServer {
        transport,
        command: parse_opt_string(map, "command")?,
        args: parse_opt_string_vec(map, "args")?,
        env: parse_opt_string_map(map, "env")?,
        cwd: None,
        url: parse_opt_string(map, "url")?,
        headers: parse_opt_string_map(map, "headers")?,
        enabled: None,
    })
}

use crate::codex_routing::applied_digest;
use crate::codex_settings::{
    CodexRoutingDocument, HomeCodexSettings, HomeCodexSettingsDocument, HomeIdentity,
    parse_codex_routing_document, parse_home_codex_settings_document,
};
use crate::daemon::{pick_ephemeral_link_port, probe_local_healthz};
use crate::platform::{SecretBytes, resolve_codex_home, resolve_opencodex_home};
use crate::relay::{RelayCredentials, UpstreamError, fetch_home_authenticated};
use crate::relay_auth::is_valid_key_id;
use crate::routes::RelayAuthKind;
use crate::state::{ChildPaths, StateReadOutcome, is_valid_link_token_format, read_child_state};
use crate::{DEFAULT_LISTEN_PORT, OCX_PROTOCOL_COMPAT_VERSION};
use serde::Deserialize;
use std::io::{self, Read};
use std::time::Duration;

mod attach;
mod detach;
mod lifecycle;
mod rollback;
mod sync;

use attach::cmd_attach_or_connect;
use detach::cmd_detach;
pub use detach::detach_with_exe;
pub(crate) use lifecycle::{RestartError, restart_locked};
use lifecycle::{cmd_restart, cmd_serve};
pub use rollback::AttachRollbackSnapshot;
pub(crate) use rollback::rollback_pending;
use rollback::{clear_rollback, rollback_prior_link};
use sync::cmd_sync;

const REMOTE_LINK_SYNC_MESSAGE: &str = "Remote Link Home catalog synchronized.";
const STALE_REMOTE_CATALOG_MESSAGE: &str =
    "Home unavailable; retained and applied the last-known-good remote catalog (stale).";
const MAX_STDIN_CREDENTIAL_BYTES: usize = 4096;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StdinLinkCredential {
    api_key_id: String,
    key: String,
}

fn default_listen_port() -> u16 {
    crate::config::var("OCX_CHILD_LISTEN_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|&p| p >= 1024)
        .unwrap_or(DEFAULT_LISTEN_PORT)
}

pub(crate) fn current_paths() -> ChildPaths {
    ChildPaths::new(resolve_opencodex_home(), resolve_codex_home())
}

pub fn run_cli(args: &[String]) -> u8 {
    let Some(first) = args.first().map(String::as_str) else {
        eprintln!(
            "Usage: ocx-child <attach|sync|detach|serve|restart|disconnect|status|port|--version>"
        );
        return 2;
    };
    match first {
        "version" if args.get(1).map(String::as_str) == Some("--json") => cmd_version_json(),
        "--version" | "-V" | "version" => {
            println!("opencodex {OCX_PROTOCOL_COMPAT_VERSION}");
            0
        }
        "--help" | "-h" | "help" => {
            println!("opencodex {OCX_PROTOCOL_COMPAT_VERSION} (ocx-child ephemeral link client)");
            0
        }
        "port" => cmd_port(),
        "link" => match args.get(1).map(String::as_str) {
            Some("port") => cmd_port(),
            Some("status") => cmd_link_status(&args[2..]),
            _ => {
                eprintln!("Usage: ocx-child link <port|status>");
                2
            }
        },
        "config" => match (
            args.get(1).map(String::as_str),
            args.get(2).map(String::as_str),
        ) {
            (Some("show"), Some("--json")) | (Some("show"), None) => cmd_config_show(),
            _ => {
                eprintln!("Usage: ocx-child config show --json");
                2
            }
        },
        "attach" => cmd_attach_or_connect(&args[1..], true),
        "connect" => {
            if args.get(1).map(String::as_str) == Some("status") {
                cmd_connect_status(&args[2..])
            } else {
                cmd_attach_or_connect(&args[1..], false)
            }
        }
        "serve" => cmd_serve(&args[1..]),
        "restart" => cmd_restart(),
        "sync" => cmd_sync(&args[1..]),
        "detach" | "disconnect" => cmd_detach(&args[1..]),
        "status" => cmd_status(&args[1..]),
        "replant" => crate::replant::cmd_replant(&args[1..]),
        "install-plant" => crate::replant::cmd_install_plant(&args[1..]),
        other => {
            eprintln!("Unknown ocx-child subcommand: {other}");
            2
        }
    }
}

/// The protocol version plus this binary's build identity, as one JSON line.
fn cmd_version_json() -> u8 {
    let mut payload = serde_json::Map::new();
    payload.insert("version".into(), OCX_PROTOCOL_COMPAT_VERSION.into());
    payload.extend(crate::build_identity::RunningIdentity::capture().json_fields());
    println!("{}", serde_json::Value::Object(payload));
    0
}

fn cmd_port() -> u8 {
    match pick_ephemeral_link_port() {
        Ok(port) => {
            println!("{{\"port\":{port}}}");
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

fn cmd_config_show() -> u8 {
    let paths = current_paths();
    let (port, role) = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.pending_operation.is_none() => (st.listen_port, "client"),
        _ => (default_listen_port(), "standalone"),
    };
    println!("{{\"port\":{port},\"runtimeRole\":\"{role}\",\"ephemeralChild\":true}}");
    0
}

fn read_stdin_credential() -> Result<(String, SecretBytes), String> {
    let mut raw = Vec::with_capacity(256);
    io::stdin()
        .take((MAX_STDIN_CREDENTIAL_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| format!("failed reading credential from stdin: {e}"))?;
    let secret_buf = SecretBytes::new(raw);
    if secret_buf.as_slice().len() > MAX_STDIN_CREDENTIAL_BYTES {
        return Err("link credential exceeds 4 KiB stdin limit".to_owned());
    }
    let text = std::str::from_utf8(secret_buf.as_slice())
        .map_err(|_| "invalid link credential UTF-8".to_owned())?
        .trim();
    let parsed: StdinLinkCredential =
        serde_json::from_str(text).map_err(|_| "invalid link credential JSON".to_owned())?;
    if !is_valid_key_id(&parsed.api_key_id) || !is_valid_link_token_format(&parsed.key) {
        return Err("invalid link credential shape".to_owned());
    }
    let key_bytes = SecretBytes::new(parsed.key.into_bytes());
    Ok((parsed.api_key_id, key_bytes))
}

struct SettingsFetchError {
    retryable: bool,
    message: String,
}

impl std::fmt::Display for SettingsFetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

fn fetch_home_settings_doc(
    tunnel_port: u16,
    creds: &RelayCredentials,
) -> Result<HomeCodexSettingsDocument, SettingsFetchError> {
    let (head, body, _) = fetch_home_authenticated(
        tunnel_port,
        creds,
        "GET",
        "/v1/link-management/codex-settings",
        RelayAuthKind::Bearer,
        None,
        64 * 1024,
    )
    .map_err(|e| SettingsFetchError {
        retryable: matches!(e, UpstreamError::HomeUnreachable(_)),
        message: format!("codex-settings fetch failed: {e:?}"),
    })?;
    if head.status == 404 {
        return Ok(HomeCodexSettingsDocument {
            version: 1,
            home: HomeIdentity {
                name: "home".to_owned(),
                version: OCX_PROTOCOL_COMPAT_VERSION.to_owned(),
            },
            settings: HomeCodexSettings {
                fast_mode: None,
                multi_agent_mode: None,
                web_search_sidecar_enabled: true,
                subagent_defaults: None,
            },
        });
    }
    if head.status != 200 {
        return Err(SettingsFetchError {
            retryable: head.status >= 500,
            message: format!("Home codex-settings returned HTTP {}", head.status),
        });
    }
    parse_home_codex_settings_document(&body).ok_or_else(|| SettingsFetchError {
        retryable: false,
        message: "Home codex-settings failed strict schema validation".to_owned(),
    })
}

fn fetch_home_routing_doc(
    tunnel_port: u16,
    creds: &RelayCredentials,
) -> Result<Option<CodexRoutingDocument>, SettingsFetchError> {
    let (head, body, _) = fetch_home_authenticated(
        tunnel_port,
        creds,
        "GET",
        "/v1/link-management/codex-routing",
        RelayAuthKind::Bearer,
        None,
        4096,
    )
    .map_err(|e| SettingsFetchError {
        retryable: matches!(e, UpstreamError::HomeUnreachable(_)),
        message: format!("codex-routing fetch failed: {e:?}"),
    })?;
    match head.status {
        404 => Ok(None),
        200 => parse_codex_routing_document(&body)
            .map(Some)
            .ok_or_else(|| SettingsFetchError {
                retryable: false,
                message: "Home codex-routing failed strict schema validation".into(),
            }),
        status => Err(SettingsFetchError {
            retryable: status >= 500,
            message: format!("Home codex-routing returned HTTP {status}"),
        }),
    }
}

fn cmd_status(args: &[String]) -> u8 {
    let wants_json = args.iter().any(|a| a == "--json");
    if args.iter().any(|a| a != "--json") {
        eprintln!("Usage: ocx status [--json]");
        return 1;
    }
    let paths = current_paths();
    let state_opt = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) => Some(*st),
        _ => None,
    };
    let port = state_opt
        .as_ref()
        .map(|s| s.listen_port)
        .unwrap_or_else(default_listen_port);
    let live = probe_local_healthz(port, Duration::from_millis(500));
    let verified_live = live.filter(|h| {
        h.service == "opencodex"
            && h.role.as_deref() == Some("client")
            && h.ephemeral_child == Some(true)
            && h.port == port
            && state_opt
                .as_ref()
                .and_then(|s| s.daemon_pid)
                .is_none_or(|expected| expected == h.pid)
    });
    let running = verified_live.is_some();
    let (digest, last_apply_at) = match state_opt.as_ref().and_then(|s| s.applied_settings.as_ref())
    {
        Some(rec) => (Some(rec.digest.clone()), Some(rec.applied_at_ms)),
        None => (None, None),
    };
    let runtime_started_at = if running {
        state_opt.as_ref().and_then(|s| s.daemon_started_at_ms)
    } else {
        None
    };
    let payload = serde_json::json!({
        "schemaVersion": 1,
        "ephemeralChild": true,
        "runtimeRole": if state_opt.is_some() { "client" } else { "standalone" },
        "proxy": {
            "running": running,
            "pid": verified_live.as_ref().map(|h| h.pid),
            "buildVersion": verified_live.as_ref().and_then(|h| h.build_version.clone()),
            "binarySha256": verified_live.as_ref().and_then(|h| h.binary_sha256.clone()),
            "exeReplaced": verified_live.as_ref().and_then(|h| h.exe_replaced),
            "health": {
                "ok": running,
                "url": format!("http://127.0.0.1:{port}/healthz"),
            }
        },
        "build": crate::build_identity::RunningIdentity::capture().json_fields(),
        "listen": { "port": port, "hostname": "127.0.0.1" },
        "connection": match &state_opt {
            Some(st) => serde_json::json!({
                "state": "connected",
                "transport": "link",
                "serverUrl": format!("http://127.0.0.1:{}", st.tunnel_port),
                "apiKeyId": st.api_key_id,
                "link": { "linkId": st.link_id, "tunnelPort": st.tunnel_port },
                "readiness": "ready",
            }),
            None => serde_json::json!({ "state": "disconnected" }),
        },
        "appliedCodexSettingsDigest": digest,
        "appliedCodexRoutingDigest":state_opt.as_ref().and_then(|s|applied_digest(&paths,&s.link_id)),
        "lastApplyAt": last_apply_at,
        "runtimeStartedAt": runtime_started_at,
    });
    if wants_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        );
    } else {
        println!(
            "ocx-child: {} (port {port}, proxy {})",
            if state_opt.is_some() {
                "attached"
            } else {
                "detached"
            },
            if running { "running" } else { "stopped" }
        );
    }
    0
}

fn cmd_connect_status(args: &[String]) -> u8 {
    let wants_json = args.iter().any(|a| a == "--json");
    let paths = current_paths();
    let payload = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) => serde_json::json!({
            "state": "connected",
            "transport": "link",
            "link": { "linkId": st.link_id, "tunnelPort": st.tunnel_port },
            "serverUrl": format!("http://127.0.0.1:{}", st.tunnel_port),
            "apiKeyId": st.api_key_id,
            "protocolVersion": 1,
            "catalog": if paths.codex_catalog_path().exists() { "present" } else { "missing" },
            "token": if paths.key_file.exists() { "owned" } else { "missing" },
            "readiness": "ready",
        }),
        StateReadOutcome::Absent => serde_json::json!({ "state": "disconnected" }),
        StateReadOutcome::Invalid(reason) => {
            serde_json::json!({ "state": "invalid", "reason": reason.to_string() })
        }
    };
    if wants_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        );
    } else {
        println!(
            "Connection: {}",
            payload["state"].as_str().unwrap_or("unknown")
        );
    }
    0
}

fn cmd_link_status(args: &[String]) -> u8 {
    let wants_json = args.iter().any(|a| a == "--json");
    let paths = current_paths();
    let payload = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) => serde_json::json!({
            "role": "child",
            "listener": { "state": "off", "port": null },
            "links": [],
            "child": null,
            "linkId": st.link_id,
            "tunnelPort": st.tunnel_port,
        }),
        _ => serde_json::json!({
            "role": "standalone",
            "listener": { "state": "off", "port": null },
            "links": [],
            "child": null,
        }),
    };
    if wants_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        );
    } else {
        println!("Role: {}", payload["role"].as_str().unwrap_or("standalone"));
    }
    0
}

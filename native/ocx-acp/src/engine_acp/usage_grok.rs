// Copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-acp/src/usage_grok.rs (MIT).
//! Grok billing/credit usage probe, lifted from GOAT v1 (`goat-si/goat` `@916b5ccc1b2`):
//! - `packages/provider-grok/src/server/usageLimits.ts:1-177`
//!
//! Security & secret hygiene:
//! - Strict credential gating prevents reading credits for API-key or alternate-deployment accounts
//!   (`XAI_API_KEY`, 12 alternate-auth env vars, `[auth]`/`[grok_com_config]`/`[endpoints]` TOML
//!   sections, and `auth_mode == "api_key"`).
//! - Bearer tokens are NEVER logged, and `reqwest::redirect::Policy::none()` prevents cross-origin
//!   redirect leaks.
//! - Strict 10 s timeout and bounded response size.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use futures::StreamExt;
use goat2_contracts::{
    ProviderInstanceId, ProviderProbeResult, ProviderUsageSnapshot, ProviderUsageStatus,
    ProviderUsageWindow, ServerProviderAuthStatus, ServerProviderState, UsageWindowKind,
};
use goat2_engine_api::ProbeUsageUpdate;
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;

use crate::engine::AcpEngineFactory;
use crate::items::{normalize_rfc3339, now_ms, parse_rfc3339_ms, rfc3339_ms};
use crate::probe::support::{command_environments, safe_process_cwd};
use crate::probe::{ProbeConfig, effective_command};

/// v1 `GROK_USAGE_URL` (`packages/provider-grok/src/server/usageLimits.ts:24`).
pub const GROK_USAGE_URL: &str = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

/// v1 `usageLimits.ts:95-110`: alternate-auth env vars that select another deployment/account.
const GROK_ALT_AUTH_ENV_VARS: [&str; 12] = [
    "GROK_OIDC_ISSUER",
    "GROK_OIDC_CLIENT_ID",
    "GROK_OAUTH2_ISSUER",
    "GROK_OAUTH2_CLIENT_ID",
    "GROK_OAUTH2_PRINCIPAL_TYPE",
    "GROK_OAUTH2_PRINCIPAL_ID",
    "GROK_AUTH_PROVIDER_COMMAND",
    "GROK_LOCAL_AUTH",
    "GROK_CLI_CHAT_PROXY_BASE_URL",
    "GROK_MODELS_BASE_URL",
    "GROK_CONFIG",
    "GROK_CONFIG_PATH",
];

const SYSTEM_CONFIG_PATHS: [&str; 2] = [
    "/etc/grok/managed_config.toml",
    "/etc/grok/requirements.toml",
];

/// v1 `usageLimits.ts:141-143`: exact keys for default Grok accounts in `auth.json`.
const PRIMARY_CREDENTIAL_KEY: &str = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";
const FALLBACK_CREDENTIAL_KEY: &str = "https://accounts.x.ai/sign-in";

/// v1 `usageLimits.ts:127`: TOML sections/keys that alter selected account or endpoints.
static CUSTOM_TOML_SECTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^\s*(?:\[\[?\s*)?["']?(?:auth|grok_com_config|endpoints)["']?\s*[.\]=]"#)
        .expect("valid grok toml gate regex")
});

#[derive(Deserialize)]
struct GrokCredentialEntry {
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    auth_mode: Option<String>,
}

struct GrokCredential {
    token: String,
}

enum CredentialLookup {
    Found(GrokCredential),
    Unsupported,
    Failed,
}

fn non_blank(value: Option<&String>) -> Option<&str> {
    value
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn resolve_grok_home(env: &BTreeMap<String, String>, allow_default_home: bool) -> Option<PathBuf> {
    if let Some(home) = non_blank(env.get("GROK_HOME")) {
        return Some(PathBuf::from(home));
    }
    if !allow_default_home {
        return None;
    }
    let user_home = non_blank(env.get("HOME"))
        .or_else(|| non_blank(env.get("USERPROFILE")))
        .map(PathBuf::from)?;
    Some(user_home.join(".grok"))
}

/// v1 `readGrokCredential` (`usageLimits.ts:88-145`).
async fn read_grok_credential(
    env: &BTreeMap<String, String>,
    system_config_paths: &[&Path],
    allow_default_home: bool,
) -> CredentialLookup {
    if non_blank(env.get("XAI_API_KEY")).is_some() {
        return CredentialLookup::Unsupported;
    }
    if GROK_ALT_AUTH_ENV_VARS
        .iter()
        .any(|name| non_blank(env.get(*name)).is_some())
    {
        return CredentialLookup::Unsupported;
    }
    let Some(home) = resolve_grok_home(env, allow_default_home) else {
        return CredentialLookup::Unsupported;
    };
    let mut config_paths = vec![
        home.join("config.toml"),
        home.join("managed_config.toml"),
        home.join("requirements.toml"),
    ];
    config_paths.extend(system_config_paths.iter().map(|p| p.to_path_buf()));
    for config_path in config_paths {
        let text = match tokio::fs::read_to_string(&config_path).await {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return CredentialLookup::Failed,
        };
        if CUSTOM_TOML_SECTION.is_match(&text) {
            return CredentialLookup::Unsupported;
        }
    }

    let contents = match non_blank(env.get("GROK_AUTH")) {
        Some(raw) => raw.to_owned(),
        None => match tokio::fs::read_to_string(home.join("auth.json")).await {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => "{}".to_owned(),
            Err(_) => return CredentialLookup::Failed,
        },
    };
    // A UTF-8 BOM (an `auth.json` saved by a Windows editor) is not JSON; it is dropped
    // (fuck-powershell `windows-utf8-bom-json-parse`).
    let contents = contents.strip_prefix('\u{FEFF}').unwrap_or(&contents);
    let Ok(mut credentials) = serde_json::from_str::<HashMapAlias>(contents) else {
        return CredentialLookup::Failed;
    };
    let entry = credentials
        .remove(PRIMARY_CREDENTIAL_KEY)
        .or_else(|| credentials.remove(FALLBACK_CREDENTIAL_KEY));
    let Some(entry) = entry else {
        return CredentialLookup::Unsupported;
    };
    if entry.auth_mode.as_deref() == Some("api_key") {
        return CredentialLookup::Unsupported;
    }
    let Some(token) = entry
        .key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return CredentialLookup::Unsupported;
    };
    CredentialLookup::Found(GrokCredential { token })
}

type HashMapAlias = std::collections::HashMap<String, GrokCredentialEntry>;

/// Parse `/v1/billing?format=credits` response into a `ProviderUsageSnapshot`
/// (v1 `grokUsageResponseToLimits`, `usageLimits.ts:59-86`).
pub fn grok_usage_response_to_snapshot(
    instance_id: ProviderInstanceId,
    response: &Value,
    checked_at: String,
) -> ProviderUsageSnapshot {
    let config = response.get("config").and_then(Value::as_object);
    let period = config
        .and_then(|c| c.get("currentPeriod"))
        .and_then(Value::as_object);
    let period_type = period
        .and_then(|p| p.get("type"))
        .and_then(Value::as_str)
        .map(|s| s.strip_prefix("USAGE_PERIOD_TYPE_").unwrap_or(s));
    let kind = match period_type {
        Some("WEEKLY") => UsageWindowKind::Weekly,
        Some("MONTHLY") => UsageWindowKind::Monthly,
        _ => UsageWindowKind::Other,
    };
    let start_ms = period
        .and_then(|p| p.get("start"))
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms);
    let end_str = period.and_then(|p| p.get("end")).and_then(Value::as_str);
    let end_ms = end_str.and_then(parse_rfc3339_ms);
    let window_duration_mins = match (start_ms, end_ms) {
        (Some(start), Some(end)) if end > start => {
            let mins = ((end - start) as f64 / 60_000.0).round() as u64;
            (mins > 0).then_some(mins)
        }
        _ => None,
    };

    let mut used_percent = config
        .and_then(|c| c.get("creditUsagePercent"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    if used_percent.is_none()
        && matches!(kind, UsageWindowKind::Weekly | UsageWindowKind::Monthly)
        && start_ms.zip(end_ms).is_some_and(|(s, e)| s < e)
    {
        // Grok omits a zero percentage while retaining the complete subscription period.
        used_percent = Some(0.0);
    }
    let Some(used_percent) = used_percent else {
        return ProviderUsageSnapshot {
            provider_instance_id: instance_id,
            account_id: None,
            checked_at,
            windows: Vec::new(),
            status: None,
            status_detail: None,
            credits: None,
            reset_credits: None,
        };
    };

    let label = match kind {
        UsageWindowKind::Weekly => "Weekly",
        UsageWindowKind::Monthly => "Monthly",
        _ => "Subscription",
    };
    let window = ProviderUsageWindow {
        id: "subscription".to_owned(),
        kind,
        label: label.to_owned(),
        model_ids: None,
        used_percent: used_percent.clamp(0.0, 100.0),
        resets_at: end_str.and_then(normalize_rfc3339),
        window_duration_mins,
        exhausted: None,
        observed_at: None,
    };
    ProviderUsageSnapshot {
        provider_instance_id: instance_id,
        account_id: None,
        checked_at,
        windows: vec![window],
        status: None,
        status_detail: None,
        credits: None,
        reset_credits: None,
    }
}

fn unavailable(
    instance_id: &ProviderInstanceId,
    checked_at: String,
    detail: &str,
) -> ProbeUsageUpdate {
    ProbeUsageUpdate::Snapshot(ProviderUsageSnapshot {
        provider_instance_id: instance_id.clone(),
        account_id: None,
        checked_at,
        windows: Vec::new(),
        status: Some(ProviderUsageStatus::Unavailable),
        status_detail: Some(detail.to_owned()),
        credits: None,
        reset_credits: None,
    })
}

async fn read_bounded_bytes(response: reqwest::Response) -> Option<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return None;
    }
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

/// Core Grok usage probe with injectable URL and system config paths (default 6 s timeout).
pub async fn probe_grok_usage_with(
    instance_id: &ProviderInstanceId,
    env: &BTreeMap<String, String>,
    usage_url: &str,
    system_config_paths: &[&Path],
) -> ProbeUsageUpdate {
    probe_grok_usage_with_budget(
        instance_id,
        env,
        usage_url,
        system_config_paths,
        DEFAULT_TIMEOUT,
    )
    .await
}

/// Core Grok usage probe bounded by `budget`.
pub async fn probe_grok_usage_with_budget(
    instance_id: &ProviderInstanceId,
    env: &BTreeMap<String, String>,
    usage_url: &str,
    system_config_paths: &[&Path],
    budget: Duration,
) -> ProbeUsageUpdate {
    let allow_default_home = instance_id.as_str() == "grok";
    let run = async {
        let credential =
            match read_grok_credential(env, system_config_paths, allow_default_home).await {
                CredentialLookup::Found(cred) => cred,
                CredentialLookup::Unsupported => return ProbeUsageUpdate::Clear,
                CredentialLookup::Failed => {
                    return unavailable(
                        instance_id,
                        rfc3339_ms(now_ms()),
                        "Could not read Grok account credentials",
                    );
                }
            };

        let Ok(client) = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(budget)
            .build()
        else {
            return unavailable(
                instance_id,
                rfc3339_ms(now_ms()),
                "Grok billing quota check failed",
            );
        };

        let response = match client
            .get(usage_url)
            .header("Authorization", format!("Bearer {}", credential.token))
            .send()
            .await
        {
            Ok(response) => response,
            Err(err) => {
                let detail = if err.is_timeout() {
                    "Grok billing quota check timed out"
                } else {
                    "Grok billing quota check failed"
                };
                return unavailable(instance_id, rfc3339_ms(now_ms()), detail);
            }
        };

        let status = response.status();
        let Some(bytes) = read_bounded_bytes(response).await else {
            return unavailable(
                instance_id,
                rfc3339_ms(now_ms()),
                "Grok billing quota check failed",
            );
        };
        let checked_at = rfc3339_ms(now_ms());
        // Both xAI's `403 WKE=privacy-mode:` refusal and other non-2xx responses report Unavailable.
        if !status.is_success() {
            return unavailable(instance_id, checked_at, "Grok billing quota check failed");
        }
        let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
            return unavailable(instance_id, checked_at, "Grok billing quota check failed");
        };
        ProbeUsageUpdate::Snapshot(grok_usage_response_to_snapshot(
            instance_id.clone(),
            &body,
            checked_at,
        ))
    };

    match tokio::time::timeout(budget, run).await {
        Ok(update) => update,
        Err(_) => unavailable(
            instance_id,
            rfc3339_ms(now_ms()),
            "Grok billing quota check timed out",
        ),
    }
}

/// Production entry point invoked by `probe::probe_instance_full` for the Grok flavor.
pub async fn probe_grok_usage(
    factory: &AcpEngineFactory,
    config: &ProbeConfig,
    instance_id: &ProviderInstanceId,
    probe: &ProviderProbeResult,
    budget: Duration,
) -> ProbeUsageUpdate {
    if !config.enabled
        || !probe.installed
        || probe.status == ServerProviderState::Disabled
        || probe.auth.status == ServerProviderAuthStatus::Unauthenticated
    {
        return ProbeUsageUpdate::Clear;
    }
    if probe.auth.status != ServerProviderAuthStatus::Authenticated {
        return ProbeUsageUpdate::Unchanged;
    }
    let Some(spawn_cwd) = safe_process_cwd() else {
        return ProbeUsageUpdate::Unchanged;
    };
    let Ok(command) = effective_command(factory, config, &spawn_cwd) else {
        return ProbeUsageUpdate::Unchanged;
    };
    let (environment, _) = command_environments(&command);
    let system_paths: Vec<&Path> = SYSTEM_CONFIG_PATHS.iter().map(Path::new).collect();
    probe_grok_usage_with_budget(
        instance_id,
        &environment,
        GROK_USAGE_URL,
        &system_paths,
        budget,
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    async fn spawn_mock_billing<F>(handler: F) -> String
    where
        F: Fn(String) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let (status, body) = handler(req);
                    let reason = if status == 200 { "OK" } else { "ERR" };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}/v1/billing?format=credits")
    }

    #[test]
    fn parses_weekly_monthly_omitted_zero_and_rejects_impossible_calendar_dates() {
        let id = ProviderInstanceId::new("grok");
        let at = "2026-11-30T10:00:00.000Z".to_owned();

        // Weekly with explicit percentage.
        let weekly = grok_usage_response_to_snapshot(
            id.clone(),
            &json!({
                "config": {
                    "creditUsagePercent": 37.5,
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_WEEKLY",
                        "start": "2026-11-23T00:00:00Z",
                        "end": "2026-11-30T00:00:00Z"
                    }
                }
            }),
            at.clone(),
        );
        assert_eq!(weekly.windows.len(), 1);
        assert_eq!(weekly.windows[0].id, "subscription");
        assert_eq!(weekly.windows[0].kind, UsageWindowKind::Weekly);
        assert_eq!(weekly.windows[0].label, "Weekly");
        assert_eq!(weekly.windows[0].used_percent, 37.5);
        assert_eq!(weekly.windows[0].window_duration_mins, Some(10080));
        assert_eq!(
            weekly.windows[0].resets_at.as_deref(),
            Some("2026-11-30T00:00:00.000Z")
        );

        // Monthly with omitted creditUsagePercent -> defaults to 0% when start < end.
        let monthly_zero = grok_usage_response_to_snapshot(
            id.clone(),
            &json!({
                "config": {
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_MONTHLY",
                        "start": "2026-11-01T00:00:00Z",
                        "end": "2026-12-01T00:00:00Z"
                    }
                }
            }),
            at.clone(),
        );
        assert_eq!(monthly_zero.windows.len(), 1);
        assert_eq!(monthly_zero.windows[0].kind, UsageWindowKind::Monthly);
        assert_eq!(monthly_zero.windows[0].label, "Monthly");
        assert_eq!(monthly_zero.windows[0].used_percent, 0.0);
        assert_eq!(
            monthly_zero.windows[0].window_duration_mins,
            Some(30 * 24 * 60)
        );

        // Impossible calendar date (Feb 30) fails boundary check, so omitted percent does not default to 0.
        let invalid_date = grok_usage_response_to_snapshot(
            id,
            &json!({
                "config": {
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_MONTHLY",
                        "start": "2026-02-30T00:00:00Z",
                        "end": "2026-03-30T00:00:00Z"
                    }
                }
            }),
            at,
        );
        assert!(invalid_date.windows.is_empty());
    }

    #[tokio::test]
    async fn gates_api_key_alternate_env_toml_sections_and_handles_privacy_mode_403() {
        let dir = tempfile::tempdir().unwrap();
        let grok_home = dir.path().join("grok-home");
        std::fs::create_dir_all(&grok_home).unwrap();

        let write_auth = |body: Value| {
            std::fs::write(
                grok_home.join("auth.json"),
                // With a UTF-8 BOM, as a Windows editor saves it (windows-utf8-bom-json-parse).
                format!("\u{FEFF}{}", serde_json::to_string(&body).unwrap()),
            )
            .unwrap();
        };
        write_auth(json!({
            PRIMARY_CREDENTIAL_KEY: {
                "key": "grok-bearer-test-token",
                "auth_mode": "oauth",
                "email": "user@example.com"
            }
        }));

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let mode = Arc::new(AtomicUsize::new(0)); // 0 = 200 ok, 1 = 403 privacy-mode
        let mode_clone = Arc::clone(&mode);

        let url = spawn_mock_billing(move |req| {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            assert!(
                req.to_ascii_lowercase()
                    .contains("authorization: bearer grok-bearer-test-token")
            );
            if mode_clone.load(Ordering::SeqCst) == 0 {
                (
                    200,
                    json!({
                        "config": {
                            "creditUsagePercent": 52,
                            "currentPeriod": {
                                "type": "USAGE_PERIOD_TYPE_WEEKLY",
                                "start": "2026-11-23T00:00:00Z",
                                "end": "2026-11-30T00:00:00Z"
                            }
                        }
                    })
                    .to_string(),
                )
            } else {
                (
                    403,
                    json!({ "error": "blocked WKE=privacy-mode: legacy" }).to_string(),
                )
            }
        })
        .await;

        let base_env = || {
            let mut env = BTreeMap::new();
            env.insert(
                "GROK_HOME".to_owned(),
                grok_home.to_string_lossy().into_owned(),
            );
            env
        };
        let id = ProviderInstanceId::new("grok");

        // 1. Valid OAuth account -> Snapshot with 52% weekly window.
        match probe_grok_usage_with(&id, &base_env(), &url, &[]).await {
            ProbeUsageUpdate::Snapshot(snap) => {
                assert_eq!(snap.status, None);
                assert_eq!(snap.windows.len(), 1);
                assert_eq!(snap.windows[0].used_percent, 52.0);
                assert_eq!(snap.windows[0].kind, UsageWindowKind::Weekly);
            }
            other => panic!("expected snapshot, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // 2. 403 WKE=privacy-mode: -> Unavailable snapshot.
        mode.store(1, Ordering::SeqCst);
        match probe_grok_usage_with(&id, &base_env(), &url, &[]).await {
            ProbeUsageUpdate::Snapshot(snap) => {
                assert_eq!(snap.status, Some(ProviderUsageStatus::Unavailable));
                assert_eq!(
                    snap.status_detail.as_deref(),
                    Some("Grok billing quota check failed")
                );
                let detail = snap.status_detail.as_deref().unwrap();
                assert!(!detail.contains("grok-bearer-test-token"));
                assert!(!detail.contains("WKE=privacy-mode"));
                assert!(snap.windows.is_empty());
            }
            other => panic!("expected unavailable snapshot, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // 3. XAI_API_KEY env gating -> Clear without hitting network.
        let mut env_api = base_env();
        env_api.insert("XAI_API_KEY".to_owned(), "xai-secret".to_owned());
        assert_eq!(
            probe_grok_usage_with(&id, &env_api, &url, &[]).await,
            ProbeUsageUpdate::Clear
        );

        // 4. Every alternate-auth env var gates -> Clear without hitting network.
        for var in GROK_ALT_AUTH_ENV_VARS {
            let mut env_alt = base_env();
            env_alt.insert(var.to_owned(), "custom-val".to_owned());
            assert_eq!(
                probe_grok_usage_with(&id, &env_alt, &url, &[]).await,
                ProbeUsageUpdate::Clear,
                "env var {var} must gate Grok usage probe"
            );
        }

        // 5. TOML [endpoints] section gating -> Clear without hitting network.
        std::fs::write(
            grok_home.join("config.toml"),
            "[endpoints]\nchat = \"https://corp.example\"\n",
        )
        .unwrap();
        assert_eq!(
            probe_grok_usage_with(&id, &base_env(), &url, &[]).await,
            ProbeUsageUpdate::Clear
        );
        std::fs::remove_file(grok_home.join("config.toml")).unwrap();

        // 6. auth_mode == "api_key" in auth.json -> Clear without hitting network.
        write_auth(json!({
            PRIMARY_CREDENTIAL_KEY: {
                "key": "xai-key-from-auth-json",
                "auth_mode": "api_key"
            }
        }));
        assert_eq!(
            probe_grok_usage_with(&id, &base_env(), &url, &[]).await,
            ProbeUsageUpdate::Clear
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "gated probes must never call the billing endpoint"
        );

        // 7. GROK_AUTH env with fallback sign-in key works when auth.json is api_key.
        mode.store(0, Ordering::SeqCst);
        let mut env_grok_auth = base_env();
        env_grok_auth.insert(
            "GROK_AUTH".to_owned(),
            json!({
                FALLBACK_CREDENTIAL_KEY: {
                    "key": "grok-bearer-test-token",
                    "auth_mode": "oauth"
                }
            })
            .to_string(),
        );
        match probe_grok_usage_with(&id, &env_grok_auth, &url, &[]).await {
            ProbeUsageUpdate::Snapshot(snap) => {
                assert_eq!(snap.status, None);
                assert_eq!(snap.windows.len(), 1);
                assert_eq!(snap.windows[0].used_percent, 52.0);
            }
            other => panic!("expected snapshot via GROK_AUTH fallback key, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn stalling_billing_endpoint_times_out_within_short_budget() {
        let dir = tempfile::tempdir().unwrap();
        let grok_home = dir.path().join("grok-home");
        std::fs::create_dir_all(&grok_home).unwrap();
        std::fs::write(
            grok_home.join("auth.json"),
            json!({
                PRIMARY_CREDENTIAL_KEY: {
                    "key": "grok-slow-token",
                    "auth_mode": "oauth"
                }
            })
            .to_string(),
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((_socket, _)) = listener.accept().await {
                // Hold connection open well past the short budget.
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });

        let mut env = BTreeMap::new();
        env.insert(
            "GROK_HOME".to_owned(),
            grok_home.to_string_lossy().into_owned(),
        );
        let url = format!("http://{addr}/v1/billing?format=credits");
        let id = ProviderInstanceId::new("grok");

        let started = std::time::Instant::now();
        let update =
            probe_grok_usage_with_budget(&id, &env, &url, &[], Duration::from_millis(250)).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "stalling billing endpoint must time out cleanly inside short budget, took {:?}",
            started.elapsed()
        );
        match update {
            ProbeUsageUpdate::Snapshot(snap) => {
                assert_eq!(snap.status, Some(ProviderUsageStatus::Unavailable));
                assert_eq!(
                    snap.status_detail.as_deref(),
                    Some("Grok billing quota check timed out")
                );
                assert!(
                    !snap
                        .status_detail
                        .as_deref()
                        .unwrap()
                        .contains("grok-slow-token")
                );
                assert!(snap.windows.is_empty());
            }
            other => panic!("expected unavailable snapshot on timeout, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn secondary_grok_instance_never_falls_back_to_default_home() {
        let dir = tempfile::tempdir().unwrap();
        let default_grok = dir.path().join(".grok");
        std::fs::create_dir_all(&default_grok).unwrap();
        std::fs::write(
            default_grok.join("auth.json"),
            json!({
                PRIMARY_CREDENTIAL_KEY: {
                    "key": "primary-grok-token",
                    "auth_mode": "oauth"
                }
            })
            .to_string(),
        )
        .unwrap();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_for_server = Arc::clone(&hits);
        let url = spawn_mock_billing(move |_req| {
            hits_for_server.fetch_add(1, Ordering::SeqCst);
            (
                200,
                json!({
                    "config": {
                        "currentPeriod": {
                            "type": "USAGE_PERIOD_TYPE_WEEKLY",
                            "start": "2026-12-01T00:00:00Z",
                            "end": "2026-12-08T00:00:00Z"
                        },
                        "creditUsagePercent": 24.0
                    }
                })
                .to_string(),
            )
        })
        .await;

        let mut env = BTreeMap::new();
        env.insert("HOME".to_owned(), dir.path().to_string_lossy().into_owned());
        let secondary = ProviderInstanceId::new("grok-2");
        let update = probe_grok_usage_with(&secondary, &env, &url, &[]).await;
        assert_eq!(
            update,
            ProbeUsageUpdate::Clear,
            "secondary Grok instance without explicit GROK_HOME must never read primary ~/.grok"
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "billing endpoint must not be called with primary ~/.grok credentials"
        );
    }
}

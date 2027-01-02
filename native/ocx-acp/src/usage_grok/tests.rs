use serde_json::json as value;

use super::*;
use crate::test_http::{Answer, Request, Server, json};
use crate::usage_wire::now_ms;
use ocx_core_wasm::quota::QuotaStatus;

const KEY: &str = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";

struct Home(PathBuf);

impl Home {
    fn new(label: &str) -> Self {
        let name = format!("ocx-acp-grok-{label}-{}-{}", std::process::id(), now_ms());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(dir.join(".grok")).unwrap();
        Self(dir)
    }

    fn write(&self, name: &str, text: &str) {
        std::fs::write(self.0.join(".grok").join(name), text).unwrap();
    }

    fn sign_in(&self, entry: Value) {
        self.write("auth.json", &value!({ KEY: entry }).to_string());
    }

    /// A probe of this home that asks `server`.
    fn probe(&self, server: &Server, extra: &[(&str, &str)]) -> GrokUsageProbe {
        let mut env = BTreeMap::from([("HOME".to_string(), self.0.to_string_lossy().into())]);
        for (key, value) in current_host_env() {
            if key.to_ascii_lowercase().ends_with("_proxy") {
                env.insert(key, value);
            }
        }
        for (key, value) in extra {
            env.insert((*key).to_string(), (*value).to_string());
        }
        GrokUsageProbe {
            host_env_override: Some(env),
            credits_url: format!("{}/v1/billing?format=credits", server.base),
            system_config_files: Vec::new(),
            ..GrokUsageProbe::new()
        }
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn token() -> Value {
    value!({ "key": "canary-token", "auth_mode": "oidc", "user_id": "user-1" })
}

fn weekly() -> Answer {
    json(
        200,
        serde_json::from_str(include_str!("../../tests/fixtures/grok_credits.json")).unwrap(),
    )
}

async fn answering(answer: Answer) -> Server {
    Server::start(move |_, _: &Request| Some(answer.clone())).await
}

fn assert_failure(quota: &UnifiedAccountQuota, status: QuotaStatus, context: &str) {
    assert_eq!(quota.status, status, "{context}: {quota:?}");
    assert!(quota.groups.is_empty(), "{context}");
    let wire = serde_json::to_string(quota).unwrap();
    assert!(!wire.contains("canary"), "{context}: {wire}");
}

#[tokio::test]
async fn one_request_reads_the_credits() {
    let home = Home::new("ok");
    home.sign_in(token());
    // Editors on Windows may add a byte order mark.
    let text = std::fs::read_to_string(home.0.join(".grok/auth.json")).unwrap();
    home.write("auth.json", &format!("\u{FEFF}{text}"));
    let server = answering(weekly()).await;
    let quota = home.probe(&server, &[]).run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.source, Some(QuotaSource::GrokBillingCredits));
    assert_eq!(quota.groups[0].buckets[0].remaining_fraction, 0.625);

    let seen = server.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, "/v1/billing?format=credits");
    for header in ["get /v1/billing", "authorization: bearer canary-token\r\n"] {
        assert!(seen[0].head.contains(header), "{header}");
    }
}

#[tokio::test]
async fn failed_requests_are_unavailable_without_provider_text() {
    let home = Home::new("http");
    home.sign_in(token());
    let redirect = Answer {
        headers: vec![("location", "https://canary.example.invalid/".to_string())],
        ..json(302, value!({}))
    };
    let oversized = Answer {
        body: " ".repeat(256 * 1024 + 1),
        ..weekly()
    };
    let text = Answer {
        body: "canary".to_string(),
        ..weekly()
    };
    for answer in [
        json(401, value!({ "error": "canary" })),
        json(403, value!({ "error": "canary [WKE=privacy-mode:legacy]" })),
        json(429, value!({})),
        json(500, value!({ "error": "canary" })),
        json(200, value!({ "config": {} })),
        redirect,
        oversized,
        text,
    ] {
        let context = format!("{} {}", answer.status, answer.body.len());
        let server = answering(answer).await;
        let quota = home.probe(&server, &[]).run().await;
        assert_failure(&quota, QuotaStatus::Unavailable, &context);
        assert_eq!(server.seen().len(), 1, "{context}");
    }
}

#[tokio::test]
async fn a_silent_or_missing_server_is_unavailable() {
    let home = Home::new("silent");
    home.sign_in(token());
    let server = Server::start(|_, _| None).await;
    let mut probe = home.probe(&server, &[]);
    probe.budget = Duration::from_millis(300);
    let quota = probe.run().await;
    assert_failure(&quota, QuotaStatus::Unavailable, "silent");
    assert_eq!(
        quota.detail.as_deref(),
        Some("the Grok usage check timed out")
    );

    probe.budget = DEFAULT_BUDGET;
    probe.credits_url = "http://127.0.0.1:1/".to_string();
    assert_failure(&probe.run().await, QuotaStatus::Unavailable, "refused");
}

#[tokio::test]
async fn the_token_stays_home_when_the_cli_uses_another_account() {
    let home = Home::new("gated");
    home.sign_in(token());
    let server = answering(weekly()).await;
    for key in [
        "XAI_API_KEY",
        "GROK_OIDC_ISSUER",
        "GROK_LOCAL_AUTH",
        "GROK_CONFIG",
    ] {
        let quota = home.probe(&server, &[(key, "canary")]).run().await;
        assert_failure(&quota, QuotaStatus::Unavailable, key);
    }
    for file in ["config.toml", "managed_config.toml", "requirements.toml"] {
        home.write(
            file,
            "\u{FEFF}[endpoints]\nchat = \"https://canary\"\n\n[ui]\ntheme = \"x\"\n",
        );
        let quota = home.probe(&server, &[]).run().await;
        assert_failure(&quota, QuotaStatus::Unavailable, file);
        std::fs::remove_file(home.0.join(".grok").join(file)).unwrap();
    }
    let mut managed = home.probe(&server, &[]);
    let system = home.0.join("system.toml");
    std::fs::write(&system, "auth.provider = \"canary\"").unwrap();
    managed.system_config_files = vec![system];
    assert_failure(
        &managed.run().await,
        QuotaStatus::Unavailable,
        "system file",
    );

    std::fs::create_dir(home.0.join(".grok/config.toml")).unwrap();
    let quota = home.probe(&server, &[]).run().await;
    assert_failure(
        &quota,
        QuotaStatus::Unavailable,
        "an unreadable setting is not ignored",
    );
    assert!(server.seen().is_empty());
}

#[tokio::test]
async fn sign_in_states_are_told_apart_without_a_request() {
    let home = Home::new("states");
    let server = answering(weekly()).await;
    let run = async |auth: Option<&str>| {
        match auth {
            Some(text) => home.write("auth.json", text),
            None => drop(std::fs::remove_file(home.0.join(".grok/auth.json"))),
        }
        home.probe(&server, &[]).run().await
    };
    // Without a sign-in file, another way to sign in keeps the account usable.
    home.write("config.toml", "[auth]\nprovider = \"x\"\n");
    assert_failure(&run(None).await, QuotaStatus::Unavailable, "other settings");
    std::fs::remove_file(home.0.join(".grok/config.toml")).unwrap();
    let key = home
        .probe(&server, &[("XAI_API_KEY", "canary")])
        .run()
        .await;
    assert_failure(&key, QuotaStatus::Unavailable, "API key");
    let entry = |entry: Value| value!({ KEY: entry }).to_string();
    let api_key = entry(value!({ "key": "canary", "auth_mode": "api_key" }));
    for (auth, status) in [
        (None, QuotaStatus::NeedsLogin),
        (Some("{}"), QuotaStatus::NeedsLogin),
        (
            Some(r#"{"https://other.example::x":{"key":"canary"}}"#),
            QuotaStatus::Unavailable,
        ),
        (Some(api_key.as_str()), QuotaStatus::Unavailable),
        (Some("canary"), QuotaStatus::Unavailable),
    ] {
        assert_failure(&run(auth).await, status, auth.unwrap_or("no file"));
    }
    assert!(server.seen().is_empty());
}

#[tokio::test]
async fn a_profile_never_reads_the_default_sign_in() {
    let home = Home::new("profile");
    home.sign_in(token());
    let server = answering(weekly()).await;
    let auth = value!({ KEY: token() }).to_string();
    let mut probe = home.probe(&server, &[("GROK_AUTH", auth.as_str())]);
    let profile = home.0.join("empty");
    probe.profile = Some(profile.clone());
    assert_failure(
        &probe.run().await,
        QuotaStatus::Unavailable,
        "missing directory",
    );
    std::fs::create_dir(&profile).unwrap();
    assert_failure(&probe.run().await, QuotaStatus::NeedsLogin, "empty profile");
    assert!(server.seen().is_empty());

    probe.profile = None;
    std::fs::remove_file(home.0.join(".grok/auth.json")).unwrap();
    assert_eq!(
        probe.run().await.status,
        QuotaStatus::Ok,
        "GROK_AUTH is the default sign-in"
    );
}

#[tokio::test]
async fn a_proxy_setting_the_client_cannot_follow_sends_nothing() {
    let home = Home::new("proxy");
    home.sign_in(token());
    let server = answering(weekly()).await;
    let explicit = ProxyConfig::Explicit {
        proxy_url: "http://127.0.0.1:1".to_string(),
        no_proxy: Vec::new(),
    };
    let bypass = ProxyConfig::Inherit {
        no_proxy: vec!["billing.invalid".to_string()],
    };
    // The last one is a proxy that this process does not have.
    let inherit = ProxyConfig::inherit();
    let other = ("https_proxy", "http://127.0.0.1:1");
    for (proxy, env) in [
        (explicit, &[][..]),
        (bypass, &[]),
        (ProxyConfig::Direct, &[]),
        (inherit, &[other]),
    ] {
        let mut probe = home.probe(&server, env);
        probe.proxy = proxy;
        assert_failure(&probe.run().await, QuotaStatus::Unavailable, "proxy");
    }
    assert!(server.seen().is_empty());
}

#[tokio::test]
async fn the_wrapper_refuses_all_settings_the_engine_module_refuses() {
    let home = Home::new("parity");
    home.sign_in(token());
    let server = answering(weekly()).await;
    let probe = home.probe(&server, &[]);
    let mut env = probe.host_env_override.clone().unwrap();
    env.remove("GROK_HOME");
    for (settings, refused) in [
        ("[auth]", true),
        ("  [ endpoints ]", true),
        ("[[auth]]", true),
        ("[ [auth]]", true),
        ("[\n  auth\n]", true),
        ("[grok_com_config.oidc]", true),
        ("[\"endpoints\".chat]", true),
        ("[ui]\r\nx = 1\r\nauth = { a = 1 }", true),
        ("endpoints.chat = \"x\"", true),
        ("'auth' = 1", true),
        ("\u{a0}auth\t= 1", true),
        ("text = \"\"\"\nauth = 1\n\"\"\"", true),
        ("", false),
        ("# [auth]", false),
        ("[models]\ndefault = \"auth\"", false),
        ("[authors]\nauth_x = 1", false),
        ("[ui.auth]", false),
    ] {
        assert_eq!(selects_other_account(settings), refused, "{settings:?}");
        home.write("config.toml", settings);
        let id = ProviderInstanceId::new("grok");
        let engine =
            probe_grok_usage_with_budget(&id, &env, &probe.credits_url, &[], DEFAULT_BUDGET);
        if engine.await == ProbeUsageUpdate::Clear {
            assert!(refused, "the engine module refuses {settings:?}");
        }
        let status = probe.run().await.status;
        assert_eq!(status == QuotaStatus::Ok, !refused, "{settings:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_replaced_after_the_check_is_not_opened_again() {
    let home = Home::new("race");
    home.sign_in(token());
    home.write("config.toml", "[ui]\nkey = \"canary\"\n");
    let system = home.0.join("system.toml");
    std::fs::write(&system, "").unwrap();
    let server = answering(weekly()).await;
    let mut probe = home.probe(&server, &[]);
    probe.system_config_files = vec![system.clone()];
    let env = probe.prepare().await.unwrap();
    for file in [
        home.0.join(".grok/config.toml"),
        home.0.join(".grok/auth.json"),
        system,
    ] {
        std::fs::remove_file(&file).unwrap();
        let made = process::mkfifo().arg(&file).status();
        assert!(made.unwrap().success());
    }
    let started = std::time::Instant::now();
    assert!(probe.ask(&env).await.is_ok());
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[cfg(unix)]
#[tokio::test]
async fn a_pipe_or_an_oversized_file_is_refused_at_once() {
    let home = Home::new("files");
    let server = answering(weekly()).await;
    let auth = home.0.join(".grok/auth.json");
    let made = process::mkfifo().arg(&auth).status();
    assert!(made.unwrap().success());
    let started = std::time::Instant::now();
    assert_failure(
        &home.probe(&server, &[]).run().await,
        QuotaStatus::Unavailable,
        "pipe",
    );
    assert!(started.elapsed() < Duration::from_secs(5));
    std::fs::remove_file(&auth).unwrap();
    home.write("auth.json", &" ".repeat(1024 * 1024 + 1));
    assert_failure(
        &home.probe(&server, &[]).run().await,
        QuotaStatus::Unavailable,
        "large",
    );
    assert!(server.seen().is_empty());
}

#[test]
fn debug_output_hides_the_environment_and_the_proxy() {
    let probe = GrokUsageProbe {
        host_env_override: Some([("GROK_AUTH".into(), "canary".into())].into()),
        proxy: ProxyConfig::Explicit {
            proxy_url: "http://user:canary@proxy".to_string(),
            no_proxy: Vec::new(),
        },
        ..GrokUsageProbe::new()
    };
    assert!(!format!("{probe:?}").contains("canary"));
}

#[test]
fn production_asks_only_the_grok_service() {
    let probe = GrokUsageProbe::default();
    assert_eq!(probe.credits_url, GROK_USAGE_URL);
    assert!(GROK_USAGE_URL.starts_with("https://cli-chat-proxy.grok.com/"));
    assert_eq!(probe.system_config_files.len(), 2);
}

#[test]
fn grok_parser_edges_convert_percent_and_reject_unknown_answers() {
    let id = ProviderInstanceId::new("grok");
    for (used, remaining) in [(0.0, 1.0), (50.0, 0.5), (100.0, 0.0)] {
        let snapshot = grok_usage_response_to_snapshot(
            id.clone(),
            &value!({
                "config": {
                    "creditUsagePercent": used,
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_WEEKLY",
                        "start": "2026-12-01T00:00:00Z",
                        "end": "2099-01-01T00:00:00Z"
                    }
                }
            }),
            "2026-12-01T00:00:00.000Z".to_string(),
        );
        let groups = crate::usage_wire::quota_groups(
            ocx_core_wasm::quota::ModelFamily::Grok,
            &snapshot.windows,
            |_| ("Grok credits", false),
        );
        assert_eq!(groups[0].buckets[0].remaining_fraction, remaining);
    }
    let past = grok_usage_response_to_snapshot(
        id.clone(),
        &value!({
            "config": {
                "creditUsagePercent": 50,
                "currentPeriod": {
                    "type": "USAGE_PERIOD_TYPE_WEEKLY",
                    "start": "1999-01-01T00:00:00Z",
                    "end": "2000-01-01T00:00:00Z"
                }
            }
        }),
        "2026-12-01T00:00:00.000Z".to_string(),
    );
    let groups = crate::usage_wire::quota_groups(
        ocx_core_wasm::quota::ModelFamily::Grok,
        &past.windows,
        |_| ("Grok credits", false),
    );
    assert_eq!(groups[0].buckets[0].remaining_at(2_000_000_000_000), 1.0);
    assert!(
        grok_usage_response_to_snapshot(
            id,
            &value!({ "config": null }),
            "2026-12-01T00:00:00.000Z".to_string(),
        )
        .windows
        .is_empty()
    );
}

#[cfg(unix)]
mod process {
    #[expect(
        clippy::disallowed_methods,
        reason = "Create named pipes for the blocking-read tests"
    )]
    pub fn mkfifo() -> std::process::Command {
        std::process::Command::new("mkfifo")
    }
}

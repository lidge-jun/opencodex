// Part of https://github.com/goat-si/goat, MIT license, commit 9f94716d7c13f57d13e60858cac709c9449e944a,
// crates/goat2-engine-acp/src/agents/grok_xai_oauth.rs.
// Left out: the sign-in session at the end, which needs the account slots of the host.
// Changed, to go to goat2 as well: device_sign_in_with_client and the saturating expiry.
// The whole file replaces this one once goat2 has a small usage crate. Do not edit it here.

//! Legacy Grok subscription sign-in (Slot B): the xAI account's own OpenID Connect device
//! authorization (RFC 8628) against `https://auth.x.ai`, so the person signs in with the Grok
//! account their legacy subscription belongs to. The installed CLI's `grok login` signs in to a
//! different account system on unified builds and is never used for this slot.
//!
//! Every address the flow talks to or shows is checked: HTTPS on the default port, no user info,
//! host `auth.x.ai` or `accounts.x.ai` (a local test server only through
//! [XaiOAuthEndpoint::loopback_for_tests]). Credential requests never follow redirects. Errors
//! never carry the device code or any token.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use base64::Engine as _;
use serde::Deserialize;
use url::Url;

pub const XAI_ISSUER: &str = "https://auth.x.ai";
pub const XAI_DISCOVERY_URL: &str = "https://auth.x.ai/.well-known/openid-configuration";
/// The public (PKCE, no secret) client xAI issues for its command-line sign-in.
pub const XAI_CLIENT_ID: &str = "b1a00492-073a-47ea-816f-4c329264a828";
pub const XAI_SCOPE: &str = "openid profile email offline_access grok-cli:access api:access";
/// Points discovery at another xAI address (still held to the trusted hosts below).
pub const XAI_DISCOVERY_URL_ENV: &str = "GROK_XAI_OAUTH_DISCOVERY_URL";

const TRUSTED_HOSTS: [&str; 2] = ["auth.x.ai", "accounts.x.ai"];
const MAX_CODE_TTL: Duration = Duration::from_secs(30 * 60);
const MIN_INTERVAL: Duration = Duration::from_secs(1);
const DEFAULT_INTERVAL: Duration = Duration::from_secs(5);
const SLOW_DOWN_STEP: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BODY_BYTES: usize = 64 * 1024;
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

const FAILED: &str = "Could not complete the Grok sign-in with xAI. Try again.";
const UNTRUSTED: &str =
    "xAI sign-in answered with an address outside auth.x.ai; GOAT stopped the sign-in.";
const REDIRECTED: &str =
    "xAI sign-in tried to redirect a sign-in request; GOAT stopped the sign-in.";
const EXPIRED: &str = "The Grok sign-in code expired. Start sign-in again.";
const DENIED: &str = "The Grok sign-in was declined.";

/// Where discovery starts.
#[derive(Clone, Debug)]
pub struct XaiOAuthEndpoint {
    discovery_url: String,
    allow_loopback: bool,
}

impl XaiOAuthEndpoint {
    /// xAI's discovery document, or [XAI_DISCOVERY_URL_ENV] when it names another trusted address.
    pub fn from_env() -> Self {
        Self {
            discovery_url: std::env::var(XAI_DISCOVERY_URL_ENV)
                .ok()
                .map(|url| url.trim().to_owned())
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| XAI_DISCOVERY_URL.to_owned()),
            allow_loopback: false,
        }
    }

    /// Tests only: a local server at `http://127.0.0.1:<port>` may answer discovery, device and
    /// token requests (the link shown to the person must still be a trusted xAI address).
    pub fn loopback_for_tests(discovery_url: impl Into<String>) -> Self {
        Self {
            discovery_url: discovery_url.into(),
            allow_loopback: true,
        }
    }
}

/// The waits of the polling loop (a virtual clock in tests).
pub trait Pace: Send + Sync {
    fn elapsed(&self) -> Duration;
    fn sleep(&self, wait: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

/// Real time.
pub struct RealPace(tokio::time::Instant);

impl RealPace {
    pub fn start() -> Self {
        Self(tokio::time::Instant::now())
    }
}

impl Pace for RealPace {
    fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }
    fn sleep(&self, wait: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(tokio::time::sleep(wait))
    }
}

/// What a successful sign-in returned. Never printed.
pub struct XaiTokens {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_in: Option<u64>,
}

impl std::fmt::Debug for XaiTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("XaiTokens { .. }")
    }
}

#[derive(Deserialize)]
struct Discovery {
    device_authorization_endpoint: Option<String>,
    token_endpoint: Option<String>,
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_uri: Option<String>,
    verification_uri_complete: Option<String>,
    expires_in: Option<u64>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct OAuthError {
    error: String,
}

/// `raw` when it is an address this flow may use.
fn trusted(raw: &str, allow_loopback: bool) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| UNTRUSTED.to_owned())?;
    let host = url.host_str().unwrap_or_default();
    let allowed = url.username().is_empty()
        && url.password().is_none()
        && match url.scheme() {
            "https" => url.port().is_none() && TRUSTED_HOSTS.contains(&host),
            "http" => allow_loopback && host == "127.0.0.1",
            _ => false,
        };
    if allowed {
        Ok(url)
    } else {
        Err(UNTRUSTED.to_owned())
    }
}

async fn read_capped(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED.to_owned())? {
        if body.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(FAILED.to_owned());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// A successful JSON answer (a redirect stops the flow).
async fn json_answer<T: for<'de> Deserialize<'de>>(
    sent: Result<reqwest::Response, reqwest::Error>,
) -> Result<T, String> {
    let response = sent.map_err(|_| FAILED.to_owned())?;
    if response.status().is_redirection() {
        return Err(REDIRECTED.to_owned());
    }
    if !response.status().is_success() {
        return Err(FAILED.to_owned());
    }
    serde_json::from_slice(&read_capped(response).await?).map_err(|_| FAILED.to_owned())
}

fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
}

/// Runs the device sign-in: discovery, a device code (`on_link` gets the page and the code to
/// show), then the token poll until the person approves, declines or the code expires.
pub async fn device_sign_in(
    endpoint: &XaiOAuthEndpoint,
    pace: &dyn Pace,
    on_link: &(dyn Fn(&str, &str) + Send + Sync),
) -> Result<XaiTokens, String> {
    device_sign_in_with_client(endpoint, pace, on_link, reqwest::Client::builder()).await
}

/// [device_sign_in] over a client that the caller prepared, for example with a proxy.
pub async fn device_sign_in_with_client(
    endpoint: &XaiOAuthEndpoint,
    pace: &dyn Pace,
    on_link: &(dyn Fn(&str, &str) + Send + Sync),
    client: reqwest::ClientBuilder,
) -> Result<XaiTokens, String> {
    let loopback = endpoint.allow_loopback;
    let client = client
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(REQUEST_TIMEOUT)
        .https_only(!loopback)
        .build()
        .map_err(|_| FAILED.to_owned())?;
    let discovery = trusted(&endpoint.discovery_url, loopback)?;
    let doc: Discovery = json_answer(client.get(discovery).send().await).await?;
    let device_url = trusted(
        doc.device_authorization_endpoint
            .as_deref()
            .ok_or_else(|| FAILED.to_owned())?,
        loopback,
    )?;
    let token_url = trusted(
        doc.token_endpoint
            .as_deref()
            .ok_or_else(|| FAILED.to_owned())?,
        loopback,
    )?;
    let code: DeviceCode = json_answer(
        client
            .post(device_url)
            .form(&[("client_id", XAI_CLIENT_ID), ("scope", XAI_SCOPE)])
            .send()
            .await,
    )
    .await?;
    let user_code = code.user_code.trim();
    if user_code.is_empty() || code.device_code.is_empty() {
        return Err(FAILED.to_owned());
    }
    // The page is shown to the person, never fetched here: it is always a real xAI address.
    let page = code
        .verification_uri_complete
        .as_deref()
        .or(code.verification_uri.as_deref())
        .ok_or_else(|| FAILED.to_owned())?;
    let page = trusted(page, false)?;
    on_link(page.as_str(), user_code);

    let ttl = Duration::from_secs(code.expires_in.unwrap_or(MAX_CODE_TTL.as_secs()))
        .clamp(MIN_INTERVAL, MAX_CODE_TTL);
    let deadline = pace.elapsed() + ttl;
    let mut interval = code
        .interval
        .map_or(DEFAULT_INTERVAL, Duration::from_secs)
        .clamp(MIN_INTERVAL, ttl);
    let mut wait = interval;
    loop {
        let now = pace.elapsed();
        if now >= deadline {
            return Err(EXPIRED.to_owned());
        }
        pace.sleep(wait.min(deadline - now)).await;
        if pace.elapsed() >= deadline {
            return Err(EXPIRED.to_owned());
        }
        wait = interval;
        let sent = client
            .post(token_url.clone())
            .form(&[
                ("grant_type", DEVICE_GRANT),
                ("client_id", XAI_CLIENT_ID),
                ("device_code", code.device_code.as_str()),
            ])
            .send()
            .await;
        // A lost request or a timeout is tried again until the code expires.
        let Ok(response) = sent else { continue };
        let status = response.status();
        if status.is_redirection() {
            return Err(REDIRECTED.to_owned());
        }
        let after = retry_after(&response);
        let Ok(body) = read_capped(response).await else {
            continue;
        };
        if status.is_success() {
            let answer: TokenAnswer =
                serde_json::from_slice(&body).map_err(|_| FAILED.to_owned())?;
            if answer.access_token.trim().is_empty() {
                return Err(FAILED.to_owned());
            }
            return Ok(XaiTokens {
                access_token: answer.access_token,
                refresh_token: answer.refresh_token.filter(|t| !t.trim().is_empty()),
                id_token: answer.id_token.filter(|t| !t.trim().is_empty()),
                expires_in: answer.expires_in,
            });
        }
        match serde_json::from_slice::<OAuthError>(&body)
            .ok()
            .map(|e| e.error)
            .as_deref()
        {
            Some("authorization_pending") => {}
            Some("slow_down") => {
                interval = (interval + SLOW_DOWN_STEP).min(ttl);
                wait = interval;
            }
            Some("access_denied") => return Err(DENIED.to_owned()),
            Some("expired_token") => return Err(EXPIRED.to_owned()),
            _ if status.as_u16() == 429 || status.is_server_error() => {}
            _ => return Err(FAILED.to_owned()),
        }
        if let Some(after) = after {
            wait = wait.max(after).min(ttl);
        }
    }
}

/// The JSON claims of a JWT's payload (unverified: only read for the account's id and email).
fn jwt_claims(token: &str) -> Option<serde_json::Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .filter(serde_json::Value::is_object)
}

/// The slot's `auth.json` for these tokens (under xAI's issuer and client key, as the legacy
/// subscription CLI reads it) and the account email it names.
pub fn legacy_slot_auth_file(tokens: &XaiTokens, now_ms: i64) -> (Vec<u8>, Option<String>) {
    let claims: Vec<serde_json::Value> = [tokens.id_token.as_deref(), Some(&tokens.access_token)]
        .into_iter()
        .flatten()
        .filter_map(jwt_claims)
        .collect();
    let claim = |name: &str| {
        claims.iter().find_map(|c| {
            c.get(name)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        })
    };
    let email = claim("email").map(|e| e.to_lowercase());
    let mut entry = serde_json::Map::new();
    entry.insert("key".into(), tokens.access_token.clone().into());
    entry.insert("auth_mode".into(), "oidc".into());
    entry.insert(
        "create_time".into(),
        crate::items::rfc3339_ms(now_ms).into(),
    );
    entry.insert("user_id".into(), claim("sub").unwrap_or_default().into());
    if let Some(email) = &email {
        entry.insert("email".into(), email.clone().into());
    }
    if let Some(secs) = tokens.expires_in {
        let expires =
            now_ms.saturating_add(i64::try_from(secs).unwrap_or(i64::MAX).saturating_mul(1000));
        entry.insert(
            "expires_at".into(),
            crate::items::rfc3339_ms(expires).into(),
        );
    }
    if let Some(refresh) = &tokens.refresh_token {
        entry.insert("refresh_token".into(), refresh.clone().into());
    }
    entry.insert("oidc_issuer".into(), XAI_ISSUER.into());
    entry.insert("oidc_client_id".into(), XAI_CLIENT_ID.into());
    let mut file = serde_json::Map::new();
    file.insert(xai_auth_key(), serde_json::Value::Object(entry));
    let bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(file)).unwrap_or_default();
    (bytes, email)
}

/// `auth.json`'s key for xAI's issuer and client.
pub fn xai_auth_key() -> String {
    format!("{XAI_ISSUER}::{XAI_CLIENT_ID}")
}

#[cfg(test)]
#[path = "grok_xai_oauth_tests.rs"]
mod tests;

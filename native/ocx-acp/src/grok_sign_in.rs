//! The xAI device sign-in with OpenCodex's proxy settings.

use std::fmt;

use crate::engine_acp::agents::grok_xai_oauth::{
    RealPace, XaiOAuthEndpoint, device_sign_in_with_client, legacy_slot_auth_file,
};
use crate::env::{ProxyConfig, current_host_env};
use crate::http::client_builder;
use crate::usage_wire::now_ms;

/// The contents for `auth.json` in a Grok home directory. They hold the tokens, so the file has
/// to be readable by its owner only.
pub struct GrokAuthFile {
    pub contents: Vec<u8>,
    /// The account's address, for display.
    pub email: Option<String>,
}

impl fmt::Debug for GrokAuthFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("GrokAuthFile { .. }")
    }
}

/// Sign in to an xAI account. `on_link` gets the page to open and the code to confirm there.
/// The future ends when the person approves or declines, or the code expires. Dropping it stops
/// the sign-in. Errors are fixed text without any secret.
pub async fn grok_sign_in(
    proxy: &ProxyConfig,
    on_link: &(dyn Fn(&str, &str) + Send + Sync),
) -> Result<GrokAuthFile, String> {
    let client = client_builder(proxy, &current_host_env())
        .ok_or_else(|| "The proxy configuration is invalid.".to_string())?;
    let show = |page: &str, code: &str| on_link(page, &printable(code));
    let endpoint = XaiOAuthEndpoint::from_env();
    let tokens = device_sign_in_with_client(&endpoint, &RealPace::start(), &show, client)
        .await
        .map_err(|err| opencodex_message(&err).to_string())?;
    let (contents, email) =
        legacy_slot_auth_file(&tokens, i64::try_from(now_ms()).unwrap_or(i64::MAX));
    Ok(GrokAuthFile { contents, email })
}

/// The engine module words its errors for another product. Anything not known here gets the
/// general message.
fn opencodex_message(engine: &str) -> &'static str {
    let says = |part: &str| engine.contains(part);
    if says("outside auth.x.ai") {
        "xAI named an address outside its sign-in hosts, so OpenCodex stopped the sign-in."
    } else if says("redirect") {
        "xAI tried to redirect a sign-in request, so OpenCodex stopped the sign-in."
    } else if says("expired") {
        "The Grok sign-in code expired. Start the sign-in again."
    } else if says("declined") {
        "The Grok sign-in was declined."
    } else {
        "OpenCodex could not complete the Grok sign-in with xAI. Try again."
    }
}

/// The code comes from a server and is shown in a terminal, which it must not be able to control.
fn printable(code: &str) -> String {
    code.chars().filter(|c| !c.is_control()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::{Server, json};

    #[tokio::test]
    async fn the_configured_proxy_is_used() {
        let server = Server::start(|_, _| Some(json(502, serde_json::json!({})))).await;
        let proxy = ProxyConfig::Explicit {
            proxy_url: server.base.clone(),
            no_proxy: Vec::new(),
        };
        let shown = |_: &str, _: &str| panic!("no code was issued");
        assert!(grok_sign_in(&proxy, &shown).await.is_err());
        assert_eq!(server.seen()[0].path, "auth.x.ai:443");
    }

    #[test]
    fn errors_name_opencodex() {
        for (engine, part) in [
            (
                "xAI sign-in answered with an address outside auth.x.ai; GOAT stopped the sign-in.",
                "outside",
            ),
            (
                "xAI sign-in tried to redirect a sign-in request; GOAT stopped the sign-in.",
                "redirect",
            ),
            (
                "The Grok sign-in code expired. Start sign-in again.",
                "expired",
            ),
            ("The Grok sign-in was declined.", "declined"),
            ("GOAT", "OpenCodex could not"),
        ] {
            let message = opencodex_message(engine);
            assert!(
                message.contains(part) && !message.contains("GOAT"),
                "{message}"
            );
        }
    }

    #[test]
    fn a_code_cannot_control_the_terminal_and_debug_output_hides_the_file() {
        assert_eq!(printable("AB\u{1b}[2J-12\u{9b}"), "AB[2J-12");
        let file = GrokAuthFile {
            contents: b"canary".to_vec(),
            email: Some("canary@example.com".to_string()),
        };
        assert_eq!(format!("{file:?}"), "GrokAuthFile { .. }");
    }
}

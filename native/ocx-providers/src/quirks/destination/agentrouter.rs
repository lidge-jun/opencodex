//! AgentRouter destination rules: default `originator` header and first-user language preamble.
//! Mirrors `src/adapters/agentrouter.ts`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};
use url::Url;

use crate::ordered_map::OrderedMap;

pub const AGENTROUTER_LANGUAGE_PREAMBLE: &str =
    "[Instruction: Process the user request below and respond in the appropriate language.]";

/// Strict canonical AgentRouter endpoint matcher (`https://agentrouter.org` or
/// `https://*.agentrouter.org`, default port, no credentials/query/fragment, path `""`, `"/"`, or `"/v1"`).
pub fn is_agentrouter_endpoint(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    let host_ok = lower == "agentrouter.org"
        || (lower.len() > ".agentrouter.org".len()
            && lower.ends_with(".agentrouter.org")
            && !lower.starts_with('.'));
    if !host_ok {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    path.is_empty() || path == "/v1"
}

/// Supplies `originator: "codex_cli_rs"` for canonical AgentRouter endpoints unless already set.
pub fn agentrouter_default_headers(
    base_url: &str,
    configured_headers: Option<&OrderedMap<String>>,
) -> OrderedMap<String> {
    let mut out = OrderedMap::new();
    if !is_agentrouter_endpoint(base_url) {
        return out;
    }
    let has_originator =
        configured_headers.is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case("originator")));
    if !has_originator {
        out.insert("originator", "codex_cli_rs".to_owned());
    }
    out
}

fn preamble_block() -> JsonValue {
    let mut block = JsonObject::new();
    block.set("type", JsonValue::from("text"));
    block.set("text", JsonValue::from(AGENTROUTER_LANGUAGE_PREAMBLE));
    JsonValue::Object(block)
}

/// Prepends AgentRouter's language preamble block on the first `user` message in `doc["messages"]`.
/// Returns `false` (0 bytes changed) on non-AgentRouter destinations or if already framed.
pub fn apply_agentrouter_language_framing(doc: &mut JsonDoc, base_url: &str) -> bool {
    if !is_agentrouter_endpoint(base_url) {
        return false;
    }
    let Some(messages) = doc.get_mut("messages").and_then(JsonValue::as_array_mut) else {
        return false;
    };
    let Some(first_user) = messages.iter_mut().find_map(|msg| {
        let obj = msg.as_object_mut()?;
        (obj.get("role").and_then(JsonValue::as_str) == Some("user")).then_some(obj)
    }) else {
        return false;
    };

    match first_user.get_mut("content") {
        Some(JsonValue::String(s)) => {
            let text = s.to_string_lossy().into_owned();
            let blocks = if text.is_empty() {
                vec![preamble_block()]
            } else {
                let mut user_text = JsonObject::new();
                user_text.set("type", JsonValue::from("text"));
                user_text.set("text", JsonValue::from(text));
                vec![preamble_block(), JsonValue::Object(user_text)]
            };
            first_user.set("content", JsonValue::Array(blocks));
            true
        }
        Some(JsonValue::Array(parts)) => {
            let already_framed = parts
                .first()
                .and_then(JsonValue::as_object)
                .is_some_and(|h| {
                    h.get("type").and_then(JsonValue::as_str) == Some("text")
                        && h.get("text").and_then(JsonValue::as_str)
                            == Some(AGENTROUTER_LANGUAGE_PREAMBLE)
                });
            if already_framed {
                return false;
            }
            parts.insert(0, preamble_block());
            true
        }
        _ => false,
    }
}

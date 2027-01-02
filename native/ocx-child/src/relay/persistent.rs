//! An older Home could map Codex's wire effort "disabled" to a fixed effort.
//! This connection-local check can only refuse requests. Home still owns all
//! policy, identity, protocol, cancellation and budget validation.
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

use super::{RelayCredentials, UpstreamError};
use crate::http_wire::HttpRequestHead;
use crate::platform::{hex_decode_lower, hex_encode};
use crate::relay_auth::relay_proof_matches;

const PROOF: &str = "x-opencodex-link-persistent-proof";
const TURN: &str = "x-codex-turn-metadata";
const MODE: &str = "OpenCodex Persistent";
/// Codex adds this notice when a new mode replaces an active one.
const REPLACEMENT: &str = "These persistent-mode instructions replace all previously provided persistent-mode instructions.\n\n";
pub(super) const COMPACT: &str = "/v1/responses/compact";

/// Called only after relay-auth has validated both identities and the nonce.
pub(super) fn confirmed(
    headers: &[(String, String)],
    creds: &RelayCredentials,
    nonce: &str,
) -> bool {
    let mut proofs = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(PROOF));
    let Some((_, proof)) = proofs.next() else {
        return false;
    };
    if proofs.next().is_some() {
        return false;
    }
    let Some(key) = hex_decode_lower(&creds.token_fingerprint) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(&key) else {
        return false;
    };
    mac.update(b"opencodex-link-persistent-v1");
    for part in [creds.api_key_id.as_str(), creds.link_id.as_str(), nonce] {
        mac.update(b"\0");
        mac.update(part.as_bytes());
    }
    relay_proof_matches(Some(proof), Some(&hex_encode(&mac.finalize().into_bytes())))
}

fn field<'a>(value: Option<&'a Value>, key: &str) -> &'a Value {
    value.map_or(&Value::Null, |v| &v[key])
}

/// The native models with a Persistent mode of their own, which an older Home serves itself.
/// Any other model behind a provider can use the proxy mode.
/// Keep in sync with nativeModelSupportsPersistent.
const NATIVE_PERSISTENT: &[&str] = &["gpt-6.3-astra"];

fn routed_model(selector: &Value) -> bool {
    selector
        .as_str()
        .and_then(|model| model.split_once('/'))
        .is_some_and(|(provider, id)| !provider.is_empty() && !NATIVE_PERSISTENT.contains(&id))
}

/// Most requests skip the parser here. JSON can also spell the words with escapes.
fn may_hold_mode(text: &str) -> bool {
    text.contains(MODE) || text.contains("\\u")
}

/// Keep in sync with hasProxyMode.
fn proxy_mode(input: &Value, any_history: bool) -> bool {
    let mut proxy = false;
    let parts = input
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["role"] == "developer")
        .filter_map(|item| item["content"].as_array())
        .flatten();
    for text in parts.filter_map(|part| part["text"].as_str()) {
        if !text.starts_with("<persistent_mode>") {
            continue;
        }
        proxy = text
            .strip_prefix("<persistent_mode>\n")
            .is_some_and(|mode| {
                mode.strip_prefix(REPLACEMENT)
                    .unwrap_or(mode)
                    .starts_with(MODE)
            });
        if any_history && proxy {
            return true;
        }
    }
    proxy
}

/// The request selects Persistent and holds OpenCodex's own mode text. Codex can carry the mode over
/// to a model that never had an opt-in, and a thread keeps the text after a move to a fixed effort.
/// On a native model the latest mode counts, because Codex replaces ours.
fn managed(body: &Value, header: Option<&Value>) -> bool {
    let frame = body["client_metadata"][TURN]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let selected = [
        &body["reasoning"]["effort"],
        &body["reasoning_effort"],
        field(header, "reasoning_effort"),
        field(frame.as_ref(), "reasoning_effort"),
    ]
    .into_iter()
    .any(|effort| matches!(effort.as_str(), Some("persistent" | "disabled")))
        || body.pointer("/reasoning/experimental/persistent").is_some();
    let routed = [
        &body["model"],
        field(header, "model"),
        field(frame.as_ref(), "model"),
    ]
    .into_iter()
    .any(routed_model);
    selected && proxy_mode(&body["input"], routed)
}

/// None when the body cannot be read.
fn managed_body(body: &[u8], header: Option<&Value>) -> Option<bool> {
    let text = std::str::from_utf8(body).ok()?;
    if !may_hold_mode(text) {
        return Some(false);
    }
    let body = serde_json::from_str::<Value>(text).ok()?;
    body.is_object().then(|| managed(&body, header))
}

pub(super) fn reject_http(req: &HttpRequestHead, body: &[u8]) -> bool {
    if req.method != "POST" || !matches!(req.path.as_str(), "/v1/responses" | COMPACT) {
        return false;
    }
    let turn = req
        .header(TURN)
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let kind = field(turn.as_ref(), "request_kind");
    let selected = kind == "turn" && field(turn.as_ref(), "reasoning_effort") == "persistent";
    if !selected && kind != "compaction" && req.path != COMPACT {
        return false;
    }
    // Do not introduce a second request decompressor in the Child. A turn names its mode in the
    // header. A summary does not, so an unreadable one is relayed.
    let refused = selected && routed_model(field(turn.as_ref(), "model"));
    let encoding = req.header("content-encoding").unwrap_or("").trim();
    if !encoding.is_empty() && !encoding.eq_ignore_ascii_case("identity") {
        return refused;
    }
    managed_body(body, turn.as_ref()).unwrap_or(refused)
}

pub(crate) fn reject_ws(text: &str) -> bool {
    may_hold_mode(text)
        && serde_json::from_str::<Value>(text)
            .is_ok_and(|frame| frame["type"] == "response.create" && managed(&frame, None))
}

// Keep in sync with hasProviderPersistentLevel / clearProviderPersistentLevel.
// Native rows, including routed native pins, have their own unrelated templates.
const LABEL: &str = "OpenCodex Persistent (";
const SUFFIX: &str = " · OpenCodex Persistent (";
/// Added beside the offer on a model without levels. It leaves with the offer.
const ORDINARY: &str = "Model default. This model has no selectable effort.";

fn proxy_offer(row: &Value) -> bool {
    if !row["slug"].as_str().is_some_and(|slug| slug.contains('/')) {
        return false;
    }
    if row["model_messages"]["persistent_turn_budget"]["deadline_template"]
        == "OpenCodex deadline: {{ deadline }}"
    {
        return true;
    }
    let Some(description) = row["description"].as_str() else {
        return false;
    };
    row["supported_reasoning_levels"]
        .as_array()
        .is_some_and(|levels| {
            levels.iter().any(|level| {
                level["effort"] == "persistent"
                    && level["description"].as_str().is_some_and(|label| {
                        label.starts_with(LABEL)
                            && description
                                .strip_suffix(label)
                                .is_some_and(|desc| desc.ends_with(" · "))
                    })
            })
        })
}

fn clear_offer(row: &mut Value) {
    let Some(row) = row.as_object_mut() else {
        return;
    };
    row.remove("model_messages");
    if let Some(Value::String(description)) = row.get_mut("description")
        && let Some(pos) = description.rfind(SUFFIX)
    {
        description.truncate(pos);
    }
    let default_removed =
        row.get("default_reasoning_level").and_then(Value::as_str) == Some("persistent");
    let mut replacement = None;
    let mut empty = false;
    if let Some(Value::Array(levels)) = row.get_mut("supported_reasoning_levels") {
        levels.retain(|v| {
            v["effort"] != "persistent"
                && !(v["effort"] == "medium" && v["description"] == ORDINARY)
        });
        empty = levels.is_empty();
        if default_removed {
            let mut ordinary = levels.iter().filter_map(|v| v["effort"].as_str());
            let first = ordinary.next();
            replacement = ordinary
                .find(|s| *s == "medium")
                .or(first)
                .map(str::to_owned);
        }
    }
    if default_removed || empty {
        if let Some(level) = replacement {
            row.insert("default_reasoning_level".into(), Value::String(level));
        } else {
            row.remove("default_reasoning_level");
        }
    }
}

pub(super) fn without_proxy_offers(bytes: Vec<u8>) -> Result<Vec<u8>, UpstreamError> {
    let mut catalog: Value = serde_json::from_slice(&bytes)
        .map_err(|_| UpstreamError::BadUpstreamResponse("invalid catalog JSON".into()))?;
    let mut changed = false;
    if let Some(rows) = catalog.get_mut("models").and_then(Value::as_array_mut) {
        for row in rows.iter_mut().filter(|row| proxy_offer(row)) {
            clear_offer(row);
            changed = true;
        }
    }
    if !changed {
        return Ok(bytes);
    }
    serde_json::to_vec(&catalog)
        .map_err(|_| UpstreamError::BadUpstreamResponse("could not encode catalog".into()))
}

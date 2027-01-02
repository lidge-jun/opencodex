//! OpenCode Go conversation pinning (`x-opencode-session`) key derivation and header policy.
//! Mirrors `src/providers/opencode-go-transport.ts`.

use crate::definition::ProviderConfig;
use crate::destination::is_opencode_go_gemini_destination;
use crate::ordered_map::OrderedMap;
use crate::state::{ProviderCatalog, sha256_hex};

pub const OPENCODE_GO_SESSION_HEADER: &str = "x-opencode-session";

fn has_header_case_insensitive(headers: Option<&OrderedMap<String>>, name: &str) -> bool {
    headers.is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case(name)))
}

/// Derives a provider- and wire-scoped opaque session key without exposing Codex task or subagent ids.
/// Exact SHA-256 preimage: `"opencodex/opencode-go/session/v2\0" + wire_protocol + "\0" + session_lane`.
pub fn derive_opencode_go_session_id(session_lane: &str, wire_protocol: &str) -> String {
    let mut preimage = Vec::with_capacity(33 + wire_protocol.len() + 1 + session_lane.len());
    preimage.extend_from_slice(b"opencodex/opencode-go/session/v2\0");
    preimage.extend_from_slice(wire_protocol.as_bytes());
    preimage.push(0);
    preimage.extend_from_slice(session_lane.as_bytes());
    let digest = sha256_hex(&preimage);
    format!("ocx_{}", &digest[..32])
}

/// Returns the updated header map with `x-opencode-session` added ONLY when targeting the
/// canonical fixed-key OpenCode Go destination (or its Gemini endpoint), `session_lane` is
/// non-empty, and the operator did not already configure `x-opencode-session` (case-insensitively).
pub fn resolve_opencode_go_session_headers(
    catalog: &ProviderCatalog,
    provider: &ProviderConfig,
    destination_provider: &ProviderConfig,
    session_lane: Option<&str>,
) -> Option<OrderedMap<String>> {
    let is_go_dest = catalog
        .registry_entry_for_provider_destination(destination_provider)
        .is_some_and(|entry| entry.id == "opencode-go");
    let is_go_gemini = provider.adapter == "google"
        && is_opencode_go_gemini_destination(
            &provider.base_url,
            provider.auth_mode,
            provider.google_mode.as_deref(),
        );
    if !is_go_dest && !is_go_gemini {
        return None;
    }
    let lane = session_lane.filter(|s| !s.is_empty())?;
    if has_header_case_insensitive(provider.headers.as_ref(), OPENCODE_GO_SESSION_HEADER) {
        return None;
    }
    let mut headers = provider.headers.clone().unwrap_or_default();
    headers.insert(
        OPENCODE_GO_SESSION_HEADER,
        derive_opencode_go_session_id(lane, &provider.adapter),
    );
    Some(headers)
}

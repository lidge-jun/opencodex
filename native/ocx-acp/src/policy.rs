//! Admission policy for the Antigravity ACP provider.
//!
//! By default every turn that server authentication and admission accept may run: local
//! and linked clients, subagents, automatic compaction, memory, and combo attempts. A host
//! opts out with `AcpClientConfig::restrict_to_local_interactive` or
//! `OCX_AGY_ACP_DELEGATION=0`, which admits only local, interactive, user-directed turns.
//!
//! The turn classifiers mirror `src/adapters/agy-acp/policy.ts`,
//! `src/lib/request-peer-scope.ts`, `src/server/effort-policy.ts`, and
//! `src/server/responses/memory-models.ts`. The policy must run before any binary lookup,
//! version probe, workspace setup, or child spawn.

use std::collections::BTreeMap;

use serde_json::Value;

/// Process environment variable that opts out of delegated turns when set to `0`.
pub const AGY_ACP_DELEGATION_ENV: &str = "OCX_AGY_ACP_DELEGATION";

/// Every API session disables the CLI's local built-in tools. The provider only captures
/// model output for a remote API caller, so no admission mode, config value, or request
/// may let a turn act on the proxy host.
pub const RESTRICT_LOCAL_BUILTINS: bool = true;

pub const AGY_ACP_INTERACTIVE_ONLY: &str = "agy_acp_interactive_only";
pub const AGY_ACP_LOCAL_ONLY: &str = "agy_acp_local_only";

pub const INTERACTIVE_MESSAGE: &str = "OpenCodex reserves the Antigravity CLI (ACP) provider for interactive, user-directed turns only. This preset refuses subagent, memory, automatic compaction, and combo or fallback requests. For automated Gemini model requests, use a Gemini API key or Gemini Enterprise Agent Platform.";
pub const AUTO_COMPACTION_MESSAGE: &str = "OpenCodex does not send Codex's automatic compaction to the Antigravity CLI (ACP) provider, which serves interactive, user-directed turns only. Run /compact to compact this conversation, or set compactionRouting with \"auto\" in its triggers to compact it automatically on another model.";
pub const LOCAL_MESSAGE: &str = "The Antigravity CLI (ACP) provider requires a local connection to the proxy host. Hub links and connections classified as remote are refused. Use a Gemini API key or Gemini Enterprise Agent Platform for shared or programmatic workloads.";

const LOCAL_INGRESSES: &[&str] = &["public", "unauthenticated-loopback", "claude-intercept"];
const LOOPBACK_ADDRESSES: &[&str] = &["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const FORWARDING_HEADERS: &[&str] = &[
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-port",
    "x-real-ip",
    "x-client-ip",
    "true-client-ip",
    "cf-connecting-ip",
    "fastly-client-ip",
    "x-original-forwarded-for",
    "tailscale-user-login",
    "tailscale-user-name",
    "via",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum InboundTransport {
    #[default]
    Http,
    WebSocket,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestPeerSnapshot {
    pub local: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRefusal {
    pub status: u16,
    pub error_type: &'static str,
    pub code: &'static str,
    pub message: &'static str,
}

#[derive(Debug, Clone, Default)]
pub struct PolicySignals {
    headers: BTreeMap<String, String>,
    pub body: Option<Value>,
    pub inbound_transport: InboundTransport,
    pub unattended_http_turn: bool,
    pub combo_attempt: bool,
    pub subagent_fallback: bool,
    pub internal_decision_call: bool,
    /// Explicitly recorded locality snapshot. `None` fails closed (treated as remote).
    pub local: Option<bool>,
}

impl PolicySignals {
    pub fn local_interactive() -> Self {
        Self {
            local: Some(true),
            ..Self::default()
        }
    }

    pub fn with_local(mut self, local: bool) -> Self {
        self.local = Some(local);
        self
    }

    pub fn with_header(mut self, name: impl AsRef<str>, value: impl Into<String>) -> Self {
        self.headers
            .insert(name.as_ref().to_ascii_lowercase(), value.into());
        self
    }

    pub fn with_headers<I, K, V>(mut self, headers: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: Into<String>,
    {
        for (k, v) in headers {
            self.headers
                .insert(k.as_ref().to_ascii_lowercase(), v.into());
        }
        self
    }

    pub fn with_body(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }

    pub fn has_header(&self, name: &str) -> bool {
        self.headers.contains_key(&name.to_ascii_lowercase())
    }
}

/// Classify whether a request came from a direct local client on this machine.
pub fn classify_request_peer(
    ingress: &str,
    peer_address: Option<&str>,
    declared_proxy_addresses: &[String],
    headers: &BTreeMap<String, String>,
) -> RequestPeerSnapshot {
    let loopback = LOCAL_INGRESSES.contains(&ingress)
        && peer_address.is_some_and(|addr| LOOPBACK_ADDRESSES.contains(&addr));
    let relayed = headers
        .keys()
        .any(|k| FORWARDING_HEADERS.contains(&k.to_ascii_lowercase().as_str()));
    let declared_proxy = ingress == "public"
        && peer_address.is_some_and(|addr| {
            let norm = normalize_ip(addr);
            declared_proxy_addresses
                .iter()
                .any(|proxy| normalize_ip(proxy) == norm)
        });
    RequestPeerSnapshot {
        local: loopback && !relayed && !declared_proxy,
    }
}

fn normalize_ip(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(addr) = trimmed.parse::<std::net::IpAddr>() {
        return match addr {
            std::net::IpAddr::V4(v4) => v4.to_string(),
            std::net::IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => v4.to_string(),
                None => v6.to_string(),
            },
        };
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.strip_prefix("::ffff:").unwrap_or(&lower).to_string()
}

fn body_turn_metadata(body: Option<&Value>) -> Option<&Value> {
    let obj = body?.as_object()?;
    let client = obj.get("client_metadata")?.as_object()?;
    client.get("x-codex-turn-metadata")
}

fn parse_metadata_object(value: Option<&Value>) -> Option<serde_json::Map<String, Value>> {
    let text = value?.as_str()?;
    serde_json::from_str::<Value>(text)
        .ok()?
        .as_object()
        .cloned()
}

fn parse_metadata_str(text: Option<&str>) -> Option<serde_json::Map<String, Value>> {
    let text = text?;
    serde_json::from_str::<Value>(text)
        .ok()?
        .as_object()
        .cloned()
}

fn is_auto_compaction_obj(meta: &serde_json::Map<String, Value>) -> bool {
    meta.get("request_kind").and_then(Value::as_str) == Some("compaction")
        && meta
            .get("compaction")
            .and_then(Value::as_object)
            .and_then(|c| c.get("trigger"))
            .and_then(Value::as_str)
            == Some("auto")
}

fn is_thread_spawn_obj(meta: &serde_json::Map<String, Value>) -> bool {
    meta.get("subagent_kind").and_then(Value::as_str) == Some("thread_spawn")
}

fn is_explicit_user_turn(value: Option<&Value>) -> bool {
    let Some(meta) = parse_metadata_object(value) else {
        return false;
    };
    meta.get("request_kind").and_then(Value::as_str) == Some("turn")
        && meta.get("thread_source").and_then(Value::as_str) == Some("user")
}

fn is_auto_compaction_turn(signals: &PolicySignals) -> bool {
    let body_hit = parse_metadata_object(body_turn_metadata(signals.body.as_ref()))
        .is_some_and(|m| is_auto_compaction_obj(&m));
    let header_hit = signals.inbound_transport != InboundTransport::WebSocket
        && parse_metadata_str(signals.header("x-codex-turn-metadata"))
            .is_some_and(|m| is_auto_compaction_obj(&m));
    body_hit || header_hit
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MemoryPhase {
    Extract,
    Consolidation,
    None,
}

fn detect_memory_model_phase(
    body: Option<&Value>,
    signals: &PolicySignals,
    transport: InboundTransport,
) -> Option<MemoryPhase> {
    let mut copies: Vec<Option<&str>> = Vec::new();
    if transport != InboundTransport::WebSocket
        && let Some(header) = signals.header("x-codex-turn-metadata")
    {
        copies.push(Some(header));
    }
    if let Some(obj) = body.and_then(Value::as_object)
        && let Some(raw_client) = obj.get("client_metadata")
    {
        let client = raw_client.as_object()?;
        if let Some(meta_val) = client.get("x-codex-turn-metadata") {
            copies.push(meta_val.as_str());
        }
    }

    let mut verdict: Option<MemoryPhase> = None;
    for copy in copies {
        let raw = copy?;
        let parsed = serde_json::from_str::<Value>(raw).ok()?;
        let obj = parsed.as_object()?;
        let copy_verdict = if obj.get("request_kind").and_then(Value::as_str) == Some("memory") {
            MemoryPhase::Extract
        } else if obj.get("thread_source").and_then(Value::as_str) == Some("memory_consolidation") {
            MemoryPhase::Consolidation
        } else {
            MemoryPhase::None
        };
        if let Some(prev) = verdict
            && prev != copy_verdict
        {
            return None;
        }
        verdict = Some(copy_verdict);
    }

    match verdict {
        Some(MemoryPhase::Extract) => return Some(MemoryPhase::Extract),
        Some(MemoryPhase::Consolidation) => return Some(MemoryPhase::Consolidation),
        Some(MemoryPhase::None) => return None,
        None => {}
    }

    if transport == InboundTransport::WebSocket {
        return None;
    }
    if signals.header("x-openai-subagent") == Some("memory_consolidation") {
        Some(MemoryPhase::Consolidation)
    } else {
        None
    }
}

fn is_unattended_codex_turn(signals: &PolicySignals) -> bool {
    let is_ws = signals.inbound_transport == InboundTransport::WebSocket;
    if !is_ws
        && (signals.header("x-openai-subagent") == Some("memory_consolidation")
            || signals.has_header("x-openai-memgen-request"))
    {
        return true;
    }
    let body_turn = body_turn_metadata(signals.body.as_ref());
    if parse_metadata_object(body_turn).is_some_and(|m| is_thread_spawn_obj(&m)) {
        return true;
    }
    if parse_metadata_object(body_turn).is_some_and(|m| is_auto_compaction_obj(&m)) {
        return true;
    }
    if !is_ws
        && parse_metadata_str(signals.header("x-codex-turn-metadata"))
            .is_some_and(|m| is_auto_compaction_obj(&m))
    {
        return true;
    }
    if !is_ws
        && (signals.header("x-openai-subagent") == Some("collab_spawn")
            || parse_metadata_str(signals.header("x-codex-turn-metadata"))
                .is_some_and(|m| is_thread_spawn_obj(&m)))
    {
        return true;
    }
    if is_ws
        && (signals.header("x-openai-subagent") == Some("collab_spawn")
            || (parse_metadata_str(signals.header("x-codex-turn-metadata"))
                .is_some_and(|m| is_thread_spawn_obj(&m))
                && !is_explicit_user_turn(body_turn)))
    {
        return true;
    }
    if !is_ws && detect_memory_model_phase(None, signals, InboundTransport::Http).is_some() {
        return true;
    }
    detect_memory_model_phase(signals.body.as_ref(), signals, InboundTransport::WebSocket).is_some()
}

/// Classify an original HTTP request before any bridge replaces headers or body.
pub fn is_unattended_agy_acp_http_turn(
    headers: &BTreeMap<String, String>,
    body: Option<&Value>,
) -> bool {
    let mut signals = PolicySignals::default();
    for (k, v) in headers {
        signals.headers.insert(k.to_ascii_lowercase(), v.clone());
    }
    signals.body = body.cloned();
    is_unattended_codex_turn(&signals)
}

/// Whether an `OCX_AGY_ACP_DELEGATION` value opts out of delegated turns. Only an exact
/// `0` does; unset and any other value keep the default.
pub fn restricted_from_env_value(value: Option<&str>) -> bool {
    value == Some("0")
}

/// Read the opt-out from this process's environment.
pub fn restricted_from_process_env() -> bool {
    std::env::var_os(AGY_ACP_DELEGATION_ENV).is_some_and(|value| value == "0")
}

/// Evaluate the admission policy before any probe or child spawn.
/// Returns `Some(PolicyRefusal)` (HTTP 403) if the request must be rejected.
///
/// `restrict_to_local_interactive` is host state
/// (`AcpClientConfig::restrict_to_local_interactive`); no request can supply it.
pub fn agy_acp_policy_refusal(
    signals: &PolicySignals,
    restrict_to_local_interactive: bool,
) -> Option<PolicyRefusal> {
    if restrict_to_local_interactive {
        local_interactive_acp_refusal(signals)
    } else {
        None
    }
}

/// Shared local-and-interactive turn classification, independent of the Antigravity
/// admission mode (#9837, `localInteractiveAcpRefusal`). Each provider decides when to
/// apply it.
pub fn local_interactive_acp_refusal(signals: &PolicySignals) -> Option<PolicyRefusal> {
    let delegated = signals.has_header("x-codex-parent-thread-id")
        || signals.combo_attempt
        || signals.internal_decision_call
        || signals.subagent_fallback;
    if delegated || signals.unattended_http_turn || is_unattended_codex_turn(signals) {
        let message = if !delegated && is_auto_compaction_turn(signals) {
            AUTO_COMPACTION_MESSAGE
        } else {
            INTERACTIVE_MESSAGE
        };
        return Some(PolicyRefusal {
            status: 403,
            error_type: "permission_error",
            code: AGY_ACP_INTERACTIVE_ONLY,
            message,
        });
    }
    let has_forwarding_header = signals
        .headers
        .keys()
        .any(|k| FORWARDING_HEADERS.contains(&k.as_str()));
    let is_local = signals.local.unwrap_or(false) && !has_forwarding_header;
    if !is_local {
        return Some(PolicyRefusal {
            status: 403,
            error_type: "permission_error",
            code: AGY_ACP_LOCAL_ONLY,
            message: LOCAL_MESSAGE,
        });
    }
    None
}

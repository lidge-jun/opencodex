//! Multi-turn web-search sidecar loop orchestrator with transport traits,
//! primary-turn replay-gate isolation, explicit OAuth-backend `Blocked` reporting,
//! and cancellation-safe cleanup (P14-49).
//!
//! Mirrors `src/web-search/run-turn-loop.ts`, `src/web-search/loop.ts`,
//! `src/web-search/backends.ts`, `src/web-search/synthetic-tool.ts`,
//! and `src/lib/turn-replay-gate.ts`.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU8, Ordering};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

pub const WEB_SEARCH_TOOL_NAME: &str = "web_search";
pub const DEFAULT_MAX_SEARCHES: usize = 3;
pub const DEFAULT_SEARCH_TIMEOUT_MS: u64 = 60_000;
pub const SIDECAR_MAX_SENDS: usize = 3;
pub const MAX_SIDECAR_RESPONSE_BYTES: usize = 64 * 1024;
pub const MAX_SIDECAR_STREAM_BYTES: usize = 1024 * 1024;

pub fn run_turn_web_search_iteration_limit(max_searches: usize) -> usize {
    max_searches.saturating_add(3)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnReplaySealReason {
    HeaderVeto,
    BodyVeto,
    NonReplayable,
}

/// Primary-turn replay gate mirroring `src/lib/turn-replay-gate.ts`.
///
/// Auxiliary sidecar calls MUST run outside this gate (`run_outside_turn_replay`) so a
/// sidecar header/body veto or transport failure NEVER seals the primary turn.
#[derive(Debug, Default)]
pub struct TurnReplayGate {
    seal: AtomicU8,
}

impl TurnReplayGate {
    const UNSEALED: u8 = 0;
    const HEADER_VETO: u8 = 1;
    const BODY_VETO: u8 = 2;
    const NON_REPLAYABLE: u8 = 3;

    pub fn new() -> Self {
        Self::default()
    }

    pub fn seal(&self, reason: TurnReplaySealReason) {
        let code = match reason {
            TurnReplaySealReason::HeaderVeto => Self::HEADER_VETO,
            TurnReplaySealReason::BodyVeto => Self::BODY_VETO,
            TurnReplaySealReason::NonReplayable => Self::NON_REPLAYABLE,
        };
        let _ =
            self.seal
                .compare_exchange(Self::UNSEALED, code, Ordering::AcqRel, Ordering::Acquire);
    }

    pub fn refusal(&self) -> Option<TurnReplaySealReason> {
        match self.seal.load(Ordering::Acquire) {
            Self::HEADER_VETO => Some(TurnReplaySealReason::HeaderVeto),
            Self::BODY_VETO => Some(TurnReplaySealReason::BodyVeto),
            Self::NON_REPLAYABLE => Some(TurnReplaySealReason::NonReplayable),
            _ => None,
        }
    }

    pub fn is_sealed(&self) -> bool {
        self.refusal().is_some()
    }
}

/// Explicit boundary for auxiliary sidecar execution: runs with a fresh local gate
/// disconnected from the primary turn's `TurnReplayGate`.
pub async fn run_outside_turn_replay<F, Fut, T>(f: F) -> T
where
    F: FnOnce(TurnReplayGate) -> Fut,
    Fut: Future<Output = T>,
{
    let isolated_gate = TurnReplayGate::new();
    f(isolated_gate).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidecarBackendKind {
    ExaApiKey,
    XaiApiKey,
    OpenAiVideosApiKey,
    RoutedHttp,
    OpenAiCodexOAuth,
    AnthropicOAuth,
    XaiGrokOAuth,
    GeminiAntigravityOAuth,
}

impl SidecarBackendKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ExaApiKey => "exa",
            Self::XaiApiKey => "xai-api-key",
            Self::OpenAiVideosApiKey => "openai-videos-api-key",
            Self::RoutedHttp => "routed-http",
            Self::OpenAiCodexOAuth => "openai",
            Self::AnthropicOAuth => "anthropic",
            Self::XaiGrokOAuth => "xai",
            Self::GeminiAntigravityOAuth => "gemini",
        }
    }

    pub fn requires_oauth_account(self) -> bool {
        matches!(
            self,
            Self::OpenAiCodexOAuth
                | Self::AnthropicOAuth
                | Self::XaiGrokOAuth
                | Self::GeminiAntigravityOAuth
        )
    }

    pub fn availability(self, oauth_account_ready: bool) -> SidecarBackendAvailability {
        if self.requires_oauth_account() && !oauth_account_ready {
            SidecarBackendAvailability::Blocked {
                backend: self,
                reason: format!(
                    "OAuth-account-dependent sidecar backend '{}' requires Phase 15 OAuth account pool readiness",
                    self.as_str()
                ),
            }
        } else {
            SidecarBackendAvailability::Ready
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarBackendAvailability {
    Ready,
    Blocked {
        backend: SidecarBackendKind,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCallSpec {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrimaryTurnEvent {
    Heartbeat,
    TextDelta(String),
    ToolCall(ToolCallSpec),
    MalformedToolCall { id: String, name: String },
    Done { stop_reason: String },
    Incomplete { reason: String },
    Error { status: u16, message: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarMessage {
    User(String),
    AssistantToolCalls {
        text: String,
        calls: Vec<ToolCallSpec>,
    },
    ToolResult {
        tool_call_id: String,
        tool_name: String,
        content: String,
        is_error: bool,
    },
}

#[derive(Debug, Clone)]
pub struct PrimaryTurnRequest {
    pub messages: Vec<SidecarMessage>,
    pub include_search_tool: bool,
    pub tool_choice_none: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarSearchResult {
    pub ok: bool,
    pub summary: String,
    pub sources: Vec<String>,
    /// Even if the auxiliary search response carried a replay veto, the primary turn
    /// MUST ignore it and remain unsealed.
    pub sidecar_veto: Option<TurnReplaySealReason>,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait PrimaryModelTransport: Send + Sync {
    fn dispatch_turn<'a>(
        &'a self,
        request: PrimaryTurnRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<Vec<PrimaryTurnEvent>, (u16, String)>>;
}

pub trait WebSearchBackendTransport: Send + Sync {
    fn execute_search<'a>(
        &'a self,
        queries: Vec<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<SidecarSearchResult, String>>;
}

#[derive(Debug, Clone)]
pub struct WebSearchLoopConfig {
    pub backend: SidecarBackendKind,
    pub oauth_account_ready: bool,
    pub max_searches: usize,
}

impl Default for WebSearchLoopConfig {
    fn default() -> Self {
        Self {
            backend: SidecarBackendKind::ExaApiKey,
            oauth_account_ready: false,
            max_searches: DEFAULT_MAX_SEARCHES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSearchLoopOutcome {
    Completed {
        events: Vec<PrimaryTurnEvent>,
        searches_executed: usize,
        iterations: usize,
    },
    Blocked {
        backend: SidecarBackendKind,
        reason: String,
    },
    ReplayRefused {
        reason: TurnReplaySealReason,
    },
    Cancelled,
    Failed {
        status: u16,
        message: String,
    },
}

pub fn parse_search_queries(arguments: &str) -> Vec<String> {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(arguments) else {
        return Vec::new();
    };
    let mut queries = Vec::new();
    if let Some(q) = map.get("query").and_then(Value::as_str)
        && !q.trim().is_empty()
    {
        queries.push(q.trim().to_string());
    }
    if let Some(arr) = map.get("queries").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str()
                && !s.trim().is_empty()
            {
                queries.push(s.trim().to_string());
            }
        }
    }
    queries
}

struct ScannedSearchIteration {
    search_calls: Vec<ToolCallSpec>,
    passthrough: Vec<PrimaryTurnEvent>,
    has_real_tool_call: bool,
    has_malformed_tool_call: bool,
    has_visible_text: bool,
    incomplete: bool,
    truncated_stop: bool,
}

fn scan_search_events(
    events: Vec<PrimaryTurnEvent>,
) -> Result<ScannedSearchIteration, (u16, String)> {
    let terminal_count = events
        .iter()
        .filter(|e| {
            matches!(
                e,
                PrimaryTurnEvent::Done { .. } | PrimaryTurnEvent::Incomplete { .. }
            )
        })
        .count();
    let ends_with_terminal = matches!(
        events.last(),
        Some(PrimaryTurnEvent::Done { .. } | PrimaryTurnEvent::Incomplete { .. })
    );
    if terminal_count != 1 || !ends_with_terminal {
        return Err((
            502,
            "web-search runTurn stream must end with exactly one terminal event".into(),
        ));
    }
    let mut search_calls = Vec::new();
    let mut passthrough = Vec::new();
    let mut has_real_tool_call = false;
    let mut has_malformed_tool_call = false;
    let mut has_visible_text = false;
    let mut incomplete = false;
    let mut truncated_stop = false;

    for ev in events {
        match ev {
            PrimaryTurnEvent::ToolCall(call) if call.name == WEB_SEARCH_TOOL_NAME => {
                search_calls.push(call);
            }
            PrimaryTurnEvent::ToolCall(call) => {
                has_real_tool_call = true;
                passthrough.push(PrimaryTurnEvent::ToolCall(call));
            }
            PrimaryTurnEvent::MalformedToolCall { id, name } => {
                has_malformed_tool_call = true;
                passthrough.push(PrimaryTurnEvent::MalformedToolCall { id, name });
            }
            PrimaryTurnEvent::TextDelta(ref text) => {
                if !text.trim().is_empty() {
                    has_visible_text = true;
                }
                passthrough.push(ev);
            }
            PrimaryTurnEvent::Incomplete { .. } => {
                incomplete = true;
                passthrough.push(ev);
            }
            PrimaryTurnEvent::Done { ref stop_reason } => {
                if matches!(stop_reason.as_str(), "length" | "max_tokens") {
                    truncated_stop = true;
                }
                passthrough.push(ev);
            }
            other => passthrough.push(other),
        }
    }

    Ok(ScannedSearchIteration {
        search_calls,
        passthrough,
        has_real_tool_call,
        has_malformed_tool_call,
        has_visible_text,
        incomplete,
        truncated_stop,
    })
}

/// Orchestrates the multi-turn web-search sidecar loop:
/// - Explicitly reports `Blocked` for OAuth-account-dependent backends when not ready.
/// - Never seals `primary_replay_gate` during auxiliary sidecar searches.
/// - Respects `run_turn_web_search_iteration_limit(max_searches)` and `cancel`.
pub async fn run_web_search_sidecar_loop(
    initial_messages: Vec<SidecarMessage>,
    config: &WebSearchLoopConfig,
    primary_replay_gate: &TurnReplayGate,
    primary_transport: &dyn PrimaryModelTransport,
    search_transport: &dyn WebSearchBackendTransport,
    cancel: CancellationToken,
) -> WebSearchLoopOutcome {
    if let SidecarBackendAvailability::Blocked { backend, reason } =
        config.backend.availability(config.oauth_account_ready)
    {
        return WebSearchLoopOutcome::Blocked { backend, reason };
    }

    let hard_cap = run_turn_web_search_iteration_limit(config.max_searches);
    let mut messages = initial_messages;
    let mut searches_executed = 0usize;
    let mut empty_answer_retries = 0usize;
    let mut next_tool_choice_none = false;

    for iter in 0..hard_cap {
        if cancel.is_cancelled() {
            return WebSearchLoopOutcome::Cancelled;
        }
        if let Some(reason) = primary_replay_gate.refusal() {
            return WebSearchLoopOutcome::ReplayRefused { reason };
        }

        let req = PrimaryTurnRequest {
            messages: messages.clone(),
            include_search_tool: !next_tool_choice_none,
            tool_choice_none: next_tool_choice_none,
        };
        next_tool_choice_none = false;

        let events = tokio::select! {
            biased;
            _ = cancel.cancelled() => return WebSearchLoopOutcome::Cancelled,
            res = primary_transport.dispatch_turn(req, cancel.clone()) => match res {
                Ok(ev) => ev,
                Err((status, message)) => {
                    if cancel.is_cancelled() {
                        return WebSearchLoopOutcome::Cancelled;
                    }
                    return WebSearchLoopOutcome::Failed { status, message };
                }
            }
        };

        if let Some(PrimaryTurnEvent::Error { status, message }) = events
            .iter()
            .find(|e| matches!(e, PrimaryTurnEvent::Error { .. }))
        {
            return WebSearchLoopOutcome::Failed {
                status: *status,
                message: message.clone(),
            };
        }

        let scanned = match scan_search_events(events) {
            Ok(s) => s,
            Err((status, message)) => return WebSearchLoopOutcome::Failed { status, message },
        };

        if scanned.incomplete {
            return WebSearchLoopOutcome::Completed {
                events: scanned.passthrough,
                searches_executed,
                iterations: iter + 1,
            };
        }

        let force_answer = searches_executed >= config.max_searches;
        let should_loop = !scanned.search_calls.is_empty() && !scanned.has_real_tool_call;

        if !should_loop {
            let unusable_forced = force_answer
                && (scanned.has_malformed_tool_call
                    || (!scanned.truncated_stop
                        && !scanned.has_real_tool_call
                        && !scanned.has_visible_text));
            if unusable_forced {
                if !scanned.has_malformed_tool_call
                    && !scanned.has_real_tool_call
                    && empty_answer_retries == 0
                    && iter + 1 < hard_cap
                {
                    empty_answer_retries += 1;
                    messages.push(SidecarMessage::User(
                        "Provide your final answer directly without calling tools.".into(),
                    ));
                    next_tool_choice_none = true;
                    continue;
                }
                return WebSearchLoopOutcome::Failed {
                    status: 502,
                    message: "forced-answer pass produced no usable assistant output".into(),
                };
            }
            return WebSearchLoopOutcome::Completed {
                events: scanned.passthrough,
                searches_executed,
                iterations: iter + 1,
            };
        }

        let assistant_text: String = scanned
            .passthrough
            .iter()
            .filter_map(|e| match e {
                PrimaryTurnEvent::TextDelta(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        messages.push(SidecarMessage::AssistantToolCalls {
            text: assistant_text,
            calls: scanned.search_calls.clone(),
        });

        for call in scanned.search_calls {
            if cancel.is_cancelled() {
                return WebSearchLoopOutcome::Cancelled;
            }
            if searches_executed >= config.max_searches {
                messages.push(SidecarMessage::ToolResult {
                    tool_call_id: call.id,
                    tool_name: call.name,
                    content: json!({
                        "ok": false,
                        "error": format!("web search budget exhausted (max {} per turn)", config.max_searches),
                    })
                    .to_string(),
                    is_error: true,
                });
                continue;
            }
            let queries = parse_search_queries(&call.arguments);
            if queries.is_empty() {
                messages.push(SidecarMessage::ToolResult {
                    tool_call_id: call.id,
                    tool_name: call.name,
                    content: json!({ "ok": false, "error": "missing search query" }).to_string(),
                    is_error: true,
                });
                continue;
            }
            searches_executed += 1;

            // Auxiliary sidecar search executes strictly outside the primary TurnReplayGate.
            let search_res = run_outside_turn_replay(|isolated_gate| {
                let c = cancel.clone();
                async move {
                    let res = tokio::select! {
                        biased;
                        _ = c.cancelled() => return None,
                        out = search_transport.execute_search(queries, c.clone()) => out,
                    };
                    if let Ok(ref ok_res) = res
                        && let Some(veto) = ok_res.sidecar_veto
                    {
                        // Seal ONLY the isolated sidecar gate; primary_replay_gate stays untouched.
                        isolated_gate.seal(veto);
                    }
                    Some(res)
                }
            })
            .await;

            let Some(search_res) = search_res else {
                return WebSearchLoopOutcome::Cancelled;
            };
            match search_res {
                Ok(r) => {
                    let content = json!({
                        "ok": r.ok,
                        "summary": r.summary,
                        "sources": r.sources,
                    })
                    .to_string();
                    messages.push(SidecarMessage::ToolResult {
                        tool_call_id: call.id,
                        tool_name: call.name,
                        content,
                        is_error: !r.ok,
                    });
                }
                Err(err) => {
                    messages.push(SidecarMessage::ToolResult {
                        tool_call_id: call.id,
                        tool_name: call.name,
                        content: json!({ "ok": false, "error": err }).to_string(),
                        is_error: true,
                    });
                }
            }
        }

        if searches_executed >= config.max_searches {
            messages.push(SidecarMessage::User(
                "Web search limit reached for this turn. Answer using the gathered results.".into(),
            ));
        }
    }

    WebSearchLoopOutcome::Failed {
        status: 502,
        message: "web-search runTurn loop exceeded its iteration cap".into(),
    }
}

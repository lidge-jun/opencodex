//! Pure `serde_json` NDJSON-RPC 2.0 framing for `agy acp` (ACP v1).
//!
//! Mirrors `src/adapters/agy-acp/acp.ts`:
//! - `clientCapabilities: {}` (never advertises fs or terminal delegation)
//! - UTF-8 BOM stripping and bounded line/turn ceilings
//! - Lenient field parsing (`serde_json::Value`) without `serde_json/preserve_order`
//! - Unconditional `cancelled` response for every `session/request_permission`
//! - Fixed-text failure codes; child-authored error strings never escape

use crate::prompt_blocks::AcpPromptBlock;
pub use crate::stderr::classify_agy_prompt_error;
use serde_json::{Value, json};

/// Hard ceiling on a single buffered stdout line (8 MiB).
pub const MAX_ACP_LINE_BYTES: usize = 8 * 1024 * 1024;
/// Hard ceiling on total stdout bytes consumed for one turn (64 MiB).
pub const MAX_ACP_TOTAL_BYTES: usize = 64 * 1024 * 1024;
/// ACP v1 "Authentication required".
pub const ACP_AUTH_REQUIRED: i64 = -32000;
/// JSON-RPC "Method not found".
pub const ACP_METHOD_NOT_FOUND: i64 = -32601;

pub const AGY_CLIENT_TOOL_DISABLED_BUILTINS: &[&str] = &[
    "read_file",
    "write_file",
    "edit_file",
    "run_command",
    "manage_task",
    "run_workflow",
    "define_subagent",
    "invoke_subagent",
    "manage_subagents",
    "send_message",
    "ask_question",
    "update_steps",
    "swarm",
    "list_resources",
    "read_resource",
];

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum JsonRpcId {
    Number(i64),
    String(String),
}

const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
const MAX_SAFE_UINT: u64 = 9_007_199_254_740_991;

fn json_safe_i64(n: &serde_json::Number) -> Option<i64> {
    if let Some(v) = n.as_i64() {
        return (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&v).then_some(v);
    }
    let f = n.as_f64()?;
    if f.is_finite()
        && f.fract() == 0.0
        && (-MAX_SAFE_INT as f64..=MAX_SAFE_INT as f64).contains(&f)
    {
        Some(f as i64)
    } else {
        None
    }
}

fn json_non_negative_safe_u64(value: &Value) -> Option<u64> {
    let n = value.as_number()?;
    if let Some(v) = n.as_u64() {
        return (v <= MAX_SAFE_UINT).then_some(v);
    }
    let f = n.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && (0.0..=MAX_SAFE_UINT as f64).contains(&f) {
        Some(f as u64)
    } else {
        None
    }
}

impl JsonRpcId {
    pub fn to_value(&self) -> Value {
        match self {
            Self::Number(n) => json!(n),
            Self::String(s) => json!(s),
        }
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::Number(n) => json_safe_i64(n).map(Self::Number),
            Value::String(s) if !s.is_empty() && s.len() <= 128 => Some(Self::String(s.clone())),
            _ => None,
        }
    }
}

pub fn agy_disabled_tools(restrict_local_builtins: bool) -> Vec<&'static str> {
    let mut disabled = vec!["schedule"];
    if restrict_local_builtins {
        for &tool in AGY_CLIENT_TOOL_DISABLED_BUILTINS {
            if !disabled.contains(&tool) {
                disabled.push(tool);
            }
        }
    }
    disabled
}

/// Build `initialize` request with strictly empty `clientCapabilities: {}`.
pub fn initialize_frame(id: &JsonRpcId, client_version: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": {
                "name": "opencodex",
                "version": client_version
            }
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpSystemPromptMode {
    Session,
    AntigravityMeta,
}

pub fn detect_acp_system_prompt_mode(
    agent_capabilities: Option<&Value>,
) -> Option<AcpSystemPromptMode> {
    let caps = agent_capabilities?.as_object()?;
    if caps
        .get("sessionCapabilities")
        .and_then(Value::as_object)
        .and_then(|s| s.get("systemPrompt"))
        .is_some_and(Value::is_object)
    {
        return Some(AcpSystemPromptMode::Session);
    }
    if caps
        .get("_meta")
        .and_then(Value::as_object)
        .and_then(|m| m.get("antigravity"))
        .and_then(Value::as_object)
        .and_then(|a| a.get("systemPrompt"))
        .and_then(Value::as_object)
        .and_then(|s| s.get("append"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some(AcpSystemPromptMode::AntigravityMeta);
    }
    None
}

pub fn session_new_frame(
    id: &JsonRpcId,
    cwd: &str,
    system_prompt: Option<&str>,
    system_prompt_mode: AcpSystemPromptMode,
    restrict_local_builtins: bool,
) -> Value {
    let disabled = agy_disabled_tools(restrict_local_builtins);
    let mut antigravity = serde_json::Map::new();
    antigravity.insert("disabledTools".to_string(), json!(disabled));

    let mut params = serde_json::Map::new();
    params.insert("cwd".to_string(), json!(cwd));
    params.insert("mcpServers".to_string(), json!([]));

    if let Some(sys) = system_prompt.filter(|s| !s.is_empty()) {
        match system_prompt_mode {
            AcpSystemPromptMode::AntigravityMeta => {
                antigravity.insert("systemPrompt".to_string(), json!({ "append": sys }));
            }
            AcpSystemPromptMode::Session => {
                params.insert(
                    "systemPrompt".to_string(),
                    json!({ "mode": "append", "content": [{ "type": "text", "text": sys }] }),
                );
            }
        }
    }

    params.insert(
        "_meta".to_string(),
        json!({ "antigravity": Value::Object(antigravity) }),
    );
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "method": "session/new",
        "params": Value::Object(params)
    })
}

pub fn session_resume_frame(
    id: &JsonRpcId,
    session_id: &str,
    cwd: &str,
    restrict_local_builtins: bool,
) -> Value {
    let disabled = agy_disabled_tools(restrict_local_builtins);
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "method": "session/resume",
        "params": {
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
            "_meta": {
                "antigravity": { "disabledTools": disabled }
            }
        }
    })
}

pub fn set_config_option_frame(
    id: &JsonRpcId,
    session_id: &str,
    config_id: &str,
    value: &str,
) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "method": "session/set_config_option",
        "params": {
            "sessionId": session_id,
            "configId": config_id,
            "value": value
        }
    })
}

pub fn session_prompt_frame(id: &JsonRpcId, session_id: &str, prompt_text: &str) -> Value {
    session_prompt_blocks_frame(id, session_id, &[AcpPromptBlock::document(prompt_text)])
}

pub fn session_prompt_blocks_frame(
    id: &JsonRpcId,
    session_id: &str,
    blocks: &[AcpPromptBlock],
) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": blocks
        }
    })
}

pub fn session_cancel_frame(session_id: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": { "sessionId": session_id }
    })
}

/// The ONLY valid reply to `session/request_permission`: unconditional cancellation.
/// No allow-option helper exists anywhere in this crate.
pub fn permission_cancelled_frame(id: &JsonRpcId) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "result": { "outcome": { "outcome": "cancelled" } }
    })
}

/// Fixed reply to any other agent-to-client request (`fs/*`, `terminal/*`, etc.).
pub fn method_not_found_frame(id: &JsonRpcId) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.to_value(),
        "error": { "code": ACP_METHOD_NOT_FOUND, "message": "Method not found" }
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameErrorInfo {
    pub code: Option<i64>,
    pub sign_in_required: bool,
    pub recovery: Option<AcpFailureCode>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClassifiedFrame {
    Request {
        id: JsonRpcId,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: JsonRpcId,
        result: Option<Value>,
        error: Option<FrameErrorInfo>,
    },
    Invalid,
}

/// Classify a decoded JSON value by JSON-RPC 2.0 shape.
pub fn classify_frame(frame: &Value) -> ClassifiedFrame {
    let Some(obj) = frame.as_object() else {
        return ClassifiedFrame::Invalid;
    };
    if let Some(method) = obj.get("method").and_then(Value::as_str) {
        let params = obj.get("params").cloned().unwrap_or(Value::Null);
        return match obj.get("id") {
            None => ClassifiedFrame::Notification {
                method: method.to_string(),
                params,
            },
            Some(id_val) => match JsonRpcId::from_value(id_val) {
                Some(id) => ClassifiedFrame::Request {
                    id,
                    method: method.to_string(),
                    params,
                },
                None => ClassifiedFrame::Invalid,
            },
        };
    }
    if let Some(id_val) = obj.get("id")
        && let Some(id) = JsonRpcId::from_value(id_val)
        && (obj.contains_key("result") || obj.contains_key("error"))
    {
        if let Some(err_obj) = obj.get("error").and_then(Value::as_object) {
            let code = err_obj.get("code").and_then(Value::as_i64);
            let msg = err_obj.get("message").and_then(Value::as_str).unwrap_or("");
            let recovery = classify_agy_prompt_error(code, msg, err_obj.get("data"));
            let sign_in_required = recovery == Some(AcpFailureCode::LoginRequired);
            return ClassifiedFrame::Response {
                id,
                result: None,
                error: Some(FrameErrorInfo {
                    code,
                    sign_in_required,
                    recovery,
                }),
            };
        }
        return ClassifiedFrame::Response {
            id,
            result: obj.get("result").cloned(),
            error: None,
        };
    }
    ClassifiedFrame::Invalid
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AcpUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_read_tokens: Option<u64>,
    pub cached_write_tokens: Option<u64>,
    pub reasoning_output_tokens: Option<u64>,
    pub context_total_tokens: Option<u64>,
}

pub fn map_acp_usage(raw: Option<&Value>) -> Option<AcpUsage> {
    let obj = raw?.as_object()?;
    let input = obj.get("inputTokens").and_then(json_non_negative_safe_u64);
    let output = obj.get("outputTokens").and_then(json_non_negative_safe_u64);
    let cached_read = obj
        .get("cachedReadTokens")
        .and_then(json_non_negative_safe_u64);
    let cached_write = obj
        .get("cachedWriteTokens")
        .and_then(json_non_negative_safe_u64);
    let thought = obj
        .get("thoughtTokens")
        .and_then(json_non_negative_safe_u64);
    let input_tokens = input
        .unwrap_or(0)
        .checked_add(cached_read.unwrap_or(0))?
        .checked_add(cached_write.unwrap_or(0))?;
    let output_tokens = output.unwrap_or(0);
    if input_tokens == 0 && output_tokens == 0 && thought.unwrap_or(0) == 0 {
        return None;
    }
    let total = input_tokens.checked_add(output_tokens)?;
    if input_tokens > MAX_SAFE_UINT || total > MAX_SAFE_UINT {
        return None;
    }
    Some(AcpUsage {
        input_tokens,
        output_tokens,
        cached_read_tokens: cached_read,
        cached_write_tokens: cached_write,
        reasoning_output_tokens: thought,
        context_total_tokens: None,
    })
}

pub fn map_acp_usage_update(
    update: &serde_json::Map<String, Value>,
    current: Option<&AcpUsage>,
) -> Option<AcpUsage> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("usage_update") {
        return None;
    }
    let used = update
        .get("used")
        .and_then(json_non_negative_safe_u64)
        .filter(|&u| u > 0);
    if let Some(mut mapped) = map_acp_usage(update.get("usage")) {
        mapped.context_total_tokens = used;
        return Some(mapped);
    }
    if let Some(u) = used {
        let mut base = current.cloned().unwrap_or(AcpUsage {
            input_tokens: u,
            ..AcpUsage::default()
        });
        base.context_total_tokens = Some(u);
        return Some(base);
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnEvent {
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
    },
    TextDelta(String),
    ThinkingDelta(String),
    Heartbeat,
    Usage(AcpUsage),
}

fn chunk_text(content: Option<&Value>) -> &str {
    match content {
        Some(Value::String(s)) => s.as_str(),
        Some(Value::Object(obj)) => obj.get("text").and_then(Value::as_str).unwrap_or(""),
        _ => "",
    }
}

pub fn acp_update_to_events(update: &serde_json::Map<String, Value>) -> Vec<TurnEvent> {
    let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
        return Vec::new();
    };
    match kind {
        "agent_message_chunk" => {
            let text = chunk_text(update.get("content"));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![TurnEvent::TextDelta(text.to_string())]
            }
        }
        "agent_thought_chunk" => {
            let text = chunk_text(update.get("content"));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![TurnEvent::ThinkingDelta(text.to_string())]
            }
        }
        _ => vec![TurnEvent::Heartbeat],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpFailureCode {
    QuotaExhausted,
    Overloaded,
    TransientTransportDrop,
    CorruptedThinkingSignature,
    HarnessFailed,
    TurnLimit,
    Cancelled,
    Protocol,
    LoginRequired,
    ModelUnproven,
    ModelSwitched,
    UnsupportedSelection,
    Unavailable,
}

impl AcpFailureCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::QuotaExhausted => "agy_acp_quota_exhausted",
            Self::Overloaded => "agy_acp_overloaded",
            Self::TransientTransportDrop => "agy_acp_transient_transport_drop",
            Self::CorruptedThinkingSignature => "agy_acp_corrupted_thinking_signature",
            Self::HarnessFailed => "agy_acp_harness_failed",
            Self::TurnLimit => "agy_acp_turn_limit",
            Self::Cancelled => "agy_acp_cancelled",
            Self::Protocol => "agy_acp_protocol",
            Self::LoginRequired => "agy_login_required",
            Self::ModelUnproven => "agy_acp_model_unproven",
            Self::ModelSwitched => "agy_acp_model_switched",
            Self::UnsupportedSelection => "agy_acp_unsupported_selection",
            Self::Unavailable => "agy_acp_unavailable",
        }
    }

    pub const fn fixed_message(self) -> &'static str {
        match self {
            Self::QuotaExhausted => "The Antigravity CLI account quota is exhausted.",
            Self::Overloaded => "The Antigravity CLI upstream service is overloaded.",
            Self::TransientTransportDrop => {
                "The Antigravity CLI upstream connection was interrupted."
            }
            Self::CorruptedThinkingSignature => "The Antigravity CLI rejected the session history.",
            Self::HarnessFailed => "The Antigravity CLI harness failed during the turn.",
            Self::TurnLimit => {
                "The Antigravity CLI stopped at its turn request limit before finishing the answer."
            }
            Self::Cancelled => {
                "The Antigravity CLI cancelled the turn (for example after a refused permission request)."
            }
            Self::Protocol => "The Antigravity CLI ended the turn without a valid ACP answer.",
            Self::LoginRequired => {
                "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in."
            }
            Self::ModelUnproven => {
                "The Antigravity CLI did not confirm the selected model, so the turn was not sent."
            }
            Self::ModelSwitched => {
                "The Antigravity CLI switched away from the selected model during the turn; the turn was cancelled."
            }
            Self::UnsupportedSelection => {
                "The Antigravity CLI did not advertise a single model selector, so a supported model cannot be selected."
            }
            Self::Unavailable => "The Antigravity CLI could not be started.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpTerminal {
    Done { max_tokens: bool },
    Refusal,
    Aborted,
    Error(AcpFailureCode),
}

pub fn acp_terminal(stop_reason: Option<&str>, caller_aborted: bool) -> AcpTerminal {
    match stop_reason {
        Some("end_turn") => AcpTerminal::Done { max_tokens: false },
        Some("max_tokens") => AcpTerminal::Done { max_tokens: true },
        Some("refusal") => AcpTerminal::Refusal,
        Some("max_turn_requests") => AcpTerminal::Error(AcpFailureCode::TurnLimit),
        Some("cancelled") => {
            if caller_aborted {
                AcpTerminal::Aborted
            } else {
                AcpTerminal::Error(AcpFailureCode::Cancelled)
            }
        }
        _ => AcpTerminal::Error(AcpFailureCode::Protocol),
    }
}

pub use crate::codec::{DecodeError, NdjsonLineDecoder};

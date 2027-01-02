use crate::ir::request::{
    MessagePhase, Opaque, ProviderContinuationState, ProviderOpaqueToolCallMetadata,
};
use crate::json_doc::JsonObject;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WebSearchStatus {
    Completed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlCitation {
    pub url: String,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnthropicServerBlocks {
    pub use_block: JsonObject,
    pub result_block: JsonObject,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProviderCost {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    pub provider_credits: Option<f64>,
    pub provider_cost: Option<ProviderCost>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub context_total_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub cache_creation_1h_input_tokens: Option<u64>,
    pub reasoning_output_tokens: Option<u64>,
    pub estimated: bool,
    pub upstream_reported: bool,
    pub raw_usage: Option<JsonObject>,
}

/// Canonical 16-variant stream event union matching TS `AdapterEvent` 1-to-1.
#[derive(Debug, Clone, PartialEq)]
pub enum AdapterEvent {
    Heartbeat {
        replay_unsafe: bool,
        preflight_ready: bool,
    },
    TextDelta {
        text: String,
        phase: Option<MessagePhase>,
        anthropic_thinking_signature: Option<Opaque>,
    },
    ThinkingDelta {
        thinking: String,
    },
    ThinkingSignature {
        signature: Opaque,
        after_output: bool,
    },
    RedactedThinking {
        data: Opaque,
    },
    KiroRedactedReasoning {
        data: Opaque,
    },
    ReasoningRawDelta {
        text: String,
    },
    ToolCallStart {
        id: String,
        name: String,
        provider_metadata: Option<ProviderOpaqueToolCallMetadata>,
    },
    ToolCallDelta {
        arguments: String,
    },
    ToolCallEnd {
        incomplete: bool,
    },
    AssistantBoundary {
        keep_sources: bool,
    },
    WebSearchCallBegin {
        id: String,
        item_id: Option<String>,
    },
    WebSearchCallEnd {
        id: String,
        item_id: Option<String>,
        queries: Vec<String>,
        status: Option<WebSearchStatus>,
        sources: Vec<UrlCitation>,
        anthropic: Option<AnthropicServerBlocks>,
    },
    Done {
        usage: Option<Usage>,
        compaction_encrypted_content: Option<Opaque>,
        stop_reason: Option<String>,
        end_turn: Option<bool>,
        provider_state: Option<ProviderContinuationState>,
    },
    Incomplete {
        reason: String,
        message: Option<String>,
        usage: Option<Usage>,
        retryable: Option<bool>,
        end_turn: Option<bool>,
        provider_state: Option<ProviderContinuationState>,
    },
    Error {
        message: String,
        usage: Option<Usage>,
        status: Option<u16>,
        error_type: Option<String>,
        code: Option<String>,
        api_key_recovery: bool,
        retryable: Option<bool>,
        retry_after_seconds: Option<u64>,
        replay_safe_before_output: Option<bool>,
    },
}

impl AdapterEvent {
    pub const VARIANT_COUNT: usize = 16;

    pub const ALL_VARIANT_NAMES: [&'static str; Self::VARIANT_COUNT] = [
        "heartbeat",
        "text_delta",
        "thinking_delta",
        "thinking_signature",
        "redacted_thinking",
        "kiro_redacted_reasoning",
        "reasoning_raw_delta",
        "tool_call_start",
        "tool_call_delta",
        "tool_call_end",
        "assistant_boundary",
        "web_search_call_begin",
        "web_search_call_end",
        "done",
        "incomplete",
        "error",
    ];

    pub fn variant_name(&self) -> &'static str {
        match self {
            Self::Heartbeat { .. } => "heartbeat",
            Self::TextDelta { .. } => "text_delta",
            Self::ThinkingDelta { .. } => "thinking_delta",
            Self::ThinkingSignature { .. } => "thinking_signature",
            Self::RedactedThinking { .. } => "redacted_thinking",
            Self::KiroRedactedReasoning { .. } => "kiro_redacted_reasoning",
            Self::ReasoningRawDelta { .. } => "reasoning_raw_delta",
            Self::ToolCallStart { .. } => "tool_call_start",
            Self::ToolCallDelta { .. } => "tool_call_delta",
            Self::ToolCallEnd { .. } => "tool_call_end",
            Self::AssistantBoundary { .. } => "assistant_boundary",
            Self::WebSearchCallBegin { .. } => "web_search_call_begin",
            Self::WebSearchCallEnd { .. } => "web_search_call_end",
            Self::Done { .. } => "done",
            Self::Incomplete { .. } => "incomplete",
            Self::Error { .. } => "error",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Done { .. } | Self::Incomplete { .. } | Self::Error { .. }
        )
    }
}

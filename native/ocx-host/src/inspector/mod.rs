//! Opt-in local Session Inspector data contracts, parser, analyzer, response capture, and store.
//!
//! Default OFF: when disabled, capture hooks return immediately with 0-byte body copying
//! and zero filesystem I/O.

pub mod analyzer;
pub mod capture_pipeline;
pub mod codec;
pub mod memory_budget;
pub mod parser;
pub mod prompt_anthropic;
pub mod prompt_google;
pub mod prompt_openai;
pub mod prompt_tools;
pub mod response_capture;
pub mod response_sse;
pub mod retained_size;
pub mod snapshot_loader;
pub mod store;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use analyzer::{compute_cache_cutoff, compute_prefix_divergence, place_turn_in_tree};
pub use codec::{
    deserialize_session, repair_turn_numbers_and_tree, serialize_session_v2, summarize_session,
    summarize_turn,
};
pub use parser::{
    ANTHROPIC_BILLING_HEADER_HASH, ParsePromptOptions, ParsedPromptPayload, TurnContinuationHint,
    canonical_json, detect_wire_format, estimate_tokens, extract_headings,
    extract_turn_continuation_hint, is_anthropic_billing_header_text, parse_prompt_payload,
};
pub use response_capture::{
    ResponseCaptureProtocol, ResponseCaptureTap, capture_json_response,
    extract_response_id_from_json, parse_response_json_to_blocks,
};
pub use response_sse::SseResponseAccumulator;
pub use retained_size::{expanded_retained_bytes, safe_session_stem, serialize_bounded_raw_body};
pub use store::{
    CaptureTurnBytesInput, FinalizeTurnInput, MAX_SESSION_BYTES, MAX_TOTAL_BYTES, MAX_TURN_BYTES,
    MemoryLimits, SessionInspectorStore, StoreMemoryUsage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WireFormat {
    Anthropic,
    OpenaiResponses,
    OpenaiChat,
    Google,
    Generic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PromptBlockSection {
    Tools,
    System,
    Instructions,
    Messages,
    Response,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PromptBlockKind {
    ToolDefinitions,
    System,
    Developer,
    User,
    Assistant,
    Thinking,
    ToolCall,
    ToolResult,
    Image,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheBreakpointInfo {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSectionHeading {
    pub id: String,
    pub level: u8,
    pub title: String,
    pub char_offset: usize,
    pub estimated_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xml_tag_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptToolDefinition {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheBreakpointInfo>,
    pub estimated_tokens: u64,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptBlock {
    pub id: String,
    pub index: usize,
    pub section: PromptBlockSection,
    pub section_index: usize,
    pub kind: PromptBlockKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<PromptToolDefinition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headings: Option<Vec<PromptSectionHeading>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_control: Option<CacheBreakpointInfo>,
    pub estimated_tokens: u64,
    pub cumulative_estimated_tokens: u64,
    pub content_hash: String,
    pub wire_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volatile_header: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_from_thread: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrefixDivergenceStatus {
    First,
    AppendOnly,
    Equal,
    Diverged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrefixDivergenceReason {
    SystemChanged,
    ToolsChanged,
    MessageEdited,
    MessageRemoved,
    SettingsChanged,
    Compacted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDiffEntry {
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixDivergence {
    pub status: PrefixDivergenceStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_turn_number: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_divergent_block_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_divergent_section: Option<PromptBlockSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_divergent_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_divergent_tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<PrefixDivergenceReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_changed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_diff: Option<Vec<SettingsDiffEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_preview: Option<String>,
    pub shared_prefix_blocks: usize,
    pub parent_total_blocks: usize,
    pub overlap_ratio: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCutoffEstimate {
    pub cached_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cutoff_block_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cutoff_percent_in_block: Option<u64>,
    pub confidence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automatic_cache_control: Option<CacheBreakpointInfo>,
    #[serde(default)]
    pub breakpoint_block_indices: Vec<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BranchReason {
    Fork,
    Compacted,
    Diverged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnTreePosition {
    pub parent_turn_id: Option<String>,
    pub branch_id: String,
    pub branch_depth: usize,
    pub is_branch_point: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_reason: Option<BranchReason>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedTurnUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnContinuationMetadata {
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incomplete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_response_id: Option<String>,
    pub inherited_block_count: usize,
    pub delta_block_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedTurn {
    pub id: String,
    pub turn_number: usize,
    pub timestamp: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub in_flight: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_output_ms: Option<u64>,
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbound_protocol: Option<String>,
    pub wire_format: WireFormat,
    pub payload_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_response_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_parent_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<TurnContinuationMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<CapturedTurnUsage>,
    #[serde(default)]
    pub request_metadata: serde_json::Map<String, Value>,
    #[serde(default)]
    pub settings_snapshot: serde_json::Map<String, Value>,
    #[serde(default)]
    pub settings_fingerprint: String,
    #[serde(default)]
    pub blocks: Vec<PromptBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_blocks: Option<Vec<PromptBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_capture_omitted: Option<bool>,
    #[serde(default)]
    pub total_estimated_tokens: u64,
    pub divergence: PrefixDivergence,
    pub cache_cutoff: CacheCutoffEstimate,
    pub tree: TurnTreePosition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_body_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_body_truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_thread_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    pub started_at: i64,
    pub last_activity_at: i64,
    #[serde(default)]
    pub turns: Vec<CapturedTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage_resolved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedTurnSummary {
    pub id: String,
    pub turn_number: usize,
    pub timestamp: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    pub in_flight: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub provider: String,
    pub model: String,
    pub wire_format: WireFormat,
    pub block_count: usize,
    pub total_estimated_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_hit_rate: Option<f64>,
    pub breakpoint_count: usize,
    pub automatic_cache: bool,
    pub divergence: PrefixDivergence,
    pub tree: TurnTreePosition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_tool_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    pub providers: Vec<String>,
    pub models: Vec<String>,
    pub wire_formats: Vec<WireFormat>,
    pub started_at: i64,
    pub last_activity_at: i64,
    pub active: bool,
    pub in_flight_count: usize,
    pub turn_count: usize,
    pub branch_count: usize,
    pub cache_break_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_input_tokens: Option<u64>,
    pub total_input_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_write_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_cache_hit_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_subagent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetailResponse {
    pub summary: SessionSummary,
    pub turns: Vec<CapturedTurnSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_turn: Option<CapturedTurn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInspectorSettings {
    pub enabled: bool,
    pub persist_to_disk: bool,
    pub max_sessions: usize,
    pub max_turns_per_session: usize,
    pub max_disk_mb: usize,
    pub redact_secrets: bool,
}

impl Default for SessionInspectorSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            persist_to_disk: true,
            max_sessions: 100,
            max_turns_per_session: 200,
            max_disk_mb: 256,
            redact_secrets: true,
        }
    }
}

pub fn normalize_settings(
    raw: Option<&Value>,
    base: &SessionInspectorSettings,
) -> SessionInspectorSettings {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return base.clone();
    };
    let clamp = |key: &str, fallback: usize, min: usize, max: usize| -> usize {
        obj.get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| (v.round() as isize).clamp(min as isize, max as isize) as usize)
            .unwrap_or(fallback)
    };
    SessionInspectorSettings {
        enabled: obj
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(base.enabled),
        persist_to_disk: obj
            .get("persistToDisk")
            .and_then(Value::as_bool)
            .unwrap_or(base.persist_to_disk),
        max_sessions: clamp("maxSessions", base.max_sessions, 5, 500),
        max_turns_per_session: clamp("maxTurnsPerSession", base.max_turns_per_session, 10, 1000),
        max_disk_mb: clamp("maxDiskMb", base.max_disk_mb, 4, 4096),
        redact_secrets: obj
            .get("redactSecrets")
            .and_then(Value::as_bool)
            .unwrap_or(base.redact_secrets),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInspectorSettingsState {
    pub settings: SessionInspectorSettings,
    pub effective_enabled: bool,
    pub env_forced: bool,
    pub session_count: usize,
    pub active_session_count: usize,
    pub storage_bytes: u64,
}

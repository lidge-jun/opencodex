use std::collections::{BTreeMap, BTreeSet};

use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq)]
pub enum OpaqueKind {
    Text(String),
    Redacted(String),
    Json(JsonValue),
}

/// Provider-issued or wire-opaque payload carried without interpretation.
#[derive(Debug, Clone, PartialEq)]
pub struct Opaque {
    pub origin: Option<String>,
    pub payload: OpaqueKind,
}

impl Opaque {
    pub fn text(value: impl Into<String>) -> Self {
        Self {
            origin: None,
            payload: OpaqueKind::Text(value.into()),
        }
    }

    pub fn redacted(value: impl Into<String>) -> Self {
        Self {
            origin: None,
            payload: OpaqueKind::Redacted(value.into()),
        }
    }

    pub fn json(value: JsonValue) -> Self {
        Self {
            origin: None,
            payload: OpaqueKind::Json(value),
        }
    }

    pub fn with_origin(mut self, origin: impl Into<String>) -> Self {
        self.origin = Some(origin.into());
        self
    }

    pub fn as_str(&self) -> Option<&str> {
        match &self.payload {
            OpaqueKind::Text(s) | OpaqueKind::Redacted(s) => Some(s.as_str()),
            OpaqueKind::Json(_) => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedRequest {
    pub model_id: String,
    pub previous_response_id: Option<String>,
    pub context: Context,
    pub stream: bool,
    pub options: RequestOptions,
    /// Proxy-owned internal turn facts. Never deserialized from client JSON.
    facts: TurnFacts,
}

impl ParsedRequest {
    /// Constructs a canonical request from untrusted client fields with zero forged internal facts.
    pub fn from_client(
        model_id: impl Into<String>,
        previous_response_id: Option<String>,
        context: Context,
        stream: bool,
        options: RequestOptions,
    ) -> Self {
        Self {
            model_id: model_id.into(),
            previous_response_id,
            context,
            stream,
            options,
            facts: TurnFacts::default(),
        }
    }

    pub fn facts(&self) -> &TurnFacts {
        &self.facts
    }

    pub fn facts_mut(&mut self) -> &mut TurnFacts {
        &mut self.facts
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Context {
    pub system_prompt: Vec<String>,
    pub proxy_system_prompt: Vec<ProxySystemPrompt>,
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxySystemPrompt {
    pub block_index: usize,
    pub suffix: String,
    pub advisor_tool_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MessagePhase {
    Commentary,
    FinalAnswer,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    User {
        content: MessageContent,
        timestamp: u64,
    },
    Assistant {
        content: Vec<AssistantPart>,
        phase: Option<MessagePhase>,
        model: Option<String>,
        timestamp: u64,
        kiro_redacted_reasoning: Option<Opaque>,
    },
    Developer {
        content: MessageContent,
        timestamp: u64,
    },
    ToolResult {
        tool_call_id: String,
        tool_name: String,
        tool_namespace: Option<String>,
        content: MessageContent,
        contains_encrypted_content: bool,
        is_error: bool,
        timestamp: u64,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum MessageContent {
    Text(String),
    Parts(Vec<ContentPart>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AudioFormat {
    Mp3,
    Wav,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContentPart {
    Text {
        text: String,
    },
    Image {
        image_url: String,
        detail: Option<String>,
    },
    Video {
        video_url: String,
        processing: Option<String>,
    },
    Document {
        text: String,
        media_type: String,
        data: String,
        filename: Option<String>,
    },
    Audio {
        data: String,
        format: AudioFormat,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum AssistantPart {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
        signature: Option<Opaque>,
        item_id: Option<String>,
        redacted: Vec<Opaque>,
    },
    ToolCall(ToolCall),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: JsonObject,
    pub custom_wire_name: Option<String>,
    pub thought_signature: Option<Opaque>,
    pub provider_metadata: Option<ProviderOpaqueToolCallMetadata>,
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderOpaqueToolCallMetadata {
    pub google: Option<GoogleToolCallMetadata>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoogleToolCallMetadata {
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Tool {
    pub name: String,
    pub description: String,
    pub parameters: JsonObject,
    pub strict: Option<bool>,
    pub allowed_callers: Option<Vec<String>>,
    pub namespace: Option<String>,
    pub freeform: bool,
    pub tool_search: bool,
    pub loaded_from_tool_search: bool,
    pub cursor_structured_edit: bool,
    pub web_search: bool,
    pub image_generation: bool,
    pub video_generation: bool,
    pub advisor: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AllowedToolsMode {
    Auto,
    Required,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolChoice {
    Auto,
    None,
    Required,
    Named {
        name: String,
        qualified_tool_names: Vec<String>,
    },
    AllowedTools {
        allowed_tools: Vec<String>,
        mode: AllowedToolsMode,
        qualified_tool_names: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClientToolKind {
    Function,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplicitClientToolChoice {
    pub kind: ClientToolKind,
    pub name: String,
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TextFormatType {
    JsonSchema,
    JsonObject,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TextFormat {
    pub format_type: TextFormatType,
    pub name: Option<String>,
    pub description: Option<String>,
    pub schema: Option<JsonObject>,
    pub strict: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TierDecision {
    ForwardCaller,
    Drop,
    Set(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RequestOptions {
    pub max_output_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub stop_sequences: Vec<String>,
    pub tool_choice: Option<ToolChoice>,
    pub explicit_root_function_choices: Option<Vec<String>>,
    pub explicit_client_tool_choices: Option<Vec<ExplicitClientToolChoice>>,
    pub parallel_tool_calls: Option<bool>,
    pub reasoning: Option<String>,
    pub thinking_enabled: Option<bool>,
    pub hide_thinking_summary: bool,
    pub hide_raw_reasoning: bool,
    pub raw_reasoning_as_summary: bool,
    pub service_tier: Option<String>,
    pub tier_decision: Option<TierDecision>,
    pub tier_observation: Option<Opaque>,
    pub jev_quota_pacing: Option<Opaque>,
    pub presence_penalty: Option<f64>,
    pub frequency_penalty: Option<f64>,
    pub prompt_cache_key: Option<String>,
    pub text_format: Option<TextFormat>,
}

/// Complete classification of all proxy-owned `_*` internal fields from TS `OcxParsedRequest`.
/// Kept strictly separate from client-deserialized structures so client JSON cannot forge them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnFacts {
    pub ingress: IngressFacts,
    pub replay: ReplayFacts,
    pub compaction: CompactionFacts,
    pub sidecar: SidecarFacts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MemoryModelPhase {
    Extract,
    Consolidation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PerMessageEffortTurn {
    pub token: Option<String>,
    pub generation: String,
    pub builds: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KiroAuthContext {
    pub profile_arn: Option<String>,
    pub api_region: Option<String>,
    pub sso_region: Option<String>,
    pub auth_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZedAuthContext {
    pub user_id: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct IngressFacts {
    pub response_model_id: Option<String>,
    pub openai_virtual_selected_model_id: Option<String>,
    pub wire_model_override: Option<String>,
    pub raw_body: Option<JsonDoc>,
    pub chat_completions_input: bool,
    pub proxy_owned_system_prompt: bool,
    pub anthropic_server_tools: Vec<JsonObject>,
    pub anthropic_system_cache_prefix: Option<String>,
    pub anthropic_inbound: bool,
    pub chat_inbound: bool,
    pub client_thread_id: Option<String>,
    pub admission_principal_id: Option<String>,
    pub codex_own_thread_id: Option<String>,
    pub prompt_cache_key_is_shared_cohort: bool,
    pub promoted_prompt_cache_session_id: Option<String>,
    pub cursor_client_thread_id: Option<String>,
    pub cursor_identity_scope: Option<String>,
    pub cursor_isolate_conversation: bool,
    pub kiro_auth_context: Option<KiroAuthContext>,
    pub zed_auth_context: Option<ZedAuthContext>,
    pub workbuddy_auth_context: Option<Opaque>,
    pub structured_output: bool,
    pub structured_output_conformance: bool,
    pub dropped_messages_json_schema_format: Option<TextFormat>,
    pub memory_model_phase: Option<MemoryModelPhase>,
    pub codex_new_history: bool,
    pub per_message_effort: Option<PerMessageEffortTurn>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeReasoningOwner {
    pub destination: String,
    pub credential: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeReasoningMint {
    pub owner: Option<NativeReasoningOwner>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningReplayIdentity {
    pub provider_name: String,
    pub provider_destination_identity: String,
    pub provider_destination_durable_identity: Option<String>,
    pub adapter_name: String,
    pub model_id: String,
    pub credential_identity: String,
    pub credential_durable_identity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningReplayScope {
    pub client_principal_id: Option<String>,
    pub keyless_loopback: bool,
    pub client_thread_id: String,
    pub current: Option<ReasoningReplayIdentity>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct NativeReasoningRetention {
    pub model_switch: bool,
    pub account_switch: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderContinuationOwner {
    pub version: u8,
    pub provider_name: String,
    pub provider_destination_identity: String,
    pub adapter_name: String,
    pub model_id: String,
    pub credential_identity: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CursorContinuationState {
    pub conversation_id: Option<String>,
    pub checkpoint_usable: Option<bool>,
    pub checkpoint_ref: Option<String>,
    pub extra: JsonObject,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct KiroContinuationState {
    pub conversation_id: Option<String>,
    pub extra: JsonObject,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProviderContinuationState {
    pub owner: Option<ProviderContinuationOwner>,
    pub cursor: Option<CursorContinuationState>,
    pub kiro: Option<KiroContinuationState>,
    pub extra_providers: BTreeMap<String, JsonObject>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayedWebSearchCell {
    pub cell_id: Option<String>,
    pub call_id: String,
    pub failed: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReplayFacts {
    pub native_reasoning_replay: BTreeMap<String, String>,
    pub native_reasoning_bound_owner: Option<NativeReasoningOwner>,
    pub native_reasoning_mint: Option<NativeReasoningMint>,
    pub anthropic_server_replay: BTreeMap<String, Vec<JsonObject>>,
    pub replay_prefix_len: Option<usize>,
    pub current_input_message_start: Option<usize>,
    pub continuation_conversation_message_index: Option<usize>,
    pub previous_response_input_expanded: bool,
    pub cursor_conversation_id: Option<String>,
    pub acp_resume_owner_key: Option<String>,
    pub reasoning_replay_scope: Option<ReasoningReplayScope>,
    pub native_reasoning_retention: Option<NativeReasoningRetention>,
    pub strip_reasoning_encrypted_content: bool,
    pub strip_native_compaction_encrypted_content: bool,
    pub native_reasoning_retained_across_route: bool,
    pub drop_foreign_reasoning_item_ids: bool,
    pub plaintext_v2_agent_messages: bool,
    pub plaintext_v2_decision: Option<bool>,
    pub plaintext_v2_ever_prepared: bool,
    pub provider_continuation: Option<ProviderContinuationState>,
    pub provider_continuation_candidate: Option<ProviderContinuationState>,
    pub provider_continuation_owner: Option<ProviderContinuationOwner>,
    pub replayed_web_search_cells: Vec<ReplayedWebSearchCell>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CompactionFacts {
    pub summary_prohibits_tool_calls: bool,
    pub summary_web_search: Option<JsonObject>,
    pub summary_checkpoint_note: bool,
    pub anthropic_image_owner: Option<ProviderContinuationOwner>,
    pub anthropic_image_summary: bool,
    pub compaction_request: bool,
    pub compaction_history_max_tokens: Option<u64>,
    pub compaction_images_kept: bool,
    pub routed_compaction_prompt: Option<String>,
    pub compaction_retention_enabled: bool,
    pub portable_compaction: bool,
    pub context_compaction_boundary: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ImageGenerationSidecar {
    pub tool_names: BTreeSet<String>,
    pub original_tool: Option<JsonObject>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SidecarFacts {
    pub web_search: Option<JsonObject>,
    pub image_generation: Option<ImageGenerationSidecar>,
    pub advisor_session_identity: Option<String>,
    pub advisor_guard_armed: bool,
}

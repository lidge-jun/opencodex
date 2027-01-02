//! Layer-1 wire helpers with ECMAScript-exact JSON document editing,
//! canonical data-plane IR, pure route-lane classification,
//! canonical envelope codecs (`ocxr1:`, `ocx1:`, `ocx2:`), and ordered Responses passthrough stages.
//!
//! No network, filesystem, or `serde_json/preserve_order` feature pollution.
#![forbid(unsafe_code)]

pub mod edit_plan;
pub mod envelopes;
pub mod ir;
pub mod json_doc;
pub mod responses;
pub mod route_classify;

pub use edit_plan::{
    Edit, EditError, EditKind, EditOutcome, EditPlan, EditStep, EditTrace, EditTraceEntry, Pointer,
    PointerSegment, StageId,
};
pub use envelopes::{
    CHECKPOINT_CONTINUATION_NOTE, EnvelopeError, NativeReasoning, OCX_COMPACTION_PREFIX,
    OCX_REASONING_PREFIX, OPAQUE_COMPACTION_NOTE, RETAINED_COMPACTION_PREFIX, ReasoningEnvelope,
    RetainedCompaction, SUMMARY_PREFIX, append_checkpoint_continuation_note,
    append_checkpoint_continuation_note_js, base64_decode_bun_tolerant,
    base64_decode_bun_tolerant_js, base64_encode, compaction_item_to_text,
    compaction_item_to_text_js, decode_compaction_summary, decode_compaction_summary_js,
    decode_reasoning_envelope, decode_reasoning_envelope_js, decode_retained_compaction,
    decode_retained_compaction_js, encode_compaction_summary, encode_reasoning_envelope,
    encode_retained_compaction, encode_retained_compaction_js, expand_retained_compaction_input,
    is_compaction_item_type, is_future_reasoning_envelope, is_future_retained_compaction,
    is_future_retained_compaction_js, is_reasoning_display_copy,
    is_retained_compaction_envelope_item,
};
pub use ir::{
    AdapterEvent, AssistantPart, AuthMode, CompactionFacts, ContentPart, Context, DestinationFacts,
    IngressFacts, LossReport, Message, MessageContent, MessagePhase, NativePassthroughMode, Opaque,
    ParsedRequest, ProtocolFeature, ProtocolReasonCode, ReplayFacts, RequestOptions, RoutePlan,
    SidecarFacts, Tool, ToolCall, ToolChoice, TurnFacts, UpstreamWire, Usage, Wire,
};
pub use json_doc::{
    DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, JsString, JsonDoc, JsonError, JsonObject, JsonValue,
    ParseLimits,
};
pub use responses::{
    EffortAction, PipelineConfig, PipelineError, PipelineOutcome, PipelineResult,
    ReasoningWireFormat, STAGES, StageBlocked, StageGroup, StageSpec, TierDecision,
    run_passthrough_pipeline,
};
pub use route_classify::{
    AnthropicAccountPoolInput, AnthropicSecondaryRowInput, ChatRouteInput, ForcedToolChoicePolicy,
    MessagesRouteInput, MessagesSelectorInput, ProtocolPolicyInput, ProtocolRolloutInput,
    ProtocolRolloutSettings, ProtocolSettings, RouteClassifyInput, UnrepresentablePolicy,
    classify_route_plan, configured_anthropic_instance, messages_caller_passthrough_possible,
    native_chat_decline_reason, native_messages_decline_reason, resolve_protocol_settings,
};

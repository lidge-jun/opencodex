//! Layer-1 wire helpers with ECMAScript-exact JSON document editing,
//! canonical data-plane IR, and pure route-lane classification.
//!
//! No network, filesystem, or `serde_json/preserve_order` feature pollution.
#![forbid(unsafe_code)]

pub mod codecs;
pub mod edit_plan;
pub mod ir;
pub mod json_doc;
pub mod route_classify;

pub use codecs::{
    ChatEncodeOptions, ChatFoldedOutcome, ChatProjectionOptions, ChatStreamEncodeOptions,
    CodecError, CodecLimits, EncodedWireRequest, GeminiDecodeOptions, GeminiEncodeOptions,
    GeminiMode, IdGenerator, MAX_SSE_EVENT_BYTES, MAX_TOOL_CALL_ARGS_BYTES, MAX_TURN_BYTES,
    MessagesEncodeOptions, MessagesFoldedOutcome, MessagesProjectionOptions,
    MessagesStreamEncodeOptions, ParsedResponsesRequest, ProjectedResponses, SequentialIdGenerator,
    SseFrame, StopReasonClass, anthropic_usage_json, canonical_incomplete_reason,
    classify_gemini_finish_reason, classify_stop_reason, decode_chat_json, decode_chat_sse,
    decode_gemini_json, decode_gemini_sse, decode_messages_json, decode_messages_sse,
    encode_chat_request, encode_chat_sse, encode_gemini_request, encode_messages_request,
    encode_messages_sse, fold_chat_json, fold_messages_json, normalize_responses_json,
    normalize_responses_sse, parse_responses_request, parse_responses_usage, parse_sse_frames,
    preserve_or_generate_id, project_chat_to_responses, project_messages_to_responses,
    scan_chat_features, scan_messages_features, scan_responses_features,
    terminal_event_for_stop_reason, usage_from_anthropic, usage_from_gemini,
};

pub use edit_plan::{
    Edit, EditError, EditKind, EditOutcome, EditPlan, EditStep, EditTrace, EditTraceEntry, Pointer,
    PointerSegment, StageId,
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
pub use route_classify::{
    AnthropicAccountPoolInput, AnthropicSecondaryRowInput, ChatRouteInput, ForcedToolChoicePolicy,
    MessagesRouteInput, MessagesSelectorInput, ProtocolPolicyInput, ProtocolRolloutInput,
    ProtocolRolloutSettings, ProtocolSettings, RouteClassifyInput, UnrepresentablePolicy,
    classify_route_plan, configured_anthropic_instance, messages_caller_passthrough_possible,
    native_chat_decline_reason, native_messages_decline_reason, resolve_protocol_settings,
};

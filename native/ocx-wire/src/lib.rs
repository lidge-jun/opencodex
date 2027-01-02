//! Layer-1 wire helpers with ECMAScript-exact JSON document editing,
//! canonical data-plane IR, and pure route-lane classification.
//!
//! No network, filesystem, or `serde_json/preserve_order` feature pollution.
#![forbid(unsafe_code)]

pub mod edit_plan;
pub mod ir;
pub mod json_doc;
pub mod route_classify;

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

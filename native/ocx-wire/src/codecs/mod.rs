pub mod chat;
pub mod common;
pub mod features;
pub mod gemini;
pub mod messages;
pub mod responses_ir;

pub use chat::{
    ChatEncodeOptions, ChatFoldedOutcome, ChatProjectionOptions, ChatStreamEncodeOptions,
    decode_chat_json, decode_chat_sse, encode_chat_request, encode_chat_sse, fold_chat_json,
    project_chat_to_responses,
};
pub use common::{
    CodecError, CodecLimits, EncodedWireRequest, IdGenerator, MAX_SSE_EVENT_BYTES,
    MAX_TOOL_CALL_ARGS_BYTES, MAX_TURN_BYTES, ProjectedResponses, SequentialIdGenerator, SseFrame,
    StopReasonClass, canonical_incomplete_reason, classify_stop_reason, parse_sse_frames,
    preserve_or_generate_id, scan_chat_features, scan_messages_features, scan_responses_features,
    terminal_event_for_stop_reason,
};
pub use gemini::{
    GeminiDecodeOptions, GeminiEncodeOptions, GeminiMode, classify_gemini_finish_reason,
    decode_gemini_json, decode_gemini_sse, encode_gemini_request, usage_from_gemini,
};
pub use messages::{
    MessagesEncodeOptions, MessagesFoldedOutcome, MessagesProjectionOptions,
    MessagesStreamEncodeOptions, anthropic_usage_json, decode_messages_json, decode_messages_sse,
    encode_messages_request, encode_messages_sse, fold_messages_json,
    project_messages_to_responses, usage_from_anthropic,
};
pub use responses_ir::{
    ParsedResponsesRequest, normalize_responses_json, normalize_responses_sse,
    parse_responses_request, parse_responses_usage,
};

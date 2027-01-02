pub(crate) mod base64;
pub mod chat;
pub mod common;
pub mod compact;
pub mod features;
pub mod gemini;
pub mod gemini_client;
pub mod interactions;
pub mod messages;
pub mod ollama;
pub mod responses_ir;
pub mod usage;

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
pub use compact::{
    CHECKPOINT_CONTINUATION_NOTE, COMPACT_PROMPT, COMPACT_V1_RETAINED_CHAR_BUDGET,
    COMPACTION_IMAGE_NOTE, COMPACTION_PROGRESS_REQUESTS, CompactionAcceptToken,
    CompactionLoopCheck, CompactionLoopDecision, CompactionLoopGuard,
    CompactionOverflowShrinkDecision, CompactionRecoveryConfig, CompactionRecoveryDecision,
    CompactionRecoveryEvidence, CompactionRequestKind, CompactionResponseStatus,
    CompactionSummaryPolicy, CompactionV2Output, HISTORICAL_REQUEST_END,
    HISTORICAL_REQUEST_END_SHORT, HISTORICAL_REQUEST_START, HISTORICAL_REQUEST_START_SHORT,
    HISTORY_BUDGET_NOTICE, INVALID_RETAINED_COMPACTION_MESSAGE, OCX_COMPACTION_PREFIX,
    OPAQUE_COMPACTION_NOTE, ParsedCompactRequest, RAPID_COMPACTION_WINDOW_MS,
    RETAINED_COMPACTION_PREFIX, RetainedCompaction, SUMMARY_PREFIX,
    append_checkpoint_continuation_note, budgetable_request_text, build_compact_v1_output,
    build_compaction_v2_item, build_routed_compaction_v2_request, compaction_item_to_text,
    decide_compaction_overflow_shrink, decide_compaction_recovery, decode_compaction_summary,
    decode_retained_compaction, encode_compaction_summary, encode_retained_compaction,
    expand_retained_compaction_input, external_task_input_output, extract_compact_user_messages,
    find_invalid_retained_compaction_envelope, frame_compaction_history,
    guard_compaction_summary_events, is_checkpoint, is_compaction_item_type,
    is_future_retained_compaction, is_local_compaction_checkpoint,
    is_retained_compaction_envelope_item, omit_earlier_compaction_images, parse_compact_request,
    read_compaction_recovery_config, retained_request_text, routed_compaction_prompt,
    validate_compaction_v2_output,
};
pub use gemini::{
    GeminiDecodeOptions, GeminiEncodeOptions, GeminiMode, classify_gemini_finish_reason,
    decode_gemini_json, decode_gemini_sse, encode_gemini_request, usage_from_gemini,
};
pub use gemini_client::{
    GeminiClientStreamState, MAX_GEMINI_SCHEMA_DEPTH, MAX_GEMINI_TOOL_CALLS,
    chat_to_gemini_response, consume_gemini_chat_chunk, gemini_stream_terminal, gemini_to_chat,
    gemini_to_responses, normalize_gemini_schema,
};
pub use interactions::{
    InteractionAnswer, InteractionCall, InteractionMeta, InteractionsRequestPlan,
    InteractionsSseEvent, InteractionsStreamState, chain_interaction_input, chat_completion_answer,
    consume_interactions_chat_chunk, encode_interactions_sse_events, interaction_assistant_message,
    interaction_resource, interaction_usage, interactions_stream_answer,
    interactions_stream_failure, interactions_stream_terminal, interactions_to_chat,
    interactions_to_responses, pending_interaction_call_ids,
};
pub use messages::{
    MessagesEncodeOptions, MessagesFoldedOutcome, MessagesProjectionOptions,
    MessagesStreamEncodeOptions, anthropic_usage_json, decode_messages_json, decode_messages_sse,
    encode_messages_request, encode_messages_sse, fold_messages_json,
    project_messages_to_responses, usage_from_anthropic,
};
pub use ollama::{
    MAX_OLLAMA_TOOL_CALLS, OllamaKind, OllamaStreamState, consume_ollama_chat_chunk,
    ollama_buffered_response, ollama_stream_terminal, ollama_to_chat, ollama_to_responses,
};
pub use responses_ir::{
    ParsedResponsesRequest, normalize_responses_json, normalize_responses_sse,
    parse_responses_request, parse_responses_usage,
};
pub use usage::{
    UsageWireKind, exclusive_input_tokens, inclusive_input_tokens, normalize_anthropic_usage,
    normalize_chat_usage, normalize_gemini_usage, normalize_ollama_usage,
    normalize_responses_usage, normalize_usage, obj_usage_u64, parse_usage_u64,
    responses_usage_json,
};

//! Destination-specific rules (P15-31) and stream termination distinctions
//! for Zed, OpenCode Go, DeepSeek, and default strict OpenAI-Chat.

pub mod agentrouter;
pub mod ark;
pub mod azure;
pub mod deepseek;
pub mod google;
pub mod mistral;
pub mod moonshot;
pub mod opencode;
pub mod z_ai;

use ocx_wire::{JsonDoc, JsonValue};

use crate::definition::ProviderConfig;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DestinationKind {
    DeepSeek,
    ZAi,
    Mistral,
    Moonshot,
    VolcengineArkPayg,
    OpenCodeZen,
    OpenCodeGo,
    Azure,
    GoogleOpenAiCompat,
    AgentRouter,
    Unknown,
}

/// Classifies a configured provider destination strictly by canonical URL/transport (never by name).
pub fn classify_destination(provider: &ProviderConfig) -> DestinationKind {
    let url = provider.base_url.as_str();
    if deepseek::is_canonical_deepseek_destination(url) {
        DestinationKind::DeepSeek
    } else if z_ai::is_canonical_zai_destination(url) {
        DestinationKind::ZAi
    } else if mistral::is_canonical_mistral_destination(url) {
        DestinationKind::Mistral
    } else if moonshot::is_canonical_moonshot_destination(url) {
        DestinationKind::Moonshot
    } else if ark::is_volcengine_ark_payg_destination(url) {
        DestinationKind::VolcengineArkPayg
    } else if opencode::is_canonical_opencode_go_destination(url) {
        DestinationKind::OpenCodeGo
    } else if opencode::is_canonical_opencode_zen_destination(url) {
        DestinationKind::OpenCodeZen
    } else if azure::is_canonical_azure_destination(url) {
        DestinationKind::Azure
    } else if google::is_google_openai_compat_base_url(url) {
        DestinationKind::GoogleOpenAiCompat
    } else if agentrouter::is_agentrouter_endpoint(url) {
        DestinationKind::AgentRouter
    } else {
        DestinationKind::Unknown
    }
}

/// Stream termination policy distinguishing Zed status-gated completion, OpenCode Go EOF tolerance,
/// DeepSeek/OpenCode Go Responses terminal repair, and default strict OpenAI-Chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamTerminationPolicy {
    /// Strict OpenAI-Chat (default & DeepSeek Chat): requires `[DONE]` or `finish_reason`;
    /// EOF with pending tool calls always errors even if JSON arguments are complete.
    StrictOpenAiChat,
    /// OpenCode Go Chat (`openaiChatEofTolerance: true`): EOF without `[DONE]`/`finish_reason`
    /// recovers pending tool calls ONLY if every call's arguments parse to a JSON object.
    OpenAiChatEofTolerant,
    /// Zed Hosted AI (`src/adapters/zed-openai-stream.ts`): `arguments.done` confirms bytes only,
    /// never executable completion; unfinished calls on EOF emit `Incomplete { reason: "adapter_eof" }`.
    ZedStatusTermination,
    /// Responses terminal repair (DeepSeek & OpenCode Go): synthesizes completion only after a
    /// structurally complete output graph has remained quiet for at least `grace_ms`.
    ResponsesTerminalRepair { grace_ms: u64 },
}

#[derive(Debug, Clone, Default)]
pub struct StreamTerminationInput<'a> {
    pub saw_done_sentinel: bool,
    pub finish_reason: Option<&'a str>,
    pub saw_user_facing_output: bool,
    pub pending_tool_call_arguments: &'a [&'a str],
    /// Zed: true when `response.completed` or item `status == "completed"` closed every call.
    pub all_calls_status_closed: bool,
    /// Zed: true when `function_call_arguments.done` was observed without status/response completion.
    pub has_unclosed_args_done_calls: bool,
    /// Responses terminal repair: structurally complete output graph observed.
    pub responses_graph_complete: bool,
    /// Responses terminal repair: quiet duration in ms under a deterministic clock.
    pub quiet_elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamTerminationOutcome {
    Complete,
    SynthesizeCompleted,
    Pending,
    Incomplete { reason: &'static str },
    Error(&'static str),
}

pub fn all_tool_arguments_complete_json_objects(arguments: &[&str]) -> bool {
    !arguments.is_empty()
        && arguments.iter().all(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return false;
            }
            matches!(
                JsonDoc::parse_str(trimmed).map(JsonDoc::into_value),
                Ok(JsonValue::Object(_))
            )
        })
}

pub fn evaluate_stream_termination(
    policy: StreamTerminationPolicy,
    input: &StreamTerminationInput<'_>,
) -> StreamTerminationOutcome {
    match policy {
        StreamTerminationPolicy::StrictOpenAiChat => {
            if input.saw_done_sentinel || input.finish_reason.is_some() {
                return StreamTerminationOutcome::Complete;
            }
            if !input.pending_tool_call_arguments.is_empty() {
                return StreamTerminationOutcome::Error(
                    "upstream stream ended mid tool call without a terminal signal — possible truncation",
                );
            }
            if !input.saw_user_facing_output {
                return StreamTerminationOutcome::Error(
                    "upstream stream ended without a terminal signal ([DONE] or finish_reason) — possible truncation",
                );
            }
            StreamTerminationOutcome::Complete
        }
        StreamTerminationPolicy::OpenAiChatEofTolerant => {
            if input.saw_done_sentinel || input.finish_reason.is_some() {
                return StreamTerminationOutcome::Complete;
            }
            if !input.pending_tool_call_arguments.is_empty() {
                if all_tool_arguments_complete_json_objects(input.pending_tool_call_arguments) {
                    return StreamTerminationOutcome::Complete;
                }
                return StreamTerminationOutcome::Error(
                    "upstream stream ended mid tool call without a terminal signal — possible truncation",
                );
            }
            if !input.saw_user_facing_output {
                return StreamTerminationOutcome::Error(
                    "upstream stream ended without a terminal signal ([DONE] or finish_reason) — possible truncation",
                );
            }
            StreamTerminationOutcome::Complete
        }
        StreamTerminationPolicy::ZedStatusTermination => {
            if input.has_unclosed_args_done_calls || !input.all_calls_status_closed {
                return StreamTerminationOutcome::Incomplete {
                    reason: "adapter_eof",
                };
            }
            StreamTerminationOutcome::Complete
        }
        StreamTerminationPolicy::ResponsesTerminalRepair { grace_ms } => {
            if input.saw_done_sentinel || input.finish_reason == Some("completed") {
                return StreamTerminationOutcome::Complete;
            }
            if input.responses_graph_complete && input.quiet_elapsed_ms >= grace_ms {
                return StreamTerminationOutcome::SynthesizeCompleted;
            }
            if input.responses_graph_complete {
                return StreamTerminationOutcome::Pending;
            }
            StreamTerminationOutcome::Error(
                "upstream responses stream ended without response.completed",
            )
        }
    }
}

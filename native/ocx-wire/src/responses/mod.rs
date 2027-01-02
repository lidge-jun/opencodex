//! Ordered Responses native passthrough transform pipeline (Groups A–F) over `JsonDoc`.
//!
//! Pure Layer-1 transforms: zero I/O, zero `serde_json`, preserving ECMAScript object key order,
//! array-index ordering, duplicate-key semantics, and unknown fields byte-for-byte.
#![forbid(unsafe_code)]

mod adjacency;
mod destination_strips;
mod pairing;
mod reasoning_sanitize;
pub mod stages_ab;
pub mod stages_cd;
pub mod stages_ef;
mod surface_guards;
mod tool_catalog;
mod wire_projection;

use std::fmt;

use crate::envelopes::EnvelopeError;
use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageGroup {
    A,
    B,
    C,
    D,
    E,
    F,
}

impl StageGroup {
    pub const fn checkpoint(self) -> &'static str {
        match self {
            Self::A => "up.edit.history",
            Self::B => "up.edit.pairing",
            Self::C => "up.edit.destination",
            Self::D => "up.edit.tools",
            Self::E => "up.edit.compaction",
            Self::F => "up.edit.finalize",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StageSpec {
    pub id: &'static str,
    pub group: StageGroup,
    pub checkpoint: &'static str,
}

/// Complete ordered Responses passthrough transform stages across Groups A–F.
pub const STAGES: &[StageSpec] = &[
    // Group A: up.edit.history
    StageSpec {
        id: "A1:mark_compaction_budget_candidates",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A2:tag_historical_input_items",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A3:strip_previous_response_id",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A4:normalize_muse_tool_catalog",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A5:normalize_routed_agent_messages",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A6:repair_identity_in_responses_body",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A7:map_routed_responses_reasoning_effort",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A8:with_persistent_mode_input",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    StageSpec {
        id: "A9:apply_tier_decision",
        group: StageGroup::A,
        checkpoint: "up.edit.history",
    },
    // Group B: up.edit.pairing
    StageSpec {
        id: "B1:strip_stateful_responses_params",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    StageSpec {
        id: "B2:annotate_empty_responses_tool_outputs",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    StageSpec {
        id: "B3:frame_compaction_history_pre_repair",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    StageSpec {
        id: "B4:repair_orphaned_input_items",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    StageSpec {
        id: "B5:drop_responses_reasoning_input_items",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    StageSpec {
        id: "B6:normalize_responses_tool_result_adjacency",
        group: StageGroup::B,
        checkpoint: "up.edit.pairing",
    },
    // Group C: up.edit.destination
    StageSpec {
        id: "C1:strip_unsupported_forward_params",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C2:canonical_forward_normalization",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C3:routed_sampling_and_hosted_tools",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C4:messages_output_floor",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C5:repair_oversized_replay_call_ids",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C6:strip_reasoning_summary_controls",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C7:restore_bridged_web_search_calls",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C8:backfill_web_search_queries",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C9:repair_legacy_dotted_tool_call_names",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C10:openai_operated_item_cleanup",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    StageSpec {
        id: "C11:non_canonical_destination_strips",
        group: StageGroup::C,
        checkpoint: "up.edit.destination",
    },
    // Group D: up.edit.tools
    StageSpec {
        id: "D1:strip_canonical_chatgpt_top_level_fields",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D2:rewrite_routed_custom_tools",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D3:rewrite_routed_tool_search",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D4:compile_plaintext_v2_agent_messages",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D5:rewrite_routed_namespace_tools",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D6:xai_web_search_and_x_search",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D7:strip_ark_kimi_and_output_include",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D8:strip_provider_web_search_fields",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D9:rewrite_muse_tool_names",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D10:strip_canonical_only_tool_fields",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D11:promote_additional_tools",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    StageSpec {
        id: "D12:normalize_responses_code_mode",
        group: StageGroup::D,
        checkpoint: "up.edit.tools",
    },
    // Group E: up.edit.compaction
    StageSpec {
        id: "E1:budget_compaction_history",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E2:build_routed_compaction_body",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E3:repair_unidentified_tool_output_items",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E4:strip_kimi_empty_assistant_messages",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E5:compile_plaintext_v2_canonical",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E6:scrub_ocx_compaction_items",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E7:sanitize_reasoning_input_content",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E8:strip_unsupported_hosted_tools",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E9:strip_invalid_item_ids",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E10:strip_item_ids_when_unstored",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    StageSpec {
        id: "E11:normalize_tool_schemas",
        group: StageGroup::E,
        checkpoint: "up.edit.compaction",
    },
    // Group F: up.edit.finalize
    StageSpec {
        id: "F1:reasoning_summary_and_verbosity_policy",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F2:strip_bracketed_model_suffix",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F3:normalize_muse_tool_choice",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F4:canonical_forward_stream_and_instructions_spread",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F5:project_hosted_search_history",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F6:normalize_opengateway_and_zai_input",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F7:validate_final_custom_tool_compat",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F8:github_copilot_context_tier",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F9:strip_internal_reasoning_enabled_and_model_caps",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F10:xai_continuation_guard",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
    StageSpec {
        id: "F11:normalize_persistent_history",
        group: StageGroup::F,
        checkpoint: "up.edit.finalize",
    },
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TierDecision {
    ForwardCaller,
    Set(String),
    Strip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EffortAction {
    Keep,
    Set(String),
    OmitEffort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReasoningWireFormat {
    #[default]
    Standard,
    GatewayObject,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageBlocked {
    pub stage: &'static str,
    pub group: StageGroup,
    pub reason: String,
}

impl fmt::Display for StageBlocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "stage {} blocked: {}", self.stage, self.reason)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipelineError {
    Envelope(EnvelopeError),
    ContinuationReplayRequired,
    OpenGatewayInputCompatibility,
    MuseToolChoiceCompatibility,
}

impl fmt::Display for PipelineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Envelope(e) => e.fmt(f),
            Self::ContinuationReplayRequired => {
                f.write_str("Continuation replay required when instructions accompany previous_response_id on xAI")
            }
            Self::OpenGatewayInputCompatibility => f.write_str(
                "OpenGateway cannot preserve this tool result; use text or valid input_image parts with a call_id.",
            ),
            Self::MuseToolChoiceCompatibility => {
                f.write_str("This tool_choice cannot be preserved for Meta Responses; use auto or none.")
            }
        }
    }
}

impl std::error::Error for PipelineError {}

impl From<EnvelopeError> for PipelineError {
    fn from(value: EnvelopeError) -> Self {
        Self::Envelope(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StageControl {
    Continue,
    Blocked(StageBlocked),
    Error(PipelineError),
}

#[derive(Debug, Clone, PartialEq)]
pub enum PipelineOutcome {
    Applied(PipelineResult),
    Blocked(StageBlocked),
    Error(PipelineError),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipelineResult {
    pub plaintext_reasoning_blanked: bool,
}

/// Pure, caller-supplied routing/provider/request configuration for the Layer-1 passthrough pipeline.
#[derive(Debug, Clone, Default)]
pub struct PipelineConfig {
    pub url: String,
    pub base_url: String,
    pub model_id: String,
    pub forward: bool,
    pub is_canonical_forward: bool,
    pub is_openai_operated: bool,
    pub is_official_openai_responses: bool,
    pub is_xai_destination: bool,
    pub is_xai_schema_target: bool,
    pub is_meta_ai_destination: bool,
    pub is_azure_responses: bool,
    pub is_opencode_go_responses: bool,
    pub is_github_copilot: bool,
    pub stateless: bool,
    pub previous_response_id_present: bool,
    pub previous_response_input_expanded: bool,
    pub replay_prefix_len: Option<usize>,
    pub anthropic_inbound: bool,
    pub chat_inbound: bool,
    pub chat_completions_input: bool,
    pub compaction_request: bool,
    pub portable_compaction: bool,
    pub supports_native_compaction_trigger: bool,
    pub routed_compaction_prompt: Option<String>,
    /// Explicit HTTP `x-openai-internal-codex-responses-lite` header (`Some(true/false)`), or `None` when absent.
    pub responses_lite: Option<bool>,
    pub project_responses_lite_hosted_search_history: bool,
    pub compaction_history_max_tokens: Option<usize>,
    pub tier_decision: Option<TierDecision>,
    pub reasoning_effort_action: Option<EffortAction>,
    pub persistent_mode_texts: Option<Vec<String>>,
    pub persistent_history_clamp: Option<String>,
    pub annotate_empty_tool_outputs: bool,
    pub requires_paired_tool_results: bool,
    pub requires_adjacent_tool_results: bool,
    pub drop_responses_reasoning_items: bool,
    pub preserve_responses_reasoning_content: bool,
    pub preserve_responses_message_metadata: bool,
    pub preserve_responses_input_item_ids: bool,
    pub no_stop_model: bool,
    pub no_penalty_model: bool,
    pub has_configured_hosted_tools: bool,
    pub catalog_supports_reasoning_summaries: Option<bool>,
    pub model_supports_reasoning_summaries: Option<bool>,
    pub model_supports_verbosity: Option<bool>,
    pub model_reasoning_summary_delivery: Option<String>,
    pub web_search_bridge_enabled: bool,
    pub supports_responses_custom_tools: Option<bool>,
    pub plaintext_v2_agent_messages: bool,
    pub supports_plaintext_v2_agent_messages: bool,
    pub ark_kimi_model: bool,
    pub supports_openai_web_search_tool_fields: Option<bool>,
    pub promote_additional_tools: bool,
    pub destination_decodes_native_compaction_blob: bool,
    pub strip_reasoning_encrypted_content: bool,
    pub strip_native_compaction_encrypted_content: bool,
    pub drop_foreign_reasoning_item_ids: bool,
    pub unsupported_hosted_tools: Vec<String>,
    pub unsupported_hosted_tools_with_client_tools: Vec<String>,
    pub model_suffix_bracket_strip: bool,
    pub codex_account_override_non_main_pool: bool,
    pub reasoning_wire_format: ReasoningWireFormat,
    pub model_cap_responses_output_encrypted_content: Option<bool>,
    pub model_cap_responses_web_search_content_types: Option<bool>,
    pub original_tool_choice: Option<JsonValue>,
}

impl PipelineConfig {
    pub fn unexpanded_miss(&self) -> bool {
        self.previous_response_id_present && !self.previous_response_input_expanded
    }

    pub fn requires_plaintext_reasoning_replay(&self) -> bool {
        self.preserve_responses_reasoning_content && self.requires_adjacent_tool_results
    }
}

#[derive(Debug, Default)]
pub struct PipelineState {
    /// Mirrors `REPLAY_HISTORICAL_ITEM` non-enumerable symbol provenance on `body.input` items.
    pub historical_provenance: Option<Vec<bool>>,
    pub plaintext_reasoning_blanked: bool,
}

pub fn run_passthrough_pipeline(doc: &mut JsonDoc, config: &PipelineConfig) -> PipelineOutcome {
    let mut state = PipelineState::default();
    for runner in [
        stages_ab::run_group_a,
        stages_ab::run_group_b,
        stages_cd::run_group_c,
        stages_cd::run_group_d,
        stages_ef::run_group_e,
        stages_ef::run_group_f,
    ] {
        match runner(doc, config, &mut state) {
            StageControl::Continue => {}
            StageControl::Blocked(b) => return PipelineOutcome::Blocked(b),
            StageControl::Error(e) => return PipelineOutcome::Error(e),
        }
    }
    PipelineOutcome::Applied(PipelineResult {
        plaintext_reasoning_blanked: state.plaintext_reasoning_blanked,
    })
}

pub(crate) fn blocked(
    stage: &'static str,
    group: StageGroup,
    reason: impl Into<String>,
) -> StageControl {
    StageControl::Blocked(StageBlocked {
        stage,
        group,
        reason: reason.into(),
    })
}

fn plain_user_text_starts_with_summary_prefix(obj: &JsonObject) -> bool {
    if obj.get("role").and_then(JsonValue::as_str) != Some("user") {
        return false;
    }
    let ty = obj.get("type").and_then(JsonValue::as_str);
    if ty.is_some() && ty != Some("message") {
        return false;
    }
    match obj.get("content") {
        Some(JsonValue::String(s)) => {
            crate::envelopes::js_starts_with_ascii(s, crate::envelopes::SUMMARY_PREFIX)
        }
        Some(JsonValue::Array(parts)) if !parts.is_empty() => {
            let mut texts = Vec::with_capacity(parts.len());
            for part in parts {
                let Some(pobj) = part.as_object() else {
                    return false;
                };
                if !matches!(
                    pobj.get("type").and_then(JsonValue::as_str),
                    Some("input_text" | "text")
                ) {
                    return false;
                }
                let Some(t) = pobj.get("text").and_then(JsonValue::as_js_str) else {
                    return false;
                };
                texts.push(t.to_string_lossy().into_owned());
            }
            texts
                .join("\n")
                .starts_with(crate::envelopes::SUMMARY_PREFIX)
        }
        _ => false,
    }
}

/// Mirrors `isCheckpoint` in `src/responses/compaction-history-framing.ts`.
pub(crate) fn has_compaction_checkpoint_in_input(doc: &JsonDoc) -> bool {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return false;
    };
    input.iter().any(|item| {
        let Some(o) = item.as_object() else {
            return false;
        };
        if plain_user_text_starts_with_summary_prefix(o) {
            return true;
        }
        o.get("type")
            .and_then(JsonValue::as_str)
            .is_some_and(crate::envelopes::is_compaction_item_type)
            && o.get("encrypted_content")
                .and_then(JsonValue::as_js_str)
                .and_then(crate::envelopes::decode_compaction_summary_js)
                .is_some_and(|s| !crate::envelopes::js_trim(&s).is_empty())
    })
}

pub(crate) fn make_input_text_part(text: impl Into<JsString>) -> JsonValue {
    let mut part = JsonObject::new();
    part.set("type", JsonValue::from("input_text"));
    part.set("text", JsonValue::String(text.into()));
    JsonValue::Object(part)
}

pub(crate) fn make_user_message(content: Vec<JsonValue>) -> JsonValue {
    let mut msg = JsonObject::new();
    msg.set("type", JsonValue::from("message"));
    msg.set("role", JsonValue::from("user"));
    msg.set("content", JsonValue::Array(content));
    JsonValue::Object(msg)
}

pub(crate) fn make_assistant_output_text_message(text: impl Into<JsString>) -> JsonValue {
    let mut part = JsonObject::new();
    part.set("type", JsonValue::from("output_text"));
    part.set("text", JsonValue::String(text.into()));
    let mut msg = JsonObject::new();
    msg.set("type", JsonValue::from("message"));
    msg.set("role", JsonValue::from("assistant"));
    msg.set("content", JsonValue::Array(vec![JsonValue::Object(part)]));
    JsonValue::Object(msg)
}

/// Pure-Rust SHA-256 (FIPS 180-4) returning lowercase 64-char hex digest.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for word in h {
        for shift in (0..8).rev() {
            out.push(HEX[((word >> (shift * 4)) & 0xF) as usize] as char);
        }
    }
    out
}

/// Minimal URL parser returning `(scheme_lower, host_lower, port, path, has_extra)` for exact host/path checks.
pub(crate) fn parse_http_url_parts(
    raw: &str,
) -> Option<(String, String, Option<String>, String, bool)> {
    let (scheme, after_scheme) = raw.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    // WHATWG URL treats a trailing empty `?` or `#` as empty search/hash.
    let (before_hash, hash_part) = match after_scheme.split_once('#') {
        Some((b, h)) => (b, Some(h)),
        None => (after_scheme, None),
    };
    let (before_qh, query_part) = match before_hash.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (before_hash, None),
    };
    let has_nonempty_query_or_hash =
        query_part.is_some_and(|q| !q.is_empty()) || hash_part.is_some_and(|h| !h.is_empty());
    let (authority, path) = match before_qh.find('/') {
        Some(idx) => (&before_qh[..idx], &before_qh[idx..]),
        None => (before_qh, "/"),
    };
    let has_userinfo = authority
        .split_once('@')
        .is_some_and(|(user, _)| !user.is_empty());
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let (host, port) = if let Some(rest) = host_port.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &host_port[..=end + 1];
        let port = rest[end + 1..].strip_prefix(':').map(str::to_owned);
        (host, port)
    } else if let Some((h, p)) = host_port.rsplit_once(':') {
        (h, Some(p.to_owned()))
    } else {
        (host_port, None)
    };
    if host.is_empty() {
        return None;
    }
    let normalized_port = port.filter(|p| {
        !(p.is_empty()
            || (scheme_lower == "http" && p == "80")
            || (scheme_lower == "https" && p == "443"))
    });
    Some((
        scheme_lower,
        host.to_ascii_lowercase(),
        normalized_port,
        path.to_owned(),
        has_userinfo || has_nonempty_query_or_hash,
    ))
}

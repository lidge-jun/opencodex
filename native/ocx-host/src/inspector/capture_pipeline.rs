//! Turn construction pipeline matching `src/session-inspector/capture-pipeline.ts`.

use std::collections::BTreeMap;

use serde_json::Value;

use super::analyzer::{TreeCandidate, compute_cache_cutoff, place_turn_in_tree};
use super::parser::ParsedPromptPayload;
use super::retained_size::serialize_bounded_raw_body;
use super::{CapturedTurn, CapturedTurnUsage, StoredSession};

#[derive(Debug, Clone)]
pub struct CaptureTurnBytesInput<'a> {
    pub request_id: &'a str,
    pub conversation_id: Option<&'a str>,
    pub provider: &'a str,
    pub model: &'a str,
    pub client: Option<&'a str>,
    pub inbound_protocol: Option<&'a str>,
    pub wire_format_hint: Option<&'a str>,
    pub payload_source: &'a str,
    pub endpoint_path: Option<&'a str>,
    pub headers: Option<&'a BTreeMap<String, String>>,
    pub body: &'a [u8],
    pub now_ms: i64,
}

#[derive(Debug, Clone)]
pub struct FinalizeTurnInput {
    pub request_id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub client: Option<String>,
    pub status: u16,
    pub duration_ms: u64,
    pub first_output_ms: Option<u64>,
    pub usage: Option<CapturedTurnUsage>,
    pub now_ms: i64,
}

pub(crate) fn build_captured_turn(
    input: &CaptureTurnBytesInput<'_>,
    parsed: ParsedPromptPayload,
    parsed_val: &Value,
    target_draft: &StoredSession,
    replace_idx: Option<usize>,
    redact_secrets: bool,
) -> CapturedTurn {
    let prior = match replace_idx {
        Some(idx) => &target_draft.turns[..idx],
        None => &target_draft.turns[..],
    };
    let cand = TreeCandidate {
        blocks: &parsed.blocks,
        settings_snapshot: &parsed.settings_snapshot,
        settings_fingerprint: &parsed.settings_fingerprint,
        continuation: None,
        replay_parent_turn_id: None,
    };
    let (tree, divergence) = place_turn_in_tree(prior, &cand);
    let turn_number = match replace_idx {
        Some(idx) => target_draft.turns[idx].turn_number,
        None => target_draft.turns.last().map_or(1, |t| t.turn_number + 1),
    };
    let timestamp = replace_idx.map_or(input.now_ms, |idx| target_draft.turns[idx].timestamp);
    let (raw_body_json, raw_body_truncated) =
        serialize_bounded_raw_body(parsed_val, redact_secrets);

    CapturedTurn {
        id: input.request_id.to_owned(),
        turn_number,
        timestamp,
        completed_at: None,
        in_flight: true,
        status: None,
        duration_ms: None,
        first_output_ms: None,
        provider: input.provider.to_owned(),
        model: input.model.to_owned(),
        wire_model: parsed.wire_model,
        wire_provider: None,
        client: input.client.map(str::to_owned),
        inbound_protocol: input.inbound_protocol.map(str::to_owned),
        wire_format: parsed.wire_format,
        payload_source: input.payload_source.to_owned(),
        endpoint_path: input.endpoint_path.map(str::to_owned),
        upstream_response_id: None,
        replay_parent_turn_id: None,
        continuation: None,
        usage: None,
        request_metadata: parsed.request_metadata,
        settings_snapshot: parsed.settings_snapshot,
        settings_fingerprint: parsed.settings_fingerprint,
        cache_cutoff: compute_cache_cutoff(
            &parsed.blocks,
            parsed.total_estimated_tokens,
            None,
            parsed.automatic_cache_control,
            parsed.breakpoint_block_indices,
        ),
        blocks: parsed.blocks,
        response_blocks: None,
        response_capture_omitted: None,
        total_estimated_tokens: parsed.total_estimated_tokens,
        divergence,
        tree,
        raw_body_json,
        raw_body_truncated: raw_body_truncated.then_some(true),
    }
}

pub(crate) fn apply_finalize_turn(draft: &mut StoredSession, input: FinalizeTurnInput) -> bool {
    let Some(turn) = draft.turns.iter_mut().find(|t| t.id == input.request_id) else {
        return false;
    };
    turn.in_flight = false;
    turn.completed_at = Some(input.now_ms);
    turn.status = Some(input.status);
    turn.duration_ms = Some(input.duration_ms);
    if input.first_output_ms.is_some() {
        turn.first_output_ms = input.first_output_ms;
    }
    if let Some(provider) = input.provider
        && provider != turn.provider
    {
        turn.wire_provider = Some(turn.provider.clone());
        turn.provider = provider;
    }
    if let Some(model) = input.model {
        turn.model = model;
    }
    if let Some(client) = input.client {
        turn.client = Some(client.clone());
        if draft.client.is_none() {
            draft.client = Some(client);
        }
    }
    if let Some(usage) = input.usage {
        turn.usage = Some(usage);
        turn.cache_cutoff = compute_cache_cutoff(
            &turn.blocks,
            turn.total_estimated_tokens,
            turn.usage.as_ref(),
            turn.cache_cutoff.automatic_cache_control.clone(),
            turn.cache_cutoff.breakpoint_block_indices.clone(),
        );
    }
    draft.last_activity_at = input.now_ms;
    true
}

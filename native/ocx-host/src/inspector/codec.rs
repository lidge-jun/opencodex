//! Session Inspector V1/V2 codec, turn repair, and session/turn summaries.

use std::collections::{BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::analyzer::{TreeCandidate, compute_cache_cutoff, place_turn_in_tree};
use super::memory_budget::MAX_SESSION_BYTES;
use super::retained_size::expanded_retained_bytes;
use super::{
    CapturedTurn, CapturedTurnSummary, PrefixDivergenceStatus, PromptBlock, PromptBlockKind,
    PromptSectionHeading, PromptToolDefinition, SessionSummary, StoredSession, WireFormat,
};

pub const ACTIVE_WINDOW_MS: i64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHeading {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    level: u8,
    title: String,
    char_offset: usize,
    estimated_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    xml_tag_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    depth: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeduplicatedBlockBlob {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<PromptToolDefinition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    raw_data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    headings: Option<Vec<PersistedHeading>>,
}

/// Deduplicate repeated block payloads across turns into V2 persisted JSON format.
pub fn serialize_session_v2(session: &StoredSession) -> Value {
    let mut blobs: Map<String, Value> = Map::new();
    let mut text_only_keys: HashMap<String, String> = HashMap::new();
    let mut json_keys: HashMap<String, String> = HashMap::new();
    let mut next_blob_id = 0usize;

    let mut alloc_blob = |blob: DeduplicatedBlockBlob| -> String {
        let key = format!("b{next_blob_id}");
        next_blob_id += 1;
        let val = serde_json::to_value(blob).unwrap_or(Value::Null);
        blobs.insert(key.clone(), val);
        key
    };

    let mut compact_block = |block: &PromptBlock| -> Value {
        let mut obj = match serde_json::to_value(block) {
            Ok(Value::Object(map)) => map,
            _ => return Value::Null,
        };
        obj.remove("text");
        obj.remove("tools");
        obj.remove("rawData");
        obj.remove("headings");

        let has_headings = block.headings.as_ref().is_some_and(|h| !h.is_empty());
        if block.text.is_none()
            && block.tools.is_none()
            && block.raw_data.is_none()
            && !has_headings
        {
            return Value::Object(obj);
        }

        let blob_key = if let Some(ref text) = block.text
            && block.tools.is_none()
            && block.raw_data.is_none()
            && !has_headings
        {
            if let Some(existing) = text_only_keys.get(text) {
                existing.clone()
            } else {
                let k = alloc_blob(DeduplicatedBlockBlob {
                    text: Some(text.clone()),
                    tools: None,
                    raw_data: None,
                    headings: None,
                });
                text_only_keys.insert(text.clone(), k.clone());
                k
            }
        } else {
            let norm_headings = block.headings.as_ref().filter(|h| !h.is_empty()).map(|hs| {
                hs.iter()
                    .enumerate()
                    .map(|(idx, h)| PersistedHeading {
                        id: if h.id == format!("{}-h-{idx}", block.id) {
                            None
                        } else {
                            Some(h.id.clone())
                        },
                        level: h.level,
                        title: h.title.clone(),
                        char_offset: h.char_offset,
                        estimated_tokens: h.estimated_tokens,
                        xml_tag_name: h.xml_tag_name.clone(),
                        depth: h.depth,
                    })
                    .collect()
            });
            let blob = DeduplicatedBlockBlob {
                text: block.text.clone(),
                tools: block.tools.clone(),
                raw_data: block.raw_data.clone(),
                headings: norm_headings,
            };
            let json_key = serde_json::to_string(&blob).unwrap_or_default();
            if let Some(existing) = json_keys.get(&json_key) {
                existing.clone()
            } else {
                let k = alloc_blob(blob);
                json_keys.insert(json_key, k.clone());
                k
            }
        };

        obj.insert("blobKey".to_owned(), Value::String(blob_key));
        Value::Object(obj)
    };

    let compact_turns: Vec<Value> = session
        .turns
        .iter()
        .map(|turn| {
            let mut map = match serde_json::to_value(turn) {
                Ok(Value::Object(m)) => m,
                _ => return Value::Null,
            };
            let blocks: Vec<Value> = turn.blocks.iter().map(&mut compact_block).collect();
            map.insert("blocks".to_owned(), Value::Array(blocks));
            if let Some(ref resp) = turn.response_blocks {
                let rb: Vec<Value> = resp.iter().map(&mut compact_block).collect();
                map.insert("responseBlocks".to_owned(), Value::Array(rb));
            }
            Value::Object(map)
        })
        .collect();

    let mut sess_map = match serde_json::to_value(session) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    sess_map.insert("turns".to_owned(), Value::Array(compact_turns));
    json!({
        "format": 2,
        "session": Value::Object(sess_map),
        "blobs": Value::Object(blobs),
    })
}

fn hydrate_block_bounded(
    raw: &Value,
    blobs: &Map<String, Value>,
    hydrated_bytes: &mut usize,
    max_hydrated_bytes: usize,
) -> Option<PromptBlock> {
    let mut obj = raw.as_object()?.clone();
    let blob_key = obj
        .remove("blobKey")
        .and_then(|v| v.as_str().map(str::to_owned));
    let block_id = obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("blk-0")
        .to_owned();
    if let Some(key) = blob_key
        && let Some(blob_val) = blobs.get(&key)
    {
        let remaining = max_hydrated_bytes.saturating_sub(*hydrated_bytes);
        let blob_bytes = expanded_retained_bytes(blob_val, remaining);
        if blob_bytes > remaining {
            return None;
        }
        *hydrated_bytes = hydrated_bytes.saturating_add(blob_bytes);
        if let Ok(blob) = serde_json::from_value::<DeduplicatedBlockBlob>(blob_val.clone()) {
            if let Some(text) = blob.text {
                obj.insert("text".to_owned(), Value::String(text));
            }
            if let Some(tools) = blob.tools
                && let Ok(v) = serde_json::to_value(tools)
            {
                obj.insert("tools".to_owned(), v);
            }
            if let Some(raw_data) = blob.raw_data {
                obj.insert("rawData".to_owned(), raw_data);
            }
            if let Some(headings) = blob.headings
                && !headings.is_empty()
            {
                let hydrated: Vec<PromptSectionHeading> = headings
                    .into_iter()
                    .enumerate()
                    .map(|(idx, h)| PromptSectionHeading {
                        id: h.id.unwrap_or_else(|| format!("{block_id}-h-{idx}")),
                        level: h.level,
                        title: h.title,
                        char_offset: h.char_offset,
                        estimated_tokens: h.estimated_tokens,
                        xml_tag_name: h.xml_tag_name,
                        depth: h.depth,
                    })
                    .collect();
                if let Ok(v) = serde_json::to_value(hydrated) {
                    obj.insert("headings".to_owned(), v);
                }
            }
        }
    }
    serde_json::from_value(Value::Object(obj)).ok()
}

/// Deserialize either V2 (`{ format: 2, session, blobs }`) or legacy V1 `.json` session records.
pub fn deserialize_session(parsed: &Value, on_load: bool) -> Option<StoredSession> {
    deserialize_session_bounded(parsed, on_load, MAX_SESSION_BYTES)
}

/// Deserialize V1 or V2 session records while enforcing a cumulative hydration byte ceiling
/// to prevent V2 blob-amplification DoS.
pub fn deserialize_session_bounded(
    parsed: &Value,
    on_load: bool,
    max_hydrated_bytes: usize,
) -> Option<StoredSession> {
    let rec = parsed.as_object()?;
    if rec.get("format").and_then(Value::as_u64) == Some(2)
        && let Some(sess_obj) = rec.get("session").and_then(Value::as_object)
        && let Some(blobs) = rec.get("blobs").and_then(Value::as_object)
    {
        let mut hydrated_bytes = 0usize;
        let mut hydrated_sess = sess_obj.clone();
        let raw_turns = sess_obj.get("turns")?.as_array()?;
        let mut hydrated_turns = Vec::with_capacity(raw_turns.len());
        for t in raw_turns {
            let mut t_obj = t.as_object()?.clone();
            if on_load {
                t_obj.insert("inFlight".to_owned(), Value::Bool(false));
            }
            if let Some(raw_blocks) = t_obj.get("blocks").and_then(Value::as_array) {
                let mut blocks = Vec::with_capacity(raw_blocks.len());
                for b in raw_blocks {
                    let hydrated =
                        hydrate_block_bounded(b, blobs, &mut hydrated_bytes, max_hydrated_bytes)?;
                    blocks.push(serde_json::to_value(hydrated).ok()?);
                }
                t_obj.insert("blocks".to_owned(), Value::Array(blocks));
            }
            if let Some(raw_resp) = t_obj.get("responseBlocks").and_then(Value::as_array) {
                let mut rb = Vec::with_capacity(raw_resp.len());
                for b in raw_resp {
                    let hydrated =
                        hydrate_block_bounded(b, blobs, &mut hydrated_bytes, max_hydrated_bytes)?;
                    rb.push(serde_json::to_value(hydrated).ok()?);
                }
                t_obj.insert("responseBlocks".to_owned(), Value::Array(rb));
            }
            hydrated_turns.push(Value::Object(t_obj));
        }
        hydrated_sess.insert("turns".to_owned(), Value::Array(hydrated_turns));
        return serde_json::from_value(Value::Object(hydrated_sess)).ok();
    }

    let mut legacy: StoredSession = serde_json::from_value(parsed.clone()).ok()?;
    if on_load {
        for turn in &mut legacy.turns {
            turn.in_flight = false;
        }
    }
    Some(legacy)
}

pub fn repair_turn_numbers_and_tree(turns: &mut [CapturedTurn]) -> bool {
    if turns.is_empty() {
        return false;
    }
    let mut numbers_changed = false;
    for i in 1..turns.len() {
        if turns[i].turn_number <= turns[i - 1].turn_number {
            numbers_changed = true;
            break;
        }
    }
    if numbers_changed {
        let start_num = if turns[0].turn_number > 0 && turns[0].turn_number < 10_000 {
            turns[0].turn_number
        } else {
            1
        };
        let all_stuck =
            turns.len() > 1 && turns[0].turn_number == turns[turns.len() - 1].turn_number;
        let base = if all_stuck { 1 } else { start_num };
        for (i, turn) in turns.iter_mut().enumerate() {
            turn.turn_number = base + i;
        }
    }

    let mut tree_changed = false;
    for i in 0..turns.len() {
        let (prior, rest) = turns.split_at_mut(i);
        let turn = &mut rest[0];
        let cand = TreeCandidate {
            blocks: &turn.blocks,
            settings_snapshot: &turn.settings_snapshot,
            settings_fingerprint: &turn.settings_fingerprint,
            continuation: turn.continuation.as_ref(),
            replay_parent_turn_id: turn.replay_parent_turn_id.as_deref(),
        };
        let (tree, divergence) = place_turn_in_tree(prior, &cand);
        if turn.tree != tree
            || turn.divergence.status != divergence.status
            || turn.divergence.reason != divergence.reason
        {
            tree_changed = true;
        }
        turn.tree = tree;
        turn.divergence = divergence;
        let breakpoints: Vec<usize> = turn
            .blocks
            .iter()
            .filter(|b| b.cache_control.is_some())
            .map(|b| b.index)
            .collect();
        turn.cache_cutoff = compute_cache_cutoff(
            &turn.blocks,
            turn.total_estimated_tokens,
            turn.usage.as_ref(),
            turn.cache_cutoff.automatic_cache_control.clone(),
            breakpoints,
        );
    }
    numbers_changed || tree_changed
}

pub fn derive_session_title(turns: &[CapturedTurn], session_id: &str) -> String {
    for turn in turns {
        if let Some(first_user) = turn.blocks.iter().find(|b| {
            b.kind == PromptBlockKind::User
                && b.text.as_deref().is_some_and(|t| !t.trim().is_empty())
        }) && !first_user.preview.is_empty()
        {
            return first_user.preview.chars().take(96).collect();
        }
    }
    let short_id: String = session_id.chars().take(8).collect();
    if let Some(latest) = turns.last() {
        format!("{} · {short_id}", latest.model)
    } else {
        format!("Session {short_id}")
    }
}

pub fn sync_session_metadata(session: &mut StoredSession, update_last_activity: bool) {
    repair_turn_numbers_and_tree(&mut session.turns);
    session.title = derive_session_title(&session.turns, &session.id);
    if let Some(first) = session.turns.first() {
        session.started_at = first.timestamp;
    }
    if update_last_activity && let Some(last) = session.turns.last() {
        session.last_activity_at = last.timestamp;
    }
}

pub fn is_session_active(session: &StoredSession, now_ms: i64) -> bool {
    session.turns.iter().any(|t| t.in_flight)
        || now_ms.saturating_sub(session.last_activity_at) <= ACTIVE_WINDOW_MS
}

pub fn summarize_turn(turn: &CapturedTurn) -> CapturedTurnSummary {
    let cached_tokens = turn
        .usage
        .as_ref()
        .and_then(|u| u.cache_read_input_tokens.or(u.cached_input_tokens));
    let last_user_preview = turn
        .blocks
        .iter()
        .rev()
        .find(|b| b.kind == PromptBlockKind::User && !b.preview.is_empty())
        .map(|b| b.preview.clone());
    let resp_blocks = turn.response_blocks.as_deref().unwrap_or(&[]);
    let resp_tool_count = resp_blocks
        .iter()
        .filter(|b| b.kind == PromptBlockKind::ToolCall)
        .count();
    let response_preview = resp_blocks
        .iter()
        .find(|b| b.kind == PromptBlockKind::Assistant && !b.preview.is_empty())
        .or_else(|| resp_blocks.iter().find(|b| !b.preview.is_empty()))
        .map(|b| b.preview.clone());
    CapturedTurnSummary {
        id: turn.id.clone(),
        turn_number: turn.turn_number,
        timestamp: turn.timestamp,
        completed_at: turn.completed_at,
        in_flight: turn.in_flight,
        status: turn.status,
        duration_ms: turn.duration_ms,
        provider: turn.provider.clone(),
        model: turn.model.clone(),
        wire_format: turn.wire_format,
        block_count: turn.blocks.len(),
        total_estimated_tokens: turn.total_estimated_tokens,
        input_tokens: turn.usage.as_ref().and_then(|u| u.input_tokens),
        output_tokens: turn.usage.as_ref().and_then(|u| u.output_tokens),
        cached_tokens,
        cache_write_tokens: turn
            .usage
            .as_ref()
            .and_then(|u| u.cache_creation_input_tokens),
        cache_hit_rate: turn.cache_cutoff.hit_rate,
        breakpoint_count: turn.cache_cutoff.breakpoint_block_indices.len(),
        automatic_cache: turn.cache_cutoff.automatic_cache_control.is_some(),
        divergence: turn.divergence.clone(),
        tree: turn.tree.clone(),
        last_user_preview,
        response_preview,
        response_tool_count: (resp_tool_count > 0).then_some(resp_tool_count),
    }
}

pub fn summarize_session(session: &StoredSession, now_ms: i64) -> SessionSummary {
    let mut providers = BTreeSet::new();
    let mut models = BTreeSet::new();
    let mut wire_formats: Vec<WireFormat> = Vec::new();
    let mut branches = BTreeSet::new();
    let mut in_flight_count = 0usize;
    let mut cache_break_count = 0usize;
    let mut total_input_tokens = 0u64;
    let mut total_cache_read_tokens = 0u64;
    let mut total_cache_write_tokens = 0u64;
    let mut cache_rate_denom = 0u64;
    let mut latest_input_tokens = None;

    for turn in &session.turns {
        if !turn.provider.is_empty() {
            providers.insert(turn.provider.clone());
        }
        if !turn.model.is_empty() {
            models.insert(turn.model.clone());
        }
        if !wire_formats.contains(&turn.wire_format) {
            wire_formats.push(turn.wire_format);
        }
        branches.insert(turn.tree.branch_id.clone());
        if turn.in_flight {
            in_flight_count += 1;
        }
        if turn.divergence.status == PrefixDivergenceStatus::Diverged {
            cache_break_count += 1;
        }
        if let Some(usage) = &turn.usage {
            let cached = usage.cache_read_input_tokens.or(usage.cached_input_tokens);
            if let Some(inp) = usage.input_tokens.filter(|&v| v > 0) {
                total_input_tokens = total_input_tokens.saturating_add(inp);
                latest_input_tokens = Some(inp);
                if let Some(c) = cached {
                    total_cache_read_tokens = total_cache_read_tokens.saturating_add(c);
                    cache_rate_denom = cache_rate_denom.saturating_add(inp);
                }
            } else if let Some(c) = cached.filter(|&v| v > 0) {
                total_cache_read_tokens = total_cache_read_tokens.saturating_add(c);
            }
            if let Some(w) = usage.cache_creation_input_tokens.filter(|&v| v > 0) {
                total_cache_write_tokens = total_cache_write_tokens.saturating_add(w);
            }
        }
    }

    SessionSummary {
        id: session.id.clone(),
        title: session.title.clone(),
        client: session.client.clone(),
        providers: providers.into_iter().collect(),
        models: models.into_iter().collect(),
        wire_formats,
        started_at: session.started_at,
        last_activity_at: session.last_activity_at,
        active: is_session_active(session, now_ms),
        in_flight_count,
        turn_count: session.turns.len(),
        branch_count: branches.len().max(1),
        cache_break_count,
        latest_input_tokens,
        total_input_tokens,
        total_cache_read_tokens,
        total_cache_write_tokens,
        avg_cache_hit_rate: (cache_rate_denom > 0)
            .then(|| (total_cache_read_tokens as f64 / cache_rate_denom as f64).min(1.0)),
        conversation_id: session.conversation_id.clone(),
        parent_session_id: session.parent_session_id.clone(),
        subagent_thread_id: session.subagent_thread_id.clone(),
        is_subagent: session.subagent_thread_id.as_ref().map(|_| true),
    }
}

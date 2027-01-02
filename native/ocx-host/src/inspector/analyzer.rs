//! Prefix divergence comparison, token-calibrated cache cutoff estimation, and turn tree placement.

use std::collections::BTreeSet;

use serde_json::Value;

use super::parser::canonical_json;
use super::{
    BranchReason, CacheBreakpointInfo, CacheCutoffEstimate, CapturedTurn, CapturedTurnUsage,
    PrefixDivergence, PrefixDivergenceReason, PrefixDivergenceStatus, PromptBlock, PromptBlockKind,
    PromptBlockSection, SettingsDiffEntry, TurnContinuationMetadata, TurnTreePosition,
};

fn compare_settings(
    prev: &serde_json::Map<String, Value>,
    next: &serde_json::Map<String, Value>,
) -> Vec<SettingsDiffEntry> {
    let mut keys = BTreeSet::new();
    for k in prev.keys() {
        keys.insert(k.as_str());
    }
    for k in next.keys() {
        keys.insert(k.as_str());
    }
    let mut diffs = Vec::new();
    for field in keys {
        let before = prev.get(field);
        let after = next.get(field);
        let b_canon = before.map(canonical_json);
        let a_canon = after.map(canonical_json);
        if b_canon != a_canon {
            diffs.push(SettingsDiffEntry {
                field: field.to_owned(),
                before: before.cloned(),
                after: after.cloned(),
            });
        }
    }
    diffs
}

fn find_first_changed_tool_name(prev: &PromptBlock, next: &PromptBlock) -> Option<String> {
    let left = prev.tools.as_deref().unwrap_or(&[]);
    let right = next.tools.as_deref().unwrap_or(&[]);
    let min_len = left.len().min(right.len());
    for i in 0..min_len {
        if left[i].content_hash != right[i].content_hash || left[i].name != right[i].name {
            return Some(if !right[i].name.is_empty() {
                right[i].name.clone()
            } else {
                left[i].name.clone()
            });
        }
    }
    if right.len() > left.len() {
        return right.get(min_len).map(|t| t.name.clone());
    }
    if left.len() > right.len() {
        return left.get(min_len).map(|t| t.name.clone());
    }
    None
}

fn snippet(block: Option<&PromptBlock>) -> Option<String> {
    let block = block?;
    if block.kind == PromptBlockKind::ToolDefinitions {
        return Some(format!("{}: {}", block.label, block.preview));
    }
    if !block.preview.is_empty() {
        return Some(block.preview.clone());
    }
    block
        .text
        .as_deref()
        .map(|t| t.chars().take(120).collect::<String>())
}

fn first_changed_line_snippets(
    prev: Option<&PromptBlock>,
    next: Option<&PromptBlock>,
) -> (Option<String>, Option<String>) {
    if let (Some(p), Some(n)) = (prev, next)
        && let (Some(pt), Some(nt)) = (p.text.as_deref(), n.text.as_deref())
        && pt != nt
    {
        let left_lines: Vec<&str> = pt.lines().collect();
        let right_lines: Vec<&str> = nt.lines().collect();
        let max_len = left_lines.len().max(right_lines.len());
        for i in 0..max_len {
            let l = left_lines.get(i).map(|s| s.trim());
            let r = right_lines.get(i).map(|s| s.trim());
            if l != r {
                return (
                    l.filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(140).collect()),
                    r.filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(140).collect()),
                );
            }
        }
    }
    (snippet(prev), snippet(next))
}

/// Compare two prompt blocks for prefix equivalence (ignoring moving `cache_control` markers).
pub fn blocks_match_for_prefix(left: &PromptBlock, right: &PromptBlock) -> bool {
    if left.section != right.section {
        return false;
    }
    if left.volatile_header == Some(true) && right.volatile_header == Some(true) {
        return true;
    }
    if left.content_hash == right.content_hash {
        return true;
    }
    if left.inherited_from_thread == Some(true) || right.inherited_from_thread == Some(true) {
        if left.kind != right.kind {
            return false;
        }
        if left.tool_name != right.tool_name || left.tool_call_id != right.tool_call_id {
            return false;
        }
        if left.kind == PromptBlockKind::ToolDefinitions {
            return false;
        }
        let lt = left.text.as_deref().unwrap_or("").trim();
        let rt = right.text.as_deref().unwrap_or("").trim();
        return !lt.is_empty() && lt == rt;
    }
    false
}

fn message_prefix_overlap(parent_blocks: &[PromptBlock], current_blocks: &[PromptBlock]) -> f64 {
    let left_msgs: Vec<&PromptBlock> = parent_blocks
        .iter()
        .filter(|b| b.section == PromptBlockSection::Messages)
        .collect();
    let right_msgs: Vec<&PromptBlock> = current_blocks
        .iter()
        .filter(|b| b.section == PromptBlockSection::Messages)
        .collect();
    if left_msgs.is_empty() {
        return 1.0;
    }
    let min_len = left_msgs.len().min(right_msgs.len());
    let mut shared = 0;
    while shared < min_len && blocks_match_for_prefix(left_msgs[shared], right_msgs[shared]) {
        shared += 1;
    }
    shared as f64 / left_msgs.len() as f64
}

pub struct DivergenceTurnView<'a> {
    pub id: &'a str,
    pub turn_number: usize,
    pub blocks: &'a [PromptBlock],
    pub settings_snapshot: &'a serde_json::Map<String, Value>,
    pub settings_fingerprint: &'a str,
}

impl<'a> From<&'a CapturedTurn> for DivergenceTurnView<'a> {
    fn from(turn: &'a CapturedTurn) -> Self {
        Self {
            id: &turn.id,
            turn_number: turn.turn_number,
            blocks: &turn.blocks,
            settings_snapshot: &turn.settings_snapshot,
            settings_fingerprint: &turn.settings_fingerprint,
        }
    }
}

fn base_divergence(
    status: PrefixDivergenceStatus,
    parent: Option<&DivergenceTurnView<'_>>,
    shared: usize,
    parent_total: usize,
    overlap_ratio: f64,
) -> PrefixDivergence {
    PrefixDivergence {
        status,
        parent_turn_id: parent.map(|p| p.id.to_owned()),
        parent_turn_number: parent.map(|p| p.turn_number),
        first_divergent_block_index: None,
        first_divergent_section: None,
        first_divergent_label: None,
        first_divergent_tool_name: None,
        reason: None,
        settings_changed: None,
        settings_diff: None,
        before_preview: None,
        after_preview: None,
        shared_prefix_blocks: shared,
        parent_total_blocks: parent_total,
        overlap_ratio,
    }
}

pub fn compute_prefix_divergence(
    parent: Option<DivergenceTurnView<'_>>,
    current_blocks: &[PromptBlock],
    current_settings: &serde_json::Map<String, Value>,
    current_fingerprint: &str,
) -> PrefixDivergence {
    let Some(parent) = parent else {
        return base_divergence(PrefixDivergenceStatus::First, None, 0, 0, 1.0);
    };

    let left = parent.blocks;
    let right = current_blocks;
    let min_len = left.len().min(right.len());
    let mut shared = 0;
    while shared < min_len && blocks_match_for_prefix(&left[shared], &right[shared]) {
        shared += 1;
    }

    let parent_total = left.len();
    let overlap_ratio = if parent_total == 0 {
        1.0
    } else {
        shared as f64 / parent_total as f64
    };
    let settings_diff = if parent.settings_fingerprint != current_fingerprint {
        compare_settings(parent.settings_snapshot, current_settings)
    } else {
        Vec::new()
    };
    let settings_changed = !settings_diff.is_empty();

    if shared == parent_total {
        if right.len() == parent_total {
            if settings_changed {
                let mut div = base_divergence(
                    PrefixDivergenceStatus::Diverged,
                    Some(&parent),
                    shared,
                    parent_total,
                    overlap_ratio,
                );
                div.first_divergent_block_index = Some(0);
                div.first_divergent_section = right.first().map(|b| b.section);
                div.first_divergent_label = right.first().map(|b| b.label.clone());
                div.reason = Some(PrefixDivergenceReason::SettingsChanged);
                div.settings_changed = Some(true);
                div.settings_diff = Some(settings_diff);
                return div;
            }
            return base_divergence(
                PrefixDivergenceStatus::Equal,
                Some(&parent),
                shared,
                parent_total,
                1.0,
            );
        }

        let first_added = &right[parent_total];
        if first_added.section == PromptBlockSection::Messages && !settings_changed {
            return base_divergence(
                PrefixDivergenceStatus::AppendOnly,
                Some(&parent),
                shared,
                parent_total,
                1.0,
            );
        }
        let reason = if settings_changed {
            PrefixDivergenceReason::SettingsChanged
        } else if first_added.section == PromptBlockSection::Tools {
            PrefixDivergenceReason::ToolsChanged
        } else {
            PrefixDivergenceReason::SystemChanged
        };
        let mut div = base_divergence(
            PrefixDivergenceStatus::Diverged,
            Some(&parent),
            shared,
            parent_total,
            overlap_ratio,
        );
        div.first_divergent_block_index = Some(parent_total);
        div.first_divergent_section = Some(first_added.section);
        div.first_divergent_label = Some(first_added.label.clone());
        div.reason = Some(reason);
        div.settings_changed = settings_changed.then_some(true);
        div.settings_diff = settings_changed.then_some(settings_diff);
        div.after_preview = snippet(Some(first_added));
        return div;
    }

    let prev_block = left.get(shared);
    let next_block = right.get(shared);
    let compact_cutoff = ((parent_total as f64) * 0.65).floor() as usize;

    let reason = if next_block.is_none() {
        if right.len() < compact_cutoff {
            PrefixDivergenceReason::Compacted
        } else {
            PrefixDivergenceReason::MessageRemoved
        }
    } else if next_block.is_some_and(|b| b.section == PromptBlockSection::Tools)
        || prev_block.is_some_and(|b| b.section == PromptBlockSection::Tools)
    {
        PrefixDivergenceReason::ToolsChanged
    } else if next_block.is_some_and(|b| {
        matches!(
            b.section,
            PromptBlockSection::System | PromptBlockSection::Instructions
        )
    }) || prev_block.is_some_and(|b| {
        matches!(
            b.section,
            PromptBlockSection::System | PromptBlockSection::Instructions
        )
    }) {
        PrefixDivergenceReason::SystemChanged
    } else if right.len() < compact_cutoff {
        PrefixDivergenceReason::Compacted
    } else {
        PrefixDivergenceReason::MessageEdited
    };

    let first_divergent_tool_name = match (prev_block, next_block) {
        (Some(p), Some(n))
            if p.kind == PromptBlockKind::ToolDefinitions
                && n.kind == PromptBlockKind::ToolDefinitions =>
        {
            find_first_changed_tool_name(p, n)
        }
        _ => None,
    };

    let (before_preview, after_preview) = first_changed_line_snippets(prev_block, next_block);
    PrefixDivergence {
        status: PrefixDivergenceStatus::Diverged,
        parent_turn_id: Some(parent.id.to_owned()),
        parent_turn_number: Some(parent.turn_number),
        first_divergent_block_index: Some(shared.min(right.len().saturating_sub(1))),
        first_divergent_section: next_block.or(prev_block).map(|b| b.section),
        first_divergent_label: next_block.or(prev_block).map(|b| b.label.clone()),
        first_divergent_tool_name,
        reason: Some(reason),
        settings_changed: settings_changed.then_some(true),
        settings_diff: settings_changed.then_some(settings_diff),
        before_preview,
        after_preview,
        shared_prefix_blocks: shared,
        parent_total_blocks: parent_total,
        overlap_ratio,
    }
}

pub fn compute_cache_cutoff(
    blocks: &[PromptBlock],
    total_estimated_tokens: u64,
    usage: Option<&CapturedTurnUsage>,
    automatic_cache_control: Option<CacheBreakpointInfo>,
    breakpoint_block_indices: Vec<usize>,
) -> CacheCutoffEstimate {
    let cached_tokens = usage
        .and_then(|u| u.cache_read_input_tokens.or(u.cached_input_tokens))
        .unwrap_or(0);
    let cache_write_tokens = usage.and_then(|u| u.cache_creation_input_tokens);
    let total_input_tokens = usage.and_then(|u| u.input_tokens);
    let hit_rate = total_input_tokens
        .filter(|&t| t > 0)
        .map(|t| (cached_tokens as f64 / t as f64).clamp(0.0, 1.0));

    let mut estimate = CacheCutoffEstimate {
        cached_tokens,
        cache_write_tokens,
        total_input_tokens,
        hit_rate,
        estimated_cutoff_block_index: None,
        estimated_cutoff_percent_in_block: None,
        confidence: if cached_tokens > 0 {
            "reported".to_owned()
        } else {
            "none".to_owned()
        },
        automatic_cache_control,
        breakpoint_block_indices,
    };

    if cached_tokens == 0 || blocks.is_empty() || total_estimated_tokens == 0 {
        return estimate;
    }

    let raw_scale = total_input_tokens
        .filter(|&t| t > 0)
        .map_or(1.0, |t| t as f64 / total_estimated_tokens as f64);
    let scale = raw_scale.clamp(0.45, 2.2);

    let mut prev_scaled = 0.0;
    for (i, block) in blocks.iter().enumerate() {
        let scaled_cum = block.cumulative_estimated_tokens as f64 * scale;
        if scaled_cum >= cached_tokens as f64 {
            let span = (scaled_cum - prev_scaled).max(1.0);
            let pct = (((cached_tokens as f64 - prev_scaled) / span) * 100.0)
                .round()
                .clamp(0.0, 100.0) as u64;
            estimate.estimated_cutoff_block_index = Some(i);
            estimate.estimated_cutoff_percent_in_block = Some(pct);
            return estimate;
        }
        prev_scaled = scaled_cum;
    }

    estimate.estimated_cutoff_block_index = Some(blocks.len() - 1);
    estimate.estimated_cutoff_percent_in_block = Some(100);
    estimate
}

pub struct TreeCandidate<'a> {
    pub blocks: &'a [PromptBlock],
    pub settings_snapshot: &'a serde_json::Map<String, Value>,
    pub settings_fingerprint: &'a str,
    pub continuation: Option<&'a TurnContinuationMetadata>,
    pub replay_parent_turn_id: Option<&'a str>,
}

pub fn place_turn_in_tree(
    existing_turns: &[CapturedTurn],
    candidate: &TreeCandidate<'_>,
) -> (TurnTreePosition, PrefixDivergence) {
    let parent_id = candidate
        .continuation
        .and_then(|c| c.parent_turn_id.as_deref())
        .or(candidate.replay_parent_turn_id);
    let parent = parent_id.and_then(|pid| existing_turns.iter().find(|t| t.id == pid));

    if existing_turns.is_empty()
        || ((candidate.continuation.is_some() || parent_id.is_some()) && parent.is_none())
    {
        return (
            TurnTreePosition {
                parent_turn_id: None,
                branch_id: "main".to_owned(),
                branch_depth: 0,
                is_branch_point: false,
                branch_reason: None,
            },
            compute_prefix_divergence(
                None,
                candidate.blocks,
                candidate.settings_snapshot,
                candidate.settings_fingerprint,
            ),
        );
    }

    if let Some(p) = parent {
        let div = compute_prefix_divergence(
            Some(DivergenceTurnView::from(p)),
            candidate.blocks,
            candidate.settings_snapshot,
            candidate.settings_fingerprint,
        );
        return place_on_parent(existing_turns, p, div);
    }

    let prev = &existing_turns[existing_turns.len() - 1];
    let prev_div = compute_prefix_divergence(
        Some(DivergenceTurnView::from(prev)),
        candidate.blocks,
        candidate.settings_snapshot,
        candidate.settings_fingerprint,
    );

    if matches!(
        prev_div.status,
        PrefixDivergenceStatus::AppendOnly | PrefixDivergenceStatus::Equal
    ) {
        return (
            TurnTreePosition {
                parent_turn_id: Some(prev.id.clone()),
                branch_id: prev.tree.branch_id.clone(),
                branch_depth: prev.tree.branch_depth,
                is_branch_point: false,
                branch_reason: None,
            },
            prev_div,
        );
    }

    let mut best_ancestor: Option<(&CapturedTurn, PrefixDivergence)> = None;
    let mut best_score: i64 = -1;
    if existing_turns.len() >= 2 {
        for turn in existing_turns[..existing_turns.len() - 1].iter().rev() {
            let div = compute_prefix_divergence(
                Some(DivergenceTurnView::from(turn)),
                candidate.blocks,
                candidate.settings_snapshot,
                candidate.settings_fingerprint,
            );
            let exact_bonus = if matches!(
                div.status,
                PrefixDivergenceStatus::AppendOnly | PrefixDivergenceStatus::Equal
            ) {
                1_000_000
            } else {
                0
            };
            let score = exact_bonus
                + (div.shared_prefix_blocks as i64) * 100
                + (div.overlap_ratio * 100.0).round() as i64;
            if score > best_score {
                best_score = score;
                best_ancestor = Some((turn, div));
            }
        }
    }

    if let Some((best_turn, best_div)) = best_ancestor {
        let best_is_exact = matches!(
            best_div.status,
            PrefixDivergenceStatus::AppendOnly | PrefixDivergenceStatus::Equal
        );
        let clearly_beats_prev = best_is_exact
            || (best_div.overlap_ratio >= 0.75 && prev_div.overlap_ratio < 0.75)
            || (best_div.shared_prefix_blocks > prev_div.shared_prefix_blocks + 2
                && best_div.overlap_ratio >= 0.6);
        if clearly_beats_prev {
            return place_on_parent(existing_turns, best_turn, best_div);
        }
    }

    let msg_overlap = message_prefix_overlap(&prev.blocks, candidate.blocks);
    let is_minor_change = prev_div.overlap_ratio >= 0.75
        || msg_overlap >= 0.75
        || prev.blocks.len() < 4
        || prev_div.shared_prefix_blocks >= prev.blocks.len().saturating_sub(1);
    if is_minor_change {
        return (
            TurnTreePosition {
                parent_turn_id: Some(prev.id.clone()),
                branch_id: prev.tree.branch_id.clone(),
                branch_depth: prev.tree.branch_depth,
                is_branch_point: false,
                branch_reason: None,
            },
            prev_div,
        );
    }

    if prev_div.reason == Some(PrefixDivergenceReason::Compacted)
        && (candidate.blocks.len() as f64) < (prev.blocks.len() as f64) * 0.65
    {
        return (
            TurnTreePosition {
                parent_turn_id: Some(prev.id.clone()),
                branch_id: "main".to_owned(),
                branch_depth: 0,
                is_branch_point: false,
                branch_reason: Some(BranchReason::Compacted),
            },
            prev_div,
        );
    }

    (
        TurnTreePosition {
            parent_turn_id: Some(prev.id.clone()),
            branch_id: format!("branch-{}", prev.turn_number),
            branch_depth: (prev.tree.branch_depth + 1).min(2),
            is_branch_point: true,
            branch_reason: Some(BranchReason::Diverged),
        },
        prev_div,
    )
}

fn place_on_parent(
    existing: &[CapturedTurn],
    parent: &CapturedTurn,
    divergence: PrefixDivergence,
) -> (TurnTreePosition, PrefixDivergence) {
    let children = existing
        .iter()
        .filter(|t| t.tree.parent_turn_id.as_deref() == Some(parent.id.as_str()))
        .count();
    let tree = TurnTreePosition {
        parent_turn_id: Some(parent.id.clone()),
        branch_id: if children > 0 {
            format!("branch-{}-{}", parent.turn_number, children + 1)
        } else {
            parent.tree.branch_id.clone()
        },
        branch_depth: parent.tree.branch_depth + usize::from(children > 0),
        is_branch_point: children > 0,
        branch_reason: (children > 0).then_some(BranchReason::Fork),
    };
    (tree, divergence)
}

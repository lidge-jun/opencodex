use super::{
    MANAGED_AGENTS_TABLE_MARKER, MANAGED_SUBAGENT_DEFAULT_MARKER, WrittenSubagentDefaults,
    is_table_header, mark_structural_lines, parse_key_value_line, parse_simple_table_name,
    parse_single_line_string_assignment, strip_inline_comment, toml_escape_basic_string,
};
use crate::persisted::UnknownFields;

/// Only structural lines can start or end a table. Multiline strings can contain lookalikes.
fn table_bounds<S: AsRef<str>>(
    lines: &[S],
    structural: &[bool],
    name: &str,
) -> Option<(usize, usize)> {
    let start = (0..lines.len()).find(|&i| {
        structural[i] && parse_simple_table_name(lines[i].as_ref()).as_deref() == Some(name)
    })?;
    let end = (start + 1..lines.len())
        .find(|&i| structural[i] && is_table_header(lines[i].as_ref()))
        .unwrap_or(lines.len());
    Some((start, end))
}

fn insertion_point(lines: &[String], structural: &[bool], start: usize, mut end: usize) -> usize {
    while end > start + 1 && structural[end - 1] && lines[end - 1].trim().is_empty() {
        end -= 1;
    }
    end
}

pub(super) fn upsert_table_bool(
    content_lf: &str,
    table_name: &str,
    key: &str,
    val: bool,
) -> (String, Option<String>) {
    let mut lines: Vec<String> = content_lf.split('\n').map(str::to_owned).collect();
    let had_trailing_nl = content_lf.ends_with('\n');
    if had_trailing_nl && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let (structural, _) = mark_structural_lines(&lines);
    let assign_line = format!("{key} = {val}");
    if let Some((start, end)) = table_bounds(&lines, &structural, table_name) {
        for idx in (start + 1)..end {
            if !structural[idx] {
                continue;
            }
            let line = &mut lines[idx];
            if let Some((k, _)) = parse_key_value_line(line)
                && k == key
            {
                let prior_line = line.clone();
                let indent: String = line.chars().take_while(|c| c.is_whitespace()).collect();
                *line = format!("{indent}{assign_line}");
                let mut out = lines.join("\n");
                out.push('\n');
                return (out, Some(prior_line));
            }
        }
        let insert_at = insertion_point(&lines, &structural, start, end);
        lines.insert(insert_at, assign_line);
        let mut out = lines.join("\n");
        out.push('\n');
        return (out, None);
    }
    let trimmed = content_lf.trim_end_matches('\n');
    let out = if trimmed.is_empty() {
        format!("[{table_name}]\n{assign_line}\n")
    } else {
        format!("{trimmed}\n\n[{table_name}]\n{assign_line}\n")
    };
    (out, None)
}

pub(super) fn apply_subagent_defaults(
    content_lf: &str,
    desired: Option<&crate::codex_settings::SubagentDefaults>,
    prior_written: Option<&WrittenSubagentDefaults>,
) -> (String, Option<WrittenSubagentDefaults>) {
    let stripped = strip_subagent_defaults(content_lf, prior_written);
    let Some(sub) = desired else {
        return (stripped, None);
    };
    let mut lines: Vec<String> = stripped.split('\n').map(str::to_owned).collect();
    if stripped.ends_with('\n') && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let (structural, _) = mark_structural_lines(&lines);
    let mut to_add = vec![
        MANAGED_SUBAGENT_DEFAULT_MARKER.to_owned(),
        format!(
            "default_subagent_model = {}",
            toml_escape_basic_string(&sub.model)
        ),
    ];
    if let Some(eff) = &sub.reasoning_effort {
        to_add.push(MANAGED_SUBAGENT_DEFAULT_MARKER.to_owned());
        to_add.push(format!(
            "default_subagent_reasoning_effort = {}",
            toml_escape_basic_string(eff)
        ));
    }
    let written = WrittenSubagentDefaults {
        default_subagent_model: sub.model.clone(),
        default_subagent_reasoning_effort: sub.reasoning_effort.clone(),
        unknown: prior_written.map_or_else(UnknownFields::default, |p| p.unknown.clone()),
    };
    if let Some((start, end)) = table_bounds(&lines, &structural, "agents") {
        // Respect user-owned existing keys in [agents]
        for idx in (start + 1)..end {
            if !structural[idx] {
                continue;
            }
            let line = &lines[idx];
            if let Some((k, _)) = parse_key_value_line(line)
                && (k == "default_subagent_model" || k == "default_subagent_reasoning_effort")
            {
                return (stripped, None);
            }
        }
        let insert_at = insertion_point(&lines, &structural, start, end);
        for (off, item) in to_add.into_iter().enumerate() {
            lines.insert(insert_at + off, item);
        }
        let mut out = lines.join("\n");
        out.push('\n');
        return (out, Some(written));
    }
    let trimmed = stripped.trim_end_matches('\n');
    let block = format!(
        "{}\n[agents]\n{}\n",
        MANAGED_AGENTS_TABLE_MARKER,
        to_add.join("\n")
    );
    let out = if trimmed.is_empty() {
        block
    } else {
        format!("{trimmed}\n\n{block}")
    };
    (out, Some(written))
}

pub(super) fn strip_subagent_defaults(
    content_lf: &str,
    written: Option<&WrittenSubagentDefaults>,
) -> String {
    let lines: Vec<&str> = content_lf.split('\n').collect();
    let (structural, _) = mark_structural_lines(&lines);
    let Some((ag_idx, end_idx)) = table_bounds(&lines, &structural, "agents") else {
        return content_lf.to_owned();
    };
    let mut drop = vec![false; lines.len()];
    for i in (ag_idx + 1)..end_idx {
        if !structural[i] {
            continue;
        }
        let trimmed = lines[i].trim();
        if trimmed == MANAGED_SUBAGENT_DEFAULT_MARKER {
            drop[i] = true;
            continue;
        }
        if let Ok(Some(val)) =
            parse_single_line_string_assignment(lines[i], "default_subagent_model")
        {
            let marked = i > ag_idx + 1 && lines[i - 1].trim() == MANAGED_SUBAGENT_DEFAULT_MARKER;
            let matched = written.is_some_and(|w| w.default_subagent_model == val);
            if (marked && written.is_none()) || matched {
                drop[i] = true;
            }
        } else if let Ok(Some(val)) =
            parse_single_line_string_assignment(lines[i], "default_subagent_reasoning_effort")
        {
            let marked = i > ag_idx + 1 && lines[i - 1].trim() == MANAGED_SUBAGENT_DEFAULT_MARKER;
            let matched = written.and_then(|w| w.default_subagent_reasoning_effort.as_deref())
                == Some(val.as_str());
            if (marked && written.is_none()) || matched {
                drop[i] = true;
            }
        }
    }
    let remaining_body_has_content = (ag_idx + 1..end_idx)
        .filter(|&i| !drop[i])
        .any(|i| !structural[i] || !lines[i].trim().is_empty());
    if !remaining_body_has_content {
        for d in &mut drop[ag_idx..end_idx] {
            *d = true;
        }
    }
    if ag_idx > 0
        && structural[ag_idx - 1]
        && lines[ag_idx - 1].trim() == MANAGED_AGENTS_TABLE_MARKER
    {
        drop[ag_idx - 1] = true;
    }
    lines
        .into_iter()
        .enumerate()
        .filter_map(|(i, l)| (!drop[i]).then_some(l))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn strip_features_ledger(
    content_lf: &str,
    wrote_fast_mode: Option<bool>,
    prior_user_fast_mode_line: Option<&str>,
    wrote_multi_agent_v2: Option<bool>,
    prior_user_multi_agent_v2_line: Option<&str>,
) -> String {
    if wrote_fast_mode.is_none() && wrote_multi_agent_v2.is_none() {
        return content_lf.to_owned();
    }
    let mut lines: Vec<String> = content_lf.split('\n').map(str::to_owned).collect();
    let (structural, _) = mark_structural_lines(&lines);
    let Some((feat_idx, end_idx)) = table_bounds(&lines, &structural, "features") else {
        return content_lf.to_owned();
    };
    let mut drop = vec![false; lines.len()];
    for i in (feat_idx + 1)..end_idx {
        if !structural[i] {
            continue;
        }
        if let Some((k, rhs)) = parse_key_value_line(&lines[i]) {
            let (written, prior) = match k.as_str() {
                "fast_mode" => (wrote_fast_mode, prior_user_fast_mode_line),
                "multi_agent_v2" => (wrote_multi_agent_v2, prior_user_multi_agent_v2_line),
                _ => continue,
            };
            if let Some(value) = written
                && strip_inline_comment(rhs).trim() == (if value { "true" } else { "false" })
            {
                if let Some(prior) = prior {
                    lines[i] = prior.to_owned();
                } else {
                    drop[i] = true;
                }
            }
        }
    }
    let remaining_has_keys = (feat_idx + 1..end_idx)
        .filter(|&i| !drop[i])
        .any(|i| !structural[i] || !lines[i].trim().is_empty());
    if !remaining_has_keys {
        for d in &mut drop[feat_idx..end_idx] {
            *d = true;
        }
    }
    lines
        .into_iter()
        .enumerate()
        .filter_map(|(i, l)| (!drop[i]).then_some(l))
        .collect::<Vec<_>>()
        .join("\n")
}

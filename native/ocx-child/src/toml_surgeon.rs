use crate::codex_routing::{self, Claims, Routing};
use crate::codex_settings::{CodexRoutingMode, HomeCodexSettings};
use crate::persisted::UnknownFields;
use crate::state::CATALOG_FILENAME;
use std::ops::Range;
use std::path::Path;
use toml_edit::Document;

pub use crate::injected_ledger::{ChildInjectedLedger, WrittenSubagentDefaults};

mod catalog;
mod defaults;
mod lines;

pub(crate) use catalog::{CatalogPathMatch, config_catalog_reference};
use catalog::{set_root_catalog_path, strip_owned_catalog_path};
use defaults::{
    apply_subagent_defaults, strip_features_ledger, strip_subagent_defaults, upsert_table_bool,
};
pub use lines::{
    apply_eol, dominant_eol, is_ocx_routing_marker_line, mark_structural_lines,
    parse_key_value_line, parse_single_line_string_assignment, toml_escape_basic_string,
};
use lines::{is_table_header, parse_simple_table_name, root_end_index, strip_inline_comment};

pub const OCX_SECTION_MARKER: &str = "# Auto-injected by opencodex";
pub const OCX_ROUTING_MARKER_LINE: &str = "# Auto-injected by opencodex (undo: ocx restore)";
pub const MANAGED_SUBAGENT_DEFAULT_MARKER: &str = "# Managed by opencodex: native subagent default";
pub const MANAGED_AGENTS_TABLE_MARKER: &str =
    "# Managed by opencodex: native subagent defaults table";

/// Mirrors `externalCodexModelProvider` (`src/codex/inject/config-toml.ts:30-45`).
pub fn external_codex_model_provider(content: &str) -> Option<String> {
    let lf = apply_eol(content, "\n");
    let lines: Vec<&str> = lf.split('\n').collect();
    let (structural, _) = mark_structural_lines(&lines);
    let root_end = root_end_index(&lines, &structural);
    let mut provider: Option<String> = None;
    for i in 0..root_end {
        if !structural[i] {
            continue;
        }
        let line = lines[i];
        if let Ok(Some(val)) = parse_single_line_string_assignment(line, "model_provider") {
            provider = Some(val);
            break;
        }
    }
    let prov = provider?;
    if prov.is_empty() || prov == "openai" || prov == "opencodex" {
        return None;
    }
    // Check `[model_providers.<prov>]`: if present without `base_url`, treat as Codex App 26.924 placeholder.
    let target_table_1 = format!("model_providers.{prov}");
    let target_table_2 = format!("model_providers.\"{prov}\"");
    let mut table_start: Option<usize> = None;
    for (idx, &line) in lines.iter().enumerate() {
        if !structural[idx] {
            continue;
        }
        if let Some(tname) = parse_simple_table_name(line) {
            let normalized = tname.replace(' ', "");
            if normalized == target_table_1 || normalized == target_table_2 {
                table_start = Some(idx);
                break;
            }
        }
    }
    if let Some(start) = table_start {
        let mut has_base_url = false;
        for idx in (start + 1)..lines.len() {
            if !structural[idx] {
                continue;
            }
            if is_table_header(lines[idx]) {
                break;
            }
            if let Ok(Some(_)) = parse_single_line_string_assignment(lines[idx], "base_url") {
                has_base_url = true;
                break;
            }
        }
        if !has_base_url {
            return None;
        }
    }
    Some(prov)
}

/// Checks for user-owned unmarked root routing keys before first attach so `ocx-child` fails closed.
pub fn detect_unowned_root_routing_conflict(content: &str) -> Result<(), String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if let Some(ext) = external_codex_model_provider(content) {
        return Err(format!(
            "ocx-child-conflict:child_external_provider_conflict: attach refused: an external Codex model_provider ({ext}) owns config.toml"
        ));
    }
    let lf = apply_eol(content, "\n");
    let lines: Vec<&str> = lf.split('\n').collect();
    let (structural, unclosed) = mark_structural_lines(&lines);
    if unclosed {
        return Err("attach refused: config.toml contains an unclosed multiline string".to_owned());
    }
    let root_end = root_end_index(&lines, &structural);
    for i in 0..root_end {
        if !structural[i] {
            continue;
        }
        let line = lines[i];
        for key in ["openai_base_url", "experimental_realtime_ws_base_url"] {
            match parse_single_line_string_assignment(line, key) {
                Ok(Some(_)) => {
                    let marked =
                        i > 0 && structural[i - 1] && is_ocx_routing_marker_line(lines[i - 1]);
                    if !marked {
                        return Err(format!(
                            "ocx-child-conflict:child_external_provider_conflict: attach refused: user-owned root {key} already exists in config.toml"
                        ));
                    }
                }
                Ok(None) => {}
                Err(e) => return Err(format!("attach refused: {e}")),
            }
        }
    }
    Ok(())
}

fn insert_root_lines(content_lf: &str, added: &[String]) -> String {
    if added.is_empty() {
        return content_lf.to_owned();
    }
    let mut lines: Vec<String> = if content_lf.is_empty() {
        Vec::new()
    } else {
        content_lf.split('\n').map(str::to_owned).collect()
    };
    // Drop trailing empty split element if content ended with \n
    let had_trailing_nl = content_lf.ends_with('\n');
    if had_trailing_nl && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let (structural, _) = mark_structural_lines(&lines);
    let root_end = root_end_index(&lines, &structural);
    if root_end == lines.len() {
        while !lines.is_empty()
            && structural[lines.len() - 1]
            && lines.last().is_some_and(|l| l.trim().is_empty())
        {
            lines.pop();
        }
        lines.extend(added.iter().cloned());
        let mut out = lines.join("\n");
        out.push('\n');
        return out;
    }
    let mut at = root_end;
    while at > 0 && structural[at - 1] && lines[at - 1].trim().is_empty() {
        at -= 1;
    }
    for (offset, item) in added.iter().enumerate() {
        lines.insert(at + offset, item.clone());
    }
    let mut out = lines.join("\n");
    if had_trailing_nl || !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn strip_owned_web_search(content_lf: &str, injected_val: Option<&str>) -> String {
    let lines: Vec<&str> = content_lf.split('\n').collect();
    let (structural, _) = mark_structural_lines(&lines);
    let root_end = root_end_index(&lines, &structural);
    let mut drop = vec![false; lines.len()];
    for i in 0..root_end {
        if !structural[i] {
            continue;
        }
        if let Ok(Some(val)) = parse_single_line_string_assignment(lines[i], "web_search") {
            let marker_above =
                i > 0 && structural[i - 1] && is_ocx_routing_marker_line(lines[i - 1]);
            let value_match = injected_val == Some(val.as_str());
            if value_match {
                drop[i] = true;
                if marker_above {
                    drop[i - 1] = true;
                }
            } else if marker_above && injected_val.is_some() {
                drop[i - 1] = true;
            }
        }
    }
    lines
        .into_iter()
        .enumerate()
        .filter_map(|(i, l)| (!drop[i]).then_some(l))
        .collect::<Vec<_>>()
        .join("\n")
}

fn ensure_root_web_search(
    content_lf: &str,
    disable: bool,
    prior_injected: Option<&str>,
    prior_replaced_user_line: Option<&str>,
) -> Result<(String, Option<String>, Option<String>), String> {
    let stripped = strip_owned_web_search(content_lf, prior_injected);
    let lines: Vec<&str> = stripped.split('\n').collect();
    let (structural, _) = mark_structural_lines(&lines);
    let root_end = root_end_index(&lines, &structural);
    if !disable {
        let mut has_user_ws = false;
        for i in 0..root_end {
            if !structural[i] {
                continue;
            }
            if parse_single_line_string_assignment(lines[i], "web_search")?.is_some() {
                has_user_ws = true;
                break;
            }
        }
        if let Some(restore) = prior_replaced_user_line
            && !restore.trim().is_empty()
            && !has_user_ws
        {
            let clean_restore = restore.trim_end_matches(['\r', '\n']).to_owned();
            return Ok((insert_root_lines(&stripped, &[clean_restore]), None, None));
        }
        return Ok((stripped, None, None));
    }
    let mut drop = vec![false; lines.len()];
    let mut replaced = prior_replaced_user_line.map(str::to_owned);
    let mut saw_user = false;
    for i in 0..root_end {
        if !structural[i] {
            continue;
        }
        if parse_single_line_string_assignment(lines[i], "web_search")?.is_some() {
            if !saw_user {
                replaced = Some(lines[i].to_owned());
                saw_user = true;
            }
            drop[i] = true;
        }
    }
    let filtered = lines
        .into_iter()
        .enumerate()
        .filter_map(|(i, l)| (!drop[i]).then_some(l))
        .collect::<Vec<_>>()
        .join("\n");
    let next = insert_root_lines(
        &filtered,
        &[
            OCX_ROUTING_MARKER_LINE.to_owned(),
            "web_search = \"disabled\"".to_owned(),
        ],
    );
    Ok((next, Some("disabled".to_owned()), replaced))
}

fn parse_config(content: &str) -> Result<Document<&str>, String> {
    // The parser's detailed error can include source lines from a private config.
    Document::parse(content).map_err(|_| "config.toml contains invalid TOML".to_owned())
}

fn routing_conflict() -> String {
    "ocx-child-conflict:child_external_provider_conflict: conflicting or ambiguous routing in config.toml".into()
}

pub struct StripPolicy {
    claims: Claims,
    mismatched: Option<Claims>,
    base_url: Option<String>,
}
impl StripPolicy {
    pub(crate) fn new(claims: Claims, port: Option<u16>) -> Self {
        Self {
            claims,
            mismatched: None,
            base_url: port.map(|p| format!("http://127.0.0.1:{p}/v1")),
        }
    }
    pub(crate) fn for_routing(routing: Option<&Routing>, config: &str, port: Option<u16>) -> Self {
        let (claims, mismatched) = codex_routing::authorized(routing, config);
        Self {
            mismatched,
            ..Self::new(claims, port)
        }
    }
    pub fn legacy(port: u16) -> Self {
        Self::new(Claims::for_mode(CodexRoutingMode::Default), Some(port))
    }
}

fn assignment_lines(content: &str, span: Range<usize>, include_marker: bool) -> Range<usize> {
    let mut start = content[..span.start].rfind('\n').map_or(0, |i| i + 1);
    let end = content[span.end..]
        .find('\n')
        .map_or(content.len(), |i| span.end + i + 1);
    if include_marker && start > 0 {
        let prev = content[..start - 1].rfind('\n').map_or(0, |i| i + 1);
        if is_ocx_routing_marker_line(&content[prev..start]) {
            start = prev;
        }
    }
    start..end
}

fn strip_authless_unit(mut content: String, policy: &StripPolicy) -> Result<String, String> {
    let doc = parse_config(&content)?;
    let selector = doc
        .get("model_provider")
        .filter(|v| v.as_str() == Some("opencodex"));
    let provider = doc.get("model_providers").and_then(|v| v.get("opencodex"));
    if provider.is_none() && selector.is_none() {
        return Ok(content);
    }
    let intact = provider.and_then(|v| v.as_table()).filter(|t| {
        !t.is_dotted()
            && !t.is_implicit()
            && t.len() == 4
            && t.get("name").and_then(|v| v.as_str()) == Some("OpenCodex")
            && t.get("wire_api").and_then(|v| v.as_str()) == Some("responses")
            && t.get("requires_openai_auth").and_then(|v| v.as_bool()) == Some(false)
            && t.get("base_url")
                .and_then(|v| v.as_str())
                .is_some_and(|url| policy.base_url.as_deref().is_none_or(|base| url == base))
    });
    if !policy.claims.authless_unit {
        return if selector.is_some()
            || intact.is_some()
            || policy.mismatched.is_some_and(|c| c.authless_unit)
        {
            Err(routing_conflict())
        } else {
            Ok(content)
        };
    }
    let table = intact.ok_or_else(routing_conflict)?;
    if policy.base_url.is_none() || profile_uses_opencodex(&doc) {
        return Err(routing_conflict());
    }
    // Drop just the header, assignments and their routing markers. User comments between
    // values survive. Parsed spans exclude lookalikes inside unrelated multiline values.
    let header = table.span().ok_or_else(routing_conflict)?.start;
    let mut ranges = vec![assignment_lines(&content, header..header, true)];
    for (_, item) in table.iter() {
        ranges.push(assignment_lines(
            &content,
            item.span().ok_or_else(routing_conflict)?,
            false,
        ));
    }
    if let Some(item) = selector {
        ranges.push(assignment_lines(
            &content,
            item.span().ok_or_else(routing_conflict)?,
            true,
        ));
    }
    ranges.sort_unstable_by_key(|r| r.start);
    for range in ranges.into_iter().rev() {
        content.replace_range(range, "");
    }
    Ok(content)
}

fn profile_uses_opencodex(doc: &Document<&str>) -> bool {
    doc.get("profiles")
        .and_then(|v| v.as_table_like())
        .is_some_and(|profiles| {
            profiles
                .iter()
                .any(|(_, p)| p.get("model_provider").and_then(|v| v.as_str()) == Some("opencodex"))
        })
}

// Also used by status and relay parity. A committed sidecar alone cannot
// attest the selected mode once an editor has changed the config.
pub(crate) fn check_selected_mode(content: &str, mode: CodexRoutingMode) -> Result<(), String> {
    let doc = parse_config(content.trim_start_matches('\u{feff}'))?;
    let active = doc
        .get("profile")
        .and_then(|v| v.as_str())
        .and_then(|name| doc.get("profiles")?.get(name)?.get("model_provider"));
    let selected = active
        .or_else(|| doc.get("model_provider"))
        .and_then(|v| v.as_str());
    let root_urls = ["openai_base_url", "experimental_realtime_ws_base_url"];
    let valid = match mode {
        CodexRoutingMode::Default => {
            selected != Some("opencodex")
                && root_urls
                    .iter()
                    .all(|key| doc.get(key).and_then(|v| v.as_str()).is_some())
        }
        CodexRoutingMode::Authless => {
            selected == Some("opencodex")
                && root_urls.iter().all(|key| doc.get(key).is_none())
                && doc
                    .get("model_providers")
                    .and_then(|v| v.get("opencodex"))
                    .is_some()
        }
    };
    valid.then_some(()).ok_or_else(routing_conflict)
}

fn check_authless_conflicts(content: &str) -> Result<(), String> {
    let doc = parse_config(content)?;
    let active = doc
        .get("profile")
        .and_then(|v| v.as_str())
        .and_then(|name| doc.get("profiles")?.get(name)?.get("model_provider"));
    if doc.get("model_provider").is_some()
        || active.is_some()
        || profile_uses_opencodex(&doc)
        || doc
            .get("model_providers")
            .is_some_and(|v| v.get("opencodex").is_some() || !v.is_table())
    {
        return Err(routing_conflict());
    }
    Ok(())
}

fn strip_routing(
    content: String,
    ledger: Option<&ChildInjectedLedger>,
    policy: &StripPolicy,
    detach: bool,
) -> Result<String, String> {
    let mut content = strip_authless_unit(content, policy)?;
    let doc = parse_config(&content)?;
    let mut removals = Vec::new();
    for (key, recorded) in [
        (
            "openai_base_url",
            ledger.and_then(|l| l.openai_base_url.as_deref()),
        ),
        (
            "experimental_realtime_ws_base_url",
            ledger.and_then(|l| l.experimental_realtime_ws_base_url.as_deref()),
        ),
    ] {
        let Some(item) = doc.get(key) else { continue };
        let expected = recorded.or(policy.base_url.as_deref());
        let matches = expected.is_some() && item.as_str() == expected;
        if !policy.claims.root_urls {
            if matches || expected.is_none() || policy.mismatched.is_some_and(|c| c.root_urls) {
                return Err(routing_conflict());
            }
            continue;
        }
        let span = item.span().ok_or_else(routing_conflict)?;
        let marked = assignment_lines(&content, span.clone(), true);
        let line = assignment_lines(&content, span, false);
        let has_marker = marked.start != line.start;
        if !has_marker && expected.is_none() {
            return Err(routing_conflict());
        }
        if item.as_str().is_none() {
            return Err(routing_conflict());
        }
        if matches || (has_marker && (!detach || expected.is_none())) {
            removals.push(marked);
        } else if has_marker {
            // On detach a user-edited value survives without our marker.
            removals.push(marked.start..line.start);
        }
    }
    removals.sort_unstable_by_key(|r| r.start);
    for range in removals.into_iter().rev() {
        content.replace_range(range, "");
    }
    Ok(content)
}

/// Applies the selected routing mode and Home Codex settings to the existing config.
pub fn apply_design_b_config(
    raw_input: &str,
    listen_port: u16,
    catalog_target: &Path,
    settings: &HomeCodexSettings,
    prior_ledger: Option<&ChildInjectedLedger>,
    mode: CodexRoutingMode,
    policy: StripPolicy,
) -> Result<(String, ChildInjectedLedger), String> {
    let (bom, raw_input) = match raw_input.strip_prefix('\u{feff}') {
        Some(body) => ("\u{feff}", body),
        None => ("", raw_input),
    };
    let eol = if raw_input.is_empty() {
        "\n"
    } else {
        dominant_eol(raw_input)
    };
    let base_url = format!("http://127.0.0.1:{listen_port}/v1");
    let mut lf = strip_routing(apply_eol(raw_input, "\n"), prior_ledger, &policy, false)?;
    if mode == CodexRoutingMode::Authless {
        check_authless_conflicts(&lf)?;
    } else if let Some(ext) = external_codex_model_provider(&lf) {
        return Err(format!("external model_provider ({ext}) owns config.toml"));
    }
    let (ws_lf, wrote_ws, replaced_ws) = ensure_root_web_search(
        &lf,
        !settings.web_search_sidecar_enabled,
        prior_ledger.and_then(|l| l.injected_web_search.as_deref()),
        prior_ledger.and_then(|l| l.replaced_user_web_search_line.as_deref()),
    )?;
    lf = set_root_catalog_path(ws_lf, catalog_target)?;
    if mode == CodexRoutingMode::Default {
        lf = insert_root_lines(
            &lf,
            &[
                OCX_ROUTING_MARKER_LINE.to_owned(),
                format!("openai_base_url = {}", toml_escape_basic_string(&base_url)),
                OCX_ROUTING_MARKER_LINE.to_owned(),
                format!(
                    "experimental_realtime_ws_base_url = {}",
                    toml_escape_basic_string(&base_url)
                ),
            ],
        );
    } else {
        lf = insert_root_lines(
            &lf,
            &[
                OCX_ROUTING_MARKER_LINE.into(),
                "model_provider = \"opencodex\"".into(),
            ],
        );
    }
    let mut wrote_fast = prior_ledger.and_then(|l| l.wrote_fast_mode);
    let mut prior_fast_line = prior_ledger.and_then(|l| l.prior_user_fast_mode_line.clone());
    if let Some(fm) = settings.fast_mode {
        let (next_lf, overwritten) = upsert_table_bool(&lf, "features", "fast_mode", fm);
        if wrote_fast.is_none() {
            prior_fast_line = overwritten;
        }
        lf = next_lf;
        wrote_fast = Some(fm);
    }
    let mut wrote_v2 = prior_ledger.and_then(|l| l.wrote_multi_agent_v2);
    let mut prior_v2_line = prior_ledger.and_then(|l| l.prior_user_multi_agent_v2_line.clone());
    if let Some(mode) = &settings.multi_agent_mode {
        let v2_bool = mode == "v2";
        let (next_lf, overwritten) = upsert_table_bool(&lf, "features", "multi_agent_v2", v2_bool);
        if wrote_v2.is_none() {
            prior_v2_line = overwritten;
        }
        lf = next_lf;
        wrote_v2 = Some(v2_bool);
    }
    let (sub_lf, wrote_sub) = apply_subagent_defaults(
        &lf,
        settings.subagent_defaults.as_ref(),
        prior_ledger.and_then(|l| l.wrote_subagent_defaults.as_ref()),
    );
    lf = sub_lf;
    if mode == CodexRoutingMode::Authless {
        lf.truncate(lf.trim_end_matches('\n').len());
        lf.push_str(&format!("\n\n{OCX_ROUTING_MARKER_LINE}\n[model_providers.opencodex]\nname = \"OpenCodex\"\nbase_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n"));
    }
    check_selected_mode(&lf, mode)?;
    let base_url = (mode == CodexRoutingMode::Default).then_some(base_url);
    let ledger = ChildInjectedLedger {
        openai_base_url: base_url.clone(),
        experimental_realtime_ws_base_url: base_url,
        model_catalog_json: Some(CATALOG_FILENAME.to_owned()),
        injected_web_search: wrote_ws,
        replaced_user_web_search_line: replaced_ws,
        wrote_fast_mode: wrote_fast,
        prior_user_fast_mode_line: prior_fast_line,
        wrote_multi_agent_v2: wrote_v2,
        prior_user_multi_agent_v2_line: prior_v2_line,
        wrote_subagent_defaults: wrote_sub,
        // A key a newer build injected stays in config.toml, so its claim stays here.
        unknown: prior_ledger.map_or_else(UnknownFields::default, |l| l.unknown.clone()),
    };
    parse_config(&lf)?;
    Ok((format!("{bom}{}", apply_eol(&lf, eol)), ledger))
}

/// Tier-2 surgical value-matched strip surviving `#1798` comment-stripping rewrites.
pub fn surgical_detach_config(
    raw_current: &str,
    ledger: &ChildInjectedLedger,
    catalog_target: &Path,
    policy: StripPolicy,
) -> Result<Option<String>, String> {
    let (bom, raw_current) = match raw_current.strip_prefix('\u{feff}') {
        Some(body) => ("\u{feff}", body),
        None => ("", raw_current),
    };
    let eol = dominant_eol(raw_current);
    let lf = strip_routing(apply_eol(raw_current, "\n"), Some(ledger), &policy, true)?;
    let mut work = strip_owned_catalog_path(lf, catalog_target)?;
    let (ws_restored, _, _) = ensure_root_web_search(
        &work,
        false,
        ledger.injected_web_search.as_deref(),
        ledger.replaced_user_web_search_line.as_deref(),
    )?;
    work = ws_restored;
    work = strip_features_ledger(
        &work,
        ledger.wrote_fast_mode,
        ledger.prior_user_fast_mode_line.as_deref(),
        ledger.wrote_multi_agent_v2,
        ledger.prior_user_multi_agent_v2_line.as_deref(),
    );
    work = strip_subagent_defaults(&work, ledger.wrote_subagent_defaults.as_ref());
    work = collapse_excess_blank_lines(&work);
    if work.trim().is_empty() {
        Ok(None)
    } else {
        if !work.ends_with('\n') {
            work.push('\n');
        }
        parse_config(&work)?;
        Ok(Some(format!("{bom}{}", apply_eol(&work, eol))))
    }
}

fn collapse_excess_blank_lines(lf: &str) -> String {
    let lines: Vec<&str> = lf.split('\n').collect();
    let (structural, _) = mark_structural_lines(&lines);
    let mut out_lines: Vec<&str> = Vec::with_capacity(lines.len());
    let mut blank_run = 0usize;
    let mut started = false;
    for (i, &line) in lines.iter().enumerate() {
        let is_struct_blank = structural[i] && line.is_empty();
        if !started && is_struct_blank {
            continue;
        }
        started = true;
        if is_struct_blank {
            blank_run += 1;
            if blank_run > 1 {
                continue;
            }
        } else {
            blank_run = 0;
        }
        out_lines.push(line);
    }
    while out_lines.len() > 1
        && out_lines.last() == Some(&"")
        && out_lines[out_lines.len() - 2].is_empty()
    {
        out_lines.pop();
    }
    out_lines.join("\n")
}

#[cfg(test)]
mod routing_tests {
    use super::*;
    use CodexRoutingMode::{Authless, Default};
    const BLOCK: &str = "# Auto-injected by opencodex (undo: ocx restore)\n[model_providers.opencodex]\nname = \"OpenCodex\"\nbase_url = \"http://127.0.0.1:10100/v1\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n";
    const SELECTOR: &str = "model_provider = \"opencodex\"";
    fn apply(
        input: &str,
        from: CodexRoutingMode,
        to: CodexRoutingMode,
    ) -> Result<(String, ChildInjectedLedger), String> {
        let settings = HomeCodexSettings {
            fast_mode: None,
            multi_agent_mode: None,
            web_search_sidecar_enabled: true,
            subagent_defaults: None,
        };
        apply_design_b_config(
            input,
            10100,
            &std::env::current_dir().unwrap().join(CATALOG_FILENAME),
            &settings,
            None,
            to,
            StripPolicy::new(Claims::for_mode(from), Some(10100)),
        )
    }
    fn detach(input: &str) -> Result<Option<String>, String> {
        surgical_detach_config(
            input,
            &ChildInjectedLedger::default(),
            &std::env::current_dir().unwrap().join(CATALOG_FILENAME),
            StripPolicy::new(Claims::for_mode(Authless), Some(10100)),
        )
    }
    #[test]
    fn authless_exact_block_and_default_roundtrip() {
        let (auth, ledger) = apply("", Default, Authless).unwrap();
        assert_eq!(
            auth,
            format!(
                "model_catalog_json = \"{CATALOG_FILENAME}\"\n{OCX_ROUTING_MARKER_LINE}\n{SELECTOR}\n\n{BLOCK}"
            )
        );
        assert_eq!(ledger.openai_base_url, None);
        assert_eq!(ledger.experimental_realtime_ws_base_url, None);
        let (normal, _) = apply(&auth, Authless, Default).unwrap();
        assert_eq!(normal, apply("", Default, Default).unwrap().0);
        assert_eq!(apply(&normal, Default, Authless).unwrap().0, auth);
    }
    #[test]
    fn owned_unit_survives_comment_loss_bom_crlf_and_multiline_lookalikes() {
        let user = "\u{feff}note = \"\"\"\r\n[model_providers.opencodex]\r\nmodel_provider = 'openai'\r\n\"\"\"\r\n";
        let (auth, _) = apply(user, Default, Authless).unwrap();
        assert!(auth.starts_with(user));
        assert!(!auth.replace("\r\n", "").contains('\n'));
        let rewrite = auth
            .replace(&format!("{OCX_ROUTING_MARKER_LINE}\r\n"), "")
            .replace(SELECTOR, "\"model_provider\" = 'opencodex'");
        assert_eq!(detach(&rewrite).unwrap().unwrap(), user);
    }
    #[test]
    fn authless_refuses_foreign_selectors_tables_and_active_profiles() {
        for input in [
            "model_provider='openai'",
            "'model_provider'='opencodex'",
            "model_provider='external'",
            "[model_providers.opencodex]",
            "model_providers.opencodex.name='foreign'",
            "model_providers={opencodex={}}",
            "profile='x'\n[profiles.x]\nmodel_provider='openai'",
            "profile='x'\nprofiles={x={model_provider='opencodex'}}",
            &format!("{SELECTOR}\n{BLOCK}"),
        ] {
            assert!(
                apply(input, Default, Authless)
                    .unwrap_err()
                    .contains("ocx-child-conflict"),
                "{input}"
            );
        }
    }
    #[test]
    fn owned_table_requires_exact_values_and_no_profile_references() {
        let unit = format!("{SELECTOR}\n{BLOCK}");
        for input in [
            unit.replace("OpenCodex", "Edited"),
            format!("{unit}extra=true\n"),
            unit.replace("wire_api = \"responses\"", ""),
            SELECTOR.into(),
            format!("{SELECTOR}\nmodel_providers.opencodex={{name='OpenCodex'}}"),
            format!("{unit}[profiles.inactive]\nmodel_provider='opencodex'"),
            format!("profile='x'\n{unit}[profiles.x]\nmodel_provider='opencodex'"),
        ] {
            assert!(detach(&input).is_err(), "{input}");
            for next in [Default, Authless] {
                assert!(apply(&input, Authless, next).is_err(), "{input}");
            }
        }
        let changed = unit.replace(SELECTOR, "model_provider = 'openai'");
        assert_eq!(
            detach(&changed).unwrap().unwrap(),
            "model_provider = 'openai'\n"
        );
        assert_eq!(detach(BLOCK).unwrap(), None);
        assert!(apply(&changed, Authless, Authless).is_err());
    }
}

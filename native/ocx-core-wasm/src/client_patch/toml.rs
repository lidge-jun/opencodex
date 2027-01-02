//! Surgical TOML table and key patcher preserving comments, formatting,
//! `[[array]]` tables, BOM, CRLF/LF, and strict table-section boundaries.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::toml_lex::{
    HeaderKind, SourceLine, detect_eol, join_source_lines, parse_assignment_line,
    parse_table_header, split_bom, split_source_lines,
};
use super::toml_validate::validate_toml_document;
use super::{PatchError, PatchErrorCode, PatchResult, sha256_hex};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TomlKeyPath {
    #[serde(default)]
    pub table: Vec<String>,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TomlKeyUpsert {
    #[serde(default)]
    pub table: Vec<String>,
    pub key: String,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TomlTableUpsert {
    pub path: Vec<String>,
    pub value: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TomlPatchRequest {
    pub before: String,
    #[serde(default)]
    pub remove_tables: Vec<Vec<String>>,
    #[serde(default)]
    pub upsert_tables: Vec<TomlTableUpsert>,
    #[serde(default)]
    pub remove_keys: Vec<TomlKeyPath>,
    #[serde(default)]
    pub upsert_keys: Vec<TomlKeyUpsert>,
    #[serde(default)]
    pub keep_empty_tables: Vec<Vec<String>>,
    #[serde(default)]
    pub restore_absent_trailing_newline_fingerprint: Option<String>,
}

pub fn patch_toml_request(request: &TomlPatchRequest) -> Result<PatchResult, PatchError> {
    patch_toml(request)
}

pub fn patch_toml(request: &TomlPatchRequest) -> Result<PatchResult, PatchError> {
    validate_request_paths(request)?;
    let (bom, body) = split_bom(&request.before);
    let eol = detect_eol(body);
    let initial_lines = split_source_lines(body)?;
    validate_toml_document(&initial_lines)?;

    let mut work = body.to_owned();
    let mut retained: Vec<Vec<String>> = Vec::new();
    let kept_tables: HashSet<Vec<String>> = request.keep_empty_tables.iter().cloned().collect();

    if !request.remove_keys.is_empty() || !request.upsert_keys.is_empty() {
        let (next, key_retained) = apply_key_patches(
            &work,
            eol,
            &request.remove_keys,
            &request.upsert_keys,
            &kept_tables,
        )?;
        work = next;
        for r in key_retained {
            if !retained.contains(&r) {
                retained.push(r);
            }
        }
    }

    if !request.remove_tables.is_empty() || !request.upsert_tables.is_empty() {
        let (next, table_retained) = apply_table_patches(
            &work,
            eol,
            &request.remove_tables,
            &request.upsert_tables,
            &kept_tables,
        )?;
        work = next;
        for r in table_retained {
            if !retained.contains(&r) {
                retained.push(r);
            }
        }
    }

    if let Some(expected_fp) = &request.restore_absent_trailing_newline_fingerprint
        && request.upsert_keys.is_empty()
        && request.upsert_tables.is_empty()
    {
        let stripped = work
            .strip_suffix("\r\n")
            .or_else(|| work.strip_suffix('\n'));
        if let Some(candidate) = stripped {
            let full_candidate = format!("{bom}{candidate}");
            if sha256_hex(&full_candidate) == *expected_fp {
                work = candidate.to_owned();
            }
        }
    }

    let final_lines = split_source_lines(&work)?;
    validate_toml_document(&final_lines)?;

    Ok(PatchResult {
        text: format!("{bom}{work}"),
        retained,
    })
}

fn validate_request_paths(request: &TomlPatchRequest) -> Result<(), PatchError> {
    for path in &request.remove_tables {
        if path.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "TOML table removal path must not be empty",
            ));
        }
    }
    for upsert in &request.upsert_tables {
        if upsert.path.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "TOML table upsert path must not be empty",
            ));
        }
    }
    for k in &request.remove_keys {
        if k.key.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "TOML key name must not be empty",
            ));
        }
    }
    for k in &request.upsert_keys {
        if k.key.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "TOML key name must not be empty",
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct SectionInfo {
    header_idx: Option<usize>,
    path: Vec<String>,
    is_array: bool,
    body_start: usize,
    body_end: usize,
}

fn collect_sections(lines: &[SourceLine]) -> Result<Vec<SectionInfo>, PatchError> {
    let mut sections = Vec::new();
    let mut current = SectionInfo {
        header_idx: None,
        path: Vec::new(),
        is_array: false,
        body_start: 0,
        body_end: lines.len(),
    };
    for (idx, line) in lines.iter().enumerate() {
        if !line.structural {
            continue;
        }
        if let Some(header) = parse_table_header(&line.text)? {
            current.body_end = idx;
            sections.push(current);
            let (path, is_array) = match header {
                HeaderKind::Table(p) => (p, false),
                HeaderKind::Array(p) => (p, true),
            };
            current = SectionInfo {
                header_idx: Some(idx),
                path,
                is_array,
                body_start: idx + 1,
                body_end: lines.len(),
            };
        }
    }
    sections.push(current);
    Ok(sections)
}

fn assignment_end(lines: &[SourceLine], start: usize, limit: usize) -> usize {
    let mut end = start + 1;
    while end < limit && !lines[end].structural {
        end += 1;
    }
    end
}

fn check_no_dotted_or_inline_conflict(
    lines: &[SourceLine],
    sections: &[SectionInfo],
    target_table: &[String],
    target_key: Option<&str>,
) -> Result<(), PatchError> {
    if let Some(key) = target_key {
        let mut target_full = target_table.to_vec();
        target_full.push(key.to_owned());
        for section in sections {
            if section.is_array
                && (path_overlaps(&section.path, target_table)
                    || path_overlaps(&section.path, &target_full))
            {
                return Err(PatchError::new(
                    PatchErrorCode::UnsupportedLayout,
                    "owned TOML key conflicts with an array-of-tables header",
                ));
            }
            if section.header_idx.is_some() && section.path.starts_with(&target_full) {
                return Err(PatchError::new(
                    PatchErrorCode::UnsupportedLayout,
                    "owned TOML key conflicts with an existing table header",
                ));
            }
        }
    } else {
        for section in sections {
            if section.is_array && path_overlaps(&section.path, target_table) {
                return Err(PatchError::new(
                    PatchErrorCode::UnsupportedLayout,
                    "owned TOML table conflicts with an array-of-tables header",
                ));
            }
        }
    }
    for section in sections {
        for line in &lines[section.body_start..section.body_end] {
            if !line.structural {
                continue;
            }
            let Some(assign) = parse_assignment_line(&line.text)? else {
                continue;
            };
            let mut full_path = section.path.clone();
            full_path.extend(assign.path.iter().cloned());
            match target_key {
                None => {
                    if section.path.starts_with(target_table) {
                        continue;
                    }
                    if path_overlaps(&full_path, target_table) {
                        return Err(PatchError::new(
                            PatchErrorCode::UnsupportedLayout,
                            "owned TOML table is defined inline or via dotted keys",
                        ));
                    }
                }
                Some(key) => {
                    let mut target_full = target_table.to_vec();
                    target_full.push(key.to_owned());
                    let is_direct_match = section.path == target_table
                        && assign.path.len() == 1
                        && assign.path[0] == key;
                    if !is_direct_match && path_overlaps(&full_path, &target_full) {
                        return Err(PatchError::new(
                            PatchErrorCode::UnsupportedLayout,
                            "owned TOML key conflicts with dotted or inline table layout",
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn path_overlaps(a: &[String], b: &[String]) -> bool {
    let min_len = a.len().min(b.len());
    min_len > 0 && a[..min_len] == b[..min_len]
}

fn apply_key_patches(
    body: &str,
    eol: &str,
    remove_keys: &[TomlKeyPath],
    upsert_keys: &[TomlKeyUpsert],
    kept_tables: &HashSet<Vec<String>>,
) -> Result<(String, Vec<Vec<String>>), PatchError> {
    let mut text = body.to_owned();
    let mut retained = Vec::new();
    let replaced: HashSet<(&[String], &str)> = upsert_keys
        .iter()
        .map(|u| (u.table.as_slice(), u.key.as_str()))
        .collect();

    for rm in remove_keys {
        if replaced.contains(&(rm.table.as_slice(), rm.key.as_str())) {
            continue;
        }
        let mut lines = split_source_lines(&text)?;
        let sections = collect_sections(&lines)?;
        check_no_dotted_or_inline_conflict(&lines, &sections, &rm.table, Some(&rm.key))?;
        let Some(section) = sections
            .iter()
            .find(|s| !s.is_array && s.path == rm.table)
            .cloned()
        else {
            continue;
        };

        let mut drop_indices: HashSet<usize> = HashSet::new();
        for idx in section.body_start..section.body_end {
            if !lines[idx].structural {
                continue;
            }
            let Some(assign) = parse_assignment_line(&lines[idx].text)? else {
                continue;
            };
            if assign.path.len() == 1 && assign.path[0] == rm.key {
                let end = assignment_end(&lines, idx, section.body_end);
                for (line_idx, item) in lines.iter().enumerate().take(end).skip(idx) {
                    if item.has_comment {
                        return Err(PatchError::new(
                            PatchErrorCode::CommentConflict,
                            "refusing to remove TOML key with a user comment",
                        ));
                    }
                    drop_indices.insert(line_idx);
                }
            }
        }
        if drop_indices.is_empty() {
            continue;
        }

        if let Some(header_idx) = section.header_idx
            && !kept_tables.contains(&rm.table)
        {
            let mut has_other_assignment = false;
            let mut has_comment_in_section = lines[header_idx].has_comment;
            let mut trailing_end = section.body_end;
            while trailing_end > section.body_start
                && lines[trailing_end - 1].structural
                && is_blank_or_comment(&lines[trailing_end - 1].text)
            {
                trailing_end -= 1;
            }
            for (idx, item) in lines
                .iter()
                .enumerate()
                .take(trailing_end)
                .skip(section.body_start)
            {
                if drop_indices.contains(&idx) {
                    continue;
                }
                if item.has_comment {
                    has_comment_in_section = true;
                }
                if item.structural && parse_assignment_line(&item.text)?.is_some() {
                    has_other_assignment = true;
                }
            }
            if !has_other_assignment {
                if has_comment_in_section {
                    retained.push(rm.table.clone());
                } else {
                    drop_indices.insert(header_idx);
                    if header_idx > 0
                        && lines[header_idx - 1].structural
                        && lines[header_idx - 1].text.trim().is_empty()
                    {
                        drop_indices.insert(header_idx - 1);
                    }
                }
            }
        }

        lines = lines
            .into_iter()
            .enumerate()
            .filter_map(|(i, l)| (!drop_indices.contains(&i)).then_some(l))
            .collect();
        text = join_source_lines(&lines);
    }

    for up in upsert_keys {
        let mut lines = split_source_lines(&text)?;
        let sections = collect_sections(&lines)?;
        check_no_dotted_or_inline_conflict(&lines, &sections, &up.table, Some(&up.key))?;
        let rendered_val = render_toml_value(&up.value)?;
        let new_line_text = format!("{} = {rendered_val}", quote_toml_key(&up.key));

        if let Some(section) = sections
            .iter()
            .find(|s| !s.is_array && s.path == up.table)
            .cloned()
        {
            let mut found_span: Option<(usize, usize)> = None;
            for idx in section.body_start..section.body_end {
                if !lines[idx].structural {
                    continue;
                }
                let Some(assign) = parse_assignment_line(&lines[idx].text)? else {
                    continue;
                };
                if assign.path.len() == 1 && assign.path[0] == up.key {
                    let end = assignment_end(&lines, idx, section.body_end);
                    if lines[idx..end].iter().any(|item| item.has_comment) {
                        return Err(PatchError::new(
                            PatchErrorCode::CommentConflict,
                            "refusing to overwrite TOML key carrying a user comment",
                        ));
                    }
                    found_span = Some((idx, end));
                    break;
                }
            }
            if let Some((start, end)) = found_span {
                let indent: String = lines[start]
                    .text
                    .chars()
                    .take_while(|c| matches!(c, ' ' | '\t'))
                    .collect();
                let preserved_eol = lines[end - 1].eol.clone();
                lines.splice(
                    start..end,
                    std::iter::once(SourceLine {
                        text: format!("{indent}{new_line_text}"),
                        eol: preserved_eol,
                        structural: true,
                        has_comment: false,
                    }),
                );
            } else {
                let mut insert_at = section.body_end;
                while insert_at > section.body_start
                    && lines[insert_at - 1].structural
                    && is_blank_or_comment(&lines[insert_at - 1].text)
                {
                    insert_at -= 1;
                }
                if insert_at > 0 && lines[insert_at - 1].eol.is_empty() {
                    lines[insert_at - 1].eol = eol.to_owned();
                }
                lines.insert(
                    insert_at,
                    SourceLine {
                        text: new_line_text,
                        eol: eol.to_owned(),
                        structural: true,
                        has_comment: false,
                    },
                );
            }
            text = join_source_lines(&lines);
        } else {
            // Section does not exist yet: append a new `[table]` block at EOF.
            let header = format!(
                "[{}]",
                up.table
                    .iter()
                    .map(|s| quote_toml_key(s))
                    .collect::<Vec<_>>()
                    .join(".")
            );
            let block = format!("{header}{eol}{new_line_text}{eol}");
            if lines.is_empty() {
                text = block;
            } else {
                let last_has_eol = !lines[lines.len() - 1].eol.is_empty();
                let sep = if last_has_eol {
                    eol.to_owned()
                } else {
                    format!("{eol}{eol}")
                };
                text = format!("{text}{sep}{block}");
            }
        }
    }

    Ok((text, retained))
}

fn apply_table_patches(
    body: &str,
    eol: &str,
    remove_tables: &[Vec<String>],
    upsert_tables: &[TomlTableUpsert],
    kept_tables: &HashSet<Vec<String>>,
) -> Result<(String, Vec<Vec<String>>), PatchError> {
    let lines = split_source_lines(body)?;
    let sections = collect_sections(&lines)?;

    let mut owned: HashSet<Vec<String>> = HashSet::new();
    for path in remove_tables {
        check_no_dotted_or_inline_conflict(&lines, &sections, path, None)?;
        owned.insert(path.clone());
    }
    for up in upsert_tables {
        check_no_dotted_or_inline_conflict(&lines, &sections, &up.path, None)?;
        owned.insert(up.path.clone());
    }

    // Reject if an owned table path overlaps any `[[array]]` table (ancestor or descendant).
    for section in &sections {
        if section.is_array && owned.iter().any(|p| path_overlaps(&section.path, p)) {
            return Err(PatchError::new(
                PatchErrorCode::UnsupportedLayout,
                "cannot surgically patch an array-of-tables as a regular TOML table",
            ));
        }
    }

    let mut drop: HashSet<usize> = HashSet::new();
    let mut retained: Vec<Vec<String>> = Vec::new();
    let mut insert_at: Option<usize> = None;

    for section in &sections {
        let Some(header_idx) = section.header_idx else {
            continue;
        };
        if section.is_array {
            continue;
        }
        if is_under_any(&section.path, &owned) {
            insert_at.get_or_insert(header_idx);
            mark_table_drop(&lines, header_idx, section.body_end, true, &mut drop)?;
        }
    }

    // Prune explicit empty ancestor tables whose only descendants were removed.
    let mut surviving_children: HashSet<Vec<String>> = HashSet::new();
    for section in &sections {
        let Some(header_idx) = section.header_idx else {
            continue;
        };
        if drop.contains(&header_idx) {
            continue;
        }
        for depth in 1..section.path.len() {
            surviving_children.insert(section.path[..depth].to_vec());
        }
    }
    for up in upsert_tables {
        for depth in 1..up.path.len() {
            surviving_children.insert(up.path[..depth].to_vec());
        }
    }

    let mut removed_ancestors: HashSet<Vec<String>> = HashSet::new();
    for path in remove_tables {
        for depth in 1..path.len() {
            removed_ancestors.insert(path[..depth].to_vec());
        }
    }

    for section in &sections {
        let Some(header_idx) = section.header_idx else {
            continue;
        };
        if section.is_array || drop.contains(&header_idx) {
            continue;
        }
        if !removed_ancestors.contains(&section.path)
            || surviving_children.contains(&section.path)
            || kept_tables.contains(&section.path)
        {
            continue;
        }
        let has_own_keys = (section.body_start..section.body_end).any(|i| {
            lines[i].structural
                && parse_assignment_line(&lines[i].text)
                    .ok()
                    .flatten()
                    .is_some()
        });
        if has_own_keys {
            continue;
        }
        if lines[header_idx].has_comment {
            retained.push(section.path.clone());
        } else {
            mark_table_drop(&lines, header_idx, section.body_end, false, &mut drop)?;
        }
    }

    let mut kept: Vec<SourceLine> = Vec::new();
    let mut insert_kept: Option<usize> = None;
    let mut dropped_first_sep = false;

    for (idx, line) in lines.iter().enumerate() {
        if insert_at == Some(idx) {
            insert_kept = Some(kept.len());
            dropped_first_sep =
                idx > 0 && drop.contains(&(idx - 1)) && lines[idx - 1].text.trim().is_empty();
        }
        if !drop.contains(&idx) {
            kept.push(line.clone());
        }
    }

    let mut blocks = Vec::with_capacity(upsert_tables.len());
    for up in upsert_tables {
        blocks.push(render_table_block(&up.path, &up.value, eol)?);
    }

    let out = if blocks.is_empty() {
        join_source_lines(&kept)
    } else if let Some(at) = insert_kept {
        let head = &kept[..at];
        let tail = &kept[at..];
        let head_text = join_source_lines(head);
        let tail_text = join_source_lines(tail);
        let lead = if !head.is_empty() {
            if head[head.len() - 1].eol.is_empty() || dropped_first_sep {
                eol
            } else {
                ""
            }
        } else {
            ""
        };
        format!("{head_text}{lead}{}{tail_text}", blocks.join(eol))
    } else {
        let existing = join_source_lines(&kept);
        let sep = if existing.is_empty() {
            String::new()
        } else if kept[kept.len() - 1].eol.is_empty() {
            format!("{eol}{eol}")
        } else {
            eol.to_owned()
        };
        format!("{existing}{sep}{}", blocks.join(eol))
    };

    Ok((out, retained))
}

fn is_under_any(path: &[String], owned: &HashSet<Vec<String>>) -> bool {
    for depth in 1..=path.len() {
        if owned.contains(&path[..depth]) {
            return true;
        }
    }
    false
}

fn is_blank_or_comment(text: &str) -> bool {
    let t = text.trim();
    t.is_empty() || t.starts_with('#')
}

fn mark_table_drop(
    lines: &[SourceLine],
    start: usize,
    section_end: usize,
    include_body: bool,
    drop: &mut HashSet<usize>,
) -> Result<(), PatchError> {
    let mut end = start + 1;
    if include_body {
        end = section_end;
        while end > start + 1
            && lines[end - 1].structural
            && is_blank_or_comment(&lines[end - 1].text)
        {
            end -= 1;
        }
        for line in &lines[start..end] {
            if line.has_comment {
                return Err(PatchError::new(
                    PatchErrorCode::CommentConflict,
                    "refusing to remove TOML table containing a user comment",
                ));
            }
        }
    }
    for idx in start..end {
        drop.insert(idx);
    }
    if start > 0 && lines[start - 1].text.trim().is_empty() && !drop.contains(&(start - 1)) {
        drop.insert(start - 1);
    }
    Ok(())
}

pub fn quote_toml_key(key: &str) -> String {
    if !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        key.to_owned()
    } else {
        render_toml_basic_string(key)
    }
}

fn render_toml_basic_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c as u32 == 0x7F => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "\\u{:04X}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn render_toml_value(value: &Value) -> Result<String, PatchError> {
    match value {
        Value::Null => Err(PatchError::new(
            PatchErrorCode::InvalidValue,
            "TOML cannot represent null values",
        )),
        Value::Bool(b) => Ok(if *b { "true" } else { "false" }.to_owned()),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i.to_string())
            } else if let Some(u) = n.as_u64() {
                if u <= i64::MAX as u64 {
                    Ok(u.to_string())
                } else {
                    Err(PatchError::new(
                        PatchErrorCode::InvalidValue,
                        "TOML integer exceeds signed 64-bit range",
                    ))
                }
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    Err(PatchError::new(
                        PatchErrorCode::InvalidValue,
                        "TOML cannot represent non-finite float from JSON",
                    ))
                } else {
                    Ok(n.to_string())
                }
            } else {
                Err(PatchError::new(
                    PatchErrorCode::InvalidValue,
                    "unrepresentable TOML number",
                ))
            }
        }
        Value::String(s) => Ok(render_toml_basic_string(s)),
        Value::Array(items) => {
            let mut rendered = Vec::with_capacity(items.len());
            for item in items {
                rendered.push(render_toml_value(item)?);
            }
            Ok(format!("[{}]", rendered.join(", ")))
        }
        Value::Object(map) => {
            let mut entries = Vec::with_capacity(map.len());
            for (k, v) in map {
                entries.push(format!("{} = {}", quote_toml_key(k), render_toml_value(v)?));
            }
            Ok(format!("{{ {} }}", entries.join(", ")))
        }
    }
}

fn render_table_body(
    map: &Map<String, Value>,
    prefix: &str,
    eol: &str,
) -> Result<String, PatchError> {
    let mut scalars = Vec::new();
    let mut tables = Vec::new();
    for (key, value) in map {
        let quoted = quote_toml_key(key);
        let full_path = if prefix.is_empty() {
            quoted.clone()
        } else {
            format!("{prefix}.{quoted}")
        };
        if let Value::Object(child) = value {
            let child_body = render_table_body(child, &full_path, eol)?;
            let section = format!("[{full_path}]{eol}{child_body}");
            tables.push(section.trim_end_matches(['\r', '\n']).to_owned());
        } else {
            scalars.push(format!("{quoted} = {}", render_toml_value(value)?));
        }
    }
    let mut parts = Vec::new();
    if !scalars.is_empty() {
        parts.push(scalars.join(eol));
    }
    if !tables.is_empty() {
        parts.push(tables.join(&format!("{eol}{eol}")));
    }
    let joined = parts.join(&format!("{eol}{eol}"));
    if joined.is_empty() {
        Ok(String::new())
    } else {
        Ok(format!("{joined}{eol}"))
    }
}

fn render_table_block(
    path: &[String],
    value: &Map<String, Value>,
    eol: &str,
) -> Result<String, PatchError> {
    let header = path
        .iter()
        .map(|seg| quote_toml_key(seg))
        .collect::<Vec<_>>()
        .join(".");
    let body = render_table_body(value, &header, eol)?;
    Ok(format!("[{header}]{eol}{body}"))
}

//! Surgical JSON, JSONC, and JSON5 patcher preserving comments, trailing commas,
//! key order, indentation, quoting, BOM, and line endings.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::jsonc_scan::{
    JsonMember, JsonNode, JsonSource, Span, char_at, is_inline_space, is_json5_space, is_newline,
    prev_char_before, scan_json5,
};
use super::{PatchError, PatchErrorCode, PatchResult};

pub use super::jsonc_scan::MAX_JSON_NESTING;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JsonUpsert {
    pub path: Vec<String>,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JsonPatchRequest {
    pub before: String,
    #[serde(default)]
    pub remove: Vec<Vec<String>>,
    #[serde(default)]
    pub upsert: Vec<JsonUpsert>,
    #[serde(default)]
    pub keep_empty_containers: Vec<Vec<String>>,
}

pub fn patch_jsonc_request(request: &JsonPatchRequest) -> Result<PatchResult, PatchError> {
    patch_jsonc(
        &request.before,
        &request.remove,
        &request.upsert,
        &request.keep_empty_containers,
    )
}

pub fn patch_jsonc(
    before: &str,
    remove: &[Vec<String>],
    upsert: &[JsonUpsert],
    keep_empty_containers: &[Vec<String>],
) -> Result<PatchResult, PatchError> {
    for path in remove {
        if path.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "JSON remove path must not be empty",
            ));
        }
    }
    for item in upsert {
        if item.path.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidKey,
                "JSON upsert path must not be empty",
            ));
        }
    }

    let _ = scan_json5(before)?;

    let kept: HashSet<Vec<String>> = keep_empty_containers.iter().cloned().collect();
    let replaced: HashSet<&[String]> = upsert.iter().map(|u| u.path.as_slice()).collect();
    let mut retained: Vec<Vec<String>> = Vec::new();
    let mut text = before.to_owned();

    for path in remove {
        if replaced.contains(path.as_slice()) {
            continue;
        }
        let source = scan_json5(&text)?;
        text = remove_member(&source, path)?;
        for depth in (1..path.len()).rev() {
            let parent = &path[..depth];
            let source = scan_json5(&text)?;
            let Some(node) = object_at(&source, parent)? else {
                continue;
            };
            let members = node.members.as_ref().expect("object_at returns object");
            if !members.is_empty() || kept.contains(parent) {
                break;
            }
            if comments_in(
                &source,
                Span {
                    start: node.start,
                    end: node.end,
                },
            ) {
                let parent_vec = parent.to_vec();
                if !retained.contains(&parent_vec) {
                    retained.push(parent_vec);
                }
                break;
            }
            text = remove_member(&source, parent)?;
        }
    }

    for item in upsert {
        let source = scan_json5(&text)?;
        text = put_member(&source, &item.path, &item.value)?;
    }

    let _ = scan_json5(&text)?;
    Ok(PatchResult { text, retained })
}

fn object_at<'a>(
    source: &'a JsonSource<'a>,
    path: &[String],
) -> Result<Option<&'a JsonNode>, PatchError> {
    let mut node = &source.root;
    for key in path {
        let Some(member) = member_of(node, key)? else {
            return Ok(None);
        };
        node = &member.value;
    }
    if node.members.is_none() {
        return Err(PatchError::new(
            PatchErrorCode::UnsupportedLayout,
            "target JSON path traverses a non-object value",
        ));
    }
    Ok(Some(node))
}

fn member_of<'a>(node: &'a JsonNode, key: &str) -> Result<Option<&'a JsonMember>, PatchError> {
    let Some(members) = node.members.as_ref() else {
        return Err(PatchError::new(
            PatchErrorCode::UnsupportedLayout,
            "cannot index member of non-object JSON node",
        ));
    };
    let mut found = None;
    for member in members {
        if member.key == key {
            if found.is_some() {
                return Err(PatchError::new(
                    PatchErrorCode::DuplicateKey,
                    format!("duplicate key '{key}' in JSON object"),
                ));
            }
            found = Some(member);
        }
    }
    Ok(found)
}

fn comments_in(source: &JsonSource<'_>, span: Span) -> bool {
    source
        .comments
        .iter()
        .any(|c| c.start >= span.start && c.end <= span.end)
}

fn cut(text: &str, spans: &[Span]) -> String {
    let mut ordered = spans.to_vec();
    ordered.sort_by_key(|b| std::cmp::Reverse(b.start));
    let mut out = text.to_owned();
    for span in ordered {
        out.replace_range(span.start..span.end, "");
    }
    out
}

fn end_of_previous(text: &str, mut pos: usize) -> usize {
    while let Some((prev, ch)) = prev_char_before(text, pos) {
        if is_json5_space(ch) {
            pos = prev;
        } else {
            break;
        }
    }
    pos
}

fn preceding_line_comment(source: &JsonSource<'_>, pos: usize) -> Option<Span> {
    source
        .comments
        .iter()
        .copied()
        .find(|c| c.start < pos && pos <= c.end && source.text[c.start..].starts_with("//"))
}

fn own_line_indent(text: &str, pos: usize) -> Option<&str> {
    let mut start = pos;
    while let Some((prev, ch)) = prev_char_before(text, start) {
        if is_inline_space(ch) {
            start = prev;
        } else {
            break;
        }
    }
    let (_, before_ch) = prev_char_before(text, start)?;
    if is_newline(before_ch) {
        Some(&text[start..pos])
    } else {
        None
    }
}

fn line_indent(text: &str, pos: usize) -> &str {
    let mut start = pos;
    while let Some((prev, ch)) = prev_char_before(text, start) {
        if is_newline(ch) {
            break;
        }
        start = prev;
    }
    if start == 0 && text.starts_with('\u{FEFF}') {
        start = '\u{FEFF}'.len_utf8();
    }
    let mut end = start;
    while let Some(ch) = char_at(text, end) {
        if is_inline_space(ch) {
            end += ch.len_utf8();
        } else {
            break;
        }
    }
    &text[start..end]
}

fn trim_leading_ws_one_newline(s: &str) -> &str {
    let mut pos = 0;
    while let Some(ch) = char_at(s, pos) {
        if is_inline_space(ch) {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    if s[pos..].starts_with("\r\n") {
        pos += 2;
    } else if let Some(ch) = char_at(s, pos)
        && is_newline(ch)
    {
        pos += ch.len_utf8();
    }
    while let Some(ch) = char_at(s, pos) {
        if is_inline_space(ch) {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    &s[pos..]
}

fn trim_trailing_one_newline_ws(s: &str) -> &str {
    let mut end = s.len();
    while let Some((prev, ch)) = prev_char_before(s, end) {
        if is_inline_space(ch) {
            end = prev;
        } else {
            break;
        }
    }
    if s[..end].ends_with("\r\n") {
        end -= 2;
    } else if let Some((prev, ch)) = prev_char_before(s, end)
        && is_newline(ch)
    {
        end = prev;
    }
    &s[..end]
}

fn remove_only_member(text: &str, container: &JsonNode, member: &JsonMember) -> String {
    let before = &text[container.start + 1..member.key_start];
    let after_start = match member.comma {
        Some(c) => c + 1,
        None => member.value.end,
    };
    let mut after = &text[after_start..container.end - 1];
    if !before.is_empty() {
        after = trim_leading_ws_one_newline(after);
    }
    let trimmed_before = trim_trailing_one_newline_ws(before);
    format!(
        "{}{}{}{}",
        &text[..container.start + 1],
        trimmed_before,
        after,
        &text[container.end - 1..]
    )
}

fn remove_member(source: &JsonSource<'_>, path: &[String]) -> Result<String, PatchError> {
    let text = source.text;
    let Some(container) = object_at(source, &path[..path.len() - 1])? else {
        return Ok(text.to_owned());
    };
    let Some(member) = member_of(container, &path[path.len() - 1])? else {
        return Ok(text.to_owned());
    };
    if comments_in(
        source,
        Span {
            start: member.key_start,
            end: member.value.end,
        },
    ) {
        return Err(PatchError::new(
            PatchErrorCode::CommentConflict,
            "refusing to remove JSON member containing a user comment",
        ));
    }
    let members = container.members.as_ref().expect("container is object");
    if members.len() == 1
        && !comments_in(
            source,
            Span {
                start: container.start,
                end: container.end,
            },
        )
    {
        return Ok(remove_only_member(text, container, member));
    }
    let index = members
        .iter()
        .position(|m| m.key_start == member.key_start)
        .expect("member belongs to container");
    let previous = index.checked_sub(1).map(|i| &members[i]);
    let mut spans = Vec::new();
    let mut end = member.value.end;
    if let Some(comma) = member.comma {
        if end_of_previous(text, comma) == end {
            end = comma + 1;
        } else {
            spans.push(Span {
                start: comma,
                end: comma + 1,
            });
        }
    } else if let Some(prev_comma) = previous.and_then(|p| p.comma) {
        spans.push(Span {
            start: prev_comma,
            end: prev_comma + 1,
        });
    }
    let mut after = end;
    while let Some(ch) = char_at(text, after) {
        if is_inline_space(ch) {
            after += ch.len_utf8();
        } else {
            break;
        }
    }
    let before = end_of_previous(text, member.key_start);
    let ends_line = char_at(text, after).is_some_and(is_newline);
    let is_last = index == members.len() - 1;
    let line_comment = preceding_line_comment(source, before);
    if is_last && after == container.end - 1 && line_comment.is_none() {
        spans.push(Span { start: before, end });
    } else if own_line_indent(text, member.key_start).is_some() {
        if ends_line {
            let mut start = member.key_start;
            while let Some((prev, ch)) = prev_char_before(text, start) {
                if is_newline(ch) {
                    break;
                }
                start = prev;
            }
            if text[..start].ends_with("\r\n") {
                start -= 2;
            } else if let Some((prev, _)) = prev_char_before(text, start) {
                start = prev;
            }
            let cut_end = if line_comment.is_some_and(|c| c.end == start) {
                after
            } else {
                end
            };
            spans.push(Span {
                start,
                end: cut_end,
            });
        } else {
            spans.push(Span {
                start: member.key_start,
                end: after,
            });
        }
    } else if ends_line || is_last {
        spans.push(Span { start: before, end });
    } else {
        spans.push(Span {
            start: member.key_start,
            end: after,
        });
    }
    Ok(cut(text, &spans))
}

fn indent_unit<'a>(source: &'a JsonSource<'a>) -> &'a str {
    let members = source.root.members.as_ref().expect("root is object");
    members
        .first()
        .and_then(|first| own_line_indent(source.text, first.key_start))
        .filter(|indent| !indent.is_empty())
        .unwrap_or("  ")
}

fn detect_eol(text: &str) -> &'static str {
    for (idx, ch) in text.char_indices() {
        if ch == '\r' {
            return if text[idx + 1..].starts_with('\n') {
                "\r\n"
            } else {
                "\r"
            };
        }
        if ch == '\n' {
            return "\n";
        }
    }
    "\n"
}

fn render_value(value: &Value, indent: &str, unit: &str, eol: &str) -> Result<String, PatchError> {
    let pretty = serde_json::to_string_pretty(value).map_err(|_| {
        PatchError::new(
            PatchErrorCode::InvalidValue,
            "failed to serialize JSON value",
        )
    })?;
    let mut out = String::with_capacity(pretty.len());
    for (idx, line) in pretty.split('\n').enumerate() {
        if idx > 0 {
            out.push_str(eol);
            let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
            let depth = leading_spaces / 2;
            out.push_str(indent);
            for _ in 0..depth {
                out.push_str(unit);
            }
            out.push_str(&line[leading_spaces..]);
        } else {
            out.push_str(line);
        }
    }
    Ok(out)
}

fn render_compact(value: &Value) -> Result<String, PatchError> {
    serde_json::to_string(value).map_err(|_| {
        PatchError::new(
            PatchErrorCode::InvalidValue,
            "failed to serialize compact JSON value",
        )
    })
}

fn put_member(
    source: &JsonSource<'_>,
    path: &[String],
    value: &Value,
) -> Result<String, PatchError> {
    let text = source.text;
    let mut depth = path.len() - 1;
    let mut container = object_at(source, &path[..depth])?;
    while container.is_none() {
        depth -= 1;
        container = object_at(source, &path[..depth])?;
    }
    let container = container.expect("root object always exists");
    let key = &path[depth];
    let mut nested = value.clone();
    for segment in path[depth + 1..].iter().rev() {
        let mut map = Map::new();
        map.insert(segment.clone(), nested);
        nested = Value::Object(map);
    }
    let eol = detect_eol(text);
    let unit = indent_unit(source);
    let one_line = !text[container.start..container.end].chars().any(is_newline);

    if let Some(existing) = member_of(container, key)? {
        if comments_in(
            source,
            Span {
                start: existing.value.start,
                end: existing.value.end,
            },
        ) {
            return Err(PatchError::new(
                PatchErrorCode::CommentConflict,
                "refusing to replace JSON value containing a user comment",
            ));
        }
        let rendered = if one_line && existing.value.members.is_some() {
            render_compact(&nested)?
        } else {
            render_value(&nested, line_indent(text, existing.key_start), unit, eol)?
        };
        return Ok(format!(
            "{}{}{}",
            &text[..existing.value.start],
            rendered,
            &text[existing.value.end..]
        ));
    }

    let name = serde_json::to_string(key)
        .map_err(|_| PatchError::new(PatchErrorCode::InvalidKey, "failed to quote JSON key"))?;
    let members = container.members.as_ref().expect("container is object");
    let tail = end_of_previous(text, container.end - 1);
    let content_end = preceding_line_comment(source, tail)
        .map(|c| c.end)
        .unwrap_or(tail);

    let Some(last) = members.last() else {
        let outer = line_indent(text, container.start);
        let inner_indent = format!("{outer}{unit}");
        let lead = format!(
            "{eol}{inner_indent}{name}: {}",
            render_value(&nested, &inner_indent, unit, eol)?
        );
        if comments_in(
            source,
            Span {
                start: container.start,
                end: container.end,
            },
        ) {
            if one_line {
                return Ok(format!(
                    "{} {name}: {}{}",
                    &text[..content_end],
                    render_compact(&nested)?,
                    &text[content_end..]
                ));
            }
            return Ok(format!(
                "{}{}{}",
                &text[..content_end],
                lead,
                &text[content_end..]
            ));
        }
        let root_has_members = !source
            .root
            .members
            .as_ref()
            .expect("root is object")
            .is_empty();
        let minified = root_has_members && !text.trim().chars().any(is_newline);
        let inside = &text[container.start + 1..container.end - 1];
        let member = if minified {
            format!("{name}:{}", render_compact(&nested)?)
        } else if inside.is_empty() {
            format!("{lead}{eol}{outer}")
        } else {
            format!("{name}: {}", render_value(&nested, outer, unit, eol)?)
        };
        return Ok(format!(
            "{}{}{}{}",
            &text[..container.start + 1],
            member,
            inside,
            &text[container.end - 1..]
        ));
    };

    let space = if char_at(text, last.colon + 1).is_some_and(is_json5_space) {
        " "
    } else {
        ""
    };
    let indent = match own_line_indent(text, last.key_start) {
        Some(existing_indent) => existing_indent.to_owned(),
        None => format!("{}{unit}", line_indent(text, container.start)),
    };
    let trailing_comma = if last.comma.is_some() { "," } else { "" };
    let added = if one_line {
        format!(
            "{space}{name}:{space}{}{trailing_comma}",
            render_compact(&nested)?
        )
    } else {
        format!(
            "{eol}{indent}{name}: {}{trailing_comma}",
            render_value(&nested, &indent, unit, eol)?
        )
    };
    let comma_insert = if last.comma.is_none() { "," } else { "" };
    Ok(format!(
        "{}{}{}{}{}",
        &text[..last.value.end],
        comma_insert,
        &text[last.value.end..content_end],
        added,
        &text[content_end..]
    ))
}

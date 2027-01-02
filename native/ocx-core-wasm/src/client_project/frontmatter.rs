//! Pure zero-I/O SKILL.md YAML frontmatter parser and skill tree path validator.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::{ProjectError, ProjectErrorCode};

const MAX_FRONTMATTER_BYTES: usize = 64 * 1024;
const MAX_SKILL_ENTRIES: usize = 4096;
const MAX_PATH_BYTES: usize = 1024;
const MAX_PATH_SEGMENTS: usize = 64;
const MAX_SKILL_NAME_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFrontmatter {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_tools: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub metadata: BTreeMap<String, String>,
    pub body_offset: usize,
    pub body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillEntryKind {
    File,
    Directory,
    Symlink,
    Hardlink,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillPathEntry {
    pub path: String,
    #[serde(default = "default_entry_kind")]
    pub kind: SkillEntryKind,
}

fn default_entry_kind() -> SkillEntryKind {
    SkillEntryKind::File
}

pub fn is_windows_reserved_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return false;
    }
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    for prefix in ["COM", "LPT"] {
        if let Some(rest) = upper.strip_prefix(prefix) {
            if rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit() {
                return true;
            }
            if matches!(rest, "\u{00B9}" | "\u{00B2}" | "\u{00B3}") {
                return true;
            }
        }
    }
    false
}

pub fn validate_skill_name(name: &str) -> Result<(), ProjectError> {
    if name.is_empty() || name.len() > MAX_SKILL_NAME_LEN {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "skill name must be 1..=64 ASCII characters",
        ));
    }
    let bytes = name.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "skill name must start with a lowercase letter or digit",
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'-' | b'_'))
    {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "skill name contains disallowed characters",
        ));
    }
    if is_windows_reserved_name(name) {
        return Err(ProjectError::new(
            ProjectErrorCode::ReservedName,
            "skill name cannot be a Windows reserved device name",
        ));
    }
    Ok(())
}

pub fn validate_relative_path(path: &str) -> Result<Vec<String>, ProjectError> {
    if path.is_empty() || path.len() > MAX_PATH_BYTES {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "relative path must be 1..=1024 bytes",
        ));
    }
    if path.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "relative path contains disallowed control characters",
        ));
    }
    if path.starts_with('/') || path.starts_with('\\') || path.contains('\\') {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "path must be a POSIX relative path without leading slash or backslashes",
        ));
    }
    if path.ends_with('/') {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "relative path must not have a trailing slash",
        ));
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "relative path must not contain a drive prefix",
        ));
    }

    let mut segments = Vec::new();
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidPath,
                "relative path contains empty or traversal segment",
            ));
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidPath,
                "path segment must not end with a dot or space",
            ));
        }
        if segment
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidPath,
                "path segment contains Windows-disallowed characters",
            ));
        }
        if is_windows_reserved_name(segment) {
            return Err(ProjectError::new(
                ProjectErrorCode::ReservedName,
                "path segment uses a Windows reserved device name",
            ));
        }
        segments.push(segment.to_string());
        if segments.len() > MAX_PATH_SEGMENTS {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidPath,
                "relative path exceeds maximum segment depth",
            ));
        }
    }
    Ok(segments)
}

pub fn validate_skill_paths(entries: &[SkillPathEntry]) -> Result<(), ProjectError> {
    if entries.len() > MAX_SKILL_ENTRIES {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidPath,
            "skill entry list exceeds maximum count",
        ));
    }

    let mut seen_paths = HashSet::new();
    let mut file_paths = HashSet::new();
    let mut dir_prefixes: HashMap<String, String> = HashMap::new();

    for entry in entries {
        match entry.kind {
            SkillEntryKind::File | SkillEntryKind::Directory => {}
            SkillEntryKind::Symlink | SkillEntryKind::Hardlink | SkillEntryKind::Other => {
                return Err(ProjectError::new(
                    ProjectErrorCode::SymlinkNotAllowed,
                    "symlinks, hardlinks, and special entries are not allowed in skills",
                ));
            }
        }
        let segments = validate_relative_path(&entry.path)?;
        let folded = segments
            .iter()
            .map(|s| s.to_lowercase())
            .collect::<Vec<_>>()
            .join("/");
        if !seen_paths.insert(folded.clone()) {
            return Err(ProjectError::new(
                ProjectErrorCode::CaseCollision,
                "skill tree contains duplicate or case-colliding paths",
            ));
        }

        let mut folded_prefix = String::new();
        let mut cased_prefix = String::new();
        for (idx, seg) in segments.iter().enumerate() {
            if idx > 0 {
                folded_prefix.push('/');
                cased_prefix.push('/');
            }
            folded_prefix.push_str(&seg.to_lowercase());
            cased_prefix.push_str(seg);
            if idx + 1 < segments.len() {
                if let Some(existing) = dir_prefixes.get(&folded_prefix) {
                    if existing != &cased_prefix {
                        return Err(ProjectError::new(
                            ProjectErrorCode::CaseCollision,
                            "skill tree contains case-colliding directory prefixes",
                        ));
                    }
                } else {
                    dir_prefixes.insert(folded_prefix.clone(), cased_prefix.clone());
                }
            }
        }

        if entry.kind == SkillEntryKind::File {
            file_paths.insert(folded);
        } else if let Some(existing) = dir_prefixes.get(&folded) {
            if existing != &entry.path {
                return Err(ProjectError::new(
                    ProjectErrorCode::CaseCollision,
                    "skill tree contains case-colliding directory prefixes",
                ));
            }
        } else {
            dir_prefixes.insert(folded, entry.path.clone());
        }
    }

    for file in &file_paths {
        if dir_prefixes.contains_key(file) {
            return Err(ProjectError::new(
                ProjectErrorCode::CaseCollision,
                "skill tree has a file colliding with a directory prefix",
            ));
        }
    }

    Ok(())
}

struct LineSpan<'a> {
    text: &'a str,
    end_offset: usize,
}

fn split_lines_with_offsets(input: &str, start_offset: usize) -> Vec<LineSpan<'_>> {
    let mut out = Vec::new();
    let bytes = input.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        let line_start = pos;
        while pos < bytes.len() && bytes[pos] != b'\n' {
            pos += 1;
        }
        let mut line_end = pos;
        if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end -= 1;
        }
        if pos < bytes.len() && bytes[pos] == b'\n' {
            pos += 1;
        }
        out.push(LineSpan {
            text: &input[line_start..line_end],
            end_offset: start_offset + pos,
        });
    }
    out
}

fn unquote_yaml_scalar(raw: &str) -> Result<String, ProjectError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.starts_with('&') || trimmed.starts_with('*') || trimmed.starts_with('!') {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "YAML anchors, aliases, and tags are not allowed in frontmatter",
        ));
    }
    if let Some(inner) = trimmed.strip_prefix('\'') {
        let Some(body) = inner.strip_suffix('\'') else {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "unterminated single-quoted frontmatter value",
            ));
        };
        let mut out = String::with_capacity(body.len());
        let mut chars = body.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.next() == Some('\'') {
                    out.push('\'');
                } else {
                    return Err(ProjectError::new(
                        ProjectErrorCode::InvalidFrontmatter,
                        "unescaped single quote in frontmatter value",
                    ));
                }
            } else {
                out.push(c);
            }
        }
        return Ok(out);
    }
    if let Some(inner) = trimmed.strip_prefix('"') {
        let Some(body) = inner.strip_suffix('"') else {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "unterminated double-quoted frontmatter value",
            ));
        };
        let mut out = String::with_capacity(body.len());
        let mut chars = body.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    _ => {
                        return Err(ProjectError::new(
                            ProjectErrorCode::InvalidFrontmatter,
                            "unsupported escape sequence in frontmatter value",
                        ));
                    }
                }
            } else if c == '"' {
                return Err(ProjectError::new(
                    ProjectErrorCode::InvalidFrontmatter,
                    "unescaped double quote in frontmatter value",
                ));
            } else {
                out.push(c);
            }
        }
        return Ok(out);
    }
    // Strip unquoted trailing inline comment separated by whitespace.
    let mut end = trimmed.len();
    for (idx, ch) in trimmed.char_indices() {
        if ch == '#' && idx > 0 && trimmed.as_bytes()[idx - 1].is_ascii_whitespace() {
            end = idx;
            break;
        }
    }
    Ok(trimmed[..end].trim_end().to_string())
}

fn parse_inline_list(raw: &str) -> Result<Vec<String>, ProjectError> {
    let trimmed = raw.trim();
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .ok_or_else(|| {
            ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "malformed inline YAML sequence in frontmatter",
            )
        })?;
    if inner.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in inner.chars() {
        if let Some(q) = quote {
            current.push(ch);
            if q == '"' && escaped {
                escaped = false;
            } else if q == '"' && ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
            current.push(ch);
        } else if ch == ',' {
            let val = unquote_yaml_scalar(&current)?;
            if val.is_empty() {
                return Err(ProjectError::new(
                    ProjectErrorCode::InvalidFrontmatter,
                    "empty item in frontmatter list",
                ));
            }
            out.push(val);
            current.clear();
        } else {
            current.push(ch);
        }
    }
    if quote.is_some() {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "unterminated string in frontmatter list",
        ));
    }
    let val = unquote_yaml_scalar(&current)?;
    if !val.is_empty() {
        out.push(val);
    }
    Ok(out)
}

fn is_valid_yaml_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn leading_spaces(line: &str) -> Result<usize, ProjectError> {
    let mut count = 0;
    for b in line.bytes() {
        if b == b' ' {
            count += 1;
        } else if b == b'\t' {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "tabs are not allowed for YAML frontmatter indentation",
            ));
        } else {
            break;
        }
    }
    Ok(count)
}

fn parse_block_scalar(
    lines: &[LineSpan<'_>],
    idx: &mut usize,
    indicator: &str,
) -> Result<String, ProjectError> {
    let folded = indicator.starts_with('>');
    let strip = indicator.ends_with('-');
    let mut block_indent: Option<usize> = None;
    let mut collected: Vec<String> = Vec::new();
    while *idx < lines.len() {
        let line = lines[*idx].text;
        if line.trim().is_empty() {
            collected.push(String::new());
            *idx += 1;
            continue;
        }
        let indent = leading_spaces(line)?;
        if indent == 0 {
            break;
        }
        let min_indent = *block_indent.get_or_insert(indent);
        if indent < min_indent {
            break;
        }
        collected.push(line[min_indent..].to_string());
        *idx += 1;
    }
    while collected.last().is_some_and(String::is_empty) {
        collected.pop();
    }
    let mut joined = if folded {
        collected.join(" ")
    } else {
        collected.join("\n")
    };
    if !strip && !joined.is_empty() {
        joined.push('\n');
    }
    Ok(joined.trim().to_string())
}

pub fn parse_skill_frontmatter(markdown: &str) -> Result<SkillFrontmatter, ProjectError> {
    let (body_slice, bom_len) = match markdown.strip_prefix('\u{FEFF}') {
        Some(rest) => (rest, '\u{FEFF}'.len_utf8()),
        None => (markdown, 0),
    };
    let lines = split_lines_with_offsets(body_slice, bom_len);
    let Some(first) = lines.first() else {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "SKILL.md is empty",
        ));
    };
    if first.text != "---" {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "SKILL.md must begin with YAML frontmatter delimiter",
        ));
    }

    let mut closing_idx = None;
    for (i, line) in lines.iter().enumerate().skip(1) {
        if line.text == "---" || line.text == "..." {
            closing_idx = Some(i);
            break;
        }
    }
    let Some(end_idx) = closing_idx else {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "SKILL.md frontmatter is missing a closing delimiter",
        ));
    };
    let body_offset = lines[end_idx].end_offset;
    if body_offset - bom_len > MAX_FRONTMATTER_BYTES {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "SKILL.md frontmatter exceeds maximum size",
        ));
    }

    let fm_lines = &lines[1..end_idx];
    let mut seen_keys = HashSet::new();
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut license: Option<String> = None;
    let mut compatibility: Option<String> = None;
    let mut allowed_tools: Vec<String> = Vec::new();
    let mut metadata: BTreeMap<String, String> = BTreeMap::new();

    let mut idx = 0;
    while idx < fm_lines.len() {
        let raw_line = fm_lines[idx].text;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            idx += 1;
            continue;
        }
        let indent = leading_spaces(raw_line)?;
        if indent != 0 {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "unexpected indentation in SKILL.md frontmatter",
            ));
        }
        let Some((raw_key, raw_val)) = raw_line.split_once(':') else {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "frontmatter line must be a key: value mapping",
            ));
        };
        let key = raw_key.trim();
        if !is_valid_yaml_key(key) {
            return Err(ProjectError::new(
                ProjectErrorCode::InvalidFrontmatter,
                "frontmatter key contains disallowed characters",
            ));
        }
        let canonical_key = if key == "allowed_tools" {
            "allowed-tools"
        } else {
            key
        };
        if !seen_keys.insert(canonical_key.to_string()) {
            return Err(ProjectError::new(
                ProjectErrorCode::DuplicateKey,
                "duplicate key in SKILL.md frontmatter",
            ));
        }
        let val_trimmed = raw_val.trim();
        idx += 1;

        match key {
            "name" | "description" | "license" | "compatibility" => {
                let parsed = if matches!(val_trimmed, "|" | "|-" | ">" | ">-") {
                    parse_block_scalar(fm_lines, &mut idx, val_trimmed)?
                } else {
                    unquote_yaml_scalar(val_trimmed)?
                };
                match key {
                    "name" => name = Some(parsed),
                    "description" => description = Some(parsed),
                    "license" => license = Some(parsed),
                    "compatibility" => compatibility = Some(parsed),
                    _ => {}
                }
            }
            "allowed-tools" | "allowed_tools" => {
                if val_trimmed.starts_with('[') {
                    allowed_tools = parse_inline_list(val_trimmed)?;
                } else if !val_trimmed.is_empty() {
                    let single = unquote_yaml_scalar(val_trimmed)?;
                    allowed_tools = single.split_whitespace().map(str::to_string).collect();
                } else {
                    let mut list_indent: Option<usize> = None;
                    while idx < fm_lines.len() {
                        let sub = fm_lines[idx].text;
                        if sub.trim().is_empty() || sub.trim_start().starts_with('#') {
                            idx += 1;
                            continue;
                        }
                        let sub_indent = leading_spaces(sub)?;
                        if sub_indent == 0 {
                            break;
                        }
                        let expected = *list_indent.get_or_insert(sub_indent);
                        if sub_indent != expected {
                            return Err(ProjectError::new(
                                ProjectErrorCode::InvalidFrontmatter,
                                "inconsistent indentation under allowed-tools",
                            ));
                        }
                        let Some(item) = sub.trim_start().strip_prefix('-') else {
                            return Err(ProjectError::new(
                                ProjectErrorCode::InvalidFrontmatter,
                                "expected YAML list item under allowed-tools",
                            ));
                        };
                        let val = unquote_yaml_scalar(item)?;
                        if val.is_empty() {
                            return Err(ProjectError::new(
                                ProjectErrorCode::InvalidFrontmatter,
                                "empty item in allowed-tools list",
                            ));
                        }
                        allowed_tools.push(val);
                        idx += 1;
                    }
                }
            }
            "metadata" => {
                if !val_trimmed.is_empty() {
                    return Err(ProjectError::new(
                        ProjectErrorCode::InvalidFrontmatter,
                        "metadata must be a nested YAML mapping",
                    ));
                }
                let mut meta_indent: Option<usize> = None;
                while idx < fm_lines.len() {
                    let sub = fm_lines[idx].text;
                    if sub.trim().is_empty() || sub.trim_start().starts_with('#') {
                        idx += 1;
                        continue;
                    }
                    let sub_indent = leading_spaces(sub)?;
                    if sub_indent == 0 {
                        break;
                    }
                    let expected = *meta_indent.get_or_insert(sub_indent);
                    if sub_indent != expected {
                        return Err(ProjectError::new(
                            ProjectErrorCode::InvalidFrontmatter,
                            "nested or inconsistently indented YAML is not allowed under metadata",
                        ));
                    }
                    let Some((mk, mv)) = sub.trim_start().split_once(':') else {
                        return Err(ProjectError::new(
                            ProjectErrorCode::InvalidFrontmatter,
                            "metadata entry must be a key: value mapping",
                        ));
                    };
                    let mk = mk.trim();
                    if !is_valid_yaml_key(mk) {
                        return Err(ProjectError::new(
                            ProjectErrorCode::InvalidFrontmatter,
                            "metadata key contains disallowed characters",
                        ));
                    }
                    if metadata.contains_key(mk) {
                        return Err(ProjectError::new(
                            ProjectErrorCode::DuplicateKey,
                            "duplicate key in frontmatter metadata",
                        ));
                    }
                    metadata.insert(mk.to_string(), unquote_yaml_scalar(mv)?);
                    idx += 1;
                }
            }
            _ => {
                return Err(ProjectError::new(
                    ProjectErrorCode::UnknownKey,
                    "SKILL.md frontmatter contains an unknown key",
                ));
            }
        }
    }

    let name = name.ok_or_else(|| {
        ProjectError::new(
            ProjectErrorCode::MissingField,
            "SKILL.md frontmatter requires name",
        )
    })?;
    validate_skill_name(&name)?;

    let description = description.ok_or_else(|| {
        ProjectError::new(
            ProjectErrorCode::MissingField,
            "SKILL.md frontmatter requires description",
        )
    })?;
    if description.trim().is_empty() {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidFrontmatter,
            "SKILL.md frontmatter description must be non-empty",
        ));
    }

    Ok(SkillFrontmatter {
        name,
        description,
        license,
        compatibility,
        allowed_tools,
        metadata,
        body_offset,
        body: markdown[body_offset..].to_string(),
    })
}

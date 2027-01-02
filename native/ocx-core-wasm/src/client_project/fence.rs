//! Pure prompt section fence inserter, updater, and remover.
//!
//! Uses `<!-- opencodex:begin prompt=<id> -->` and `<!-- opencodex:end -->`
//! while preserving surrounding UTF-8 bytes and guaranteeing 0-byte diff
//! round-trip removal (including EOF-newline provenance).

use serde::{Deserialize, Serialize};

use crate::client_patch::sha256_hex;

use super::{ProjectError, ProjectErrorCode};

const BEGIN_PREFIX: &str = "<!-- opencodex:begin prompt=";
const BEGIN_SUFFIX: &str = " -->";
const END_MARKER: &str = "<!-- opencodex:end -->";
const MAX_PROMPT_ID_LEN: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptFence {
    pub id: String,
    pub start: usize,
    pub end: usize,
    pub content_start: usize,
    pub content_end: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FenceOperation {
    Upsert,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FenceRequest {
    pub text: String,
    pub id: String,
    pub op: FenceOperation,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub absent_eof_newline_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FenceResult {
    pub text: String,
    pub changed: bool,
}

pub fn validate_prompt_id(id: &str) -> Result<(), ProjectError> {
    if id.is_empty() || id.len() > MAX_PROMPT_ID_LEN {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "prompt id must be 1..=128 ASCII characters",
        ));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "prompt id contains disallowed characters",
        ));
    }
    Ok(())
}

fn dominant_eol(text: &str) -> &'static str {
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                crlf += 1;
            } else {
                lf += 1;
            }
        }
    }
    if crlf > lf { "\r\n" } else { "\n" }
}

fn strip_line_ending(line: &str) -> &str {
    let line = line.strip_suffix('\n').unwrap_or(line);
    line.strip_suffix('\r').unwrap_or(line)
}

fn parse_begin_marker(line_without_eol: &str) -> Result<Option<String>, ProjectError> {
    let trimmed = line_without_eol.trim_start_matches('\u{FEFF}');
    if let Some(rest) = trimmed.strip_prefix(BEGIN_PREFIX) {
        let Some(id) = rest.strip_suffix(BEGIN_SUFFIX) else {
            return Err(ProjectError::new(
                ProjectErrorCode::MalformedFence,
                "malformed opencodex prompt begin marker",
            ));
        };
        validate_prompt_id(id)?;
        return Ok(Some(id.to_string()));
    }
    if trimmed.contains("<!-- opencodex:begin") {
        return Err(ProjectError::new(
            ProjectErrorCode::MalformedFence,
            "malformed opencodex prompt begin marker",
        ));
    }
    Ok(None)
}

fn is_end_marker(line_without_eol: &str) -> Result<bool, ProjectError> {
    let trimmed = line_without_eol.trim_start_matches('\u{FEFF}');
    if trimmed == END_MARKER {
        return Ok(true);
    }
    if trimmed.contains("<!-- opencodex:end") {
        return Err(ProjectError::new(
            ProjectErrorCode::MalformedFence,
            "malformed opencodex prompt end marker",
        ));
    }
    Ok(false)
}

pub fn find_prompt_fences(text: &str) -> Result<Vec<PromptFence>, ProjectError> {
    let mut fences = Vec::new();
    let mut open: Option<(String, usize, usize)> = None;

    let mut offset = 0usize;
    let bytes = text.as_bytes();
    while offset < bytes.len() {
        let line_start = offset;
        while offset < bytes.len() && bytes[offset] != b'\n' {
            offset += 1;
        }
        if offset < bytes.len() && bytes[offset] == b'\n' {
            offset += 1;
        }
        let line_end = offset;
        let line = &text[line_start..line_end];
        let bare = strip_line_ending(line);

        if let Some(id) = parse_begin_marker(bare)? {
            if open.is_some() {
                return Err(ProjectError::new(
                    ProjectErrorCode::MalformedFence,
                    "nested opencodex prompt fence is not allowed",
                ));
            }
            let effective_start = if line_start == 0 && line.starts_with('\u{FEFF}') {
                '\u{FEFF}'.len_utf8()
            } else {
                line_start
            };
            open = Some((id, effective_start, line_end));
        } else if is_end_marker(bare)? {
            let Some((id, start, content_start)) = open.take() else {
                return Err(ProjectError::new(
                    ProjectErrorCode::MalformedFence,
                    "orphan opencodex prompt end marker",
                ));
            };
            fences.push(PromptFence {
                id,
                start,
                end: line_end,
                content_start,
                content_end: line_start,
            });
        }
    }

    if open.is_some() {
        return Err(ProjectError::new(
            ProjectErrorCode::MalformedFence,
            "unclosed opencodex prompt fence",
        ));
    }

    Ok(fences)
}

fn validate_content_no_markers(content: &str) -> Result<(), ProjectError> {
    if content.contains("<!-- opencodex:begin") || content.contains("<!-- opencodex:end") {
        return Err(ProjectError::new(
            ProjectErrorCode::InvalidField,
            "prompt content must not contain opencodex fence markers",
        ));
    }
    Ok(())
}

fn normalize_content_eol(content: &str, eol: &str) -> String {
    let trimmed = content.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return String::new();
    }
    if eol == "\r\n" {
        trimmed.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        trimmed.replace("\r\n", "\n")
    }
}

fn render_block(id: &str, content: &str, eol: &str, trailing_eol: bool) -> String {
    let normalized = normalize_content_eol(content, eol);
    let mut block = String::new();
    block.push_str(BEGIN_PREFIX);
    block.push_str(id);
    block.push_str(BEGIN_SUFFIX);
    block.push_str(eol);
    if !normalized.is_empty() {
        block.push_str(&normalized);
        block.push_str(eol);
    }
    block.push_str(END_MARKER);
    if trailing_eol {
        block.push_str(eol);
    }
    block
}

fn find_unique_fence<'a>(
    fences: &'a [PromptFence],
    id: &str,
) -> Result<Option<&'a PromptFence>, ProjectError> {
    let mut matched = None;
    for fence in fences {
        if fence.id == id {
            if matched.is_some() {
                return Err(ProjectError::new(
                    ProjectErrorCode::DuplicateFence,
                    "duplicate opencodex prompt fence for the same id",
                ));
            }
            matched = Some(fence);
        }
    }
    Ok(matched)
}

pub fn upsert_prompt_fence(
    text: &str,
    id: &str,
    content: &str,
) -> Result<FenceResult, ProjectError> {
    validate_prompt_id(id)?;
    validate_content_no_markers(content)?;
    let fences = find_prompt_fences(text)?;
    let eol = dominant_eol(text);

    if let Some(existing) = find_unique_fence(&fences, id)? {
        let had_trailing_eol = text[existing.start..existing.end].ends_with('\n');
        let replacement = render_block(id, content, eol, had_trailing_eol);
        if text[existing.start..existing.end] == replacement {
            return Ok(FenceResult {
                text: text.to_string(),
                changed: false,
            });
        }
        let mut out =
            String::with_capacity(text.len() - (existing.end - existing.start) + replacement.len());
        out.push_str(&text[..existing.start]);
        out.push_str(&replacement);
        out.push_str(&text[existing.end..]);
        return Ok(FenceResult {
            text: out,
            changed: true,
        });
    }

    let block = render_block(id, content, eol, true);
    let mut out = String::with_capacity(text.len() + block.len() + eol.len());
    out.push_str(text);
    if !text.is_empty() && text != "\u{FEFF}" && !text.ends_with('\n') {
        out.push_str(eol);
    }
    out.push_str(&block);
    Ok(FenceResult {
        text: out,
        changed: true,
    })
}

pub fn remove_prompt_fence(
    text: &str,
    id: &str,
    absent_eof_newline_fingerprint: Option<&str>,
) -> Result<FenceResult, ProjectError> {
    validate_prompt_id(id)?;
    let fences = find_prompt_fences(text)?;

    let Some(existing) = find_unique_fence(&fences, id)? else {
        return Ok(FenceResult {
            text: text.to_string(),
            changed: false,
        });
    };

    let at_eof = existing.end == text.len();
    let mut out = String::with_capacity(text.len() - (existing.end - existing.start));
    out.push_str(&text[..existing.start]);
    out.push_str(&text[existing.end..]);

    if at_eof && let Some(expected_fp) = absent_eof_newline_fingerprint {
        let candidate = if let Some(stripped) = out.strip_suffix("\r\n") {
            Some(stripped)
        } else {
            out.strip_suffix('\n')
        };
        if let Some(stripped) = candidate
            && sha256_hex(stripped) == expected_fp
        {
            out.truncate(stripped.len());
        }
    }

    Ok(FenceResult {
        text: out,
        changed: true,
    })
}

pub fn apply_prompt_fence(req: &FenceRequest) -> Result<FenceResult, ProjectError> {
    match req.op {
        FenceOperation::Upsert => {
            let Some(content) = req.content.as_deref() else {
                return Err(ProjectError::new(
                    ProjectErrorCode::MissingField,
                    "upsert fence operation requires content",
                ));
            };
            upsert_prompt_fence(&req.text, &req.id, content)
        }
        FenceOperation::Remove => remove_prompt_fence(
            &req.text,
            &req.id,
            req.absent_eof_newline_fingerprint.as_deref(),
        ),
    }
}

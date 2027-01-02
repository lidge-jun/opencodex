//! Static Code Mode helper extraction and safe validation-command grammar.

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::budget::hex_encode;

const MAX_COMMAND_CHARS: usize = 4_096;
const MAX_EXEC_SOURCE_CHARS: usize = 24_000;

#[derive(Debug, Clone)]
pub(crate) struct ValidationCommand {
    pub(crate) command: String,
    pub(crate) fingerprint: String,
    pub(crate) invoked_at: usize,
}

pub(crate) fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hex_encode(&hasher.finalize())
}

/// Recognize one statically declared Code Mode helper without executing JS.
pub fn advisor_evidence_tool(
    name: &str,
    args: &serde_json::Map<String, Value>,
) -> (String, serde_json::Map<String, Value>) {
    let tool = split_tool_leaf(name).to_owned();
    if tool != "exec" {
        return (tool, args.clone());
    }
    let Some(raw_input) = args.get("input").and_then(Value::as_str) else {
        return (tool, args.clone());
    };
    if raw_input.chars().count() > MAX_EXEC_SOURCE_CHARS {
        return (tool, args.clone());
    }
    let source = strip_exec_pragma(raw_input).trim();
    let Some((helper, literal)) = extract_static_helper_call(source) else {
        return (tool, args.clone());
    };
    let normalized = quote_bare_object_keys(literal);
    let Ok(payload) = serde_json::from_str::<Value>(&normalized) else {
        return (tool, args.clone());
    };
    if helper == "apply_patch"
        && let Some(patch_text) = payload.as_str()
    {
        let mut out = serde_json::Map::new();
        out.insert("input".to_owned(), Value::String(patch_text.to_owned()));
        return (helper.to_owned(), out);
    }
    if let Value::Object(map) = payload {
        return (helper.to_owned(), map);
    }
    (tool, args.clone())
}

fn split_tool_leaf(name: &str) -> &str {
    let mut best = name;
    for sep in [".", "__", "/"] {
        if let Some((_, tail)) = best.rsplit_once(sep) {
            best = tail;
        }
    }
    best
}

fn strip_exec_pragma(input: &str) -> &str {
    let trimmed_start = input.trim_start();
    if trimmed_start.starts_with("// @exec:")
        && let Some(nl) = trimmed_start.find('\n')
    {
        return &trimmed_start[nl + 1..];
    }
    input
}

fn extract_static_helper_call(source: &str) -> Option<(&str, &str)> {
    let body = source.strip_suffix(';').unwrap_or(source).trim();
    if let Some(inner) = body.strip_prefix("text(await tools.")
        && let Some(args_wrapped) = inner.strip_suffix("))")
    {
        return split_helper_and_literal(args_wrapped);
    }
    let rest = body
        .strip_prefix("const ")
        .or_else(|| body.strip_prefix("let "))?;
    let eq = rest.find('=')?;
    let var = rest[..eq].trim();
    if !is_js_ident(var) {
        return None;
    }
    let call_part = rest[eq + 1..].trim().strip_prefix("await tools.")?;
    let semi = call_part.rfind(");")?;
    if call_part[semi + 2..].trim() != format!("text({var})") {
        return None;
    }
    split_helper_and_literal(&call_part[..semi])
}

fn split_helper_and_literal(raw: &str) -> Option<(&str, &str)> {
    let paren = raw.find('(')?;
    let helper = &raw[..paren];
    if !matches!(helper, "exec_command" | "write_stdin" | "apply_patch") {
        return None;
    }
    Some((helper, &raw[paren + 1..]))
}

fn is_js_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_' || first == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn quote_bare_object_keys(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(&input[start..i]);
            continue;
        }
        let b = bytes[i];
        if b.is_ascii_alphabetic() || b == b'_' || b == b'$' {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            let ident = &input[start..i];
            let mut look = i;
            while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < bytes.len() && bytes[look] == b':' {
                out.push('"');
                out.push_str(ident);
                out.push('"');
            } else {
                out.push_str(ident);
            }
            continue;
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Small safe validation-command grammar matching `src/advisor/evidence.ts`.
pub(crate) fn parse_validation_command(
    args: &serde_json::Map<String, Value>,
    invoked_at: usize,
) -> Option<ValidationCommand> {
    let input = args.get("cmd").or_else(|| args.get("command"))?;
    let raw = match input {
        Value::String(s) => s.clone(),
        Value::Array(arr) => {
            let mut parts = Vec::with_capacity(arr.len());
            for item in arr {
                parts.push(serde_json::to_string(item.as_str()?).ok()?);
            }
            parts.join(" ")
        }
        _ => return None,
    };
    if raw.chars().count() > MAX_COMMAND_CHARS
        || raw
            .bytes()
            .any(|b| matches!(b, b'\n' | b'\r' | b';' | b'|' | b'<' | b'>' | b'`' | b'$'))
    {
        return None;
    }
    let mut command = raw.trim().to_owned();
    let mut cwd = args
        .get("workdir")
        .or_else(|| args.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    if let Some((cd_target, rest)) = parse_leading_cd(&command) {
        cwd.push('/');
        cwd.push_str(cd_target);
        command = rest.to_owned();
    }
    if command.contains('&') {
        return None;
    }
    let tokens = tokenize_quoted_command(&command)?;
    let words: Vec<String> = tokens
        .into_iter()
        .map(|tok| strip_matching_quotes(&tok).to_owned())
        .collect();
    let executable = words.first()?.rsplit(['/', '\\']).next()?;
    let rest = words[1..].join(" ");
    if !is_validation_invocation(executable, &rest) {
        return None;
    }
    let fp_payload = serde_json::to_string(&(cwd, words)).ok()?;
    Some(ValidationCommand {
        command: raw,
        fingerprint: sha256_hex(&fp_payload),
        invoked_at,
    })
}

fn parse_leading_cd(command: &str) -> Option<(&str, &str)> {
    let rest = command.strip_prefix("cd")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim_start();
    let (target, after_target) = if let Some(inner) = rest.strip_prefix('"') {
        let end = inner.find('"')?;
        (&inner[..end], &inner[end + 1..])
    } else if let Some(inner) = rest.strip_prefix('\'') {
        let end = inner.find('\'')?;
        (&inner[..end], &inner[end + 1..])
    } else {
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '&')
            .unwrap_or(rest.len());
        if end == 0 {
            return None;
        }
        (&rest[..end], &rest[end..])
    };
    let after_amp = after_target.trim_start().strip_prefix("&&")?.trim_start();
    (!after_amp.is_empty()).then_some((target, after_amp))
}

fn tokenize_quoted_command(command: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    let bytes = command.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b {
                i += 1;
            }
            if i >= bytes.len() {
                return None;
            }
            i += 1;
            if i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                return None;
            }
            tokens.push(command[start..i].to_owned());
        } else {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                if bytes[i] == b'"' || bytes[i] == b'\'' {
                    return None;
                }
                i += 1;
            }
            tokens.push(command[start..i].to_owned());
        }
    }
    (!tokens.is_empty()).then_some(tokens)
}

fn strip_matching_quotes(token: &str) -> &str {
    token
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| token.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(token)
}

fn is_validation_invocation(executable: &str, rest: &str) -> bool {
    if matches!(executable, "pytest" | "tsc" | "eslint") {
        return true;
    }
    if matches!(executable, "bun" | "npm" | "pnpm" | "yarn") {
        let stripped = rest.strip_prefix("run ").map_or(rest, str::trim_start);
        for cmd in ["test", "typecheck", "lint", "check", "build"] {
            if let Some(after) = stripped.strip_prefix(cmd)
                && (after.is_empty()
                    || after.starts_with(':')
                    || after.starts_with(char::is_whitespace))
            {
                return true;
            }
        }
        for prefix in ["x tsc", "x eslint", "exec tsc", "exec eslint"] {
            if let Some(after) = rest.strip_prefix(prefix)
                && (after.is_empty() || after.starts_with(char::is_whitespace))
            {
                return true;
            }
        }
        return false;
    }
    if matches!(executable, "python" | "python3") {
        return rest
            .strip_prefix("-m pytest")
            .is_some_and(|a| a.is_empty() || a.starts_with(char::is_whitespace));
    }
    if executable == "cargo" {
        return ["test", "check", "clippy", "build"].iter().any(|sub| {
            rest.strip_prefix(sub)
                .is_some_and(|a| a.is_empty() || a.starts_with(char::is_whitespace))
        });
    }
    if executable == "go" {
        return ["test", "vet"].iter().any(|sub| {
            rest.strip_prefix(sub)
                .is_some_and(|a| a.is_empty() || a.starts_with(char::is_whitespace))
        });
    }
    false
}

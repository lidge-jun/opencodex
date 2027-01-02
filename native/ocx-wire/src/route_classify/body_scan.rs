use std::collections::{BTreeSet, HashMap, HashSet};

use crate::ir::{ProtocolFeature, Wire};
use crate::json_doc::{JsString, JsonObject, JsonValue};

const ANTHROPIC_REASONING_DETAIL_FORMAT: &str = "anthropic-claude-v1";
const ADVISOR_SERVER_TOOL_NAME: &str = "advisor";

pub(crate) fn is_likely_real_anthropic_thinking_signature(sig: &str) -> bool {
    if sig.len() < 16 {
        return false;
    }
    let lower = sig.to_ascii_lowercase();
    for prefix in [
        "fc",
        "call",
        "msg",
        "rs",
        "resp",
        "reasoning",
        "item",
        "ws",
        "tool",
        "func",
        "function",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && (rest.starts_with('-') || rest.starts_with('_'))
        {
            return false;
        }
    }
    sig.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'=' | b'-'))
}

fn is_anthropic_signed_reasoning_text(detail: &JsonObject) -> bool {
    if detail.get("type").and_then(JsonValue::as_str) != Some("reasoning.text") {
        return false;
    }
    if let Some(fmt_val) = detail.get("format")
        && fmt_val.as_str() != Some(ANTHROPIC_REASONING_DETAIL_FORMAT)
    {
        return false;
    }
    if detail.get("text").and_then(JsonValue::as_js_str).is_none() {
        return false;
    }
    detail
        .get("signature")
        .and_then(JsonValue::as_str)
        .is_some_and(is_likely_real_anthropic_thinking_signature)
}

pub(crate) fn chat_body_carries_anthropic_reasoning_state(body: &JsonObject) -> bool {
    let Some(messages) = body.get("messages").and_then(JsonValue::as_array) else {
        return false;
    };
    messages.iter().any(|msg| {
        msg.as_object()
            .and_then(|obj| obj.get("reasoning_details"))
            .and_then(JsonValue::as_array)
            .is_some_and(|details| {
                details.iter().any(|d| {
                    d.as_object().is_some_and(|detail| {
                        detail.get("format").and_then(JsonValue::as_str)
                            == Some(ANTHROPIC_REASONING_DETAIL_FORMAT)
                            || is_anthropic_signed_reasoning_text(detail)
                    })
                })
            })
    })
}

pub(crate) fn chat_body_carries_google_opaque_state(body: &JsonObject) -> bool {
    let Some(messages) = body.get("messages").and_then(JsonValue::as_array) else {
        return false;
    };
    messages.iter().any(|msg| {
        msg.as_object()
            .and_then(|obj| obj.get("tool_calls"))
            .and_then(JsonValue::as_array)
            .is_some_and(|calls| {
                calls.iter().any(|call| {
                    call.as_object()
                        .is_some_and(|c| c.contains_key("extra_content"))
                })
            })
    })
}

fn non_empty_str(val: Option<&JsonValue>) -> bool {
    val.and_then(JsonValue::as_js_str)
        .is_some_and(|s| !s.is_empty())
}

fn chat_part_is_image(part: &JsonObject) -> bool {
    match part.get("type").and_then(JsonValue::as_str) {
        Some("image_url") => match part.get("image_url") {
            Some(JsonValue::String(s)) => !s.is_empty(),
            Some(JsonValue::Object(obj)) => non_empty_str(obj.get("url")),
            _ => false,
        },
        Some("image") => {
            if non_empty_str(part.get("data")) {
                return true;
            }
            if let Some(source) = part.get("source").and_then(JsonValue::as_object) {
                match source.get("type").and_then(JsonValue::as_str) {
                    Some("base64") => return non_empty_str(source.get("data")),
                    Some("url") => return non_empty_str(source.get("url")),
                    _ => {}
                }
            }
            false
        }
        _ => false,
    }
}

pub(crate) fn chat_body_carries_tool_result_image(body: &JsonObject) -> bool {
    let Some(messages) = body.get("messages").and_then(JsonValue::as_array) else {
        return false;
    };
    messages.iter().any(|msg| {
        let Some(obj) = msg.as_object() else {
            return false;
        };
        if !matches!(
            obj.get("role").and_then(JsonValue::as_str),
            Some("tool" | "function")
        ) {
            return false;
        }
        obj.get("content")
            .and_then(JsonValue::as_array)
            .is_some_and(|parts| {
                parts
                    .iter()
                    .any(|p| p.as_object().is_some_and(chat_part_is_image))
            })
    })
}

pub(crate) fn chat_body_carries_image(body: &JsonObject) -> bool {
    let Some(messages) = body.get("messages").and_then(JsonValue::as_array) else {
        return false;
    };
    messages.iter().any(|msg| {
        msg.as_object()
            .and_then(|obj| obj.get("content"))
            .and_then(JsonValue::as_array)
            .is_some_and(|parts| {
                parts
                    .iter()
                    .any(|p| p.as_object().is_some_and(chat_part_is_image))
            })
    })
}

pub(crate) fn chat_body_has_hosted_tool(body: &JsonObject) -> bool {
    let Some(tools) = body.get("tools").and_then(JsonValue::as_array) else {
        return false;
    };
    tools.iter().any(|tool| {
        tool.as_object().is_some_and(|t| {
            matches!(
                t.get("type").and_then(JsonValue::as_str),
                Some("web_search" | "web_search_preview" | "image_generation")
            )
        })
    })
}

fn is_claude_web_search_tool_name(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed == "WebSearch"
        || trimmed
            .get(..10)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("web_search"))
}

pub(crate) fn web_search_sidecar_may_engage(body: &JsonObject, sidecar_enabled: bool) -> bool {
    if !sidecar_enabled {
        return false;
    }
    let Some(tools) = body.get("tools").and_then(JsonValue::as_array) else {
        return false;
    };
    let declared = tools.iter().any(|tool| {
        tool.as_object()
            .and_then(|t| t.get("type"))
            .and_then(JsonValue::as_str)
            .is_some_and(|kind| kind.starts_with("web_search"))
    });
    if !declared {
        return false;
    }
    if let Some(choice) = body.get("tool_choice").and_then(JsonValue::as_object) {
        match choice.get("type").and_then(JsonValue::as_str) {
            Some("none") => return false,
            Some("tool") => {
                return choice
                    .get("name")
                    .and_then(JsonValue::as_str)
                    .is_some_and(is_claude_web_search_tool_name);
            }
            _ => {}
        }
    }
    true
}

pub(crate) fn claude_family_version(model_id: &str) -> Option<(String, u32, u32)> {
    let bytes = model_id.as_bytes();
    let mut start = 0;
    while start < bytes.len() {
        let rest = &model_id[start..];
        let lower_prefix = rest
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("claude-"));
        if lower_prefix {
            let after_claude = &rest[7..];
            let fam_end = after_claude
                .bytes()
                .take_while(|b| b.is_ascii_alphabetic())
                .count();
            if fam_end > 0 && after_claude.as_bytes().get(fam_end) == Some(&b'-') {
                let family = after_claude[..fam_end].to_ascii_lowercase();
                let after_dash = &after_claude[fam_end + 1..];
                let maj_end = after_dash
                    .bytes()
                    .take_while(|b| b.is_ascii_digit())
                    .count();
                if maj_end > 0 {
                    let major = after_dash[..maj_end].parse::<u32>().unwrap_or(u32::MAX);
                    let after_maj = &after_dash[maj_end..];
                    let minor = if let Some(after_sep) = after_maj
                        .strip_prefix('.')
                        .or_else(|| after_maj.strip_prefix('-'))
                    {
                        let min_digits =
                            after_sep.bytes().take_while(|b| b.is_ascii_digit()).count();
                        if (1..=2).contains(&min_digits) {
                            after_sep[..min_digits].parse::<u32>().ok()?
                        } else {
                            0
                        }
                    } else {
                        0
                    };
                    return Some((family, major, minor));
                }
            }
        }
        match rest.find('/') {
            Some(slash) => start += slash + 1,
            None => break,
        }
    }
    None
}

fn at_least(major: u32, minor: u32, min_major: u32, min_minor: u32) -> bool {
    major > min_major || (major == min_major && minor >= min_minor)
}

pub(crate) fn rejects_forced_tool_choice(model_id: &str) -> bool {
    let Some((family, major, minor)) = claude_family_version(model_id) else {
        return false;
    };
    match family.as_str() {
        "opus" => at_least(major, minor, 5, 5),
        "fable" => at_least(major, minor, 5, 1),
        "sonnet" => at_least(major, minor, 5, 5),
        _ => false,
    }
}

pub(crate) fn is_opencode_1_user_agent(user_agent: Option<&str>) -> bool {
    let Some(ua) = user_agent else {
        return false;
    };
    let Some(rest) = ua.strip_prefix("opencode/1") else {
        return false;
    };
    let token = rest
        .split(|c: char| c.is_whitespace() || c == '\x0b')
        .next()
        .unwrap_or("");
    let bytes = token.as_bytes();
    let mut pos = 0;
    for _ in 0..2 {
        if bytes.get(pos) == Some(&b'.') {
            pos += 1;
            let start = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                pos += 1;
            }
            if pos == start {
                return false;
            }
        } else {
            break;
        }
    }
    if pos == bytes.len() {
        return true;
    }
    if matches!(bytes[pos], b'-' | b'+') {
        pos += 1;
        return pos < bytes.len()
            && bytes[pos..]
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'));
    }
    false
}

fn is_anthropic_client_tool_type(tool_type: Option<&JsonValue>) -> bool {
    let Some(val) = tool_type else {
        return true;
    };
    let Some(kind) = val.as_str() else {
        return false;
    };
    kind == "custom"
        || kind.starts_with("bash_")
        || kind.starts_with("text_editor_")
        || kind.starts_with("computer_")
        || kind.starts_with("memory_")
}

fn active_messages_tools(body: &JsonObject) -> Vec<&JsonObject> {
    let mut definitions: HashMap<&JsString, Vec<&JsonObject>> = HashMap::new();
    let mut withdrawn: HashSet<&JsString> = HashSet::new();
    let mut anonymous: Vec<&JsonObject> = Vec::new();

    if let Some(tools) = body.get("tools").and_then(JsonValue::as_array) {
        for tool in tools {
            let Some(obj) = tool.as_object() else {
                continue;
            };
            match obj.get("name").and_then(JsonValue::as_js_str) {
                Some(name) => definitions.entry(name).or_default().push(obj),
                None => anonymous.push(obj),
            }
        }
    }

    if let Some(messages) = body.get("messages").and_then(JsonValue::as_array) {
        for msg in messages {
            let Some(msg_obj) = msg.as_object() else {
                continue;
            };
            if msg_obj.get("role").and_then(JsonValue::as_str) != Some("system") {
                continue;
            }
            let Some(content) = msg_obj.get("content").and_then(JsonValue::as_array) else {
                continue;
            };
            let permanent = match msg_obj.get("clear_at") {
                None => true,
                Some(val) => val.as_str() == Some("never"),
            };
            for block in content {
                let Some(block_obj) = block.as_object() else {
                    continue;
                };
                let Some(tool_obj) = block_obj.get("tool").and_then(JsonValue::as_object) else {
                    continue;
                };
                let block_type = block_obj.get("type").and_then(JsonValue::as_str);
                let tool_type = tool_obj.get("type").and_then(JsonValue::as_str);
                if block_type == Some("tool_addition")
                    && tool_type == Some("tool_definition")
                    && let Some(def) = tool_obj.get("definition").and_then(JsonValue::as_object)
                {
                    match def.get("name").and_then(JsonValue::as_js_str) {
                        Some(name) => {
                            let entry = definitions.entry(name).or_default();
                            if permanent {
                                entry.clear();
                            }
                            entry.push(def);
                            withdrawn.remove(name);
                        }
                        None => anonymous.push(def),
                    }
                } else if tool_type == Some("tool_reference")
                    && let Some(name) = tool_obj.get("name").and_then(JsonValue::as_js_str)
                {
                    if block_type == Some("tool_removal") && permanent {
                        withdrawn.insert(name);
                    }
                    if block_type == Some("tool_addition") {
                        withdrawn.remove(name);
                    }
                }
            }
        }
    }

    let mut out = anonymous;
    for (name, defs) in definitions {
        if !withdrawn.contains(name) {
            out.extend(defs);
        }
    }
    out
}

pub(crate) fn forces_client_messages_tool(body: &JsonObject) -> bool {
    let Some(choice) = body.get("tool_choice").and_then(JsonValue::as_object) else {
        return false;
    };
    let choice_type = choice.get("type").and_then(JsonValue::as_str);
    if !matches!(choice_type, Some("any" | "tool")) {
        return false;
    }
    let tools = active_messages_tools(body);
    let runs_at_client = |tool: &&JsonObject| is_anthropic_client_tool_type(tool.get("type"));
    if choice_type == Some("any") {
        return tools.iter().any(runs_at_client);
    }
    let target_name = choice.get("name");
    let named: Vec<&JsonObject> = tools
        .iter()
        .copied()
        .filter(|tool| tool.get("name") == target_name)
        .collect();
    if !named.is_empty() {
        return named.iter().any(runs_at_client);
    }
    target_name.and_then(JsonValue::as_str) != Some(ADVISOR_SERVER_TOOL_NAME)
        && !tools
            .iter()
            .any(|tool| tool.get("type").and_then(JsonValue::as_str) == Some("mcp_toolset"))
}

fn has_part_type_in_items(items: Option<&JsonValue>, types: &[&str]) -> bool {
    let Some(arr) = items.and_then(JsonValue::as_array) else {
        return false;
    };
    let mut stack: Vec<&JsonValue> = arr.iter().collect();
    while let Some(item) = stack.pop() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(content) = obj.get("content").and_then(JsonValue::as_array) else {
            continue;
        };
        for part in content {
            let Some(part_obj) = part.as_object() else {
                continue;
            };
            if let Some(kind) = part_obj.get("type").and_then(JsonValue::as_str)
                && types.contains(&kind)
            {
                return true;
            }
            if part_obj
                .get("content")
                .and_then(JsonValue::as_array)
                .is_some()
            {
                stack.push(part);
            }
        }
    }
    false
}

fn has_cache_control(value: Option<&JsonValue>, depth: usize) -> bool {
    if depth > 4 {
        return false;
    }
    match value {
        Some(JsonValue::Array(items)) => items
            .iter()
            .any(|item| has_cache_control(Some(item), depth + 1)),
        Some(JsonValue::Object(obj)) => {
            if obj.contains_key("cache_control") {
                return true;
            }
            has_cache_control(obj.get("content"), depth + 1)
        }
        _ => false,
    }
}

fn non_empty_array(value: Option<&JsonValue>) -> bool {
    value
        .and_then(JsonValue::as_array)
        .is_some_and(|arr| !arr.is_empty())
}

pub(crate) fn features_from_chat_body(body: &JsonObject) -> BTreeSet<ProtocolFeature> {
    let mut out = BTreeSet::new();
    if non_empty_array(body.get("tools")) || non_empty_array(body.get("functions")) {
        out.insert(ProtocolFeature::RequestTools);
    }
    if has_part_type_in_items(body.get("messages"), &["image_url", "input_image", "image"]) {
        out.insert(ProtocolFeature::RequestImages);
    }
    if has_part_type_in_items(body.get("messages"), &["file", "input_file"]) {
        out.insert(ProtocolFeature::RequestDocuments);
    }
    if body
        .get("n")
        .and_then(JsonValue::as_f64)
        .is_some_and(|n| n > 1.0)
    {
        out.insert(ProtocolFeature::RequestMultipleChoices);
    }
    if body.get("logprobs").and_then(JsonValue::as_bool) == Some(true)
        || body
            .get("top_logprobs")
            .and_then(JsonValue::as_f64)
            .is_some()
    {
        out.insert(ProtocolFeature::RequestLogprobs);
    }
    if body
        .get("logit_bias")
        .and_then(JsonValue::as_object)
        .is_some_and(|obj| !obj.is_empty())
    {
        out.insert(ProtocolFeature::RequestLogitBias);
    }
    if body.get("seed").and_then(JsonValue::as_f64).is_some() {
        out.insert(ProtocolFeature::RequestSeed);
    }
    if body.contains_key("audio")
        || body
            .get("modalities")
            .and_then(JsonValue::as_array)
            .is_some_and(|mods| mods.iter().any(|m| m.as_str() == Some("audio")))
    {
        out.insert(ProtocolFeature::RequestAudio);
    }
    if body.contains_key("prediction") {
        out.insert(ProtocolFeature::RequestPrediction);
    }
    if body
        .get("response_format")
        .and_then(JsonValue::as_object)
        .is_some_and(|rf| rf.get("type").and_then(JsonValue::as_str) != Some("text"))
    {
        out.insert(ProtocolFeature::RequestResponseFormat);
    }
    if body
        .get("reasoning_effort")
        .and_then(JsonValue::as_js_str)
        .is_some()
        || body
            .get("reasoning")
            .and_then(JsonValue::as_object)
            .is_some()
    {
        out.insert(ProtocolFeature::RequestReasoning);
    }
    out
}

pub(crate) fn features_from_messages_body(body: &JsonObject) -> BTreeSet<ProtocolFeature> {
    let mut out = BTreeSet::new();
    if non_empty_array(body.get("tools")) {
        out.insert(ProtocolFeature::RequestTools);
    }
    if has_part_type_in_items(body.get("messages"), &["image"]) {
        out.insert(ProtocolFeature::RequestImages);
    }
    if has_part_type_in_items(body.get("messages"), &["document"]) {
        out.insert(ProtocolFeature::RequestDocuments);
    }
    if body
        .get("thinking")
        .and_then(JsonValue::as_object)
        .is_some()
        || body
            .get("output_config")
            .and_then(JsonValue::as_object)
            .is_some()
    {
        out.insert(ProtocolFeature::RequestReasoning);
    }
    if body
        .get("thinking")
        .and_then(JsonValue::as_object)
        .and_then(|t| t.get("budget_tokens"))
        .and_then(JsonValue::as_f64)
        .is_some()
    {
        out.insert(ProtocolFeature::RequestThinkingBudget);
    }
    if body.get("top_k").and_then(JsonValue::as_f64).is_some() {
        out.insert(ProtocolFeature::RequestTopK);
    }
    if has_cache_control(body.get("system"), 0)
        || has_cache_control(body.get("messages"), 0)
        || has_cache_control(body.get("tools"), 0)
    {
        out.insert(ProtocolFeature::RequestCacheControl);
    }
    out
}

pub(crate) fn features_from_responses_body(body: &JsonObject) -> BTreeSet<ProtocolFeature> {
    const HOSTED_TOOL_TYPES: &[&str] = &[
        "web_search",
        "web_search_preview",
        "image_generation",
        "file_search",
        "code_interpreter",
        "computer_use_preview",
        "mcp",
        "local_shell",
        "video_read",
    ];
    let mut out = BTreeSet::new();
    if let Some(tools) = body.get("tools").and_then(JsonValue::as_array) {
        for tool in tools {
            if let Some(kind) = tool
                .as_object()
                .and_then(|t| t.get("type"))
                .and_then(JsonValue::as_str)
            {
                if HOSTED_TOOL_TYPES.contains(&kind) {
                    out.insert(ProtocolFeature::RequestHostedTools);
                } else {
                    out.insert(ProtocolFeature::RequestTools);
                }
            }
        }
    }
    if has_part_type_in_items(body.get("input"), &["input_image"]) {
        out.insert(ProtocolFeature::RequestImages);
    }
    if has_part_type_in_items(body.get("input"), &["input_file"]) {
        out.insert(ProtocolFeature::RequestDocuments);
    }
    if body
        .get("top_logprobs")
        .and_then(JsonValue::as_f64)
        .is_some()
        || body
            .get("include")
            .and_then(JsonValue::as_array)
            .is_some_and(|inc| {
                inc.iter()
                    .any(|item| item.as_str() == Some("message.output_text.logprobs"))
            })
    {
        out.insert(ProtocolFeature::RequestLogprobs);
    }
    if body
        .get("text")
        .and_then(JsonValue::as_object)
        .and_then(|t| t.get("format"))
        .and_then(JsonValue::as_object)
        .is_some_and(|f| f.get("type").and_then(JsonValue::as_str) != Some("text"))
    {
        out.insert(ProtocolFeature::RequestResponseFormat);
    }
    if body
        .get("reasoning")
        .and_then(JsonValue::as_object)
        .is_some()
    {
        out.insert(ProtocolFeature::RequestReasoning);
    }
    if non_empty_str(body.get("previous_response_id")) {
        out.insert(ProtocolFeature::RequestPreviousResponseId);
    }
    if body.get("store").and_then(JsonValue::as_bool) == Some(true) {
        out.insert(ProtocolFeature::RequestStore);
    }
    if body.get("background").and_then(JsonValue::as_bool) == Some(true) {
        out.insert(ProtocolFeature::RequestBackground);
    }
    if body.contains_key("compaction_trigger") {
        out.insert(ProtocolFeature::RequestCompaction);
    }
    out
}

pub(crate) fn features_from_body(inbound: Wire, body: &JsonObject) -> BTreeSet<ProtocolFeature> {
    match inbound {
        Wire::Chat => features_from_chat_body(body),
        Wire::Messages => features_from_messages_body(body),
        Wire::Responses => features_from_responses_body(body),
    }
}

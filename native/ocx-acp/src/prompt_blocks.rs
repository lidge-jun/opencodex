use crate::pool::ChatMessage;
use crate::protocol::{JsonRpcId, MAX_ACP_LINE_BYTES, session_prompt_blocks_frame};
use crate::types::AcpError;
use serde::Serialize;
use serde_json::Value;

pub const MAX_ACP_IMAGE_ENCODED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES: usize = 6 * 1024 * 1024;
pub const MAX_ACP_IMAGES: usize = 100;
const NOTICE: &str = "[truncated] Earlier conversation history was omitted or shortened to fit the replay budget. Continue from the latest turn below.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum AcpPromptBlock {
    Text { text: String },
    Image { data: String, mime_type: String },
    Audio { data: String, mime_type: String },
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PromptCapabilities {
    pub allows_image: bool,
    pub allows_audio: bool,
    pub allows_embedded_context: bool,
}

pub fn parse_prompt_capabilities(agent_capabilities: Option<&Value>) -> PromptCapabilities {
    let caps = agent_capabilities.and_then(|v| v.get("promptCapabilities"));
    let allows = |k: &str| caps.and_then(|v| v.get(k)).and_then(Value::as_bool) == Some(true);
    PromptCapabilities {
        allows_image: allows("image"),
        allows_audio: allows("audio"),
        allows_embedded_context: allows("embeddedContext"),
    }
}

fn unsupported() -> AcpError {
    AcpError::InvalidRequest {
        status: 400,
        code: "unsupported_input_modality",
        message: "Use text documents or bounded inline base64 images or audio advertised by this ACP agent. Extract video frames as images.",
    }
}

pub(crate) fn invalid_size() -> AcpError {
    AcpError::InvalidRequest {
        status: 400,
        code: "agy_acp_prompt_too_large",
        message: "The ACP prompt exceeds the frame or replay limit. Reduce the input size.",
    }
}

impl AcpPromptBlock {
    pub fn inline(mime_type: &str, data: &str) -> Result<Self, AcpError> {
        let mime_type = mime_type.to_ascii_lowercase();
        let (family, subtype) = mime_type.split_once('/').ok_or_else(unsupported)?;
        if mime_type.len() > 64
            || subtype.is_empty()
            || !subtype
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
        {
            return Err(unsupported());
        }
        let raw = data.trim_end_matches('=');
        if data.len() > MAX_ACP_IMAGE_ENCODED_BYTES
            || raw.is_empty()
            || data.len() - raw.len() > 2
            || data.len() % 4 == 1
            || (raw.len() != data.len() && !data.len().is_multiple_of(4))
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        {
            return Err(unsupported());
        }
        match family {
            "image" => Ok(Self::Image {
                data: data.into(),
                mime_type,
            }),
            "audio" if matches!(subtype, "wav" | "mpeg") => Ok(Self::Audio {
                data: data.into(),
                mime_type,
            }),
            _ => Err(unsupported()),
        }
    }

    pub fn document(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }
}

#[derive(Default)]
struct MediaBudget {
    count: usize,
    bytes: usize,
}

impl MediaBudget {
    fn check(&mut self, block: &AcpPromptBlock, caps: PromptCapabilities) -> Result<(), AcpError> {
        let (data, mime, expected) = match block {
            AcpPromptBlock::Text { .. } => return Ok(()),
            AcpPromptBlock::Image { data, mime_type } if caps.allows_image => {
                (data, mime_type, "image/")
            }
            AcpPromptBlock::Audio { data, mime_type } if caps.allows_audio => {
                (data, mime_type, "audio/")
            }
            _ => return Err(unsupported()),
        };
        self.count += 1;
        self.bytes = self.bytes.saturating_add(data.len());
        if !mime.starts_with(expected)
            || self.count > MAX_ACP_IMAGES
            || self.bytes > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES
        {
            return Err(unsupported());
        }
        AcpPromptBlock::inline(mime, data)?;
        Ok(())
    }
}

pub fn prompt_budget_bytes(context_window: Option<usize>, configured: Option<&str>) -> usize {
    let extra = context_window
        .unwrap_or_default()
        .saturating_sub(200_000)
        .min(300_000);
    let default = 256 * 1024 + ((extra as u64) * 768 * 1024 / 300_000) as usize;
    configured
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
        .map(|s| s.parse::<usize>().unwrap_or(usize::MAX))
        .unwrap_or(default)
        .clamp(64 * 1024, 2 * 1024 * 1024)
}

#[derive(Default)]
struct Group {
    blocks: Vec<AcpPromptBlock>,
    cost: usize,
    priority: u8,
    tool: bool,
}

impl Group {
    fn text(&mut self, part: &str) {
        self.cost += part.len();
        if let Some(AcpPromptBlock::Text { text }) = self.blocks.last_mut() {
            text.push_str(part);
        } else {
            self.blocks.push(AcpPromptBlock::document(part));
        }
    }

    fn message(&mut self, message: &ChatMessage) {
        let label = match message.role.as_str() {
            "system" | "developer" => "System",
            "assistant" => "Assistant",
            "tool" | "toolResult" => {
                self.tool = true;
                "Tool"
            }
            _ => "User",
        };
        if !self.blocks.is_empty() {
            self.text("\n\n");
        }
        self.text(&format!("[{label}]\n"));
        self.text(&fence_body(&message.text));
        for part in &message.parts {
            if let AcpPromptBlock::Text { text } = part {
                self.text(&fence_body(text));
            } else {
                self.blocks.push(part.clone());
            }
        }
    }

    fn clip(&mut self, limit: usize) -> bool {
        if self.tool || limit < 256 {
            return false;
        }
        let mut texts: Vec<_> = self
            .blocks
            .iter_mut()
            .filter_map(|block| match block {
                AcpPromptBlock::Text { text } => Some(text),
                _ => None,
            })
            .collect();
        texts.sort_unstable_by_key(|text| text.len());
        let count = texts.len();
        let mut remaining = limit;
        const MARKER: &str = "\n[...]\n";
        for (index, text) in texts.into_iter().enumerate() {
            let share = remaining / (count - index);
            if text.len() > share {
                let Some(room) = share.checked_sub(MARKER.len()) else {
                    return false;
                };
                let head = text.floor_char_boundary(room / 2);
                let tail = text.ceil_char_boundary(text.len() - (room - head));
                text.replace_range(head..tail, MARKER);
            }
            remaining -= text.len();
        }
        self.cost = limit - remaining;
        true
    }
}

fn collect(messages: &[ChatMessage]) -> Vec<Group> {
    let mut groups = Vec::<Group>::new();
    let last_user = messages.iter().rposition(|m| m.role == "user");
    let mut previous_user = None;
    let mut assistant: Option<usize> = None;
    for (i, m) in messages.iter().enumerate() {
        if m.text.trim().is_empty() && m.parts.is_empty() {
            continue;
        }
        if m.role == "user" {
            assistant = None;
        }
        if matches!(m.role.as_str(), "tool" | "toolResult")
            && let Some(start) = assistant
        {
            let rest = groups.split_off(start + 1);
            let group = &mut groups[start];
            for other in rest {
                group.text("\n\n");
                group.cost += other.cost;
                group.blocks.extend(other.blocks);
            }
            group.message(m);
            let reference = m.text.contains("SKILL.md") || m.text.contains("playbook");
            group.priority = group.priority.max(if reference { 5 } else { 3 });
            continue;
        }
        let priority = match m.role.as_str() {
            "user" if Some(i) == last_user => 9,
            "user" => {
                previous_user = Some(groups.len());
                2
            }
            "system" | "developer" => 4,
            "assistant" => {
                assistant = Some(groups.len());
                1
            }
            _ => 1,
        };
        let mut group = Group {
            priority,
            ..Default::default()
        };
        group.message(m);
        groups.push(group);
    }
    if let Some(i) = previous_user {
        groups[i].priority = 6;
    }
    if let Some(g) = groups.iter_mut().rev().find(|g| g.tool) {
        g.priority = 7;
    }
    if let Some(g) = groups.iter_mut().rev().find(|g| g.priority == 1) {
        g.priority = 5;
    }
    groups
}

fn append(out: &mut Vec<AcpPromptBlock>, block: AcpPromptBlock) {
    if let AcpPromptBlock::Text { text } = &block
        && let Some(AcpPromptBlock::Text { text: prev }) = out.last_mut()
    {
        prev.push_str(text);
    } else {
        out.push(block);
    }
}

fn reserve_required(groups: &mut [Group], mut remaining: usize) -> Result<usize, AcpError> {
    let mut flexible = Vec::new();
    for group in groups.iter_mut().filter(|group| group.priority >= 7) {
        remaining = remaining.checked_sub(2).ok_or_else(invalid_size)?;
        if group.tool {
            remaining = remaining.checked_sub(group.cost).ok_or_else(invalid_size)?;
        } else {
            flexible.push(group);
        }
    }
    flexible.sort_unstable_by_key(|group| group.cost);
    let count = flexible.len();
    for (index, group) in flexible.into_iter().enumerate() {
        let share = remaining / (count - index);
        if group.cost > share && !group.clip(share) {
            return Err(invalid_size());
        }
        remaining -= group.cost;
    }
    Ok(remaining)
}

fn fit(groups: &mut [Group], budget: usize) -> Result<Vec<AcpPromptBlock>, AcpError> {
    let needed = groups
        .iter()
        .map(|g| g.cost + 2)
        .sum::<usize>()
        .saturating_sub(2);
    let mut result = Vec::new();
    if needed > budget {
        let mut order = (0..groups.len())
            .filter(|&i| groups[i].priority < 7)
            .collect::<Vec<_>>();
        order.sort_unstable_by_key(|&i| std::cmp::Reverse((groups[i].priority, i)));
        let mut remaining = reserve_required(groups, budget.saturating_sub(NOTICE.len() + 100))?;
        let mut dropped = 0;
        let mut dropped_tools = 0;
        for i in order {
            let group = &mut groups[i];
            let room = remaining.saturating_sub(2);
            if group.cost <= room || (group.priority >= 6 && group.clip(room)) {
                remaining = room - group.cost;
            } else if group
                .blocks
                .iter()
                .any(|b| !matches!(b, AcpPromptBlock::Text { .. }))
            {
                return Err(invalid_size());
            } else {
                dropped += 1;
                dropped_tools += usize::from(group.tool);
                group.blocks.clear();
            }
        }
        result.push(AcpPromptBlock::document(format!(
            "{NOTICE}\n[omitted {dropped} groups including {dropped_tools} tool batches]"
        )));
    }
    for group in groups.iter_mut().filter(|g| !g.blocks.is_empty()) {
        if !result.is_empty() {
            append(&mut result, AcpPromptBlock::document("\n\n"));
        }
        for b in group.blocks.drain(..) {
            append(&mut result, b);
        }
    }
    if result.is_empty() {
        result.push(AcpPromptBlock::document("(empty)"));
    }
    Ok(result)
}

pub(crate) struct Replay<'a> {
    pub messages: &'a [ChatMessage],
    pub system: Option<&'a str>,
    pub prefix: Option<&'a str>,
    pub caps: PromptCapabilities,
    pub budget: usize,
}

impl Replay<'_> {
    pub fn frame(&self, id: &JsonRpcId, sid: &str) -> Result<Value, AcpError> {
        let mut media = MediaBudget::default();
        for message in self.messages {
            for part in &message.parts {
                if !matches!(part, AcpPromptBlock::Text { .. })
                    && !matches!(message.role.as_str(), "user" | "tool" | "toolResult")
                {
                    return Err(unsupported());
                }
                media.check(part, self.caps)?;
            }
        }
        let mut budget = self.budget;
        loop {
            let mut groups = collect(self.messages);
            let mut header = Group {
                priority: 8,
                ..Default::default()
            };
            if let Some(prefix) = self.prefix {
                header.text(prefix);
            }
            if let Some(system) = self.system.map(str::trim).filter(|s| !s.is_empty()) {
                header.message(&ChatMessage::system(system));
            }
            if !header.blocks.is_empty() {
                groups.insert(0, header);
            }
            let blocks = fit(&mut groups, budget)?;
            let frame = session_prompt_blocks_frame(id, sid, &blocks);
            let bytes = frame.to_string().len() + 1;
            if bytes <= MAX_ACP_LINE_BYTES {
                return Ok(frame);
            }
            if budget <= 1024 {
                return Err(invalid_size());
            }
            budget /= 2;
        }
    }
}
fn fence_body(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    for (idx, line) in body.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if line.starts_with("[System]")
            || line.starts_with("[User]")
            || line.starts_with("[Assistant]")
            || line.starts_with("[Tool]")
        {
            out.push(' ');
        }
        out.push_str(line);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipping_reserves_captions_between_and_after_media() {
        let large = "한".repeat(90_000);
        for caption in ["short", large.as_str()] {
            let messages = [ChatMessage::user(format!("start {large} end"))
                .with_part(AcpPromptBlock::inline("image/png", "QUJD").unwrap())
                .with_part(AcpPromptBlock::document(format!("before {caption} after")))
                .with_part(AcpPromptBlock::inline("audio/wav", "YQ==").unwrap())
                .with_part(AcpPromptBlock::document("last caption"))];
            let replay = Replay {
                messages: &messages,
                system: None,
                prefix: None,
                caps: PromptCapabilities {
                    allows_image: true,
                    allows_audio: true,
                    ..Default::default()
                },
                budget: prompt_budget_bytes(None, None),
            };
            let frame = replay.frame(&JsonRpcId::Number(1), "fixture").unwrap();
            let parts = frame["params"]["prompt"].as_array().unwrap();
            let text = |i: usize| parts[i]["text"].as_str().unwrap();
            assert_eq!(parts.len(), 5);
            assert!(text(0).len() + text(2).len() + text(4).len() <= replay.budget);
            assert!(text(0).contains("[User]\nstart ") && text(0).ends_with(" end"));
            assert_eq!(parts[1]["data"], "QUJD");
            if caption == "short" {
                assert_eq!(text(2), "before short after");
            } else {
                assert!(text(2).starts_with("before ") && text(2).ends_with(" after"));
                assert!(text(2).contains("[...]"));
            }
            assert_eq!(parts[3]["data"], "YQ==");
            assert_eq!(text(4), "last caption");
        }
    }

    #[test]
    fn large_user_and_header_share_space_with_an_intact_tool_batch() {
        let large = "x".repeat(300 * 1024);
        for (system, user) in [
            ("instructions", large.as_str()),
            (large.as_str(), "question"),
            (large.as_str(), large.as_str()),
        ] {
            let messages = [
                ChatMessage::user(format!("question-start {user} question-end")),
                ChatMessage::assistant("read"),
                ChatMessage::tool("read-result"),
            ];
            let system = format!("system-start {system} system-end");
            let replay = Replay {
                messages: &messages,
                system: Some(&system),
                prefix: None,
                caps: PromptCapabilities::default(),
                budget: prompt_budget_bytes(None, None),
            };
            let frame = replay.frame(&JsonRpcId::Number(1), "fixture").unwrap();
            let prompt = frame["params"]["prompt"][0]["text"].as_str().unwrap();
            assert!(prompt.len() <= replay.budget);
            assert!(prompt.contains("[System]\nsystem-start "));
            assert!(prompt.contains(" system-end\n\n[User]\nquestion-start "));
            assert!(prompt.ends_with(" question-end\n\n[Assistant]\nread\n\n[Tool]\nread-result"));
        }
    }
}

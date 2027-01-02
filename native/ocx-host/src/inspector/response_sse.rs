//! Incremental SSE frame accumulator across Anthropic, OpenAI Responses, and Chat Completions.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use super::PromptBlock;
use super::PromptBlockKind;
use super::response_capture::{
    MAX_RESPONSE_BLOCK_CHARS, REDACTION_MARGIN_CHARS, RawResponseItem, ResponseCaptureProtocol,
    extract_responses_output_items, finalize_items_to_blocks, format_tool_args,
};

const MAX_SSE_BUFFER_CHARS: usize = 512_000;

/// Incremental SSE frame accumulator matching `src/session-inspector/response-capture.ts`.
pub struct SseResponseAccumulator {
    protocol: ResponseCaptureProtocol,
    buffer: String,
    dropping_frame: bool,
    total_chars: usize,
    upstream_response_id: Option<String>,
    anthropic_blocks: BTreeMap<usize, RawResponseItem>,
    chat_reasoning: String,
    chat_text: String,
    chat_tool_calls: BTreeMap<usize, (String, Option<String>, String)>,
    responses_final_output: Option<Vec<Value>>,
    responses_items: HashMap<String, RawResponseItem>,
    responses_item_order: Vec<String>,
    item_keys: HashMap<usize, String>,
    responses_fallback_thinking: String,
    responses_fallback_text: String,
}

impl SseResponseAccumulator {
    pub fn new(protocol: ResponseCaptureProtocol) -> Self {
        Self {
            protocol,
            buffer: String::new(),
            dropping_frame: false,
            total_chars: 0,
            upstream_response_id: None,
            anthropic_blocks: BTreeMap::new(),
            chat_reasoning: String::new(),
            chat_text: String::new(),
            chat_tool_calls: BTreeMap::new(),
            responses_final_output: None,
            responses_items: HashMap::new(),
            responses_item_order: Vec::new(),
            item_keys: HashMap::new(),
            responses_fallback_thinking: String::new(),
            responses_fallback_text: String::new(),
        }
    }

    pub fn upstream_response_id(&self) -> Option<&str> {
        self.upstream_response_id.as_deref()
    }

    pub fn push(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.buffer.push_str(chunk);
        while let Some((sep_start, sep_len)) = find_sse_frame_separator(&self.buffer) {
            if !self.dropping_frame && sep_start <= MAX_SSE_BUFFER_CHARS {
                let frame = self.buffer[..sep_start].to_owned();
                self.process_frame(&frame);
            }
            self.dropping_frame = false;
            self.buffer.drain(..sep_start + sep_len);
        }
        if self.buffer.len() > MAX_SSE_BUFFER_CHARS {
            self.dropping_frame = true;
        }
        if self.dropping_frame && self.buffer.len() > 3 {
            let mut cut = self.buffer.len() - 3;
            while cut < self.buffer.len() && !self.buffer.is_char_boundary(cut) {
                cut += 1;
            }
            self.buffer.drain(..cut);
        }
    }

    pub fn finish(&mut self, redact: bool) -> Vec<PromptBlock> {
        if !self.dropping_frame && !self.buffer.trim().is_empty() {
            let trailing = std::mem::take(&mut self.buffer);
            self.process_frame(&trailing);
        }
        match self.protocol {
            ResponseCaptureProtocol::Anthropic => {
                let ordered: Vec<RawResponseItem> = self
                    .anthropic_blocks
                    .values()
                    .cloned()
                    .map(|mut item| {
                        if item.kind == PromptBlockKind::ToolCall {
                            item.text = format_tool_args(Some(&Value::String(item.text)));
                        }
                        item
                    })
                    .collect();
                finalize_items_to_blocks(ordered, redact)
            }
            ResponseCaptureProtocol::OpenaiResponses => {
                if let Some(ref final_out) = self.responses_final_output
                    && !final_out.is_empty()
                {
                    return finalize_items_to_blocks(
                        extract_responses_output_items(Some(&Value::Array(final_out.clone()))),
                        redact,
                    );
                }
                let mut items = Vec::new();
                if !self.responses_item_order.is_empty() {
                    for key in &self.responses_item_order {
                        if let Some(mut item) = self.responses_items.get(key).cloned() {
                            if item.kind == PromptBlockKind::ToolCall {
                                item.text = format_tool_args(Some(&Value::String(item.text)));
                            }
                            items.push(item);
                        }
                    }
                } else {
                    if !self.responses_fallback_thinking.trim().is_empty() {
                        items.push(RawResponseItem::thinking(
                            self.responses_fallback_thinking.clone(),
                        ));
                    }
                    if !self.responses_fallback_text.trim().is_empty() {
                        items.push(RawResponseItem::assistant(
                            self.responses_fallback_text.clone(),
                        ));
                    }
                }
                finalize_items_to_blocks(items, redact)
            }
            ResponseCaptureProtocol::OpenaiChat => {
                let mut items = Vec::new();
                if !self.chat_reasoning.trim().is_empty() {
                    items.push(RawResponseItem::thinking(self.chat_reasoning.clone()));
                }
                if !self.chat_text.trim().is_empty() {
                    items.push(RawResponseItem::assistant(self.chat_text.clone()));
                }
                for (name, id, args) in self.chat_tool_calls.values() {
                    let tool_name = if name.is_empty() {
                        "tool"
                    } else {
                        name.as_str()
                    };
                    items.push(RawResponseItem {
                        kind: PromptBlockKind::ToolCall,
                        label: format!("Tool Call: {tool_name}"),
                        text: format_tool_args(Some(&Value::String(args.clone()))),
                        tool_name: Some(tool_name.to_owned()),
                        tool_call_id: id.clone(),
                    });
                }
                finalize_items_to_blocks(items, redact)
            }
        }
    }

    fn append_bounded(&mut self, cur: &mut String, delta: &str) {
        if delta.is_empty() || self.total_chars >= MAX_RESPONSE_BLOCK_CHARS * 4 {
            return;
        }
        self.total_chars = self.total_chars.saturating_add(delta.chars().count());
        let max_len = MAX_RESPONSE_BLOCK_CHARS + REDACTION_MARGIN_CHARS;
        let cur_chars = cur.chars().count();
        if cur_chars < max_len {
            for ch in delta.chars().take(max_len - cur_chars) {
                cur.push(ch);
            }
        }
    }

    fn process_frame(&mut self, frame: &str) {
        let data_lines: Vec<&str> = frame
            .lines()
            .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
            .collect();
        if data_lines.is_empty() {
            return;
        }
        let raw_data = data_lines.join("\n");
        let trimmed = raw_data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return;
        }
        let Ok(Value::Object(rec)) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        match self.protocol {
            ResponseCaptureProtocol::Anthropic => self.handle_anthropic(&rec),
            ResponseCaptureProtocol::OpenaiResponses => self.handle_responses(&rec),
            ResponseCaptureProtocol::OpenaiChat => self.handle_chat(&rec),
        }
    }

    fn handle_anthropic(&mut self, rec: &serde_json::Map<String, Value>) {
        let etype = rec.get("type").and_then(Value::as_str).unwrap_or("");
        let idx = rec.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        if etype == "message_start" {
            if let Some(id) = rec
                .get("message")
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                self.upstream_response_id = Some(id.to_owned());
            }
            return;
        }
        if etype == "content_block_start" {
            let Some(cb) = rec.get("content_block").and_then(Value::as_object) else {
                return;
            };
            let cb_type = cb.get("type").and_then(Value::as_str).unwrap_or("");
            if cb_type == "thinking" {
                let mut text = String::new();
                if let Some(init) = cb.get("thinking").and_then(Value::as_str) {
                    self.append_bounded(&mut text, init);
                }
                self.anthropic_blocks
                    .insert(idx, RawResponseItem::thinking(text));
            } else if cb_type == "text" {
                let mut text = String::new();
                if let Some(init) = cb.get("text").and_then(Value::as_str) {
                    self.append_bounded(&mut text, init);
                }
                self.anthropic_blocks
                    .insert(idx, RawResponseItem::assistant(text));
            } else if matches!(cb_type, "tool_use" | "server_tool_use") {
                let name = cb
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool")
                    .to_owned();
                let id = cb.get("id").and_then(Value::as_str).map(str::to_owned);
                let mut text = String::new();
                if let Some(init) = cb
                    .get("input")
                    .and_then(Value::as_object)
                    .filter(|o| !o.is_empty())
                    .and_then(|o| serde_json::to_string(o).ok())
                {
                    self.append_bounded(&mut text, &init);
                }
                self.anthropic_blocks.insert(
                    idx,
                    RawResponseItem {
                        kind: PromptBlockKind::ToolCall,
                        label: format!("Tool Call: {name}"),
                        text,
                        tool_name: Some(name),
                        tool_call_id: id,
                    },
                );
            }
            return;
        }
        if etype == "content_block_delta" {
            let Some(delta) = rec.get("delta").and_then(Value::as_object) else {
                return;
            };
            let d_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
            let delta_str = match d_type {
                "thinking_delta" => delta.get("thinking").and_then(Value::as_str),
                "text_delta" => delta.get("text").and_then(Value::as_str),
                "input_json_delta" => delta.get("partial_json").and_then(Value::as_str),
                _ => None,
            };
            let Some(delta_str) = delta_str else { return };
            let mut item = self
                .anthropic_blocks
                .remove(&idx)
                .unwrap_or_else(|| match d_type {
                    "thinking_delta" => RawResponseItem::thinking(String::new()),
                    "input_json_delta" => RawResponseItem {
                        kind: PromptBlockKind::ToolCall,
                        label: "Tool Call".to_owned(),
                        text: String::new(),
                        tool_name: None,
                        tool_call_id: None,
                    },
                    _ => RawResponseItem::assistant(String::new()),
                });
            self.append_bounded(&mut item.text, delta_str);
            self.anthropic_blocks.insert(idx, item);
        }
    }

    fn resolve_responses_key(&mut self, index: Option<usize>, id: Option<&str>) -> Option<String> {
        let explicit = id.filter(|s| !s.is_empty()).map(str::to_owned);
        match index {
            Some(i) => {
                let key = self
                    .item_keys
                    .get(&i)
                    .cloned()
                    .or(explicit)
                    .unwrap_or_else(|| format!("idx-{i}"));
                self.item_keys.insert(i, key.clone());
                Some(key)
            }
            None => explicit,
        }
    }

    fn handle_responses(&mut self, rec: &serde_json::Map<String, Value>) {
        let etype = rec.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(
            etype,
            "response.created" | "response.completed" | "response.incomplete"
        ) {
            if let Some(resp) = rec.get("response").and_then(Value::as_object) {
                if let Some(id) = resp
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.upstream_response_id = Some(id.to_owned());
                }
                if matches!(etype, "response.completed" | "response.incomplete")
                    && let Some(out) = resp.get("output").and_then(Value::as_array)
                    && !out.is_empty()
                {
                    self.responses_final_output = Some(out.clone());
                }
            }
            return;
        }
        let idx = rec
            .get("output_index")
            .and_then(Value::as_u64)
            .map(|n| n as usize);
        if matches!(
            etype,
            "response.output_item.added" | "response.output_item.done"
        ) {
            let Some(item) = rec.get("item") else { return };
            let key = self
                .resolve_responses_key(idx, item.get("id").and_then(Value::as_str))
                .unwrap_or_else(|| format!("idx-{}", self.responses_item_order.len()));
            if let Some(extracted) =
                extract_responses_output_items(Some(&Value::Array(vec![item.clone()])))
                    .into_iter()
                    .next()
            {
                if let Some(existing) = self.responses_items.get_mut(&key) {
                    existing.kind = extracted.kind;
                    if extracted.tool_name.is_some() {
                        existing.tool_name = extracted.tool_name;
                        existing.label = extracted.label;
                    }
                    if extracted.tool_call_id.is_some() {
                        existing.tool_call_id = extracted.tool_call_id;
                    }
                    // Never overwrite longer accumulated deltas with an empty/shorter snapshot.
                    if extracted.text.len() > existing.text.len() {
                        existing.text = extracted.text;
                    }
                } else {
                    self.responses_item_order.push(key.clone());
                    self.responses_items.insert(key, extracted);
                }
            }
            return;
        }
        if let Some(delta) = rec.get("delta").and_then(Value::as_str) {
            let key = self.resolve_responses_key(idx, rec.get("item_id").and_then(Value::as_str));
            match etype {
                "response.output_text.delta" => {
                    if let Some(k) = key {
                        let mut slot =
                            self.take_responses_slot(&k, PromptBlockKind::Assistant, "Assistant");
                        self.append_bounded(&mut slot.text, delta);
                        self.responses_items.insert(k, slot);
                    } else {
                        let mut cur = std::mem::take(&mut self.responses_fallback_text);
                        self.append_bounded(&mut cur, delta);
                        self.responses_fallback_text = cur;
                    }
                }
                "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                    if let Some(k) = key {
                        let mut slot =
                            self.take_responses_slot(&k, PromptBlockKind::Thinking, "Thinking");
                        self.append_bounded(&mut slot.text, delta);
                        self.responses_items.insert(k, slot);
                    } else {
                        let mut cur = std::mem::take(&mut self.responses_fallback_thinking);
                        self.append_bounded(&mut cur, delta);
                        self.responses_fallback_thinking = cur;
                    }
                }
                "response.function_call_arguments.delta"
                | "response.custom_tool_call_input.delta" => {
                    if let Some(k) = key {
                        let mut slot =
                            self.take_responses_slot(&k, PromptBlockKind::ToolCall, "Tool Call");
                        self.append_bounded(&mut slot.text, delta);
                        self.responses_items.insert(k, slot);
                    }
                }
                _ => {}
            }
        }
    }

    fn take_responses_slot(
        &mut self,
        key: &str,
        kind: PromptBlockKind,
        label: &str,
    ) -> RawResponseItem {
        if let Some(existing) = self.responses_items.remove(key) {
            existing
        } else {
            self.responses_item_order.push(key.to_owned());
            RawResponseItem {
                kind,
                label: label.to_owned(),
                text: String::new(),
                tool_name: None,
                tool_call_id: None,
            }
        }
    }

    fn handle_chat(&mut self, rec: &serde_json::Map<String, Value>) {
        let Some(delta) = rec
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
            .and_then(|c| c.get("delta"))
            .and_then(Value::as_object)
        else {
            return;
        };
        if let Some(r) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(Value::as_str)
        {
            let mut cur = std::mem::take(&mut self.chat_reasoning);
            self.append_bounded(&mut cur, r);
            self.chat_reasoning = cur;
        }
        if let Some(c) = delta.get("content").and_then(Value::as_str) {
            let mut cur = std::mem::take(&mut self.chat_text);
            self.append_bounded(&mut cur, c);
            self.chat_text = cur;
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for tc in calls {
                let Some(t) = tc.as_object() else { continue };
                let idx = t.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let f = t.get("function").and_then(Value::as_object);
                let mut slot = self
                    .chat_tool_calls
                    .remove(&idx)
                    .unwrap_or_else(|| (String::new(), None, String::new()));
                if let Some(id) = t
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    slot.1 = Some(id.to_owned());
                }
                if let Some(n) = f.and_then(|o| o.get("name")).and_then(Value::as_str) {
                    self.append_bounded(&mut slot.0, n);
                }
                if let Some(a) = f.and_then(|o| o.get("arguments")).and_then(Value::as_str) {
                    self.append_bounded(&mut slot.2, a);
                }
                self.chat_tool_calls.insert(idx, slot);
            }
        }
    }
}

fn find_sse_frame_separator(buf: &str) -> Option<(usize, usize)> {
    let bytes = buf.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'\n' && bytes.get(i + 1) == Some(&b'\n') {
            return Some((i, 2));
        }
        if bytes[i] == b'\r'
            && bytes.get(i + 1) == Some(&b'\n')
            && bytes.get(i + 2) == Some(&b'\r')
            && bytes.get(i + 3) == Some(&b'\n')
        {
            return Some((i, 4));
        }
    }
    None
}

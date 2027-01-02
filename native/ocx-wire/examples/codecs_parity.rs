//! Differential parity driver for Bun verification of `ocx-wire` cross-protocol codecs.
//!
//! Line-delimited tab-separated commands on stdin; one `OK\t<json>` or `ERR\t<msg>` per line.
#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use std::process::ExitCode;
use std::sync::Arc;

use ocx_wire::ir::{Fidelity, GoogleToolCallMetadata, ProviderOpaqueToolCallMetadata};
use ocx_wire::{
    AdapterEvent, ChatEncodeOptions, ChatFoldedOutcome, ChatProjectionOptions,
    ChatStreamEncodeOptions, CodecLimits, GeminiDecodeOptions, GeminiEncodeOptions, GeminiMode,
    JsonDoc, JsonObject, JsonValue, LossReport, MessagesEncodeOptions, MessagesFoldedOutcome,
    MessagesProjectionOptions, MessagesStreamEncodeOptions, Opaque, SequentialIdGenerator,
    StopReasonClass, Usage, classify_stop_reason, decode_chat_json, decode_chat_sse,
    decode_gemini_json, decode_gemini_sse, decode_messages_json, decode_messages_sse,
    encode_chat_request, encode_chat_sse, encode_gemini_request, encode_messages_request,
    encode_messages_sse, fold_chat_json, fold_messages_json, normalize_responses_sse,
    parse_responses_request, project_chat_to_responses, project_messages_to_responses,
};

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.is_empty() {
            continue;
        }
        let response = handle_command(&line);
        if writeln!(out, "{response}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn handle_command(line: &str) -> String {
    let mut parts = line.split('\t');
    let Some(cmd) = parts.next() else {
        return "ERR\tempty command".to_owned();
    };
    match cmd {
        "CHAT_PROJECT" => handle_chat_project(parts.next()),
        "MESSAGES_PROJECT" => handle_messages_project(parts.next()),
        "RESPONSES_PARSE" => handle_responses_parse(parts.next()),
        "RESPONSES_NORM_SSE" => handle_responses_norm_sse(parts.next()),
        "CHAT_ENCODE_REQ" => handle_chat_encode_req(parts.next()),
        "MESSAGES_ENCODE_REQ" => handle_messages_encode_req(parts.next()),
        "GEMINI_ENCODE_REQ" => handle_gemini_encode_req(parts.next()),
        "CHAT_DECODE_SSE" => handle_chat_decode_sse(parts.next()),
        "CHAT_DECODE_JSON" => handle_chat_decode_json(parts.next()),
        "CHAT_ENCODE_SSE" => handle_chat_encode_sse(parts.next(), parts.next()),
        "CHAT_FOLD_JSON" => handle_chat_fold_json(parts.next(), parts.next()),
        "MESSAGES_DECODE_SSE" => handle_messages_decode_sse(parts.next()),
        "MESSAGES_DECODE_JSON" => handle_messages_decode_json(parts.next()),
        "MESSAGES_ENCODE_SSE" => handle_messages_encode_sse(parts.next(), parts.next()),
        "MESSAGES_FOLD_JSON" => handle_messages_fold_json(parts.next(), parts.next()),
        "GEMINI_DECODE_SSE" => handle_gemini_decode_sse(parts.next(), parts.next()),
        "GEMINI_DECODE_JSON" => handle_gemini_decode_json(parts.next(), parts.next()),
        "STOP_REASON" => handle_stop_reason(parts.next()),
        other => format!("ERR\tunknown command: {other}"),
    }
}

fn obj(entries: impl IntoIterator<Item = (&'static str, JsonValue)>) -> JsonObject {
    let mut o = JsonObject::new();
    for (k, v) in entries {
        o.set(k, v);
    }
    o
}

fn loss_to_json(loss: &LossReport) -> JsonValue {
    let fidelity = match loss.fidelity {
        Fidelity::Preserved => "preserved",
        Fidelity::Degraded => "degraded",
        Fidelity::Unknown => "unknown",
    };
    let unrep = loss
        .unrepresentable_features
        .iter()
        .map(|f| JsonValue::from(f.as_str()))
        .collect();
    let reasons = loss
        .reason_codes
        .iter()
        .map(|r| JsonValue::from(r.as_str()))
        .collect();
    JsonValue::Object(obj([
        ("fidelity", JsonValue::from(fidelity)),
        ("unrepresentable", JsonValue::Array(unrep)),
        ("reasonCodes", JsonValue::Array(reasons)),
    ]))
}

fn usage_to_json(u: &Usage) -> JsonValue {
    let mut o = obj([
        ("inputTokens", JsonValue::from(u.input_tokens)),
        ("outputTokens", JsonValue::from(u.output_tokens)),
    ]);
    if let Some(c) = u.cached_input_tokens {
        o.set("cachedInputTokens", JsonValue::from(c));
    }
    if let Some(r) = u.reasoning_output_tokens {
        o.set("reasoningOutputTokens", JsonValue::from(r));
    }
    JsonValue::Object(o)
}

fn events_to_json(events: &[AdapterEvent]) -> JsonValue {
    let items: Vec<JsonValue> = events
        .iter()
        .map(|ev| {
            let mut o = obj([("type", JsonValue::from(ev.variant_name()))]);
            match ev {
                AdapterEvent::TextDelta { text, .. } => {
                    o.set("text", JsonValue::from(text.as_str()));
                }
                AdapterEvent::ThinkingDelta { thinking } => {
                    o.set("thinking", JsonValue::from(thinking.as_str()));
                }
                AdapterEvent::ThinkingSignature { signature, .. } => {
                    if let Some(s) = signature.as_str() {
                        o.set("signature", JsonValue::from(s));
                    }
                }
                AdapterEvent::RedactedThinking { data } => {
                    if let Some(d) = data.as_str() {
                        o.set("data", JsonValue::from(d));
                    }
                }
                AdapterEvent::ReasoningRawDelta { text } => {
                    o.set("text", JsonValue::from(text.as_str()));
                }
                AdapterEvent::ToolCallStart {
                    id,
                    name,
                    provider_metadata,
                } => {
                    o.set("id", JsonValue::from(id.as_str()));
                    o.set("name", JsonValue::from(name.as_str()));
                    if let Some(sig) = provider_metadata
                        .as_ref()
                        .and_then(|m| m.google.as_ref())
                        .and_then(|g| g.thought_signature.as_deref())
                    {
                        o.set("thoughtSignature", JsonValue::from(sig));
                    }
                }
                AdapterEvent::ToolCallDelta { arguments } => {
                    o.set("arguments", JsonValue::from(arguments.as_str()));
                }
                AdapterEvent::ToolCallEnd { incomplete } => {
                    o.set("incomplete", JsonValue::Bool(*incomplete));
                }
                AdapterEvent::Done {
                    usage, stop_reason, ..
                } => {
                    if let Some(u) = usage {
                        o.set("usage", usage_to_json(u));
                    }
                    if let Some(sr) = stop_reason {
                        o.set("stopReason", JsonValue::from(sr.as_str()));
                    }
                }
                AdapterEvent::Incomplete {
                    reason,
                    message,
                    usage,
                    ..
                } => {
                    o.set("reason", JsonValue::from(reason.as_str()));
                    if let Some(m) = message {
                        o.set("message", JsonValue::from(m.as_str()));
                    }
                    if let Some(u) = usage {
                        o.set("usage", usage_to_json(u));
                    }
                }
                AdapterEvent::Error {
                    message,
                    usage,
                    status,
                    error_type,
                    code,
                    retryable,
                    ..
                } => {
                    o.set("message", JsonValue::from(message.as_str()));
                    if let Some(u) = usage {
                        o.set("usage", usage_to_json(u));
                    }
                    if let Some(st) = status {
                        o.set("status", JsonValue::from(u64::from(*st)));
                    }
                    if let Some(et) = error_type {
                        o.set("errorType", JsonValue::from(et.as_str()));
                    }
                    if let Some(c) = code {
                        o.set("code", JsonValue::from(c.as_str()));
                    }
                    if let Some(r) = retryable {
                        o.set("retryable", JsonValue::Bool(*r));
                    }
                }
                _ => {}
            }
            JsonValue::Object(o)
        })
        .collect();
    JsonValue::Array(items)
}

fn parse_events_json(raw: &str) -> Result<Vec<AdapterEvent>, String> {
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    let arr = doc
        .root()
        .as_array()
        .ok_or_else(|| "events must be array".to_owned())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let o = item
            .as_object()
            .ok_or_else(|| "event must be object".to_owned())?;
        let kind = o
            .get("type")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "event missing type".to_owned())?;
        let usage = o
            .get("usage")
            .and_then(JsonValue::as_object)
            .map(|u| Usage {
                input_tokens: u
                    .get("inputTokens")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64)
                    .unwrap_or(0),
                output_tokens: u
                    .get("outputTokens")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64)
                    .unwrap_or(0),
                cached_input_tokens: u
                    .get("cachedInputTokens")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64),
                cache_read_input_tokens: u
                    .get("cacheReadInputTokens")
                    .or_else(|| u.get("cachedInputTokens"))
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64),
                cache_creation_input_tokens: u
                    .get("cacheCreationInputTokens")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64),
                reasoning_output_tokens: u
                    .get("reasoningOutputTokens")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u64),
                upstream_reported: true,
                ..Usage::default()
            });
        let ev = match kind {
            "heartbeat" => AdapterEvent::Heartbeat {
                replay_unsafe: false,
                preflight_ready: false,
            },
            "text_delta" => AdapterEvent::TextDelta {
                text: o
                    .get("text")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                phase: None,
                anthropic_thinking_signature: None,
            },
            "thinking_delta" => AdapterEvent::ThinkingDelta {
                thinking: o
                    .get("thinking")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
            },
            "thinking_signature" => AdapterEvent::ThinkingSignature {
                signature: Opaque::text(
                    o.get("signature").and_then(JsonValue::as_str).unwrap_or(""),
                ),
                after_output: false,
            },
            "redacted_thinking" => AdapterEvent::RedactedThinking {
                data: Opaque::redacted(o.get("data").and_then(JsonValue::as_str).unwrap_or("")),
            },
            "reasoning_raw_delta" => AdapterEvent::ReasoningRawDelta {
                text: o
                    .get("text")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
            },
            "tool_call_start" => AdapterEvent::ToolCallStart {
                id: o
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                name: o
                    .get("name")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                provider_metadata: o.get("thoughtSignature").and_then(JsonValue::as_str).map(
                    |sig| ProviderOpaqueToolCallMetadata {
                        google: Some(GoogleToolCallMetadata {
                            thought_signature: Some(sig.to_owned()),
                        }),
                    },
                ),
            },
            "tool_call_delta" => AdapterEvent::ToolCallDelta {
                arguments: o
                    .get("arguments")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
            },
            "tool_call_end" => AdapterEvent::ToolCallEnd {
                incomplete: o
                    .get("incomplete")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
            },
            "done" => AdapterEvent::Done {
                usage,
                compaction_encrypted_content: None,
                stop_reason: o
                    .get("stopReason")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                end_turn: o.get("endTurn").and_then(JsonValue::as_bool),
                provider_state: None,
            },
            "incomplete" => AdapterEvent::Incomplete {
                reason: o
                    .get("reason")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("unknown")
                    .to_owned(),
                message: o
                    .get("message")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                usage,
                retryable: o.get("retryable").and_then(JsonValue::as_bool),
                end_turn: None,
                provider_state: None,
            },
            "error" => AdapterEvent::Error {
                message: o
                    .get("message")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("error")
                    .to_owned(),
                usage,
                status: o
                    .get("status")
                    .and_then(JsonValue::as_f64)
                    .map(|n| n as u16),
                error_type: o
                    .get("errorType")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                code: o.get("code").and_then(JsonValue::as_str).map(str::to_owned),
                api_key_recovery: false,
                retryable: o.get("retryable").and_then(JsonValue::as_bool),
                retry_after_seconds: None,
                replay_safe_before_output: None,
            },
            other => return Err(format!("unsupported event type: {other}")),
        };
        out.push(ev);
    }
    Ok(out)
}

fn decode_json_string_arg(raw: Option<&str>) -> Result<String, String> {
    let raw = raw.ok_or_else(|| "missing arg".to_owned())?;
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    doc.root()
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "expected JSON string".to_owned())
}

fn parse_doc_arg(raw: Option<&str>) -> Result<JsonDoc, String> {
    let raw = raw.ok_or_else(|| "missing body".to_owned())?;
    JsonDoc::parse_str(raw).map_err(|_| "invalid json".to_owned())
}

fn format_result<T>(
    res: Result<T, impl std::fmt::Display>,
    ok: impl FnOnce(T) -> String,
) -> String {
    match res {
        Ok(v) => format!("OK\t{}", ok(v)),
        Err(e) => format!("ERR\t{e}"),
    }
}

fn handle_chat_project(raw: Option<&str>) -> String {
    let doc = match parse_doc_arg(raw) {
        Ok(d) => d,
        Err(e) => return format!("ERR\t{e}"),
    };
    let mut ids = SequentialIdGenerator::new();
    format_result(
        project_chat_to_responses(&doc, &mut ids, &ChatProjectionOptions::default()),
        |proj| {
            JsonValue::Object(obj([
                ("body", proj.doc.into_value()),
                ("loss", loss_to_json(&proj.loss)),
            ]))
            .to_json_string()
        },
    )
}

fn handle_messages_project(raw: Option<&str>) -> String {
    let doc = match parse_doc_arg(raw) {
        Ok(d) => d,
        Err(e) => return format!("ERR\t{e}"),
    };
    let mut ids = SequentialIdGenerator::new();
    format_result(
        project_messages_to_responses(&doc, &mut ids, &MessagesProjectionOptions::default()),
        |proj| {
            JsonValue::Object(obj([
                ("body", proj.doc.into_value()),
                ("loss", loss_to_json(&proj.loss)),
            ]))
            .to_json_string()
        },
    )
}

fn handle_responses_parse(raw: Option<&str>) -> String {
    let doc = match parse_doc_arg(raw) {
        Ok(d) => d,
        Err(e) => return format!("ERR\t{e}"),
    };
    format_result(
        parse_responses_request(Arc::new(doc), CodecLimits::default()),
        |parsed| {
            let facts = parsed.request.facts();
            JsonValue::Object(obj([
                ("modelId", JsonValue::from(parsed.request.model_id.as_str())),
                ("stream", JsonValue::Bool(parsed.request.stream)),
                (
                    "systemPromptCount",
                    JsonValue::from(parsed.request.context.system_prompt.len() as u64),
                ),
                (
                    "messageCount",
                    JsonValue::from(parsed.request.context.messages.len() as u64),
                ),
                (
                    "toolCount",
                    JsonValue::from(parsed.request.context.tools.len() as u64),
                ),
                (
                    "reasoning",
                    parsed
                        .request
                        .options
                        .reasoning
                        .as_deref()
                        .map(JsonValue::from)
                        .unwrap_or(JsonValue::Null),
                ),
                (
                    "hideThinkingSummary",
                    JsonValue::Bool(parsed.request.options.hide_thinking_summary),
                ),
                (
                    "structuredOutput",
                    JsonValue::Bool(facts.ingress.structured_output),
                ),
                (
                    "forgedAnthropicInbound",
                    JsonValue::Bool(facts.ingress.anthropic_inbound),
                ),
                (
                    "forgedPrincipal",
                    JsonValue::Bool(facts.ingress.admission_principal_id.is_some()),
                ),
            ]))
            .to_json_string()
        },
    )
}

fn handle_responses_norm_sse(raw: Option<&str>) -> String {
    format_result(
        decode_json_string_arg(raw).and_then(|sse| {
            normalize_responses_sse(&sse, CodecLimits::default()).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn handle_chat_encode_req(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_doc_arg(raw).and_then(|doc| {
            let parsed = parse_responses_request(Arc::new(doc), CodecLimits::default())
                .map_err(|e| e.to_string())?;
            encode_chat_request(&parsed.request, &mut ids, &ChatEncodeOptions::default())
                .map_err(|e| e.to_string())
        }),
        |enc| enc.doc.to_json_string(),
    )
}

fn handle_messages_encode_req(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_doc_arg(raw).and_then(|doc| {
            let parsed = parse_responses_request(Arc::new(doc), CodecLimits::default())
                .map_err(|e| e.to_string())?;
            encode_messages_request(&parsed.request, &mut ids, &MessagesEncodeOptions::default())
                .map_err(|e| e.to_string())
        }),
        |enc| enc.doc.to_json_string(),
    )
}

fn handle_gemini_encode_req(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_doc_arg(raw).and_then(|doc| {
            let parsed = parse_responses_request(Arc::new(doc), CodecLimits::default())
                .map_err(|e| e.to_string())?;
            encode_gemini_request(
                &parsed.request,
                &mut ids,
                &GeminiEncodeOptions {
                    include_thoughts: true,
                    ..GeminiEncodeOptions::default()
                },
            )
            .map_err(|e| e.to_string())
        }),
        |enc| enc.doc.to_json_string(),
    )
}

fn handle_chat_decode_sse(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        decode_json_string_arg(raw).and_then(|sse| {
            decode_chat_sse(&sse, &mut ids, CodecLimits::default()).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn handle_chat_decode_json(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_doc_arg(raw).and_then(|doc| {
            decode_chat_json(&doc, &mut ids, CodecLimits::default()).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn parse_chat_stream_opts(raw: Option<&str>) -> Result<ChatStreamEncodeOptions, String> {
    let doc = parse_doc_arg(raw)?;
    let o = doc.root().as_object().ok_or("opts must be object")?;
    Ok(ChatStreamEncodeOptions {
        id: o
            .get("id")
            .and_then(JsonValue::as_str)
            .unwrap_or("chatcmpl-test")
            .to_owned(),
        model: o
            .get("model")
            .and_then(JsonValue::as_str)
            .unwrap_or("m")
            .to_owned(),
        created: o
            .get("created")
            .and_then(JsonValue::as_f64)
            .map(|n| n as u64)
            .unwrap_or(0),
        include_usage: o
            .get("includeUsage")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        limits: CodecLimits::default(),
    })
}

fn handle_chat_encode_sse(opts_raw: Option<&str>, events_raw: Option<&str>) -> String {
    format_result(
        parse_chat_stream_opts(opts_raw).and_then(|opts| {
            let ev = parse_events_json(events_raw.ok_or("missing events")?)?;
            encode_chat_sse(&ev, &opts).map_err(|e| e.to_string())
        }),
        |sse| JsonValue::from(sse).to_json_string(),
    )
}

fn handle_chat_fold_json(opts_raw: Option<&str>, events_raw: Option<&str>) -> String {
    format_result(
        parse_chat_stream_opts(opts_raw).and_then(|opts| {
            let ev = parse_events_json(events_raw.ok_or("missing events")?)?;
            fold_chat_json(&ev, &opts).map_err(|e| e.to_string())
        }),
        |outcome| match outcome {
            ChatFoldedOutcome::Completion(doc) => JsonValue::Object(obj([
                ("kind", JsonValue::from("completion")),
                ("body", doc.into_value()),
            ]))
            .to_json_string(),
            ChatFoldedOutcome::Error { status, body } => JsonValue::Object(obj([
                ("kind", JsonValue::from("error")),
                ("status", JsonValue::from(u64::from(status))),
                ("body", body.into_value()),
            ]))
            .to_json_string(),
        },
    )
}

fn handle_messages_decode_sse(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        decode_json_string_arg(raw).and_then(|sse| {
            decode_messages_sse(&sse, &mut ids, CodecLimits::default()).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn handle_messages_decode_json(raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_doc_arg(raw).and_then(|doc| {
            decode_messages_json(&doc, &mut ids, CodecLimits::default()).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn parse_messages_stream_opts(raw: Option<&str>) -> Result<MessagesStreamEncodeOptions, String> {
    let doc = parse_doc_arg(raw)?;
    let o = doc.root().as_object().ok_or("opts must be object")?;
    Ok(MessagesStreamEncodeOptions {
        id: o
            .get("id")
            .and_then(JsonValue::as_str)
            .unwrap_or("msg_test")
            .to_owned(),
        model: o
            .get("model")
            .and_then(JsonValue::as_str)
            .unwrap_or("m")
            .to_owned(),
        input_token_floor: o
            .get("inputTokenFloor")
            .and_then(JsonValue::as_f64)
            .map(|n| n as u64),
        limits: CodecLimits::default(),
    })
}

fn handle_messages_encode_sse(opts_raw: Option<&str>, events_raw: Option<&str>) -> String {
    format_result(
        parse_messages_stream_opts(opts_raw).and_then(|opts| {
            let ev = parse_events_json(events_raw.ok_or("missing events")?)?;
            encode_messages_sse(&ev, &opts).map_err(|e| e.to_string())
        }),
        |sse| JsonValue::from(sse).to_json_string(),
    )
}

fn handle_messages_fold_json(opts_raw: Option<&str>, events_raw: Option<&str>) -> String {
    format_result(
        parse_messages_stream_opts(opts_raw).and_then(|opts| {
            let ev = parse_events_json(events_raw.ok_or("missing events")?)?;
            fold_messages_json(&ev, &opts).map_err(|e| e.to_string())
        }),
        |outcome| match outcome {
            MessagesFoldedOutcome::Message(doc) => JsonValue::Object(obj([
                ("kind", JsonValue::from("message")),
                ("body", doc.into_value()),
            ]))
            .to_json_string(),
            MessagesFoldedOutcome::Error { status, body } => JsonValue::Object(obj([
                ("kind", JsonValue::from("error")),
                ("status", JsonValue::from(u64::from(status))),
                ("body", body.into_value()),
            ]))
            .to_json_string(),
        },
    )
}

fn parse_gemini_decode_opts(raw: Option<&str>) -> Result<GeminiDecodeOptions, String> {
    let doc = parse_doc_arg(raw)?;
    let o = doc.root().as_object().ok_or("opts must be object")?;
    let mode = match o.get("mode").and_then(JsonValue::as_str) {
        Some("vertex") => GeminiMode::Vertex,
        Some("cloud-code-assist") => GeminiMode::CloudCodeAssist,
        _ => GeminiMode::AiStudio,
    };
    Ok(GeminiDecodeOptions {
        mode,
        include_thought_summaries: o
            .get("includeThoughtSummaries")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        limits: CodecLimits::default(),
    })
}

fn handle_gemini_decode_sse(opts_raw: Option<&str>, sse_raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_gemini_decode_opts(opts_raw).and_then(|opts| {
            let sse = decode_json_string_arg(sse_raw)?;
            decode_gemini_sse(&sse, &mut ids, &opts).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn handle_gemini_decode_json(opts_raw: Option<&str>, body_raw: Option<&str>) -> String {
    let mut ids = SequentialIdGenerator::new();
    format_result(
        parse_gemini_decode_opts(opts_raw).and_then(|opts| {
            let doc = parse_doc_arg(body_raw)?;
            decode_gemini_json(&doc, &mut ids, &opts).map_err(|e| e.to_string())
        }),
        |events| events_to_json(&events).to_json_string(),
    )
}

fn handle_stop_reason(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return "ERR\tmissing reason".to_owned();
    };
    let label = match classify_stop_reason(raw) {
        StopReasonClass::Normal => "normal",
        StopReasonClass::MaxTokens => "max_tokens",
        StopReasonClass::ContentFilter => "content_filter",
        StopReasonClass::MalformedOutput => "malformed_output",
        StopReasonClass::Error => "error",
        StopReasonClass::Unknown => "unknown",
    };
    format!("OK\t{label}")
}

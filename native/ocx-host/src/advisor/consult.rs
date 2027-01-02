//! Advisor consultation loopback request builder and bounded SSE/JSON response parser.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::context::{
    ADVISOR_QUESTION_ONLY_INSTRUCTION, ADVISOR_SYSTEM_INSTRUCTION, AdvisorContextInput,
    build_advisor_user_prompt, cut_head_chars,
};
use super::{AdvisorContextMode, AdvisorEffort};

/// Bound the loopback JSON/SSE response; advice is prose, not data dumps.
pub const MAX_ADVISOR_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// Advice length cap handed to the worker.
pub const MAX_ADVICE_CHARS: usize = 16_000;
/// Minimum failure backoff duration (1 hour in ms) matching `src/advisor/failure-backoff.ts`.
pub const ADVISOR_FAILURE_BACKOFF_MS: i64 = 60 * 60_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvisorConsultationResult {
    pub ok: bool,
    pub advice: String,
    pub advisor_model: String,
    pub cancelled: bool,
    pub backoff_ms: Option<i64>,
    pub error: Option<String>,
    pub duration_ms: u64,
    pub usage: Option<AdvisorUsage>,
    pub effective_effort: Option<String>,
}

/// Build the `/v1/chat/completions` JSON request body for an advisor consultation.
pub fn build_advisor_chat_request_body(
    input: &AdvisorContextInput<'_>,
    effort: AdvisorEffort,
) -> Value {
    let system_prompt = match input.context_mode {
        AdvisorContextMode::QuestionOnly => ADVISOR_QUESTION_ONLY_INSTRUCTION,
        AdvisorContextMode::Context | AdvisorContextMode::Full => ADVISOR_SYSTEM_INSTRUCTION,
    };
    json!({
        "model": input.advisor_model,
        "stream": true,
        "reasoning_effort": effort.as_str(),
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": build_advisor_user_prompt(input) }
        ]
    })
}

/// Compute advisor backoff duration from `Retry-After` (delta seconds or HTTP date), floored at 1h.
pub fn advisor_backoff_ms(retry_after: Option<&str>) -> i64 {
    advisor_backoff_ms_at(retry_after, crate::usage_store::unix_now_ms())
}

pub fn advisor_backoff_ms_at(retry_after: Option<&str>, now_ms: i64) -> i64 {
    let Some(raw) = retry_after.map(str::trim).filter(|s| !s.is_empty()) else {
        return ADVISOR_FAILURE_BACKOFF_MS;
    };
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let delay_ms = match raw.parse::<i64>() {
            Ok(secs) => secs.saturating_mul(1_000),
            Err(_) => i64::MAX.saturating_sub(now_ms.max(0)),
        };
        return ADVISOR_FAILURE_BACKOFF_MS.max(delay_ms);
    }
    if let Some(target_ms) = parse_http_date_ms(raw) {
        return ADVISOR_FAILURE_BACKOFF_MS.max(target_ms.saturating_sub(now_ms));
    }
    ADVISOR_FAILURE_BACKOFF_MS
}

fn parse_ascii_u32(raw: &str) -> Option<u32> {
    if raw.is_empty() || raw.len() > 4 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

fn days_in_month(year: i64, month: i64) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn parse_http_date_ms(raw: &str) -> Option<i64> {
    // IMF-fixdate: "Wed, 21 Oct 2015 07:28:00 GMT"
    let (_, rest) = raw.split_once(',')?;
    let parts: Vec<&str> = rest.split_whitespace().collect();
    if parts.len() != 5 || !parts[4].eq_ignore_ascii_case("GMT") {
        return None;
    }
    let day = parse_ascii_u32(parts[0])?;
    let month: i64 = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year = i64::from(parse_ascii_u32(parts[2])?);
    if !(100..=9999).contains(&year) {
        return None;
    }
    if day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let hms: Vec<&str> = parts[3].split(':').collect();
    if hms.len() != 3 {
        return None;
    }
    let hour = parse_ascii_u32(hms[0])?;
    let minute = parse_ascii_u32(hms[1])?;
    let second = parse_ascii_u32(hms[2])?;
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let days = crate::combo_cooldown::days_from_civil(year, month, i64::from(day));
    let secs = days
        .saturating_mul(86_400)
        .saturating_add(i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second));
    Some(secs.saturating_mul(1_000))
}

/// Parse an advisor loopback HTTP response (SSE or JSON) with strict byte & terminal bounds.
pub fn parse_advisor_http_response(
    status: u16,
    content_type: Option<&str>,
    retry_after: Option<&str>,
    effective_effort: Option<String>,
    body: &[u8],
    advisor_model: &str,
    duration_ms: u64,
) -> AdvisorConsultationResult {
    if matches!(status, 401 | 403 | 404 | 429) {
        return AdvisorConsultationResult {
            ok: false,
            advice: String::new(),
            advisor_model: advisor_model.to_owned(),
            cancelled: false,
            backoff_ms: Some(advisor_backoff_ms(retry_after)),
            error: Some(format!("advisor HTTP {status}")),
            duration_ms,
            usage: None,
            effective_effort: None,
        };
    }

    if body.len() > MAX_ADVISOR_RESPONSE_BYTES {
        return AdvisorConsultationResult {
            ok: false,
            advice: String::new(),
            advisor_model: advisor_model.to_owned(),
            cancelled: false,
            backoff_ms: None,
            error: Some("advisor response exceeded byte bound".to_owned()),
            duration_ms,
            usage: None,
            effective_effort: None,
        };
    }

    let text = String::from_utf8_lossy(body);
    let explicit_sse = content_type
        .map(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false);
    let streaming_sse = explicit_sse || looks_like_sse(text.trim_start());

    if !(200..300).contains(&status) {
        let backoff = if status == 400 && !streaming_sse {
            serde_json::from_str::<Value>(&text)
                .ok()
                .filter(has_advisor_backoff_error)
                .map(|_| advisor_backoff_ms(retry_after))
        } else {
            None
        };
        return AdvisorConsultationResult {
            ok: false,
            advice: String::new(),
            advisor_model: advisor_model.to_owned(),
            cancelled: false,
            backoff_ms: backoff,
            error: Some(format!("advisor HTTP {status}")),
            duration_ms,
            usage: None,
            effective_effort: None,
        };
    }

    if streaming_sse {
        parse_sse_body(
            &text,
            explicit_sse,
            retry_after,
            effective_effort,
            advisor_model,
            duration_ms,
        )
    } else {
        parse_json_body(
            &text,
            retry_after,
            effective_effort,
            advisor_model,
            duration_ms,
        )
    }
}

fn looks_like_sse(trimmed: &str) -> bool {
    trimmed.starts_with("data:")
        || trimmed.starts_with("event:")
        || trimmed.starts_with("id:")
        || trimmed.starts_with("retry:")
        || trimmed.starts_with(':')
}

#[derive(Default)]
struct SseParseState {
    streamed_text: String,
    fallback_message_text: Option<String>,
    usage: Option<AdvisorUsage>,
    stream_error: bool,
    backoff_error: bool,
    saw_malformed_json: bool,
    saw_any_data: bool,
    saw_done: bool,
    saw_terminal: bool,
}

impl SseParseState {
    fn dispatch(&mut self, lines: &mut Vec<&str>) {
        if lines.is_empty() {
            return;
        }
        let data_str = lines.join("\n");
        lines.clear();
        if data_str.is_empty() {
            return;
        }
        if data_str == "[DONE]" {
            self.saw_done = true;
            self.saw_terminal = true;
            return;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(&data_str) else {
            self.saw_malformed_json = true;
            return;
        };
        if extract_stream_error(&chunk) {
            self.stream_error = true;
            self.backoff_error |= has_advisor_backoff_error(&chunk);
            return;
        }
        if is_terminal_stream_chunk(&chunk) {
            self.saw_terminal = true;
        }
        if let Some(delta) = extract_delta_content(&chunk) {
            self.streamed_text.push_str(&delta);
        }
        if let Some(full_msg) = extract_content(&chunk) {
            self.fallback_message_text = Some(full_msg);
        }
        if let Some(u) = extract_usage(&chunk) {
            self.usage = Some(u);
        }
    }
}

fn parse_sse_body(
    text: &str,
    explicit_sse: bool,
    retry_after: Option<&str>,
    effective_effort: Option<String>,
    advisor_model: &str,
    duration_ms: u64,
) -> AdvisorConsultationResult {
    let mut state = SseParseState::default();
    let mut event_data: Vec<&str> = Vec::new();

    for raw_line in text.split('\n') {
        if state.saw_done || state.backoff_error {
            break;
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            state.dispatch(&mut event_data);
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, val) = match line.find(':') {
            Some(pos) => (&line[..pos], &line[pos + 1..]),
            None => (line, ""),
        };
        if field != "data" {
            continue;
        }
        state.saw_any_data = true;
        let value = val.strip_prefix(' ').unwrap_or(val);
        event_data.push(value);
    }
    if !state.saw_done {
        state.dispatch(&mut event_data);
    }

    if state.backoff_error {
        return fail_result(
            advisor_model,
            "advisor stream rejected",
            Some(advisor_backoff_ms(retry_after)),
            duration_ms,
        );
    }
    if state.stream_error {
        return fail_result(advisor_model, "advisor HTTP 502", None, duration_ms);
    }
    if state.saw_malformed_json {
        return fail_result(
            advisor_model,
            "advisor returned non-JSON",
            None,
            duration_ms,
        );
    }
    if state.saw_any_data && !state.saw_terminal {
        return fail_result(
            advisor_model,
            "advisor stream ended before completion",
            None,
            duration_ms,
        );
    }
    if !state.saw_any_data && !explicit_sse {
        return fail_result(
            advisor_model,
            "advisor returned non-JSON",
            None,
            duration_ms,
        );
    }

    let content = if !state.streamed_text.trim().is_empty() {
        Some(state.streamed_text)
    } else {
        state.fallback_message_text
    };
    finish_success(
        content,
        advisor_model,
        duration_ms,
        state.usage,
        effective_effort,
    )
}

fn parse_json_body(
    text: &str,
    retry_after: Option<&str>,
    effective_effort: Option<String>,
    advisor_model: &str,
    duration_ms: u64,
) -> AdvisorConsultationResult {
    let Ok(payload) = serde_json::from_str::<Value>(text) else {
        return fail_result(
            advisor_model,
            "advisor returned non-JSON",
            None,
            duration_ms,
        );
    };
    if extract_stream_error(&payload) {
        let backoff = has_advisor_backoff_error(&payload).then(|| advisor_backoff_ms(retry_after));
        return fail_result(advisor_model, "advisor HTTP 502", backoff, duration_ms);
    }
    let content = extract_content(&payload);
    let usage = extract_usage(&payload);
    finish_success(content, advisor_model, duration_ms, usage, effective_effort)
}

fn finish_success(
    content: Option<String>,
    advisor_model: &str,
    duration_ms: u64,
    usage: Option<AdvisorUsage>,
    effective_effort: Option<String>,
) -> AdvisorConsultationResult {
    let Some(content) = content else {
        return fail_result(advisor_model, "advisor returned no text", None, duration_ms);
    };
    let bounded = if content.chars().count() > MAX_ADVICE_CHARS {
        format!(
            "{}… [truncated]",
            cut_head_chars(&content, MAX_ADVICE_CHARS)
        )
    } else {
        content
    };
    AdvisorConsultationResult {
        ok: true,
        advice: bounded,
        advisor_model: advisor_model.to_owned(),
        cancelled: false,
        backoff_ms: None,
        error: None,
        duration_ms,
        usage,
        effective_effort,
    }
}

fn fail_result(
    advisor_model: &str,
    error: &str,
    backoff_ms: Option<i64>,
    duration_ms: u64,
) -> AdvisorConsultationResult {
    AdvisorConsultationResult {
        ok: false,
        advice: String::new(),
        advisor_model: advisor_model.to_owned(),
        cancelled: false,
        backoff_ms,
        error: Some(error.to_owned()),
        duration_ms,
        usage: None,
        effective_effort: None,
    }
}

fn text_from_field(content: Option<&Value>, allow_whitespace_only: bool) -> Option<String> {
    let val = content?;
    match val {
        Value::String(s) => {
            let non_empty = if allow_whitespace_only {
                !s.is_empty()
            } else {
                !s.trim().is_empty()
            };
            non_empty.then(|| s.clone())
        }
        Value::Array(parts) => {
            let joined: String = parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect();
            let non_empty = if allow_whitespace_only {
                !joined.is_empty()
            } else {
                !joined.trim().is_empty()
            };
            non_empty.then_some(joined)
        }
        _ => None,
    }
}

fn extract_content(payload: &Value) -> Option<String> {
    let choice = payload.get("choices")?.as_array()?.first()?;
    let message = choice.get("message")?;
    text_from_field(message.get("content"), false)
}

fn extract_delta_content(payload: &Value) -> Option<String> {
    let choice = payload.get("choices")?.as_array()?.first()?;
    let delta = choice.get("delta")?;
    text_from_field(delta.get("content"), true)
}

fn extract_stream_error(payload: &Value) -> bool {
    payload
        .get("error")
        .is_some_and(|e| !e.is_null() && *e != Value::Bool(false))
}

pub fn has_advisor_backoff_error(payload: &Value) -> bool {
    let Some(err) = payload.get("error").and_then(Value::as_object) else {
        return false;
    };
    [err.get("type"), err.get("code")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|code| {
            matches!(
                code,
                "rate_limit_error"
                    | "rate_limit_exceeded"
                    | "insufficient_quota"
                    | "authentication_error"
                    | "invalid_api_key"
                    | "permission_error"
                    | "model_not_found"
            )
        })
}

fn is_terminal_stream_chunk(chunk: &Value) -> bool {
    if matches!(
        chunk.get("type").and_then(Value::as_str),
        Some("response.completed" | "response.done")
    ) {
        return true;
    }
    chunk
        .get("choices")
        .and_then(Value::as_array)
        .is_some_and(|choices| {
            choices
                .iter()
                .any(|c| c.get("finish_reason").and_then(Value::as_str).is_some())
        })
}

fn extract_usage(payload: &Value) -> Option<AdvisorUsage> {
    let usage = payload.get("usage")?.as_object()?;
    let input_tokens = usage.get("prompt_tokens").and_then(Value::as_u64);
    let output_tokens = usage.get("completion_tokens").and_then(Value::as_u64);
    let total_tokens = usage.get("total_tokens").and_then(Value::as_u64);
    if input_tokens.is_none() && output_tokens.is_none() && total_tokens.is_none() {
        return None;
    }
    Some(AdvisorUsage {
        input_tokens,
        output_tokens,
        total_tokens,
    })
}

//! Repair-failure evidence extraction from paired tool calls and results.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::evidence_grammar::{ValidationCommand, parse_validation_command, sha256_hex};
use super::{AdvisorContentPart, AdvisorParsedRequest, AdvisorRole};

pub use super::evidence_grammar::advisor_evidence_tool;

const MAX_REPAIR_SCAN_MESSAGES: usize = 512;
const MAX_OUTPUT_EXCERPT_CHARS: usize = 1_600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorFailureSnapshot {
    pub message: usize,
    pub exit_code: i64,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorRepairStep {
    pub message: usize,
    pub tool: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvisorRepairEvidence {
    pub id: String,
    pub command: String,
    pub first_failure: AdvisorFailureSnapshot,
    pub repair: AdvisorRepairStep,
    pub repeated_failure: AdvisorFailureSnapshot,
}

#[derive(Debug, Clone)]
struct TrackedCall {
    tool: String,
    args: serde_json::Map<String, Value>,
    invoked_at: usize,
}

#[derive(Debug, Clone)]
struct TrackedFailure {
    failure: AdvisorFailureSnapshot,
    call_id: String,
    repair: Option<(AdvisorRepairStep, String)>,
}

fn excerpt(text: &str) -> String {
    let count = text.chars().count();
    if count <= MAX_OUTPUT_EXCERPT_CHARS {
        return text.to_owned();
    }
    let head: String = text.chars().take(800).collect();
    let tail: String = text.chars().skip(count.saturating_sub(800)).collect();
    format!("{head}\n[output truncated]\n{tail}")
}

/// Shell envelope status only. Test prose such as "FAIL" is not an exit status.
pub fn parse_exit_code(text: &str) -> Option<i64> {
    let json_slice = text
        .find("\nOutput:\n")
        .map_or(text, |idx| &text[idx + "\nOutput:\n".len()..]);
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(json_slice) {
        let code = map.get("exit_code").or_else(|| map.get("exitCode"));
        if let Some(n) = code.and_then(Value::as_i64) {
            return Some(n);
        }
    }
    for line in text.lines() {
        let trimmed = line.trim_end();
        for prefix in [
            "Process exited with code",
            "Process exit code:",
            "Exit code:",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix)
                && let Ok(code) = rest.trim().parse::<i64>()
            {
                return Some(code);
            }
        }
    }
    None
}

fn extract_session_id(text: &str) -> Option<String> {
    if let Some(idx) = text.find("Process running with session ID ") {
        let rest = &text[idx + "Process running with session ID ".len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return Some(digits);
        }
    }
    if let Some(idx) = text.find("\"session_id\"") {
        let rest = &text[idx + "\"session_id\"".len()..];
        let colon = rest.find(':')?;
        let after = rest[colon + 1..].trim_start();
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            return Some(digits);
        }
    }
    None
}

/// Reconstruct repeated validation failure evidence after the latest user turn.
pub fn collect_advisor_repair_evidence(
    parsed: &AdvisorParsedRequest,
) -> Option<AdvisorRepairEvidence> {
    let mut calls: HashMap<String, TrackedCall> = HashMap::new();
    let mut sessions: HashMap<String, ValidationCommand> = HashMap::new();
    let mut failures: HashMap<String, TrackedFailure> = HashMap::new();
    let mut candidate: Option<AdvisorRepairEvidence> = None;
    let mut candidate_fingerprint: Option<String> = None;

    let messages = &parsed.messages;
    let after_user = messages
        .iter()
        .rposition(|m| m.role == AdvisorRole::User)
        .map_or(0, |idx| idx + 1);
    let start = after_user.max(messages.len().saturating_sub(MAX_REPAIR_SCAN_MESSAGES));

    for (i, message) in messages.iter().enumerate().skip(start) {
        if message.role == AdvisorRole::Assistant {
            for part in &message.content {
                if let AdvisorContentPart::ToolCall {
                    id,
                    name,
                    arguments,
                } = part
                {
                    let (tool, args) = advisor_evidence_tool(name, arguments);
                    calls.insert(
                        id.clone(),
                        TrackedCall {
                            tool,
                            args,
                            invoked_at: i + 1,
                        },
                    );
                }
            }
            continue;
        }
        if message.role != AdvisorRole::ToolResult {
            continue;
        }
        let Some(call_id) = message.tool_call_id.as_deref() else {
            continue;
        };
        let Some(call) = calls.remove(call_id) else {
            continue;
        };
        let output = message.text_content();
        if matches!(
            call.tool.as_str(),
            "apply_patch" | "Write" | "Edit" | "write_file" | "edit_file"
        ) && !message.is_error
        {
            let trimmed = output.trim();
            if !trimmed.is_empty() && !starts_with_error_word(trimmed) {
                for failure in failures.values_mut() {
                    if call.invoked_at > failure.failure.message {
                        failure.repair = Some((
                            AdvisorRepairStep {
                                message: i + 1,
                                tool: call.tool.clone(),
                            },
                            call_id.to_owned(),
                        ));
                    }
                }
            }
            continue;
        }

        let check = if matches!(
            call.tool.as_str(),
            "exec_command" | "shell_command" | "shell" | "Bash" | "bash"
        ) {
            parse_validation_command(&call.args, call.invoked_at)
        } else if call.tool == "write_stdin" {
            let sid = value_as_session_key(call.args.get("session_id"));
            sessions.get(&sid).cloned()
        } else {
            None
        };
        let Some(check) = check else {
            continue;
        };

        let Some(code) = parse_exit_code(&output) else {
            if let Some(sid) = extract_session_id(&output) {
                sessions.insert(sid, check);
            }
            continue;
        };
        if call.tool == "write_stdin" {
            let sid = value_as_session_key(call.args.get("session_id"));
            sessions.remove(&sid);
        }
        if code == 0 {
            failures.remove(&check.fingerprint);
            if candidate_fingerprint.as_deref() == Some(check.fingerprint.as_str()) {
                candidate = None;
                candidate_fingerprint = None;
            }
            continue;
        }

        let failure = AdvisorFailureSnapshot {
            message: i + 1,
            exit_code: code,
            output: excerpt(&output),
        };
        if let Some(earlier) = failures.get(&check.fingerprint)
            && let Some((repair_step, repair_call_id)) = &earlier.repair
            && check.invoked_at > repair_step.message
        {
            let id_payload = serde_json::to_string(&(
                &check.fingerprint,
                &earlier.call_id,
                repair_call_id,
                call_id,
            ))
            .unwrap_or_default();
            candidate = Some(AdvisorRepairEvidence {
                id: sha256_hex(&id_payload),
                command: check.command.clone(),
                first_failure: earlier.failure.clone(),
                repair: repair_step.clone(),
                repeated_failure: failure.clone(),
            });
            candidate_fingerprint = Some(check.fingerprint.clone());
        }
        failures.insert(
            check.fingerprint,
            TrackedFailure {
                failure,
                call_id: call_id.to_owned(),
                repair: None,
            },
        );
    }

    candidate
}

fn value_as_session_key(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
        None => "undefined".to_owned(),
    }
}

fn starts_with_error_word(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    for word in ["error", "failed", "failure"] {
        if let Some(rest) = lower.strip_prefix(word)
            && rest
                .chars()
                .next()
                .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
        {
            return true;
        }
    }
    false
}

use crate::json_lite::{EventProjection, JsonValue};
use crate::turn_state::is_body_replay_veto_value;
use crate::{CommitDecision, CommitReason, OutputCommitGate, SseFrame, TerminalKind};

#[derive(Debug)]
pub struct ObservedFrame {
    pub frame: SseFrame,
    pub terminal: Option<TerminalKind>,
    pub named_without_data: bool,
    pub event: Option<EventObservation>,
}

impl From<SseFrame> for ObservedFrame {
    fn from(frame: SseFrame) -> Self {
        Self {
            frame,
            terminal: None,
            named_without_data: false,
            event: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct EventUsage {
    pub input: u64,
    pub output: u64,
    pub total: Option<u64>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct EventError {
    pub bare: bool,
    pub has_output: bool,
    pub code: Option<String>,
    pub error_type: Option<String>,
    pub status: Option<u16>,
    pub message: Option<String>,
    pub detail: Option<String>,
    pub incomplete_reason: Option<String>,
}

#[derive(Debug)]
pub struct EventObservation {
    pub usage: Option<EventUsage>,
    pub error: Option<Box<EventError>>,
    pub bare_retry_eligible: bool,
    pub body_veto: bool,
    pub replay_unsafe: bool,
    pub semantic_output: bool,
    pub(crate) decision: CommitDecision,
    pub(crate) created: bool,
}

impl EventObservation {
    pub(crate) fn new(name: Option<&str>, projection: Option<&EventProjection<'_>>) -> Self {
        let root = projection.map(|p| &p.value);
        let admitted = projection.filter(|p| !p.over_budget).map(|p| &p.value);
        let mut gate = OutputCommitGate::new();
        let decision = gate.observe_parsed_payload(name, admitted);
        let ty = root.and_then(|v| v.get("type")).and_then(JsonValue::as_str);
        let semantic = |d: &CommitDecision| {
            matches!(d, CommitDecision::Committed(CommitReason::OutputEvent(_)))
        };
        let semantic_output = if name.is_some_and(|n| !n.is_empty() && Some(n) != ty) {
            semantic(&OutputCommitGate::new().observe_parsed_payload(None, admitted))
        } else {
            semantic(&decision)
        };
        Self {
            usage: root.and_then(usage),
            error: root
                .and_then(|v| EventError::from_event(v, name, ty))
                .map(Box::new),
            bare_retry_eligible: admitted.is_some()
                && ty == Some("error")
                && matches!(name, None | Some("" | "error")),
            body_veto: root.is_some_and(is_body_replay_veto_value),
            replay_unsafe: root
                .is_some_and(|v| unsafe_flag(v) || v.get("response").is_some_and(unsafe_flag)),
            semantic_output,
            decision,
            created: gate.response_created_seen(),
        }
    }

    pub(crate) fn rewrite_failure(
        &mut self,
        error_type: &str,
        code: Option<&str>,
        preserved: Option<&JsonValue>,
    ) {
        if preserved.is_none() {
            self.usage = None;
            self.replay_unsafe = false;
            self.semantic_output = false;
        }
        self.error = Some(Box::new(EventError {
            code: code.map(str::to_owned),
            error_type: Some(error_type.to_owned()),
            status: preserved.and_then(explicit_status),
            ..Default::default()
        }));
        self.bare_retry_eligible = false;
        self.body_veto = true;
        self.created = false;
        self.decision = CommitDecision::AcceptedTerminal(TerminalKind::Failed);
    }
}

fn explicit_status(value: &JsonValue) -> Option<u16> {
    value
        .get("status")
        .and_then(JsonValue::as_u64)
        .filter(|n| (400..=599).contains(n))
        .map(|n| n as u16)
}

fn unsafe_flag(value: &JsonValue) -> bool {
    value
        .get("replayUnsafe")
        .or_else(|| value.get("replay_unsafe"))
        .is_some_and(|flag| flag.as_bool() != Some(false))
}

fn usage(root: &JsonValue) -> Option<EventUsage> {
    let value = root
        .get("response")
        .and_then(|r| r.get("usage"))
        .or_else(|| root.get("usage"))?;
    let count = |key| value.get(key).and_then(JsonValue::as_u64);
    let input = count("input_tokens");
    let output = count("output_tokens");
    let total = count("total_tokens");
    (input.is_some() || output.is_some() || total.is_some()).then_some(EventUsage {
        input: input.unwrap_or(0),
        output: output.unwrap_or(0),
        total,
    })
}

impl EventError {
    fn from_event(root: &JsonValue, name: Option<&str>, ty: Option<&str>) -> Option<Self> {
        let bare = ty == Some("error") || (ty.is_none() && name == Some("error"));
        if !bare && !matches!(ty, Some("response.failed" | "response.incomplete")) {
            return None;
        }
        let response = root.get("response");
        let nested = response.and_then(|r| r.get("error"));
        let error = root.get("error");
        let carriers = [
            nested,
            response.and_then(|r| r.get("last_error")),
            error,
            Some(root),
        ];
        let text = |field, skip_error: bool| {
            carriers.iter().flatten().find_map(|v| {
                v.get(field)
                    .and_then(JsonValue::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && (!skip_error || !s.eq_ignore_ascii_case("error")))
                    .map(str::to_owned)
            })
        };
        let bare_source = error.filter(|v| v.as_object().is_some()).unwrap_or(root);
        let error_type = if bare {
            bare_source
                .get("type")
                .and_then(JsonValue::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("error"))
                .map(str::to_owned)
        } else {
            text("type", true)
        };
        let status = [Some(root), error, nested]
            .into_iter()
            .flatten()
            .find_map(explicit_status);
        let detail = [nested, error, Some(root)]
            .into_iter()
            .flatten()
            .find_map(|v| v.get("message"))
            .and_then(JsonValue::as_str)
            .map(str::to_owned);
        let incomplete_reason = [response, Some(root)].into_iter().flatten().find_map(|v| {
            v.get("incomplete_details")?
                .get("reason")?
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
        Some(Self {
            bare,
            error_type,
            status,
            detail,
            incomplete_reason,
            has_output: [Some(root), response].into_iter().flatten().any(|v| {
                v.get("output")
                    .and_then(JsonValue::as_array)
                    .is_some_and(|a| !a.is_empty())
            }),
            code: text("code", false),
            message: bare_source
                .get("message")
                .and_then(JsonValue::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        })
    }
}

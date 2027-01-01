//! Per-turn NDJSON-RPC 2.0 state machine for `agy acp`.
//!
//! Handles `initialize` -> `session/new` / `session/resume` -> `session/set_config_option`
//! -> `session/prompt`, unconditional `session/request_permission` cancellation, and
//! `session/update` projection.

mod output;
mod replies;

use serde_json::Value;

use crate::options::{
    AcpConfigOption, ModelPhase, current_selection, find_selector, match_value,
    parse_config_options, prove_model,
};
use crate::pool::{AGY_IDLE_RESUME_CLARIFICATION, ChatMessage, is_false_server_restart_notice};
use crate::protocol::{
    ACP_AUTH_REQUIRED, AcpFailureCode, AcpSystemPromptMode, AcpUsage, ClassifiedFrame,
    FrameErrorInfo, JsonRpcId, TurnEvent, acp_update_to_events, classify_frame, initialize_frame,
    map_acp_usage_update, method_not_found_frame, permission_cancelled_frame, session_cancel_frame,
    set_config_option_frame,
};
use crate::turn_io::{TurnRunInput, TurnRunOutput, TurnWriter, map_model_proof_error};
use crate::types::{AcpError, TurnStopReason};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingKind {
    Initialize,
    SessionNew,
    SessionResume,
    SetModel,
    SetThought,
    Prompt,
}

pub(crate) struct TurnState<'a> {
    pub input: TurnRunInput<'a>,
    next_id: i64,
    pending: Option<(JsonRpcId, PendingKind)>,
    supports_resume: bool,
    system_on_session: bool,
    system_mode: AcpSystemPromptMode,
    pub session_id: Option<String>,
    resume_session_id: Option<String>,
    resumed_cold_session: bool,
    suppress_false_restart: bool,
    suppressed_notice: bool,
    idle_clarification: Option<&'static str>,
    delta_messages: Option<Vec<ChatMessage>>,
    config_state: Vec<AcpConfigOption>,
    last_config_options: Option<Value>,
    model_setter_pending: bool,
    pub prompting: bool,
    pub capture_deadline: Option<tokio::time::Instant>,
    pub prompt_id: Option<JsonRpcId>,
    fixed_thinking: bool,
    events: Vec<TurnEvent>,
    output: output::Output,
    emitted_text: String,
    emitted_thinking: String,
    provisional_usage: Option<AcpUsage>,
    permission_refusals: u64,
    rejected_requests: u64,
    refused_builtin_permission: bool,
    pub stop_outcome: Option<(TurnStopReason, Option<AcpUsage>)>,
}

impl<'a> TurnState<'a> {
    pub(crate) fn new(input: TurnRunInput<'a>) -> Self {
        let reused_live = input.reused_live;
        let resumed_cold_session = !reused_live && input.resume_session_id.is_some();
        let suppress_false_restart = input.was_idle_reclaimed;
        let idle_clarification = suppress_false_restart.then_some(AGY_IDLE_RESUME_CLARIFICATION);
        let session_id = reused_live
            .then(|| input.resume_session_id.clone())
            .flatten();
        let resume_session_id = input.resume_session_id.clone();
        let delta_messages = input.delta_messages.clone();
        let next_id = input.initial_next_id;
        let last_config_options = input.initial_config_options.clone();
        Self {
            input,
            next_id,
            pending: None,
            supports_resume: reused_live,
            system_on_session: false,
            system_mode: AcpSystemPromptMode::Session,
            session_id,
            resume_session_id,
            resumed_cold_session,
            suppress_false_restart,
            suppressed_notice: false,
            idle_clarification,
            delta_messages,
            config_state: Vec::new(),
            last_config_options,
            model_setter_pending: false,
            prompting: false,
            capture_deadline: None,
            prompt_id: None,
            fixed_thinking: false,
            events: Vec::new(),
            output: Default::default(),
            emitted_text: String::new(),
            emitted_thinking: String::new(),
            provisional_usage: None,
            permission_refusals: 0,
            rejected_requests: 0,
            refused_builtin_permission: false,
            stop_outcome: None,
        }
    }

    pub(crate) fn replay_unsafe(&self) -> bool {
        self.output.saw_content
            || self.capture_deadline.is_some()
            || self.provisional_usage.is_some()
            || self.refused_builtin_permission
    }

    pub(crate) fn active_session_id(&self) -> Option<String> {
        self.session_id
            .clone()
            .or_else(|| self.resume_session_id.clone())
    }

    pub(crate) fn into_output(
        self,
        leftover_tail: Vec<u8>,
        post_terminal_frames: Vec<Value>,
    ) -> TurnRunOutput {
        let (stop_reason, usage) = self
            .stop_outcome
            .unwrap_or((TurnStopReason::EndTurn, self.provisional_usage));
        TurnRunOutput {
            prompt_capabilities: self.input.prompt_capabilities,
            session_id: self.session_id.unwrap_or_default(),
            stop_reason,
            text: self.emitted_text,
            thinking: self.emitted_thinking,
            events: self.events,
            usage,
            permission_refusals: self.permission_refusals,
            rejected_requests: self.rejected_requests,
            refused_builtin_permission: self.refused_builtin_permission,
            resumed_cold_session: self.resumed_cold_session,
            suppressed_false_restart_notice: self.suppressed_notice,
            supports_resume: self.supports_resume,
            next_id: self.next_id,
            last_config_options: self.last_config_options,
            leftover_tail,
            post_terminal_frames,
        }
    }

    fn alloc_id(&mut self) -> JsonRpcId {
        let id = JsonRpcId::Number(self.next_id);
        self.next_id += 1;
        id
    }

    fn build_prompt(
        &mut self,
        is_resumed: bool,
        id: &JsonRpcId,
        sid: &str,
    ) -> Result<Value, AcpError> {
        let prefix = is_resumed.then(|| self.idle_clarification.take()).flatten();
        let include_system = !is_resumed && !self.system_on_session;
        let msgs = if is_resumed {
            self.delta_messages
                .as_deref()
                .unwrap_or(&self.input.request.messages)
        } else {
            &self.input.request.messages
        };
        crate::prompt_blocks::Replay {
            messages: msgs,
            system: self
                .input
                .request
                .system_prompt
                .as_deref()
                .filter(|_| include_system),
            prefix,
            caps: self.input.prompt_capabilities,
            budget: self.input.budget,
        }
        .frame(id, sid)
    }

    pub(crate) async fn kickoff(&mut self, writer: &mut TurnWriter<'_>) -> Result<(), AcpError> {
        if self.input.reused_live {
            let parsed = parse_config_options(self.last_config_options.as_ref())
                .ok_or_else(|| AcpError::failure(AcpFailureCode::UnsupportedSelection, None))?;
            self.config_state = parsed;
            let sid = self.session_id.clone().ok_or_else(|| {
                AcpError::failure(AcpFailureCode::Protocol, Some("missing live session id"))
            })?;
            self.select_model_or_continue(writer, &sid, true).await
        } else {
            let id = self.alloc_id();
            writer
                .write_frame(&initialize_frame(&id, self.input.client_version))
                .await?;
            self.pending = Some((id, PendingKind::Initialize));
            Ok(())
        }
    }

    async fn select_model_or_continue(
        &mut self,
        writer: &mut TurnWriter<'_>,
        sid: &str,
        is_resumed: bool,
    ) -> Result<(), AcpError> {
        let proof = prove_model(
            &self.config_state,
            ModelPhase::Initial,
            Some(self.input.requested_model),
        )
        .map_err(map_model_proof_error)?;
        let target = proof
            .target
            .ok_or_else(|| AcpError::failure(AcpFailureCode::ModelUnproven, None))?;
        let sel_id = proof.selector.id.clone();
        let target_val = target.value.clone();
        if current_selection(proof.selector).map(|s| s.value.as_str()) != Some(target_val.as_str())
        {
            let id = self.alloc_id();
            self.model_setter_pending = true;
            writer
                .write_frame(&set_config_option_frame(&id, sid, &sel_id, &target_val))
                .await?;
            self.pending = Some((id, PendingKind::SetModel));
            Ok(())
        } else {
            self.send_thought_or_prompt(writer, sid, is_resumed).await
        }
    }

    async fn send_thought_or_prompt(
        &mut self,
        writer: &mut TurnWriter<'_>,
        sid: &str,
        is_resumed: bool,
    ) -> Result<(), AcpError> {
        prove_model(
            &self.config_state,
            ModelPhase::Selected,
            Some(self.input.requested_model),
        )
        .map_err(|_| AcpError::failure(AcpFailureCode::ModelUnproven, None))?;

        if let Some(wanted) = self.input.thought_wanted {
            let has_thought = self
                .config_state
                .iter()
                .any(|o| o.id == "thought_level" || o.category.as_deref() == Some("thought_level"));
            match find_selector(&self.config_state, "thought_level") {
                Err(_) if !has_thought => self.fixed_thinking = true,
                Err(_) => {
                    return Err(AcpError::InvalidRequest {
                        status: 400,
                        code: "agy_acp_effort_not_offered",
                        message: "This Antigravity CLI offers no thinking level selector.",
                    });
                }
                Ok(selector) => {
                    let matched = match_value(&selector.values, wanted).map_err(|_| {
                        AcpError::InvalidRequest {
                            status: 400,
                            code: "agy_acp_effort_not_offered",
                            message: "The requested reasoning effort is not offered by this Antigravity CLI.",
                        }
                    })?;
                    if current_selection(selector).map(|s| s.value.as_str())
                        != Some(matched.value.as_str())
                    {
                        let sel_id = selector.id.clone();
                        let val = matched.value.clone();
                        let id = self.alloc_id();
                        writer
                            .write_frame(&set_config_option_frame(&id, sid, &sel_id, &val))
                            .await?;
                        self.pending = Some((id, PendingKind::SetThought));
                        return Ok(());
                    }
                }
            }
        }
        self.send_prompt(writer, sid, is_resumed).await
    }

    async fn send_prompt(
        &mut self,
        writer: &mut TurnWriter<'_>,
        sid: &str,
        is_resumed: bool,
    ) -> Result<(), AcpError> {
        let id = self.alloc_id();
        writer
            .write_frame(&self.build_prompt(is_resumed, &id, sid)?)
            .await?;
        self.prompting = true;
        self.prompt_id = Some(id.clone());
        self.pending = Some((id, PendingKind::Prompt));
        Ok(())
    }

    pub(crate) async fn handle_frame<F: FnMut(&TurnEvent)>(
        &mut self,
        raw: &Value,
        writer: &mut TurnWriter<'_>,
        on_event: &mut F,
    ) -> Result<(), AcpError> {
        match classify_frame(raw) {
            ClassifiedFrame::Invalid => Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("malformed frame"),
            )),
            ClassifiedFrame::Request { id, method, params } => {
                if method == "session/request_permission" {
                    // UNCONDITIONAL REFUSAL/CANCELLATION: zero approvals ever.
                    writer.write_frame(&permission_cancelled_frame(&id)).await?;
                    self.permission_refusals += 1;
                    if self.prompting {
                        self.refused_builtin_permission = true;
                        if params["sessionId"].as_str() == self.session_id.as_deref()
                            && let Some(call) = params["toolCall"].as_object()
                        {
                            self.capture_call(call, writer).await?;
                        }
                    }
                } else {
                    writer.write_frame(&method_not_found_frame(&id)).await?;
                    self.rejected_requests += 1;
                }
                Ok(())
            }
            ClassifiedFrame::Notification { method, params } => {
                self.handle_notification(&method, &params, writer, on_event)
                    .await
            }
            ClassifiedFrame::Response { id, result, error } => {
                self.handle_response(id, result, error, writer).await
            }
        }
    }

    async fn handle_notification<F: FnMut(&TurnEvent)>(
        &mut self,
        method: &str,
        params: &Value,
        writer: &mut TurnWriter<'_>,
        on_event: &mut F,
    ) -> Result<(), AcpError> {
        if method != "session/update" {
            return Ok(());
        }
        // Require an active session ID before handling any `session/update`.
        let Some(active_sid) = self.session_id.as_deref() else {
            return Ok(());
        };
        let Some(p_obj) = params.as_object() else {
            return Ok(());
        };
        if p_obj.get("sessionId").and_then(Value::as_str) != Some(active_sid) {
            return Ok(());
        }
        let Some(update) = p_obj.get("update").and_then(Value::as_object) else {
            return Ok(());
        };
        if update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update") {
            let code = if self.prompting {
                AcpFailureCode::ModelSwitched
            } else {
                AcpFailureCode::ModelUnproven
            };
            self.adopt_config_options(update.get("configOptions"), code)?;
            let phase = if self.model_setter_pending {
                ModelPhase::Pending
            } else {
                ModelPhase::Selected
            };
            if prove_model(&self.config_state, phase, Some(self.input.requested_model)).is_err() {
                if self.prompting
                    && let Some(sid) = self.session_id.as_deref()
                {
                    return match writer.write_frame(&session_cancel_frame(sid)).await {
                        Err(err @ AcpError::Cancelled { .. }) => Err(err),
                        Err(
                            err @ AcpError::Failure {
                                code: AcpFailureCode::HarnessFailed,
                                ..
                            },
                        ) => Err(err),
                        _ => Err(AcpError::failure(AcpFailureCode::ModelSwitched, None)),
                    };
                }
                return Err(AcpError::failure(AcpFailureCode::ModelUnproven, None));
            }
            if self.prompting {
                let ev = TurnEvent::Heartbeat;
                on_event(&ev);
                self.events.push(ev);
            }
            return Ok(());
        }
        if !self.prompting {
            return Ok(());
        }
        if matches!(
            update.get("sessionUpdate").and_then(Value::as_str),
            Some("tool_call" | "tool_call_update")
        ) {
            self.capture_call(update, writer).await?;
        }
        if let Some(usage) = map_acp_usage_update(update, self.provisional_usage.as_ref()) {
            self.provisional_usage = Some(usage.clone());
            let ev = TurnEvent::Usage(usage);
            on_event(&ev);
            self.events.push(ev);
            return Ok(());
        }
        if self.capture_deadline.is_some() && self.pending.is_none() {
            return Ok(());
        }
        if self.suppress_false_restart && is_false_server_restart_notice(update) {
            self.suppressed_notice = true;
            return Ok(());
        }
        for ev in acp_update_to_events(update) {
            let ready = self.output.push(ev);
            self.publish(ready, on_event);
        }
        Ok(())
    }

    async fn capture_call(
        &mut self,
        call: &serde_json::Map<String, Value>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        if let Some(batch) = &mut self.input.capture
            && batch.collect(
                call,
                self.capture_deadline.is_some() && self.pending.is_some(),
            )
        {
            let sid = self
                .session_id
                .as_deref()
                .ok_or_else(|| AcpError::failure(AcpFailureCode::Protocol, None))?;
            writer.cancel_capture(sid).await?;
            self.capture_deadline = Some(tokio::time::Instant::now() + self.input.cancel_grace);
        }
        Ok(())
    }

    pub(crate) fn settle_capture(&mut self) {
        self.stop_outcome = Some((TurnStopReason::ToolUse, self.provisional_usage.clone()));
    }

    pub(crate) fn finish_capture(
        &mut self,
        on_event: &mut impl FnMut(&TurnEvent),
    ) -> Result<(), AcpError> {
        if let Some(batch) = self.input.capture.take()
            && matches!(self.stop_outcome, Some((TurnStopReason::ToolUse, _)))
        {
            self.publish(batch.finish()?, on_event);
        }
        Ok(())
    }

    pub(crate) fn flush_failed_turn(&mut self, on_event: &mut impl FnMut(&TurnEvent)) {
        self.flush_output(on_event);
        if let Some(usage) = self.provisional_usage.as_ref()
            && !self
                .events
                .iter()
                .any(|ev| matches!(ev, TurnEvent::Usage(previous) if previous == usage))
        {
            on_event(&TurnEvent::Usage(usage.clone()));
        }
    }

    pub(crate) fn heartbeat(&mut self, on_event: &mut impl FnMut(&TurnEvent)) {
        on_event(&TurnEvent::Heartbeat);
        self.events.push(TurnEvent::Heartbeat);
    }

    pub(crate) fn flush_output(&mut self, on_event: &mut impl FnMut(&TurnEvent)) {
        let ready = self.output.finish();
        self.publish(ready, on_event);
    }

    fn publish(&mut self, ready: Vec<TurnEvent>, on_event: &mut impl FnMut(&TurnEvent)) {
        for ev in ready {
            match &ev {
                TurnEvent::TextDelta(t) => self.emitted_text.push_str(t),
                TurnEvent::ThinkingDelta(t) => self.emitted_thinking.push_str(t),
                _ => {}
            }
            on_event(&ev);
            self.events.push(ev);
        }
    }

    async fn handle_response(
        &mut self,
        id: JsonRpcId,
        result: Option<Value>,
        error: Option<FrameErrorInfo>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let Some((expected_id, kind)) = self.pending.take() else {
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("unexpected reply"),
            ));
        };
        if expected_id != id {
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("unexpected reply id"),
            ));
        }
        if let Some(err) = error {
            if err.code == Some(ACP_AUTH_REQUIRED) || err.sign_in_required {
                return Err(AcpError::failure(AcpFailureCode::LoginRequired, None));
            }
            if let Some(code) = err.recovery {
                return Err(AcpError::failure(code, None));
            }
            if kind == PendingKind::SessionResume {
                self.clear_resume_state();
                return self.start_new_session(writer).await;
            }
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("rpc error"),
            ));
        }

        let res_obj = result.as_ref().and_then(Value::as_object);
        match kind {
            PendingKind::Initialize => self.on_initialize(res_obj, writer).await,
            PendingKind::SessionNew | PendingKind::SessionResume => {
                self.on_session_opened(kind == PendingKind::SessionResume, res_obj, writer)
                    .await
            }
            PendingKind::SetModel => self.on_model_set(res_obj, writer).await,
            PendingKind::SetThought => self.on_thought_set(res_obj, writer).await,
            PendingKind::Prompt => self.on_prompt_reply(res_obj),
        }
    }
}

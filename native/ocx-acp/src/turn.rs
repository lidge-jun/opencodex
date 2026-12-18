//! Per-turn NDJSON-RPC 2.0 state machine for `agy acp`.
//!
//! Handles `initialize` -> `session/new` / `session/resume` -> `session/set_config_option`
//! -> `session/prompt`, unconditional `session/request_permission` cancellation, and
//! `session/update` projection.

use serde_json::Value;

use crate::options::{
    AcpConfigOption, ModelPhase, current_selection, find_selector, match_value,
    parse_config_options, prove_model,
};
use crate::pool::{
    AGY_IDLE_RESUME_CLARIFICATION, ChatMessage, is_false_server_restart_notice,
};
use crate::protocol::{
    ACP_AUTH_REQUIRED, AcpFailureCode, AcpSystemPromptMode, AcpTerminal, AcpUsage, ClassifiedFrame,
    FrameErrorInfo, JsonRpcId, TurnEvent, acp_terminal, acp_update_to_events, classify_frame,
    detect_acp_system_prompt_mode, initialize_frame, map_acp_usage, map_acp_usage_update,
    method_not_found_frame, permission_cancelled_frame, session_cancel_frame, session_new_frame,
    session_prompt_frame, session_resume_frame, set_config_option_frame,
};
use crate::turn_io::{
    TurnRunInput, TurnRunOutput, TurnWriter, format_prompt, map_model_proof_error,
};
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
    pub prompt_id: Option<JsonRpcId>,
    fixed_thinking: bool,
    events: Vec<TurnEvent>,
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
        let session_id = reused_live.then(|| input.resume_session_id.clone()).flatten();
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
            prompt_id: None,
            fixed_thinking: false,
            events: Vec::new(),
            emitted_text: String::new(),
            emitted_thinking: String::new(),
            provisional_usage: None,
            permission_refusals: 0,
            rejected_requests: 0,
            refused_builtin_permission: false,
            stop_outcome: None,
        }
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

    fn build_prompt_text(&mut self, is_resumed: bool) -> String {
        let prefix = is_resumed.then(|| self.idle_clarification.take()).flatten();
        let include_system = !is_resumed && !self.system_on_session;
        let msgs = if is_resumed {
            self.delta_messages.as_deref().unwrap_or(&self.input.request.messages)
        } else {
            &self.input.request.messages
        };
        format_prompt(msgs, self.input.request.system_prompt.as_deref(), include_system, prefix)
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
            let has_thought = self.config_state.iter().any(|o| {
                o.id == "thought_level" || o.category.as_deref() == Some("thought_level")
            });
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
        let prompt_text = self.build_prompt_text(is_resumed);
        self.send_prompt(writer, sid, &prompt_text).await
    }

    async fn send_prompt(
        &mut self,
        writer: &mut TurnWriter<'_>,
        sid: &str,
        prompt_text: &str,
    ) -> Result<(), AcpError> {
        let id = self.alloc_id();
        writer
            .write_frame(&session_prompt_frame(&id, sid, prompt_text))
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
            ClassifiedFrame::Request { id, method, .. } => {
                if method == "session/request_permission" {
                    // UNCONDITIONAL REFUSAL/CANCELLATION: zero approvals ever.
                    writer.write_frame(&permission_cancelled_frame(&id)).await?;
                    self.permission_refusals += 1;
                    if self.prompting {
                        self.refused_builtin_permission = true;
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
            let code = if self.prompting { AcpFailureCode::ModelSwitched } else { AcpFailureCode::ModelUnproven };
            self.adopt_config_options(update.get("configOptions"), code)?;
            let phase = if self.model_setter_pending { ModelPhase::Pending } else { ModelPhase::Selected };
            if prove_model(&self.config_state, phase, Some(self.input.requested_model)).is_err() {
                if self.prompting
                    && let Some(sid) = self.session_id.as_deref()
                {
                    return match writer.write_frame(&session_cancel_frame(sid)).await {
                        Err(err @ AcpError::Cancelled { .. }) => Err(err),
                        Err(err @ AcpError::Failure { code: AcpFailureCode::HarnessFailed, .. }) => {
                            Err(err)
                        }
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
        if let Some(usage) = map_acp_usage_update(update, self.provisional_usage.as_ref()) {
            self.provisional_usage = Some(usage.clone());
            let ev = TurnEvent::Usage(usage);
            on_event(&ev);
            self.events.push(ev);
            return Ok(());
        }
        if self.suppress_false_restart && is_false_server_restart_notice(update) {
            self.suppressed_notice = true;
            return Ok(());
        }
        for ev in acp_update_to_events(update) {
            match &ev {
                TurnEvent::TextDelta(t) => self.emitted_text.push_str(t),
                TurnEvent::ThinkingDelta(t) => self.emitted_thinking.push_str(t),
                _ => {}
            }
            on_event(&ev);
            self.events.push(ev);
        }
        Ok(())
    }

    async fn handle_response(
        &mut self,
        id: JsonRpcId,
        result: Option<Value>,
        error: Option<FrameErrorInfo>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let Some((expected_id, kind)) = self.pending.take() else {
            return Err(AcpError::failure(AcpFailureCode::Protocol, Some("unexpected reply")));
        };
        if expected_id != id {
            return Err(AcpError::failure(AcpFailureCode::Protocol, Some("unexpected reply id")));
        }
        if let Some(err) = error {
            if err.code == Some(ACP_AUTH_REQUIRED) || err.sign_in_required {
                return Err(AcpError::failure(AcpFailureCode::LoginRequired, None));
            }
            if kind == PendingKind::SessionResume {
                self.clear_resume_state();
                return self.start_new_session(writer).await;
            }
            return Err(AcpError::failure(AcpFailureCode::Protocol, Some("rpc error")));
        }

        let res_obj = result.as_ref().and_then(Value::as_object);
        match kind {
            PendingKind::Initialize => self.on_initialize(res_obj, writer).await,
            PendingKind::SessionNew | PendingKind::SessionResume => {
                self.on_session_opened(kind == PendingKind::SessionResume, res_obj, writer).await
            }
            PendingKind::SetModel => self.on_model_set(res_obj, writer).await,
            PendingKind::SetThought => self.on_thought_set(res_obj, writer).await,
            PendingKind::Prompt => self.on_prompt_reply(res_obj),
        }
    }

    fn clear_resume_state(&mut self) {
        self.resume_session_id = None;
        self.resumed_cold_session = false;
        self.suppress_false_restart = false;
        self.idle_clarification = None;
        self.delta_messages = None;
    }

    async fn on_initialize(
        &mut self,
        res_obj: Option<&serde_json::Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let proto = res_obj.and_then(|o| o.get("protocolVersion")).and_then(Value::as_i64);
        if proto != Some(1) {
            return Err(AcpError::failure(AcpFailureCode::Protocol, Some("unsupported protocol version")));
        }
        let caps = res_obj.and_then(|o| o.get("agentCapabilities"));
        let resume_cap = caps
            .and_then(Value::as_object)
            .and_then(|c| c.get("sessionCapabilities"))
            .and_then(Value::as_object)
            .and_then(|s| s.get("resume"));
        self.supports_resume = resume_cap.is_some_and(|v| v.as_bool() == Some(true) || v.is_object());
        if let Some(mode) = detect_acp_system_prompt_mode(caps) {
            self.system_mode = mode;
            self.system_on_session = self.input.request.system_prompt.as_deref().is_some_and(|s| !s.trim().is_empty());
        }
        if let Some(sid) = self.resume_session_id.clone()
            && self.supports_resume
        {
            let req_id = self.alloc_id();
            let cwd = self.input.workspace_dir.to_string_lossy();
            let frame = session_resume_frame(&req_id, &sid, &cwd, self.input.delegation_opt_in);
            writer.write_frame(&frame).await?;
            self.pending = Some((req_id, PendingKind::SessionResume));
            Ok(())
        } else {
            self.clear_resume_state();
            self.start_new_session(writer).await
        }
    }

    fn adopt_config_options(
        &mut self,
        raw: Option<&Value>,
        on_err: AcpFailureCode,
    ) -> Result<(), AcpError> {
        let parsed = parse_config_options(raw).ok_or_else(|| AcpError::failure(on_err, None))?;
        self.config_state = parsed;
        self.last_config_options = raw.cloned();
        Ok(())
    }

    async fn on_session_opened(
        &mut self,
        is_resumed: bool,
        res_obj: Option<&serde_json::Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let resolved_sid = res_obj
            .and_then(|o| o.get("sessionId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| is_resumed.then(|| self.resume_session_id.clone()).flatten())
            .ok_or_else(|| AcpError::failure(AcpFailureCode::Protocol, Some("missing sessionId")))?;
        self.adopt_config_options(
            res_obj.and_then(|o| o.get("configOptions")),
            AcpFailureCode::UnsupportedSelection,
        )?;
        self.session_id = Some(resolved_sid.clone());
        self.select_model_or_continue(writer, &resolved_sid, is_resumed)
            .await
    }

    async fn on_model_set(
        &mut self,
        res_obj: Option<&serde_json::Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        self.model_setter_pending = false;
        self.adopt_config_options(
            res_obj.and_then(|o| o.get("configOptions")),
            AcpFailureCode::ModelUnproven,
        )?;
        let sid = self
            .session_id
            .clone()
            .ok_or_else(|| AcpError::failure(AcpFailureCode::Protocol, None))?;
        let is_resumed = self.delta_messages.is_some();
        self.send_thought_or_prompt(writer, &sid, is_resumed).await
    }

    async fn on_thought_set(
        &mut self,
        res_obj: Option<&serde_json::Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        self.adopt_config_options(
            res_obj.and_then(|o| o.get("configOptions")),
            AcpFailureCode::ModelUnproven,
        )?;
        prove_model(&self.config_state, ModelPhase::Selected, Some(self.input.requested_model))
            .map_err(|_| AcpError::failure(AcpFailureCode::ModelUnproven, None))?;
        if let Some(wanted) = self.input.thought_wanted
            && !self.fixed_thinking
        {
            let ack = find_selector(&self.config_state, "thought_level")
                .ok()
                .and_then(|sel| {
                    let m = match_value(&sel.values, wanted).ok()?;
                    Some(current_selection(sel)?.value == m.value)
                })
                .unwrap_or(false);
            if !ack {
                return Err(AcpError::failure(
                    AcpFailureCode::Protocol,
                    Some("thinking level not acknowledged"),
                ));
            }
        }
        let sid = self
            .session_id
            .clone()
            .ok_or_else(|| AcpError::failure(AcpFailureCode::Protocol, None))?;
        let is_resumed = self.delta_messages.is_some();
        let prompt_text = self.build_prompt_text(is_resumed);
        self.send_prompt(writer, &sid, &prompt_text).await
    }

    fn on_prompt_reply(
        &mut self,
        res_obj: Option<&serde_json::Map<String, Value>>,
    ) -> Result<(), AcpError> {
        let reply_usage = map_acp_usage(res_obj.and_then(|o| o.get("usage")))
            .or_else(|| self.provisional_usage.clone());
        let stop = res_obj
            .and_then(|o| o.get("stopReason"))
            .and_then(Value::as_str);
        match acp_terminal(stop, false) {
            AcpTerminal::Done { max_tokens } => {
                self.stop_outcome = Some((
                    if max_tokens { TurnStopReason::MaxTokens } else { TurnStopReason::EndTurn },
                    reply_usage,
                ));
                Ok(())
            }
            AcpTerminal::Refusal => {
                self.stop_outcome = Some((TurnStopReason::Refusal, reply_usage));
                Ok(())
            }
            AcpTerminal::Aborted => Err(AcpError::Cancelled {
                child_pid: Some(self.input.child_pid),
            }),
            AcpTerminal::Error(code) => Err(AcpError::failure(code, None)),
        }
    }

    async fn start_new_session(&mut self, writer: &mut TurnWriter<'_>) -> Result<(), AcpError> {
        let id = self.alloc_id();
        let sys = if self.system_on_session {
            self.input.request.system_prompt.as_deref()
        } else {
            None
        };
        let cwd = self.input.workspace_dir.to_string_lossy();
        let frame = session_new_frame(&id, &cwd, sys, self.system_mode, self.input.delegation_opt_in);
        writer.write_frame(&frame).await?;
        self.pending = Some((id, PendingKind::SessionNew));
        Ok(())
    }
}

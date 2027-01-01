//! Reply handlers for the per-turn state machine: each one applies a matched JSON-RPC
//! result and sends the next frame of the handshake.

use serde_json::{Map, Value};

use super::{PendingKind, TurnState};
use crate::options::{
    ModelPhase, current_selection, find_selector, match_value, parse_config_options, prove_model,
};
use crate::policy::RESTRICT_LOCAL_BUILTINS;
use crate::protocol::{
    AcpFailureCode, AcpTerminal, acp_terminal, detect_acp_system_prompt_mode, map_acp_usage,
    session_new_frame, session_resume_frame,
};
use crate::turn_io::TurnWriter;
use crate::types::{AcpError, TurnStopReason};

impl TurnState<'_> {
    pub(super) fn clear_resume_state(&mut self) {
        self.resume_session_id = None;
        self.resumed_cold_session = false;
        self.suppress_false_restart = false;
        self.idle_clarification = None;
        self.delta_messages = None;
    }

    pub(super) async fn on_initialize(
        &mut self,
        res_obj: Option<&Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let proto = res_obj
            .and_then(|o| o.get("protocolVersion"))
            .and_then(Value::as_i64);
        if proto != Some(1) {
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("unsupported protocol version"),
            ));
        }
        let caps = res_obj.and_then(|o| o.get("agentCapabilities"));
        self.input.prompt_capabilities = crate::parse_prompt_capabilities(caps);
        let resume_cap = caps
            .and_then(Value::as_object)
            .and_then(|c| c.get("sessionCapabilities"))
            .and_then(Value::as_object)
            .and_then(|s| s.get("resume"));
        self.supports_resume =
            resume_cap.is_some_and(|v| v.as_bool() == Some(true) || v.is_object());
        if let Some(mode) = detect_acp_system_prompt_mode(caps) {
            self.system_mode = mode;
            self.system_on_session = self
                .input
                .request
                .system_prompt
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
        }
        if let Some(sid) = self.resume_session_id.clone()
            && self.supports_resume
        {
            let req_id = self.alloc_id();
            let cwd = self.input.workspace_dir.to_string_lossy();
            let frame = session_resume_frame(&req_id, &sid, &cwd, RESTRICT_LOCAL_BUILTINS);
            writer.write_frame(&frame).await?;
            self.pending = Some((req_id, PendingKind::SessionResume));
            Ok(())
        } else {
            self.clear_resume_state();
            self.start_new_session(writer).await
        }
    }

    pub(super) fn adopt_config_options(
        &mut self,
        raw: Option<&Value>,
        on_err: AcpFailureCode,
    ) -> Result<(), AcpError> {
        let parsed = parse_config_options(raw).ok_or_else(|| AcpError::failure(on_err, None))?;
        self.config_state = parsed;
        self.last_config_options = raw.cloned();
        Ok(())
    }

    pub(super) async fn on_session_opened(
        &mut self,
        is_resumed: bool,
        res_obj: Option<&Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let resolved_sid = res_obj
            .and_then(|o| o.get("sessionId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| is_resumed.then(|| self.resume_session_id.clone()).flatten())
            .ok_or_else(|| {
                AcpError::failure(AcpFailureCode::Protocol, Some("missing sessionId"))
            })?;
        self.adopt_config_options(
            res_obj.and_then(|o| o.get("configOptions")),
            AcpFailureCode::UnsupportedSelection,
        )?;
        self.session_id = Some(resolved_sid.clone());
        self.select_model_or_continue(writer, &resolved_sid, is_resumed)
            .await
    }

    pub(super) async fn on_model_set(
        &mut self,
        res_obj: Option<&Map<String, Value>>,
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

    pub(super) async fn on_thought_set(
        &mut self,
        res_obj: Option<&Map<String, Value>>,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        self.adopt_config_options(
            res_obj.and_then(|o| o.get("configOptions")),
            AcpFailureCode::ModelUnproven,
        )?;
        prove_model(
            &self.config_state,
            ModelPhase::Selected,
            Some(self.input.requested_model),
        )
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
        self.send_prompt(writer, &sid, is_resumed).await
    }

    pub(super) fn on_prompt_reply(
        &mut self,
        res_obj: Option<&Map<String, Value>>,
    ) -> Result<(), AcpError> {
        let reply_usage = map_acp_usage(res_obj.and_then(|o| o.get("usage")))
            .or_else(|| self.provisional_usage.clone());
        let stop = res_obj
            .and_then(|o| o.get("stopReason"))
            .and_then(Value::as_str);
        if let Some(deadline) = self.capture_deadline
            && matches!(stop, Some("cancelled" | "end_turn"))
        {
            self.provisional_usage = reply_usage;
            self.capture_deadline = Some(
                deadline.min(tokio::time::Instant::now() + std::time::Duration::from_millis(25)),
            );
            return Ok(());
        }
        match acp_terminal(stop, false) {
            AcpTerminal::Done { max_tokens } => {
                self.stop_outcome = Some((
                    if max_tokens {
                        TurnStopReason::MaxTokens
                    } else {
                        TurnStopReason::EndTurn
                    },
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
            AcpTerminal::Error(code) => {
                self.provisional_usage = reply_usage;
                Err(AcpError::failure(code, None))
            }
        }
    }

    pub(super) async fn start_new_session(
        &mut self,
        writer: &mut TurnWriter<'_>,
    ) -> Result<(), AcpError> {
        let id = self.alloc_id();
        let sys = if self.system_on_session {
            self.input.request.system_prompt.as_deref()
        } else {
            None
        };
        let cwd = self.input.workspace_dir.to_string_lossy();
        let mut frame =
            session_new_frame(&id, &cwd, sys, self.system_mode, RESTRICT_LOCAL_BUILTINS);
        if let Some(capture) = &self.input.capture {
            let server = capture.stage(self.input.workspace_dir, self.input.capture_binary)?;
            frame["params"]["mcpServers"] = Value::Array(vec![server]);
        }
        writer.write_frame(&frame).await?;
        self.pending = Some((id, PendingKind::SessionNew));
        Ok(())
    }
}

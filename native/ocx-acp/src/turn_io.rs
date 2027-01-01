//! Async stdio event loop and bounded I/O helpers for one ACP turn:
//! - Stdin writes race caller cancellation and the absolute turn deadline.
//! - Complete frames arriving after a terminal reply in the same read are preserved.
//! - Bounded stderr failure monitoring wakes the loop immediately.

use std::path::Path;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::watch;
use tokio::time::Instant;

use crate::options::ModelProofError;
use crate::pool::ChatMessage;
use crate::process::StderrFailureReceiver;
use crate::protocol::{
    AcpFailureCode, AcpUsage, ClassifiedFrame, DecodeError, NdjsonLineDecoder, TurnEvent,
    classify_frame, session_cancel_frame,
};
use crate::stderr::StderrFailureAction;
use crate::turn::TurnState;
use crate::types::{AcpError, TurnRequest, TurnStopReason};

pub(crate) struct TurnRunInput<'a> {
    pub prompt_capabilities: crate::PromptCapabilities,
    pub budget: usize,
    pub capture: Option<crate::capture_mcp::CaptureBatch>,
    pub capture_binary: Option<&'a Path>,
    pub request: &'a TurnRequest,
    pub requested_model: &'a str,
    pub thought_wanted: Option<&'static [&'static str]>,
    pub client_version: &'a str,
    pub workspace_dir: &'a Path,
    pub child_pid: u32,
    pub reused_live: bool,
    pub resume_session_id: Option<String>,
    pub delta_messages: Option<Vec<ChatMessage>>,
    pub was_idle_reclaimed: bool,
    pub initial_next_id: i64,
    pub initial_config_options: Option<Value>,
    pub initial_tail: Vec<u8>,
    pub turn_deadline: Instant,
    pub cancel_grace: std::time::Duration,
}

pub(crate) struct TurnRunOutput {
    pub prompt_capabilities: crate::PromptCapabilities,
    pub session_id: String,
    pub stop_reason: TurnStopReason,
    pub text: String,
    pub thinking: String,
    pub events: Vec<TurnEvent>,
    pub usage: Option<AcpUsage>,
    pub permission_refusals: u64,
    pub rejected_requests: u64,
    pub refused_builtin_permission: bool,
    pub resumed_cold_session: bool,
    pub suppressed_false_restart_notice: bool,
    pub supports_resume: bool,
    pub next_id: i64,
    pub last_config_options: Option<Value>,
    pub leftover_tail: Vec<u8>,
    pub post_terminal_frames: Vec<Value>,
}

pub(crate) enum TurnRunError {
    Acp {
        error: AcpError,
        retire_session_id: Option<String>,
    },
}

/// Stdin writer that keeps cancellation, deadline, and fatal stderr active during every write.
pub(crate) struct TurnWriter<'a> {
    stdin: &'a mut ChildStdin,
    cancel_rx: &'a mut Option<watch::Receiver<bool>>,
    stderr_rx: &'a mut StderrFailureReceiver,
    stderr_action: Option<StderrFailureAction>,
    turn_deadline: Instant,
    child_pid: u32,
}

impl<'a> TurnWriter<'a> {
    pub(crate) async fn write_frame(&mut self, frame: &Value) -> Result<(), AcpError> {
        self.write(frame, false).await
    }

    pub(crate) async fn cancel_capture(&mut self, sid: &str) -> Result<(), AcpError> {
        // A child may close stdin before its final tool updates reach stdout.
        self.write(&session_cancel_frame(sid), true).await
    }

    async fn write(&mut self, frame: &Value, allow_closed_pipe: bool) -> Result<(), AcpError> {
        let mut line = serde_json::to_string(frame)
            .map_err(|_| AcpError::failure(AcpFailureCode::Protocol, Some("encode failed")))?;
        line.push('\n');
        if line.len() > crate::protocol::MAX_ACP_LINE_BYTES {
            return Err(crate::prompt_blocks::invalid_size());
        }
        let bytes = line.as_bytes();
        let write_fut = async {
            self.stdin
                .write_all(bytes)
                .await
                .map_err(|err| (err, "stdin write failed"))?;
            self.stdin
                .flush()
                .await
                .map_err(|err| (err, "stdin flush failed"))
        };
        tokio::select! {
            biased;
            () = wait_cancelled(self.cancel_rx) => {
                Err(AcpError::Cancelled { child_pid: Some(self.child_pid) })
            }
            () = tokio::time::sleep_until(self.turn_deadline) => {
                Err(AcpError::failure(AcpFailureCode::Protocol, Some("timed out")))
            }
            Some(action) = self.stderr_rx.wait_failure() => {
                self.stderr_action = Some(action);
                Err(AcpError::failure(AcpFailureCode::HarnessFailed, None))
            }
            res = write_fut => match res {
                Ok(()) => Ok(()),
                Err((err, _)) if allow_closed_pipe && err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                Err((_, detail)) => Err(AcpError::failure(AcpFailureCode::Protocol, Some(detail))),
            },
        }
    }
}

fn map_writer_error(
    error: AcpError,
    stderr_action: Option<StderrFailureAction>,
    state: &TurnState<'_>,
) -> TurnRunError {
    let retire_session_id = (stderr_action == Some(StderrFailureAction::FailAndRetire)
        || matches!(
            error,
            AcpError::Failure {
                code: AcpFailureCode::CorruptedThinkingSignature,
                ..
            }
        ))
    .then(|| state.active_session_id())
    .flatten();
    TurnRunError::Acp {
        error,
        retire_session_id,
    }
}

/// Cancellation grace: send `session/cancel` and wait up to `cancel_grace` for the
/// prompt reply. `decoded` holds frames already decoded but not yet handled (the
/// current frame and the rest of its read); a matching reply there ends the wait
/// at once, because the prompt has already answered.
async fn run_cancel_grace(
    stdin: &mut ChildStdin,
    stdout: &mut ChildStdout,
    decoder: &mut NdjsonLineDecoder,
    state: &TurnState<'_>,
    read_buf: &mut [u8],
    child_pid: u32,
    decoded: &[Value],
) -> TurnRunError {
    let is_prompt_reply = |f: &Value| {
        matches!(
            classify_frame(f),
            ClassifiedFrame::Response { ref id, .. } if state.prompt_id.as_ref() == Some(id)
        )
    };
    if state.prompting
        && !decoded.iter().any(is_prompt_reply)
        && let Some(sid) = state.session_id.as_deref()
    {
        let grace_deadline = Instant::now() + state.input.cancel_grace;
        let _ = tokio::time::timeout(
            state.input.cancel_grace,
            write_frame_raw(stdin, &session_cancel_frame(sid)),
        )
        .await;
        while Instant::now() < grace_deadline {
            let rem = grace_deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(rem, stdout.read(read_buf)).await {
                Ok(Ok(0)) | Err(_) => break,
                Ok(Ok(n)) => {
                    if let Ok(frames) = decoder.push_bytes(&read_buf[..n])
                        && frames.iter().any(is_prompt_reply)
                    {
                        break;
                    }
                }
                Ok(Err(_)) => break,
            }
        }
    }
    TurnRunError::Acp {
        error: AcpError::Cancelled {
            child_pid: Some(child_pid),
        },
        retire_session_id: None,
    }
}

fn is_cancelled_now(cancel_rx: &Option<watch::Receiver<bool>>) -> bool {
    cancel_rx.as_ref().is_some_and(|rx| *rx.borrow())
}

pub(crate) async fn drive_rpc_turn<F: FnMut(&TurnEvent)>(
    input: TurnRunInput<'_>,
    stdin: &mut ChildStdin,
    stdout: &mut ChildStdout,
    stderr_rx: &mut StderrFailureReceiver,
    mut cancel_rx: Option<watch::Receiver<bool>>,
    mut on_event: F,
) -> Result<TurnRunOutput, TurnRunError> {
    let child_pid = input.child_pid;
    let mut state = TurnState::new(input);
    let (tail, post_terminal_frames) = match read_turn(
        &mut state,
        stdin,
        stdout,
        stderr_rx,
        &mut cancel_rx,
        &mut on_event,
    )
    .await
    {
        Ok(frames) => frames,
        Err(TurnRunError::Acp {
            error,
            retire_session_id,
        }) => {
            let error = error.after_output(state.replay_unsafe());
            if !matches!(error, AcpError::Cancelled { .. }) && !is_cancelled_now(&cancel_rx) {
                state.flush_failed_turn(&mut on_event);
            }
            return Err(TurnRunError::Acp {
                error,
                retire_session_id,
            });
        }
    };

    state.flush_output(&mut on_event);
    if is_cancelled_now(&cancel_rx) {
        return Err(map_writer_error(
            AcpError::Cancelled {
                child_pid: Some(child_pid),
            },
            None,
            &state,
        ));
    }
    state.finish_capture(&mut on_event).map_err(|error| {
        map_writer_error(error.after_output(state.replay_unsafe()), None, &state)
    })?;
    if is_cancelled_now(&cancel_rx) {
        return Err(TurnRunError::Acp {
            error: AcpError::Cancelled {
                child_pid: Some(child_pid),
            },
            retire_session_id: None,
        });
    }
    Ok(state.into_output(tail, post_terminal_frames))
}

async fn read_turn(
    state: &mut TurnState<'_>,
    stdin: &mut ChildStdin,
    stdout: &mut ChildStdout,
    stderr_rx: &mut StderrFailureReceiver,
    cancel_rx: &mut Option<watch::Receiver<bool>>,
    on_event: &mut impl FnMut(&TurnEvent),
) -> Result<(Vec<u8>, Vec<Value>), TurnRunError> {
    let turn_deadline = state.input.turn_deadline;
    let child_pid = state.input.child_pid;
    let mut decoder = NdjsonLineDecoder::with_initial_tail(
        std::mem::take(&mut state.input.initial_tail),
        state.input.reused_live,
    );
    let mut post_terminal_frames = Vec::new();
    {
        let mut writer = TurnWriter {
            stdin,
            cancel_rx,
            stderr_rx,
            stderr_action: None,
            turn_deadline,
            child_pid,
        };
        if let Err(error) = state.kickoff(&mut writer).await {
            return Err(map_writer_error(error, writer.stderr_action, state));
        }
    }

    let mut read_buf = [0u8; 16384];
    let period = std::time::Duration::from_secs(15);
    let mut heartbeat = Instant::now() + period;
    while state.stop_outcome.is_none() {
        let capture_deadline = state.capture_deadline.unwrap_or(turn_deadline);
        let cancel_fut = wait_cancelled(cancel_rx);

        tokio::select! {
            biased;
            () = cancel_fut => {
                return Err(run_cancel_grace(
                    stdin,
                    stdout,
                    &mut decoder,
                    state,
                    &mut read_buf,
                    child_pid,
                    &[],
                ).await);
            }
            () = tokio::time::sleep_until(turn_deadline) => {
                return Err(TurnRunError::Acp {
                    error: AcpError::failure(AcpFailureCode::Protocol, Some("timed out")),
                    retire_session_id: None,
                });
            }
            ()=tokio::time::sleep_until(capture_deadline), if state.capture_deadline.is_some()=>{
                state.settle_capture();
                break;
            }
            Some(action) = stderr_rx.wait_failure() => {
                let retire = if action == StderrFailureAction::FailAndRetire {
                    state.active_session_id()
                } else {
                    None
                };
                return Err(TurnRunError::Acp {
                    error: AcpError::failure(AcpFailureCode::HarnessFailed, None),
                    retire_session_id: retire,
                });
            }
            ()=tokio::time::sleep_until(heartbeat)=>{
                state.heartbeat(on_event);
                heartbeat=Instant::now()+period;
            }
            read_res = stdout.read(&mut read_buf) => {
                let n = read_res.map_err(|_| TurnRunError::Acp {
                    error: AcpError::failure(AcpFailureCode::Protocol, Some("stdout read error")),
                    retire_session_id: None,
                })?;
                if n == 0 {
                    let tail = decoder.finish().map_err(|e| TurnRunError::Acp {
                        error: map_decode_error(e),
                        retire_session_id: None,
                    })?;
                    if let Some(frame) = tail {
                        let mut writer = TurnWriter {
                            stdin,
                            cancel_rx,
                            stderr_rx,
                            stderr_action: None,
                            turn_deadline,
                            child_pid,
                        };
                        if let Err(error) = state.handle_frame(&frame, &mut writer, on_event).await {
                            return Err(map_writer_error(error, writer.stderr_action, state));
                        }
                    }
                    if state.stop_outcome.is_none() && state.capture_deadline.is_some() {
                        state.settle_capture();
                    }
                    if state.stop_outcome.is_none() {
                        return Err(TurnRunError::Acp {
                            error: AcpError::failure(
                                AcpFailureCode::Protocol,
                                Some("stdout ended before answering"),
                            ),
                            retire_session_id: None,
                        });
                    }
                    break;
                }
                let frames = decoder.push_bytes(&read_buf[..n]).map_err(|e| TurnRunError::Acp {
                    error: map_decode_error(e),
                    retire_session_id: None,
                })?;
                let mut pending = frames.into_iter();
                while let Some(frame) = pending.next() {
                    if state.stop_outcome.is_some() {
                        // Preserve complete post-terminal frames for the idle monitor.
                        post_terminal_frames.push(frame);
                        continue;
                    }
                    if is_cancelled_now(cancel_rx) {
                        let decoded: Vec<Value> = std::iter::once(frame).chain(pending).collect();
                        return Err(run_cancel_grace(
                            stdin,
                            stdout,
                            &mut decoder,
                            state,
                            &mut read_buf,
                            child_pid,
                            &decoded,
                        ).await);
                    }
                    if Instant::now() >= turn_deadline {
                        return Err(TurnRunError::Acp {
                            error: AcpError::failure(AcpFailureCode::Protocol, Some("timed out")),
                            retire_session_id: None,
                        });
                    }
                    if let Some(action) = stderr_rx.current() {
                        let retire = (action == StderrFailureAction::FailAndRetire)
                            .then(|| state.active_session_id())
                            .flatten();
                        return Err(TurnRunError::Acp {
                            error: AcpError::failure(AcpFailureCode::HarnessFailed, None),
                            retire_session_id: retire,
                        });
                    }
                    let mut writer = TurnWriter {
                        stdin,
                        cancel_rx,
                        stderr_rx,
                        stderr_action: None,
                        turn_deadline,
                        child_pid,
                    };
                    if let Err(error) = state.handle_frame(&frame, &mut writer, on_event).await {
                        return Err(map_writer_error(error, writer.stderr_action, state));
                    }
                }
            }
        }
    }

    Ok((decoder.into_tail(), post_terminal_frames))
}

async fn write_frame_raw(stdin: &mut ChildStdin, frame: &Value) -> Result<(), AcpError> {
    let mut line = serde_json::to_string(frame)
        .map_err(|_| AcpError::failure(AcpFailureCode::Protocol, Some("encode failed")))?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|_| AcpError::failure(AcpFailureCode::Protocol, Some("stdin write failed")))?;
    stdin
        .flush()
        .await
        .map_err(|_| AcpError::failure(AcpFailureCode::Protocol, Some("stdin flush failed")))?;
    Ok(())
}

pub(crate) fn map_model_proof_error(err: ModelProofError) -> AcpError {
    match err {
        ModelProofError::NoSelector | ModelProofError::AmbiguousSelector => {
            AcpError::failure(AcpFailureCode::UnsupportedSelection, None)
        }
        ModelProofError::RequestedNotOffered | ModelProofError::RequestedAmbiguous => {
            AcpError::InvalidRequest {
                status: 400,
                code: "agy_acp_model_not_offered",
                message: "The requested model is not offered by this Antigravity CLI.",
            }
        }
        _ => AcpError::failure(AcpFailureCode::ModelUnproven, None),
    }
}

pub(crate) async fn wait_cancelled(cancel_rx: &mut Option<watch::Receiver<bool>>) {
    if let Some(rx) = cancel_rx {
        if *rx.borrow() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow() {
                return;
            }
        }
    }
    std::future::pending::<()>().await
}

fn map_decode_error(err: DecodeError) -> AcpError {
    match err {
        DecodeError::LineLimitExceeded => {
            AcpError::failure(AcpFailureCode::Protocol, Some("frame over the line limit"))
        }
        DecodeError::TotalLimitExceeded => {
            AcpError::failure(AcpFailureCode::Protocol, Some("output over the turn limit"))
        }
        DecodeError::MalformedFrame => {
            AcpError::failure(AcpFailureCode::Protocol, Some("malformed frame"))
        }
    }
}

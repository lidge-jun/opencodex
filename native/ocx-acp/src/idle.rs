//! Idle stdout drainer for parked live processes and reclaim-in-progress coordination.
//!
//! Ensures:
//! - Post-terminal frames from the same read and unsolicited idle notifications
//!   (`config_option_update`) are drained and applied before the next live kickoff.
//! - Reclaim-in-progress is tracked distinctly from a cold session so concurrent
//!   checkouts or shutdowns never reuse or delete a workspace before reaping completes.

use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::ChildStdout;
use tokio::sync::{oneshot, watch};

use crate::options::parse_config_options;
use crate::protocol::{ClassifiedFrame, NdjsonLineDecoder, classify_frame};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReclaimOutcome {
    ColdReady,
    Retired,
    ReapFailed,
}

pub struct ClaimedStdout {
    pub stdout: Option<ChildStdout>,
    pub leftover_tail: Vec<u8>,
    pub config_options: Value,
    pub poisoned: bool,
}

/// Background stdout drainer attached to a live `ManagedChild` while parked in `SessionPool`.
pub struct IdleStdoutMonitor {
    stop_tx: Option<oneshot::Sender<()>>,
    handle: Option<tokio::task::JoinHandle<ClaimedStdout>>,
}

impl IdleStdoutMonitor {
    pub fn start(
        mut stdout: ChildStdout,
        leftover_tail: Vec<u8>,
        post_terminal_frames: Vec<Value>,
        session_id: String,
        mut config_options: Value,
    ) -> Self {
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let mut decoder = NdjsonLineDecoder::with_initial_tail(leftover_tail, true);
            let mut poisoned = false;

            // Immediately apply any complete frames decoded in the same read after stop_outcome.
            for frame in &post_terminal_frames {
                if !apply_idle_frame(frame, &session_id, &mut config_options) {
                    poisoned = true;
                    break;
                }
            }

            let mut buf = [0u8; 8192];
            while !poisoned {
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => {
                        return ClaimedStdout {
                            stdout: Some(stdout),
                            leftover_tail: decoder.into_tail(),
                            config_options,
                            poisoned: false,
                        };
                    }
                    read_res = stdout.read(&mut buf) => {
                        match read_res {
                            Ok(0) | Err(_) => break,
                            Ok(n) => match decoder.push_bytes(&buf[..n]) {
                                Ok(frames) => {
                                    for frame in &frames {
                                        if !apply_idle_frame(frame, &session_id, &mut config_options) {
                                            poisoned = true;
                                            break;
                                        }
                                    }
                                }
                                Err(_) => break,
                            },
                        }
                    }
                }
            }

            ClaimedStdout {
                stdout: None,
                leftover_tail: Vec::new(),
                config_options,
                poisoned: true,
            }
        });

        Self {
            stop_tx: Some(stop_tx),
            handle: Some(handle),
        }
    }

    /// Stop background draining and return the live stdout + refreshed `config_options`.
    pub async fn claim(mut self) -> ClaimedStdout {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        match self.handle.take() {
            Some(handle) => handle.await.unwrap_or(ClaimedStdout {
                stdout: None,
                leftover_tail: Vec::new(),
                config_options: Value::Null,
                poisoned: true,
            }),
            None => ClaimedStdout {
                stdout: None,
                leftover_tail: Vec::new(),
                config_options: Value::Null,
                poisoned: true,
            },
        }
    }
}

impl Drop for IdleStdoutMonitor {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

fn apply_idle_frame(frame: &Value, session_id: &str, config_options: &mut Value) -> bool {
    let ClassifiedFrame::Notification { method, params } = classify_frame(frame) else {
        return true;
    };
    if method != "session/update" {
        return true;
    }
    let Some(p_obj) = params.as_object() else {
        return true;
    };
    if let Some(sid) = p_obj.get("sessionId").and_then(Value::as_str)
        && sid != session_id
    {
        return true;
    }
    let Some(update) = p_obj.get("update").and_then(Value::as_object) else {
        return true;
    };
    if update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update") {
        let Some(raw) = update.get("configOptions") else {
            return false;
        };
        if parse_config_options(Some(raw)).is_none() {
            return false;
        }
        *config_options = raw.clone();
    }
    true
}

/// Wait for an in-progress reclaim to settle and return its final outcome.
pub async fn wait_reclaim(
    rx: &mut watch::Receiver<Option<ReclaimOutcome>>,
) -> ReclaimOutcome {
    if let Some(outcome) = *rx.borrow() {
        return outcome;
    }
    while rx.changed().await.is_ok() {
        if let Some(outcome) = *rx.borrow() {
            return outcome;
        }
    }
    rx.borrow().unwrap_or(ReclaimOutcome::ReapFailed)
}

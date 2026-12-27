//! Idle stdio monitor for parked live processes and reclaim-in-progress coordination.
//!
//! Ensures:
//! - Post-terminal frames from the same read and unsolicited idle notifications
//!   (`config_option_update`) are drained and applied before the next live kickoff.
//! - Any already-readable bytes in stdout are drained non-blockingly when `claim()` runs.
//! - Parked ACP requests (`session/request_permission` -> `cancelled`, others -> `-32601`)
//!   receive bounded-timeout replies; write failure poisons the connection against reuse.
//! - Reclaim-in-progress is tracked distinctly from a cold session so concurrent
//!   checkouts or shutdowns never reuse or delete a workspace before reaping completes.

use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, ReadBuf};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{oneshot, watch};

use crate::options::parse_config_options;
use crate::protocol::{
    ClassifiedFrame, NdjsonLineDecoder, classify_frame, method_not_found_frame,
    permission_cancelled_frame,
};

const IDLE_REPLY_TIMEOUT: Duration = Duration::from_millis(250);
/// One budget for the whole claim: stop, drain, and every parked reply. Each reply
/// also has [`IDLE_REPLY_TIMEOUT`], but replies that each finish in time can still
/// add up without bound, and preparation awaits the claim before the turn deadline
/// or cancellation exist.
const IDLE_CLAIM_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReclaimOutcome {
    ColdReady,
    Retired,
    ReapFailed,
}

pub struct ClaimedStdout {
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub leftover_tail: Vec<u8>,
    pub config_options: Value,
    pub poisoned: bool,
}

/// Background stdio monitor attached to a live `ManagedChild` while parked in `SessionPool`.
pub struct IdleStdoutMonitor {
    stop_tx: Option<oneshot::Sender<()>>,
    handle: Option<tokio::task::JoinHandle<ClaimedStdout>>,
}

impl IdleStdoutMonitor {
    pub fn start(
        mut stdin: ChildStdin,
        mut stdout: ChildStdout,
        leftover_tail: Vec<u8>,
        post_terminal_frames: Vec<Value>,
        session_id: String,
        mut config_options: Value,
    ) -> Self {
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let drain = async move {
            let mut decoder = NdjsonLineDecoder::with_initial_tail(leftover_tail, true);
            let mut poisoned = false;

            // Immediately apply any complete frames decoded in the same read after stop_outcome.
            for frame in &post_terminal_frames {
                if !apply_idle_frame(frame, &session_id, &mut config_options, &mut stdin).await {
                    poisoned = true;
                    break;
                }
            }

            let mut buf = [0u8; 8192];
            while !poisoned {
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => {
                        // Drain any bytes already buffered in the kernel pipe before handing back.
                        loop {
                            match try_read_nonblocking(&mut stdout, &mut buf).await {
                                Ok(None) => {
                                    return ClaimedStdout {
                                        stdin: Some(stdin),
                                        stdout: Some(stdout),
                                        leftover_tail: decoder.into_tail(),
                                        config_options,
                                        poisoned: false,
                                    };
                                }
                                Ok(Some(0)) | Err(_) => {
                                    poisoned = true;
                                    break;
                                }
                                Ok(Some(n)) => match decoder.push_bytes(&buf[..n]) {
                                    Ok(frames) => {
                                        for frame in &frames {
                                            if !apply_idle_frame(
                                                frame,
                                                &session_id,
                                                &mut config_options,
                                                &mut stdin,
                                            )
                                            .await
                                            {
                                                poisoned = true;
                                                break;
                                            }
                                        }
                                        if poisoned {
                                            break;
                                        }
                                    }
                                    Err(_) => {
                                        poisoned = true;
                                        break;
                                    }
                                },
                            }
                        }
                    }
                    read_res = stdout.read(&mut buf) => {
                        match read_res {
                            Ok(0) | Err(_) => break,
                            Ok(n) => match decoder.push_bytes(&buf[..n]) {
                                Ok(frames) => {
                                    for frame in &frames {
                                        if !apply_idle_frame(
                                            frame,
                                            &session_id,
                                            &mut config_options,
                                            &mut stdin,
                                        )
                                        .await
                                        {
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
                stdin: None,
                stdout: None,
                leftover_tail: Vec::new(),
                config_options,
                poisoned: true,
            }
        };
        #[expect(
            clippy::disallowed_methods,
            reason = "IdleStdoutMonitor owns the handle and stop channel"
        )]
        let handle = tokio::spawn(drain);

        Self {
            stop_tx: Some(stop_tx),
            handle: Some(handle),
        }
    }

    /// Stop background draining and return the live stdio handles + refreshed `config_options`.
    ///
    /// Bounded by [`IDLE_CLAIM_TIMEOUT`]. On expiry the monitor is aborted and joined,
    /// which drops its stdio handles, and the result is poisoned so preparation reaps
    /// the child instead of reusing it.
    pub async fn claim(mut self) -> ClaimedStdout {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        let Some(mut handle) = self.handle.take() else {
            return poisoned_claim();
        };
        match tokio::time::timeout(IDLE_CLAIM_TIMEOUT, &mut handle).await {
            Ok(joined) => joined.unwrap_or_else(|_| poisoned_claim()),
            Err(_) => {
                handle.abort();
                let _ = handle.await;
                poisoned_claim()
            }
        }
    }
}

fn poisoned_claim() -> ClaimedStdout {
    ClaimedStdout {
        stdin: None,
        stdout: None,
        leftover_tail: Vec::new(),
        config_options: Value::Null,
        poisoned: true,
    }
}

impl Drop for IdleStdoutMonitor {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

async fn try_read_nonblocking(
    stdout: &mut ChildStdout,
    buf: &mut [u8],
) -> std::io::Result<Option<usize>> {
    std::future::poll_fn(|cx| {
        let mut read_buf = ReadBuf::new(buf);
        match Pin::new(&mut *stdout).poll_read(cx, &mut read_buf) {
            Poll::Ready(Ok(())) => Poll::Ready(Ok(Some(read_buf.filled().len()))),
            Poll::Ready(Err(err)) => Poll::Ready(Err(err)),
            Poll::Pending => Poll::Ready(Ok(None)),
        }
    })
    .await
}

async fn write_idle_reply(stdin: &mut ChildStdin, frame: &Value) -> bool {
    let Ok(mut line) = serde_json::to_string(frame) else {
        return false;
    };
    line.push('\n');
    let write_fut = async {
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await
    };
    matches!(
        tokio::time::timeout(IDLE_REPLY_TIMEOUT, write_fut).await,
        Ok(Ok(()))
    )
}

async fn apply_idle_frame(
    frame: &Value,
    session_id: &str,
    config_options: &mut Value,
    stdin: &mut ChildStdin,
) -> bool {
    match classify_frame(frame) {
        ClassifiedFrame::Request { id, method, .. } => {
            let reply = if method == "session/request_permission" {
                permission_cancelled_frame(&id)
            } else {
                method_not_found_frame(&id)
            };
            write_idle_reply(stdin, &reply).await
        }
        ClassifiedFrame::Notification { method, params } => {
            if method != "session/update" {
                return true;
            }
            let Some(p_obj) = params.as_object() else {
                return true;
            };
            if p_obj.get("sessionId").and_then(Value::as_str) != Some(session_id) {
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
        _ => true,
    }
}

/// Wait for an in-progress reclaim to settle and return its final outcome.
pub async fn wait_reclaim(rx: &mut watch::Receiver<Option<ReclaimOutcome>>) -> ReclaimOutcome {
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

#[cfg(all(test, unix))]
mod tests {
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    use serde_json::Value;
    use tokio::process::Command;

    use super::IdleStdoutMonitor;

    /// A child that parks `requests` permission requests and drains its stdin with
    /// `reader`, which keeps the shell's stdout open. The throttled reader frees
    /// 1 KiB every ~20 ms, so each idle reply finishes inside its own timeout while
    /// the whole drain takes seconds.
    fn spawn_slow_reader(requests: u32, reader: &str) -> tokio::process::Child {
        let script = format!(
            "yes '{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session/request_permission\",\"params\":{{}}}}' | head -n {requests} & \
             {reader}"
        );
        Command::new("/bin/sh")
            .args(["-c", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    fn start_monitor(child: &mut tokio::process::Child) -> IdleStdoutMonitor {
        IdleStdoutMonitor::start(
            child.stdin.take().unwrap(),
            child.stdout.take().unwrap(),
            Vec::new(),
            Vec::new(),
            "s".to_owned(),
            Value::Null,
        )
    }

    #[tokio::test]
    async fn claim_is_bounded_as_a_whole_when_parked_replies_each_succeed() {
        let mut child = spawn_slow_reader(
            6_000,
            "while :; do dd bs=1024 count=1 of=/dev/null 2>/dev/null; sleep 0.02; done",
        );
        let monitor = start_monitor(&mut child);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        let claimed = tokio::time::timeout(Duration::from_secs(6), monitor.claim())
            .await
            .expect("idle claim must finish within its overall deadline");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        // A claim either hands back live stdio or is poisoned without it.
        assert_eq!(claimed.poisoned, claimed.stdin.is_none());
        assert_eq!(claimed.poisoned, claimed.stdout.is_none());
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn claim_keeps_permission_refusals_within_the_deadline() {
        let mut child = spawn_slow_reader(3, "while IFS= read -r line; do :; done");
        let monitor = start_monitor(&mut child);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let claimed = monitor.claim().await;
        assert!(!claimed.poisoned);
        assert!(claimed.stdin.is_some() && claimed.stdout.is_some());
        let _ = child.kill().await;
    }
}

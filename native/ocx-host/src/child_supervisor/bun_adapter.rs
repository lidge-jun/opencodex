use std::collections::BTreeMap;
use std::io::{self, BufRead};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::cleanup::ShutdownOutcome;
use super::spawn::{
    DEFAULT_GRACE_TIMEOUT, DEFAULT_MAX_FRAME_BYTES, ManagedChildProfile, SpawnSpec, SupervisedChild,
};
use super::{ChildSupervisor, SupervisorError};

pub const BUN_ADAPTER_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BunAdapterProvider {
    Cursor,
    Devin,
    M365Copilot,
}

impl BunAdapterProvider {
    pub const ALL: [Self; 3] = [Self::Cursor, Self::Devin, Self::M365Copilot];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cursor => "cursor",
            Self::Devin => "devin",
            Self::M365Copilot => "m365-copilot",
        }
    }

    pub fn profile(self) -> ManagedChildProfile {
        match self {
            Self::Cursor => ManagedChildProfile::BunAdapterCursor,
            Self::Devin => ManagedChildProfile::BunAdapterDevin,
            Self::M365Copilot => ManagedChildProfile::BunAdapterM365Copilot,
        }
    }
}

#[derive(Debug, Clone)]
pub struct BunAdapterWorkerConfig {
    pub provider: BunAdapterProvider,
    pub bun_executable: PathBuf,
    pub worker_script: PathBuf,
    pub extra_args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub max_frame_bytes: usize,
    pub request_timeout: Duration,
    pub grace_timeout: Duration,
}

impl BunAdapterWorkerConfig {
    pub fn new(
        provider: BunAdapterProvider,
        bun_executable: impl Into<PathBuf>,
        worker_script: impl Into<PathBuf>,
        cwd: impl Into<PathBuf>,
    ) -> Self {
        Self {
            provider,
            bun_executable: bun_executable.into(),
            worker_script: worker_script.into(),
            extra_args: Vec::new(),
            cwd: cwd.into(),
            env: BTreeMap::new(),
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            grace_timeout: DEFAULT_GRACE_TIMEOUT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRequest {
    pub schema: u32,
    pub id: String,
    pub provider: String,
    pub method: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResponse {
    pub schema: u32,
    pub id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<WorkerErrorPayload>,
}

pub struct BunAdapterWorker {
    provider: BunAdapterProvider,
    child: Option<SupervisedChild>,
    request_timeout: Duration,
    grace_timeout: Duration,
}

impl BunAdapterWorker {
    pub async fn spawn(
        supervisor: &Arc<ChildSupervisor>,
        config: BunAdapterWorkerConfig,
    ) -> Result<Self, SupervisorError> {
        let mut args = Vec::with_capacity(1 + config.extra_args.len());
        args.push(config.worker_script.to_string_lossy().into_owned());
        args.extend(config.extra_args);

        let mut env = config.env;
        env.insert(
            "OCX_BUN_ADAPTER_PROVIDER".to_owned(),
            config.provider.as_str().to_owned(),
        );

        let mut spec = SpawnSpec::new(config.provider.profile(), config.bun_executable, config.cwd);
        spec.args = args;
        spec.env = env;
        spec.max_frame_bytes = config.max_frame_bytes;
        spec.grace_timeout = config.grace_timeout;

        let child = supervisor.spawn(spec).await?;
        Ok(Self {
            provider: config.provider,
            child: Some(child),
            request_timeout: config.request_timeout,
            grace_timeout: config.grace_timeout,
        })
    }

    pub fn provider(&self) -> BunAdapterProvider {
        self.provider
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(SupervisedChild::pid)
    }

    pub fn is_alive(&mut self) -> bool {
        match self.child.as_mut() {
            Some(child) => child.has_live_handle() && matches!(child.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// Sends one NDJSON request and waits for the matching framed response within `request_timeout`.
    /// On timeout or framing error, tears down the worker immediately so wedged Bun processes never leak.
    pub async fn call(
        &mut self,
        id: impl Into<String>,
        method: impl Into<String>,
        payload: Value,
    ) -> Result<WorkerResponse, SupervisorError> {
        let req_id = id.into();
        if req_id.is_empty() {
            return Err(SupervisorError::InvalidFrame(
                "worker request id must not be empty".to_owned(),
            ));
        }
        let req = WorkerRequest {
            schema: BUN_ADAPTER_SCHEMA_VERSION,
            id: req_id.clone(),
            provider: self.provider.as_str().to_owned(),
            method: method.into(),
            payload,
        };
        let encoded = serde_json::to_string(&req)
            .map_err(|e| SupervisorError::InvalidFrame(format!("encode worker request: {e}")))?;

        let mut child = self
            .child
            .take()
            .ok_or_else(|| SupervisorError::Io("bun adapter worker already closed".to_owned()))?;
        let supervisor = Arc::clone(child.supervisor());
        let entry_id = child.entry_id();

        struct CancelTeardown {
            supervisor: Arc<ChildSupervisor>,
            entry_id: u64,
            armed: bool,
        }
        impl Drop for CancelTeardown {
            fn drop(&mut self) {
                if self.armed {
                    let sup = Arc::clone(&self.supervisor);
                    let id = self.entry_id;
                    drop(tokio::task::spawn_blocking(move || {
                        sup.force_terminate_entry(id)
                    }));
                }
            }
        }
        let mut cancel_guard = CancelTeardown {
            supervisor: Arc::clone(&supervisor),
            entry_id,
            armed: true,
        };

        let timeout = self.request_timeout;
        let grace = self.grace_timeout;
        let mut handle = tokio::task::spawn_blocking(move || {
            let result = (|| -> Result<WorkerResponse, SupervisorError> {
                child.write_ndjson_line(&encoded)?;
                let Some(raw_line) = child.read_ndjson_line()? else {
                    return Err(SupervisorError::Io(
                        "bun adapter worker closed stdout before replying".to_owned(),
                    ));
                };
                let resp: WorkerResponse = serde_json::from_str(&raw_line).map_err(|e| {
                    SupervisorError::InvalidFrame(format!("decode worker response: {e}"))
                })?;
                if resp.schema != BUN_ADAPTER_SCHEMA_VERSION {
                    return Err(SupervisorError::InvalidFrame(format!(
                        "unexpected worker response schema {}",
                        resp.schema
                    )));
                }
                if resp.id != req_id {
                    return Err(SupervisorError::InvalidFrame(format!(
                        "worker response id mismatch: expected '{req_id}', got '{}'",
                        resp.id
                    )));
                }
                Ok(resp)
            })();
            (child, result)
        });

        match tokio::time::timeout(timeout, &mut handle).await {
            Ok(Ok((child, Ok(resp)))) => {
                cancel_guard.armed = false;
                self.child = Some(child);
                Ok(resp)
            }
            Ok(Ok((child, Err(err)))) => {
                cancel_guard.armed = false;
                let _ = tokio::task::spawn_blocking(move || child.shutdown(Some(grace))).await;
                Err(err)
            }
            Ok(Err(join_err)) => {
                cancel_guard.armed = false;
                let sup = Arc::clone(&supervisor);
                let _ =
                    tokio::task::spawn_blocking(move || sup.force_terminate_entry(entry_id)).await;
                Err(SupervisorError::Io(format!(
                    "bun adapter worker task failed: {join_err}"
                )))
            }
            Err(_) => {
                cancel_guard.armed = false;
                let sup = Arc::clone(&supervisor);
                let _ =
                    tokio::task::spawn_blocking(move || sup.force_terminate_entry(entry_id)).await;
                let _ = tokio::time::timeout(Duration::from_millis(250), handle).await;
                Err(SupervisorError::RequestTimeout {
                    provider: self.provider.as_str(),
                    timeout,
                })
            }
        }
    }

    pub fn shutdown(mut self) -> ShutdownOutcome {
        match self.child.take() {
            Some(child) => child.shutdown(Some(self.grace_timeout)),
            None => ShutdownOutcome::AlreadyExited,
        }
    }
}

pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, SupervisorError> {
    let mut line = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(SupervisorError::Io(format!("read child stdout: {err}"))),
        };
        if available.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            if line.len() + nl_pos > max_bytes {
                reader.consume(nl_pos + 1);
                return Err(SupervisorError::FrameTooLarge { limit: max_bytes });
            }
            line.extend_from_slice(&available[..nl_pos]);
            reader.consume(nl_pos + 1);
            break;
        }
        if line.len() + available.len() > max_bytes {
            let consumed = available.len();
            reader.consume(consumed);
            return Err(SupervisorError::FrameTooLarge { limit: max_bytes });
        }
        line.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    if line.contains(&0) {
        return Err(SupervisorError::InvalidFrame(
            "child stdout frame contained NUL byte".to_owned(),
        ));
    }
    let text = String::from_utf8(line).map_err(|_| {
        SupervisorError::InvalidFrame("child stdout frame is not valid UTF-8".into())
    })?;
    Ok(Some(text))
}

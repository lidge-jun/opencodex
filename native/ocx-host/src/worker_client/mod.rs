//! P16-29: On-Demand NDJSON Stdio Worker Client for `ocx-host`.
//!
//! Spawns `src/workers/file-editor-worker.ts` (or a configured worker spec) strictly
//! on demand (0 idle processes when no operation is active), enforces bounded NDJSON
//! framing, correlation IDs, per-op timeouts, zero-orphan cancellation, and explicit
//! `Uncertain` classification that NEVER blind-retries mutating operations.

pub mod process;
pub mod protocol;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

pub use process::{DispatchPhase, SubprocessFailure, WorkerProcessSpec};
pub use protocol::{
    FILE_EDITOR_PROTOCOL_VERSION, MAX_WORKER_LINE_BYTES, ProtocolParseError, WorkerErrorCode,
    WorkerErrorPayload, WorkerOp, WorkerRequest, WorkerResponse, sanitize_worker_text,
};

pub const DEFAULT_WORKER_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_MAX_CONCURRENT_WORKERS: usize = 8;

#[derive(Debug, Clone)]
pub struct WorkerClientConfig {
    pub spec: WorkerProcessSpec,
    pub default_timeout: Duration,
    pub max_concurrent: usize,
}

impl WorkerClientConfig {
    pub fn new(spec: WorkerProcessSpec) -> Self {
        Self {
            spec,
            default_timeout: DEFAULT_WORKER_TIMEOUT,
            max_concurrent: DEFAULT_MAX_CONCURRENT_WORKERS,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.default_timeout = timeout;
        self
    }

    pub fn with_max_concurrent(mut self, max_concurrent: usize) -> Self {
        self.max_concurrent = max_concurrent.max(1);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerSuccess {
    pub correlation_id: String,
    pub op: WorkerOp,
    pub result: Value,
    pub stderr_excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UncertainOutcome {
    pub correlation_id: String,
    pub op: WorkerOp,
    pub reason: String,
    pub details: Option<Value>,
    pub stderr_excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerError {
    InvalidRequest(String),
    SpawnFailed(String),
    /// Worker returned `CONCURRENT_EDIT_CONFLICT`; caller must re-prepare (never blind-retry apply).
    Conflict {
        correlation_id: String,
        message: String,
        details: Option<Value>,
    },
    /// Worker refused the request deterministically (`REFUSED`, `INVALID_REQUEST`, etc.).
    Refused {
        correlation_id: String,
        code: WorkerErrorCode,
        message: String,
        details: Option<Value>,
    },
    /// Pre-dispatch or read-only cancellation; no mutation was sent.
    Cancelled {
        correlation_id: String,
        op: WorkerOp,
    },
    /// Read-only timeout or transport failure before any mutation could land.
    TransportFailed {
        correlation_id: String,
        op: WorkerOp,
        message: String,
    },
    /// Post-dispatch failure on a mutating op or explicit `UNCERTAIN_WRITE` from worker.
    /// NEVER blind-retry; inspect target status via `inspect_after_uncertain`.
    Uncertain(UncertainOutcome),
}

impl WorkerError {
    /// Whether this error is safe to retry automatically without inspecting target state.
    /// `Uncertain` is ALWAYS `false`.
    pub const fn is_auto_retryable(&self) -> bool {
        matches!(self, Self::SpawnFailed(_) | Self::TransportFailed { .. })
    }

    pub const fn is_uncertain(&self) -> bool {
        matches!(self, Self::Uncertain(_))
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidRequest(m)
            | Self::SpawnFailed(m)
            | Self::Conflict { message: m, .. }
            | Self::Refused { message: m, .. }
            | Self::TransportFailed { message: m, .. } => m,
            Self::Cancelled { .. } => "worker operation cancelled",
            Self::Uncertain(u) => &u.reason,
        }
    }
}

/// Read-only inspection operations allowed after an `Uncertain` write outcome.
/// Type-level guardrail: prevents blind retry of mutating ops during uncertain recovery.
#[derive(Debug, Clone)]
pub enum StatusInspectionOp {
    Ping,
    ClientPrepare(Value),
}

impl StatusInspectionOp {
    fn into_op_and_params(self) -> (WorkerOp, Value) {
        match self {
            Self::Ping => (WorkerOp::Ping, serde_json::json!({})),
            Self::ClientPrepare(params) => (WorkerOp::ClientPrepare, params),
        }
    }
}

pub type WorkerCallFuture<'a> =
    Pin<Box<dyn Future<Output = Result<WorkerSuccess, WorkerError>> + Send + 'a>>;

pub trait WorkerExecutor: Send + Sync {
    fn call<'a>(
        &'a self,
        op: WorkerOp,
        params: Value,
        timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> WorkerCallFuture<'a>;

    fn active_workers(&self) -> usize {
        0
    }
}

pub struct SubprocessWorkerClient {
    config: WorkerClientConfig,
    next_seq: AtomicU64,
    active_workers: Arc<AtomicUsize>,
    concurrency: Semaphore,
}

impl SubprocessWorkerClient {
    pub fn new(config: WorkerClientConfig) -> Self {
        let max_concurrent = config.max_concurrent.max(1);
        Self {
            config,
            next_seq: AtomicU64::new(1),
            active_workers: Arc::new(AtomicUsize::new(0)),
            concurrency: Semaphore::new(max_concurrent),
        }
    }

    pub fn active_worker_count(&self) -> usize {
        self.active_workers.load(Ordering::SeqCst)
    }

    pub async fn ping(&self, cancel: CancellationToken) -> Result<WorkerSuccess, WorkerError> {
        self.invoke(WorkerOp::Ping, serde_json::json!({}), None, cancel)
            .await
    }

    pub async fn invoke(
        &self,
        op: WorkerOp,
        params: Value,
        timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> Result<WorkerSuccess, WorkerError> {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let correlation_id = protocol::generate_correlation_id(seq);
        let request = WorkerRequest::new(correlation_id.clone(), op, params)
            .map_err(WorkerError::InvalidRequest)?;

        let permit = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(WorkerError::Cancelled { correlation_id, op });
            }
            acquired = self.concurrency.acquire() => {
                acquired.map_err(|_| WorkerError::SpawnFailed("worker concurrency limiter closed".to_owned()))?
            }
        };

        let effective_timeout = timeout.unwrap_or(self.config.default_timeout);
        let res = process::run_one_shot_worker(
            &self.config.spec,
            &request,
            effective_timeout,
            &cancel,
            Arc::clone(&self.active_workers),
        )
        .await;
        drop(permit);

        match res {
            Ok(done) => {
                classify_worker_response(op, correlation_id, done.response, done.stderr_excerpt)
            }
            Err(failure) => Err(classify_subprocess_failure(op, correlation_id, failure)),
        }
    }

    /// Inspect target state after an `Uncertain` outcome without blind-retrying the mutation.
    pub async fn inspect_after_uncertain(
        &self,
        _prior: &UncertainOutcome,
        probe: StatusInspectionOp,
        timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> Result<WorkerSuccess, WorkerError> {
        let (op, params) = probe.into_op_and_params();
        debug_assert!(!op.is_mutating());
        self.invoke(op, params, timeout, cancel).await
    }
}

impl WorkerExecutor for SubprocessWorkerClient {
    fn call<'a>(
        &'a self,
        op: WorkerOp,
        params: Value,
        timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> WorkerCallFuture<'a> {
        Box::pin(async move { self.invoke(op, params, timeout, cancel).await })
    }

    fn active_workers(&self) -> usize {
        self.active_worker_count()
    }
}

fn classify_worker_response(
    op: WorkerOp,
    correlation_id: String,
    response: WorkerResponse,
    stderr_excerpt: String,
) -> Result<WorkerSuccess, WorkerError> {
    match response {
        WorkerResponse::Ok { result, .. } => Ok(WorkerSuccess {
            correlation_id,
            op,
            result,
            stderr_excerpt,
        }),
        WorkerResponse::Err { error, .. } => match error.code {
            WorkerErrorCode::UncertainWrite => Err(WorkerError::Uncertain(UncertainOutcome {
                correlation_id,
                op,
                reason: error.message,
                details: error.details,
                stderr_excerpt,
            })),
            WorkerErrorCode::ConcurrentEditConflict => Err(WorkerError::Conflict {
                correlation_id,
                message: error.message,
                details: error.details,
            }),
            WorkerErrorCode::Cancelled => Err(WorkerError::Cancelled { correlation_id, op }),
            code => Err(WorkerError::Refused {
                correlation_id,
                code,
                message: error.message,
                details: error.details,
            }),
        },
    }
}

fn classify_subprocess_failure(
    op: WorkerOp,
    correlation_id: String,
    failure: SubprocessFailure,
) -> WorkerError {
    match failure {
        SubprocessFailure::SpawnFailed { message } => WorkerError::SpawnFailed(message),
        SubprocessFailure::Cancelled { phase, .. } => {
            if op.is_mutating() && phase == DispatchPhase::Dispatched {
                WorkerError::Uncertain(UncertainOutcome {
                    correlation_id,
                    op,
                    reason: "mutating worker operation cancelled after dispatch; outcome uncertain"
                        .to_owned(),
                    details: None,
                    stderr_excerpt: String::new(),
                })
            } else {
                WorkerError::Cancelled { correlation_id, op }
            }
        }
        SubprocessFailure::Timeout { phase, timeout, .. } => {
            let reason = format!(
                "worker operation {op} timed out after {}ms",
                timeout.as_millis()
            );
            if op.is_mutating() && phase == DispatchPhase::Dispatched {
                WorkerError::Uncertain(UncertainOutcome {
                    correlation_id,
                    op,
                    reason,
                    details: None,
                    stderr_excerpt: String::new(),
                })
            } else {
                WorkerError::TransportFailed {
                    correlation_id,
                    op,
                    message: reason,
                }
            }
        }
        SubprocessFailure::WriteFailed {
            phase,
            message,
            stderr_excerpt,
            ..
        }
        | SubprocessFailure::ReadFailed {
            phase,
            message,
            stderr_excerpt,
            ..
        } => {
            if op.is_mutating() && phase == DispatchPhase::Dispatched {
                WorkerError::Uncertain(UncertainOutcome {
                    correlation_id,
                    op,
                    reason: message,
                    details: None,
                    stderr_excerpt,
                })
            } else {
                WorkerError::TransportFailed {
                    correlation_id,
                    op,
                    message,
                }
            }
        }
        SubprocessFailure::ProtocolError {
            phase,
            error,
            stderr_excerpt,
            ..
        } => {
            let reason = error.to_string();
            if op.is_mutating() && phase == DispatchPhase::Dispatched {
                WorkerError::Uncertain(UncertainOutcome {
                    correlation_id,
                    op,
                    reason,
                    details: None,
                    stderr_excerpt,
                })
            } else {
                WorkerError::TransportFailed {
                    correlation_id,
                    op,
                    message: reason,
                }
            }
        }
    }
}

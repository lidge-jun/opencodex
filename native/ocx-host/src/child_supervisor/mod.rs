//! Supervised child-process lifecycle and U-20b orphan-zero crash recovery registry.

pub mod bun_adapter;
pub mod cleanup;
pub mod identity;
pub mod registry;
pub mod spawn;

use std::collections::BTreeMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::security::generate_uuid_v4;

pub use bun_adapter::{
    BUN_ADAPTER_SCHEMA_VERSION, BunAdapterProvider, BunAdapterWorker, BunAdapterWorkerConfig,
    WorkerErrorPayload, WorkerRequest, WorkerResponse,
};
pub use cleanup::{ReapConfig, ReapReport, ShutdownOutcome, SignalKind, SignalOutcome};
pub use registry::{
    ChildKind, ChildRecord, ChildRegistry, MAX_REGISTRY_BYTES, MAX_WRITER_EPOCH, OwnerScope,
    ProcessObservation, REGISTRY_FILENAME, REGISTRY_SCHEMA_VERSION, RegistryFile,
    compute_owner_scope, current_boot_id, init_pid_namespace_scope, is_valid_start_id,
    observe_process, parse_registry, provable_owner_scope, read_registry_raw, same_pid_space,
    scope_digest, serialize_registry, start_identity_of, write_registry_atomic,
};
pub use spawn::{
    DEFAULT_GRACE_TIMEOUT, DEFAULT_KILL_REAP_TIMEOUT, DEFAULT_MAX_FRAME_BYTES,
    DEFAULT_MAX_STDERR_BYTES, ManagedChildProfile, SpawnSpec, SupervisedChild,
};

use spawn::{ExitPoll, LiveChildEntry, spawn_and_register};

pub const DEFAULT_MAX_CONCURRENT_CHILDREN: usize = 16;
pub const DEFAULT_SPAWN_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);
pub const DEFAULT_SHUTDOWN_DRAIN_BUDGET: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupervisorError {
    InvalidConfig(String),
    InvalidRegistry(String),
    RegistryFull,
    RegistryReplaced,
    CleanupUnconfirmed,
    IdentityUnavailable,
    DuplicateLiveKey(String),
    ShuttingDown,
    ConcurrencyLimitReached,
    SpawnFailed(String),
    RegistrationFailed(String),
    InvalidFrame(String),
    FrameTooLarge {
        limit: usize,
    },
    RequestTimeout {
        provider: &'static str,
        timeout: Duration,
    },
    SignalUnavailable(String),
    Io(String),
}

impl fmt::Display for SupervisorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig(msg) => write!(f, "invalid supervisor config: {msg}"),
            Self::InvalidRegistry(msg) => write!(f, "invalid child registry: {msg}"),
            Self::RegistryFull => write!(f, "child registry exceeds 2 MiB size limit"),
            Self::RegistryReplaced => write!(f, "child registry was modified externally"),
            Self::CleanupUnconfirmed => {
                write!(
                    f,
                    "managed child launches suspended: orphan cleanup unconfirmed"
                )
            }
            Self::IdentityUnavailable => write!(f, "managed child OS identity unavailable"),
            Self::DuplicateLiveKey(key) => {
                write!(f, "managed child with key '{key}' is still running")
            }
            Self::ShuttingDown => write!(f, "child supervisor is shutting down"),
            Self::ConcurrencyLimitReached => {
                write!(f, "managed child concurrency limit reached")
            }
            Self::SpawnFailed(msg) => write!(f, "child spawn failed: {msg}"),
            Self::RegistrationFailed(msg) => write!(f, "could not register managed child: {msg}"),
            Self::InvalidFrame(msg) => write!(f, "invalid child stdio frame: {msg}"),
            Self::FrameTooLarge { limit } => {
                write!(f, "child stdio frame exceeded {limit} byte limit")
            }
            Self::RequestTimeout { provider, timeout } => write!(
                f,
                "bun adapter worker '{provider}' timed out after {}ms",
                timeout.as_millis()
            ),
            Self::SignalUnavailable(msg) => write!(f, "process signaling unavailable: {msg}"),
            Self::Io(msg) => write!(f, "child supervisor I/O error: {msg}"),
        }
    }
}

impl std::error::Error for SupervisorError {}

#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub home: PathBuf,
    pub home_id: String,
    pub writer_epoch: u64,
    pub engine: String,
    pub engine_instance_id: Option<String>,
    pub lock_unsupported: bool,
    pub max_concurrent_children: usize,
    pub spawn_acquire_timeout: Duration,
    pub reap: ReapConfig,
}

impl SupervisorConfig {
    pub fn new(home: impl Into<PathBuf>, home_id: impl Into<String>, writer_epoch: u64) -> Self {
        Self {
            home: home.into(),
            home_id: home_id.into(),
            writer_epoch,
            engine: "rust".to_owned(),
            engine_instance_id: None,
            lock_unsupported: false,
            max_concurrent_children: DEFAULT_MAX_CONCURRENT_CHILDREN,
            spawn_acquire_timeout: DEFAULT_SPAWN_ACQUIRE_TIMEOUT,
            reap: ReapConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShutdownReport {
    pub total_children: usize,
    pub graceful_exits: usize,
    pub killed_after_grace: usize,
    pub already_exited: usize,
    pub reap_timeouts: usize,
}

pub struct ChildSupervisor {
    pub(crate) registry: Mutex<ChildRegistry>,
    active_children: Mutex<BTreeMap<u64, Arc<LiveChildEntry>>>,
    next_id: AtomicU64,
    concurrency: Arc<Semaphore>,
    spawn_acquire_timeout: Duration,
    reap_config: ReapConfig,
    shutdown_token: CancellationToken,
}

impl ChildSupervisor {
    pub fn new(config: SupervisorConfig) -> Result<Arc<Self>, SupervisorError> {
        if config.max_concurrent_children == 0 {
            return Err(SupervisorError::InvalidConfig(
                "max_concurrent_children must be >= 1".to_owned(),
            ));
        }
        let instance_id = match config.engine_instance_id {
            Some(id) if !id.is_empty() => id,
            Some(_) => {
                return Err(SupervisorError::InvalidConfig(
                    "engine_instance_id must not be empty".to_owned(),
                ));
            }
            None => generate_uuid_v4()
                .map_err(|e| SupervisorError::Io(format!("generate engine instance id: {e}")))?,
        };
        let registry = ChildRegistry::new(registry::RegistryInit {
            home: config.home,
            home_id: config.home_id,
            writer_epoch: config.writer_epoch,
            engine: config.engine,
            engine_instance_id: instance_id,
            lock_unsupported: config.lock_unsupported,
        })?;
        Ok(Arc::new(Self {
            registry: Mutex::new(registry),
            active_children: Mutex::new(BTreeMap::new()),
            next_id: AtomicU64::new(1),
            concurrency: Arc::new(Semaphore::new(config.max_concurrent_children)),
            spawn_acquire_timeout: config.spawn_acquire_timeout,
            reap_config: config.reap,
            shutdown_token: CancellationToken::new(),
        }))
    }

    /// Run U-20b startup orphan recovery once after acquiring home ownership locks.
    pub fn recover_orphans(&self) -> Result<ReapReport, SupervisorError> {
        let mut reg = self.lock_registry()?;
        cleanup::reap_orphans(&mut reg, &self.reap_config)
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutdown_token.is_cancelled()
    }

    pub fn is_blocked(&self) -> bool {
        self.registry.lock().map(|r| r.is_blocked()).unwrap_or(true)
    }

    pub fn active_count(&self) -> usize {
        self.active_children.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn registry_path(&self) -> Result<PathBuf, SupervisorError> {
        Ok(self.lock_registry()?.path().to_path_buf())
    }

    pub async fn spawn(
        self: &Arc<Self>,
        spec: SpawnSpec,
    ) -> Result<SupervisedChild, SupervisorError> {
        if self.shutdown_token.is_cancelled() {
            return Err(SupervisorError::ShuttingDown);
        }
        let permit = tokio::time::timeout(
            self.spawn_acquire_timeout,
            Arc::clone(&self.concurrency).acquire_owned(),
        )
        .await
        .map_err(|_| SupervisorError::ConcurrencyLimitReached)?
        .map_err(|_| SupervisorError::ShuttingDown)?;

        if self.shutdown_token.is_cancelled() {
            drop(permit);
            return Err(SupervisorError::ShuttingDown);
        }
        spawn_and_register(self, spec, permit)
    }

    pub fn try_spawn(
        self: &Arc<Self>,
        spec: SpawnSpec,
    ) -> Result<SupervisedChild, SupervisorError> {
        if self.shutdown_token.is_cancelled() {
            return Err(SupervisorError::ShuttingDown);
        }
        let permit = Arc::clone(&self.concurrency)
            .try_acquire_owned()
            .map_err(|_| SupervisorError::ConcurrencyLimitReached)?;
        spawn_and_register(self, spec, permit)
    }

    /// Gracefully drain and terminate all live managed children within `total_budget`,
    /// escalating to SIGKILL on process groups after grace expires, reaping all zombies,
    /// and unregistering every child from `owned-processes.json`.
    pub fn shutdown_all(&self, total_budget: Duration) -> ShutdownReport {
        self.shutdown_token.cancel();
        let entries: Vec<Arc<LiveChildEntry>> = self
            .active_children
            .lock()
            .map(|mut map| {
                let drained = map.values().cloned().collect();
                map.clear();
                drained
            })
            .unwrap_or_default();

        let mut report = ShutdownReport {
            total_children: entries.len(),
            ..ShutdownReport::default()
        };
        if entries.is_empty() {
            return report;
        }

        for entry in &entries {
            entry.close_stdin();
            entry.send_signal(SignalKind::Term);
        }

        let deadline = Instant::now() + total_budget;
        let mut remaining_entries: Vec<Arc<LiveChildEntry>> = entries;
        while !remaining_entries.is_empty() && Instant::now() < deadline {
            remaining_entries.retain(|entry| {
                match entry.poll_exit_and_unregister(&self.registry) {
                    ExitPoll::StillRunning => true,
                    ExitPoll::ExitedNow => {
                        report.graceful_exits += 1;
                        false
                    }
                    ExitPoll::AlreadyDone => {
                        report.already_exited += 1;
                        false
                    }
                    ExitPoll::ReapTimedOut => {
                        report.reap_timeouts += 1;
                        false
                    }
                }
            });
            if remaining_entries.is_empty() || Instant::now() >= deadline {
                break;
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(Duration::from_millis(10).min(rem));
        }

        if !remaining_entries.is_empty() {
            for entry in &remaining_entries {
                entry.send_kill_signal();
            }
            let kill_deadline = Instant::now() + DEFAULT_KILL_REAP_TIMEOUT;
            while !remaining_entries.is_empty() && Instant::now() < kill_deadline {
                remaining_entries.retain(|entry| {
                    match entry.poll_exit_and_unregister(&self.registry) {
                        ExitPoll::StillRunning => true,
                        ExitPoll::ExitedNow => {
                            report.killed_after_grace += 1;
                            false
                        }
                        ExitPoll::AlreadyDone => {
                            report.already_exited += 1;
                            false
                        }
                        ExitPoll::ReapTimedOut => {
                            report.reap_timeouts += 1;
                            false
                        }
                    }
                });
                if remaining_entries.is_empty() || Instant::now() >= kill_deadline {
                    break;
                }
                let rem = kill_deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(Duration::from_millis(10).min(rem));
            }
            for entry in remaining_entries {
                match entry.terminate_and_unregister(
                    &self.registry,
                    Some(Duration::ZERO),
                    Duration::from_millis(50),
                ) {
                    ShutdownOutcome::AlreadyExited => report.already_exited += 1,
                    ShutdownOutcome::GracefulExit(_) => report.graceful_exits += 1,
                    ShutdownOutcome::KilledAfterGrace(_) => report.killed_after_grace += 1,
                    ShutdownOutcome::ReapTimeout => report.reap_timeouts += 1,
                }
            }
        }
        report
    }

    pub(crate) fn force_terminate_entry(&self, id: u64) {
        let entry = self
            .active_children
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id));
        if let Some(entry) = entry {
            let _ = entry.terminate_and_unregister(
                &self.registry,
                Some(Duration::ZERO),
                DEFAULT_KILL_REAP_TIMEOUT,
            );
        }
    }

    pub(crate) fn lock_registry(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, ChildRegistry>, SupervisorError> {
        self.registry
            .lock()
            .map_err(|_| SupervisorError::Io("child registry lock poisoned".to_owned()))
    }

    pub(crate) fn next_entry_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    pub(crate) fn insert_live_entry(
        &self,
        entry: Arc<LiveChildEntry>,
    ) -> Result<(), SupervisorError> {
        let mut map = self
            .active_children
            .lock()
            .map_err(|_| SupervisorError::Io("active children lock poisoned".to_owned()))?;
        if self.shutdown_token.is_cancelled() {
            return Err(SupervisorError::ShuttingDown);
        }
        map.insert(entry.id, entry);
        Ok(())
    }

    pub(crate) fn remove_live_entry(&self, id: u64) {
        if let Ok(mut map) = self.active_children.lock() {
            map.remove(&id);
        }
    }
}

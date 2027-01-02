//! Connection tracking, graceful and forced shutdown draining, and home-lease teardown.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::task::AbortHandle;

use crate::lifecycle::{LifecyclePhase, ShutdownBudget};
use crate::state::HostState;

pub const GRACEFUL_CONN_CLOSE_TIMEOUT: Duration = Duration::from_millis(350);
const FORCE_TASK_ABORT_TIMEOUT: Duration = Duration::from_secs(2);
const FORCE_USAGE_CLOSE_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Default)]
struct TrackedTasks {
    next_id: u64,
    closed: bool,
    handles: HashMap<u64, Option<AbortHandle>>,
}

#[derive(Default)]
pub struct ConnectionTracker {
    active: AtomicUsize,
    idle_notify: Notify,
    tasks: Mutex<TrackedTasks>,
}

/// Wrapper future whose field declaration order guarantees `fut` (holding
/// `ActiveTurnGuard`, `UpstreamResponse`, etc.) always drops strictly BEFORE
/// `_guard` decrements `active` and wakes `wait_all_closed()`, even if aborted
/// before its first poll.
struct TrackedFuture<F> {
    fut: Pin<Box<F>>,
    _guard: ConnectionGuard,
}

impl<F: Future<Output = ()>> Future for TrackedFuture<F> {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        self.fut.as_mut().poll(cx)
    }
}

impl ConnectionTracker {
    fn try_enter(self: &Arc<Self>) -> Option<ConnectionGuard> {
        let id = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if tasks.closed {
                return None;
            }
            let id = tasks.next_id;
            tasks.next_id = tasks.next_id.wrapping_add(1);
            tasks.handles.insert(id, None);
            self.active.fetch_add(1, Ordering::AcqRel);
            id
        };
        Some(ConnectionGuard {
            id,
            tracker: Arc::clone(self),
        })
    }

    fn register(&self, id: u64, handle: AbortHandle) {
        let should_abort = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if tasks.closed {
                true
            } else if let Some(slot) = tasks.handles.get_mut(&id) {
                *slot = Some(handle.clone());
                false
            } else {
                false
            }
        };
        if should_abort {
            handle.abort();
        }
    }

    /// Spawn a connection, overload responder, or SSE relay task whose lifetime
    /// and `AbortHandle` are tracked until termination before lease release.
    /// If the tracker is already closed, drops `fut` synchronously without spawning.
    pub fn spawn_tracked<F>(self: &Arc<Self>, fut: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let Some(guard) = self.try_enter() else {
            drop(fut);
            return;
        };
        let id = guard.id;
        let tracked = TrackedFuture {
            fut: Box::pin(fut),
            _guard: guard,
        };
        #[expect(
            clippy::disallowed_methods,
            reason = "ConnectionTracker tracks AbortHandle and awaits termination before lease release"
        )]
        let handle = tokio::spawn(tracked);
        self.register(id, handle.abort_handle());
    }

    /// Mark the tracker closed and abort every currently registered task.
    /// Any task spawned concurrently after this point is aborted immediately on register.
    pub fn abort_all(&self) {
        let handles: Vec<AbortHandle> = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks.closed = true;
            tasks
                .handles
                .values()
                .filter_map(Option::as_ref)
                .cloned()
                .collect()
        };
        for handle in handles {
            handle.abort();
        }
    }

    pub fn active_count(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }

    pub async fn wait_all_closed(&self) {
        loop {
            let notified = self.idle_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.active.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

struct ConnectionGuard {
    id: u64,
    tracker: Arc<ConnectionTracker>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        {
            let mut tasks = self.tracker.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks.handles.remove(&self.id);
        }
        if self.tracker.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.idle_notify.notify_waiters();
        }
    }
}

/// Releases `runtime-port.json` and the `WriterLease` and transitions lifecycle
/// to `Stopped` when dropped while still armed (for example on failed startup).
pub struct HomeLockRelease(Option<Arc<HostState>>);

impl HomeLockRelease {
    pub fn armed(state: Arc<HostState>) -> Self {
        Self(Some(state))
    }

    pub fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for HomeLockRelease {
    fn drop(&mut self) {
        if let Some(state) = self.0.take() {
            force_teardown_sync(&state);
        }
    }
}

/// Cancel active HTTP/1 connections and SSE relays, wait boundedly for graceful
/// close, abort and await any stragglers, seal and flush `usage.jsonl` within
/// the configured shutdown budget, remove `runtime-port.json`, release
/// `WriterLease`, and enter `LifecyclePhase::Stopped`.
pub async fn finish_drain(state: &HostState, budget: ShutdownBudget) -> bool {
    let _ = state.advance_lifecycle(LifecyclePhase::Flushing);
    state.conn_cancel().cancel();
    let _ = tokio::time::timeout(
        budget.conn_close_timeout,
        state.connections().wait_all_closed(),
    )
    .await;
    state.connections().abort_all();
    if state.connections().active_count() > 0 {
        let _ = tokio::time::timeout(
            FORCE_TASK_ABORT_TIMEOUT,
            state.connections().wait_all_closed(),
        )
        .await;
    }
    let flushed = state
        .close_usage_log_bounded(budget.flush_timeout, false)
        .await;
    state.remove_runtime_port();
    state.release_home_lock();
    state.mark_stopped();
    flushed
}

/// Forced shutdown teardown: enter draining (blocking new turns and shutting
/// down upstream pools), cancel and abort all connection & SSE relay tasks and
/// await their termination, seal and stop the `usage.jsonl` writer thread, and
/// only THEN remove `runtime-port.json`, release `WriterLease`, and mark `Stopped`.
pub async fn force_teardown(state: &HostState) {
    state.start_draining();
    state.conn_cancel().cancel();
    state.connections().abort_all();
    let _ = tokio::time::timeout(
        FORCE_TASK_ABORT_TIMEOUT,
        state.connections().wait_all_closed(),
    )
    .await;
    let _ = state
        .close_usage_log_bounded(FORCE_USAGE_CLOSE_TIMEOUT, true)
        .await;
    state.remove_runtime_port();
    state.release_home_lock();
    state.mark_stopped();
}

/// Synchronous fallback teardown used from `Drop` guards when async await is unavailable.
pub fn force_teardown_sync(state: &HostState) {
    state.start_draining();
    state.conn_cancel().cancel();
    state.connections().abort_all();
    let _ = state.close_usage_log_sync(FORCE_USAGE_CLOSE_TIMEOUT, true);
    state.remove_runtime_port();
    state.release_home_lock();
    state.mark_stopped();
}

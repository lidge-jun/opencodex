//! Connection tracking, graceful shutdown draining, and home-lock lifecycle.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::state::{HostState, USAGE_SHUTDOWN_FLUSH_TIMEOUT};

pub const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
pub const CONN_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);
pub const GRACEFUL_CONN_CLOSE_TIMEOUT: Duration = Duration::from_millis(350);

#[derive(Default)]
pub struct ConnectionTracker {
    active: AtomicUsize,
    idle_notify: Notify,
}

impl ConnectionTracker {
    pub fn enter(self: &Arc<Self>) -> ConnectionGuard {
        self.active.fetch_add(1, Ordering::AcqRel);
        ConnectionGuard {
            tracker: Arc::clone(self),
        }
    }

    pub fn active_count(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }

    pub async fn wait_all_closed(&self) {
        loop {
            let notified = self.idle_notify.notified();
            if self.active.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

pub struct ConnectionGuard {
    tracker: Arc<ConnectionTracker>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        if self.tracker.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.idle_notify.notify_waiters();
        }
    }
}

/// Releases the home lock when dropped while still armed (for example on a
/// failed TCP bind or if `start_server` is cancelled mid-bind).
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
            state.release_home_lock();
        }
    }
}

/// Cancel active HTTP/1 connections, wait boundedly for them to close, flush
/// pending `usage.jsonl` entries, and release the home directory lock.
pub async fn finish_drain(
    state: &HostState,
    conn_cancel: &CancellationToken,
    tracker: &ConnectionTracker,
) {
    conn_cancel.cancel();
    let _ = tokio::time::timeout(CONN_FLUSH_TIMEOUT, tracker.wait_all_closed()).await;
    let _ = state
        .flush_usage_log_bounded(USAGE_SHUTDOWN_FLUSH_TIMEOUT)
        .await;
    state.release_home_lock();
}

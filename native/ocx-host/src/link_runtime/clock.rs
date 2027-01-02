use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Injectable dual-clock abstraction separating monotonic ticks from wall-clock jumps.
pub trait LinkClock: Send + Sync {
    fn monotonic_ms(&self) -> u64;
    fn wall_ms(&self) -> i64;
}

pub struct SystemLinkClock {
    anchor: Instant,
}

impl SystemLinkClock {
    pub fn new() -> Self {
        Self {
            anchor: Instant::now(),
        }
    }
}

impl Default for SystemLinkClock {
    fn default() -> Self {
        Self::new()
    }
}

impl LinkClock for SystemLinkClock {
    fn monotonic_ms(&self) -> u64 {
        u64::try_from(self.anchor.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wall_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| i64::try_from(d.as_millis()).ok())
            .unwrap_or(0)
    }
}

/// Deterministic dual clock for testing sleep/suspend jumps and clock skew.
pub struct ManualLinkClock {
    inner: Mutex<(u64, i64)>,
}

impl ManualLinkClock {
    pub fn new(monotonic_ms: u64, wall_ms: i64) -> Self {
        Self {
            inner: Mutex::new((monotonic_ms, wall_ms)),
        }
    }

    pub fn advance(&self, delta_ms: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.0 = guard.0.saturating_add(delta_ms);
        guard.1 = guard
            .1
            .saturating_add(i64::try_from(delta_ms).unwrap_or(i64::MAX));
    }

    /// Simulates OS sleep/suspend where wall clock jumps far ahead of the monotonic tick.
    pub fn simulate_sleep(&self, wall_jump_ms: i64, monotonic_tick_ms: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.0 = guard.0.saturating_add(monotonic_tick_ms);
        guard.1 = guard.1.saturating_add(wall_jump_ms);
    }

    pub fn adjust_wall_only(&self, delta_ms: i64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.1 = guard.1.saturating_add(delta_ms);
    }
}

impl LinkClock for ManualLinkClock {
    fn monotonic_ms(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).0
    }

    fn wall_ms(&self) -> i64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).1
    }
}

pub trait TimerDriver: Send {
    fn arm(&mut self, interval_ms: u64) -> u64;
    fn disarm(&mut self, handle: u64);
}

#[derive(Debug, Default)]
pub struct CountingTimerDriver {
    next_id: u64,
    active: BTreeMap<u64, u64>,
    total_armed: usize,
    total_disarmed: usize,
}

impl CountingTimerDriver {
    pub fn active_count(&self) -> usize {
        self.active.len()
    }

    pub fn total_armed(&self) -> usize {
        self.total_armed
    }

    pub fn total_disarmed(&self) -> usize {
        self.total_disarmed
    }
}

impl TimerDriver for CountingTimerDriver {
    fn arm(&mut self, interval_ms: u64) -> u64 {
        self.next_id = self.next_id.saturating_add(1);
        self.active.insert(self.next_id, interval_ms);
        self.total_armed = self.total_armed.saturating_add(1);
        self.next_id
    }

    fn disarm(&mut self, handle: u64) {
        if self.active.remove(&handle).is_some() {
            self.total_disarmed = self.total_disarmed.saturating_add(1);
        }
    }
}

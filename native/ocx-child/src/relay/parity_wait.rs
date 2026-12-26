use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

pub(super) fn stopped(
    (lock, cv): &(Mutex<bool>, Condvar),
    stop_flag: &AtomicBool,
    wait_ms: u64,
) -> bool {
    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    // Cancellation can wake a pending HTTP call before this worker starts waiting.
    // Check the predicate under the lock both on entry and after spurious wakes.
    let (guard, _) = cv
        .wait_timeout_while(guard, Duration::from_millis(wait_ms), |stop| {
            !*stop && !stop_flag.load(Ordering::SeqCst)
        })
        .unwrap_or_else(|e| e.into_inner());
    *guard || stop_flag.load(Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn stop_during_parity_io_skips_the_next_backoff() {
        let state = (Mutex::new(false), Condvar::new());
        let flag = AtomicBool::new(false);
        assert!(!stopped(&state, &flag, 0));

        // Shutdown finished while the worker was in the HTTP request, before it waited.
        flag.store(true, Ordering::SeqCst);
        *state.0.lock().unwrap() = true;
        state.1.notify_all();
        let start = Instant::now();
        assert!(stopped(&state, &flag, 5_000));
        assert!(start.elapsed() < Duration::from_secs(3));
    }
}

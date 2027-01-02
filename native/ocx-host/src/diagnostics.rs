//! Bounded, nonblocking stderr diagnostics.
//!
//! `eprintln!` blocks while stderr is a full, undrained pipe. Callers queue a line
//! here instead; one background thread performs the blocking write. When the
//! queue is full or the thread is unavailable the line is dropped and counted.
//! This keeps producers and lock holders off stderr; it does not by itself bound
//! any wait the caller performs for other reasons.

use std::io::Write;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread;

const DIAGNOSTIC_QUEUE_CAP: usize = 256;

static SENDER: OnceLock<Option<SyncSender<String>>> = OnceLock::new();
static DROPPED: AtomicU64 = AtomicU64::new(0);

fn sender() -> Option<&'static SyncSender<String>> {
    SENDER
        .get_or_init(|| {
            let (tx, rx) = sync_channel::<String>(DIAGNOSTIC_QUEUE_CAP);
            thread::Builder::new()
                .name("ocx-diagnostics".to_owned())
                .spawn(move || {
                    for line in rx {
                        // A closed stderr is ignored rather than panicking the writer.
                        let _ = writeln!(std::io::stderr().lock(), "ocx-host: {line}");
                    }
                })
                .ok()
                .map(|_| tx)
        })
        .as_ref()
}

/// Scrub secrets from a diagnostic line prior to emission.
pub fn sanitize_diagnostic(message: &str) -> String {
    crate::secret::redact_text(message)
}

/// Queue one redacted diagnostic line without waiting on stderr. Returns `false`
/// and counts the line in [`dropped`] when it cannot be queued.
pub fn emit(message: String) -> bool {
    let redacted = sanitize_diagnostic(&message);
    let queued = sender().is_some_and(|tx| tx.try_send(redacted).is_ok());
    if !queued {
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
    queued
}

/// Diagnostics dropped because the queue was full or the writer was unavailable.
pub fn dropped() -> u64 {
    DROPPED.load(Ordering::Relaxed)
}

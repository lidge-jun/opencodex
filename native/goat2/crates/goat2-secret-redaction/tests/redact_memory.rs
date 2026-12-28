//! Peak memory of redacting a large text dense with secrets. The engine collects every candidate
//! span over one snapshot, so the span list is the part that grows with the number of secrets: it
//! must stay small next to the text (#6453 held two 72-byte-per-span lists, 4.1x a 16 MiB seal;
//! goat2-thread-store tests/seal_memory.rs caps sealing at 2.5x). A counting allocator per thread
//! measures the peak above what was live before.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

struct Counting;

thread_local! {
    static LIVE: Cell<isize> = const { Cell::new(0) };
    static PEAK: Cell<isize> = const { Cell::new(0) };
}

fn count(delta: isize) {
    let _ = LIVE.try_with(|live| {
        let now = live.get() + delta;
        live.set(now);
        let _ = PEAK.try_with(|peak| {
            if now > peak.get() {
                peak.set(now)
            }
        });
    });
}

// SAFETY: every call is forwarded to the system allocator unchanged; only sizes are counted.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            count(layout.size() as isize);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        count(-(layout.size() as isize));
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let p = unsafe { System.realloc(ptr, layout, new_size) };
        if !p.is_null() {
            count(new_size as isize - layout.size() as isize);
        }
        p
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Bytes allocated at the peak of `f`, above what was live when it started.
fn peak_during<T>(f: impl FnOnce() -> T) -> (isize, T) {
    let base = LIVE.with(Cell::get);
    PEAK.with(|peak| peak.set(base));
    let out = f();
    (PEAK.with(Cell::get) - base, out)
}

const SIZE: usize = 8 * 1024 * 1024;

/// Peak heap during `redact_text`, as a multiple of the larger of its input and output, with the
/// limit each case must stay under. Measured after the fix / with #6453 as shipped, in the order
/// below: 1.41x / 3.91x, 2.42x / 9.01x, 1.83x / 8.20x, 3.61x / 7.78x and 3.39x / 7.39x.
#[test]
fn dense_secrets_keep_the_span_list_small() {
    // Warm the lazily compiled ruleset so its one-time allocations are not counted.
    let _ = goat2_secret_redaction::redact_text("Bearer abcdefgh12345678");
    for (name, line, limit, secrets) in [
        // One shrinking marker per 44 bytes: the seal_memory text.
        (
            "bearer",
            "build step ok, Bearer abcdefgh12345678 sent\n",
            1.6,
            &["abcdefgh12345678"][..],
        ),
        // One growing marker per 9 bytes: the output outgrows the input.
        ("short assignments", "token=ab\n", 2.7, &["token=ab"]),
        // Two glued keys found in the first pass (one render).
        (
            "adjacent keys",
            "AKIAIOSFODNN7EXAMPLE4111111111111111 x\n",
            2.1,
            &["AKIA", "4111111111111111"],
        ),
        // The card is only exposed once the key before it is replaced: a second render.
        (
            "second render, card",
            "AKIAIOSFODNN7EXAMPL04111111111111111 x\n",
            4.0,
            &["AKIA", "4111111111111111"],
        ),
        // The second key is only exposed once the first is replaced: a second render.
        (
            "second render, key",
            "AKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLE x\n",
            3.8,
            &["AKIA"],
        ),
    ] {
        let text = line.repeat(SIZE / line.len());
        let (peak, out) = peak_during(|| goat2_secret_redaction::redact_text(&text));
        for secret in secrets {
            assert!(!out.contains(secret), "{name}: {secret} kept");
        }
        let ratio = peak as f64 / out.len().max(text.len()) as f64;
        eprintln!(
            "{name}: input {} output {} peak {peak} ({ratio:.2}x the larger text)",
            text.len(),
            out.len()
        );
        assert!(ratio < limit, "{name}: peak {ratio:.2}x, limit {limit}x");
    }
}

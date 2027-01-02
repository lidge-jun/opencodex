//! The Responses WebSocket over a Remote Link.
//!
//! An open release gate lets the Child try an advertised upgrade or recheck a signed refusal.
//! A closed gate answers locally with 503 for a known refusal and 426 otherwise.
//! relay.rs makes this decision before calling here. A tried upgrade requires:
//! no Origin; a valid Codex handshake; the caps (8 open or setting up, 4 setting up) and a 32 MiB
//! reservation from 256 MiB; one relay-auth preflight and the upgrade on one connection, inside one
//! 8 s deadline, proceeding only on that answer's own verified "on"; a complete 101 on that connection.
//! An unsupported required capability refuses the turn with 503. Other setup failures return 426.
//!
//! After the upgrade each socket has two threads: the worker reads Codex and writes Codex's messages to
//! the Home; one spawned thread reads the Home and writes its messages to Codex. Every frame write is one
//! operation under that socket's write lock with an absolute deadline (data 600 s, control 30 s) that a
//! single reaper thread enforces by shutting both sockets down; the per-call write timeout is 300 s of no
//! progress. One idempotent terminal transition closes both legs with a 5 s bound. A stop aborts setups,
//! closes every socket with 1001 (best effort) and shuts everything down within 5 s.

use crate::http_wire::{HttpRequestHead, read_response_head};
use crate::link_ws_frame::close_payload;
use crate::platform::fill_random_bytes;
use crate::relay::{
    CancelSlot, DeadlineStream, RelayCredentials, RequestLimits, open_link_ws_upstream,
    token_request_head, write_all_before,
};
use crate::relay_auth::LINK_RELAY_SESSION_HEADER;
use crate::routes::RelayAuthKind;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use std::collections::HashMap;
use std::io::{BufReader, Cursor, Read};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

mod output;
#[cfg(windows)]
mod windows_io;

const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;

/// Every cap, budget and timeout, in one place (the TypeScript Child's link-websocket-limits.ts).
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub setup: Duration,
    pub open_sockets: usize,
    pub setting_up: usize,
    pub socket_reservation: usize,
    pub memory_budget: usize,
    pub home_message: usize,
    pub local_message: usize,
    pub max_fragments: usize,
    pub close_bound: Duration,
    pub stall: Duration,
    pub data_operation: Duration,
    pub control_operation: Duration,
}

pub const LIMITS: Limits = Limits {
    setup: Duration::from_secs(8),
    open_sockets: 8,
    setting_up: 4,
    socket_reservation: 32 * MIB,
    memory_budget: 256 * MIB,
    home_message: 4 * MIB + 64 * KIB,
    local_message: 8 * MIB,
    max_fragments: 4_096,
    close_bound: Duration::from_secs(5),
    stall: Duration::from_secs(300),
    data_operation: Duration::from_secs(600),
    control_operation: Duration::from_secs(30),
};

const SPAWNED_STACK: usize = 256 * KIB;
/// A stop gives each socket's close at most this long: `stop_owned_daemon` (detach, restart, sync) waits 3 s
/// for the port to close, so the link WebSocket's share of a stop must leave room for the rest of it.
const STOP_CLOSE_BOUND: Duration = Duration::from_secs(1);
const MAX_MESSAGE_HEADER: &str = "x-codex-websocket-max-message-bytes";

mod handshake;
mod pump;
use handshake::header_values;
pub use handshake::{
    codex_handshake_key, forward_upgrade_headers, valid_home_upgrade, websocket_accept,
    write_upgrade_required,
};
use pump::{pump, retire_if_done, terminate, write_101, write_frame};

struct Registry {
    stopping: bool,
    open: usize,
    setting_up: usize,
    reserved: usize,
    next_id: u64,
    sockets: HashMap<u64, Arc<SocketShared>>,
    setups: HashMap<u64, Arc<CancelSlot>>,
}

fn registry() -> &'static (Mutex<Registry>, Condvar) {
    static REGISTRY: OnceLock<(Mutex<Registry>, Condvar)> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        (
            Mutex::new(Registry {
                stopping: false,
                open: 0,
                setting_up: 0,
                reserved: 0,
                next_id: 0,
                sockets: HashMap::new(),
                setups: HashMap::new(),
            }),
            Condvar::new(),
        )
    })
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A setup slot: released on drop unless it became an open socket's lease.
struct SetupSlot {
    id: u64,
    reservation: usize,
    converted: bool,
}

impl Drop for SetupSlot {
    fn drop(&mut self) {
        if self.converted {
            return;
        }
        let (m, cv) = registry();
        let mut r = lock(m);
        r.setting_up -= 1;
        r.reserved -= self.reservation;
        r.setups.remove(&self.id);
        cv.notify_all();
    }
}

/// An open socket's slot and reservation: released when the last owner of its shared part drops it.
struct Lease {
    id: u64,
    reservation: usize,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let (m, cv) = registry();
        let mut r = lock(m);
        r.open -= 1;
        r.reserved -= self.reservation;
        r.sockets.remove(&self.id);
        cv.notify_all();
    }
}

fn admit(l: &Limits) -> Option<(SetupSlot, Arc<CancelSlot>)> {
    let (m, _) = registry();
    let mut r = lock(m);
    if r.stopping || r.open + r.setting_up >= l.open_sockets || r.setting_up >= l.setting_up {
        return None;
    }
    if r.reserved + l.socket_reservation > l.memory_budget {
        return None;
    }
    r.setting_up += 1;
    r.reserved += l.socket_reservation;
    r.next_id += 1;
    let id = r.next_id;
    let cancel = Arc::new(CancelSlot::default());
    r.setups.insert(id, Arc::clone(&cancel));
    Some((
        SetupSlot {
            id,
            reservation: l.socket_reservation,
            converted: false,
        },
        cancel,
    ))
}

struct Reaper {
    inner: Mutex<ReaperInner>,
    cv: Condvar,
}

struct ReaperInner {
    entries: Vec<(u64, Instant, Arc<SocketShared>)>,
    next: u64,
    exit: bool,
    started: bool,
}

static REAPER: OnceLock<Reaper> = OnceLock::new();
static REAPER_THREAD: Mutex<Option<thread::JoinHandle<()>>> = Mutex::new(None);

fn reaper() -> &'static Reaper {
    REAPER.get_or_init(|| Reaper {
        inner: Mutex::new(ReaperInner {
            entries: Vec::new(),
            next: 0,
            exit: false,
            started: false,
        }),
        cv: Condvar::new(),
    })
}

/// Start the reaper thread if it is not running; false when it cannot be created.
fn ensure_reaper() -> bool {
    let r = reaper();
    let mut inner = lock(&r.inner);
    if inner.started {
        return true;
    }
    inner.exit = false;
    let spawned = thread::Builder::new()
        .name("ocx-link-ws-reaper".into())
        .stack_size(SPAWNED_STACK)
        .spawn(reaper_loop);
    match spawned {
        Ok(handle) => {
            inner.started = true;
            *lock(&REAPER_THREAD) = Some(handle);
            true
        }
        Err(_) => false,
    }
}

fn reaper_loop() {
    let r = reaper();
    loop {
        let expired: Vec<Arc<SocketShared>> = {
            let mut inner = lock(&r.inner);
            loop {
                if inner.exit {
                    return;
                }
                let now = Instant::now();
                if inner.entries.iter().any(|(_, at, _)| *at <= now) {
                    break;
                }
                match inner.entries.iter().map(|(_, at, _)| *at).min() {
                    Some(next) => {
                        let (g, _) =
                            r.cv.wait_timeout(inner, next - now)
                                .unwrap_or_else(|e| e.into_inner());
                        inner = g;
                    }
                    None => inner = r.cv.wait(inner).unwrap_or_else(|e| e.into_inner()),
                }
            }
            let now = Instant::now();
            let mut fired = Vec::new();
            inner.entries.retain(|(_, at, s)| {
                if *at <= now {
                    fired.push(Arc::clone(s));
                    false
                } else {
                    true
                }
            });
            fired
        };
        // Outside the list lock: shut down, never taking a write lock.
        for shared in expired {
            shared.cut();
        }
    }
}

fn register_deadline(at: Instant, shared: &Arc<SocketShared>) -> u64 {
    let r = reaper();
    let mut inner = lock(&r.inner);
    inner.next += 1;
    let token = inner.next;
    inner.entries.push((token, at, Arc::clone(shared)));
    r.cv.notify_all();
    token
}

fn clear_deadline(token: u64) {
    let r = reaper();
    let mut inner = lock(&r.inner);
    inner.entries.retain(|(t, _, _)| *t != token);
    r.cv.notify_all();
}

/// Fire every remaining entry at once (serve shutdown).
fn reaper_drain() {
    let r = reaper();
    let fired: Vec<Arc<SocketShared>> = {
        let mut inner = lock(&r.inner);
        let all = inner.entries.drain(..).map(|(_, _, s)| s).collect();
        r.cv.notify_all();
        all
    };
    for shared in fired {
        shared.cut();
    }
}

fn reaper_exit_and_join() {
    {
        let r = reaper();
        let mut inner = lock(&r.inner);
        inner.exit = true;
        inner.started = false;
        r.cv.notify_all();
    }
    if let Some(handle) = lock(&REAPER_THREAD).take() {
        let _ = handle.join();
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lifecycle {
    Registered,
    Started,
    Aborted,
}

struct SockState {
    lifecycle: Lifecycle,
    terminal_started: bool,
    close_io: usize,
    cleanup_done: bool,
    close_token: Option<u64>,
    spawned_done: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Leg {
    Codex,
    Home,
}

/// What the terminal transition writes to one leg.
#[derive(Clone, Debug)]
enum CloseAction {
    /// A close frame with this code (and reason).
    Frame(u16, String),
    /// A close frame without a status code.
    Empty,
    /// No close frame: the connection ends at once.
    Cut,
    /// Nothing at all: the leg is not a WebSocket yet (before the local 101), its owner answers it.
    Leave,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Data,
    Control,
    Close,
}

pub(crate) struct SocketShared {
    codex: TcpStream,
    home: TcpStream,
    /// Whether this socket's own preflight confirmed Persistent.
    persistent: bool,
    closing: AtomicBool,
    /// Set under Codex's write lock once the local 101 is written: no frame reaches Codex before it.
    upgraded: AtomicBool,
    codex_write: Mutex<output::Output>,
    home_write: Mutex<output::Output>,
    state: Mutex<SockState>,
    cv: Condvar,
    limits: Limits,
    _lease: Lease,
}

impl SocketShared {
    /// Shut both connections down. Windows frame I/O retries only on nonblocking sockets.
    fn cut(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let _ = self.codex.shutdown(Shutdown::Both);
        let _ = self.home.shutdown(Shutdown::Both);
    }
}

/// Why an attempt fell back; kept for tests, never logged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fallback {
    Origin,
    Handshake,
    Cap,
    Unavailable,
    Preflight,
    UnsupportedRequired,
    NotAdvertised,
    HomeRefused,
    Stopping,
}

/// Serve one upgrade relay.rs decided to try. `codex_reader` is the worker's reader: bytes it already
/// buffered after Codex's head are read before anything else.
pub(crate) fn serve(
    codex_reader: &mut BufReader<DeadlineStream>,
    codex_writer: &mut TcpStream,
    req: &HttpRequestHead,
    tunnel_port: u16,
    creds: RelayCredentials,
) -> std::io::Result<()> {
    match open(codex_reader, codex_writer, req, tunnel_port, &creds, LIMITS) {
        Ok(()) => Ok(()),
        Err(Fallback::UnsupportedRequired) => crate::relay::write_required_refusal(codex_writer),
        Err(_) if creds.requirement_refused() => crate::relay::write_required_refusal(codex_writer),
        Err(_) => write_upgrade_required(codex_writer),
    }
}

fn open(
    codex_reader: &mut BufReader<DeadlineStream>,
    codex_writer: &mut TcpStream,
    req: &HttpRequestHead,
    tunnel_port: u16,
    creds: &RelayCredentials,
    l: Limits,
) -> Result<(), Fallback> {
    if !header_values(&req.headers, "origin").is_empty() {
        return Err(Fallback::Origin);
    }
    let codex_key = codex_handshake_key(req).ok_or(Fallback::Handshake)?;
    let forwarded = forward_upgrade_headers(&req.headers).ok_or(Fallback::Handshake)?;
    if std::str::from_utf8(creds.raw_token.as_slice()).is_err() {
        return Err(Fallback::Unavailable);
    }
    let (mut slot, cancel) = admit(&l).ok_or(Fallback::Cap)?;
    if !ensure_reaper() {
        return Err(Fallback::Unavailable);
    }
    let deadline = Instant::now() + l.setup;
    let limits_for_setup = RequestLimits {
        deadline: Some(deadline),
        cancel: Some(&cancel),
    };
    let mut upstream = open_link_ws_upstream(tunnel_port, creds, limits_for_setup).map_err(
        |error| match error {
            crate::relay::UpstreamError::UnsupportedRequired => Fallback::UnsupportedRequired,
            _ => Fallback::Preflight,
        },
    )?;
    if !upstream.link_ws_on {
        return Err(Fallback::NotAdvertised);
    }
    let mut key_bytes = [0u8; 16];
    fill_random_bytes(&mut key_bytes).map_err(|_| Fallback::Unavailable)?;
    let home_key = BASE64.encode(key_bytes);
    let before = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{tunnel_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {home_key}\r\n{LINK_RELAY_SESSION_HEADER}: {}\r\n",
        upstream.nonce
    );
    let mut after = String::new();
    for (k, v) in &forwarded {
        after.push_str(&format!("{k}: {v}\r\n"));
    }
    after.push_str("\r\n");
    let token = creds.raw_token.as_slice();
    let head = token_request_head(&before, RelayAuthKind::Bearer, token, &after);
    if creds.requirement_refused() {
        return Err(Fallback::UnsupportedRequired);
    }
    // Each write call gets only the time left before the setup deadline.
    write_all_before(
        &mut upstream.writer,
        head.as_slice(),
        deadline,
        l.setup,
        &Instant::now,
    )
    .map_err(|_| Fallback::Preflight)?;
    drop(head);
    let resp = read_response_head(&mut upstream.reader).map_err(|_| Fallback::HomeRefused)?;
    if !valid_home_upgrade(&resp, &home_key) {
        return Err(Fallback::HomeRefused);
    }
    let home_buffered = upstream.reader.buffer().to_vec();
    let home = upstream.writer;
    // Registration: refused once a stop began; the setup slot becomes this socket's lease.
    let (codex_clone, home_clone) = match (codex_writer.try_clone(), home.try_clone()) {
        (Ok(a), Ok(b)) => (a, b),
        _ => return Err(Fallback::Unavailable),
    };
    // A stop may send Home a close as soon as the socket is registered.
    #[cfg(windows)]
    home_clone
        .set_nonblocking(true)
        .map_err(|_| Fallback::Unavailable)?;
    let shared = {
        let (m, _) = registry();
        let mut r = lock(m);
        if r.stopping {
            let _ = home.shutdown(Shutdown::Both);
            return Err(Fallback::Stopping);
        }
        r.setting_up -= 1;
        r.open += 1;
        r.setups.remove(&slot.id);
        slot.converted = true;
        let shared = Arc::new(SocketShared {
            codex: codex_clone,
            home: home_clone,
            persistent: upstream.persistent,
            closing: AtomicBool::new(false),
            upgraded: AtomicBool::new(false),
            codex_write: Mutex::default(),
            home_write: Mutex::default(),
            state: Mutex::new(SockState {
                lifecycle: Lifecycle::Registered,
                terminal_started: false,
                close_io: 0,
                cleanup_done: false,
                close_token: None,
                spawned_done: false,
            }),
            cv: Condvar::new(),
            limits: l,
            _lease: Lease {
                id: slot.id,
                reservation: slot.reservation,
            },
        });
        r.sockets.insert(slot.id, Arc::clone(&shared));
        shared
    };
    // A panic from here on still unregisters the socket and frees its slot (every normal return calls finish).
    let _unwind = UnwindCleanup(Arc::clone(&shared));
    // Open-socket timeouts: no read timeout, 300 s of no write progress.
    for s in [&shared.codex, &shared.home] {
        let _ = s.set_read_timeout(None);
        let _ = s.set_write_timeout(Some(l.stall));
    }
    // The Home reader thread, created before the local 101; it waits for the start step.
    let home_reader = match home.try_clone() {
        Ok(h) => h,
        Err(_) => {
            terminate(&shared, CloseAction::Leave, CloseAction::Cut);
            finish(&shared, None);
            return Err(Fallback::Unavailable);
        }
    };
    let spawned_shared = Arc::clone(&shared);
    #[cfg(test)]
    let fail_spawn = tests::FAIL_SPAWN.swap(false, Ordering::SeqCst);
    #[cfg(not(test))]
    let fail_spawn = false;
    let spawned = if fail_spawn {
        Err(std::io::Error::other("spawn refused by test"))
    } else {
        thread::Builder::new()
            .name("ocx-link-ws-home".into())
            .stack_size(SPAWNED_STACK)
            .spawn(move || {
                let shared = spawned_shared;
                // Sets spawned_done however this thread ends, so the worker's finish never waits forever.
                let _done = SpawnedDone(Arc::clone(&shared));
                let started = {
                    let mut st = lock(&shared.state);
                    while st.lifecycle == Lifecycle::Registered {
                        st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                    }
                    st.lifecycle == Lifecycle::Started
                };
                if started {
                    pump(
                        &shared,
                        Leg::Home,
                        Cursor::new(home_buffered).chain(home_reader),
                    );
                }
            })
    };
    let handle = match spawned {
        Ok(h) => h,
        Err(_) => {
            terminate(&shared, CloseAction::Leave, CloseAction::Cut);
            finish(&shared, None);
            return Err(Fallback::Unavailable);
        }
    };
    // The local 101, with the message limit Codex reads (x-codex-websocket-max-message-bytes).
    let accept = websocket_accept(&codex_key);
    let reply = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n{MAX_MESSAGE_HEADER}: {}\r\n\r\n",
        l.local_message
    );
    #[cfg(test)]
    let fail_101 = tests::FAIL_101.swap(false, Ordering::SeqCst);
    #[cfg(not(test))]
    let fail_101 = false;
    #[cfg(test)]
    tests::before_101();
    match write_101(&shared, reply.as_bytes(), fail_101) {
        Ok(true) => {}
        Ok(false) => {
            // A stop claimed this socket first: no 101, today's 426 from the caller.
            finish(&shared, Some(handle));
            return Err(Fallback::Stopping);
        }
        Err(_) => {
            terminate(&shared, CloseAction::Cut, CloseAction::Cut);
            finish(&shared, Some(handle));
            return Ok(());
        }
    }
    test_barrier("link-ws-before-start");
    #[cfg(test)]
    tests::before_start();
    // The start step: registry lock, then the socket's state lock.
    let started = {
        let (m, _) = registry();
        let r = lock(m);
        let mut st = lock(&shared.state);
        if !r.stopping && st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Started;
            shared.cv.notify_all();
            true
        } else {
            false
        }
    };
    if !started {
        terminate(
            &shared,
            CloseAction::Frame(1001, "link websocket stopping".into()),
            CloseAction::Frame(1001, String::new()),
        );
        finish(&shared, Some(handle));
        return Ok(());
    }
    // The worker reads Codex; the bytes its reader already buffered come first.
    let _ = codex_reader.get_ref().get_ref().set_read_timeout(None);
    pump(&shared, Leg::Codex, &mut *codex_reader);
    finish(&shared, Some(handle));
    Ok(())
}

/// Runs the worker's cleanup if the worker unwinds after registration (a panic): both connections end, the
/// socket is unregistered, and its slot is freed once the spawned thread, which then reads EOF, has ended.
struct UnwindCleanup(Arc<SocketShared>);

impl Drop for UnwindCleanup {
    fn drop(&mut self) {
        if thread::panicking() {
            finish(&self.0, None);
        }
    }
}

/// The spawned Home reader's exit: on a panic both connections end first; spawned_done is always set.
struct SpawnedDone(Arc<SocketShared>);

impl Drop for SpawnedDone {
    fn drop(&mut self) {
        if thread::panicking() {
            terminate(&self.0, CloseAction::Cut, CloseAction::Cut);
        }
        let mut st = lock(&self.0.state);
        st.spawned_done = true;
        self.0.cv.notify_all();
    }
}

/// The worker's cleanup: the terminal transition (idempotent), wait for the spawned thread (the reaper's
/// close deadline guarantees it ends), join it, then mark cleanup done so the close entry can retire.
fn finish(shared: &Arc<SocketShared>, handle: Option<thread::JoinHandle<()>>) {
    terminate(shared, CloseAction::Cut, CloseAction::Cut);
    if handle.is_some() {
        let mut st = lock(&shared.state);
        while !st.spawned_done {
            st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
    if let Some(h) = handle {
        let _ = h.join();
    }
    {
        let mut st = lock(&shared.state);
        st.cleanup_done = true;
        retire_if_done(&mut st);
    }
    // Unregister: the registry's reference goes, so the lease drops with the last owner (a reaper close
    // entry still running keeps it until it fires).
    let (m, _) = registry();
    lock(m).sockets.remove(&shared._lease.id);
}

#[cfg(feature = "link-ws-test-gate")]
fn test_barrier(name: &str) {
    crate::test_hooks::barrier(name);
}

#[cfg(not(feature = "link-ws-test-gate"))]
fn test_barrier(_name: &str) {}

/// Serve shutdown: abort setups, close every socket (1001, best effort), wait until every slot is free,
/// then stop the reaper. Bounded by the close deadline: the reaper shuts down whatever is still open.
pub fn stop_all() {
    let (sockets, setups) = {
        let (m, _) = registry();
        let mut r = lock(m);
        r.stopping = true;
        (
            r.sockets.values().cloned().collect::<Vec<_>>(),
            r.setups.values().cloned().collect::<Vec<_>>(),
        )
    };
    for setup in &setups {
        setup.cancel();
    }
    // Every close deadline starts before any close frame is attempted, and is at most STOP_CLOSE_BOUND: a
    // peer that does not read cannot hold the stop past detach's wait.
    let mut claimed = Vec::new();
    for shared in &sockets {
        let mut st = lock(&shared.state);
        if st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Aborted;
            shared.cv.notify_all();
        }
        if !st.terminal_started {
            st.terminal_started = true;
            shared.closing.store(true, Ordering::SeqCst);
            st.close_token = Some(register_deadline(
                Instant::now() + shared.limits.close_bound.min(STOP_CLOSE_BOUND),
                shared,
            ));
            st.close_io += 1;
            claimed.push(Arc::clone(shared));
        }
    }
    drop(sockets);
    for shared in &claimed {
        let _ = write_frame(
            shared,
            Leg::Codex,
            8,
            close_payload(Some(1001), "link websocket stopping"),
            Kind::Close,
        );
        let _ = write_frame(
            shared,
            Leg::Home,
            8,
            close_payload(Some(1001), ""),
            Kind::Close,
        );
        let mut st = lock(&shared.state);
        st.close_io -= 1;
        retire_if_done(&mut st);
    }
    drop(claimed);
    // Fire whatever is left so no blocked writer outlives the stop, then wait for every slot.
    let started = lock(&reaper().inner).started;
    if started {
        let (m, cv) = registry();
        let mut r = lock(m);
        loop {
            if r.open == 0 && r.setting_up == 0 {
                break;
            }
            drop(r);
            reaper_drain();
            r = lock(m);
            if r.open == 0 && r.setting_up == 0 {
                break;
            }
            let (g, _) = cv
                .wait_timeout(r, Duration::from_millis(50))
                .unwrap_or_else(|e| e.into_inner());
            r = g;
        }
        drop(r);
        reaper_exit_and_join();
    }
}

#[cfg(test)]
mod tests;

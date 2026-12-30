use super::*;
use crate::link_ws_frame::{FrameEvent, FrameReader, Role, frame_header, mask_in_place};
use std::io::Write;

use crate::http_wire::read_request_head;
use crate::link_ws_advert::ws_state_proof;
use crate::platform::SecretBytes;
use crate::relay_auth::{compute_relay_proof, token_fingerprint_hex};
use std::net::{SocketAddr, TcpListener};
use std::sync::mpsc;

pub(super) mod blocked;
const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

// One lock with the advertisement tests: both update the process-wide advertisement table.
use crate::link_ws_advert::TEST_LOCK as SERIAL;
pub(super) static FAIL_SPAWN: AtomicBool = AtomicBool::new(false);
pub(super) static FAIL_101: AtomicBool = AtomicBool::new(false);
static BEFORE_START: Mutex<Option<fn()>> = Mutex::new(None);
static BEFORE_101: Mutex<Option<fn()>> = Mutex::new(None);
/// Armed by a test: the next claiming terminal caller reports here, then waits for the release.
static CLAIM_GATE: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>> = Mutex::new(None);
/// Armed by a test: the next data write reports here once it holds its leg's write lock and has passed its
/// upgraded and closing checks, just before its bytes are written.
static DATA_LOCKED: Mutex<Option<mpsc::Sender<()>>> = Mutex::new(None);

pub(super) fn before_start() {
    let hook = *lock(&BEFORE_START);
    if let Some(f) = hook {
        f();
    }
}

pub(super) fn before_101() {
    let hook = *lock(&BEFORE_101);
    if let Some(f) = hook {
        f();
    }
}

/// The claim a stop makes on each registered socket (without the reaper drain that follows it in
/// stop_all), run on the worker just before its local 101.
fn stop_claims_before_the_101() {
    let (m, _) = registry();
    lock(m).stopping = true;
    let shared = only_socket();
    terminate(
        &shared,
        CloseAction::Frame(1001, "link websocket stopping".into()),
        CloseAction::Frame(1001, String::new()),
    );
}

#[test]
fn a_stop_claim_before_the_local_101_leaves_it_unwritten_and_codex_gets_no_frame() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_101) = Some(stop_claims_before_the_101);
    let s = session(home_port, test_limits(), "", &[]);
    *lock(&BEFORE_101) = None;
    // No frame precedes the 101: with only the claim, Codex's connection is intact and gets the 426.
    assert_eq!(
        s.status, 426,
        "Codex gets an HTTP answer, never a close frame first"
    );
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Stopping));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    wait_all_released();
    reset_registry();
}

static REAL_STOP: Mutex<Option<thread::JoinHandle<()>>> = Mutex::new(None);

/// The real stop_all, from another thread, once it has claimed this socket (before the worker's 101).
fn real_stop_before_the_101() {
    let shared = only_socket();
    *lock(&REAL_STOP) = Some(thread::spawn(stop_all));
    let mut st = lock(&shared.state);
    while st.lifecycle == Lifecycle::Registered {
        st = shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
    }
}

#[test]
fn a_real_stop_before_the_local_101_gives_codex_the_426_at_best_and_never_a_frame_or_a_hang() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, _homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_101) = Some(real_stop_before_the_101);
    let s = session(home_port, test_limits(), "", &[]);
    *lock(&BEFORE_101) = None;
    // The stop also shuts Codex's connection down, so the 426 is best effort: an HTTP 426 or nothing.
    assert!(
        s.status == 426 || (s.status == 0 && s.response.is_empty()),
        "status {} {}",
        s.status,
        s.response
    );
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Stopping));
    lock(&REAL_STOP).take().unwrap().join().unwrap();
    wait_all_released();
    reset_registry();
}

/// Armed by a test: the reader of this leg panics on its next text message.
pub(super) static PANIC_IN: Mutex<Option<Leg>> = Mutex::new(None);

pub(super) fn maybe_panic(leg: Leg) {
    let armed = {
        let mut slot = lock(&PANIC_IN);
        if *slot == Some(leg) {
            slot.take()
        } else {
            None
        }
    };
    if armed.is_some() {
        panic!("panic injected by a test");
    }
}

#[test]
fn a_panic_in_the_worker_unregisters_the_socket_and_frees_its_slot() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 101);
    let mut home = homes.recv().unwrap();
    *lock(&PANIC_IN) = Some(Leg::Codex);
    s.codex.write_all(&client_frame(1, b"boom")).unwrap();
    assert!(s.worker.join().is_err(), "the worker panicked");
    assert!(
        lock(&registry().0).sockets.is_empty(),
        "the socket was unregistered on unwind"
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    wait_all_released();
}

#[test]
fn a_panic_in_the_home_reader_ends_the_socket_and_the_worker_returns() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 101);
    let mut home = homes.recv().unwrap();
    *lock(&PANIC_IN) = Some(Leg::Home);
    home.stream.write_all(&server_frame(1, b"boom")).unwrap();
    assert!(
        s.worker.join().unwrap().is_ok(),
        "the worker ended instead of waiting for the spawned thread"
    );
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![]
    );
    wait_all_released();
}

pub(super) fn after_claim() {
    let gate = lock(&CLAIM_GATE).take();
    if let Some((reached, release)) = gate {
        let _ = reached.send(());
        let _ = release.recv();
    }
}

pub(super) fn data_locked() {
    #[cfg(windows)]
    blocked::on_data();
    if let Some(tx) = lock(&DATA_LOCKED).take() {
        let _ = tx.send(());
    }
}

/// The one registered socket (tests run one session at a time).
fn only_socket() -> Arc<SocketShared> {
    let (m, _) = registry();
    let r = lock(m);
    assert_eq!(r.sockets.len(), 1);
    r.sockets.values().next().cloned().unwrap()
}

fn reaper_holds(token: u64) -> bool {
    lock(&reaper().inner)
        .entries
        .iter()
        .any(|(t, _, _)| *t == token)
}

const TOKEN: &str = "ocx-link-ws-test-token-0123456789";
const KEY_ID: &str = "ws-key";
const LINK_ID: &str = "lnk_0123456789abcdef";

fn reset_registry() {
    let (m, _) = registry();
    let mut r = lock(m);
    r.stopping = false;
}

fn wait_all_released() {
    let (m, cv) = registry();
    let (r, _) = cv
        .wait_timeout_while(lock(m), blocked::TEST_BOUND, |r| {
            r.open != 0 || r.setting_up != 0
        })
        .unwrap_or_else(|e| e.into_inner());
    assert_eq!((r.open, r.setting_up), (0, 0), "registry leases still held");
}

fn test_limits() -> Limits {
    Limits {
        setup: Duration::from_secs(3),
        close_bound: Duration::from_millis(300),
        ..LIMITS
    }
}

#[derive(Clone, Copy, PartialEq)]
enum HomeMode {
    Advertise,
    Silent,
    Refuse,
    WrongAccept,
    Hold,
}

struct HomeSide {
    stream: TcpStream,
    request: HttpRequestHead,
    leftover: Vec<u8>,
}

/// A mock Home: relay-auth v2 on each connection, then an upgrade on the same connection.
fn mock_home(mode: HomeMode) -> (u16, mpsc::Receiver<HomeSide>) {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(stream) = conn else { return };
            let tx = tx.clone();
            thread::spawn(move || home_connection(stream, mode, tx));
        }
    });
    (port, rx)
}

fn home_connection(stream: TcpStream, mode: HomeMode, tx: mpsc::Sender<HomeSide>) {
    let fp = token_fingerprint_hex(TOKEN);
    let mut writer = stream.try_clone().unwrap();
    let mut reader = BufReader::new(stream);
    let Ok(pre) = read_request_head(&mut reader) else {
        return;
    };
    let param = |name: &str| {
        pre.query
            .split('&')
            .find_map(|kv| kv.strip_prefix(&format!("{name}=")))
            .unwrap_or("")
            .to_owned()
    };
    let nonce = param("nonce");
    if compute_relay_proof(&fp, "caller", KEY_ID, LINK_ID, &nonce).as_deref()
        != Some(param("proof").as_str())
    {
        let _ = writer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let mut answer = format!(
        "HTTP/1.1 204 No Content\r\nx-opencodex-link-proof: {}\r\n",
        compute_relay_proof(&fp, "listener", KEY_ID, LINK_ID, &nonce).unwrap()
    );
    if mode != HomeMode::Silent {
        answer.push_str(&format!(
            "x-opencodex-link-ws-state: on\r\nx-opencodex-link-ws-proof: {}\r\n",
            ws_state_proof(&fp, KEY_ID, LINK_ID, &nonce).unwrap()
        ));
    }
    answer.push_str("\r\n");
    writer.write_all(answer.as_bytes()).unwrap();
    let Ok(up) = read_request_head(&mut reader) else {
        return;
    };
    let key = up
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-key"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    match mode {
        HomeMode::Refuse => {
            let _ = writer.write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n");
            return;
        }
        HomeMode::Hold => {
            let leftover = reader.buffer().to_vec();
            let _ = tx.send(HomeSide {
                stream: writer,
                request: up,
                leftover,
            });
            return;
        }
        _ => {}
    }
    let accept = if mode == HomeMode::WrongAccept {
        websocket_accept("other")
    } else {
        websocket_accept(&key)
    };
    writer.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).unwrap();
    let leftover = reader.buffer().to_vec();
    let _ = tx.send(HomeSide {
        stream: writer,
        request: up,
        leftover,
    });
}

fn creds() -> RelayCredentials {
    RelayCredentials {
        api_key_id: KEY_ID.into(),
        link_id: LINK_ID.into(),
        token_fingerprint: token_fingerprint_hex(TOKEN),
        raw_token: SecretBytes::new(TOKEN.as_bytes().to_vec()),
    }
}

/// Reads frames off a raw socket (either role) until `count` events arrived or the connection ended.
fn read_events(
    stream: &mut TcpStream,
    role: Role,
    leftover: &[u8],
    count: usize,
) -> Vec<FrameEvent> {
    let mut reader = FrameReader::new(role, 16 * MIB, 4096);
    let mut events = Vec::new();
    let _ = reader.push(leftover, &mut events);
    let mut buf = vec![0u8; 64 * KIB];
    while events.len() < count {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if reader.push(&buf[..n], &mut events).is_err() {
                    break;
                }
            }
        }
    }
    events
}

fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mask = [9, 8, 7, 6];
    let mut body = payload.to_vec();
    mask_in_place(&mut body, mask);
    [frame_header(opcode, payload.len(), Some(mask)), body].concat()
}

fn server_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    [frame_header(opcode, payload.len(), None), payload.to_vec()].concat()
}

struct Session {
    codex: TcpStream,
    codex_leftover: Vec<u8>,
    status: u16,
    response: String,
    worker: thread::JoinHandle<Result<(), Fallback>>,
}

/// A Child worker serving one upgrade, and Codex's connection to it. `first` is sent with the head.
fn session(home_port: u16, limits: Limits, extra: &str, first: &[u8]) -> Session {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    let worker = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(DeadlineStream::new(stream, None, Duration::from_secs(1)));
        let req = read_request_head(&mut reader).unwrap();
        let result = open(&mut reader, &mut writer, &req, home_port, &creds(), limits);
        if result.is_err() {
            let _ = write_upgrade_required(&mut writer);
        }
        result
    });
    let mut codex = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
    let head = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {KEY}\r\nAuthorization: Bearer codex-own\r\nthread-id: thread-1\r\n{extra}\r\n"
    );
    codex.write_all(&[head.as_bytes(), first].concat()).unwrap();
    let mut reader = BufReader::new(codex.try_clone().unwrap());
    let Ok(resp) = read_response_head(&mut reader) else {
        // The Child ended the connection without an answer.
        return Session {
            codex,
            codex_leftover: Vec::new(),
            status: 0,
            response: String::new(),
            worker,
        };
    };
    let leftover = reader.buffer().to_vec();
    let response = resp
        .headers
        .iter()
        .map(|(k, v)| format!("{}: {v}", k.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .join("\n");
    Session {
        codex,
        codex_leftover: leftover,
        status: resp.status,
        response,
        worker,
    }
}

mod handshake;
mod shutdown;
mod transfer;

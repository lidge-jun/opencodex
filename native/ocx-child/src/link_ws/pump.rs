#[cfg(test)]
use super::tests;
#[cfg(windows)]
use super::windows_io;
use super::{
    CloseAction, KIB, Kind, Leg, Lifecycle, SockState, SocketShared, clear_deadline, lock,
    register_deadline,
};
use crate::link_ws_frame::{
    FrameEvent, FrameReader, Role, close_payload, control_frame, frame_header, is_wire_close_code,
    mask_in_place,
};
use crate::platform::fill_random_bytes;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Instant;

fn random_mask() -> [u8; 4] {
    let mut m = [0u8; 4];
    if fill_random_bytes(&mut m).is_err() {
        // A mask only has to be unpredictable to intermediaries; fall back to the clock.
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos())
            ^ 0x9e37_79b9;
        m = n.to_le_bytes();
    }
    m
}

/// One bounded frame write: the deadline is registered before the lock.
pub(super) fn write_frame(
    shared: &Arc<SocketShared>,
    leg: Leg,
    opcode: u8,
    mut payload: Vec<u8>,
    kind: Kind,
) -> std::io::Result<()> {
    let bound = if kind == Kind::Data {
        shared.limits.data_operation
    } else {
        shared.limits.control_operation
    };
    let token = register_deadline(Instant::now() + bound, shared);
    let result = (|| {
        let (lock_m, socket) = match leg {
            Leg::Codex => (&shared.codex_write, &shared.codex),
            Leg::Home => (&shared.home_write, &shared.home),
        };
        let mut output = lock(lock_m);
        if leg == Leg::Codex && !shared.upgraded.load(Ordering::SeqCst) {
            // Before the local 101 Codex's connection is still HTTP; its owner answers it.
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "link websocket not upgraded",
            ));
        }
        if shared.closing.load(Ordering::SeqCst) && kind != Kind::Close {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "link websocket closing",
            ));
        }
        // Tests: the writer holds the lock and is past every early exit; its write starts now.
        #[cfg(test)]
        if kind == Kind::Data {
            tests::data_locked();
        }
        #[cfg(windows)]
        let mut stream = windows_io::FrameWriter::new(socket, shared.limits.stall);
        #[cfg(not(windows))]
        let mut stream = socket;
        let mask = (leg == Leg::Home).then(random_mask);
        let result = if opcode >= 8 {
            output.send(&mut stream, &control_frame(opcode, &payload, mask), &[])
        } else {
            if let Some(m) = mask {
                mask_in_place(&mut payload, m);
            }
            output.send(
                &mut stream,
                &frame_header(opcode, payload.len(), mask),
                &payload,
            )
        };
        if output.partial() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        result
    })();
    clear_deadline(token);
    result
}

fn close_bytes(action: &CloseAction) -> Option<Vec<u8>> {
    match action {
        CloseAction::Frame(code, reason) => Some(close_payload(Some(*code), reason)),
        CloseAction::Empty => Some(Vec::new()),
        CloseAction::Cut | CloseAction::Leave => None,
    }
}

/// The local 101: written under Codex's write lock inside a control
/// operation deadline, so a close frame can only follow it. Ok(false) when closing began first (a stop
/// between registration and the 101): nothing is written and the caller answers today's 426.
pub(super) fn write_101(
    shared: &Arc<SocketShared>,
    reply: &[u8],
    fail: bool,
) -> std::io::Result<bool> {
    let token = register_deadline(Instant::now() + shared.limits.control_operation, shared);
    let result = (|| {
        let _guard = lock(&shared.codex_write);
        if shared.closing.load(Ordering::SeqCst) {
            return Ok(false);
        }
        if fail {
            return Err(std::io::Error::other("101 write refused by test"));
        }
        let mut stream = &shared.codex;
        stream.write_all(reply)?;
        stream.flush()?;
        #[cfg(windows)]
        shared.codex.set_nonblocking(true)?;
        shared.upgraded.store(true, Ordering::SeqCst);
        Ok(true)
    })();
    clear_deadline(token);
    result
}

/// The terminal transition. Idempotent; only the first caller writes close frames, and it claims its close
/// I/O and registers the close deadline in the same state-lock section that starts the transition.
pub(super) fn terminate(shared: &Arc<SocketShared>, codex: CloseAction, home: CloseAction) {
    let claimed = {
        let mut st = lock(&shared.state);
        if st.lifecycle == Lifecycle::Registered {
            st.lifecycle = Lifecycle::Aborted;
            shared.cv.notify_all();
        }
        if st.terminal_started {
            false
        } else {
            st.terminal_started = true;
            shared.closing.store(true, Ordering::SeqCst);
            st.close_token = Some(register_deadline(
                Instant::now() + shared.limits.close_bound,
                shared,
            ));
            st.close_io += 1;
            true
        }
    };
    if !claimed {
        return;
    }
    #[cfg(test)]
    tests::after_claim();
    for (leg, action) in [(Leg::Codex, &codex), (Leg::Home, &home)] {
        match close_bytes(action) {
            Some(payload) => {
                let _ = write_frame(shared, leg, 8, payload, Kind::Close);
            }
            None if matches!(action, CloseAction::Leave) => {}
            None => {
                let stream = if leg == Leg::Codex {
                    &shared.codex
                } else {
                    &shared.home
                };
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
    let mut st = lock(&shared.state);
    st.close_io -= 1;
    retire_if_done(&mut st);
}

pub(super) fn retire_if_done(st: &mut SockState) {
    if st.cleanup_done
        && st.close_io == 0
        && let Some(token) = st.close_token.take()
    {
        clear_deadline(token);
    }
}

/// A close code relayed to the other leg: absent, 1005, 1006, 1015 and anything that may not appear on
/// the wire become 1011.
pub(super) fn relay_code(code: Option<u16>) -> u16 {
    code.filter(|c| is_wire_close_code(*c)).unwrap_or(1011)
}

/// Reads one leg and writes its messages to the other leg until either ends.
pub(super) fn pump<R: Read>(shared: &Arc<SocketShared>, from: Leg, mut source: R) {
    let (role, limit, to) = match from {
        Leg::Codex => (Role::FromClient, shared.limits.local_message, Leg::Home),
        Leg::Home => (Role::FromServer, shared.limits.home_message, Leg::Codex),
    };
    let mut reader = FrameReader::new(role, limit, shared.limits.max_fragments);
    let mut buf = vec![0u8; 8 * KIB];
    loop {
        #[cfg(windows)]
        let read = windows_io::read(shared, from, &mut source, &mut buf);
        #[cfg(not(windows))]
        let read = source.read(&mut buf);
        let n = match read {
            Ok(0) | Err(_) => {
                // The leg ended without a close frame.
                match from {
                    // Codex dropped: the Home connection ends without a close frame (the Home's 1006).
                    Leg::Codex => terminate(shared, CloseAction::Cut, CloseAction::Cut),
                    // The Home dropped (a tunnel drop, a killed Home): 1011 to Codex.
                    Leg::Home => terminate(
                        shared,
                        CloseAction::Frame(1011, "home connection ended".into()),
                        CloseAction::Cut,
                    ),
                }
                return;
            }
            Ok(n) => n,
        };
        let mut remaining = &buf[..n];
        loop {
            // Finish each event's write and release its allocation before parsing the next one.
            // Fragmented text retains the reassembly capacity even when its payload is empty.
            let event = match reader.next_event(&mut remaining) {
                Ok(Some(event)) => event,
                Ok(None) => break,
                Err(fault) => {
                    let code = fault.close_code();
                    match from {
                        Leg::Codex => terminate(
                            shared,
                            CloseAction::Frame(code, String::new()),
                            CloseAction::Frame(1011, String::new()),
                        ),
                        Leg::Home => terminate(
                            shared,
                            CloseAction::Frame(1011, "home message refused".into()),
                            CloseAction::Frame(code, String::new()),
                        ),
                    }
                    return;
                }
            };
            match event {
                FrameEvent::Text(text) => {
                    #[cfg(test)]
                    tests::maybe_panic(from);
                    // The text is a whole message, so no part of a refused turn reaches the Home.
                    if from == Leg::Codex
                        && !shared.persistent
                        && crate::relay::persistent::reject_ws(&text)
                    {
                        terminate(
                            shared,
                            CloseAction::Frame(1008, "provider_persistent_stopped".into()),
                            CloseAction::Frame(1008, String::new()),
                        );
                        return;
                    }
                    if write_frame(shared, to, 1, text.into_bytes(), Kind::Data).is_err() {
                        terminate(
                            shared,
                            CloseAction::Frame(1011, String::new()),
                            CloseAction::Frame(1001, String::new()),
                        );
                        return;
                    }
                }
                FrameEvent::Binary(_) => {
                    let reason = "binary messages are not relayed".to_owned();
                    terminate(
                        shared,
                        CloseAction::Frame(1003, reason),
                        CloseAction::Frame(1003, String::new()),
                    );
                    return;
                }
                FrameEvent::Ping(payload) => {
                    if write_frame(shared, from, 10, payload, Kind::Control).is_err() {
                        terminate(shared, CloseAction::Cut, CloseAction::Cut);
                        return;
                    }
                }
                FrameEvent::Pong(_) => {}
                FrameEvent::Close(code, reason) => {
                    match from {
                        // Codex closed: echo it to Codex and relay it to the Home (no status: an empty close).
                        Leg::Codex => {
                            let echo = match code {
                                Some(c) => CloseAction::Frame(c, String::new()),
                                None => CloseAction::Empty,
                            };
                            let to_home = match code {
                                Some(c) => CloseAction::Frame(relay_code(Some(c)), reason),
                                None => CloseAction::Empty,
                            };
                            terminate(shared, echo, to_home);
                        }
                        // The Home closed: echo it to the Home and relay it to Codex.
                        Leg::Home => {
                            let echo = match code {
                                Some(c) => CloseAction::Frame(c, String::new()),
                                None => CloseAction::Empty,
                            };
                            terminate(shared, CloseAction::Frame(relay_code(code), reason), echo);
                        }
                    }
                    return;
                }
            }
        }
    }
}

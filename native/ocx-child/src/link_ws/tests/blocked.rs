use super::*;

// Keep mock I/O outside the relay's much shorter deadlines. A pending
// synchronous send on Windows can outlive shutdown, even on loopback.
pub(super) const TEST_BOUND: Duration = Duration::from_secs(10);

pub(super) fn flood(
    peer: &TcpStream,
    frame: impl FnOnce() -> Vec<u8> + Send + 'static,
) -> thread::JoinHandle<()> {
    let mut socket = peer.try_clone().unwrap();
    socket.set_write_timeout(Some(TEST_BOUND)).unwrap();
    thread::spawn(move || {
        let bytes = frame();
        for _ in 0..64 {
            if socket.write_all(&bytes).is_err() {
                break;
            }
        }
    })
}

fn finished<T>(handle: &thread::JoinHandle<T>, bound: Duration) -> bool {
    let until = Instant::now() + bound;
    while !handle.is_finished() {
        if Instant::now() >= until {
            return false;
        }
        thread::sleep(Duration::from_millis(5));
    }
    true
}

pub(super) fn finish_flood(s: Session, home: HomeSide, sender: thread::JoinHandle<()>) {
    // Record the worker's own result before test cleanup can make it pass.
    let ended = finished(&s.worker, TEST_BOUND);
    let _ = home.stream.shutdown(Shutdown::Both);
    let _ = s.codex.shutdown(Shutdown::Both);
    let sent = finished(&sender, TEST_BOUND);
    assert!(ended, "relay worker did not stop before peer cleanup");
    assert!(s.worker.join().unwrap().is_ok());
    assert!(sent, "mock sender stalled after shutdown");
    sender.join().unwrap();
}

// A loopback provider can accept all the test bytes without sustaining
// backpressure. Arm only the next data frame in this serialized case.
#[cfg(windows)]
static NEXT_FRAME: Mutex<Option<mpsc::Sender<()>>> = Mutex::new(None);

pub(super) fn stall_next(tx: mpsc::Sender<()>) {
    #[cfg(windows)]
    {
        *lock(&NEXT_FRAME) = Some(tx);
    }
    #[cfg(not(windows))]
    {
        *lock(&DATA_LOCKED) = Some(tx);
    }
}

#[cfg(windows)]
pub(super) fn on_data() {
    if let Some(tx) = lock(&NEXT_FRAME).take() {
        arm(tx);
    }
}

// Hold only the armed writer in the real retry loop. The close tests have
// no inbound data: shutdown releases the gate for a real send on the cut
// socket. The resume test sends a byte and must then see write readiness.
#[cfg(windows)]
#[derive(Clone, Copy)]
pub(in crate::link_ws) enum WaitFor {
    Peer,
    Writable,
}

#[cfg(windows)]
enum SendWatch {
    Filling(mpsc::Sender<()>, mpsc::Receiver<()>),
    Retrying,
}

#[cfg(windows)]
thread_local! {
    static SEND_WATCH: std::cell::Cell<Option<SendWatch>> = const { std::cell::Cell::new(None) };
    static GATE: std::cell::Cell<Option<WaitFor>> = const { std::cell::Cell::new(None) };
    static STARTED: std::cell::Cell<Option<mpsc::Sender<()>>> = const { std::cell::Cell::new(None) };
}

// Called only after a real send. Pause its first WouldBlock until the
// test cuts this socket, then require the retry itself to see WSAESHUTDOWN.
#[cfg(windows)]
pub(in crate::link_ws) fn observe_send(sent: &std::io::Result<usize>) {
    let Some(watch) = SEND_WATCH.take() else {
        return;
    };
    if let SendWatch::Filling(tx, resume) = watch {
        if sent
            .as_ref()
            .is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock)
        {
            tx.send(()).unwrap();
            resume.recv_timeout(Duration::from_secs(5)).unwrap();
            SEND_WATCH.set(Some(SendWatch::Retrying));
        } else {
            SEND_WATCH.set(Some(SendWatch::Filling(tx, resume)));
        }
    } else {
        assert_eq!(sent.as_ref().unwrap_err().raw_os_error(), Some(10058));
    }
}

#[cfg(windows)]
#[test]
fn shutdown_interrupts_a_real_would_block_on_the_same_socket() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let _unread_peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (socket, _) = listener.accept().unwrap();
    socket.set_nonblocking(true).unwrap();
    let cut = socket.try_clone().unwrap();
    let (tx, blocked) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    let writer = thread::spawn(move || {
        SEND_WATCH.set(Some(SendWatch::Filling(tx, resume)));
        let mut sink = windows_io::FrameWriter::new(&socket, TEST_BOUND);
        let chunk = vec![b'w'; 64 * KIB];
        for _ in 0..1024 {
            if let Err(e) = sink.write_all(&chunk) {
                assert!(SEND_WATCH.take().is_none(), "missing send retry: {e}");
                return e;
            }
        }
        panic!("no WouldBlock after 64 MiB");
    });
    let observed = blocked.recv_timeout(Duration::from_secs(5));
    cut.shutdown(Shutdown::Both).unwrap();
    if observed.is_ok() {
        release.send(()).unwrap();
    }
    drop(release);
    assert!(finished(&writer, Duration::from_secs(2)), "writer stuck");
    let error = writer.join().unwrap();
    observed.expect("no real WouldBlock before shutdown");
    assert_eq!(error.raw_os_error(), Some(10058));
}

#[cfg(windows)]
fn arm(tx: mpsc::Sender<()>) {
    GATE.set(Some(WaitFor::Peer));
    STARTED.set(Some(tx));
}

#[cfg(windows)]
pub(in crate::link_ws) fn polled(writable: bool) {
    if let Some(tx) = STARTED.take() {
        tx.send(()).unwrap();
    }
    if writable && matches!(GATE.get(), Some(WaitFor::Writable)) {
        GATE.set(None);
    }
}

#[cfg(windows)]
pub(in crate::link_ws) fn gate(mut socket: &TcpStream, start: Instant) -> Option<WaitFor> {
    let state = GATE.get()?;
    assert!(start.elapsed() < Duration::from_secs(5), "write gate stuck");
    if matches!(state, WaitFor::Peer) {
        match socket.read(&mut [0]) {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Ok(0) => GATE.set(None),
            // WSAESHUTDOWN after the reaper cuts both directions.
            Err(e) if e.raw_os_error() == Some(10058) => GATE.set(None),
            Err(e) => panic!("write gate read failed: {e}"),
            Ok(_) => GATE.set(Some(WaitFor::Writable)),
        }
    }
    GATE.get()
}

/// Start both close tests with a data frame holding the local write lock.
pub(super) fn writer(shared: &Arc<SocketShared>) -> thread::JoinHandle<std::io::Result<()>> {
    let (tx, locked) = mpsc::channel();
    #[cfg(not(windows))]
    {
        *lock(&DATA_LOCKED) = Some(tx);
    }
    let shared = Arc::clone(shared);
    let writer = thread::spawn(move || {
        #[cfg(windows)]
        arm(tx);
        let len = if cfg!(windows) { KIB } else { 64 * MIB };
        let result = write_frame(&shared, Leg::Codex, 1, vec![b'w'; len], Kind::Data);
        #[cfg(windows)]
        assert!(GATE.get().is_none(), "writer exited before shutdown");
        result
    });
    locked
        .recv_timeout(Duration::from_secs(5))
        .expect("data writer did not block");
    writer
}

#[cfg(windows)]
#[test]
fn write_stall_times_out_without_a_reaper_or_peer_cleanup() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let _peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (socket, _) = listener.accept().unwrap();
    socket.set_nonblocking(true).unwrap();
    let (tx, polled) = mpsc::channel();
    arm(tx);
    let stall = Duration::from_millis(200);
    let mut sink = windows_io::FrameWriter::new(&socket, stall);
    let start = Instant::now();
    let error = sink.write_all(b"x").unwrap_err();
    polled.try_recv().expect("no readiness poll");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert!(start.elapsed() >= stall);
    assert!(matches!(GATE.take(), Some(WaitFor::Peer)));
}

#[cfg(windows)]
#[test]
fn ordinary_writes_bound_each_send_and_deliver_the_entire_payload() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    peer.set_read_timeout(Some(TEST_BOUND)).unwrap();
    let (socket, _) = listener.accept().unwrap();
    socket.set_nonblocking(true).unwrap();
    let mut sink = windows_io::FrameWriter::new(&socket, TEST_BOUND);
    let mut message = vec![b'x'; 64 * KIB + 17];
    message[64 * KIB..].fill(b'y');
    let sent = sink.write(&message).unwrap();
    assert!((1..=64 * KIB).contains(&sent));
    let mut received = vec![0; message.len()];
    peer.read_exact(&mut received[..sent]).unwrap();
    sink.write_all(&message[sent..]).unwrap();
    peer.read_exact(&mut received[sent..]).unwrap();
    assert!(received == message);
}

#[cfg(windows)]
#[test]
fn a_reader_can_resume_after_backpressure_without_losing_data() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let (socket, _) = listener.accept().unwrap();
    peer.set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    socket.set_nonblocking(true).unwrap();
    let (tx, blocked) = mpsc::channel();
    let writer = thread::spawn(move || {
        arm(tx);
        let mut sink = windows_io::FrameWriter::new(&socket, Duration::from_secs(5));
        sink.write_all(&[1; KIB]).unwrap();
        sink.write_all(&[2; KIB]).unwrap();
    });
    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
    // Longer than a poll slice, well inside the no-progress deadline.
    thread::sleep(Duration::from_millis(220));
    peer.write_all(&[1]).unwrap();
    for value in [1, 2] {
        let mut got = [0; KIB];
        peer.read_exact(&mut got).unwrap();
        assert!(got == [value; KIB], "unexpected bytes in chunk {value}");
    }
    writer.join().unwrap();
    assert_eq!(peer.read(&mut [0]).unwrap(), 0);
}

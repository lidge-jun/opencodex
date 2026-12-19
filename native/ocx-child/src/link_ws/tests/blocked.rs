use super::*;

// Tie the observation to the writer under test, not a different socket or a
// close frame. A large single send can finish immediately on Windows.
#[cfg(windows)]
thread_local! {
    static WAITING: std::cell::Cell<Option<mpsc::Sender<()>>> = const { std::cell::Cell::new(None) };
}

#[cfg(windows)]
pub(in crate::link_ws) fn backpressure() {
    if let Some(tx) = WAITING.take() {
        let _ = tx.send(());
    }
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
        WAITING.set(Some(tx));
        write_frame(&shared, Leg::Codex, 1, vec![b'w'; 64 * MIB], Kind::Data)
    });
    locked
        .recv_timeout(Duration::from_secs(5))
        .expect("data writer did not block");
    writer
}

#[cfg(windows)]
#[test]
fn a_reader_can_resume_after_backpressure_without_losing_data() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let (socket, _) = listener.accept().unwrap();
    socket.set_nonblocking(true).unwrap();
    let (tx, blocked) = mpsc::channel();
    let writer = thread::spawn(move || {
        WAITING.set(Some(tx));
        let mut sink = windows_io::FrameWriter::new(&socket, Duration::from_secs(5));
        let mut chunk = vec![0; 64 * KIB];
        for i in 0..1024 {
            chunk.fill(i as u8);
            sink.write_all(&chunk).unwrap();
        }
    });
    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
    // Longer than a poll slice, well inside the no-progress deadline.
    thread::sleep(Duration::from_millis(220));
    let mut got = vec![0; 64 * KIB];
    let mut expected = vec![0; got.len()];
    for i in 0..1024 {
        expected.fill(i as u8);
        peer.read_exact(&mut got).unwrap();
        assert!(got == expected, "unexpected bytes in chunk {i}");
    }
    writer.join().unwrap();
    assert_eq!(peer.read(&mut [0]).unwrap(), 0);
}

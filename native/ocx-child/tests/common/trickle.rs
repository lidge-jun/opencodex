//! Exercise the control pool through the foreground relay's loopback listener.
use std::io::ErrorKind::{BrokenPipe, ConnectionReset, TimedOut, WouldBlock};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

const PER_READ: Duration = Duration::from_secs(1);

/// A read timeout alone must not explain the cutoff. Keep sending one byte
/// every 300 ms until the relay answers, then drain through EOF or reset.
fn trickle(mut sock: TcpStream, first: Instant, deadline: Instant) -> Option<Instant> {
    let mut head = b"ET /healthz HTTP/1.1\r\nx-slow: "
        .iter()
        .copied()
        .chain(std::iter::repeat(b'a'));
    let mut last = first;
    let mut response = Vec::new();
    let mut writing = true;
    let mut buf = [0; 256];
    while Instant::now() < deadline {
        match sock.read(&mut buf).map_err(|e| e.kind()) {
            Ok(0) | Err(ConnectionReset) => {
                return (last - first > PER_READ && response.starts_with(b"HTTP/1.1 400 "))
                    .then(Instant::now);
            }
            Ok(n) => {
                if response.is_empty() {
                    assert!(
                        last.elapsed() < PER_READ,
                        "relay could have timed out between bytes"
                    );
                }
                writing = false;
                response.extend_from_slice(&buf[..n]);
            }
            Err(WouldBlock | TimedOut) if writing => {
                let byte = [head.next().unwrap()];
                match sock.write_all(&byte).map_err(|e| e.kind()) {
                    Ok(()) => {
                        let now = Instant::now();
                        assert!(now - last < PER_READ, "trickle missed the per-read timeout");
                        last = now;
                    }
                    // A close can race the write. Still require the relay's answer.
                    Err(BrokenPipe | ConnectionReset) => writing = false,
                    Err(e) => panic!("trickle write failed: {e}"),
                }
            }
            Err(WouldBlock | TimedOut) => {}
            Err(e) => panic!("trickle read failed: {e}"),
        }
    }
    None
}

pub fn count_cutoffs(addr: SocketAddr) -> usize {
    let deadline = Instant::now() + Duration::from_millis(4_500);
    let remaining = || deadline.saturating_duration_since(Instant::now());
    std::thread::scope(|scope| {
        let mut senders = Vec::new();
        for _ in 0..256 {
            let mut sock = TcpStream::connect_timeout(&addr, remaining()).unwrap();
            sock.set_read_timeout(Some(Duration::from_millis(300)))
                .unwrap();
            sock.write_all(b"G").unwrap();
            let first = Instant::now();
            senders.push(scope.spawn(move || trickle(sock, first, deadline)));
        }
        // Only a full control pool drops a silent 257th connection unanswered.
        // An admitted control reader would send 400 after its per-read timeout.
        let filled = Instant::now();
        let mut overflow = TcpStream::connect_timeout(&addr, remaining()).unwrap();
        overflow
            .set_read_timeout(Some(remaining().min(PER_READ)))
            .unwrap();
        assert_eq!(overflow.read(&mut [0]).unwrap(), 0, "control pool not full");

        senders
            .into_iter()
            .map(|sender| sender.join().unwrap())
            .filter(|cut| cut.is_some_and(|at| filled <= at && at <= deadline))
            .count()
    })
}

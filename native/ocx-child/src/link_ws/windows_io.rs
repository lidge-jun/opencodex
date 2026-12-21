//! A synchronous Winsock send can still be pending after shutdown returns.
//! Keep the sockets nonblocking after the HTTP upgrade so the reaper can
//! interrupt a frame even when the peer never makes room for another byte.

#[cfg(test)]
use super::tests::blocked;
use super::{Leg, SocketShared};
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::windows::io::AsRawSocket;
use std::time::{Duration, Instant};

// WSAPOLLFD and readiness flags from winsock2.h.
#[repr(C)]
struct PollFd {
    fd: usize,
    events: i16,
    revents: i16,
}

const POLLRDNORM: i16 = 0x0100;
const POLLWRNORM: i16 = 0x0010;

#[link(name = "ws2_32")]
unsafe extern "system" {
    fn WSAPoll(fds: *mut PollFd, count: u32, timeout: i32) -> i32;
    fn WSAGetLastError() -> i32;
}

fn wait(socket: &TcpStream, events: i16, left: Duration) -> io::Result<()> {
    let mut fd = PollFd {
        fd: socket.as_raw_socket() as usize,
        events,
        revents: 0,
    };
    // Recheck after a short interval even if local shutdown doesn't signal
    // readiness. An idle connection may span any number of intervals.
    let millis = left.as_millis().clamp(1, 100) as i32;
    // SAFETY: one initialized descriptor for the borrowed socket. WSAPoll
    // only accesses it during this call and returns before the borrow ends.
    if unsafe { WSAPoll(&mut fd, 1, millis) } < 0 {
        // SAFETY: WSAGetLastError takes no arguments and reads this thread's error.
        return Err(io::Error::from_raw_os_error(unsafe { WSAGetLastError() }));
    }
    #[cfg(test)]
    blocked::polled(fd.revents & POLLWRNORM != 0);
    Ok(())
}

pub(super) fn read(
    shared: &SocketShared,
    from: Leg,
    source: &mut impl Read,
    buf: &mut [u8],
) -> io::Result<usize> {
    let socket = match from {
        Leg::Codex => &shared.codex,
        Leg::Home => &shared.home,
    };
    loop {
        // Consume bytes buffered during the upgrade before waiting on the socket.
        match source.read(buf) {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                wait(socket, POLLRDNORM, Duration::MAX)?;
            }
            result => return result,
        }
    }
}

pub(super) struct FrameWriter<'a> {
    socket: &'a TcpStream,
    stall: Duration,
}

impl<'a> FrameWriter<'a> {
    pub(super) fn new(socket: &'a TcpStream, stall: Duration) -> Self {
        Self { socket, stall }
    }
}

impl Write for FrameWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        // Limit individual sends. Winsock may accept even a very large
        // single write into its local queue before reporting backpressure.
        let chunk = &buf[..buf.len().min(64 * 1024)];
        let start = Instant::now();
        loop {
            #[cfg(test)]
            let (result, events) = match blocked::gate(self.socket, start) {
                Some(blocked::WaitFor::Peer) => (Err(io::ErrorKind::WouldBlock.into()), POLLRDNORM),
                Some(blocked::WaitFor::Writable) => {
                    (Err(io::ErrorKind::WouldBlock.into()), POLLWRNORM)
                }
                None => {
                    let sent = self.socket.write(chunk);
                    blocked::observe_send(&sent);
                    (sent, POLLWRNORM)
                }
            };
            #[cfg(not(test))]
            let (result, events) = (self.socket.write(chunk), POLLWRNORM);
            match result {
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    let left = self.stall.saturating_sub(start.elapsed());
                    if left.is_zero() {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    wait(self.socket, events, left)?;
                    if start.elapsed() >= self.stall {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                }
                result => return result,
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

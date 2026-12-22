//! One frame boundary per WebSocket leg, protected by that leg's write lock.
use std::io::{self, Write};

#[derive(Default)]
pub(super) struct Output {
    partial: bool,
}

impl Output {
    /// After the first byte, any error makes this leg unusable. Even a close
    /// frame would be interpreted as the missing tail of the interrupted frame.
    pub(super) fn send(
        &mut self,
        stream: &mut impl Write,
        mut header: &[u8],
        payload: &[u8],
    ) -> io::Result<()> {
        if self.partial {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        // Both the control-frame and data-frame encoders return nonempty headers.
        debug_assert!(!header.is_empty());
        loop {
            match stream.write(header) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    self.partial = true;
                    header = &header[n..];
                    break;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        stream.write_all(header)?;
        stream.write_all(payload)?;
        stream.flush()?;
        self.partial = false;
        Ok(())
    }

    pub(super) fn partial(&self) -> bool {
        self.partial
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The receiver can resume after the first error. Detect any trailing bytes.
    struct Limited {
        bytes: Vec<u8>,
        remaining: usize,
    }

    impl Write for Limited {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.remaining == 0 {
                return Err(io::ErrorKind::TimedOut.into());
            }
            let count = bytes.len().min(self.remaining);
            self.bytes.extend_from_slice(&bytes[..count]);
            self.remaining -= count;
            Ok(count)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn an_incomplete_frame_prevents_later_bytes_on_only_that_leg() {
        for limit in [1, 2, 4] {
            let mut output = Output::default();
            let mut peer = Limited {
                bytes: vec![],
                remaining: limit,
            };
            let err = output.send(&mut peer, &[0x81, 3], b"abc").unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::TimedOut);
            assert!(output.partial());
            peer.remaining = 100;
            let err = output.send(&mut peer, &[0x88, 0], &[]).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
            assert_eq!(peer.bytes, &b"\x81\x03abc"[..limit]);
            let mut other = vec![];
            Output::default().send(&mut other, &[0x88, 0], &[]).unwrap();
            assert_eq!(other, [0x88, 0]);
        }
    }

    #[test]
    fn a_failure_before_byte_one_still_allows_a_close() {
        let mut output = Output::default();
        let mut peer = Limited {
            bytes: vec![],
            remaining: 3,
        };
        output.send(&mut peer, &[0x81, 1], b"a").unwrap();
        assert!(output.send(&mut peer, &[0x81, 1], b"b").is_err());
        assert!(!output.partial());
        peer.remaining = 2;
        output.send(&mut peer, &[0x88, 0], &[]).unwrap();
        assert_eq!(peer.bytes, b"\x81\x01a\x88\x00");
    }
}

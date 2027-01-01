//! Test driver only. Differential streaming SSE probe for `compare-stream.ts`.
//!
//! Input protocol (1 case per line on stdin):
//!   <mode:F|H>\t<include_comments:0|1>\t<max_event_bytes:usize>\t<chunks_spec>
//! where <chunks_spec> is comma-separated chunks; each chunk is either lowercase hex
//! bytes (empty string = empty chunk) or `R:<2-hex-byte>:<count>` for large repeats.
//!
//! Output protocol (1 line per case on stdout):
//!   OK\t<count>(\t<record>)*
//!   ERR\tEVENT_TOO_LARGE
//!   ERR\tLINE_TOO_LARGE

use std::io::{self, BufRead, Write};

use ocx_protocol::{SseDecodeError, SseDecoder, SseDecoderOptions, SseRecord};

const REPEAT_SLICE_LEN: usize = 64 * 1024;

fn decode_hex(hex: &str) -> io::Result<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "odd hex length"));
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let s = std::str::from_utf8(pair)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-utf8 hex"))?;
        let val = u8::from_str_radix(s, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad hex byte"))?;
        out.push(val);
    }
    Ok(out)
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn feed_chunk_spec(
    decoder: &mut SseDecoder,
    spec: &str,
    records: &mut Vec<SseRecord>,
) -> io::Result<Result<(), SseDecodeError>> {
    if let Some(rest) = spec.strip_prefix("R:") {
        let (byte_hex, count_str) = rest
            .split_once(':')
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad repeat spec"))?;
        let byte = u8::from_str_radix(byte_hex, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad repeat byte"))?;
        let mut remaining: usize = count_str
            .parse()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad repeat count"))?;
        let buf = vec![byte; remaining.min(REPEAT_SLICE_LEN)];
        while remaining > 0 {
            let step = remaining.min(buf.len());
            if let Err(err) = decoder.feed_into(&buf[..step], records) {
                return Ok(Err(err));
            }
            remaining -= step;
        }
        return Ok(Ok(()));
    }
    let chunk = decode_hex(spec)?;
    Ok(decoder.feed_into(&chunk, records))
}

fn format_record(record: &SseRecord, hash_mode: bool) -> String {
    match record {
        SseRecord::Comment(comment) => {
            if hash_mode {
                format!("C#{}:{:016x}", comment.len(), fnv1a_64(comment.as_bytes()))
            } else {
                format!("C:{}", encode_hex(comment.as_bytes()))
            }
        }
        SseRecord::Event(ev) => {
            let (has_ev, ev_enc) = match &ev.event {
                Some(name) => ("1", encode_hex(name.as_bytes())),
                None => ("0", String::new()),
            };
            if hash_mode {
                format!(
                    "E#{}:{}:{}:{:016x}",
                    has_ev,
                    ev_enc,
                    ev.data.len(),
                    fnv1a_64(ev.data.as_bytes())
                )
            } else {
                format!("E:{}:{}:{}", has_ev, ev_enc, encode_hex(ev.data.as_bytes()))
            }
        }
    }
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let line = line?;
        let mut parts = line.splitn(4, '\t');
        let mode = parts
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing mode"))?;
        let comments = parts
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing comments"))?;
        let max_bytes: usize = parts
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing max_bytes"))?
            .parse()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid max_bytes"))?;
        let chunks_spec = parts
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing chunks"))?;

        let hash_mode = match mode {
            "F" => false,
            "H" => true,
            _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "unknown mode")),
        };
        let include_comments = match comments {
            "0" => false,
            "1" => true,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "bad comments flag",
                ));
            }
        };

        let mut decoder = SseDecoder::with_options(SseDecoderOptions {
            include_comments,
            max_event_bytes: max_bytes,
        });
        let mut records = Vec::new();
        let mut outcome: Result<(), SseDecodeError> = Ok(());

        if !chunks_spec.is_empty() {
            for chunk_spec in chunks_spec.split(',') {
                match feed_chunk_spec(&mut decoder, chunk_spec, &mut records)? {
                    Ok(()) => {}
                    Err(err) => {
                        outcome = Err(err);
                        break;
                    }
                }
            }
        }
        if outcome.is_ok() {
            outcome = decoder.finish_into(&mut records);
        }

        match outcome {
            Ok(()) => {
                write!(out, "OK\t{}", records.len())?;
                for rec in &records {
                    write!(out, "\t{}", format_record(rec, hash_mode))?;
                }
                writeln!(out)?;
            }
            Err(SseDecodeError::EventTooLarge { .. }) => writeln!(out, "ERR\tEVENT_TOO_LARGE")?,
            Err(SseDecodeError::LineTooLarge { .. }) => writeln!(out, "ERR\tLINE_TOO_LARGE")?,
        }
    }
    out.flush()
}

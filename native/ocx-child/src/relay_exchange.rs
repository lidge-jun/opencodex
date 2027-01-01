//! One data request to the Home up to its response head, and what the caller is told when no usable
//! answer comes back.
//!
//! The line is whether the Home can have the request. Until its head is complete on the socket the
//! Home has nothing to run, so `503 home_unreachable` with `Retry-After` is true and a retry is
//! safe. After that the Home may be running the turn, and a retry (the caller's own, or the
//! device-local fallback, which keys on `home_unreachable`) would run it twice. Those failures
//! answer the replay refusal of `src/client/link-relay.ts` (`linkReplayRefusal`) instead. It is a
//! 429 because Codex resends 5xx and never 429, and it carries `x-should-retry: false` because the
//! OpenAI and Anthropic SDKs resend a 429 without it.

use std::io::{self, BufRead, Write};

use crate::http_wire::{FramingError, HttpResponseHead, read_response_head, write_json_response};

pub(crate) const REQUEST_ID_HEADER: &str = "x-opencodex-link-request-id";

/// The Home can have the request and no answer came back (`UPSTREAM_RESET_REPLAY_REFUSED_CODE`).
const RESET_REPLAY_REFUSED: &str = "upstream_reset_replay_refused";
/// The Home answered and the relay cannot carry the answer (`UPSTREAM_RESPONSE_REFUSED_CODE`).
const RESPONSE_REFUSED: &str = "upstream_response_refused";

/// Interim (1xx) heads skipped before the final one. A Home sends one at most.
const MAX_INTERIM_HEADS: usize = 8;

/// Why a data request got no response head.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ExchangeFailure {
    /// The request head is incomplete on the wire, so the Home cannot run the request.
    NotSent,
    /// The Home can have the request, and no answer came back.
    Lost,
    /// The Home answered with a head over the relay's limit.
    HeadTooLarge,
}

/// Send one data request and read the head of its final answer.
///
/// A Home that turns a request away (draining, busy) may answer and close before it reads the body,
/// so a cut upload still looks for that answer. `upload_cut` runs first, to shorten the wait for it.
pub(crate) fn exchange_heads<W: Write, R: BufRead>(
    upstream: &mut W,
    answer: &mut R,
    head: &[u8],
    body: &[u8],
    upload_cut: impl FnOnce(),
) -> Result<HttpResponseHead, ExchangeFailure> {
    // `write_all` fails only with bytes left over, and the head's last bytes are the blank line that
    // completes it. A timed-out write is the exception: Windows may have accepted what it reports as
    // unsent.
    upstream.write_all(head).map_err(|e| match e.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => ExchangeFailure::Lost,
        _ => ExchangeFailure::NotSent,
    })?;
    if upstream
        .write_all(body)
        .and_then(|()| upstream.flush())
        .is_err()
    {
        upload_cut();
    }
    for _ in 0..=MAX_INTERIM_HEADS {
        match read_response_head(answer) {
            // The relay never asks for an upgrade, so there is nothing behind one to relay.
            Ok(upgrade) if upgrade.status == 101 => break,
            // The caller would read an interim head as the end of the exchange and send again.
            Ok(interim) if (100..200).contains(&interim.status) => {}
            Ok(response) => return Ok(response),
            Err(FramingError::HeadersTooLarge) => return Err(ExchangeFailure::HeadTooLarge),
            Err(_) => break,
        }
    }
    Err(ExchangeFailure::Lost)
}

/// GET and HEAD carry no turn, so repeating one is always safe.
fn carries_turn(method: &str) -> bool {
    method != "GET" && method != "HEAD"
}

/// The request never reached the Home: the caller may retry it.
pub(crate) fn write_home_unreachable<W: Write>(client: &mut W, request_id: &str) -> io::Result<()> {
    write_json_response(
        client,
        503,
        "Service Unavailable",
        &[("Retry-After", "1"), (REQUEST_ID_HEADER, request_id)],
        br#"{"error":"Home is unreachable over Remote Link","code":"home_unreachable","message":"Home is unreachable over Remote Link"}"#,
    )
}

/// The connection ended after the request was sent and before an answer came back.
pub(crate) fn write_lost_exchange<W: Write>(
    client: &mut W,
    method: &str,
    request_id: &str,
) -> io::Result<()> {
    if carries_turn(method) {
        write_replay_refusal(client, RESET_REPLAY_REFUSED, request_id)
    } else {
        write_home_unreachable(client, request_id)
    }
}

/// The Home answered with a response this relay will not carry, so a turn has already run.
/// `reason` names the refusal to a request that carried none.
pub(crate) fn write_refused_response<W: Write>(
    client: &mut W,
    method: &str,
    request_id: &str,
    reason: &str,
) -> io::Result<()> {
    if carries_turn(method) {
        return write_replay_refusal(client, RESPONSE_REFUSED, request_id);
    }
    let body = serde_json::json!({ "error": reason }).to_string();
    write_json_response(client, 502, "Bad Gateway", &[], body.as_bytes())
}

fn write_replay_refusal<W: Write>(client: &mut W, code: &str, request_id: &str) -> io::Result<()> {
    let body = format!(
        r#"{{"error":{{"type":"upstream_error","code":"{code}","message":"The upstream exchange did not complete reliably. The request may already have been processed; automatic replay was stopped."}}}}"#
    );
    write_json_response(
        client,
        429,
        "Too Many Requests",
        &[("x-should-retry", "false"), (REQUEST_ID_HEADER, request_id)],
        body.as_bytes(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Accepts `room` bytes, then fails like a peer that went away.
    struct Closing {
        room: usize,
    }

    impl Write for Closing {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.room == 0 {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            let taken = buf.len().min(self.room);
            self.room -= taken;
            Ok(taken)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    const HEAD: &[u8] = b"POST /v1/responses HTTP/1.1\r\nContent-Length: 4\r\n\r\n";

    /// Exchange with a Home that takes `room` bytes and leaves `answer` on the wire.
    fn exchange(room: usize, mut answer: &[u8]) -> (Result<u16, ExchangeFailure>, bool) {
        let mut cut = false;
        let result = exchange_heads(&mut Closing { room }, &mut answer, HEAD, b"turn", || {
            cut = true;
        });
        (result.map(|response| response.status), cut)
    }

    #[test]
    fn a_failed_send_is_retryable_only_while_the_head_is_incomplete() {
        use ExchangeFailure::{Lost, NotSent};
        assert_eq!(exchange(0, b""), (Err(NotSent), false));
        assert_eq!(exchange(HEAD.len() - 1, b""), (Err(NotSent), false));
        assert_eq!(exchange(HEAD.len(), b""), (Err(Lost), true));
        assert_eq!(exchange(HEAD.len() + 3, b""), (Err(Lost), true));
        assert_eq!(exchange(HEAD.len() + 4, b""), (Err(Lost), false));
    }

    #[test]
    fn a_timed_out_head_write_may_have_been_accepted() {
        struct Stalled;
        impl Write for Stalled {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::TimedOut.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let result = exchange_heads(&mut Stalled, &mut &b""[..], HEAD, b"turn", || {});
        assert_eq!(result.unwrap_err(), ExchangeFailure::Lost);
    }

    #[test]
    fn an_answer_sent_before_the_body_was_read_survives_the_cut_upload() {
        let busy = b"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 7\r\n\r\n";
        assert_eq!(exchange(HEAD.len(), busy), (Ok(503), true));
        assert_eq!(
            exchange(HEAD.len(), &busy[..20]),
            (Err(ExchangeFailure::Lost), true)
        );
    }

    #[test]
    fn interim_heads_are_never_the_answer() {
        let room = HEAD.len() + 4;
        let interim = "HTTP/1.1 100 Continue\r\n\r\n";
        let answered = format!("{interim}HTTP/1.1 200 OK\r\n\r\n");
        assert_eq!(exchange(room, answered.as_bytes()), (Ok(200), false));
        let most = format!("{}{answered}", interim.repeat(MAX_INTERIM_HEADS - 1));
        assert_eq!(exchange(room, most.as_bytes()), (Ok(200), false));
        for only_interim in [
            interim.to_owned(),
            format!("{}{answered}", interim.repeat(MAX_INTERIM_HEADS)),
            answered.replace("100 Continue", "101 Switching Protocols"),
        ] {
            assert_eq!(
                exchange(room, only_interim.as_bytes()),
                (Err(ExchangeFailure::Lost), false)
            );
        }
    }
}

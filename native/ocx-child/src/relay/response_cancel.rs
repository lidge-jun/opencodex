//! This relay owns one HTTP request per TCP connection. Once a Codex request
//! body is complete, the client keeps the socket open to read its response.
//! Waiting for the next write to notice an interrupt can take an entire model
//! call, including a subsequent verification request on that same response.
use std::borrow::Cow;
use std::io::{self, ErrorKind};
use std::net::{Shutdown, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Deserialize;

use super::HEADER_AND_SSE_TIMEOUT;
use crate::http_wire::HttpRequestHead;

#[derive(Deserialize)]
struct Turn {
    request_kind: String,
    reasoning_effort: Option<String>,
    model: Option<String>,
    compaction: Option<Compaction>,
}

#[derive(Deserialize)]
struct Compaction {
    implementation: String,
}

#[derive(Deserialize)]
struct Selection<'a> {
    #[serde(borrow)]
    model: Cow<'a, str>,
}

// These hints can only close this request's own socket. The Home still validates
// the complete request and owns authorization. Summary metadata omits the model.
pub(super) fn watches(req: &HttpRequestHead, body: &[u8]) -> bool {
    if req.method != "POST" || req.path != "/v1/responses" {
        return false;
    }
    let Some(turn) = req
        .header("x-codex-turn-metadata")
        .and_then(|s| serde_json::from_str::<Turn>(s).ok())
    else {
        return false;
    };
    match turn.request_kind.as_str() {
        "turn" => {
            turn.reasoning_effort.as_deref() == Some("persistent")
                && turn.model.is_some_and(|model| model.contains('/'))
        }
        "compaction" => {
            let encoding = req.header("content-encoding").unwrap_or("").trim();
            if encoding.is_empty() || encoding.eq_ignore_ascii_case("identity") {
                return serde_json::from_slice::<Selection>(body)
                    .is_ok_and(|selection| selection.model.contains('/'));
            }
            // Only Home decodes these, with its byte, ratio and concurrency limits.
            // A known Codex summary can opt into disconnect handling before the
            // model becomes visible. This does not select a model or a mode.
            turn.model.is_none_or(|model| model.contains('/'))
                && turn.compaction.is_some_and(|c| {
                    matches!(
                        c.implementation.as_str(),
                        "responses" | "responses_compaction_v2"
                    )
                })
                && ["zstd", "gzip", "x-gzip", "deflate"]
                    .iter()
                    .any(|known| encoding.eq_ignore_ascii_case(known))
        }
        _ => false,
    }
}

pub(super) struct Watch {
    reader: Arc<TcpStream>,
    finished: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.finished.store(true, Ordering::Release);
        // Only this one-shot connection. Wake the read immediately on normal
        // completion, with a short socket timeout as a portability backstop.
        let _ = self.reader.shutdown(Shutdown::Read);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn closed(client: &TcpStream) -> io::Result<bool> {
    match client.peek(&mut [0]) {
        Ok(0) => Ok(true),
        Ok(_) => Err(io::Error::new(
            ErrorKind::InvalidData,
            "unexpected pipelined data",
        )),
        Err(e)
            if matches!(
                e.kind(),
                ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

/// Watch the peer through header wait, writes and body forwarding. At most one
/// waiter per admitted worker, joined before the worker returns its permit.
pub(super) fn prepare(
    watch: bool,
    client: &TcpStream,
    home: &TcpStream,
) -> io::Result<Option<Watch>> {
    let _ = home.set_read_timeout(Some(HEADER_AND_SSE_TIMEOUT));
    let _ = home.set_write_timeout(Some(HEADER_AND_SSE_TIMEOUT));
    if !watch {
        return Ok(None);
    }

    // If it disappeared during preflight, never send the data request.
    client.set_read_timeout(Some(Duration::from_millis(1)))?;
    if closed(client)? {
        return Err(io::Error::new(
            ErrorKind::ConnectionAborted,
            "Codex client disconnected",
        ));
    }
    client.set_read_timeout(Some(Duration::from_millis(250)))?;
    let reader = Arc::new(client.try_clone()?);
    let finished = Arc::new(AtomicBool::new(false));
    let peer = Arc::clone(&reader);
    let done = Arc::clone(&finished);
    let home = home.try_clone()?;
    let handle = thread::Builder::new()
        .name("ocx-response-cancel".into())
        .stack_size(128 * 1024)
        .spawn(move || {
            while !done.load(Ordering::Acquire) {
                if closed(&peer).unwrap_or(true) {
                    if !done.load(Ordering::Acquire) {
                        let _ = home.shutdown(Shutdown::Both);
                    }
                    break;
                }
            }
        })?;
    Ok(Some(Watch {
        reader,
        finished,
        handle: Some(handle),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUMMARY: &str = r#"{"request_kind":"compaction","compaction":{"implementation":"responses_compaction_v2"}}"#;

    fn watch(metadata: &str, encoding: &str, body: &[u8]) -> bool {
        let path = "/v1/responses".to_owned();
        watches(
            &HttpRequestHead {
                target: path.clone(),
                path,
                query: String::new(),
                method: "POST".to_owned(),
                headers: vec![
                    ("X-Codex-Turn-Metadata".to_owned(), metadata.to_owned()),
                    ("Content-Encoding".to_owned(), encoding.to_owned()),
                ],
            },
            body,
        )
    }

    #[test]
    fn accepts_escaped_model_separators_in_metadata_and_summary() {
        assert!(watch(
            r#"{"request_kind":"turn","reasoning_effort":"persistent","model":"lab\/claude-opus-5-6"}"#,
            "",
            b""
        ));
        assert!(watch(
            SUMMARY,
            "identity",
            br#"{"model":"lab\/claude-sonnet-5-6"}"#
        ));
        assert!(!watch(SUMMARY, "", br#"{"model":"gpt-6.3-astra"}"#));
        assert!(!watch(SUMMARY, "identity", b"not-json"));
    }

    #[test]
    fn encoded_summary_needs_a_recognized_declaration() {
        for encoding in ["zstd", " GZIP ", "x-gzip", "Deflate"] {
            assert!(watch(SUMMARY, encoding, &[0x28, 0xb5, 0x2f, 0xfd]));
            assert!(watch(
                r#"{"request_kind":"compaction","compaction":{"implementation":"responses"}}"#,
                encoding,
                b"opaque"
            ));
            assert!(!watch(
                r#"{"request_kind":"turn","model":"gpt-6.3-astra","reasoning_effort":"persistent"}"#,
                encoding,
                b"opaque"
            ));
            assert!(!watch(
                r#"{"request_kind":"compaction","model":"gpt-6.3-astra","compaction":{"implementation":"responses"}}"#,
                encoding,
                b"opaque"
            ));
            assert!(!watch(
                r#"{"request_kind":"compaction","compaction":{"implementation":"other"}}"#,
                encoding,
                b"opaque"
            ));
            assert!(!watch(
                r#"{"request_kind":"compaction"}"#,
                encoding,
                b"opaque"
            ));
        }
        for encoding in ["br", "zstd,gzip", "", "identity"] {
            assert!(!watch(SUMMARY, encoding, b"opaque"));
        }
    }
}

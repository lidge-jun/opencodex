//! Wire-byte witness and strict 0-bytes-sent HTTP fallback gate.

use std::fmt;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::ws::codec::WsCodecError;

/// Physical wire-byte witness bound directly to the underlying `AsyncWrite`.
/// HTTP fallback is permitted ONLY while `bytes_sent() == 0 && !is_committed()`.
#[derive(Debug, Clone)]
pub struct WireSendProof {
    bytes_sent: Arc<AtomicU64>,
    committed: Arc<AtomicBool>,
}

impl WireSendProof {
    pub fn zero() -> Self {
        Self {
            bytes_sent: Arc::new(AtomicU64::new(0)),
            committed: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn bytes_sent(&self) -> u64 {
        self.bytes_sent.load(Ordering::Acquire)
    }

    pub fn is_committed(&self) -> bool {
        self.committed.load(Ordering::Acquire)
    }

    pub fn can_fallback_to_http(&self) -> bool {
        self.bytes_sent() == 0 && !self.is_committed()
    }

    pub fn record_wire_bytes(&self, written: usize) {
        if written > 0 {
            self.bytes_sent.fetch_add(written as u64, Ordering::AcqRel);
            self.committed.store(true, Ordering::Release);
        }
    }
}

/// Stream wrapper that latches `WireSendProof` on the first non-zero `poll_write`
/// completion while turn-frame accounting is armed, so partial writes permanently
/// disable HTTP fallback while idle liveness pings do not pollute turn proofs.
pub struct CountingIo<S> {
    inner: S,
    pub(crate) active_proof: Arc<Mutex<WireSendProof>>,
    pub(crate) accounting_armed: Arc<AtomicBool>,
}

impl<S> CountingIo<S> {
    pub fn new(inner: S) -> Self {
        Self {
            inner,
            active_proof: Arc::new(Mutex::new(WireSendProof::zero())),
            accounting_armed: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn begin_exchange_proof(&self) -> WireSendProof {
        let fresh = WireSendProof::zero();
        *self.active_proof.lock().expect("proof lock") = fresh.clone();
        fresh
    }

    pub fn current_proof(&self) -> WireSendProof {
        self.active_proof.lock().expect("proof lock").clone()
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for CountingIo<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for CountingIo<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match Pin::new(&mut self.inner).poll_write(cx, buf) {
            Poll::Ready(Ok(n)) => {
                if n > 0 && self.accounting_armed.load(Ordering::Acquire) {
                    let proof = self.active_proof.lock().expect("proof lock").clone();
                    proof.record_wire_bytes(n);
                }
                Poll::Ready(Ok(n))
            }
            other => other,
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackReason {
    ConnectFailed,
    HandshakeFailed,
    HandshakeRejected(u16),
    PoolCapacityExhausted,
    ChunkCapExceeded,
    WriteQueueCapExceeded,
    WriteFailedZeroBytesSent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackBlockReason {
    BytesAlreadySent { bytes_sent: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FallbackDecision {
    AllowHttpFallback(FallbackReason),
    RefuseHttpFallback(FallbackBlockReason),
}

impl FallbackDecision {
    pub fn evaluate(reason: FallbackReason, proof: &WireSendProof) -> Self {
        if proof.can_fallback_to_http() {
            Self::AllowHttpFallback(reason)
        } else {
            Self::RefuseHttpFallback(FallbackBlockReason::BytesAlreadySent {
                bytes_sent: proof.bytes_sent(),
            })
        }
    }
}

#[derive(Debug)]
pub enum ExchangeError {
    Codec(WsCodecError),
    NoFallbackAfterWireSend { bytes_sent: u64, detail: String },
    HttpFallbackFailed(String),
}

impl fmt::Display for ExchangeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Codec(err) => write!(f, "{err}"),
            Self::NoFallbackAfterWireSend { bytes_sent, detail } => write!(
                f,
                "HTTP fallback refused because {bytes_sent} bytes were already sent upstream: {detail}"
            ),
            Self::HttpFallbackFailed(msg) => write!(f, "HTTP fallback failed: {msg}"),
        }
    }
}

impl std::error::Error for ExchangeError {}

#[derive(Debug)]
pub enum ExchangeOutcome<T> {
    Completed(T),
    FallbackAllowed {
        reason: FallbackReason,
        proof: WireSendProof,
    },
    FailedNoFallback {
        detail: String,
        proof: WireSendProof,
    },
}

/// Runs `http_fallback` ONLY when `outcome` carries a verified 0-bytes-sent proof.
pub async fn execute_with_http_fallback<T, F, Fut>(
    outcome: ExchangeOutcome<T>,
    http_fallback: F,
) -> Result<T, ExchangeError>
where
    F: FnOnce(FallbackReason) -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    match outcome {
        ExchangeOutcome::Completed(value) => Ok(value),
        ExchangeOutcome::FallbackAllowed { reason, proof } => {
            if !proof.can_fallback_to_http() {
                return Err(ExchangeError::NoFallbackAfterWireSend {
                    bytes_sent: proof.bytes_sent(),
                    detail: "fallback gate invariant violated after wire write".to_owned(),
                });
            }
            http_fallback(reason)
                .await
                .map_err(ExchangeError::HttpFallbackFailed)
        }
        ExchangeOutcome::FailedNoFallback { detail, proof } => {
            Err(ExchangeError::NoFallbackAfterWireSend {
                bytes_sent: proof.bytes_sent(),
                detail,
            })
        }
    }
}

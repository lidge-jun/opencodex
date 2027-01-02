//! Byte-counted backpressure channel (8 MiB default cap) and async upstream
//! byte stream abstraction.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio_util::sync::CancellationToken;

use crate::management::RespBody;
use crate::upstream_http::UpstreamResponse;

pub const DEFAULT_BACKPRESSURE_CAP_BYTES: usize = 8 * 1024 * 1024;

struct QueuedChunk {
    bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    Sent,
    ClientDisconnected,
    SlowClientTimeout,
    HardShutdown,
}

/// Producer half of the byte-counted backpressure queue.
#[derive(Clone)]
pub struct ByteQueueTx {
    tx: mpsc::UnboundedSender<QueuedChunk>,
    sem: Arc<Semaphore>,
    cap_bytes: usize,
    client_gone: CancellationToken,
}

/// Consumer half of the byte-counted backpressure queue.
/// Dropping cancels `client_gone`, closes the semaphore, and releases all permits.
pub struct ByteQueueRx {
    rx: mpsc::UnboundedReceiver<QueuedChunk>,
    sem: Arc<Semaphore>,
    client_gone: CancellationToken,
}

pub fn byte_bounded_channel(cap_bytes: usize) -> (ByteQueueTx, ByteQueueRx) {
    let effective_cap = cap_bytes.clamp(1, u32::MAX as usize);
    let sem = Arc::new(Semaphore::new(effective_cap));
    let (tx, rx) = mpsc::unbounded_channel();
    let client_gone = CancellationToken::new();
    (
        ByteQueueTx {
            tx,
            sem: Arc::clone(&sem),
            cap_bytes: effective_cap,
            client_gone: client_gone.clone(),
        },
        ByteQueueRx {
            rx,
            sem,
            client_gone,
        },
    )
}

impl ByteQueueTx {
    pub fn cap_bytes(&self) -> usize {
        self.cap_bytes
    }

    pub fn buffered_bytes(&self) -> usize {
        self.cap_bytes.saturating_sub(self.sem.available_permits())
    }

    pub fn is_client_gone(&self) -> bool {
        self.client_gone.is_cancelled() || self.tx.is_closed()
    }

    pub fn client_gone_token(&self) -> CancellationToken {
        self.client_gone.clone()
    }

    /// Enqueue `data` respecting the exact byte cap, chunking payloads larger than
    /// `cap_bytes` so a single large frame can never deadlock the semaphore.
    /// Only the slow-client timeout ticks inside this call.
    pub async fn send_chunk(
        &self,
        mut data: Bytes,
        slow_client_timeout: Option<Duration>,
        hard_shutdown: &CancellationToken,
    ) -> SendOutcome {
        if data.is_empty() {
            return SendOutcome::Sent;
        }
        while !data.is_empty() {
            if hard_shutdown.is_cancelled() {
                return SendOutcome::HardShutdown;
            }
            if self.is_client_gone() {
                return SendOutcome::ClientDisconnected;
            }
            let take = data.len().min(self.cap_bytes);
            let piece = data.split_to(take);
            let needed = piece.len() as u32;
            let acquire = Arc::clone(&self.sem).acquire_many_owned(needed);

            let permit = match slow_client_timeout {
                Some(limit) => {
                    let sleep = tokio::time::sleep(limit);
                    tokio::pin!(sleep);
                    tokio::select! {
                        biased;
                        _ = hard_shutdown.cancelled() => return SendOutcome::HardShutdown,
                        _ = self.client_gone.cancelled() => return SendOutcome::ClientDisconnected,
                        res = acquire => match res {
                            Ok(p) => p,
                            Err(_) => return SendOutcome::ClientDisconnected,
                        },
                        _ = &mut sleep => return SendOutcome::SlowClientTimeout,
                    }
                }
                None => {
                    tokio::select! {
                        biased;
                        _ = hard_shutdown.cancelled() => return SendOutcome::HardShutdown,
                        _ = self.client_gone.cancelled() => return SendOutcome::ClientDisconnected,
                        res = acquire => match res {
                            Ok(p) => p,
                            Err(_) => return SendOutcome::ClientDisconnected,
                        },
                    }
                }
            };

            if self
                .tx
                .send(QueuedChunk {
                    bytes: piece,
                    _permit: permit,
                })
                .is_err()
            {
                return SendOutcome::ClientDisconnected;
            }
        }
        SendOutcome::Sent
    }

    /// Non-blocking emergency send for panic/drop failure tails.
    pub fn try_send_emergency(&self, data: Bytes) -> bool {
        if data.is_empty() || self.is_client_gone() {
            return false;
        }
        let wanted = data.len().min(self.cap_bytes) as u32;
        let permit = Arc::clone(&self.sem)
            .try_acquire_many_owned(wanted)
            .or_else(|_| Arc::clone(&self.sem).try_acquire_many_owned(0));
        let Ok(permit) = permit else {
            return false;
        };
        self.tx
            .send(QueuedChunk {
                bytes: data,
                _permit: permit,
            })
            .is_ok()
    }
}

impl ByteQueueRx {
    pub async fn recv(&mut self) -> Option<Bytes> {
        self.rx.recv().await.map(|item| item.bytes)
    }

    pub fn try_recv(&mut self) -> Result<Bytes, mpsc::error::TryRecvError> {
        self.rx.try_recv().map(|item| item.bytes)
    }

    pub fn into_http_body(self) -> RespBody {
        BodyExt::boxed(ByteQueueHttpBody { rx: self })
    }
}

impl Drop for ByteQueueRx {
    fn drop(&mut self) {
        self.client_gone.cancel();
        self.sem.close();
        self.rx.close();
    }
}

struct ByteQueueHttpBody {
    rx: ByteQueueRx,
}

impl Body for ByteQueueHttpBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match self.rx.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => Poll::Ready(Some(Ok(Frame::data(chunk.bytes)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Async upstream byte source supporting deterministic testing and `UpstreamResponse`.
pub trait UpstreamByteStream: Unpin + Send {
    fn poll_next_chunk(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Bytes, String>>>;

    fn abort_upstream(&mut self);
}

pub struct NextChunk<'a, S: UpstreamByteStream + ?Sized>(&'a mut S);

impl<S: UpstreamByteStream + ?Sized> Future for NextChunk<'_, S> {
    type Output = Option<Result<Bytes, String>>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut *self.0).poll_next_chunk(cx)
    }
}

pub fn next_upstream_chunk<S: UpstreamByteStream + ?Sized>(stream: &mut S) -> NextChunk<'_, S> {
    NextChunk(stream)
}

impl UpstreamByteStream for UpstreamResponse {
    fn poll_next_chunk(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Bytes, String>>> {
        loop {
            match Pin::new(&mut self.body).poll_frame(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => return Poll::Ready(None),
                Poll::Ready(Some(Err(err))) => return Poll::Ready(Some(Err(err.to_string()))),
                Poll::Ready(Some(Ok(frame))) => {
                    if let Ok(data) = frame.into_data()
                        && !data.is_empty()
                    {
                        return Poll::Ready(Some(Ok(data)));
                    }
                }
            }
        }
    }

    fn abort_upstream(&mut self) {
        self._conn_guard.abort_now();
    }
}

pub struct ChannelUpstreamStream {
    rx: mpsc::Receiver<Result<Bytes, String>>,
    aborted: Arc<AtomicBool>,
}

impl ChannelUpstreamStream {
    pub fn new(rx: mpsc::Receiver<Result<Bytes, String>>) -> (Self, Arc<AtomicBool>) {
        let aborted = Arc::new(AtomicBool::new(false));
        (
            Self {
                rx,
                aborted: Arc::clone(&aborted),
            },
            aborted,
        )
    }
}

impl UpstreamByteStream for ChannelUpstreamStream {
    fn poll_next_chunk(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Bytes, String>>> {
        self.rx.poll_recv(cx)
    }

    fn abort_upstream(&mut self) {
        self.aborted.store(true, Ordering::Release);
        self.rx.close();
    }
}

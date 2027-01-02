//! P13-32: Account Events SSE Shell (`GET /api/accounts/events`).
//!
//! Mirrors `src/server/management/account-selection-stream.ts`:
//! - Max 64 concurrent subscribers; 65th returns `429` + `Retry-After: 15`.
//! - Initial `event: ready\ndata: {"revision":<n>}\n\n`.
//! - `event: account-selection\ndata: <json>\n\n` broadcast frames.
//! - 15s keepalive `: heartbeat\n\n` (configurable in tests).
//! - Session revocation closes the stream immediately before the next heartbeat
//!   without draining queued frames.
//! - Slow readers are dropped when queue depth reaches 16.
//! - Zero `tokio::spawn` calls; stream lifecycle is driven by `http_body::Body::poll_frame`.

use std::collections::HashMap;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue, RETRY_AFTER};
use hyper::{Response, StatusCode};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::time::{Interval, MissedTickBehavior};

use crate::management::{RespBody, json_response};

pub const MAX_SELECTION_STREAMS: usize = 64;
pub const STREAM_QUEUE_HIGH_WATER_MARK: usize = 16;
pub const DEFAULT_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

pub type SessionValidateFn = Arc<dyn Fn() -> bool + Send + Sync>;

struct SubscriberEntry {
    tx: mpsc::Sender<Bytes>,
    signal_tx: mpsc::Sender<()>,
    evicted: Arc<AtomicBool>,
}

/// Shared subscriber registry and revision counter for `GET /api/accounts/events`.
pub struct AccountEventsHub {
    revision: AtomicU64,
    next_id: AtomicU64,
    heartbeat_interval: Duration,
    subscribers: Mutex<HashMap<u64, SubscriberEntry>>,
}

impl Default for AccountEventsHub {
    fn default() -> Self {
        Self::with_heartbeat(DEFAULT_HEARTBEAT_INTERVAL)
    }
}

impl AccountEventsHub {
    pub fn with_heartbeat(heartbeat_interval: Duration) -> Self {
        Self {
            revision: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            heartbeat_interval,
            subscribers: Mutex::new(HashMap::new()),
        }
    }

    pub fn current_revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    pub fn subscriber_count(&self) -> usize {
        self.subscribers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    /// Publish an account-selection event to all subscribers.
    /// Subscribers whose bounded queue (depth 16) is full are dropped immediately.
    pub fn publish_selection(&self, event: &Value) -> u64 {
        let rev = self.revision.fetch_add(1, Ordering::AcqRel) + 1;
        let payload = serde_json::to_string(event).unwrap_or_else(|_| "{}".to_owned());
        let frame = Bytes::from(format!("event: account-selection\ndata: {payload}\n\n"));
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        let mut to_drop = Vec::new();
        for (&id, entry) in subs.iter() {
            match entry.tx.try_send(frame.clone()) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_))
                | Err(mpsc::error::TrySendError::Closed(_)) => {
                    to_drop.push(id);
                }
            }
        }
        for id in to_drop {
            if let Some(removed) = subs.remove(&id) {
                removed.evicted.store(true, Ordering::Release);
                let _ = removed.signal_tx.try_send(());
                drop(removed.tx);
            }
        }
        rev
    }

    /// Wake all active streams immediately so revoked sessions close before the next heartbeat.
    pub fn notify_session_revoked(&self) {
        let subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        for entry in subs.values() {
            let _ = entry.signal_tx.try_send(());
        }
    }

    /// Close all active streams during graceful shutdown.
    pub fn close_all(&self) {
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        for (_, entry) in subs.drain() {
            entry.evicted.store(true, Ordering::Release);
            let _ = entry.signal_tx.try_send(());
            drop(entry.tx);
        }
    }

    fn unregister(&self, id: u64) {
        let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
        subs.remove(&id);
    }

    /// Admit a new SSE subscriber for `GET /api/accounts/events`.
    pub fn subscribe(self: &Arc<Self>, validate: SessionValidateFn) -> Response<RespBody> {
        if !validate() {
            return json_response(
                StatusCode::UNAUTHORIZED,
                &json!({ "error": "Management session is no longer authorized" }),
            );
        }

        let (id, rx, signal_rx, evicted) = {
            let mut subs = self.subscribers.lock().unwrap_or_else(|e| e.into_inner());
            if subs.len() >= MAX_SELECTION_STREAMS {
                let mut resp = json_response(
                    StatusCode::TOO_MANY_REQUESTS,
                    &json!({ "error": "Too many account selection streams" }),
                );
                resp.headers_mut()
                    .insert(RETRY_AFTER, HeaderValue::from_static("15"));
                return resp;
            }
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel::<Bytes>(STREAM_QUEUE_HIGH_WATER_MARK);
            let (signal_tx, signal_rx) = mpsc::channel::<()>(1);
            let evicted = Arc::new(AtomicBool::new(false));
            let revision = self.current_revision();
            let ready_frame = Bytes::from(format!(
                "event: ready\ndata: {}\n\n",
                json!({ "revision": revision })
            ));
            let _ = tx.try_send(ready_frame);
            subs.insert(
                id,
                SubscriberEntry {
                    tx,
                    signal_tx,
                    evicted: Arc::clone(&evicted),
                },
            );
            (id, rx, signal_rx, evicted)
        };

        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + self.heartbeat_interval,
            self.heartbeat_interval,
        );
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);

        let body = AccountEventsBody {
            hub: Arc::clone(self),
            id,
            rx,
            signal_rx,
            evicted,
            validate,
            heartbeat,
            closed: false,
        };

        Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(CACHE_CONTROL, "no-cache, no-transform")
            .header("x-accel-buffering", "no")
            .body(body.boxed())
            .expect("valid SSE response")
    }
}

struct AccountEventsBody {
    hub: Arc<AccountEventsHub>,
    id: u64,
    rx: mpsc::Receiver<Bytes>,
    signal_rx: mpsc::Receiver<()>,
    evicted: Arc<AtomicBool>,
    validate: SessionValidateFn,
    heartbeat: Interval,
    closed: bool,
}

impl Drop for AccountEventsBody {
    fn drop(&mut self) {
        self.hub.unregister(self.id);
    }
}

impl AccountEventsBody {
    fn close_revoked(&mut self) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        self.closed = true;
        let had_queued = self.rx.try_recv().is_ok();
        self.rx.close();
        self.signal_rx.close();
        self.hub.unregister(self.id);
        if had_queued {
            Poll::Ready(Some(Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Management session is no longer authorized",
            ))))
        } else {
            Poll::Ready(None)
        }
    }

    fn close_quiet(&mut self) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        self.closed = true;
        self.rx.close();
        self.signal_rx.close();
        self.hub.unregister(self.id);
        Poll::Ready(None)
    }
}

impl Body for AccountEventsBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        if this.closed {
            return Poll::Ready(None);
        }

        // Revalidate authority BEFORE delivering any queued frame or heartbeat.
        if !(this.validate)() {
            return this.close_revoked();
        }
        if this.evicted.load(Ordering::Acquire) {
            return this.close_quiet();
        }

        // Poll signal channel so revocations/evictions wake immediately (waker persists in Receiver).
        while let Poll::Ready(sig) = this.signal_rx.poll_recv(cx) {
            if !(this.validate)() {
                return this.close_revoked();
            }
            if this.evicted.load(Ordering::Acquire) || sig.is_none() {
                return this.close_quiet();
            }
        }

        match this.rx.poll_recv(cx) {
            Poll::Ready(Some(frame)) => {
                if !(this.validate)() {
                    this.closed = true;
                    this.rx.close();
                    this.signal_rx.close();
                    this.hub.unregister(this.id);
                    return Poll::Ready(Some(Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "Management session is no longer authorized",
                    ))));
                }
                return Poll::Ready(Some(Ok(Frame::data(frame))));
            }
            Poll::Ready(None) => return this.close_quiet(),
            Poll::Pending => {}
        }

        if this.heartbeat.poll_tick(cx).is_ready() {
            if !(this.validate)() {
                return this.close_revoked();
            }
            if this.evicted.load(Ordering::Acquire) {
                return this.close_quiet();
            }
            return Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(
                b": heartbeat\n\n",
            )))));
        }

        Poll::Pending
    }
}

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use hyper::client::conn::http1::SendRequest;
use tokio::sync::OwnedSemaphorePermit;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::ParsedHttpUrl;

const MAX_IDLE: usize = 32;
const MAX_IDLE_PER_ORIGIN: usize = 4;
const IDLE_TTL: Duration = Duration::from_secs(30);

struct OwnedTask(JoinHandle<()>);

impl Drop for OwnedTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) struct Connection {
    https: bool,
    authority: String,
    peer: SocketAddr,
    pub sender: SendRequest<Full<Bytes>>,
    _driver: OwnedTask,
}

impl Connection {
    pub fn new(
        url: &ParsedHttpUrl,
        peer: SocketAddr,
        sender: SendRequest<Full<Bytes>>,
        driver: JoinHandle<()>,
    ) -> Self {
        Self {
            https: url.https,
            authority: url.host_header.clone(),
            peer,
            sender,
            _driver: OwnedTask(driver),
        }
    }

    fn same_origin(&self, https: bool, authority: &str) -> bool {
        self.https == https && self.authority.eq_ignore_ascii_case(authority)
    }
}

struct Idle {
    conn: Connection,
    expires: Instant,
    _expiry: OwnedTask,
}

pub(super) struct Pool {
    idle: Mutex<Option<Vec<Idle>>>,
    ttl: Duration,
}

impl Default for Pool {
    fn default() -> Self {
        Self {
            idle: Mutex::new(Some(Vec::new())),
            ttl: IDLE_TTL,
        }
    }
}

impl Pool {
    pub fn shutdown(&self) {
        *self.idle.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn prune(entries: &mut Vec<Idle>) {
        let now = Instant::now();
        entries.retain(|e| e.expires > now && e.conn.sender.is_ready());
    }

    pub fn checkout(&self, url: &ParsedHttpUrl, peers: &[SocketAddr]) -> Option<Connection> {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let entries = idle.as_mut()?;
        Self::prune(entries);
        let index = entries.iter().rposition(|e| {
            e.conn.same_origin(url.https, &url.host_header) && peers.contains(&e.conn.peer)
        })?;
        Some(entries.swap_remove(index).conn)
    }

    fn put(self: &Arc<Self>, conn: Connection) {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entries) = idle.as_mut() else { return };
        Self::prune(entries);
        if entries.len() >= MAX_IDLE
            || entries
                .iter()
                .filter(|e| e.conn.same_origin(conn.https, &conn.authority))
                .count()
                >= MAX_IDLE_PER_ORIGIN
        {
            return;
        }
        let expires = Instant::now() + self.ttl;
        let pool = Arc::downgrade(self);
        let expire = async move {
            tokio::time::sleep_until(expires).await;
            if let Some(pool) = pool.upgrade() {
                let mut idle = pool.idle.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entries) = idle.as_mut() {
                    Self::prune(entries);
                }
            }
        };
        #[expect(
            clippy::disallowed_methods,
            reason = "Idle owns and cancels its expiry timer"
        )]
        let timer = tokio::spawn(expire);
        entries.push(Idle {
            conn,
            expires,
            _expiry: OwnedTask(timer),
        });
    }
}

struct Lease {
    conn: Connection,
    pool: Weak<Pool>,
    _permit: OwnedSemaphorePermit,
}

pub struct AbortOnDrop(Option<Lease>);

impl AbortOnDrop {
    pub(super) fn new(conn: Connection, pool: &Arc<Pool>, permit: OwnedSemaphorePermit) -> Self {
        Self(Some(Lease {
            conn,
            pool: Arc::downgrade(pool),
            _permit: permit,
        }))
    }

    pub fn abort_now(&mut self) {
        self.0 = None;
    }

    pub(super) async fn release(&mut self, cancel: &CancellationToken) {
        let Some(mut lease) = self.0.take() else {
            return;
        };
        let Some(pool) = lease.pool.upgrade() else {
            return;
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => (),
            ready = lease.conn.sender.ready() => {
                if ready.is_ok() && !cancel.is_cancelled() {
                    pool.put(lease.conn);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::upstream_http::{build_responses_url, handshake};
    use tokio::io::{AsyncReadExt, DuplexStream, duplex};

    async fn insert(pool: &Arc<Pool>, origin: usize) -> DuplexStream {
        let url = build_responses_url(&format!("http://host{origin}.test")).unwrap();
        let (client, server) = duplex(512);
        let peer = SocketAddr::from(([127, 0, 0, 1], 80));
        let mut conn = handshake(&url, peer, client).await.unwrap();
        conn.sender.ready().await.unwrap();
        pool.put(conn);
        server
    }

    async fn assert_closed(mut peer: DuplexStream) {
        let read = tokio::time::timeout(Duration::from_secs(1), peer.read(&mut [0])).await;
        assert_eq!(read.unwrap().unwrap(), 0);
    }

    #[tokio::test]
    async fn idle_entries_expire_without_a_checkout() {
        let pool = Arc::new(Pool {
            ttl: Duration::from_millis(20),
            ..Pool::default()
        });
        let peer = insert(&pool, 0).await;
        assert_closed(peer).await;
        assert!(pool.idle.lock().unwrap().as_ref().unwrap().is_empty());
    }

    #[tokio::test]
    async fn per_origin_and_global_caps_close_excess_and_shutdown_drains_idle() {
        let pool = Arc::new(Pool::default());
        let mut peers = Vec::new();
        for _ in 0..4 {
            peers.push(insert(&pool, 0).await);
        }
        assert_closed(insert(&pool, 0).await).await;
        for origin in 1..=28 {
            peers.push(insert(&pool, origin).await);
        }
        assert_closed(insert(&pool, 29).await).await;
        assert_eq!(pool.idle.lock().unwrap().as_ref().unwrap().len(), 32);
        pool.shutdown();
        for peer in peers {
            assert_closed(peer).await;
        }
        assert_closed(insert(&pool, 30).await).await;
    }
}

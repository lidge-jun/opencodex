//! A local HTTP server with scripted answers for the unit tests of the HTTPS probes.

use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone)]
pub(crate) struct Answer {
    pub(crate) status: u16,
    pub(crate) headers: Vec<(&'static str, String)>,
    pub(crate) body: String,
}

pub(crate) fn json(status: u16, body: serde_json::Value) -> Answer {
    Answer {
        status,
        headers: Vec::new(),
        body: body.to_string(),
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Request {
    pub(crate) path: String,
    /// The request line and the headers in lower case.
    pub(crate) head: String,
}

pub(crate) struct Server {
    pub(crate) base: String,
    seen: Arc<Mutex<Vec<Request>>>,
}

impl Server {
    /// `answer` gets the server's base address and each request. `None` leaves it unanswered.
    pub(crate) async fn start(
        answer: impl Fn(&str, &Request) -> Option<Answer> + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (log, own_base) = (Arc::clone(&seen), base.clone());
        let serve = async move {
            let mut unanswered = Vec::new();
            while let Ok((mut socket, _)) = listener.accept().await {
                let Some(request) = read_request(&mut socket).await else {
                    continue;
                };
                log.lock().unwrap().push(request.clone());
                match answer(&own_base, &request) {
                    Some(answer) => write_answer(&mut socket, &answer).await,
                    None => unanswered.push(socket),
                }
            }
        };
        #[expect(
            clippy::disallowed_methods,
            reason = "The per-test Tokio runtime owns this loopback fixture"
        )]
        tokio::spawn(serve);
        Self { base, seen }
    }

    pub(crate) fn seen(&self) -> Vec<Request> {
        self.seen.lock().unwrap().clone()
    }
}

async fn read_request(socket: &mut TcpStream) -> Option<Request> {
    let mut raw = Vec::new();
    let mut buf = [0; 4096];
    let head_end = loop {
        if let Some(at) = raw.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            break at + 4;
        }
        let read = socket.read(&mut buf).await.ok().filter(|read| *read > 0)?;
        raw.extend_from_slice(&buf[..read]);
    };
    let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
    let path = head.split(' ').nth(1)?.to_string();
    let head = head.to_ascii_lowercase();
    Some(Request { path, head })
}

async fn write_answer(socket: &mut TcpStream, answer: &Answer) {
    let mut reply = format!(
        "HTTP/1.1 {} X\r\ncontent-length: {}\r\nconnection: close\r\n",
        answer.status,
        answer.body.len()
    );
    for (name, value) in &answer.headers {
        reply.push_str(&format!("{name}: {value}\r\n"));
    }
    reply.push_str("\r\n");
    reply.push_str(&answer.body);
    let _ = socket.write_all(reply.as_bytes()).await;
    let _ = socket.shutdown().await;
}

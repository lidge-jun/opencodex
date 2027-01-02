use super::*;
use crate::config::HostConfig;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn public_https_config_accepts_bearer() {
    let cfg: HostConfig = serde_json::from_str(r#"{
        "providers":{"remote":{"adapter":"openai-responses","baseUrl":"https://example.test/v1","apiKey":"fixture"}}
    }"#).unwrap();
    cfg.validate().unwrap();
}

async fn request(socket: &mut (impl AsyncRead + Unpin)) -> String {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(
            socket
                .read_u8()
                .await
                .expect("expected request on the same connection"),
        );
    }
    let mut body = [0; 2];
    socket.read_exact(&mut body).await.unwrap();
    assert_eq!(&body, b"{}");
    String::from_utf8(head).unwrap()
}

async fn reply(socket: &mut (impl AsyncWrite + Unpin)) {
    socket
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
        .await
        .unwrap();
}

#[tokio::test]
async fn buffered_posts_share_one_socket_with_per_request_auth() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys = ["first", "second"];
    let server = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        for key in keys {
            let head = request(&mut socket).await;
            assert!(head.starts_with("POST /responses HTTP/1.1\r\n"));
            assert!(head.contains(&format!("authorization: Bearer {key}\r\n")));
            reply(&mut socket).await;
        }
    };
    let transport = UpstreamClient::default();
    let client = async {
        let cancel = CancellationToken::new();
        for key in keys {
            let response = transport
                .post_responses(
                    &url,
                    Some(key),
                    Some(true),
                    Bytes::from_static(b"{}"),
                    &cancel,
                )
                .await
                .unwrap();
            assert_eq!(response.collect_bytes(&cancel).await.unwrap(), "OK");
        }
    };
    run_pair(client, server).await;
}

async fn run_pair(client: impl Future<Output = ()>, server: impl Future<Output = ()>) {
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(client, server);
    })
    .await
    .expect("loopback exchange stalled");
}

async fn post(
    client: &UpstreamClient,
    url: &str,
    cancel: &CancellationToken,
) -> Result<UpstreamResponse, UpstreamError> {
    client
        .post_responses(
            url,
            Some("fixture"),
            Some(true),
            Bytes::from_static(b"{}"),
            cancel,
        )
        .await
}

fn certificate(name: &str) -> (tokio_rustls::TlsAcceptor, UpstreamClient) {
    let cert = rcgen::generate_simple_self_signed(vec![name.into()]).unwrap();
    let der = cert.cert.der().clone();
    let mut roots = rustls::RootCertStore::empty();
    roots.add(der.clone()).unwrap();
    let mut cfg = rustls::ServerConfig::builder_with_provider(ring_provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![der],
            rustls::pki_types::PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()).into(),
        )
        .unwrap();
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    (
        tokio_rustls::TlsAcceptor::from(Arc::new(cfg)),
        UpstreamClient::with_roots(roots),
    )
}

#[tokio::test]
async fn tls_rejects_untrusted_certificate_at_handshake() {
    for name in ["localhost", "wrong.test"] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "https://localhost:{}",
            listener.local_addr().unwrap().port()
        );
        let (acceptor, trusted) = certificate(name);
        let transport = if name == "localhost" {
            UpstreamClient::default()
        } else {
            trusted
        };
        let client = async {
            let err = post(&transport, &url, &CancellationToken::new())
                .await
                .err()
                .unwrap();
            assert!(matches!(err, UpstreamError::Connect(_)), "{err}");
        };
        let server = async {
            let (socket, _) = listener.accept().await.unwrap();
            assert!(acceptor.accept(socket).await.is_err());
        };
        run_pair(client, server).await;
    }
}

#[tokio::test]
async fn verified_tls_uses_original_name_and_does_not_follow_redirects() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "https://localhost:{}",
        listener.local_addr().unwrap().port()
    );
    let (acceptor, transport) = certificate("localhost");
    let client = async {
        let cancel = CancellationToken::new();
        let response = post(&transport, &url, &cancel).await.unwrap();
        assert_eq!(response.status, StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(response.collect_bytes(&cancel).await.unwrap(), "OK");
    };
    let server = async {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = acceptor.accept(socket).await.unwrap();
        assert_eq!(socket.get_ref().1.server_name(), Some("localhost"));
        assert_eq!(
            socket.get_ref().1.alpn_protocol(),
            Some(b"http/1.1".as_slice())
        );
        let head = request(&mut socket).await;
        assert!(head.contains("authorization: Bearer fixture\r\n"));
        socket.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 2\r\n\r\nOK").await.unwrap();
        socket.shutdown().await.unwrap();
    };
    run_pair(client, server).await;
}

const STREAM: &[u8] =
    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\n";

async fn closed(socket: &mut (impl AsyncRead + Unpin)) {
    assert_eq!(socket.read(&mut [0]).await.unwrap(), 0);
}

#[tokio::test]
async fn finished_chunked_streams_reuse_only_for_admitted_peer_and_origin() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peer = listener.local_addr().unwrap();
    let url = format!("http://{peer}");
    let transport = UpstreamClient::default();
    let server = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        for event in ["response.completed", "response.failed"] {
            request(&mut socket).await;
            socket.write_all(STREAM).await.unwrap();
            let data = format!("event: {event}\n\n");
            socket
                .write_all(format!("{:x}\r\n{data}\r\n", data.len()).as_bytes())
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
            socket.write_all(b"0\r\n\r\n").await.unwrap();
        }
        request(&mut socket).await;
        reply(&mut socket).await;
        closed(&mut socket).await;
    };
    let client = async {
        let cancel = CancellationToken::new();
        for event in ["response.completed", "response.failed"] {
            let mut response = post(&transport, &url, &cancel).await.unwrap();
            let data = response
                .body
                .frame()
                .await
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap();
            assert_eq!(data, format!("event: {event}\n\n"));
            if event == "response.failed" {
                assert!(response.body.frame().await.is_none());
            }
            response.finish_stream(&cancel).await;
        }
        let parsed = build_responses_url(&url).unwrap();
        let changed = SocketAddr::from(([127, 0, 0, 2], peer.port()));
        assert!(transport.pool.checkout(&parsed, &[changed]).is_none());
        for other in [
            format!("https://{peer}"),
            format!("http://localhost:{}", peer.port()),
        ] {
            assert!(
                transport
                    .pool
                    .checkout(&build_responses_url(&other).unwrap(), &[peer])
                    .is_none()
            );
        }
        assert!(matches!(
            transport
                .post_responses(&url, None, None, Bytes::new(), &cancel)
                .await,
            Err(UpstreamError::InvalidUrl(_))
        ));
        let response = post(&transport, &url, &cancel).await.unwrap();
        assert_eq!(response.collect_bytes(&cancel).await.unwrap(), "OK");
        transport.shutdown();
    };
    run_pair(client, server).await;
}

#[tokio::test]
async fn cancelling_silent_stream_closes_only_its_lease() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let transport = UpstreamClient {
        active: Arc::new(Semaphore::new(2)),
        ..Default::default()
    };
    let server = async {
        let (mut silent, _) = listener.accept().await.unwrap();
        request(&mut silent).await;
        silent.write_all(STREAM).await.unwrap();
        let (mut live, _) = listener.accept().await.unwrap();
        request(&mut live).await;
        live.write_all(STREAM).await.unwrap();
        closed(&mut silent).await;
        live.write_all(b"2\r\nOK\r\n0\r\n\r\n").await.unwrap();
        request(&mut live).await;
        live.write_all(STREAM).await.unwrap();
        closed(&mut live).await;
    };
    let client = async {
        let cancel = CancellationToken::new();
        let other = CancellationToken::new();
        let mut silent = post(&transport, &url, &cancel).await.unwrap();
        let live = post(&transport, &url, &other).await.unwrap();
        assert!(matches!(
            post(&transport, &url, &other).await,
            Err(UpstreamError::Connect(_))
        ));
        cancel.cancel();
        silent.finish_stream(&cancel).await;
        assert_eq!(live.collect_bytes(&other).await.unwrap(), "OK");
        let mut incomplete = post(&transport, &url, &other).await.unwrap();
        incomplete.finish_stream(&other).await;
        assert!(!other.is_cancelled());
    };
    run_pair(client, server).await;
}

#[tokio::test]
async fn reset_after_reused_post_is_ambiguous_without_replay() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let transport = UpstreamClient::default();
    let server = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        request(&mut socket).await;
        reply(&mut socket).await;
        request(&mut socket).await;
        drop(socket);
        let (mut retry, _) = listener.accept().await.unwrap();
        request(&mut retry).await;
        panic!("unexpected retry");
    };
    let client = async {
        let cancel = CancellationToken::new();
        let response = post(&transport, &url, &cancel).await.unwrap();
        assert_eq!(response.collect_bytes(&cancel).await.unwrap(), "OK");
        assert!(matches!(
            post(&transport, &url, &cancel).await,
            Err(UpstreamError::AmbiguousSend(_))
        ));
    };
    tokio::select! {
        _ = server => unreachable!(),
        _ = client => (),
        _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("stalled"),
    }
}

#[tokio::test]
async fn a_stalled_tls_peer_leaves_time_for_the_next_admitted_address() {
    let stalled = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peers = [stalled.local_addr().unwrap(), live.local_addr().unwrap()];
    let url = build_responses_url("https://localhost").unwrap();
    let (acceptor, transport) = certificate("localhost");
    let server = async {
        let (mut first, _) = stalled.accept().await.unwrap();
        let mut hello = [0; 1];
        first.read_exact(&mut hello).await.unwrap();
        let (second, _) = live.accept().await.unwrap();
        let _tls = acceptor.accept(second).await.unwrap();
    };
    let client = async {
        let _conn = transport
            .connect(&url, &peers, Duration::from_secs(1))
            .await
            .unwrap();
    };
    run_pair(client, server).await;
}

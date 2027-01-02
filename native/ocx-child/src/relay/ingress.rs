use super::upstream::{DataRoute, open_authenticated_upstream_with};
use super::{
    CONTROL_DEADLINE, CONTROL_TIMEOUT, DeadlineStream, EARLY_ANSWER_TIMEOUT,
    HEADER_AND_SSE_TIMEOUT, RequestLimits, SharedServerState, UpstreamError, capabilities,
    open_authenticated_upstream, persistent, response_cancel, token_request_head,
};
use crate::OCX_PROTOCOL_COMPAT_VERSION;
use crate::build_identity::RELAY_FEATURES;
use crate::http_wire::{
    BodyFraming, FramingError, HttpRequestHead, LINK_RELAY_BODY_MAX_BYTES, is_sse_headers,
    read_bounded_body, read_request_head, response_framing, sanitize_response_headers,
    stream_upstream_to_chunked_client, validate_and_sanitize_request_headers, write_json_response,
};
use crate::platform::{constant_time_eq, random_hex};
use crate::relay_auth::{LINK_RELAY_SESSION_HEADER, compute_child_shutdown_proof};
use crate::relay_exchange::{
    ExchangeFailure, REQUEST_ID_HEADER, exchange_heads, write_home_unreachable,
    write_lost_exchange, write_refused_response,
};
use crate::routes::{RelayAuthKind, RouteDecision, classify_child_ingress};
use crate::state::{StateReadOutcome, read_child_state};
use std::io::{BufReader, Write};
use std::net::TcpStream;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ConnectionMode {
    Full,
    /// Accepted while every worker is busy, with short timeouts and a request-head deadline:
    /// `/healthz` and the authenticated shutdown only.
    ControlOnly,
}

pub(super) fn handle_client_connection(
    stream: TcpStream,
    shared: &SharedServerState,
    mode: ConnectionMode,
) -> std::io::Result<()> {
    let _ = stream.set_nodelay(true);
    let head_deadline = if mode == ConnectionMode::ControlOnly {
        let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
        let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));
        // One deadline covers the whole control exchange, including the shutdown proof frame.
        Some(Instant::now() + CONTROL_DEADLINE)
    } else {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(HEADER_AND_SSE_TIMEOUT));
        None
    };
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(DeadlineStream::new(stream, head_deadline, CONTROL_TIMEOUT));

    let req = match read_request_head(&mut reader) {
        Ok(r) => r,
        Err(FramingError::Eof) => return Ok(()),
        Err(FramingError::HeadersTooLarge) => {
            return write_json_response(
                &mut writer,
                431,
                "Request Header Fields Too Large",
                &[],
                br#"{"error":"link relay request headers too large"}"#,
            );
        }
        Err(_) => {
            return write_json_response(
                &mut writer,
                400,
                "Bad Request",
                &[],
                br#"{"error":"link relay request headers refused"}"#,
            );
        }
    };

    let decision = classify_child_ingress(
        &req.method,
        &req.path,
        &req.query,
        req.header("host"),
        req.header("origin"),
        req.header("upgrade"),
    );
    let committed = shared.committed.load(Ordering::SeqCst);
    if mode == ConnectionMode::ControlOnly
        && !matches!(
            decision,
            RouteDecision::LocalHealthz | RouteDecision::LocalShutdown
        )
    {
        return write_json_response(
            &mut writer,
            503,
            "Service Unavailable",
            &[("Retry-After", "1"), ("Cache-Control", "no-store")],
            br#"{"error":"child_busy"}"#,
        );
    }
    if !committed && decision != RouteDecision::LocalHealthz {
        return write_json_response(
            &mut writer,
            503,
            "Service Unavailable",
            &[("Retry-After", "1"), ("Cache-Control", "no-store")],
            br#"{"error":"child_starting"}"#,
        );
    }

    match decision {
        RouteDecision::LocalShutdown => {
            let valid_frame = |frame: &HttpRequestHead| {
                frame.method == "POST"
                    && frame.path == "/__ocx_child/shutdown"
                    && frame.query.is_empty()
                    && frame.header("origin").is_none()
                    && frame.header("upgrade").is_none()
                    && frame.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("host")).count() == 1
                    && frame.header("host") == Some(format!("127.0.0.1:{}", shared.listen_port).as_str())
                    && validate_and_sanitize_request_headers(&frame.headers)
                        .is_ok_and(|h| h.framing == BodyFraming::ContentLength(0))
            };
            let challenge_count = req.headers.iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case("x-ocx-child-shutdown-challenge"))
                .count();
            let Some(nonce) = req.header("x-ocx-child-shutdown-challenge") else {
                return write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#);
            };
            let StateReadOutcome::Valid(state) = read_child_state(&shared.paths.state_file) else {
                return write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#);
            };
            if !valid_frame(&req) || challenge_count != 1 || !crate::relay_auth::is_valid_hex64(nonce) {
                return write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#);
            }
            let Ok(server_nonce) = random_hex(32) else {
                return write_json_response(&mut writer, 503, "Service Unavailable", &[], br#"{"error":"unavailable"}"#);
            };
            let binding = format!("{nonce}{server_nonce}");
            let Some(listener_proof) = compute_child_shutdown_proof(&state.shutdown_secret, "listener", &binding) else {
                return write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#);
            };
            let Some(caller_proof) = compute_child_shutdown_proof(&state.shutdown_secret, "caller", &binding) else {
                return Ok(());
            };
            write!(
                writer,
                "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nx-ocx-child-shutdown-nonce: {server_nonce}\r\nx-ocx-child-shutdown-proof: {listener_proof}\r\nConnection: keep-alive\r\n\r\n"
            )?;
            writer.flush()?;
            let Ok(next) = read_request_head(&mut reader) else { return Ok(()) };
            let proof_count = next.headers.iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case("x-ocx-child-shutdown-proof"))
                .count();
            let still_current = match read_child_state(&shared.paths.state_file) {
                StateReadOutcome::Valid(current) => constant_time_eq(
                    current.shutdown_secret.as_bytes(),
                    state.shutdown_secret.as_bytes(),
                ),
                _ => false,
            };
            if valid_frame(&next)
                && proof_count == 1
                && still_current
                && next.header("x-ocx-child-shutdown-proof")
                    .is_some_and(|proof| constant_time_eq(proof.as_bytes(), caller_proof.as_bytes()))
            {
                // Idle-only shutdown (replant): refused, with nothing stopped, while a relayed
                // request is in flight. Decided here, inside the relay, so no request admitted
                // after the check can be cut off by this shutdown.
                if next.header("x-ocx-child-shutdown-if-idle") == Some("1")
                    && let Err(in_flight) = shared.try_begin_idle_drain()
                {
                    let body = format!(r#"{{"error":"child_busy","relayInFlight":{in_flight}}}"#);
                    return write_json_response(&mut writer, 409, "Conflict", &[], body.as_bytes());
                }
                if !crate::test_hooks::lose_shutdown_reply() {
                    let _ = write_json_response(&mut writer, 200, "OK", &[], br#"{"ok":true}"#);
                }
                shared.signal_shutdown();
                return Ok(());
            }
            write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#)
        }
        RouteDecision::LocalHealthz => {
            let mut body = serde_json::json!({
                "service": "opencodex",
                "version": OCX_PROTOCOL_COMPAT_VERSION,
                "role": "client",
                "ephemeralChild": true,
                "uptime": shared.started_instant.elapsed().as_secs_f64(),
                "pid": std::process::id(),
                "port": shared.listen_port,
                "startedAt": shared.started_at_iso,
                "generationCommitted": committed,
                "exeReplaced": shared.identity.exe_replaced(),
                "relayInFlight": shared.relay_in_flight.load(Ordering::SeqCst),
                "features": RELAY_FEATURES,
            });
            if let Some(obj) = body.as_object_mut() {
                obj.extend(shared.identity.json_fields());
            }
            let body = serde_json::to_vec(&body).unwrap_or_default();
            write_json_response(&mut writer, 200, "OK", &[], &body)
        }
        RouteDecision::LocalReadyz => handle_local_readyz(&mut writer, shared),
        RouteDecision::Reject403Origin => write_json_response(
            &mut writer,
            403,
            "Forbidden",
            &[],
            br#"{"error":{"message":"cross-origin data-plane request blocked","type":"invalid_request_error","code":"origin_rejected"}}"#,
        ),
        RouteDecision::Reject426Websocket => {
            if let StateReadOutcome::Valid(st) = read_child_state(&shared.paths.state_file) {
                let refused = capabilities::refused(&st.link_id, &st.api_key_id);
                // Recheck a known refusal on a fresh preflight even after WS off. A closed
                // gate never opens a socket and must not invite HTTP fallback on refusal.
                if crate::link_ws_advert::gate_open()
                    && let Ok(creds) = shared.load_live_creds()
                    && (refused || crate::link_ws_advert::advertised(&creds.link_id))
                {
                    let Some(_turn) = shared.admit_relay() else {
                        return write_draining(&mut writer);
                    };
                    return crate::link_ws::serve(&mut reader, &mut writer, &req, st.tunnel_port, creds);
                }
                if refused {
                    return write_required_refusal(&mut writer);
                }
            }
            crate::link_ws::write_upgrade_required(&mut writer)
        }
        RouteDecision::Reject404 => {
            write_json_response(&mut writer, 404, "Not Found", &[], br#"{"error":"not_found"}"#)
        }
        RouteDecision::RelayManagement => write_json_response(
            &mut writer,
            404,
            "Not Found",
            &[("Cache-Control", "no-store")],
            b"",
        ),
        RouteDecision::RelayData { auth } => {
            let Some(_turn) = shared.admit_relay() else {
                return write_draining(&mut writer);
            };
            relay_data_request(&mut reader, &mut writer, &req, shared, auth)
        }
    }
}

/// A relayed request arriving while an idle-only shutdown stops this relay: retry shortly.
fn write_draining<W: Write>(writer: &mut W) -> std::io::Result<()> {
    write_json_response(
        writer,
        503,
        "Service Unavailable",
        &[("Retry-After", "1"), ("Cache-Control", "no-store")],
        br#"{"error":"child_draining"}"#,
    )
}

fn handle_local_readyz<W: Write>(
    writer: &mut W,
    shared: &SharedServerState,
) -> std::io::Result<()> {
    let uptime = shared.started_instant.elapsed().as_secs_f64();
    let pid = std::process::id();
    let port = shared.listen_port;
    let StateReadOutcome::Valid(st) = read_child_state(&shared.paths.state_file) else {
        let body = serde_json::to_vec(&serde_json::json!({
            "service": "opencodex",
            "version": OCX_PROTOCOL_COMPAT_VERSION,
            "role": "client",
            "status": "pending",
            "uptime": uptime,
            "pid": pid,
            "port": port,
            "protocolVersion": 1,
            "link": { "state": "unavailable", "reason": "link_credential_unavailable" }
        }))
        .unwrap_or_default();
        return write_json_response(
            writer,
            503,
            "Service Unavailable",
            &[("Retry-After", "1"), ("Cache-Control", "no-store")],
            &body,
        );
    };
    let Ok(creds) = shared.load_live_creds() else {
        let body = serde_json::to_vec(&serde_json::json!({
            "service": "opencodex",
            "version": OCX_PROTOCOL_COMPAT_VERSION,
            "role": "client",
            "status": "pending",
            "uptime": uptime,
            "pid": pid,
            "port": port,
            "protocolVersion": 1,
            "link": { "state": "unavailable", "reason": "link_credential_unavailable" }
        }))
        .unwrap_or_default();
        return write_json_response(
            writer,
            503,
            "Service Unavailable",
            &[("Retry-After", "1"), ("Cache-Control", "no-store")],
            &body,
        );
    };
    match open_authenticated_upstream(st.tunnel_port, &creds, true) {
        Ok(up) => {
            if let Some(gen_val) = &up.connection_generation
                && let Ok(mut g) = shared.last_generation.lock()
            {
                *g = Some(gen_val.clone());
            }
            let link_obj = match up.connection_generation {
                Some(g) => serde_json::json!({ "state": "available", "connectionGeneration": g }),
                None => serde_json::json!({ "state": "available" }),
            };
            let body = serde_json::to_vec(&serde_json::json!({
                "service": "opencodex",
                "version": OCX_PROTOCOL_COMPAT_VERSION,
                "role": "client",
                "status": "ready",
                "uptime": uptime,
                "pid": pid,
                "port": port,
                "protocolVersion": 1,
                "link": link_obj,
            }))
            .unwrap_or_default();
            write_json_response(writer, 200, "OK", &[], &body)
        }
        Err(err) => {
            let reason = match err {
                _ if creds.requirement_refused() => capabilities::REASON,
                UpstreamError::UnsupportedRequired => capabilities::REASON,
                UpstreamError::RelayAuthFailed(_) => "link_auth_failed",
                _ => "home_unreachable",
            };
            let body = serde_json::to_vec(&serde_json::json!({
                "service": "opencodex",
                "version": OCX_PROTOCOL_COMPAT_VERSION,
                "role": "client",
                "status": "pending",
                "uptime": uptime,
                "pid": pid,
                "port": port,
                "protocolVersion": 1,
                "link": { "state": "unavailable", "reason": reason }
            }))
            .unwrap_or_default();
            write_json_response(
                writer,
                503,
                "Service Unavailable",
                &[("Retry-After", "1"), ("Cache-Control", "no-store")],
                &body,
            )
        }
    }
}

pub(crate) fn write_required_refusal(writer: &mut TcpStream) -> std::io::Result<()> {
    write_json_response(
        writer,
        503,
        "Service Unavailable",
        &[],
        br#"{"error":"unsupported required link capability","code":"link_relay_auth_failed"}"#,
    )
}

fn write_credentials_unavailable(client_writer: &mut TcpStream) -> std::io::Result<()> {
    write_json_response(
        client_writer,
        503,
        "Service Unavailable",
        &[],
        br#"{"error":"link_credential_unavailable"}"#,
    )
}

fn relay_data_request(
    client_reader: &mut BufReader<DeadlineStream>,
    client_writer: &mut TcpStream,
    req: &HttpRequestHead,
    shared: &SharedServerState,
    auth_kind: RelayAuthKind,
) -> std::io::Result<()> {
    let validated = match validate_and_sanitize_request_headers(&req.headers) {
        Ok(v) => v,
        Err(FramingError::HeadersTooLarge) => {
            return write_json_response(
                client_writer,
                431,
                "Request Header Fields Too Large",
                &[],
                br#"{"error":"link relay request headers too large"}"#,
            );
        }
        Err(_) => {
            return write_json_response(
                client_writer,
                400,
                "Bad Request",
                &[],
                br#"{"error":"link relay request headers refused"}"#,
            );
        }
    };

    let req_body = if req.method == "GET" || req.method == "HEAD" {
        Vec::new()
    } else {
        let _ = client_reader
            .get_ref()
            .get_ref()
            .set_read_timeout(Some(HEADER_AND_SSE_TIMEOUT));
        match read_bounded_body(client_reader, validated.framing, LINK_RELAY_BODY_MAX_BYTES) {
            Ok(b) => b,
            Err(e) if e.to_string().contains("body_too_large") => {
                return write_json_response(
                    client_writer,
                    413,
                    "Payload Too Large",
                    &[],
                    br#"{"error":"link relay request body too large"}"#,
                );
            }
            Err(_) => {
                return write_json_response(
                    client_writer,
                    400,
                    "Bad Request",
                    &[],
                    br#"{"error":"invalid request body"}"#,
                );
            }
        }
    };

    let StateReadOutcome::Valid(st) = read_child_state(&shared.paths.state_file) else {
        return write_credentials_unavailable(client_writer);
    };
    let Ok(creds) = shared.load_live_creds() else {
        return write_credentials_unavailable(client_writer);
    };

    let req_id = random_hex(16).unwrap_or_else(|_| "00000000000000000000000000000000".to_owned());
    let watch = response_cancel::watches(req, &req_body);
    let route = match req.path.as_str() {
        "/v1/responses" | persistent::COMPACT => DataRoute::Responses { watch },
        "/v1/catalog" => DataRoute::Catalog,
        _ => DataRoute::Other,
    };
    let limits = RequestLimits::default();
    let opened = open_authenticated_upstream_with(st.tunnel_port, &creds, false, limits, route);
    let mut upstream = match opened {
        Ok(u) => u,
        Err(UpstreamError::RelayAuthFailed(_) | UpstreamError::UnsupportedRequired) => {
            return write_json_response(
                client_writer,
                503,
                "Service Unavailable",
                &[("Retry-After", "1"), (REQUEST_ID_HEADER, &req_id)],
                br#"{"error":"link relay authentication failed","code":"link_relay_auth_failed"}"#,
            );
        }
        Err(err) => {
            // Only an authenticated answer can clear the refusal. A failed recheck
            // must not run this turn locally or advertise it as eligible for fallback.
            if creds.requirement_refused() {
                return write_required_refusal(client_writer);
            }
            let owner = crate::acp_fallback::verified_owner(req, &validated.sanitized, &creds);
            if crate::acp_fallback::try_err(
                &err,
                client_writer,
                req,
                &req_body,
                &shared.paths,
                owner,
            )? {
                return Ok(());
            }
            return write_home_unreachable(client_writer, &req_id);
        }
    };

    if let Some(gen_val) = &upstream.connection_generation
        && let Ok(mut g) = shared.last_generation.lock()
    {
        *g = Some(gen_val.clone());
    }

    if !upstream.persistent && persistent::reject_http(req, &req_body) {
        return write_json_response(
            client_writer,
            400,
            "Bad Request",
            &[("x-should-retry", "false"), (REQUEST_ID_HEADER, &req_id)],
            br#"{"error":{"type":"invalid_request_error","code":"provider_persistent_stopped","message":"This Link Home did not confirm OpenCodex Persistent support. Update Home and sync the catalog."}}"#,
        );
    }
    let _cancel = response_cancel::prepare(watch, client_writer, &upstream.writer)?;

    if std::str::from_utf8(creds.raw_token.as_slice()).is_err() {
        return write_credentials_unavailable(client_writer);
    }

    let before = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept-Encoding: identity\r\nConnection: close\r\n{LINK_RELAY_SESSION_HEADER}: {}\r\n",
        req.method, req.target, st.tunnel_port, upstream.nonce
    );
    let mut after = String::new();
    for (k, v) in &validated.sanitized {
        if k.eq_ignore_ascii_case("accept-encoding") {
            continue;
        }
        after.push_str(&format!("{k}: {v}\r\n"));
    }
    if req.method != "GET" && req.method != "HEAD" {
        after.push_str(&format!("Content-Length: {}\r\n", req_body.len()));
    }
    after.push_str("\r\n");
    let out_head = token_request_head(&before, auth_kind, creds.raw_token.as_slice(), &after);

    if creds.requirement_refused() {
        return write_required_refusal(client_writer);
    }
    let upstream_writer = upstream.writer.try_clone();
    let exchanged = exchange_heads(
        &mut upstream.writer,
        &mut upstream.reader,
        out_head.as_slice(),
        &req_body,
        || {
            if let Ok(socket) = upstream_writer {
                let _ = socket.set_read_timeout(Some(EARLY_ANSWER_TIMEOUT));
            }
        },
    );
    // An early answer's body gets the usual wait again.
    let _ = upstream
        .writer
        .set_read_timeout(Some(HEADER_AND_SSE_TIMEOUT));
    // Past `NotSent` the Home can have the request, so no failure may read as "not sent": neither a
    // retryable answer nor the local fallback above.
    let resp_head = match exchanged {
        Ok(h) => h,
        Err(ExchangeFailure::NotSent) => return write_home_unreachable(client_writer, &req_id),
        Err(ExchangeFailure::Lost) => {
            return write_lost_exchange(client_writer, &req.method, &req_id);
        }
        Err(ExchangeFailure::HeadTooLarge) => {
            return write_refused_response(
                client_writer,
                &req.method,
                &req_id,
                "link relay response headers too large",
            );
        }
    };

    let Ok(up_framing) = response_framing(resp_head.status, &req.method, &resp_head.headers) else {
        return write_refused_response(
            client_writer,
            &req.method,
            &req_id,
            "invalid upstream framing",
        );
    };

    let is_sse = is_sse_headers(&resp_head.headers);
    if !is_sse
        && let BodyFraming::ContentLength(len) = up_framing
        && len > LINK_RELAY_BODY_MAX_BYTES
    {
        return write_refused_response(
            client_writer,
            &req.method,
            &req_id,
            "link relay response body too large",
        );
    }

    let sanitized_resp = sanitize_response_headers(&resp_head.headers);
    let reason = if resp_head.reason.is_empty() {
        "OK"
    } else {
        resp_head.reason.as_str()
    };

    if req.method == "HEAD"
        || (100..200).contains(&resp_head.status)
        || resp_head.status == 204
        || resp_head.status == 304
    {
        write!(client_writer, "HTTP/1.1 {} {reason}\r\n", resp_head.status)?;
        for (k, v) in &sanitized_resp {
            write!(client_writer, "{k}: {v}\r\n")?;
        }
        write!(client_writer, "Connection: close\r\n\r\n")?;
        return client_writer.flush();
    }

    write!(client_writer, "HTTP/1.1 {} {reason}\r\n", resp_head.status)?;
    for (k, v) in &sanitized_resp {
        write!(client_writer, "{k}: {v}\r\n")?;
    }
    write!(
        client_writer,
        "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
    )?;
    client_writer.flush()?;

    let cap = (!is_sse).then_some(LINK_RELAY_BODY_MAX_BYTES);
    let _ = stream_upstream_to_chunked_client(&mut upstream.reader, client_writer, up_framing, cap);
    Ok(())
}

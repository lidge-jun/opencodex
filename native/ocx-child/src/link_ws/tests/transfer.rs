use super::*;

#[test]
fn relays_text_both_ways_with_the_link_key_and_the_coalesced_first_frame() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let first = client_frame(1, br#"{"type":"response.create"}"#);
    let mut s = session(home_port, test_limits(), "", &first);
    assert_eq!(s.status, 101);
    assert!(
        s.response
            .contains("x-codex-websocket-max-message-bytes: 8388608")
    );
    assert!(
        s.response
            .contains(&format!("sec-websocket-accept: {}", websocket_accept(KEY)))
    );
    let mut home = homes.recv().unwrap();
    let header = |n: &str| {
        home.request
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.clone())
    };
    assert_eq!(
        header("authorization").as_deref(),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    assert_eq!(header("thread-id").as_deref(), Some("thread-1"));
    assert!(header("x-opencodex-link-session").is_some());
    assert!(header("origin").is_none() && header("sec-websocket-extensions").is_none());
    let got = read_events(&mut home.stream, Role::FromClient, &home.leftover, 1);
    assert_eq!(
        got,
        vec![FrameEvent::Text(r#"{"type":"response.create"}"#.into())]
    );
    home.stream
        .write_all(&server_frame(1, b"from-home"))
        .unwrap();
    let back = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    assert_eq!(back, vec![FrameEvent::Text("from-home".into())]);
    s.codex
        .write_all(&client_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &[], 1),
        vec![FrameEvent::Close(Some(1000), String::new())]
    );
    home.stream
        .write_all(&server_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_failed_local_101_aborts_the_home_thread_and_cuts_the_home_connection() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    FAIL_101.store(true, Ordering::SeqCst);
    let s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 0, "nothing is written after a failed 101");
    assert_eq!(s.worker.join().unwrap(), Ok(()));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![],
        "the Home connection ends without a close frame"
    );
    wait_all_released();
}

#[test]
fn a_close_claim_keeps_its_deadline_through_the_workers_cleanup() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // A close bound that cannot fire during the test: only retirement can remove the entry.
    let limits = Limits {
        close_bound: Duration::from_secs(120),
        ..test_limits()
    };
    let s = session(home_port, limits, "", &[]);
    assert_eq!(s.status, 101);
    let home = homes.recv().unwrap();
    let shared = only_socket();
    let (reached_tx, reached) = mpsc::channel();
    let (release, release_rx) = mpsc::channel();
    *lock(&CLAIM_GATE) = Some((reached_tx, release_rx));
    let closer = {
        let shared = Arc::clone(&shared);
        thread::spawn(move || {
            terminate(
                &shared,
                CloseAction::Frame(1001, String::new()),
                CloseAction::Frame(1001, String::new()),
            );
        })
    };
    reached.recv().unwrap();
    // Between the claim and the first close write, both peers leave and the worker cleans up.
    home.stream.shutdown(Shutdown::Both).unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    let token = {
        let st = lock(&shared.state);
        assert!(st.cleanup_done);
        assert_eq!(st.close_io, 1);
        st.close_token
            .expect("the claimed close keeps its deadline")
    };
    assert!(
        reaper_holds(token),
        "cleanup did not retire a claimed close entry"
    );
    release.send(()).unwrap();
    closer.join().unwrap();
    assert!(lock(&shared.state).close_token.is_none());
    assert!(
        !reaper_holds(token),
        "the last close caller retires the entry"
    );
    drop(shared);
    wait_all_released();
}

#[test]
fn a_close_behind_a_blocked_data_write_returns_at_the_close_deadline() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // Default stall (300 s) and data (600 s) bounds: only the 300 ms close deadline can end this.
    let s = session(home_port, test_limits(), "", &[]);
    let _home = homes.recv().unwrap();
    let shared = only_socket();
    let writer = blocked::writer(&shared);
    let started = Instant::now();
    terminate(
        &shared,
        CloseAction::Frame(1001, String::new()),
        CloseAction::Frame(1001, String::new()),
    );
    let elapsed = started.elapsed();
    assert!(
        elapsed >= test_limits().close_bound && elapsed < Duration::from_secs(3),
        "the close waited {elapsed:?} behind the data write"
    );
    assert!(writer.join().unwrap().is_err());
    assert!(s.worker.join().unwrap().is_ok());
    drop(s.codex);
    drop(shared);
    wait_all_released();
}

#[test]
fn maximum_messages_cross_in_both_directions_at_once() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let l = test_limits();
    let mut s = session(home_port, l, "", &[]);
    let mut home = homes.recv().unwrap();
    let up = "u".repeat(l.local_message);
    let down = "d".repeat(l.home_message);
    let mut codex_writer = s.codex.try_clone().unwrap();
    let up_frame = client_frame(1, up.as_bytes());
    let codex_send = thread::spawn(move || codex_writer.write_all(&up_frame).is_ok());
    let mut home_writer = home.stream.try_clone().unwrap();
    let down_frame = server_frame(1, down.as_bytes());
    let home_send = thread::spawn(move || home_writer.write_all(&down_frame).is_ok());
    let mut home_stream = home.stream.try_clone().unwrap();
    let leftover = std::mem::take(&mut home.leftover);
    let home_read =
        thread::spawn(move || read_events(&mut home_stream, Role::FromClient, &leftover, 1));
    let at_codex = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    let at_home = home_read.join().unwrap();
    assert!(codex_send.join().unwrap() && home_send.join().unwrap());
    assert_eq!(at_codex, vec![FrameEvent::Text(down)]);
    assert_eq!(at_home, vec![FrameEvent::Text(up)]);
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn pings_during_large_messages_get_whole_pongs_between_frames() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let home = homes.recv().unwrap();
    // Codex holds off reading while the Home sends large messages and Codex pings repeatedly.
    let mut home_writer = home.stream.try_clone().unwrap();
    let big = server_frame(1, &vec![b'm'; MIB]);
    let home_send = thread::spawn(move || {
        for _ in 0..3 {
            home_writer.write_all(&big).unwrap();
        }
    });
    let pings: Vec<u8> = (0..100u8).flat_map(|i| client_frame(9, &[i])).collect();
    s.codex.write_all(&pings).unwrap();
    let events = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 103);
    home_send.join().unwrap();
    let texts: Vec<usize> = events
        .iter()
        .filter_map(|e| match e {
            FrameEvent::Text(t) => Some(t.len()),
            _ => None,
        })
        .collect();
    let pongs: Vec<Vec<u8>> = events
        .iter()
        .filter_map(|e| match e {
            FrameEvent::Pong(p) => Some(p.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, vec![MIB; 3]);
    assert_eq!(pongs, (0..100u8).map(|i| vec![i]).collect::<Vec<_>>());
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn codex_lost_while_a_write_to_it_is_blocked_ends_both_legs() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // Default write bounds: only Codex's departure can end this promptly.
    let s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    let (locked_tx, locked) = mpsc::channel();
    *lock(&DATA_LOCKED) = Some(locked_tx);
    let mut home_writer = home.stream.try_clone().unwrap();
    let flood = thread::spawn(move || {
        let message = server_frame(1, &vec![b'f'; MIB]);
        for _ in 0..64 {
            if home_writer.write_all(&message).is_err() {
                return;
            }
        }
    });
    locked.recv().unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    let mut rest = vec![0u8; 64 * KIB];
    loop {
        match home.stream.read(&mut rest) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
    // The flood is this test's own writer and may be blocked on a socket the Child has already shut down;
    // shutting our end wakes it at once (otherwise it waits for the kernel to drop the orphaned connection).
    let _ = home.stream.shutdown(Shutdown::Both);
    let _ = flood.join();
    wait_all_released();
}

#[test]
fn stop_with_writes_blocked_both_ways_on_several_sockets_ends() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut sessions = Vec::new();
    let mut floods = Vec::new();
    for _ in 0..3 {
        // Default write bounds; neither peer reads, both send.
        let s = session(home_port, test_limits(), "", &[]);
        assert_eq!(s.status, 101);
        let home = homes.recv().unwrap();
        let mut codex_writer = s.codex.try_clone().unwrap();
        floods.push(thread::spawn(move || {
            let message = client_frame(1, &vec![b'c'; MIB]);
            for _ in 0..64 {
                if codex_writer.write_all(&message).is_err() {
                    return;
                }
            }
        }));
        let mut home_writer = home.stream.try_clone().unwrap();
        floods.push(thread::spawn(move || {
            let message = server_frame(1, &vec![b'h'; MIB]);
            for _ in 0..64 {
                if home_writer.write_all(&message).is_err() {
                    return;
                }
            }
        }));
        sessions.push((s, home));
    }
    let started = Instant::now();
    stop_all();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(30),
        "stop took {elapsed:?} with writes blocked"
    );
    for (s, home) in sessions {
        assert!(s.worker.join().unwrap().is_ok());
        // The floods are this test's own writers: shutting our ends wakes them at once.
        let _ = home.stream.shutdown(Shutdown::Both);
        let _ = s.codex.shutdown(Shutdown::Both);
    }
    for f in floods {
        let _ = f.join();
    }
    wait_all_released();
    reset_registry();
}

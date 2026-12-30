use super::*;

#[test]
fn a_home_that_does_not_advertise_refuses_or_answers_a_broken_101_gets_426() {
    let _serial = lock(&SERIAL);
    reset_registry();
    for (mode, why) in [
        (HomeMode::Silent, Fallback::NotAdvertised),
        (HomeMode::Refuse, Fallback::HomeRefused),
        (HomeMode::WrongAccept, Fallback::HomeRefused),
    ] {
        let (home_port, _homes) = mock_home(mode);
        let s = session(home_port, test_limits(), "", &[]);
        assert_eq!(s.status, 426);
        assert_eq!(s.worker.join().unwrap(), Err(why));
    }
    let s = session(1, test_limits(), "", &[]);
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Preflight));
    let (home_port, _homes) = mock_home(HomeMode::Advertise);
    let s = session(
        home_port,
        test_limits(),
        "Origin: http://127.0.0.1\r\n",
        &[],
    );
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Origin));
    wait_all_released();
}

#[test]
fn binary_closes_both_legs_with_1003() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.write_all(&client_frame(2, &[1, 2, 3])).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1003),
            "binary messages are not relayed".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1003), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn codex_close_without_status_and_codex_drop_reach_the_home_as_such() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.write_all(&client_frame(8, &[])).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(None, String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    // Codex gone without a close frame: the Home connection ends without one.
    let s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn home_close_codes_are_relayed_and_a_dropped_home_is_1011() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    for code in [4401u16, 1012, 1013, 1014] {
        let mut s = session(home_port, test_limits(), "", &[]);
        let mut home = homes.recv().unwrap();
        home.stream
            .write_all(&server_frame(8, &close_payload(Some(code), "bye")))
            .unwrap();
        assert_eq!(
            read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
            vec![FrameEvent::Close(Some(code), "bye".into())]
        );
        assert_eq!(
            read_events(&mut home.stream, Role::FromClient, &[], 1),
            vec![FrameEvent::Close(Some(code), String::new())]
        );
        assert!(s.worker.join().unwrap().is_ok());
    }
    let mut s = session(home_port, test_limits(), "", &[]);
    let home = homes.recv().unwrap();
    home.stream.shutdown(Shutdown::Both).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1011),
            "home connection ended".into()
        )]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_home_message_over_the_limit_closes_codex_1011_and_the_home_1009() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(
        home_port,
        Limits {
            home_message: 1024,
            ..test_limits()
        },
        "",
        &[],
    );
    let mut home = homes.recv().unwrap();
    home.stream
        .write_all(&server_frame(1, &[b'y'; 2048]))
        .unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(Some(1011), "home message refused".into())]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1009), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn caps_refuse_and_a_slot_returns_only_after_the_home_connection_closed() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let one = Limits {
        open_sockets: 1,
        ..test_limits()
    };
    let mut first = session(home_port, one, "", &[]);
    let mut home = homes.recv().unwrap();
    let second = session(home_port, one, "", &[]);
    assert_eq!(second.status, 426);
    assert_eq!(second.worker.join().unwrap(), Err(Fallback::Cap));
    // Codex closes; the Home never answers: the slot is held until the close bound shuts it down.
    first
        .codex
        .write_all(&client_frame(8, &close_payload(Some(1000), "")))
        .unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1000), String::new())]
    );
    let mut rest = [0u8; 16];
    assert_eq!(
        home.stream.read(&mut rest).unwrap_or(0),
        0,
        "the Child ends the Home connection at the close bound"
    );
    assert!(first.worker.join().unwrap().is_ok());
    wait_all_released();
    let mem = Limits {
        memory_budget: 0,
        ..test_limits()
    };
    let refused = session(home_port, mem, "", &[]);
    assert_eq!(refused.worker.join().unwrap(), Err(Fallback::Cap));
}

#[test]
fn the_setup_deadline_ends_a_held_upgrade() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Hold);
    let s = session(
        home_port,
        Limits {
            setup: Duration::from_millis(300),
            ..test_limits()
        },
        "",
        &[],
    );
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::HomeRefused));
    drop(homes);
    wait_all_released();
}

#[test]
fn stop_closes_open_sockets_with_1001_and_refuses_new_ones() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    stop_all();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1001),
            "link websocket stopping".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    let after = session(home_port, test_limits(), "", &[]);
    assert_eq!(after.worker.join().unwrap(), Err(Fallback::Cap));
    reset_registry();
}

#[test]
fn pings_are_answered_per_hop() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    home.stream.write_all(&server_frame(9, b"hp")).unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Pong(b"hp".to_vec())]
    );
    s.codex.write_all(&client_frame(9, b"cp")).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Pong(b"cp".to_vec())]
    );
    home.stream.write_all(&server_frame(1, b"after")).unwrap();
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &[], 1),
        vec![FrameEvent::Text("after".into())]
    );
    s.codex.shutdown(Shutdown::Both).unwrap();
    assert!(s.worker.join().unwrap().is_ok());
    wait_all_released();
}

#[test]
fn a_codex_that_stops_reading_is_disconnected_by_the_write_bounds() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let limits = Limits {
        stall: Duration::from_millis(200),
        data_operation: Duration::from_millis(400),
        ..test_limits()
    };
    let s = session(home_port, limits, "", &[]);
    let home = homes.recv().unwrap();
    let (tx, started) = mpsc::channel();
    blocked::stall_next(tx);
    let size = if cfg!(windows) { KIB } else { MIB };
    #[cfg(windows)]
    let begin = Instant::now();
    let flood = blocked::flood(&home.stream, move || server_frame(1, &vec![b'z'; size]));
    started
        .recv_timeout(blocked::TEST_BOUND)
        .expect("no complete input frame");
    // Codex never reads: the write toward it stalls, the operation bound shuts both legs down.
    blocked::finish_flood(s, home, flood);
    #[cfg(windows)]
    assert!(begin.elapsed() >= limits.stall);
    wait_all_released();
}

#[test]
fn a_home_close_while_the_worker_is_blocked_writing_ends_within_the_close_bound() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    // The Home stops reading; Codex floods until the worker blocks writing to the Home.
    s.codex.set_read_timeout(Some(blocked::TEST_BOUND)).unwrap();
    let flood = blocked::flood(&s.codex, || client_frame(1, &vec![b'q'; MIB]));
    home.stream
        .write_all(&server_frame(8, &close_payload(Some(4000), "home")))
        .unwrap();
    let events = read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1);
    assert_eq!(events, vec![FrameEvent::Close(Some(4000), "home".into())]);
    blocked::finish_flood(s, home, flood);
    wait_all_released();
}

#[test]
fn a_stop_between_the_101_and_the_start_aborts_and_releases_the_home_thread() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    *lock(&BEFORE_START) = Some(stop_all_without_join);
    let mut s = session(home_port, test_limits(), "", &[]);
    let mut home = homes.recv().unwrap();
    assert_eq!(s.status, 101);
    assert_eq!(
        read_events(&mut s.codex, Role::FromServer, &s.codex_leftover, 1),
        vec![FrameEvent::Close(
            Some(1001),
            "link websocket stopping".into()
        )]
    );
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![FrameEvent::Close(Some(1001), String::new())]
    );
    assert!(s.worker.join().unwrap().is_ok());
    *lock(&BEFORE_START) = None;
    wait_all_released();
    reset_registry();
}

/// The registry half of stop_all (used inside the start hook, where joining the reaper would wait on this socket).
fn stop_all_without_join() {
    let (m, _) = registry();
    lock(m).stopping = true;
}

/// `stop_owned_daemon` (detach, restart, sync) waits 3 s for the port to close; the link WebSocket's share
/// of a stop must leave room for the listener to close and the process to exit.
const DETACH_WAIT: Duration = Duration::from_secs(3);

#[test]
fn a_stop_with_a_codex_that_does_not_read_ends_well_inside_detachs_wait() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    // The default limits: a 5 s close bound, 300 s stall, 600 s data operations.
    let s = session(home_port, LIMITS, "", &[]);
    assert_eq!(s.status, 101);
    let _home = homes.recv().unwrap();
    let shared = only_socket();
    let writer = blocked::writer(&shared);
    drop(shared);
    let started = Instant::now();
    stop_all();
    let elapsed = started.elapsed();
    assert!(
        elapsed < DETACH_WAIT - Duration::from_secs(1),
        "stop took {elapsed:?}; detach gives up after {DETACH_WAIT:?}"
    );
    assert!(writer.join().unwrap().is_err());
    assert!(s.worker.join().unwrap().is_ok());
    drop(s.codex);
    wait_all_released();
    reset_registry();
}

#[test]
fn a_failed_thread_spawn_answers_426_and_closes_the_home_connection() {
    let _serial = lock(&SERIAL);
    reset_registry();
    let (home_port, homes) = mock_home(HomeMode::Advertise);
    FAIL_SPAWN.store(true, Ordering::SeqCst);
    let s = session(home_port, test_limits(), "", &[]);
    assert_eq!(s.status, 426);
    assert_eq!(s.worker.join().unwrap(), Err(Fallback::Unavailable));
    let mut home = homes.recv().unwrap();
    assert_eq!(
        read_events(&mut home.stream, Role::FromClient, &home.leftover, 1),
        vec![]
    );
    wait_all_released();
}

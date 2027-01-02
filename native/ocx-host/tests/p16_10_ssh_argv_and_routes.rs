use ocx_host::link_supervisor::route_select::{
    ForwardGrantVerdict, RouteOutcomeClass, aggregate_route_class, compose_grant_tap,
    parse_forward_grant, route_cooldown_ms, route_outcome_of_stderr, ssh_line_classifies,
};
use ocx_host::link_supervisor::ssh_argv::{
    ExecArgvOptions, ExplicitRoute, ExplicitRouteRefusal, ProbeArgvOptions, RouteProbeArgvOptions,
    SshLogLevel, TunnelArgvOptions, TunnelDirection, WINDOWS_OS_PROBE, WindowsProbeArgvOptions,
    build_exec_argv, build_fingerprint_argv, build_probe_argv, build_route_probe_argv,
    build_tunnel_argv, build_windows_probe_argv, check_explicit_route, explicit_route_ssh_options,
    quote_remote,
};
use ocx_host::link_supervisor::tunnel_state::{
    CLIENT_TUNNEL_RETRY_POLICY, FAILED_AFTER_MS, HOME_TUNNEL_RETRY_POLICY, StderrClass,
    TunnelEvent, TunnelFailure, TunnelFailureDetail, TunnelState, classify_ssh_stderr,
    due_for_spawn, failed_retry_delay_ms, failed_spawn_tunnel, next_delay_ms, reduce_tunnel,
};

const KNOWN_HOSTS: &str = "/tmp/ocx-explicit-route/known_hosts";

fn sample_route(identity_file: Option<&str>) -> ExplicitRoute {
    ExplicitRoute {
        proxy_command: "/usr/local/bin/pen pipe --node 7f3a9c --noise noise-pub-7f3a9c 22"
            .to_owned(),
        user: "alice".to_owned(),
        port: 22,
        identity_file: identity_file.map(str::to_owned),
    }
}

#[test]
fn ssh_argv_exact_parity_without_and_with_explicit_route() {
    let tunnel = build_tunnel_argv(&TunnelArgvOptions {
        alias: "pen-7f3a9c",
        destination: None,
        direction: TunnelDirection::R,
        bind_port: 19002,
        target_port: 19001,
        known_hosts_file: KNOWN_HOSTS,
        log_level: SshLogLevel::Error,
        route: None,
    })
    .unwrap();
    assert_eq!(
        tunnel,
        vec![
            "ssh",
            "-N",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "HostKeyAlias=pen-7f3a9c",
            "-o",
            "UserKnownHostsFile=/tmp/ocx-explicit-route/known_hosts",
            "-o",
            "HashKnownHosts=no",
            "-o",
            "GlobalKnownHostsFile=none",
            "-o",
            "KnownHostsCommand=none",
            "-o",
            "VerifyHostKeyDNS=no",
            "-o",
            "CheckHostIP=no",
            "-o",
            "UpdateHostKeys=no",
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
            "-o",
            "PermitLocalCommand=no",
            "-o",
            "LogLevel=ERROR",
            "-o",
            "ExitOnForwardFailure=yes",
            "-R",
            "127.0.0.1:19002:127.0.0.1:19001",
            "--",
            "pen-7f3a9c",
        ]
    );

    let route = sample_route(Some("/home/alice/.ssh/ocx_link_ed25519"));
    let keyed = build_tunnel_argv(&TunnelArgvOptions {
        alias: "pen-7f3a9c",
        destination: None,
        direction: TunnelDirection::L,
        bind_port: 20100,
        target_port: 10100,
        known_hosts_file: "/tmp/path with spaces/known_hosts",
        log_level: SshLogLevel::Debug1,
        route: Some(&route),
    })
    .unwrap();
    assert_eq!(&keyed[0..5], ["ssh", "-N", "-T", "-F", "none"]);
    assert!(keyed.contains(&"UserKnownHostsFile=\"/tmp/path with spaces/known_hosts\"".to_owned()));
    assert!(keyed.contains(&"LogLevel=DEBUG1".to_owned()));
    assert!(keyed.contains(&format!("ProxyCommand={}", route.proxy_command)));
    assert!(keyed.contains(&"ProxyUseFdpass=no".to_owned()));
    assert!(keyed.contains(&"IdentitiesOnly=yes".to_owned()));
    assert!(keyed.contains(&"IdentityAgent=none".to_owned()));
    assert!(keyed.contains(&"IdentityFile=/home/alice/.ssh/ocx_link_ed25519".to_owned()));
    assert_eq!(
        &keyed[keyed.len() - 4..],
        ["-L", "127.0.0.1:20100:127.0.0.1:10100", "--", "pen-7f3a9c"]
    );

    let exec = build_exec_argv(&ExecArgvOptions {
        alias: "beta.example.test",
        destination: Some("jump-route.example.test"),
        argv: &["sh", "it's ready"],
        known_hosts_file: KNOWN_HOSTS,
        route: None,
    })
    .unwrap();
    assert!(exec.contains(&"HostKeyAlias=beta.example.test".to_owned()));
    assert!(exec.contains(&"ClearAllForwardings=yes".to_owned()));
    assert_eq!(
        &exec[exec.len() - 3..],
        ["--", "jump-route.example.test", "sh 'it'\"'\"'s ready'"]
    );

    let probe = build_probe_argv(&ProbeArgvOptions {
        alias: "gamma.example.test",
        temp_known_hosts_file: KNOWN_HOSTS,
        route: None,
    })
    .unwrap();
    assert!(probe.contains(&"StrictHostKeyChecking=accept-new".to_owned()));
    assert_eq!(probe.last().unwrap(), "echo ocx-link-probe");

    let rprobe = build_route_probe_argv(&RouteProbeArgvOptions {
        alias: "gamma.example.test",
        destination: "lan-gamma",
        known_hosts_file: KNOWN_HOSTS,
        route: None,
    })
    .unwrap();
    assert!(rprobe.contains(&"StrictHostKeyChecking=yes".to_owned()));
    assert!(rprobe.contains(&"HostKeyAlias=gamma.example.test".to_owned()));
    assert_eq!(
        &rprobe[rprobe.len() - 3..],
        ["--", "lan-gamma", "echo ocx-link-probe"]
    );

    let win = build_windows_probe_argv(&WindowsProbeArgvOptions {
        alias: "win.example.test",
        destination: None,
        known_hosts_file: KNOWN_HOSTS,
        route: None,
    })
    .unwrap();
    assert_eq!(win.last().unwrap(), WINDOWS_OS_PROBE);
    assert_eq!(
        build_fingerprint_argv(KNOWN_HOSTS).unwrap(),
        vec!["ssh-keygen", "-l", "-f", KNOWN_HOSTS]
    );
}

#[test]
fn ssh_argv_rejects_injection_and_invalid_routes() {
    for bad_alias in ["-oProxyCommand=x", "", "alpha beta", "alpha\nbeta"] {
        assert!(
            build_tunnel_argv(&TunnelArgvOptions {
                alias: bad_alias,
                destination: None,
                direction: TunnelDirection::R,
                bind_port: 19002,
                target_port: 19001,
                known_hosts_file: KNOWN_HOSTS,
                log_level: SshLogLevel::Error,
                route: None,
            })
            .is_err()
        );
    }
    for bad_kh in [
        "none",
        "relative/known_hosts",
        "~/k",
        "/tmp/%h/known_hosts",
        "/tmp/${HOME}/k",
        "/tmp/\"quoted\"/known_hosts",
        "/tmp/bad\nline/known_hosts",
    ] {
        assert!(build_fingerprint_argv(bad_kh).is_err());
    }
    #[cfg(unix)]
    {
        assert!(build_fingerprint_argv("C:/tmp/known_hosts").is_err());
        assert!(build_fingerprint_argv(r"C:\tmp\known_hosts").is_err());
    }
    for bad_cmd in [
        "pen pipe 22",
        "/usr/bin/pen pipe %h %p",
        "/usr/bin/pen pipe; touch /tmp/x",
        "/usr/bin/pen $(id)",
        "/usr/bin/pen `id`",
        "/usr/bin/pen =sh",
        "/usr/bin/pen  pipe",
    ] {
        let err = check_explicit_route(&ExplicitRoute {
            proxy_command: bad_cmd.to_owned(),
            user: "alice".to_owned(),
            port: 22,
            identity_file: None,
        })
        .unwrap_err();
        assert_eq!(err.reason, ExplicitRouteRefusal::ProxyCommandForm);
    }
    for bad_id in ["/home/alice/../root/id", "/home/alice/.ssh/", "/", "rel/id"] {
        let err = check_explicit_route(&ExplicitRoute {
            proxy_command: "/usr/bin/nc".to_owned(),
            user: "alice".to_owned(),
            port: 22,
            identity_file: Some(bad_id.to_owned()),
        })
        .unwrap_err();
        assert_eq!(err.reason, ExplicitRouteRefusal::IdentityFileForm);
    }
    let route = sample_route(None);
    assert!(
        build_tunnel_argv(&TunnelArgvOptions {
            alias: "pen-a",
            destination: Some("pen-b"),
            direction: TunnelDirection::R,
            bind_port: 19002,
            target_port: 19001,
            known_hosts_file: KNOWN_HOSTS,
            log_level: SshLogLevel::Error,
            route: Some(&route),
        })
        .is_err()
    );
    assert_eq!(
        explicit_route_ssh_options(&route).unwrap(),
        vec![
            "-o",
            &format!("ProxyCommand={}", route.proxy_command),
            "-o",
            "ProxyUseFdpass=no",
            "-o",
            "User=alice",
            "-o",
            "Port=22",
        ]
    );
    assert!(quote_remote(&["bash", "-c", "id"]).is_err());
    assert!(quote_remote(&["sh", "bad\0arg"]).is_err());
    assert_eq!(
        quote_remote(&[
            "powershell.exe",
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            "QQBCAA==",
        ])
        .unwrap(),
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand QQBCAA=="
    );
}

#[test]
fn route_selection_and_tunnel_state_match_ts_policies() {
    assert_eq!(
        classify_ssh_stderr("Host key verification failed."),
        StderrClass::Hostkey
    );
    assert_eq!(
        classify_ssh_stderr("Permission denied (publickey)."),
        StderrClass::Auth
    );
    assert_eq!(
        classify_ssh_stderr("Error: remote port forwarding failed for listen port 20100"),
        StderrClass::RemoteForward
    );
    assert_eq!(
        classify_ssh_stderr("bind [127.0.0.1]:20100: Address already in use"),
        StderrClass::Forward
    );
    assert_eq!(
        classify_ssh_stderr("ssh: connect to host x port 22: Connection refused"),
        StderrClass::Network
    );
    assert_eq!(classify_ssh_stderr("unexpected text"), StderrClass::Unknown);

    assert_eq!(next_delay_ms(1, 0.0), 800);
    assert_eq!(next_delay_ms(1, 1.0), 1200);
    assert_eq!(next_delay_ms(6, 0.5), 30_000);
    assert_eq!(
        failed_retry_delay_ms(TunnelFailure::Timeout, 4, Some(&HOME_TUNNEL_RETRY_POLICY)),
        Some(60_000)
    );
    assert_eq!(
        failed_retry_delay_ms(TunnelFailure::Auth, 0, Some(&HOME_TUNNEL_RETRY_POLICY)),
        Some(300_000)
    );
    assert_eq!(
        failed_retry_delay_ms(TunnelFailure::Hostkey, 0, Some(&HOME_TUNNEL_RETRY_POLICY)),
        None
    );
    assert_eq!(
        (0..=3)
            .map(|r| {
                failed_retry_delay_ms(TunnelFailure::Timeout, r, Some(&CLIENT_TUNNEL_RETRY_POLICY))
            })
            .collect::<Vec<_>>(),
        vec![Some(60_000), Some(120_000), Some(240_000), Some(300_000)]
    );

    let rf = reduce_tunnel(
        &TunnelState::Connected { since: 0 },
        TunnelEvent::Exit {
            now: 1_000,
            stderr_class: StderrClass::RemoteForward,
        },
        0.5,
        Some(&CLIENT_TUNNEL_RETRY_POLICY),
    );
    assert_eq!(
        rf,
        TunnelState::Failed {
            since: 1_000,
            reason: TunnelFailure::Forward,
            retry_at: Some(61_000),
            in_flight: Some(false),
            retries: None,
            detail: Some(TunnelFailureDetail::RemoteForwardConflict),
        }
    );
    assert!(!due_for_spawn(&rf, 60_999));
    assert!(due_for_spawn(&rf, 61_000));
    let retry_spawn_fail = failed_spawn_tunnel(
        Some(&rf),
        TunnelFailure::Forward,
        61_000,
        Some(&CLIENT_TUNNEL_RETRY_POLICY),
    );
    assert_eq!(
        retry_spawn_fail,
        TunnelState::Failed {
            since: 1_000,
            reason: TunnelFailure::Forward,
            retry_at: Some(181_000),
            in_flight: Some(false),
            retries: Some(1),
            detail: Some(TunnelFailureDetail::RemoteForwardConflict),
        }
    );

    let timed_out = reduce_tunnel(
        &TunnelState::Connecting { since: 500 },
        TunnelEvent::Tick {
            now: 500 + FAILED_AFTER_MS,
        },
        0.5,
        None,
    );
    assert_eq!(
        timed_out,
        TunnelState::Failed {
            since: 500 + FAILED_AFTER_MS,
            reason: TunnelFailure::Timeout,
            retry_at: None,
            in_flight: None,
            retries: None,
            detail: None,
        }
    );

    assert_eq!(
        route_cooldown_ms(RouteOutcomeClass::Forward, 3, 0.5),
        60_000
    );
    assert_eq!(route_cooldown_ms(RouteOutcomeClass::Auth, 3, 0.5), 300_000);
    assert_eq!(
        route_cooldown_ms(RouteOutcomeClass::Hostkey, 1, 0.5),
        600_000
    );
    assert_eq!(
        route_outcome_of_stderr("Warning: remote port forwarding failed for listen port 19002"),
        RouteOutcomeClass::Forward
    );
    assert_eq!(
        aggregate_route_class(&[
            Some(RouteOutcomeClass::Hostkey),
            Some(RouteOutcomeClass::Hostkey)
        ]),
        StderrClass::Hostkey
    );
    assert_eq!(
        aggregate_route_class(&[
            Some(RouteOutcomeClass::Hostkey),
            Some(RouteOutcomeClass::Auth)
        ]),
        StderrClass::Auth
    );
    assert_eq!(
        aggregate_route_class(&[Some(RouteOutcomeClass::Hostkey), None]),
        StderrClass::Network
    );

    let grant_line =
        "debug1: remote forward success for: listen 127.0.0.1:19002, connect 127.0.0.1:19001\r";
    assert_eq!(
        parse_forward_grant(grant_line, 19002, 19001),
        Some(ForwardGrantVerdict::Granted)
    );
    assert_eq!(parse_forward_grant(grant_line, 19003, 19001), None);

    let mut seen = Vec::new();
    let mut tap = compose_grant_tap(19002, 19001, |v| seen.push(v), None::<fn(&str) -> bool>);
    assert!(!tap(
        "debug1: connect_next: connect to 127.0.0.1 port 19001: Connection refused"
    ));
    assert!(!tap(grant_line));
    assert!(tap("Host key verification failed."));
    drop(tap);
    assert_eq!(seen, vec![ForwardGrantVerdict::Granted]);

    // P1-5: Connection closed by remote host is ERROR-level (classifies), while address+port lines are verbose.
    assert!(ssh_line_classifies("Connection closed by remote host."));
    assert!(ssh_line_classifies(
        "Connection to 10.0.0.1 closed by remote host."
    ));
    assert!(!ssh_line_classifies(
        "Connection closed by 10.0.0.1 port 22"
    ));
    assert!(!ssh_line_classifies(
        "Connection reset by 10.0.0.1 port 2222"
    ));
}

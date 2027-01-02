#![forbid(unsafe_code)]

use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

use ocx_host::config::{
    CliArgs, HostConfig, load_or_create_admin_token, resolve_opencodex_home,
    service_managed_from_env,
};
use ocx_host::lease::WriterLease;
use ocx_host::lifecycle::{EXIT_CLI_USAGE, EXIT_ERROR, EXIT_OK, ShutdownSignal};
use ocx_host::secret::{SecretString, install_redacting_panic_hook, redact_text};
use ocx_host::security::resolve_loopback_bind_ip;
use ocx_host::{HostState, start_server};
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> ExitCode {
    install_redacting_panic_hook();

    let args = match CliArgs::parse_from(env::args()) {
        Ok(parsed) => parsed,
        Err(msg) => {
            eprintln!("ocx-host: {}", redact_text(&msg));
            return ExitCode::from(EXIT_CLI_USAGE);
        }
    };

    if args.show_help {
        println!("Usage: ocx-host [start] [--port <port>] [--host <hostname>]");
        return ExitCode::from(EXIT_OK);
    }

    let home = resolve_opencodex_home();
    let config = match HostConfig::load_from_home(&home) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!(
                "ocx-host: failed to load config.json: {}",
                redact_text(&err.to_string())
            );
            return ExitCode::from(EXIT_ERROR);
        }
    };

    let hostname = args.hostname.unwrap_or_else(|| config.hostname.clone());
    let port = args.port.or(config.port).unwrap_or(0);
    if let Err(err) = resolve_loopback_bind_ip(&hostname) {
        eprintln!(
            "ocx-host: failed to start on {hostname}:{port}: {}",
            redact_text(&err.to_string())
        );
        return ExitCode::from(EXIT_ERROR);
    }

    // Acquire exclusive WriterLease BEFORE loading/creating/repairing admin-api-token
    // or hardening home permissions, so a losing process performs zero byte mutation
    // on an already-owned home (matching TS `src/server/index.ts`).
    let lease = match WriterLease::acquire(&home) {
        Ok(lease) => lease,
        Err(err) => {
            eprintln!(
                "ocx-host: failed to acquire home lease: {}",
                redact_text(&err.to_string())
            );
            return ExitCode::from(EXIT_ERROR);
        }
    };

    let env_token = ocx_host::config::admin_token_from_env();
    let admin_token = match load_or_create_admin_token(
        &home,
        env_token.as_ref().map(SecretString::expose_secret),
    ) {
        Ok(token) => token,
        Err(err) => {
            drop(lease);
            eprintln!(
                "ocx-host: failed to load/create admin-api-token: {}",
                redact_text(&err.to_string())
            );
            return ExitCode::from(EXIT_ERROR);
        }
    };

    let state = HostState::new(config, home, admin_token, port);
    state.attach_writer_lease(lease);
    let server = match start_server(state, &hostname, port).await {
        Ok(s) => s,
        Err(err) => {
            eprintln!(
                "ocx-host: failed to start on {hostname}:{port}: {}",
                redact_text(&err.to_string())
            );
            return ExitCode::from(EXIT_ERROR);
        }
    };

    let actual_port = server.port();
    let ready_line = serde_json::json!({
        "port": actual_port,
        "url": server.base_url(),
        "pid": std::process::id(),
    });
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "READY {ready_line}");
    let _ = stdout.flush();
    drop(stdout);

    let (sig_tx, sig_rx) = mpsc::channel::<ShutdownSignal>(8);
    #[expect(
        clippy::disallowed_methods,
        reason = "Signal forwarder is aborted immediately after run_until_signals returns"
    )]
    let signal_task = tokio::spawn(forward_shutdown_signals(sig_tx));

    let service_managed = service_managed_from_env();
    let is_darwin = cfg!(target_os = "macos");
    let code = server
        .run_until_signals(sig_rx, service_managed, is_darwin)
        .await;
    signal_task.abort();
    let _ = signal_task.await;
    code
}

async fn forward_shutdown_signals(tx: mpsc::Sender<ShutdownSignal>) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigint = signal(SignalKind::interrupt()).ok();
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let mut sighup = signal(SignalKind::hangup()).ok();
        loop {
            let next = tokio::select! {
                _ = async {
                    if let Some(ref mut s) = sigint {
                        s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => ShutdownSignal::SigInt,
                _ = async {
                    if let Some(ref mut s) = sigterm {
                        s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => ShutdownSignal::SigTerm,
                _ = async {
                    if let Some(ref mut s) = sighup {
                        s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => ShutdownSignal::SigHup,
            };
            if tx.send(next).await.is_err() {
                break;
            }
        }
    }
    #[cfg(not(unix))]
    {
        loop {
            if tokio::signal::ctrl_c().await.is_err() {
                break;
            }
            if tx.send(ShutdownSignal::SigInt).await.is_err() {
                break;
            }
        }
    }
}

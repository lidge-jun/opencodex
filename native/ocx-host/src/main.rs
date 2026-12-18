#![forbid(unsafe_code)]

use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

use ocx_host::config::{
    CliArgs, HostConfig, load_or_create_admin_token, resolve_opencodex_home,
};
use ocx_host::{HostState, start_server};

#[tokio::main]
async fn main() -> ExitCode {
    let args = match CliArgs::parse_from(env::args()) {
        Ok(parsed) => parsed,
        Err(msg) => {
            eprintln!("ocx-host: {msg}");
            return ExitCode::from(2);
        }
    };

    if args.show_help {
        println!("Usage: ocx-host [start] [--port <port>] [--host <hostname>]");
        return ExitCode::SUCCESS;
    }

    let home = resolve_opencodex_home();
    let config = match HostConfig::load_from_home(&home) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("ocx-host: failed to load config.json: {err}");
            return ExitCode::from(1);
        }
    };

    let env_token = env::var("OPENCODEX_ADMIN_AUTH_TOKEN").ok();
    let admin_token = match load_or_create_admin_token(&home, env_token.as_deref()) {
        Ok(token) => token,
        Err(err) => {
            eprintln!("ocx-host: failed to load/create admin-api-token: {err}");
            return ExitCode::from(1);
        }
    };

    let hostname = args
        .hostname
        .unwrap_or_else(|| config.hostname.clone());
    let port = args.port.or(config.port).unwrap_or(0);

    let state = HostState::new(config, home, admin_token, port);
    let server = match start_server(state, &hostname, port).await {
        Ok(s) => s,
        Err(err) => {
            eprintln!("ocx-host: failed to bind {hostname}:{port}: {err}");
            return ExitCode::from(1);
        }
    };

    let actual_port = server.port();
    let ready_line = serde_json::json!({
        "port": actual_port,
        "url": format!("http://127.0.0.1:{actual_port}"),
        "pid": std::process::id(),
    });
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "READY {ready_line}");
    let _ = stdout.flush();
    drop(stdout);

    wait_for_shutdown_signal().await;
    server.shutdown().await;
    ExitCode::SUCCESS
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

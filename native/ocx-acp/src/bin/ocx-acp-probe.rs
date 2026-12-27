#![forbid(unsafe_code)]

//! Command-line access to the quota probe and the account pool selector. Each command
//! prints one JSON object on stdout.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use ocx_acp::{ANTIGRAVITY_PROVIDER, AntigravityUsageProbe, PoolSelectionRequest, select_account};
use serde::Serialize;

const USAGE: &str = "\
Usage:
  ocx-acp-probe usage --provider antigravity [--profile <dir>]
      Check one account and print its UnifiedAccountQuota. A failed check also exits 0
      and is reported in \"status\". OPENCODEX_AGY_BIN names another agy executable.
  ocx-acp-probe select
      Read a PoolSelectionRequest from stdin and print the PoolSelectionDecision.

Exit codes: 0 when JSON was printed, 2 for invalid arguments or input, 1 otherwise.";

const AGY_BIN_ENV: &str = "OPENCODEX_AGY_BIN";
const MAX_REQUEST_BYTES: u64 = 4 * 1024 * 1024;

enum Failure {
    Invalid(String),
    Runtime(String),
}

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    Usage { profile: Option<PathBuf> },
    Select,
}

fn main() -> ExitCode {
    let result = parse_args(std::env::args_os().skip(1)).and_then(run);
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure::Invalid(message)) => {
            eprintln!("ocx-acp-probe: {message}\n\n{USAGE}");
            ExitCode::from(2)
        }
        Err(Failure::Runtime(message)) => {
            eprintln!("ocx-acp-probe: {message}");
            ExitCode::FAILURE
        }
    }
}

fn parse_args(mut args: impl Iterator<Item = OsString>) -> Result<Command, Failure> {
    let invalid = |message: &str| Failure::Invalid(message.to_string());
    let command = args
        .next()
        .ok_or_else(|| invalid("a command is required"))?;
    match command.to_str() {
        Some("-h" | "--help") => Ok(Command::Help),
        Some("select") => match args.next() {
            None => Ok(Command::Select),
            Some(_) => Err(invalid("select takes no arguments")),
        },
        Some("usage") => {
            let mut provider = None;
            let mut profile = None;
            while let Some(flag) = args.next() {
                let slot = match flag.to_str() {
                    Some("--provider") => &mut provider,
                    Some("--profile") => &mut profile,
                    _ => return Err(invalid("unknown usage argument")),
                };
                let value = args
                    .next()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| invalid("a usage flag has no value"))?;
                if slot.replace(value).is_some() {
                    return Err(invalid("a usage flag was given twice"));
                }
            }
            if provider.as_deref().and_then(|p| p.to_str()) != Some(ANTIGRAVITY_PROVIDER) {
                return Err(invalid("usage needs --provider antigravity"));
            }
            Ok(Command::Usage {
                profile: profile.map(PathBuf::from),
            })
        }
        _ => Err(invalid("unknown command")),
    }
}

fn run(command: Command) -> Result<(), Failure> {
    match command {
        Command::Help => print_line(USAGE),
        Command::Usage { profile } => {
            let mut probe = AntigravityUsageProbe::new(agy_binary()?, opencodex_home());
            probe.profile = profile;
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|_| Failure::Runtime("the async runtime did not start".to_string()))?;
            // Dropping the unfinished check kills the CLI and removes its workspace.
            let quota = runtime.block_on(async {
                tokio::select! {
                    // Polled in order, so the signal handlers exist before the CLI starts.
                    biased;
                    () = stop_requested() => Err(Failure::Runtime("interrupted".to_string())),
                    quota = probe.run() => Ok(quota),
                }
            })?;
            print_json(&quota)
        }
        Command::Select => {
            let mut input = Vec::new();
            std::io::stdin()
                .take(MAX_REQUEST_BYTES + 1)
                .read_to_end(&mut input)
                .map_err(|_| Failure::Runtime("stdin could not be read".to_string()))?;
            if input.len() as u64 > MAX_REQUEST_BYTES {
                return Err(Failure::Invalid("the request is too large".to_string()));
            }
            // Report the position only: a parse error can quote account ids.
            let request: PoolSelectionRequest = serde_json::from_slice(&input).map_err(|err| {
                Failure::Invalid(format!(
                    "invalid selection request at line {} column {}",
                    err.line(),
                    err.column()
                ))
            })?;
            let decision =
                select_account(&request).map_err(|err| Failure::Invalid(err.to_string()))?;
            print_json(&decision)
        }
    }
}

/// Resolve when this process is asked to stop. Without a signal handler, never.
async fn stop_requested() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let kinds = [
            SignalKind::hangup(),
            SignalKind::interrupt(),
            SignalKind::terminate(),
        ];
        if let [Ok(mut hangup), Ok(mut interrupt), Ok(mut terminate)] = kinds.map(signal) {
            tokio::select! {
                _ = hangup.recv() => {}
                _ = interrupt.recv() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    #[cfg(not(unix))]
    if tokio::signal::ctrl_c().await.is_ok() {
        return;
    }
    std::future::pending().await
}

/// The override has to be absolute, so that it never depends on the working directory.
fn agy_binary() -> Result<PathBuf, Failure> {
    match std::env::var_os(AGY_BIN_ENV).filter(|value| !value.is_empty()) {
        None => Ok(PathBuf::from("agy")),
        Some(path) if PathBuf::from(&path).is_absolute() => Ok(PathBuf::from(path)),
        Some(_) => Err(Failure::Invalid(format!(
            "{AGY_BIN_ENV} must be an absolute path"
        ))),
    }
}

fn opencodex_home() -> PathBuf {
    let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    var("OPENCODEX_HOME").map(PathBuf::from).unwrap_or_else(|| {
        var("HOME")
            .or_else(|| var("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(".opencodex")
    })
}

fn print_json(value: &impl Serialize) -> Result<(), Failure> {
    let line = serde_json::to_string(value)
        .map_err(|_| Failure::Runtime("the result could not be encoded".to_string()))?;
    print_line(&line)
}

fn print_line(line: &str) -> Result<(), Failure> {
    writeln!(std::io::stdout(), "{line}")
        .map_err(|_| Failure::Runtime("stdout could not be written".to_string()))
}

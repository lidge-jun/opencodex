#![forbid(unsafe_code)]

//! Command-line access to the quota probe and the account pool selector. Each command
//! prints one JSON object on stdout.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use ocx_acp::{
    ANTIGRAVITY_PROVIDER, AntigravityUsageProbe, CLAUDE_PROVIDER, CODEX_PROVIDER, ClaudeUsageProbe,
    CodexUsageProbe, GROK_PROVIDER, GrokUsageProbe, MUSE_PROVIDER, MuseUsageProbe,
    PoolSelectionRequest, UnifiedAccountQuota, select_account,
};
use serde::Serialize;

const USAGE: &str = "\
Usage:
  ocx-acp-probe usage --provider <name> [--profile <dir>]
      Check one account and print its UnifiedAccountQuota. A failed check also exits 0
      and is reported in \"status\". Providers and the directory a profile stands for:
        antigravity  an Antigravity profile
        claude       CLAUDE_CONFIG_DIR
        codex        CODEX_HOME
        grok         GROK_HOME
        muse         the home directory Muse runs with
      OPENCODEX_AGY_BIN, OPENCODEX_CLAUDE_BIN, OPENCODEX_CODEX_BIN and OPENCODEX_MUSE_BIN
      name another executable by its absolute path.
  ocx-acp-probe select
      Read a PoolSelectionRequest from stdin and print the PoolSelectionDecision.

Exit codes: 0 when JSON was printed, 2 for invalid arguments or input, 1 otherwise.";

const MAX_REQUEST_BYTES: u64 = 4 * 1024 * 1024;

enum Failure {
    Invalid(String),
    Runtime(String),
}

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    Usage {
        provider: Provider,
        profile: Option<PathBuf>,
    },
    Select,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Provider {
    Antigravity,
    Claude,
    Codex,
    Grok,
    Muse,
}

impl Provider {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            ANTIGRAVITY_PROVIDER => Some(Self::Antigravity),
            CLAUDE_PROVIDER => Some(Self::Claude),
            CODEX_PROVIDER => Some(Self::Codex),
            GROK_PROVIDER => Some(Self::Grok),
            MUSE_PROVIDER => Some(Self::Muse),
            _ => None,
        }
    }

    async fn check(self, profile: Option<PathBuf>) -> Result<UnifiedAccountQuota, Failure> {
        let home = opencodex_home();
        Ok(match self {
            Self::Antigravity => {
                let binary = cli_binary("OPENCODEX_AGY_BIN", "agy")?;
                let mut probe = AntigravityUsageProbe::new(binary, home);
                probe.profile = profile;
                probe.run().await
            }
            Self::Claude => {
                let binary = cli_binary("OPENCODEX_CLAUDE_BIN", "claude")?;
                let mut probe = ClaudeUsageProbe::new(binary, home);
                probe.settings.profile = profile;
                probe.run().await
            }
            Self::Codex => {
                let binary = cli_binary("OPENCODEX_CODEX_BIN", "codex")?;
                let mut probe = CodexUsageProbe::new(binary, home);
                probe.settings.profile = profile;
                probe.run().await
            }
            Self::Muse => {
                let binary = cli_binary("OPENCODEX_MUSE_BIN", "muse")?;
                let mut probe = MuseUsageProbe::new(binary, home);
                probe.settings.profile = profile;
                probe.run().await
            }
            Self::Grok => {
                let mut probe = GrokUsageProbe::new();
                probe.profile = profile;
                probe.run().await
            }
        })
    }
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
            let provider = provider
                .as_deref()
                .and_then(|name| Provider::from_name(name.to_str()?))
                .ok_or_else(|| invalid("usage needs --provider with a known provider"))?;
            Ok(Command::Usage {
                provider,
                profile: profile.map(PathBuf::from),
            })
        }
        _ => Err(invalid("unknown command")),
    }
}

fn run(command: Command) -> Result<(), Failure> {
    match command {
        Command::Help => print_line(USAGE),
        Command::Usage { provider, profile } => {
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
                    quota = provider.check(profile) => quota,
                }
            });
            // A read from a dead network disk must not hold up the answer.
            runtime.shutdown_background();
            print_json(&quota?)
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

/// The CLI called `name`, or the one its variable points to. The override has to be absolute, so
/// that it never depends on the working directory.
fn cli_binary(variable: &str, name: &str) -> Result<PathBuf, Failure> {
    match std::env::var_os(variable).filter(|value| !value.is_empty()) {
        None => Ok(PathBuf::from(name)),
        Some(path) if PathBuf::from(&path).is_absolute() => Ok(PathBuf::from(path)),
        Some(_) => Err(Failure::Invalid(format!(
            "{variable} must be an absolute path"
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

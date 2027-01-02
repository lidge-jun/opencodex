use serde::{Deserialize, Serialize};

use super::tunnel_state::{StderrClass, classify_ssh_stderr, next_delay_ms};

pub const FORWARD_COOLDOWN_MS: u64 = 60_000;
pub const AUTH_COOLDOWN_MS: u64 = 5 * 60_000;
pub const HOSTKEY_COOLDOWN_MS: u64 = 10 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteOutcomeClass {
    Transient,
    Readiness,
    GrantUnobserved,
    Forward,
    Auth,
    Hostkey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardGrantVerdict {
    Granted,
    Refused,
}

pub fn route_cooldown_ms(outcome: RouteOutcomeClass, failures: u32, random_unit: f64) -> u64 {
    match outcome {
        RouteOutcomeClass::Forward => FORWARD_COOLDOWN_MS,
        RouteOutcomeClass::Auth => AUTH_COOLDOWN_MS,
        RouteOutcomeClass::Hostkey => HOSTKEY_COOLDOWN_MS,
        RouteOutcomeClass::Transient
        | RouteOutcomeClass::Readiness
        | RouteOutcomeClass::GrantUnobserved => next_delay_ms(failures.max(1), random_unit),
    }
}

pub fn route_outcome_of_stderr(stderr: &str) -> RouteOutcomeClass {
    match classify_ssh_stderr(stderr) {
        StderrClass::Hostkey => RouteOutcomeClass::Hostkey,
        StderrClass::Auth => RouteOutcomeClass::Auth,
        StderrClass::Forward | StderrClass::RemoteForward => RouteOutcomeClass::Forward,
        StderrClass::Network | StderrClass::Unknown => RouteOutcomeClass::Transient,
    }
}

pub fn aggregate_route_class(outcomes: &[Option<RouteOutcomeClass>]) -> StderrClass {
    if outcomes.is_empty() {
        return StderrClass::Network;
    }
    let mut best: Option<u8> = None;
    for outcome in outcomes {
        let rank = match outcome {
            Some(RouteOutcomeClass::Hostkey) => 0u8,
            Some(RouteOutcomeClass::Auth) => 1u8,
            Some(RouteOutcomeClass::Forward) => 2u8,
            None
            | Some(RouteOutcomeClass::Transient)
            | Some(RouteOutcomeClass::Readiness)
            | Some(RouteOutcomeClass::GrantUnobserved) => return StderrClass::Network,
        };
        best = Some(best.map_or(rank, |b| b.max(rank)));
    }
    match best {
        Some(0) => StderrClass::Hostkey,
        Some(1) => StderrClass::Auth,
        Some(2) => StderrClass::Forward,
        _ => StderrClass::Network,
    }
}

pub fn parse_forward_grant(
    line: &str,
    tunnel_port: u16,
    listener_port: u16,
) -> Option<ForwardGrantVerdict> {
    let trimmed = line.strip_suffix('\r').unwrap_or(line);
    let rest = trimmed.strip_prefix("debug1: remote forward ")?;
    let (verdict, rest) = if let Some(after) = rest.strip_prefix("success for: listen 127.0.0.1:") {
        (ForwardGrantVerdict::Granted, after)
    } else if let Some(after) = rest.strip_prefix("failure for: listen 127.0.0.1:") {
        (ForwardGrantVerdict::Refused, after)
    } else {
        return None;
    };
    let (listen_str, connect_str) = rest.split_once(", connect 127.0.0.1:")?;
    if !is_port_digits(listen_str) || !is_port_digits(connect_str) {
        return None;
    }
    let listen: u16 = listen_str.parse().ok()?;
    let connect: u16 = connect_str.parse().ok()?;
    if listen == tunnel_port && connect == listener_port {
        Some(verdict)
    } else {
        None
    }
}

fn is_port_digits(s: &str) -> bool {
    (1..=5).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn strip_ansi_and_controls(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{001b}' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                    continue;
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\u{0007}' {
                            break;
                        }
                        if ch == '\u{001b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                    continue;
                }
                Some(ch) if ('@'..='_').contains(&ch) => {
                    chars.next();
                    continue;
                }
                _ => {}
            }
        }
        let code = c as u32;
        let is_control = matches!(
            code,
            0x00..=0x1f | 0x7f..=0x9f | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x206f | 0xfeff
        );
        out.push(if is_control { ' ' } else { c });
    }
    out.trim().to_owned()
}

/// Decides whether an OpenSSH stderr line counts toward `classify_ssh_stderr` as at `LogLevel=ERROR`.
pub fn ssh_line_classifies(raw: &str) -> bool {
    let line = strip_ansi_and_controls(raw);
    if line.starts_with("debug1: ") || line.starts_with("debug2: ") || line.starts_with("debug3: ")
    {
        return false;
    }
    if line.chars().count() > 1024 {
        return true;
    }
    !is_verbose_only_ssh_line(&line)
}

fn is_verbose_only_ssh_line(line: &str) -> bool {
    let verbose_prefixes = [
        "OpenSSH_",
        "Reading configuration data ",
        "Executing proxy command: ",
        "Connecting to ",
        "Connection established.",
        "identity file ",
        "Local version string SSH-2.0-",
        "Remote protocol version ",
        "compat_banner: ",
        "Authenticating to ",
        "load_hostkeys: fopen ",
        "SSH2_MSG_",
        "expecting SSH2_MSG_",
        "Sending SSH2_MSG_EXT_INFO",
        "kex: ",
        "kex_ext_info_",
        "Server host key: ",
        "Found key in ",
        "rekey ",
        "Authentications that can continue: ",
        "Next authentication method: ",
        "Will attempt key: ",
        "Offering public key: ",
        "Server accepts key: ",
        "Trying private key: ",
        "send_pubkey_test: no mutual signature algorithm",
        "No more authentication methods to try.",
        "Authentication succeeded (",
        "Authenticated to ",
        "get_agent_identities: ",
        "Requesting no-more-sessions",
        "Entering interactive session.",
        "pledge: ",
        "Sending environment.",
        "Sending env ",
        "client_input_global_request: ",
        "client_input_hostkeys: ",
        "Remote: ",
        "remote forward success for: ",
        "remote forward failure for: ",
        "forwarding_success: all expected forwarding replies received",
        "Local connections ",
        "Remote connections ",
        "Local forwarding listening on ",
        "Connection to port ",
        "client_input_channel_open: ",
        "client_request_forwarded_tcpip: ",
        "connect_next: host ",
        "client_input_channel_req: ",
        "Transferred: sent ",
        "Bytes per second: sent ",
        "Exit status ",
        "Killed by signal ",
        "Timeout, server ",
        "ssh_dispatch_run_fatal: Connection to ",
        "Disconnected from ",
        "Warning: Permanently added ",
    ];
    if verbose_prefixes.iter().any(|p| line.starts_with(p)) {
        return true;
    }
    if (line.starts_with("Connection closed by ") || line.starts_with("Connection reset by "))
        && has_port_suffix(line)
    {
        return true;
    }
    if line == "kex_exchange_identification: Connection closed by remote host"
        || line == "kex_exchange_identification: banner line contains invalid characters"
    {
        return true;
    }
    if line.starts_with("Host ")
        && line.ends_with(" host key.")
        && line.contains(" is known and matches the ")
    {
        return true;
    }
    if line.starts_with("Connection to ") && line.ends_with(" timed out") && line.contains(" port ")
    {
        return true;
    }
    if line.starts_with("channel ")
        && (line.contains(": new ")
            || line.contains(": connected to ")
            || line.contains(": free: ")
            || line.contains(": open failed: "))
    {
        return true;
    }
    if line.starts_with("fd ")
        && (line.ends_with(" clearing O_NONBLOCK") || line.ends_with(" setting O_NONBLOCK"))
    {
        return true;
    }
    false
}

fn has_port_suffix(line: &str) -> bool {
    line.rsplit_once(" port ")
        .is_some_and(|(head, port)| !head.is_empty() && is_port_digits(port))
}

pub fn compose_grant_tap<O, C>(
    tunnel_port: u16,
    listener_port: u16,
    mut observe: O,
    mut capture: Option<C>,
) -> impl FnMut(&str) -> bool
where
    O: FnMut(ForwardGrantVerdict),
    C: FnMut(&str) -> bool,
{
    move |line: &str| {
        if let Some(verdict) = parse_forward_grant(line, tunnel_port, listener_port) {
            observe(verdict);
        }
        match capture.as_mut() {
            Some(cap) => cap(line),
            None => ssh_line_classifies(line),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteBookEntry {
    pub name: String,
    pub outcome: Option<RouteOutcomeClass>,
    pub outcome_at: Option<u64>,
    pub probe_failures: u32,
    pub tunnel_failures: u32,
    pub eligible_at: u64,
    pub remote_forward_conflict: bool,
}

impl RouteBookEntry {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            outcome: None,
            outcome_at: None,
            probe_failures: 0,
            tunnel_failures: 0,
            eligible_at: 0,
            remote_forward_conflict: false,
        }
    }

    pub fn record_failure(
        &mut self,
        outcome: RouteOutcomeClass,
        is_probe: bool,
        now: u64,
        random_unit: f64,
        remote_forward_conflict: bool,
    ) {
        let count = if is_probe {
            self.probe_failures = self.probe_failures.saturating_add(1);
            self.probe_failures
        } else {
            self.tunnel_failures = self.tunnel_failures.saturating_add(1);
            self.tunnel_failures
        };
        self.outcome = Some(outcome);
        self.outcome_at = Some(now);
        self.remote_forward_conflict = remote_forward_conflict;
        self.eligible_at = now.saturating_add(route_cooldown_ms(outcome, count, random_unit));
    }

    pub fn record_proven(&mut self) {
        self.probe_failures = 0;
        self.tunnel_failures = 0;
        self.outcome = None;
        self.outcome_at = None;
        self.eligible_at = 0;
        self.remote_forward_conflict = false;
    }
}

pub fn select_eligible_routes(entries: &[RouteBookEntry], now: u64) -> Vec<&str> {
    entries
        .iter()
        .filter(|entry| entry.eligible_at <= now)
        .map(|entry| entry.name.as_str())
        .collect()
}

pub fn next_eligible_at(entries: &[RouteBookEntry]) -> Option<u64> {
    entries.iter().map(|entry| entry.eligible_at).min()
}

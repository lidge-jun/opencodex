use std::fmt;
use std::path::Path;

pub use super::explicit_route::{
    ExplicitRoute, ExplicitRouteError, ExplicitRouteRefusal, check_explicit_route,
    check_explicit_route_value, explicit_route_ssh_options, parse_explicit_route,
    same_explicit_route,
};

pub const MIN_LINK_PORT: u16 = 1024;
pub const MAX_LINK_PORT: u16 = 65535;
pub const JOIN_TUNNEL_PORT_MIN: u16 = 20_000;
pub const JOIN_TUNNEL_PORT_MAX: u16 = 29_999;
pub const REMOTE_COMMAND_NOT_FOUND: i32 = 127;
pub const REMOTE_PLATFORM_UNSUPPORTED: i32 = 125;
pub const WINDOWS_OS_PROBE: &str = "cmd.exe /c echo %OS%";
const POWERSHELL_ENCODED_MAX: usize = 7_500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelDirection {
    R,
    L,
}

impl TunnelDirection {
    pub const fn flag(self) -> &'static str {
        match self {
            Self::R => "-R",
            Self::L => "-L",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SshLogLevel {
    #[default]
    Error,
    Debug1,
}

impl SshLogLevel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Error => "ERROR",
            Self::Debug1 => "DEBUG1",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkSshArgumentError(pub String);

impl fmt::Display for LinkSshArgumentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for LinkSshArgumentError {}

pub fn is_link_port(port: u16) -> bool {
    port >= MIN_LINK_PORT
}

pub fn is_ssh_alias(alias: &str) -> bool {
    let bytes = alias.as_bytes();
    if bytes.is_empty() || bytes.len() > 253 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphanumeric() || first == b'_') {
        return false;
    }
    bytes[1..].iter().all(|&b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'.' | b'_' | b'@' | b'%' | b'+' | b':' | b'[' | b']' | b'-'
            )
    })
}

pub fn assert_ssh_alias(alias: &str) -> Result<&str, LinkSshArgumentError> {
    if !is_ssh_alias(alias) {
        return Err(LinkSshArgumentError(format!(
            "invalid ssh host alias: {}",
            serde_json::to_string(alias).unwrap_or_else(|_| format!("\"{alias}\""))
        )));
    }
    Ok(alias)
}

fn assert_port(port: u16, label: &str) -> Result<u16, LinkSshArgumentError> {
    if port == 0 {
        return Err(LinkSshArgumentError(format!(
            "{label} must be an integer port between 1 and 65535"
        )));
    }
    Ok(port)
}

fn is_absolute_known_hosts_path(path: &str) -> bool {
    if Path::new(path).is_absolute() {
        return true;
    }
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

pub fn assert_known_hosts_path(path: &str) -> Result<&str, LinkSshArgumentError> {
    let has_forbidden = path
        .bytes()
        .any(|b| matches!(b, b'"' | b'%' | b'$' | 0x00..=0x1f));
    if path.is_empty()
        || !is_absolute_known_hosts_path(path)
        || has_forbidden
        || path.starts_with('~')
    {
        return Err(LinkSshArgumentError(
            "known_hosts path is not usable in an ssh option".to_owned(),
        ));
    }
    Ok(path)
}

fn option_path(path: &str) -> Result<String, LinkSshArgumentError> {
    assert_known_hosts_path(path)?;
    if path.chars().any(char::is_whitespace) {
        Ok(format!("\"{path}\""))
    } else {
        Ok(path.to_owned())
    }
}

struct RouteArgs {
    config_file: Vec<String>,
    options: Vec<String>,
}

fn route_options(
    route: Option<&ExplicitRoute>,
    alias: &str,
    destination: &str,
) -> Result<RouteArgs, LinkSshArgumentError> {
    let Some(route) = route else {
        return Ok(RouteArgs {
            config_file: Vec::new(),
            options: Vec::new(),
        });
    };
    if destination != alias {
        return Err(LinkSshArgumentError(
            "an explicit route reaches the link alias only".to_owned(),
        ));
    }
    let options =
        explicit_route_ssh_options(route).map_err(|err| LinkSshArgumentError(err.to_string()))?;
    Ok(RouteArgs {
        config_file: vec!["-F".to_owned(), "none".to_owned()],
        options,
    })
}

fn common_options(
    alias: &str,
    known_hosts_file: &str,
    strict: &str,
    log_level: SshLogLevel,
    route: RouteArgs,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let kh = option_path(known_hosts_file)?;
    let mut out = Vec::with_capacity(40 + route.config_file.len() + route.options.len());
    out.extend(route.config_file);
    let pairs = [
        ("BatchMode=yes".to_owned()),
        ("ConnectTimeout=10".to_owned()),
        ("ServerAliveInterval=15".to_owned()),
        ("ServerAliveCountMax=3".to_owned()),
        format!("StrictHostKeyChecking={strict}"),
        format!("HostKeyAlias={alias}"),
        format!("UserKnownHostsFile={kh}"),
        ("HashKnownHosts=no".to_owned()),
        ("GlobalKnownHostsFile=none".to_owned()),
        ("KnownHostsCommand=none".to_owned()),
        ("VerifyHostKeyDNS=no".to_owned()),
        ("CheckHostIP=no".to_owned()),
        ("UpdateHostKeys=no".to_owned()),
        ("ControlMaster=no".to_owned()),
        ("ControlPath=none".to_owned()),
        ("ForwardAgent=no".to_owned()),
        ("ForwardX11=no".to_owned()),
        ("PermitLocalCommand=no".to_owned()),
        format!("LogLevel={}", log_level.as_str()),
    ];
    for opt in pairs {
        out.push("-o".to_owned());
        out.push(opt);
    }
    out.extend(route.options);
    Ok(out)
}

pub struct TunnelArgvOptions<'a> {
    pub alias: &'a str,
    pub destination: Option<&'a str>,
    pub direction: TunnelDirection,
    pub bind_port: u16,
    pub target_port: u16,
    pub known_hosts_file: &'a str,
    pub log_level: SshLogLevel,
    pub route: Option<&'a ExplicitRoute>,
}

pub fn build_tunnel_argv(
    options: &TunnelArgvOptions<'_>,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let alias = assert_ssh_alias(options.alias)?;
    let destination = assert_ssh_alias(options.destination.unwrap_or(alias))?;
    let bind = assert_port(options.bind_port, "bindPort")?;
    let target = assert_port(options.target_port, "targetPort")?;
    let route = route_options(options.route, alias, destination)?;
    let mut argv = vec!["ssh".to_owned(), "-N".to_owned(), "-T".to_owned()];
    argv.extend(common_options(
        alias,
        options.known_hosts_file,
        "yes",
        options.log_level,
        route,
    )?);
    argv.extend([
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        options.direction.flag().to_owned(),
        format!("127.0.0.1:{bind}:127.0.0.1:{target}"),
        "--".to_owned(),
        destination.to_owned(),
    ]);
    Ok(argv)
}

pub struct ExecArgvOptions<'a> {
    pub alias: &'a str,
    pub destination: Option<&'a str>,
    pub argv: &'a [&'a str],
    pub known_hosts_file: &'a str,
    pub route: Option<&'a ExplicitRoute>,
}

pub fn build_exec_argv(options: &ExecArgvOptions<'_>) -> Result<Vec<String>, LinkSshArgumentError> {
    let alias = assert_ssh_alias(options.alias)?;
    let destination = assert_ssh_alias(options.destination.unwrap_or(alias))?;
    if options.argv.is_empty() {
        return Err(LinkSshArgumentError(
            "remote argv must not be empty".to_owned(),
        ));
    }
    let route = route_options(options.route, alias, destination)?;
    let quoted = quote_remote(options.argv)?;
    let mut argv = vec!["ssh".to_owned(), "-T".to_owned()];
    argv.extend(common_options(
        alias,
        options.known_hosts_file,
        "yes",
        SshLogLevel::Error,
        route,
    )?);
    argv.extend([
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "--".to_owned(),
        destination.to_owned(),
        quoted,
    ]);
    Ok(argv)
}

pub struct ProbeArgvOptions<'a> {
    pub alias: &'a str,
    pub temp_known_hosts_file: &'a str,
    pub route: Option<&'a ExplicitRoute>,
}

pub fn build_probe_argv(
    options: &ProbeArgvOptions<'_>,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let alias = assert_ssh_alias(options.alias)?;
    let route = route_options(options.route, alias, alias)?;
    let mut argv = vec!["ssh".to_owned(), "-T".to_owned()];
    argv.extend(common_options(
        alias,
        options.temp_known_hosts_file,
        "accept-new",
        SshLogLevel::Error,
        route,
    )?);
    argv.extend([
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "--".to_owned(),
        alias.to_owned(),
        "echo ocx-link-probe".to_owned(),
    ]);
    Ok(argv)
}

pub struct RouteProbeArgvOptions<'a> {
    pub alias: &'a str,
    pub destination: &'a str,
    pub known_hosts_file: &'a str,
    pub route: Option<&'a ExplicitRoute>,
}

pub fn build_route_probe_argv(
    options: &RouteProbeArgvOptions<'_>,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let alias = assert_ssh_alias(options.alias)?;
    let destination = assert_ssh_alias(options.destination)?;
    let route = route_options(options.route, alias, destination)?;
    let mut argv = vec!["ssh".to_owned(), "-T".to_owned()];
    argv.extend(common_options(
        alias,
        options.known_hosts_file,
        "yes",
        SshLogLevel::Error,
        route,
    )?);
    argv.extend([
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "--".to_owned(),
        destination.to_owned(),
        "echo ocx-link-probe".to_owned(),
    ]);
    Ok(argv)
}

pub struct WindowsProbeArgvOptions<'a> {
    pub alias: &'a str,
    pub destination: Option<&'a str>,
    pub known_hosts_file: &'a str,
    pub route: Option<&'a ExplicitRoute>,
}

pub fn build_windows_probe_argv(
    options: &WindowsProbeArgvOptions<'_>,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let alias = assert_ssh_alias(options.alias)?;
    let destination = assert_ssh_alias(options.destination.unwrap_or(alias))?;
    let route = route_options(options.route, alias, destination)?;
    let mut argv = vec!["ssh".to_owned(), "-T".to_owned()];
    argv.extend(common_options(
        alias,
        options.known_hosts_file,
        "yes",
        SshLogLevel::Error,
        route,
    )?);
    argv.extend([
        "-o".to_owned(),
        "ClearAllForwardings=yes".to_owned(),
        "--".to_owned(),
        destination.to_owned(),
        WINDOWS_OS_PROBE.to_owned(),
    ]);
    Ok(argv)
}

pub fn build_fingerprint_argv(
    temp_known_hosts_file: &str,
) -> Result<Vec<String>, LinkSshArgumentError> {
    let path = assert_known_hosts_path(temp_known_hosts_file)?;
    Ok(vec![
        "ssh-keygen".to_owned(),
        "-l".to_owned(),
        "-f".to_owned(),
        path.to_owned(),
    ])
}

fn is_base64_payload(value: &str) -> bool {
    if value.is_empty() || value.len() > POWERSHELL_ENCODED_MAX {
        return false;
    }
    let trimmed = value
        .strip_suffix("==")
        .or_else(|| value.strip_suffix('='))
        .unwrap_or(value);
    !trimmed.is_empty()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

pub fn quote_remote(argv: &[&str]) -> Result<String, LinkSshArgumentError> {
    let Some(&cmd) = argv.first() else {
        return Err(LinkSshArgumentError(
            "remote command must be sh or encoded PowerShell".to_owned(),
        ));
    };
    if cmd == "powershell.exe" {
        if argv.len() != 6
            || argv[1..5]
                != [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-EncodedCommand",
                ]
            || !is_base64_payload(argv[5])
        {
            return Err(LinkSshArgumentError(
                "invalid encoded PowerShell command".to_owned(),
            ));
        }
        return Ok(argv.join(" "));
    }
    if cmd != "sh" {
        return Err(LinkSshArgumentError(
            "remote command must be sh or encoded PowerShell".to_owned(),
        ));
    }
    let mut parts = Vec::with_capacity(argv.len());
    for (index, &arg) in argv.iter().enumerate() {
        if arg.contains('\0') {
            return Err(LinkSshArgumentError(
                "remote argument contains NUL".to_owned(),
            ));
        }
        if index == 0 {
            parts.push("sh".to_owned());
        } else {
            parts.push(format!("'{}'", arg.replace('\'', "'\"'\"'")));
        }
    }
    Ok(parts.join(" "))
}

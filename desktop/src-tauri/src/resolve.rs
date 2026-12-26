//! What the bundled CLI says about this machine's runtime.
//!
//! D5: the shell stops resolving the configuration home, the port and liveness itself. It used to,
//! in a file called `discovery.rs` that read `runtime-port.json`, fell back to 10100 and started on
//! that port — so a user with a configured `config.port` was started somewhere else. The tuned probe
//! budgets it should have been using exist because a shell-side reimplementation answered "nobody is
//! listening" twice and started duplicate proxies. This asks instead.
//!
//! Liveness has three answers and the third one is the point. `live` means attach. `absent-proven`
//! means every recorded and configured endpoint was definitively dead, and only that authorises
//! starting a runtime. Anything else is unknown, and the CLI exits 1 rather than putting absence on
//! the wire. Everything that can go wrong on this side — a missing binary, a timeout, output that
//! will not parse, a schema this shell does not know — folds into the same unknown, because the one
//! reading that must never happen is "the resolve failed, so nobody must be listening".

use crate::endpoint::ProxyEndpoint;
use crate::ownership::Recorded;
use serde::Deserialize;
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_shell::ShellExt;
use tokio::time::{timeout_at, Instant};

/// The wire version this shell understands. A document announcing anything else is unknown.
pub const SCHEMA: &str = "ocx-resolve/1";

/// The CLI's liveness verdict. Only two reach the wire; the third exits 1.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Live,
    AbsentProven,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Liveness {
    pub status: Status,
    pub pid: Option<u32>,
    pub port: Option<u16>,
    pub source: Option<String>,
    /// The bind address that answered. Absent on a proven absence, because nothing answered.
    pub hostname: Option<String>,
    pub version: Option<String>,
    pub role: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    /// The port a client should use: the live listener's, or the configured one.
    pub effective: u16,
    /// What a start would prefer.
    pub configured: u16,
}

/// Whether the CLI says a desktop takeover can be offered.
///
/// The token is the binding a later `ocx service claim` repeats back: it covers the exact
/// subject and managing-CLI observations the consent was approved against, so a claim made
/// after either moved is refused rather than recorded.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Takeover {
    #[serde(rename_all = "camelCase")]
    Supported {
        protocol_version: u64,
        minimum_cli_version: String,
        token: String,
    },
    Blocked {
        reason: String,
        detail: String,
    },
}

impl Default for Takeover {
    /// An older bundled CLI carries no takeover answer at all; silence is not approval.
    fn default() -> Self {
        Self::Blocked {
            reason: "unreported".to_owned(),
            detail: "the bundled CLI did not report takeover compatibility".to_owned(),
        }
    }
}

/// Which side of the CLI-versus-runtime comparison runs newer.
///
/// The strings are the wire values the CLI emits; `Unknown` also stands in for an
/// absent `versionSkew` document or a future relation string. Unknown display metadata
/// must not discard an otherwise valid live-runtime answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VersionRelation {
    Match,
    CliNewer,
    ProxyNewer,
    Incomparable,
    #[serde(other)]
    Unknown,
}

/// The bundled CLI's version laid next to the live runtime's, as the CLI computed it.
/// The warning is the operator-facing sentence `ocx status` already prints; this shell
/// repeats it verbatim so two surfaces never describe the same skew differently.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionSkew {
    pub cli_version: String,
    pub proxy_version: Option<String>,
    pub skewed: bool,
    pub relation: VersionRelation,
    pub warning: Option<String>,
    /// The fix the bundled CLI names for this machine (#8938): a command, or the Check for
    /// Updates action. Present only beside a warning that repeats it; absent on CLIs that
    /// predate the field and on any skew the CLI has no working command for.
    #[serde(default)]
    pub remedy: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    pub schema: String,
    pub cli_version: String,
    pub config_home: String,
    pub port: Port,
    pub liveness: Liveness,
    /// The recorded runtime owner, already in the CLI's three answers. Absent on older
    /// documents, which read as unknown rather than as nobody owning the runtime.
    #[serde(default)]
    pub ownership: Recorded,
    #[serde(default)]
    pub takeover: Takeover,
    /// The version comparison, absent on every CLI older than this field and on a
    /// proven absence. Absent reads as unknown, never as a match.
    #[serde(default)]
    pub version_skew: Option<VersionSkew>,
    /// The registered background service, as the CLI read it (#8938). Absent on every CLI older
    /// than the field and when nothing is live; absent never means "no service".
    #[serde(default)]
    pub service: Option<ServiceRecord>,
    /// The CLI verified that a loaded LaunchAgent for this bundle owns the old proxy.
    #[serde(default)]
    pub restart_bundled_service: bool,
}

/// Whether a registered service's recorded executable is this app's bundled CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ServiceRuntime {
    ThisCli,
    Other,
    #[serde(other)]
    Unknown,
}

/// The CLI's projection of the background service install state.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum ServiceRecord {
    None,
    Registered {
        /// The Windows backend (`scheduler` or `native`); absent elsewhere.
        #[serde(default)]
        backend: Option<String>,
        runtime: ServiceRuntime,
    },
    #[serde(other)]
    Unknown,
}

impl Resolved {
    pub fn endpoint(&self) -> ProxyEndpoint {
        ProxyEndpoint {
            host: "127.0.0.1",
            port: self.port.effective,
        }
    }

    pub fn home(&self) -> PathBuf {
        PathBuf::from(&self.config_home)
    }

    /// The runtime's version relative to the bundled CLI's, or Unknown when the
    /// document does not say — including every CLI that predates the field.
    pub fn runtime_relation(&self) -> VersionRelation {
        self.version_skew
            .as_ref()
            .map_or(VersionRelation::Unknown, |skew| skew.relation)
    }

    /// The skew warning when there is a confirmed difference worth surfacing.
    pub fn skew_warning(&self) -> Option<&str> {
        self.version_skew
            .as_ref()
            .and_then(|skew| skew.warning.as_deref())
    }

    /// The warning to refuse a guest attach with: an ordered version difference the bundled
    /// CLI named a fix for. A match, an unknown or unorderable version, or a skew without a
    /// remedy keeps today's attach, so a refusal always tells the person what to run.
    pub fn version_refusal(&self) -> Option<&str> {
        let skew = self.version_skew.as_ref()?;
        if !matches!(
            skew.relation,
            VersionRelation::CliNewer | VersionRelation::ProxyNewer
        ) {
            return None;
        }
        skew.remedy.as_ref()?;
        skew.warning.as_deref()
    }

    /// A live runtime served by a Task Scheduler service that runs this app's own bundled CLI: the
    /// file a Desktop update replaces is held by a process this app did not start (#8938).
    pub fn scheduler_service_runs_this_cli(&self) -> bool {
        self.liveness.status == Status::Live
            && matches!(
                &self.service,
                Some(ServiceRecord::Registered {
                    backend: Some(backend),
                    runtime: ServiceRuntime::ThisCli,
                }) if backend == "scheduler"
            )
    }
}

/// What the shell got back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolution {
    /// The CLI produced a verdict this shell trusts.
    Answered(Box<Resolved>),
    /// It did not, for whatever reason. Never read as absence.
    Unknown(String),
}

impl Resolution {
    pub fn resolved(&self) -> Option<&Resolved> {
        match self {
            Self::Answered(resolved) => Some(resolved.as_ref()),
            Self::Unknown(_) => None,
        }
    }

    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Unknown(reason) => Some(reason),
            Self::Answered(_) => None,
        }
    }
}

/// Whether the shell may start a runtime of its own.
///
/// Proven absence and nothing else. `live` means attach to what is there, and unknown means refuse:
/// a resolution that could not be trusted must never read as "nobody is listening", which is the
/// reading that puts a second proxy next to the one already running.
pub fn may_start(resolution: &Resolution) -> bool {
    matches!(
        resolution
            .resolved()
            .map(|resolved| resolved.liveness.status),
        Some(Status::AbsentProven)
    )
}

/// What the shell may do with a listener the CLI found alive.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LiveVerdict {
    /// Nothing is listening; this verdict does not apply.
    NotLive,
    /// It is a proxy, on an address this shell can reach. Attach as a guest.
    Attach,
    /// A Child's client runtime, on loopback. It serves Codex through its Home and the Child's own
    /// dashboard, not the management plane, and it is never taken over: the shell attaches to it as
    /// a guest and asks nothing. When it is the child this app started, that attach is ownership.
    Client,
    /// Something is listening and this shell cannot use it. Never a reason to start a second one.
    Unusable(String),
}

/// Whether the address the CLI reported is one this shell can reach on loopback.
///
/// The shell speaks to loopback and nothing else — that is what makes sending the management token
/// to it safe. A proxy bound to either loopback spelling, or to every interface, is reachable at
/// 127.0.0.1. One bound to the IPv6 loopback or to a specific external address is not, and
/// addressing 127.0.0.1 anyway would turn a running proxy into a health wait that times out.
pub fn loopback_reachable(hostname: Option<&str>) -> bool {
    matches!(
        hostname,
        None | Some("127.0.0.1") | Some("localhost") | Some("0.0.0.0")
    )
}

/// Read a live verdict.
///
/// Liveness answers "is something there", and core's predicate accepts a connected client's
/// listener on purpose so duplicate-start avoidance can see it. The shell discriminates on the role
/// the CLI carried: a client listener serves machine routes and the Child's dashboard, not `/api/*`,
/// and the takeover a proxy can be offered does not apply to it. It is also what a Child runs,
/// including this app's own sidecar after Connect as Child, so it is attached to
/// ([`LiveVerdict::Client`]) rather than refused. Refusing it failed every recovery on a Child whose
/// runtime restarted outside the app, and each failure scheduled the next.
pub fn live_verdict(resolution: &Resolution) -> LiveVerdict {
    let Some(resolved) = resolution.resolved() else {
        return LiveVerdict::NotLive;
    };
    if resolved.liveness.status != Status::Live {
        return LiveVerdict::NotLive;
    }
    let client = resolved.liveness.role.as_deref() == Some("client");
    if !loopback_reachable(resolved.liveness.hostname.as_deref()) {
        return LiveVerdict::Unusable(format!(
            "the runtime is bound to {} and this app only speaks to loopback",
            resolved
                .liveness
                .hostname
                .as_deref()
                .unwrap_or("an unknown address")
        ));
    }
    if client {
        return LiveVerdict::Client;
    }
    LiveVerdict::Attach
}

/// Read one resolve document, refusing anything that is not exactly one.
///
/// The CLI puts the document on stdout and its human output on stderr, so stdout is parsed whole.
/// A non-zero exit is the CLI's own refusal — including the exit 1 it uses for unknown liveness and
/// for a config it will not guess at — and is carried through rather than reinterpreted here.
pub fn read(exit_code: Option<i32>, stdout: &[u8], stderr: &[u8]) -> Resolution {
    if exit_code != Some(0) {
        let detail = String::from_utf8_lossy(stderr);
        let detail = detail.trim();
        let code = exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "no exit code".to_owned());
        return Resolution::Unknown(if detail.is_empty() {
            format!("the bundled CLI could not resolve the runtime (exit {code})")
        } else {
            format!("the bundled CLI could not resolve the runtime (exit {code}): {detail}")
        });
    }
    let text = String::from_utf8_lossy(stdout);
    let resolved: Resolved = match serde_json::from_str(text.trim()) {
        Ok(resolved) => resolved,
        Err(error) => {
            return Resolution::Unknown(format!(
                "the bundled CLI's resolve output could not be read ({error})"
            ))
        }
    };
    if resolved.schema != SCHEMA {
        return Resolution::Unknown(format!(
            "the bundled CLI answered with schema {} and this app understands {SCHEMA}",
            resolved.schema
        ));
    }
    Resolution::Answered(Box::new(resolved))
}

/// Ask the bundled CLI, under the caller's deadline.
pub async fn run(app: &AppHandle, deadline: Instant) -> Resolution {
    let command = match app.shell().sidecar("ocx") {
        Ok(command) => command.args(["resolve", "--json"]),
        Err(error) => {
            return Resolution::Unknown(format!("the bundled CLI could not be started ({error})"))
        }
    };
    match timeout_at(
        deadline,
        crate::process_spawn::with_spawn_async(command.output()),
    )
    .await
    {
        Ok(Ok(output)) => read(output.status.code(), &output.stdout, &output.stderr),
        Ok(Err(error)) => {
            Resolution::Unknown(format!("the bundled CLI could not be run ({error})"))
        }
        Err(_) => deadline_passed(),
    }
}

/// The answer when the bundled CLI did not finish before the startup deadline.
///
/// Still unknown, never an absence: nothing starts on it. Unlike the CLI's own refusals, which
/// name the endpoints they could not verify and carry their own recovery, this one has nothing
/// from the CLI to show, so it says what to do (#9340). `ocx start` refuses an unknown endpoint
/// for the same reason, so the advice cannot start a second runtime.
fn deadline_passed() -> Resolution {
    Resolution::Unknown(
        "the bundled CLI did not answer before the startup deadline; choose Retry, or start the \
         proxy manually with `ocx start`, wait until it is healthy, then choose Retry"
            .to_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::{
        deadline_passed, live_verdict, loopback_reachable, may_start, read, LiveVerdict,
        Resolution, Status, Takeover, VersionRelation, SCHEMA,
    };
    use crate::ownership::{Owner, Recorded};

    const LIVE: &str = r#"{"schema":"ocx-resolve/1","cliVersion":"2.61.0","configHome":"/h",
        "port":{"effective":10100,"configured":10100,"source":"runtime-record"},
        "liveness":{"status":"live","pid":42,"port":10100,"source":"runtime-record","version":"2.61.0"}}"#;
    const ABSENT: &str = r#"{"schema":"ocx-resolve/1","cliVersion":"2.61.0","configHome":"/h",
        "port":{"effective":10100,"configured":10100,"source":"config"},
        "liveness":{"status":"absent-proven","pid":null,"port":null,"source":null}}"#;

    #[test]
    fn a_live_verdict_is_read_whole() {
        let resolution = read(Some(0), LIVE.as_bytes(), b"");
        let resolved = resolution.resolved().expect("a document");
        assert_eq!(resolved.schema, SCHEMA);
        assert_eq!(resolved.liveness.status, Status::Live);
        assert_eq!(resolved.liveness.pid, Some(42));
        assert_eq!(resolved.endpoint().port, 10100);
        assert_eq!(resolved.home().display().to_string(), "/h");
        assert_eq!(live_verdict(&resolution), LiveVerdict::Attach);
        assert!(!may_start(&resolution));
    }

    #[test]
    fn only_a_proven_absence_authorises_a_start() {
        let resolution = read(Some(0), ABSENT.as_bytes(), b"");
        assert_eq!(
            resolution.resolved().map(|r| r.liveness.status),
            Some(Status::AbsentProven)
        );
        assert!(may_start(&resolution));
        assert_eq!(live_verdict(&resolution), LiveVerdict::NotLive);
    }

    #[test]
    fn a_connected_client_is_attached_to_and_never_started_beside() {
        let client = LIVE.replace(
            r#""version":"2.61.0""#,
            r#""version":"2.61.0","role":"client""#,
        );
        let resolution = read(Some(0), client.as_bytes(), b"");
        // A Child's runtime: attached to as a guest, never taken over and never refused.
        assert_eq!(live_verdict(&resolution), LiveVerdict::Client);
        // Live is still live: it is never a reason to start a second one.
        assert!(!may_start(&resolution));
        // Off loopback it is as unusable as any other listener there.
        let elsewhere = client.replace(r#""pid":42"#, r#""pid":42,"hostname":"::1""#);
        let resolution = read(Some(0), elsewhere.as_bytes(), b"");
        assert!(matches!(
            live_verdict(&resolution),
            LiveVerdict::Unusable(_)
        ));
        assert!(!may_start(&resolution));
    }

    #[test]
    fn only_a_loopback_bind_is_addressed_as_loopback() {
        for reachable in [None, Some("127.0.0.1"), Some("localhost"), Some("0.0.0.0")] {
            assert!(loopback_reachable(reachable), "{reachable:?}");
        }
        for elsewhere in [Some("::1"), Some("192.168.1.10"), Some("example.internal")] {
            assert!(!loopback_reachable(elsewhere), "{elsewhere:?}");
        }
        let bound = LIVE.replace(r#""pid":42"#, r#""pid":42,"hostname":"::1""#);
        let resolution = read(Some(0), bound.as_bytes(), b"");
        assert!(matches!(
            live_verdict(&resolution),
            LiveVerdict::Unusable(_)
        ));
        assert!(!may_start(&resolution));
    }

    #[test]
    fn the_clis_own_refusal_is_unknown_and_never_authorises_a_start() {
        // Exit 1 is what the CLI uses for unknown liveness and for a config it will not guess at.
        let resolution = read(Some(1), b"", b"resolve: liveness is unknown");
        assert!(matches!(resolution, Resolution::Unknown(_)));
        assert!(resolution.reason().unwrap().contains("liveness is unknown"));
        assert!(!may_start(&resolution));
        assert_eq!(live_verdict(&resolution), LiveVerdict::NotLive);
    }

    #[test]
    fn everything_that_can_go_wrong_here_folds_into_unknown() {
        for (code, out) in [
            (Some(64), &b""[..]),
            (None, &b""[..]),
            (Some(0), &b"not json"[..]),
            (Some(0), &b"{}"[..]),
        ] {
            let resolution = read(code, out, b"");
            assert!(matches!(resolution, Resolution::Unknown(_)), "{code:?}");
            assert!(!may_start(&resolution));
        }
    }

    #[test]
    fn ownership_and_takeover_answers_are_read_whole() {
        let document = format!(
            "{}{}}}",
            LIVE.strip_suffix('}').unwrap(),
            r#","ownership":{"kind":"owned","ownership":{"owner":"cli","installId":"npm-1","consentGeneration":2},"revision":9},"takeover":{"kind":"supported","protocolVersion":1,"minimumCliVersion":"2.61.0","token":"abc"}"#
        );
        let resolution = read(Some(0), document.as_bytes(), b"");
        let resolved = match resolution.resolved() {
            Some(resolved) => resolved.clone(),
            None => panic!("{}", resolution.reason().unwrap()),
        };
        assert_eq!(
            resolved.ownership,
            Recorded::Owned {
                ownership: crate::ownership::Claim {
                    owner: Owner::Cli,
                    install_id: "npm-1".to_owned(),
                    consent_generation: 2,
                },
                revision: 9,
            }
        );
        assert!(matches!(
            resolved.takeover,
            Takeover::Supported { ref token, .. } if token == "abc"
        ));
    }

    #[test]
    fn a_missing_ownership_or_takeover_answer_is_not_consent() {
        // Older bundled CLIs carry neither field; silence must read unknown/blocked, never
        // "nobody owns it" or "takeover supported".
        let resolved = read(Some(0), LIVE.as_bytes(), b"")
            .resolved()
            .expect("a document")
            .clone();
        assert!(matches!(resolved.ownership, Recorded::Unknown { .. }));
        assert!(matches!(resolved.takeover, Takeover::Blocked { .. }));
        assert_eq!(resolved.takeover, Takeover::default());
    }

    #[test]
    fn a_resolve_that_misses_the_startup_deadline_names_a_way_forward() {
        // #9340: when the bundled CLI gives no answer of its own, the failure page used to stop at
        // the timeout. Its refusals already carry their own endpoints and recovery; this one has to
        // say what to do, without ever reading the missing answer as an absence.
        let resolution = deadline_passed();
        assert!(matches!(resolution, Resolution::Unknown(_)));
        assert_eq!(
            resolution.reason(),
            Some(
                "the bundled CLI did not answer before the startup deadline; choose Retry, or \
                 start the proxy manually with `ocx start`, wait until it is healthy, then choose \
                 Retry"
            )
        );
        assert!(resolution.resolved().is_none());
        // And it is what a run that misses the deadline reports. The needle is split so this
        // assertion's own text cannot satisfy it.
        assert!(include_str!("resolve.rs").contains(concat!("Err(_) => ", "deadline_passed(),")));
        // The CLI's own refusal is still carried as it is, guidance included.
        let refused = read(
            Some(1),
            b"",
            b"resolve: liveness is unknown on 127.0.0.1:10100; refusing to treat unknown as absent. \
              Verify no proxy is listening or start it manually with `ocx start`.",
        );
        assert!(refused
            .reason()
            .unwrap()
            .ends_with("start it manually with `ocx start`."));
    }

    #[test]
    fn a_blocked_takeover_carries_its_reason() {
        let document = format!(
            "{}{}}}",
            LIVE.strip_suffix('}').unwrap(),
            r#","ownership":{"kind":"none","revision":0},"takeover":{"kind":"blocked","reason":"managing-cli-unsupported","detail":"path uses 2.59.0","minimumCliVersion":"2.61.0"}"#
        );
        let resolved = read(Some(0), document.as_bytes(), b"")
            .resolved()
            .expect("a document")
            .clone();
        assert_eq!(resolved.ownership, Recorded::None { revision: 0 });
        assert_eq!(
            resolved.takeover,
            Takeover::Blocked {
                reason: "managing-cli-unsupported".to_owned(),
                detail: "path uses 2.59.0".to_owned(),
            }
        );
    }

    #[test]
    fn the_version_skew_is_read_whole_and_defaults_to_unknown() {
        // A document carrying the comparison hands the shell both the direction and the
        // operator-facing warning verbatim.
        let document = format!(
            "{}{}}}",
            LIVE.strip_suffix('}').unwrap(),
            r#","versionSkew":{"cliVersion":"2.61.0","proxyVersion":"2.62.0","skewed":true,"relation":"proxy-newer","warning":"CLI 2.61.0 does not match the running proxy 2.62.0"}"#
        );
        let resolved = read(Some(0), document.as_bytes(), b"")
            .resolved()
            .expect("a document")
            .clone();
        assert_eq!(resolved.runtime_relation(), VersionRelation::ProxyNewer);
        assert_eq!(
            resolved.skew_warning(),
            Some("CLI 2.61.0 does not match the running proxy 2.62.0")
        );
        // An older CLI sends nothing; absent must read unknown, not a match.
        let resolved = read(Some(0), LIVE.as_bytes(), b"")
            .resolved()
            .expect("a document")
            .clone();
        assert_eq!(resolved.runtime_relation(), VersionRelation::Unknown);
        assert_eq!(resolved.skew_warning(), None);
    }

    #[test]
    fn a_future_version_relation_keeps_the_live_answer() {
        let document = format!(
            "{}{}}}",
            LIVE.strip_suffix('}').unwrap(),
            r#","versionSkew":{"cliVersion":"2.61.0","proxyVersion":"2.62.0","skewed":true,"relation":"future-comparison","warning":"upgrade the CLI"}"#
        );
        let resolution = read(Some(0), document.as_bytes(), b"");
        let resolved = resolution.resolved().expect("a live answer");
        assert_eq!(resolved.runtime_relation(), VersionRelation::Unknown);
        assert_eq!(resolved.skew_warning(), Some("upgrade the CLI"));
        assert!(matches!(live_verdict(&resolution), LiveVerdict::Attach));
        assert!(!may_start(&resolution));
    }

    #[test]
    fn only_an_ordered_skew_with_a_named_fix_is_a_refusal() {
        let with = |skew: &str| {
            let document = format!("{}{}}}", LIVE.strip_suffix('}').unwrap(), skew);
            read(Some(0), document.as_bytes(), b"")
        };
        let named = with(
            r#","versionSkew":{"cliVersion":"2.100.5","proxyVersion":"2.100.3","skewed":true,"relation":"cli-newer","warning":"run the fix","remedy":"the fix"}"#,
        );
        let resolved = named.resolved().expect("a live answer");
        assert_eq!(resolved.version_refusal(), Some("run the fix"));
        assert_eq!(
            resolved
                .version_skew
                .as_ref()
                .and_then(|skew| skew.remedy.as_deref()),
            Some("the fix")
        );
        // A CLI that predates the field, or a skew it has no fix for, is not a refusal.
        let unnamed = with(
            r#","versionSkew":{"cliVersion":"2.100.5","proxyVersion":"2.100.3","skewed":true,"relation":"cli-newer","warning":"w"}"#,
        );
        assert_eq!(unnamed.resolved().unwrap().version_refusal(), None);
        let incomparable = with(
            r#","versionSkew":{"cliVersion":"2.100.5","proxyVersion":"dev","skewed":true,"relation":"incomparable","warning":"w","remedy":"x"}"#,
        );
        assert_eq!(incomparable.resolved().unwrap().version_refusal(), None);
        // Still a live answer either way: the refusal is the shell's decision, not a parse failure.
        assert!(matches!(live_verdict(&named), LiveVerdict::Attach));
    }

    #[test]
    fn a_schema_this_app_does_not_know_is_unknown() {
        let future = LIVE.replace("ocx-resolve/1", "ocx-resolve/2");
        let resolution = read(Some(0), future.as_bytes(), b"");
        assert!(matches!(resolution, Resolution::Unknown(_)));
        assert!(resolution.reason().unwrap().contains("ocx-resolve/2"));
        assert!(!may_start(&resolution));
    }
}

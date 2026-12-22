//! A background service that runs this installation's own ocx, stopped for an update and resumed
//! afterwards (#8938).
//!
//! A Windows Task Scheduler service installed from this app's bundled CLI (or moved onto it) runs the
//! very ocx.exe the installer replaces. This app did not start that process, so the ordinary update
//! drain leaves it alone, and the installer would then meet a file in use. Before an update the
//! shell therefore stops such a service through its bundled `ocx service stop` and leaves a one-shot
//! marker naming the configuration home; the next run that proves nothing is listening on that home
//! starts the service again with `ocx service start` instead of starting a runtime of its own. A
//! stop that does not complete keeps the installer from starting.

use crate::resolve::{Resolution, Resolved};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::ShellExt;
use tokio::time::{timeout_at, Instant};

/// The marker's file name in the app's configuration directory.
pub const MARKER: &str = "service-resume.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub config_home: String,
}

pub fn marker_path(directory: &Path) -> PathBuf {
    directory.join(MARKER)
}

/// Write the marker through a temporary file and a rename, so a reader never sees half of it.
pub fn write_marker(directory: &Path, config_home: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    let marker = Marker {
        config_home: config_home.to_owned(),
    };
    let bytes = serde_json::to_vec(&marker).map_err(std::io::Error::other)?;
    let temporary = directory.join(format!("{MARKER}.tmp"));
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, marker_path(directory))
}

/// The marker, when one exists and parses. A malformed marker is no marker.
pub fn read_marker(directory: &Path) -> Option<Marker> {
    let bytes = std::fs::read(marker_path(directory)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn clear_marker(directory: &Path) {
    let _ = std::fs::remove_file(marker_path(directory));
}

/// Whether a marker in `directory` asks this run to start the service of `config_home`.
pub fn resume_requested(directory: &Path, config_home: &str) -> bool {
    read_marker(directory).is_some_and(|marker| marker.config_home == config_home)
}

/// What an update has to do about the service before the installer may run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateStop {
    /// No service runs this app's executable here.
    NotNeeded,
    /// Stop the service of this configuration home, then record that it was stopped.
    Stop { config_home: String },
    /// It could not be established; the installer must not start.
    Unknown(String),
}

/// The decision, from the bundled CLI's resolve answer. Only Windows replaces a running image.
pub fn update_stop(resolution: &Resolution, windows: bool) -> UpdateStop {
    if !windows {
        return UpdateStop::NotNeeded;
    }
    match resolution {
        Resolution::Unknown(reason) => UpdateStop::Unknown(format!(
            "whether a background service runs this app's runtime could not be established ({reason})"
        )),
        Resolution::Answered(answer) => decide(answer),
    }
}

fn decide(answer: &Resolved) -> UpdateStop {
    if answer.scheduler_service_runs_this_cli() {
        UpdateStop::Stop {
            config_home: answer.config_home.clone(),
        }
    } else {
        UpdateStop::NotNeeded
    }
}

fn app_directory(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok()
}

async fn run_bundled(
    app: &AppHandle,
    args: [&str; 2],
    config_home: Option<&str>,
    deadline: Instant,
) -> Result<(), String> {
    let command = match app.shell().sidecar("ocx") {
        Ok(command) => command.args(args),
        Err(error) => return Err(format!("the bundled CLI could not be started ({error})")),
    };
    let command = match config_home {
        Some(home) => command.env("OPENCODEX_HOME", home),
        None => command,
    };
    match timeout_at(
        deadline,
        crate::process_spawn::with_spawn_async(command.output()),
    )
    .await
    {
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(output)) => {
            let detail = String::from_utf8_lossy(&output.stderr);
            let detail = detail.trim();
            let code = output
                .status
                .code()
                .map_or_else(|| "no exit code".to_owned(), |code| code.to_string());
            Err(if detail.is_empty() {
                format!("ocx {} exited with {code}", args.join(" "))
            } else {
                format!("ocx {} exited with {code}: {detail}", args.join(" "))
            })
        }
        Ok(Err(error)) => Err(format!("the bundled CLI could not be run ({error})")),
        Err(_) => Err(format!(
            "ocx {} did not finish before the deadline",
            args.join(" ")
        )),
    }
}

/// Before an update: stop a service that runs this app's executable and record it for the next
/// run. Err means the installer must not start.
pub async fn stop_for_update(app: &AppHandle, deadline: Instant) -> Result<(), String> {
    let resolution = crate::resolve::run(app, deadline).await;
    match update_stop(&resolution, cfg!(target_os = "windows")) {
        UpdateStop::NotNeeded => Ok(()),
        UpdateStop::Unknown(reason) => Err(reason),
        UpdateStop::Stop { config_home } => {
            let directory = app_directory(app)
                .ok_or_else(|| "the app's configuration directory is unavailable".to_owned())?;
            // Record first: a stop that lands but whose answer is lost must still be resumed.
            write_marker(&directory, &config_home).map_err(|error| {
                format!("the service resume marker could not be written ({error})")
            })?;
            // A failed stop keeps the marker: the task may have ended before its proof failed, and
            // resuming a service that is still running is only an attach.
            run_bundled(app, ["service", "stop"], None, deadline).await
        }
    }
}

/// On a run that proved nothing listens on `config_home`: start the service an update stopped,
/// if this run is the one it was recorded for. None when there is nothing to resume. The marker
/// stays until [`finish_resume`] sees the service answer, so a failed start is tried again.
pub async fn resume_if_requested(
    app: &AppHandle,
    config_home: &str,
    deadline: Instant,
) -> Option<Result<(), String>> {
    let directory = app_directory(app)?;
    if !resume_requested(&directory, config_home) {
        return None;
    }
    Some(run_bundled(app, ["service", "start"], None, deadline).await)
}

/// The replacement must serve the same home and port with this bundle's version.
fn replacement_serving(before: &Resolved, after: &Resolved) -> bool {
    after.config_home == before.config_home
        && after.port.effective == before.port.effective
        && after.cli_version == before.cli_version
        && after.liveness.status == crate::resolve::Status::Live
        && after.liveness.source.as_deref() == Some("runtime")
        && after.liveness.pid.is_some()
        && after.liveness.pid != before.liveness.pid
        && after.liveness.version.as_deref() == Some(before.cli_version.as_str())
}

/// Restart once through the existing service command, then verify before attaching.
/// Failure ends startup without starting a competing runtime.
pub async fn restart_stale_service(
    app: &AppHandle,
    before: &Resolved,
    deadline: Instant,
) -> Result<(), String> {
    run_bundled(
        app,
        ["service", "restart"],
        Some(&before.config_home),
        deadline,
    )
    .await?;
    let resolution = crate::resolve::run(app, deadline).await;
    if resolution
        .resolved()
        .is_some_and(|after| replacement_serving(before, after))
    {
        return Ok(());
    }
    Err("the replacement could not be verified on the original port".to_owned())
}

/// The resumed service answered: the marker has done its job.
pub fn finish_resume(app: &AppHandle) {
    if let Some(directory) = app_directory(app) {
        clear_marker(&directory);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        clear_marker, read_marker, resume_requested, update_stop, write_marker, UpdateStop,
    };
    use crate::resolve::{read, Resolution};

    const LIVE: &str = r#"{"schema":"ocx-resolve/1","cliVersion":"2.100.5","configHome":"C:\\Users\\u\\.opencodex",
        "port":{"effective":10100,"configured":10100,"source":"runtime-record"},
        "liveness":{"status":"live","pid":42,"port":10100,"source":"runtime-record","version":"2.100.5"}"#;

    fn answer(service: &str) -> Resolution {
        read(Some(0), format!("{LIVE}{service}}}").as_bytes(), b"")
    }

    #[test]
    fn only_a_live_scheduler_service_on_this_cli_is_stopped_for_an_update() {
        let ours = answer(
            r#","service":{"state":"registered","backend":"scheduler","runtime":"this-cli"}"#,
        );
        assert_eq!(
            update_stop(&ours, true),
            UpdateStop::Stop {
                config_home: "C:\\Users\\u\\.opencodex".to_owned()
            }
        );
        // Only Windows replaces a running image in place.
        assert_eq!(update_stop(&ours, false), UpdateStop::NotNeeded);
        for service in [
            r#","service":{"state":"registered","backend":"scheduler","runtime":"other"}"#,
            r#","service":{"state":"registered","backend":"native","runtime":"this-cli"}"#,
            r#","service":{"state":"registered","runtime":"this-cli"}"#,
            r#","service":{"state":"none"}"#,
            r#","service":{"state":"unknown"}"#,
            r#","service":{"state":"future"}"#,
            "",
        ] {
            assert_eq!(
                update_stop(&answer(service), true),
                UpdateStop::NotNeeded,
                "{service}"
            );
        }
        // A proven absence has nothing running to stop.
        let absent = read(
            Some(0),
            br#"{"schema":"ocx-resolve/1","cliVersion":"2.100.5","configHome":"/h","port":{"effective":10100,"configured":10100},"liveness":{"status":"absent-proven","pid":null,"port":null},"service":{"state":"registered","backend":"scheduler","runtime":"this-cli"}}"#,
            b"",
        );
        assert_eq!(update_stop(&absent, true), UpdateStop::NotNeeded);
    }

    #[test]
    fn a_restarted_service_must_serve_the_bundled_version_on_the_original_home_and_port() {
        let original = answer("");
        let original = original.resolved().unwrap();
        let mut replacement = original.clone();
        replacement.liveness.source = Some("runtime".to_owned());
        assert!(!super::replacement_serving(original, &replacement));
        replacement.liveness.pid = Some(43);
        assert!(super::replacement_serving(original, &replacement));

        for change in [
            |a: &mut crate::resolve::Resolved| a.liveness.version = Some("2.100.3".to_owned()),
            |a: &mut crate::resolve::Resolved| a.liveness.source = Some("config".to_owned()),
            |a: &mut crate::resolve::Resolved| a.port.effective = 10101,
            |a: &mut crate::resolve::Resolved| a.config_home = "/other".to_owned(),
        ] {
            let mut wrong = replacement.clone();
            change(&mut wrong);
            assert!(!super::replacement_serving(original, &wrong));
        }
    }

    #[test]
    fn an_unanswered_resolve_keeps_the_installer_from_starting() {
        let unknown = read(Some(1), b"", b"resolve: liveness is unknown");
        assert!(
            matches!(update_stop(&unknown, true), UpdateStop::Unknown(reason) if reason.contains("liveness is unknown"))
        );
    }

    #[test]
    fn the_marker_resumes_only_the_home_it_names_and_only_once_cleared() {
        let directory =
            std::env::temp_dir().join(format!("ocx-service-resume-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        assert!(!resume_requested(&directory, "C:\\h"));
        write_marker(&directory, "C:\\h").unwrap();
        assert_eq!(read_marker(&directory).unwrap().config_home, "C:\\h");
        assert!(resume_requested(&directory, "C:\\h"));
        assert!(!resume_requested(&directory, "C:\\other"));
        clear_marker(&directory);
        assert!(!resume_requested(&directory, "C:\\h"));
        // A malformed marker is no marker.
        std::fs::write(directory.join(super::MARKER), b"not json").unwrap();
        assert!(read_marker(&directory).is_none());
        let _ = std::fs::remove_dir_all(&directory);
    }
}

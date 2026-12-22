//! When an update may continue past a stop that left only Codex history work (#9674).
//!
//! `ocx stop` exits 79 when history cleanup did not finish and 80 when it refused to start, which
//! happens while Codex is open. The proxy is down either way, and both package updaters continue.
//! Reading them as "the runtime did not stop" blocked every Desktop update on such a computer.

use std::time::Duration;

use tokio::time::Instant;

use crate::proxy::{ProxyClient, ProxyError};
use crate::runtime_stop::StopResult;
use crate::sidecar::SidecarWatch;

const POLL: Duration = Duration::from_millis(100);

/// What this app observes for itself, beside what the stop reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Observed {
    child_exited: bool,
    port_refuses: bool,
}

/// The report alone is not enough: the child has to have exited and its port has to refuse.
fn may_install(result: &StopResult, observed: Observed) -> bool {
    result.is_history_only() && observed.child_exited && observed.port_refuses
}

/// Wait, within the drain's own deadline, for both observations. Anything else stays a failed stop.
pub async fn settled(
    result: &StopResult,
    proxy: &ProxyClient,
    watch: &SidecarWatch,
    deadline: Instant,
) -> bool {
    if !result.is_history_only() {
        return false;
    }
    loop {
        let observed = Observed {
            child_exited: watch.exit().is_some(),
            port_refuses: matches!(
                proxy.alive_within(deadline).await,
                Some(Err(ProxyError::Unreachable))
            ),
        };
        if may_install(result, observed) {
            crate::logging::log_once(
                "the update continues with Codex history work still owed",
                &result.describe(),
            );
            return true;
        }
        if Instant::now() + POLL >= deadline {
            return false;
        }
        tokio::time::sleep(POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{may_install, Observed};
    use crate::runtime_stop::read;

    const GONE: Observed = Observed {
        child_exited: true,
        port_refuses: true,
    };

    fn stop_owing(
        outcome: &str,
        exit: i32,
        down: bool,
        proxy: &str,
        owed: &str,
    ) -> crate::runtime_stop::StopResult {
        let document = format!(
            r#"{{"schema":"ocx-stop/1","ok":false,"outcome":"{outcome}","exitCode":{exit},"runtimeDown":{down},"service":"absent","proxy":"{proxy}","sharedTeardown":"skipped","message":"m"{owed}}}"#
        );
        read(Some(exit), document.as_bytes(), b"")
    }

    fn stop(outcome: &str, exit: i32, down: bool, proxy: &str) -> crate::runtime_stop::StopResult {
        stop_owing(
            outcome,
            exit,
            down,
            proxy,
            r#","teardownOutstanding":false"#,
        )
    }

    #[test]
    fn unfinished_history_beside_another_owed_teardown_blocks_the_install() {
        for owed in [
            r#","teardownOutstanding":true"#,
            r#","teardownOutstanding":null"#,
            "",
        ] {
            let result = stop_owing("history-incomplete", 79, true, "stopped", owed);
            assert!(!may_install(&result, GONE), "{owed:?}");
            assert!(result.may_check_silence(), "{owed:?}");
        }
        // Exit 80 is itself the proof that the kept receipts are the only ones.
        assert!(may_install(
            &stop_owing("history-deferred", 80, true, "stopped", ""),
            GONE
        ));
    }

    #[test]
    fn a_history_only_stop_installs_only_once_the_runtime_is_seen_gone() {
        for (outcome, exit) in [("history-incomplete", 79), ("history-deferred", 80)] {
            let result = stop(outcome, exit, true, "stopped");
            assert!(!result.is_stopped(), "{outcome}");
            assert!(may_install(&result, GONE), "{outcome}");
            for (child_exited, port_refuses) in [(false, true), (true, false), (false, false)] {
                let observed = Observed {
                    child_exited,
                    port_refuses,
                };
                assert!(!may_install(&result, observed), "{outcome} {observed:?}");
            }
        }
    }

    #[test]
    fn any_other_unfinished_stop_still_blocks_the_install() {
        for result in [
            stop("failed", 1, false, "stop-failed"),
            stop("failed", 1, true, "stopped"),
            stop("history-incomplete", 79, false, "stopped"),
            stop("history-incomplete", 79, true, "respawned"),
            stop("history-deferred", 80, true, "unknown"),
            stop("history-deferred", 79, true, "stopped"),
        ] {
            assert!(!may_install(&result, GONE), "{result:?}");
        }
    }
}

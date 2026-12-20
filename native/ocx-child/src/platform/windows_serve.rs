use std::os::windows::process::CommandExt;
use std::process::Command;

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

fn flags(keep_test_job: bool) -> u32 {
    let base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    if cfg!(debug_assertions) && keep_test_job {
        base
    } else {
        base | CREATE_BREAKAWAY_FROM_JOB
    }
}

pub(super) fn configure(cmd: &mut Command) {
    // Cargo owns the Windows integration test's whole process tree. Its
    // fixture must outlive the CLI command but must stay in the test job.
    #[cfg(debug_assertions)]
    let keep_test_job = {
        let key = "OCX_CHILD_TEST_KEEP_JOB";
        cmd.env_remove(key);
        std::env::var_os(key).as_deref() == Some(std::ffi::OsStr::new("1"))
    };
    #[cfg(not(debug_assertions))]
    let keep_test_job = false;
    cmd.creation_flags(flags(keep_test_job));
}

pub(super) fn spawn_error(error: std::io::Error) -> String {
    let message = format!("failed to spawn detached ocx-child serve: {error}");
    if error.raw_os_error() == Some(5) {
        format!(
            "{message}. Windows denied process creation. Check executable permissions and the launcher's job restrictions."
        )
    } else {
        message
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_debug_fixtures_may_opt_into_the_test_job() {
        let base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
        assert_eq!(flags(false), base | CREATE_BREAKAWAY_FROM_JOB);
        assert_eq!(
            flags(true),
            if cfg!(debug_assertions) {
                base
            } else {
                flags(false)
            }
        );
    }

    #[test]
    fn explains_access_denied_without_reclassifying_other_failures() {
        let message = |code| spawn_error(std::io::Error::from_raw_os_error(code));
        assert!(message(5).contains("Windows denied process creation"));
        assert!(!message(2).contains("job restrictions"));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrainObservation {
    Stopped,
    StopFailed,
    OwnershipUnknown,
}

/// Whether the app has enough evidence to use its Windows app-owned termination recovery.
///
/// A foreign or unidentified listener never reaches this path. The caller supplies the platform
/// and ownership facts so this decision stays pure and testable on every host.
pub fn should_force_terminate(
    windows: bool,
    observation: DrainObservation,
    app_child_owned: bool,
) -> bool {
    windows && app_child_owned && observation == DrainObservation::StopFailed
}

#[cfg(test)]
mod tests {
    use super::{should_force_terminate, DrainObservation};

    #[test]
    fn only_a_failed_windows_drain_with_an_app_owned_child_uses_the_recovery() {
        assert!(should_force_terminate(
            true,
            DrainObservation::StopFailed,
            true
        ));
        for (windows, observation, owned) in [
            (false, DrainObservation::StopFailed, true),
            (true, DrainObservation::OwnershipUnknown, true),
            (true, DrainObservation::Stopped, true),
            (true, DrainObservation::StopFailed, false),
        ] {
            assert!(!should_force_terminate(windows, observation, owned));
        }
    }
}

//! Agents that speak ACP.

pub mod agents;
#[cfg_attr(
    test,
    expect(
        clippy::disallowed_methods,
        reason = "Unmodified upstream billing tests spawn loopback fixtures on the test runtime"
    )
)]
pub mod usage_grok;

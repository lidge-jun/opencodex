#[expect(
    clippy::disallowed_methods,
    reason = "Upstream OAuth endpoint config reads its discovery override and tests use runtime-owned fixtures"
)]
pub mod grok_xai_oauth;

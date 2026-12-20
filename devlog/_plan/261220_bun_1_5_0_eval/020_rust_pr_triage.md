# 020 Rust native PR triage

`native/ocx-child` ships for five targets, including Windows x64 (`release.yml` calls `release-ocx-child.yml`,
whose matrix builds `ocx-child-windows-x64.exe`). The link WebSocket feature is off in normal builds on every
OS (`native/ocx-child/src/link_ws_advert.rs`). `ocx-host`, `ocx-acp` and `ocx-e2e` belong to the Rust engine,
which does not ship in this release.

| PR | Area | Verdict | Reason |
| --- | --- | --- | --- |
| #9882 | ocx-child data listener | P1 | Shipped binary. Answers management paths on the Child's local data listener with 404 instead of relaying them to the Home with the link credential. |
| #9885 | ocx-child Windows CLI pipes and shutdown | P1 | Shipped Windows binary. The CLI's detached child no longer holds the caller's pipes open, and parity shutdown stops waiting through backoff. |
| #9883 | ocx-child Windows WebSocket close | P2 | Code sits behind the link WebSocket feature, which is off in normal builds. |
| #9877 | ocx-host usage log bounds | P2 | Engine does not ship, and the change is 1,070 lines. |
| #9879 | ocx-acp Windows tree cleanup | P2 | Engine does not ship in this release. |
| #9875 | ocx-e2e credential isolation | P2 | Test harness only. Land only if green, current and trivially correct. |

P1 path: update the branch from dev, run a Terra review (security focus for #9882, at most two rounds),
record an explicit security review on #9882 as `MAINTAINERS.md` requires for security-boundary changes,
then squash-merge once exact-head PR CI is green. Any new finding beyond what the public diff shows stays in
scratch space, never in this directory.

## Recorded gap (from L3, 2026-12-20)

After #9932 (`f223d93c70`) the TypeScript combo preflight treats a minimal JSON keepalive heartbeat as
non-committing. `native/ocx-host` preflight (`preflight.rs`) still drops named SSE frames without data, which it
already did before #9932. In that case the Rust port can replay on another combo target where the TypeScript engine
commits. P2 and deferred: the Rust engine does not ship in this release. The fix belongs with a shared parity case
in the engine port (`devlog/_plan/261219_rust_proxy/`), added before the Rust behavior changes, as the root
AGENTS.md requires.

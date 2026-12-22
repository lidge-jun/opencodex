# Rust proxy evaluation: one dashboard, one active engine

Status: proposal. Base: dev at c2e10ee8b4. This plan ships no new engine,
setting, service registration or change to Quit. Keep the TypeScript proxy as
the reference and the only shipping runtime. Land small PRs on dev, never a
parallel runtime branch. Follow the [build guide](../../../native/BUILDING.md).

## Defaults and ownership

- Keep React for both the web dashboard and Tauri. The CLI and Desktop must
  agree on the same endpoint and service owner. Never choose an engine per turn.
- Proposed experimental controls: Rust engine **off**, background host after
  app exit **off**, shadow comparisons **off**. Missing preferences preserve
  current behavior. No automatic enrollment, account migration or autostart.
  These are not config keys or commands. Keep them separate from Compatibility
  Lab: a normal request must not import Lab, launch a second engine or start a timer.
- Today a close or macOS Quit gesture hides the window when a tray is available;
  tray Quit and no-tray close take the ownership-aware exit path. Hiding a window
  is not proof that its WebView or app process exited. See the [shell contract](../../../structure/desktop-shell.md)
  and [supervision rules](../../../structure/ops/desktop-supervision.md).

## Implementation order and exit criteria

1. **Baseline first.** Pin a TS revision, toolchain, OS and synthetic upstream.
   Run the same fixtures through a black-box driver using isolated homes and
   loopback only. Compare upstream dispatches as well as downstream status,
   headers, ordered SSE/WS events, tool IDs, usage, cancellation and persisted
   state. Normalize only documented nondeterminism, preserving ID relationships.
   Seed cases from [pool overload](../../../tests/responses/responses-pool-overload-failover.test.ts),
   [metadata before output](../../../tests/responses/combo-codex-ws-overload-failover.test.ts)
   and [replay vetoes](../../../tests/lib/turn-replay-gate.test.ts). Require a
   repeatable TS vs TS run and a deliberately mutated trace the harness rejects.
2. **Build in parallel after the contract freezes.** One integrator owns shared
   types and lockfiles. Separate PRs can cover normalization, framing and provider
   adapters. Start with a pure module, not a production listener. Each new TS fix
   gets a shared case and a matching Rust result or an explicit coverage gap.
   Never count unsupported cases as passes. Stop at modules if a separate daemon
   cannot demonstrate a material gain over the baseline.
3. **Integrate offline.** Add account selection, retry budgets, auth refresh and
   transport teardown under a deterministic clock. Test simultaneous requests,
   partial output, split chunks, cancellations and pinned accounts. Shadow only
   recorded synthetic inputs without network access, credentials, tools or writes
   to live state. Never duplicate a paid request. Block on any unexplained diff,
   duplicate dispatch, lost usage or incompatible state. Require separate security
   review for changes to credentials, service control or packaging.
4. **Prove the lifecycle independently.** First exercise a TS service with the
   existing shell. A future background-only Quit must verify owner, installation,
   generation and authenticated host acknowledgement before releasing supervision.
   Do not stop a CLI-owned or unknown process. If release fails, keep the app open
   and explain why. Closing the UI must preserve a streaming turn. Verify the same
   PID on reopen, one listener, no remaining app WebView or tray after full exit,
   and explicit stop, update, recovery and downgrade on macOS, Windows and Linux.
   A tray that remains present requires a different mode from host-only exit.
5. **Opt in, then promote separately.** Require a maintainer decision before any
   second runtime ships. Start with internal builds, then preview opt-in, then
   stable opt-in. Compare idle RSS/CPU, bytes written, p95 proxy overhead and
   first-event latency at fixed concurrency on the same hardware, with UI closed
   and open. Record sample sizes, thresholds and rollback evidence before each
   promotion. Changing the default and retiring TS are separate decisions.

## Switching and rollback drill

Validate binary, API version, reversible state format and ownership before
quiescing new admissions. Drain active turns with a deadline. On timeout, cancel
the switch and resume the old engine. Under a single transition lock, confirm the
old listener has stopped before starting the candidate on the same endpoint.
Commit the preference only after authenticated readiness and dashboard reattach.
On failure, confirm the candidate stopped before restoring the prior engine.
If identity is ambiguous, stop the transition and report it; never kill by port.
Recover an interrupted transition on the next launch without two writers. Test
both directions, including occupied port, failed health check and interrupted
update. Roll back future admissions only, never replay an in-flight request.

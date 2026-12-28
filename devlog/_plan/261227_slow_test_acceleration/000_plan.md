# Slow test acceleration

The slowest test files spend most of their time waiting on real timers or repeating identical
subprocess setup. Two Mistral cases alone wait 30 seconds each. This unit removes the waiting while
every case name, assertion and production default stays as it is. Contributors get shorter local runs
and shards.

## Loop specification

- **Archetype:** satisfy a specification, one work phase, one pull request to `dev`.
- **Trigger:** the two 30 s cases in `tests/providers/mistral-key-scope-refusal.test.ts` and the top rows
  of `scripts/ci/test-durations.tsv`.
- **Goal:** the Mistral pair under one second together, and a measured reduction per changed file.
- **Non-goals:** deleting or renaming test files, removing cases, workflow changes, regenerating the
  durations table, changing production timing.
- **Verifier:** per-file `bun test` before and after, case-name comparison, `bun run typecheck`,
  `bun run structure:check`, `bun run privacy:scan`, the size ratchet, hygiene and Lab boundary tests.
- **Stop condition:** all changed files green, audit findings resolved, pull request open.
- **Memory artifact:** this directory. Measurements go to `010_results.md`.
- **Outcomes:** done, or blocked if a wait turns out to need a production behavior decision.
- **Escalation:** any change that would alter a production default.
- **Resource bounds:** none stated, host limits apply.

## Mistral root cause

The slow pair is `scope refusal then 429 with 3 keys (removed)`, once per lane. Its own mock sends
`retry-after: 1`. The earlier `static` case sends `retry-after: 30` for a key string built from
`lane-status-size`, and the `removed` case builds the same string. The process-wide
`MistralBudgetPacer` in `src/providers/mistral-transport.ts` correctly holds that credential and model
for 30 s, so the later case waits it out. `afterEach` clears key cooldowns, which are a separate store.
Run alone, each case finishes in under 80 ms. Production behavior is correct, and the fix is a distinct
credential per case.

## Change map

| Pattern | File | Change |
| --- | --- | --- |
| Shared state | `tests/providers/mistral-key-scope-refusal.test.ts` | put `mode` in the key B string |
| Existing seam | `tests/helpers/codex-shim-install-fixture.ts` | set the 20 ms launcher observation window that the other shim files already use |
| Repeated setup | `tests/helpers/codex-cli-apply-fixture.ts` | pack and install each distinct package set once per process, then copy the tree |
| New seam | `src/lib/sse-idle-keepalive.ts` | `setSseIdleKeepaliveMsForTests`, default 15 000 ms, used by the two keepalive files |
| New seam | `src/messaging/mcp-reply-wait.ts` | optional `pauseMs` parameter, default 2 000 ms |
| New seam | `src/messaging/mcp-queue-rpc.ts` | optional `rpcTimeoutMs` parameter, default 12 000 ms |
| New seam | `src/providers/api-key-cooldown-store.ts` | test timing override for the retry ceiling and the shutdown retry |
| New seam | `src/lib/upstream-retry.ts` | test override for the 400 ms transient backoff base, used by `chat-native-spend`, `responses-pool-overload-failover`, `compact-transient-alternate`, `server-combo-tool-loop-continuation` and `upstream-failure-diagnostics` |
| Fixture value | `tests/server/combo-loopback-metered-consent.test.ts` | shorter `minIntervalMs`, the case already holds the send explicitly |
| Fixture value | `tests/adapters/step-cli-session.test.ts` | the fake child emits `close` when killed, as a real child does |
| Fixture value | `tests/update/update-restart-lease.test.ts` | explicit short grace where the child never exits by design |
| Fixture value | `tests/helpers/remove-tree.ts`, `anthropic-image-retry-e2e` | optional settle budget for the case that proves a refused drain |
| Fixture value | `test-runner`, `main-quota-provenance` | shorter child deadline in the case that must time out |
| Fixture value | `codex-provider-routing` | age the crashed lock record instead of sleeping past `STALE_AFTER_MS` |
| Clock | `github-copilot-oauth` | record the poll waits and assert their exact lengths, without sleeping them |

## Left alone on purpose

Waits that are the behavior under test stay real. These are the generation gate and release bound in
`test-run-lock-generation`, the 5 s launcher timeout cases in `codex-shim`, the shell deadlines in
`ci-bun-install-frozen`, and the lookup deadlines in `desktop-bundle-trust-async`.
`service-scheduler-restart-respawn-refusal` covers the real 7 s respawn window, so it also stays.

## Acceptance and activation

1. The Mistral file passes with every case, and reverting only the key string brings back the 30 s waits.
2. Each new seam has its default used by production callers. A search shows no production caller sets it.
3. For each changed file, the case-name list before and after is identical.
4. Timeouts still fire where a case tests a timeout. Those cases keep asserting the timeout outcome.

## Audit amendments

The independent plan audit returned GO-WITH-FIXES with six blockers. All six were accepted.

1. The `step-cli` escalation case gets a child that ignores SIGTERM, and asserts both signals.
2. The relay delay in `replay-refusal-parity` stays. The case allows 1 000 ms for the response head and the
   bounded read then has its own 1 000 ms limit, so a shorter delay could pass for the wrong reason.
3. The keepalive routes use a whole-second stall of at least 3 s and an interval of at most 500 ms, reset
   after each case. A case asserts the 15 000 ms default.
4. The npm template is copied by bytes with links kept verbatim. Per-root wrapper, trace and environment
   files are regenerated, and the launcher must resolve inside its own prefix.
5. The bundled child modules are dropped. `history-job` and the test home guard derive paths from their own
   module location, and a bundle would change both.
6. The queue RPC timeout is a trailing function parameter, forwarded by `queueMcpSend`, and never part of
   `QueueMcpOptions` or the tool input.

Further points taken: the reply pause stays at 2 000 ms where the pause is the subject, the cooldown waits
stay above the overridden ceiling, only children that never exit get a shorter grace, and Windows keeps
its child deadlines. Cases that already failed on this machine must fail identically before and after,
and hosted CI has to pass them.

## Consultation record

No architect consultation was run for this plan. The design adds only optional parameters and test-only
overrides that follow existing seams such as `setCodexShimProbeObservationMsForTests`. The independent plan
audit covers the design instead.

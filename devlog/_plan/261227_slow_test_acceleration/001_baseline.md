# Baseline measurement

One run of the repository wrapper on unchanged code at `bff45bea7`, Linux, Bun 1.5.0, four workers, 60 s
test timeout. Times are JUnit case totals per file. Files under 12 s are left out.

| Seconds | Cases | File |
| ---: | ---: | --- |
| 80.7 | 25 | `tests/clients/route-intent-connected.test.ts` |
| 71.5 | 52 | `tests/providers/mistral-key-scope-refusal.test.ts` |
| 68.6 | 11 | `tests/update/update-orchestrated-entry.test.ts` |
| 67.2 | 94 | `tests/codex-integration/codex-inject-integration.test.ts` |
| 66.0 | 43 | `tests/codex-integration/codex-cli-update-apply.test.ts` |
| 65.3 | 22 | `tests/codex-integration/messaging-mcp-wait.test.ts` |
| 55.1 | 13 | `tests/clients/route-intent-codex-transitions.test.ts` |
| 48.5 | 52 | `tests/clients/client-link-stop-recovery.test.ts` |
| 43.3 | 21 | `tests/cli/cli-config-command.test.ts` |
| 41.2 | 2 | `tests/responses/responses-idle-keepalive-routes.test.ts` |
| 39.5 | 85 | `tests/server/combo-loopback-metered-consent.test.ts` |
| 37.6 | 12 | `tests/codex-integration/codex-shim-autorestore.test.ts` |
| 37.5 | 42 | `tests/codex-integration/codex-catalog-sync-hardening.test.ts` |
| 36.5 | 181 | `tests/server/replay-refusal-parity.test.ts` |
| 35.7 | 19 | `tests/update/update-restart-lease.test.ts` |
| 35.6 | 24 | `tests/ci-workflows/ci-bun-install-frozen.test.ts` |
| 34.8 | 11 | `tests/service/service-scheduler-restart-respawn-refusal.test.ts` |
| 33.5 | 156 | `tests/service/stop-deferred-teardown.test.ts` |
| 31.0 | 5 | `tests/responses/sse-idle-keepalive.test.ts` |
| 31.0 | 54 | `tests/clients/client-link-stop-sibling.test.ts` |
| 30.3 | 33 | `tests/providers/api-key-cooldown-store.test.ts` |
| 29.1 | 50 | `tests/codex-integration/codex-catalog-restore.test.ts` |
| 28.6 | 55 | `tests/responses/responses-pool-overload-failover.test.ts` |
| 28.5 | 10 | `tests/codex-integration/codex-composed-acceptance.test.ts` |
| 27.7 | 10 | `tests/codex-integration/codex-shim-readiness.test.ts` |
| 26.4 | 71 | `tests/clients/client-link-stop.test.ts` |
| 26.2 | 23 | `tests/adapters/step-cli-session.test.ts` |
| 26.2 | 61 | `tests/cli/cli-provider.test.ts` |
| 26.2 | 22 | `tests/responses/chat-native-spend.test.ts` |
| 25.1 | 18 | `tests/service/doctor-codex-envkey-readiness.test.ts` |
| 24.9 | 115 | `tests/usage/upstream-failure-diagnostics.test.ts` |
| 24.7 | 107 | `tests/codex-integration/codex-shim.test.ts` |
| 24.4 | 7 | `tests/codex-integration/codex-cli-update-process-fixture.test.ts` |
| 24.0 | 75 | `tests/claude-integration/claude-native-passthrough.test.ts` |
| 22.7 | 123 | `tests/server/server-auth.test.ts` |
| 22.3 | 57 | `tests/cli/cli-models.test.ts` |
| 22.3 | 32 | `tests/update/update-sync-mutex.test.ts` |
| 21.6 | 54 | `tests/codex-integration/main-quota-provenance.test.ts` |
| 21.4 | 1 | `tests/update/update-orchestrated-pnpm-global-store-entry.test.ts` |
| 21.3 | 15 | `tests/ci-workflows/test-run-lock-generation.test.ts` |
| 20.8 | 63 | `tests/cli/cli-status-json.test.ts` |
| 20.5 | 13 | `tests/codex-integration/codex-sync-user-edits.test.ts` |
| 20.1 | 55 | `tests/config/settings-stream-mode.test.ts` |
| 19.5 | 1 | `tests/update/update-orchestrated-pnpm-entry.test.ts` |
| 19.2 | 169 | `tests/responses/responses-translated-reset.test.ts` |
| 18.9 | 39 | `tests/responses/compact-transient-alternate.test.ts` |
| 18.7 | 55 | `tests/clients/client-connect.test.ts` |
| 18.1 | 43 | `tests/ci-workflows/ci-crash-disposition.test.ts` |
| 18.1 | 26 | `tests/providers/github-copilot/github-copilot-oauth.test.ts` |
| 17.7 | 14 | `tests/claude-integration/messages-overflow-translated.test.ts` |
| 17.7 | 105 | `tests/ci-workflows/test-runner.test.ts` |
| 17.6 | 54 | `tests/codex-integration/main-account-hard-lock-auth.test.ts` |
| 17.1 | 158 | `tests/lib/upstream-retry.test.ts` |
| 16.8 | 17 | `tests/codex-integration/codex-provider-routing.test.ts` |
| 16.6 | 17 | `tests/cli/cli-help.test.ts` |
| 16.5 | 47 | `tests/codex-integration/codex-journal.test.ts` |
| 16.5 | 80 | `tests/server/server-google-antigravity-oauth-401-replay.test.ts` |
| 16.0 | 44 | `tests/clients/desktop-bundle-trust-async.test.ts` |
| 15.7 | 36 | `tests/cli/cli-access-audio-live.test.ts` |
| 15.6 | 61 | `tests/server/server-combo-tool-loop-continuation.test.ts` |
| 15.5 | 6 | `tests/adapters/anthropic/anthropic-image-retry-e2e.test.ts` |
| 15.4 | 15 | `tests/claude-integration/messages-overflow-native.test.ts` |
| 15.4 | 15 | `tests/claude-integration/messages-overflow-builtin.test.ts` |
| 14.9 | 12 | `tests/cli/cli-start-journal-order.test.ts` |
| 14.2 | 281 | `tests/server/server-combo-failover-e2e.test.ts` |
| 14.0 | 4 | `tests/codex-integration/messaging-local-cli.test.ts` |
| 13.8 | 122 | `tests/responses/chat-completions-endpoint.test.ts` |
| 13.5 | 32 | `tests/codex-integration/messaging-mcp-replies.test.ts` |
| 13.2 | 29 | `tests/ci-workflows/test-home-guard.test.ts` |
| 13.2 | 37 | `tests/cli/sibling-home-client-sync.test.ts` |
| 13.1 | 16 | `tests/codex-integration/messaging-remote-process.test.ts` |
| 12.9 | 37 | `tests/claude-integration/messages-proxy-refusals.test.ts` |
| 12.6 | 19 | `tests/codex-integration/messaging-mcp-queue.test.ts` |
| 12.4 | 20 | `tests/cli/cli-help-paths.test.ts` |

## Findings

- Cases that cluster at 1, 2, 5, 10, 15 and 30 seconds are timer waits. Most of the reducible time is there.
- `codex-cli-update-apply` runs real npm three times for every case, on identical inputs.
- A fresh `bun --eval` that loads `src/codex/inject` takes about 330 ms. The same modules bundled take about 120 ms.
- Three cases failed on unchanged code on this machine. They are the management plan case in
  `codex-cli-update-apply`, one relay case in `replay-refusal-parity` and one entry-point case in
  `codex-composed-acceptance`.
- A shell umask of 0002 makes the npm apply fixtures refuse their own prefix, so measurements use umask 022.

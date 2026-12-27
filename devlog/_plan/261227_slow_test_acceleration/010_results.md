# Results

The 26 affected files went from 697.9 s to 187.7 s, which saves 510.2 s. No case was lost, and five cases
that pin shipped defaults or cover a kept fallback were added.

Wall time of one `bun test <file>` process per file, run one after another on the same Linux machine with
Bun 1.5.0, umask 022 and the suite-load budgets that CI also uses. "Before" is `bff45bea7`. Machine load
varied between runs, so small differences are noise.

| File | Before (s) | After (s) | Saved (s) | Cases before / after |
| --- | ---: | ---: | ---: | ---: |
| `tests/providers/mistral-key-scope-refusal.test.ts` | 60.8 | 1.2 | 59.5 | 52 / 52 |
| `tests/codex-integration/codex-shim-autorestore.test.ts` | 36.9 | 1.7 | 35.2 | 12 / 12 |
| `tests/server/combo-loopback-metered-consent.test.ts` | 37.4 | 2.8 | 34.6 | 85 / 85 |
| `tests/responses/responses-idle-keepalive-routes.test.ts` | 40.6 | 6.5 | 34.0 | 2 / 2 |
| `tests/responses/sse-idle-keepalive.test.ts` | 30.6 | 1.1 | 29.5 | 5 / 6 |
| `tests/codex-integration/messaging-mcp-wait.test.ts` | 65.0 | 36.5 | 28.5 | 22 / 23 |
| `tests/adapters/step-cli-session.test.ts` | 26.4 | 0.1 | 26.3 | 23 / 24 |
| `tests/service/doctor-codex-envkey-readiness.test.ts` | 25.2 | 0.3 | 24.9 | 18 / 18 |
| `tests/codex-integration/codex-cli-update-apply.test.ts` | 47.7 | 22.8 | 24.9 | 43 / 43 |
| `tests/providers/api-key-cooldown-store.test.ts` | 28.1 | 3.8 | 24.3 | 33 / 34 |
| `tests/responses/responses-pool-overload-failover.test.ts` | 28.5 | 4.4 | 24.1 | 55 / 55 |
| `tests/responses/chat-native-spend.test.ts` | 24.2 | 2.6 | 21.6 | 22 / 22 |
| `tests/usage/upstream-failure-diagnostics.test.ts` | 19.0 | 1.4 | 17.7 | 115 / 115 |
| `tests/update/update-restart-lease.test.ts` | 36.4 | 19.0 | 17.3 | 19 / 19 |
| `tests/providers/github-copilot/github-copilot-oauth.test.ts` | 18.1 | 1.1 | 17.0 | 26 / 26 |
| `tests/responses/compact-transient-alternate.test.ts` | 18.8 | 2.1 | 16.8 | 39 / 39 |
| `tests/adapters/anthropic/anthropic-image-retry-e2e.test.ts` | 15.6 | 0.9 | 14.7 | 6 / 6 |
| `tests/server/server-combo-tool-loop-continuation.test.ts` | 15.6 | 1.5 | 14.1 | 61 / 61 |
| `tests/codex-integration/codex-provider-routing.test.ts` | 13.9 | 3.8 | 10.1 | 17 / 17 |
| `tests/codex-integration/codex-shim-readiness.test.ts` | 27.4 | 17.3 | 10.1 | 10 / 10 |
| `tests/codex-integration/messaging-mcp-queue.test.ts` | 12.7 | 5.6 | 7.1 | 19 / 20 |
| `tests/ci-workflows/test-runner.test.ts` | 17.9 | 12.4 | 5.5 | 105 / 105 |
| `tests/codex-integration/main-quota-provenance.test.ts` | 19.9 | 14.6 | 5.3 | 54 / 54 |
| `tests/codex-integration/codex-cli-update-process-fixture.test.ts` | 17.2 | 12.4 | 4.8 | 7 / 7 |
| `tests/codex-integration/messaging-mcp-replies.test.ts` | 13.4 | 11.1 | 2.3 | 32 / 32 |
| `tests/codex-integration/codex-cli-update-artifacts.test.ts` | 0.8 | 0.9 | -0.1 | 28 / 28 |
| **Total, 26 files** | **697.9** | **187.7** | **510.2** | 910 / 915 |

Case names were compared from the JUnit reports of both runs.

## Mistral

The file went from 60.8 s to 1.2 s. The two slow cases were waiting out a correct 30 s `Retry-After` hold
that an earlier case had put on the same synthetic key. No production code changed for this.

## Known local failure

The case `published Node launcher -> isolated management plan, lost-response apply retry, and CLI status` in
`codex-cli-update-apply` fails on this machine before and after the change, with the same error. Group-writable
parent directories were ruled out as the cause. Hosted CI decides this case.

## Not improved

- `codex-inject-integration` (67 s) starts a fresh Bun child for nearly every case. Bundling the child modules
  would cut about two thirds of each start, but `history-job` and the test home guard derive paths from their
  own module location. The idea was dropped.
- The two `route-intent` files (136 s together) and the orchestrated update files spend their time in real child
  processes and real package managers.
- `messaging-mcp-wait` keeps 36.5 s, because its remaining cases need the caller deadline to pass while a real
  helper process is running.
- `codex-shim-readiness` keeps 17.3 s in spawned CLI installs, which use the shipped 5 s observation window.

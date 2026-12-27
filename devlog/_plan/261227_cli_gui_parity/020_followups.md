# Owed commands

The dashboard or the management API can do these things and no `ocx` command can. Slices 2 to 10 take them by topic. A slice removes its rows here and moves the matching entry in `tests/cli/cli-gui-field-parity.test.ts` to the covered table, and the test fails while the two disagree.

## Fields

| Endpoint | Field | Topic | Since |
|---|---|---|---|
| `PUT /api/settings` | `replayRefusalRetryable` | runtime settings | 2026-12-27 |
| `PUT /api/settings` | `autoSpeed` | runtime settings | 2026-12-27 |
| `PUT /api/settings` | `codexMainAccountHardLockFallback` | main account protection | 2026-12-27 |
| `PUT /api/settings` | `compactionAdditionalInstructions` | compaction and retention | 2026-12-27 |
| `PUT /api/settings` | `compactionRecovery` | compaction and retention | 2026-12-27 |
| `PUT /api/settings` | `expectedCompactionRecoveryRevision` | compaction and retention | 2026-12-27 |
| `PUT /api/settings` | `reasoningRetention` | compaction and retention | 2026-12-27 |
| `PATCH /api/providers` | `project` | provider connection | 2026-12-27 |
| `PATCH /api/providers` | `location` | provider connection | 2026-12-27 |
| `PATCH /api/providers` | `apiKey` | provider connection | 2026-12-27 |
| `PATCH /api/providers` | `preserveResponsesReasoningContent` | provider behavior | 2026-12-27 |
| `PATCH /api/providers` | `transientRetryOn5xx` | provider behavior | 2026-12-27 |
| `PATCH /api/providers` | `codexDaybreakModel` | provider behavior | 2026-12-27 |
| `PATCH /api/providers` | `modelContextWindows` | provider behavior | 2026-12-27 |
| `PATCH /api/providers` | `openRouterRouting` | OpenRouter routing | 2026-12-27 |
| `PATCH /api/providers` | `modelOpenRouterRouting` | OpenRouter routing | 2026-12-27 |
| `PATCH /api/providers` | `autoReviewModel` | auto-review models | 2026-12-27 |
| `PATCH /api/providers` | `autoReviewModelOverrides` | auto-review models | 2026-12-27 |
| `PATCH /api/providers` | `restrictToLocalInteractive` | Antigravity ACP provider | 2026-12-27 |
| `PATCH /api/providers` | `quotaPolling` | Antigravity ACP provider | 2026-12-27 |
| `PATCH /api/providers` | `accountPoolStrategy` | Antigravity ACP provider | 2026-12-27 |

`expectedCompactionRecoveryRevision` is the concurrency check that travels with `compactionRecovery`, so one option covers both. `apiKey` replaces a stored key. The existing `ocx account add-key` adds one to the pool instead, and a new option has to read the key from stdin.

## Routes

| Route | What a command would do | Since |
|---|---|---|
| `GET /api/codex-auth/quota` | Print the raw stored quota snapshot | 2026-12-27 |
| `PUT /api/codex-auth/failover` | Set the upstream failover threshold on the running proxy | 2026-12-27 |
| `POST /api/model-discovery/acknowledge` | Clear chosen models from the recent arrivals | 2026-12-27 |
| `GET /api/antigravity-acp/accounts` | Show quota, strategy, accounts in use and cooldowns | 2026-12-27 |
| `GET /api/system/windows-replace-retries` | Print the Windows file-replace retry counters | 2026-12-27 |

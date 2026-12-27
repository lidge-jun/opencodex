# Owed commands

No dedicated `ocx` option sends these fields or routes to the running proxy. Most fields already have a generic way in, listed in the last column, which edits a whole document or the local config file. Slices 2 to 10 add the options by topic. A slice removes its rows here and moves the matching entry in `tests/cli/cli-gui-field-parity.test.ts` to the covered table, and the test fails while the two disagree.

## Fields

| Endpoint | Field | Topic | Since | Generic way today |
|---|---|---|---|---|
| `PUT /api/settings` | `replayRefusalRetryable` | runtime settings | 2026-12-27 | `ocx config set` |
| `PUT /api/settings` | `autoSpeed` | runtime settings | 2026-12-27 | `ocx config set` |
| `PUT /api/settings` | `codexMainAccountHardLockFallback` | main account protection | 2026-12-27 | `ocx config set` |
| `PUT /api/settings` | `compactionAdditionalInstructions` | compaction and retention | 2026-12-27 | `ocx config set` |
| `PUT /api/settings` | `compactionRecovery` | compaction and retention | 2026-12-27 | `ocx config set` |
| `PUT /api/settings` | `expectedCompactionRecoveryRevision` | compaction and retention | 2026-12-27 | Not needed outside the request |
| `PUT /api/settings` | `reasoningRetention` | compaction and retention | 2026-12-27 | `ocx config set` |

`expectedCompactionRecoveryRevision` is the concurrency check that travels with `compactionRecovery`, so one option covers both.

## Routes

| Route | What a command would do | Since |
|---|---|---|
| `GET /api/codex-auth/quota` | Print the raw stored quota snapshot | 2026-12-27 |
| `PUT /api/codex-auth/failover` | Set the failover threshold on the running proxy. `ocx config set upstreamFailoverThreshold` edits the local file | 2026-12-27 |
| `POST /api/model-discovery/acknowledge` | Clear chosen models from the recent arrivals | 2026-12-27 |
| `GET /api/antigravity-acp/accounts` | Show quota, strategy, accounts in use and cooldowns | 2026-12-27 |
| `GET /api/system/windows-replace-retries` | Print the Windows file-replace retry counters | 2026-12-27 |

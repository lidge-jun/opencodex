# Owed commands

No dedicated `ocx` option sends these fields or routes to the running proxy. Most fields already have a generic way in, listed in the last column, which edits a whole document or the local config file. Slices 2 to 10 add the options by topic. A slice removes its rows here and moves the matching entry in `tests/cli/cli-gui-field-parity.test.ts` to the covered table, and the test fails while the two disagree.

## Fields

None. Every field the dashboard sends to `PUT /api/settings` and `PATCH /api/providers` has a dedicated option. A field added without one gets a row here in this form.

| Endpoint | Field | Topic | Since | Generic way today |
|---|---|---|---|---|

## Routes

| Route | What a command would do | Since |
|---|---|---|
| `GET /api/codex-auth/quota` | Print the raw stored quota snapshot | 2026-12-27 |
| `PUT /api/codex-auth/failover` | Set the failover threshold on the running proxy. `ocx config set upstreamFailoverThreshold` edits the local file | 2026-12-27 |
| `GET /api/antigravity-acp/accounts` | Show quota, strategy, accounts in use and cooldowns | 2026-12-27 |

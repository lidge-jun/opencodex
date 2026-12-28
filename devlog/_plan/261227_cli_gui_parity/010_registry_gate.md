# Slice 1, registry truth and parity gates

Base `ba7e7a89e8`. Research was skipped: the change reverts with `git revert`, adds no dependency and follows the ratchets already in `tests/cli/cli-capabilities.test.ts`.

## Findings

| Finding | Evidence |
|---|---|
| Eleven routes have no command and no exemption | `tests/cli/cli-capabilities.test.ts`, `UNDECLARED_ROUTES_2026_08_28` |
| `ocx restart` calls `POST /api/system/restart` but has no capability | `src/cli/system-restart-client.ts`, `src/cli/dispatch.ts` |
| `ocx account agy` claims two HTTP routes and sends no request | `src/cli/account-agy.ts` |
| `POST /api/codex-auth/accounts` always answers 403 | `src/codex/auth-api/http.ts` |
| The capability-probe exemption describes a dashboard workflow that does not exist | no caller under `gui/src` |
| One-line usage omits declared subcommands in 13 commands | account 21, provider 18, models 10, link 6, logs 4, agent 4, claude 4, combo 3, connect 3, storage 2, v2 2, alias 1, disconnect 1 |
| Two comments in `tests/cli/cli-headless-parity.test.ts` deny commands that exist | `ocx integration native`, `ocx inspect routing-analytics` |

## Route decisions

| Route | Decision |
|---|---|
| `POST /api/system/restart` | Declare on a new `ocx restart` capability |
| `POST /api/windows-tray` | `local-transport`, `ocx tray` runs the same actions in process |
| `GET /api/update/badge` | `local-transport`, the hidden `ocx __update-badge` reads the same cached badge. The desktop surface is updater state in proxy memory with no CLI meaning |
| `POST /api/codex-auth/accounts` | `disabled`, retired workflow that always answers 403. The reason's description widens from 405 to any fixed refusal |
| `PATCH /api/codex-auth/pool-strategy`, `PATCH /api/oauth/accounts/pool` | `compatibility-alias`. The first is replaced by `PUT /api/pool/settings`, the second shares its branch with PUT |
| `PUT /api/disabled-models` | `compatibility-alias`. It replaces the whole hidden list, and the CLI changes named models through `PUT /api/model-visibility` |
| `GET /api/codex-auth/quota`, `GET /api/system/windows-replace-retries`, `POST /api/model-discovery/acknowledge`, `PUT /api/codex-auth/failover` | `deferred-verb`, owed in [020_followups.md](020_followups.md) |
| `POST /api/antigravity-acp/accounts` | `local-transport`, the CLI runs the same profile operations |
| `GET /api/antigravity-acp/accounts` | `deferred-verb`. Quota, accounts in use and cooldowns live in proxy memory, and `ocx account agy list` prints names only |

## File changes

| File | Change |
|---|---|
| `src/cli/capabilities-account-profiles.ts` | New. All `account` rows from the base file, in their order |
| `src/cli/capabilities-settings.ts` | New. `claude config`, `agent` and `api policy` rows from the base file, in their order |
| `src/cli/capabilities-base.ts` | Loses those rows, gains `restart` |
| `src/cli/capabilities.ts` | Appends the two leaves directly after the base rows |
| `src/cli/registry.ts`, `src/cli/account.ts` | Usage lines list every declared subcommand |
| `src/server/management/route-registry.ts` | The decisions above |
| `tests/cli/cli-gui-field-parity.test.ts`, `tests/helpers/gui-write-fields.ts` | New field gate and its scanner |
| `tests/cli/cli-registry-usage-parity.test.ts` | New usage gate |
| `tests/cli/cli-capabilities.test.ts`, `tests/cli/cli-headless-parity.test.ts` | Ratchet removed, stale comments corrected |
| `tests/helpers/cli-capability-data.ts`, `tests/cli/cli-capability-data.test.ts` | Admit the two leaves to the checked data graph |
| `tests/cli/cli-registry.test.ts` | The pinned `disconnect` usage gains its gateway form |
| `tests/server/management-route-registry.test.ts` | A test named for lab routes rejects every mutating `local-transport` route. Scope it to lab and list the two allowed mutating routes exactly |
| `scripts/test-layout/layout-cli.json`, `tests/fixtures/test-layout-expected.json` | Register the new tests |
| `structure/cli-management.md`, `structure/provider-completion-diagnostic.md` | Current contract of the split files and both gates, corrected probe description |
| `020_followups.md` | Dated ledger of owed fields and routes |
| `skills/ocx/references/` | Regenerated reference |
| `docs-site/src/content/docs/reference/cli/providers-accounts.md`, `agents.md` | The quoted `account` usage and the `combo` heading |

The aggregate order changes for the moved rows. The test that pins base rows first stays, and a content comparison against the base commit proves no moved row changed except `account agy`.

## Field gate

The scanner transpiles each `gui/src` file with Bun, tokenizes it and finds every reference to `/api/settings` and `/api/providers`. A reference is another method, a write whose body fields it can list, or an error. It looks for `method` and `body` inside conditional spreads too. Bodies it reads are object literals with shorthand and conditional spreads, and a local object with later assignments. A computed key or a body passed in as a parameter needs an entry that names a string union, an object type or a local function whose calls pass literals. Types are read from the original source. A URL outside a request call needs an exact entry with a count, and an unused entry fails.

Each field needs one of two entries.

- **Covered** names a capability, its option and an argv. The test checks the declaration, runs the real handler against a loopback fixture and requires the field in the captured request body. When the endpoint always refuses a field, the entry names the route and field that carry the value instead. `apiKey` is the only one. The provider PATCH answers 400 for it, so `ocx provider edit --api-key-stdin` uses `POST /api/providers/keys`.
- **Owed** means no dedicated option sends the field. It names a topic and the date, and needs a row in [020_followups.md](020_followups.md). It fails once the dashboard stops sending the field, or once a CLI module that calls the endpoint uses the field as an object key, an assignment target or a string literal. A module that already uses the same word for something else is listed with its exact number of uses.

| Enforcement field | Value |
|---|---|
| Surface | `bun test` in CI |
| Known bypass | A write whose URL is built from parts, so the path never appears whole. Adding an owed entry with a ledger row |
| Residual risk | Endpoints other than these two are covered by path only, in `tests/cli/cli-headless-parity.test.ts`. Only top-level body fields are compared, so a new key inside `compactionRouting` passes |
| Not compared | Third and later command words, so a missing `account main switch` passes |
| Final layer | Review of the ledger diff |

## Usage gate

For each visible command, the test reads the first operand of every synopsis in `usage` and compares it with the second token of the declared capabilities. A declared subcommand missing from the usage fails. For commands that declare subcommands, a listed name that is not declared fails unless it is in an exact table that says why. A command that declares no subcommands is compared with a recorded exact list. A lone placeholder such as `<subcommand>` counts as listing nothing. The `ocx account` help must contain every declared account subcommand and the exact `account agy` synopsis.

## Audit

An independent read-only audit returned five P1 and seven P2 findings. All were accepted. The two false exemption reasons, the owed check that matched bare words and the reverse usage rule are corrected above.

The audit of the finished change returned three P1 and six P2 findings, all accepted. The scanner now reads or refuses every branch of a spread and every callee, the ledger names the generic commands that already reach most fields, provider proofs go through the real dispatcher, and `ocx restart` declares its stop path.

## Acceptance

| Criterion | Proof |
|---|---|
| No unexplained route | Parity test with no allowlist |
| No silent field drift | Permanent fixtures for an unlisted field, an unused entry, an undeclared option, an argv that does not send the field, an owed field without a ledger row, one the dashboard dropped and one the CLI sends |
| Ledger names each owed route | Every route owned by the ledger appears there with its method |
| Unreadable writes fail | Fixtures for a spread variable, a computed key, a detached URL and options passed as a variable, plus each production shape |
| Usage stays complete | Fixtures for a missing name, an undeclared name and a placeholder |
| Rows preserved | Comparison of row content between the base commit and the branch |

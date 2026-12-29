# Unified quota, workflow budget and account diagnostics commands

Four management routes had no command: `GET /api/unified-quotas`, `GET /api/workflow-budget`, `POST /api/workflow-budget/clear` and `GET /api/oauth/accounts/diagnostics`. This slice adds one command for each question an operator asks of them. It is slice 8 of [000_plan.md](000_plan.md).

## Loop spec

| Field | Content |
|---|---|
| Archetype | Satisfy a written specification, one work-phase |
| Goal | The three commands below, documented, with the capability map and route registry in agreement |
| Non-goals | `gui/`, `src/cli/account*`, `src/cli/settings*`, `src/cli/provider*`, `src/cli/integrations*`, writing the workflow budget ceilings |
| Verifier | The commands under Checks, then hosted CI on the pull request head |
| Stop condition | Pull request to `dev` is open at a head that an independent review passed |
| Resource bounds | None stated, host limits apply |

## Commands

| Command | Route | Exit codes |
|---|---|---|
| `ocx quota [--provider <id>] [--refresh] [--json]` | `GET /api/unified-quotas` | 0, 1 request failed, 2 usage |
| `ocx budget status [--root <id>] [--limit <1-64>] [--json]`, also as bare `ocx budget` | `GET /api/workflow-budget` | 0, 1, 2 |
| `ocx budget clear --root <id> [--json]` | `POST /api/workflow-budget/clear` | 0, 1, 2, 4 root not tracked |
| `ocx inspect accounts --provider <id> [--json]` | `GET /api/oauth/accounts/diagnostics` | 0, 1, 2 |

`--json` prints the server payload unchanged. `ocx provider quota` keeps its route and output.

## Decisions

1. **Diagnostics live under `ocx inspect`.** It is the existing group for read-only views. `ocx account` belongs to another slice, and a new top-level word for one read would add a second place to look.
2. **Quota rows.** One row per account. A provider also gets its own row when it has no accounts (unless only its API key response headers are known), when it reports a kind of window or a credit balance that no account row carries, or when its reading is newer than the active account's. A reading at most 10 seconds newer is left out when it holds the same limits, each with the same printed share, credit counts and marks and a reset time within a minute on the same side of now, and the account row shows the status of its windows (not a failed read, a pause or a needed sign-in). Only the countdown and the age can then differ slightly. Each row keeps its own age. The last case matters after `--refresh`, which for xAI, Cursor, Kimi and others updates the provider report and leaves the account cache as it was. API key response headers give one row per key and model, because each model has its own limit.
3. **Quota cells.** 5h, weekly and credits show `left / used`. A `READ` column shows the age of the reading. Every other window goes to a last `OTHER` column, which appears only when a row needs it. Reset times are countdowns. A credit balance has an expiry, which is labelled as one. An unlimited plan prints `unlimited`. WorkBuddy and Kiro credits carry no currency sign.
4. **Status uses the dashboard thresholds** in `gui/src/quota/unified-model.ts`: warn from 70% used, critical from 90%, exhausted from 99.5%. The order is sign-in, pause, failed read, then percentages. These never set the status:
   - a window with `modelId` or `scope: "model"`, and a window not in effect
   - a window whose reset time has passed
   - the Kiro bonus and trial pools, which the monthly window already contains
   - a header limit that is stale, or that has no reset time and is older than its own window

   Antigravity is judged per model family. One spent family is named next to the status of the others, and the account is exhausted only when every family is.
5. **Circuit state is added to the projection.** `circuitState` is an optional field on a provider and on an account in `ocx.unified-quotas/1`, filled by the existing `collectProviderCircuitStates`. The table prints it only when it is not `closed`. The pool kind follows the sign-in mode, so `anthropic` with an API key is a key pool, and `openai` is a Codex pool only while pool mode is on.
6. **`/api/unified-quotas` joins the read-only link list.** A Remote Link Child holds no quota of its own, so without this the command is refused there and a machine column could never appear. The route already runs as a passive read. `refresh` stays refused over the link by the existing query rule. The list is kept twice, in `src/link/management-routes.ts` and `native/ocx-child/src/routes.rs`.
7. **The machine column** names the Home and appears only on a Remote Link Child.
8. **Budget error text.** The budget route nests its error as `{error:{code,message}}`, which the shared client prints as a bare status. `src/cli/budget.ts` reads the message itself, so no other command changes.
9. **One sign-in rule.** The projection read only the stored `needsReauth` flag, while the diagnostics route also counts an expired Kiro login whose refresh was refused. The projection now uses the same helper, `accountNeedsReauthForStatus`.

## Field chain for `circuitState`

| Stage | Where |
|---|---|
| Creation | `assembleUnifiedQuotas` from `collectProviderCircuitStates` |
| Serialization | `jsonResponse` in `unified-quota-routes.ts`, no change |
| Deserialization | `src/cli/quota.ts`. The dashboard parser copies named fields and drops this one, no change |
| Consumers | The status column. Unknown values are ignored |

## Files

| File | Change |
|---|---|
| `src/cli/quota.ts`, `src/cli/quota-table.ts` | New. Command, and the pure row and cell functions |
| `src/cli/budget.ts`, `src/cli/inspect-accounts.ts` | New |
| `src/cli/capabilities-quota-budget.ts`, `src/cli/capabilities.ts` | New rows and their registration |
| `src/cli/registry.ts`, `src/cli/dispatch.ts`, `src/cli/help.ts`, `src/cli/inspect.ts` | Registration |
| `src/server/management/route-registry.ts` | Four `deferred-verb` exemptions removed |
| `src/providers/quota-unified/unified-projection.ts` | `circuitState`, the shared sign-in rule |
| `src/link/management-routes.ts`, `native/ocx-child/src/routes.rs` | Link list |
| `tests/cli/cli-quota.test.ts`, `cli-budget.test.ts`, `cli-inspect-accounts.test.ts` | New |
| `tests/cli/cli-headless-parity.test.ts`, `tests/providers/unified-quota-projection.test.ts` | Coverage row, circuit cases |
| `tests/fixtures/link/ocx-child-conformance.json` | One allowed and one refused quota read |
| `scripts/generate-ocx-skill-surface.ts`, `skills/ocx/` | Domain for the new words, regenerated |
| `tests/ci-workflows/skill-ocx-generated.test.ts`, `tests/helpers/cli-capability-data.ts`, `tests/cli/cli-capability-data.test.ts` | Their own lists of command groups and capability files |
| `docs-site/`, `structure/` | Command reference, management API, contract documents |

## How each condition is triggered in tests

| Condition | Trigger and visible effect |
|---|---|
| Usage error | Unknown flag, missing value, unknown subcommand. Exit 2 and no request sent |
| `--refresh`, `--provider` | Request path carries `refresh=1` and the encoded id |
| No matching reading | Empty `providers`. One sentence that names the provider |
| Sign-in, pause, open circuit, passed reset | One account each. The status text differs |
| Provider report newer than the account cache | Account at 40%, provider at 95%. Both rows print |
| One or both Antigravity families spent | The family is named, or the account is exhausted |
| Kiro bonus at 99.99% with 12% monthly | Status stays ok |
| Old header limit at zero without a reset | Status stays unknown |
| Remote Link Child | A linked config and a fake Home. The machine column names the Home, and `--refresh` is refused with nothing sent |
| Untracked root | 404 body. Exit 4 with the server's sentence |
| Terminal control bytes in a label | Escaped before output |

## Checks

```bash
bun run typecheck
bun run skill:surface:check
bun run structure:check
bun run privacy:scan
bun run check:arch
bun run check:test-roster
env -u NO_PROXY -u no_proxy bun test tests/cli/ tests/server/management-route-registry.test.ts tests/test-layout.test.ts tests/ci-workflows/file-size-ratchet.test.ts tests/ci-workflows/skill-ocx.test.ts tests/ci-workflows/skill-ocx-generated.test.ts
env -u NO_PROXY -u no_proxy bun test tests/providers/unified-quota-projection.test.ts tests/server/unified-quota-routes.test.ts tests/server/link-management-relay.test.ts tests/clients/link-ocx-child-conformance.test.ts
cargo test --manifest-path native/ocx-child/Cargo.toml --test conformance
```

## Limits

The architect consultation of the planning procedure was not run. An independent review of the first version of this plan returned eleven findings. All of them are folded in above.

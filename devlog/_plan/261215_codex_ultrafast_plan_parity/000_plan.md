# 000 — Codex Ultra Fast entitlement, plan-type parity and eligibility surface: Plan

## Objective

Pool Ultra Fast fails closed with HTTP 503 on accounts whose live ChatGPT plan grants Ultra Fast
(Pro, Pro 500) when no Codex runtime is recorded or the recorded runtime predates the GPT-6.2 rows.
Root cause: Ultra Fast eligibility is read from the authenticated `/backend-api/codex/models` roster,
asked with `client_version` = gated floor (0.144.0). That roster omits the GPT-6.x rows whose
`minimal_client_version` is 0.153.0–0.177.0, so `ultraFastModels` is empty and every account is
ineligible. Related defects in the same surface:

1. Alternate-account retry on an Ultra Fast request turns "no eligible alternate" (`CodexModelAvailabilityError`)
   into a proxy 503 and discards account #1's real upstream error.
2. Plan-type allowlists are stale: WebSocket `codex.rate_limits` frames drop `plan_type` for
   `prolite`, `promax`, workspace and education plans; desktop-compatibility native identity accepts only plus/pro.
3. Caller `service_tier: "default"` (Codex's explicit Standard sentinel, `SERVICE_TIER_DEFAULT_REQUEST_VALUE`;
   Codex's own `service_tier_for_request` omits it from the outbound body) is forwarded verbatim upstream.
4. A malformed persisted `ultraFastAccountIds` silently becomes `[]`, disabling Pool Ultra Fast; the
   allowlist and per-account eligibility are invisible in the dashboard, Management API settings and CLI.
5. `codexAuth.ultraFastDesc` names only GPT-6 Astra and GPT-6.1 Sol; `NATIVE_ULTRAFAST_MODELS` also has GPT-6.2 Astra/Sol.

## Loop-spec

- Archetype: verifier-defined (focused Bun tests + typecheck + structure/privacy gates + GUI build).
- Write scope: files named in 010; out of scope (owned by other changes): `src/codex/runtime.ts`, `src/codex/mac-app-bundle.ts`,
  `src/codex/catalog/effort.ts`, `src/codex/catalog/parsing.ts`, `src/responses/parser.ts`, `src/reasoning-effort.ts`,
  `src/server/effort-policy.ts`, `src/server/responses/configuration-update-effort.ts`, `src/codex/forward-transport-headers.ts`,
  `src/server/index/serve-options.ts`, `src/server/index/websocket-handler.ts`, `src/server/memories.ts`.
- Bounds: one PR to `dev`; no merge. Files must stay below the 2000-line ratchet; new files <= 600 lines;
  `src/codex/model-entitlements.ts` (1972) and `src/codex/auth-context.ts` (1981) must not grow net — move code out first.

## Work-phase map

| WP | Doc | Slice | Depends on |
|----|-----|-------|------------|
| 1 | 010_phase1.md | All five fixes, tests, structure/docs sync, PR | — |

Single work-phase: the five fixes share one verification surface and one PR.

## Accept criteria

- AC1: With no runtime file, an Ultra Fast Pool request for `gpt-6.2-sol` on an account whose roster (served only at
  client_version >= 0.166.0) advertises `ultrafast` is dispatched; regression test fails on origin/dev.
- AC2: Ultra Fast retry with no eligible alternate returns account #1's upstream status/body (no proxy 503).
- AC3: WS rate-limit frames keep `plan_type` for every known ChatGPT plan; desktop identity accepts paid personal and workspace plans; unknown strings still dropped/rejected.
- AC4: Caller `service_tier: "default"` on canonical OpenAI/ChatGPT Responses routes is omitted upstream and counts as Standard; GitHub Copilot and other non-OpenAI `default` semantics unchanged; echoed `response.completed.service_tier: "default"` changes no account eligibility state.
- AC5: Malformed `ultraFastAccountIds` salvages valid IDs or reads as unset (explicit `[]` still disables); diagnostics still flag it.
- AC6: Account list exposes cached live Ultra Fast models + allowlist membership; `GET/PUT /api/settings` and `ocx system settings --ultra-fast-accounts` read/write the allowlist; GUI Codex Auth card shows and edits it; all locales updated.
- AC7: `bun run typecheck`, focused tests, `bun run structure:check`, `bun run privacy:scan`, `git diff --check`, `bun run lint:i18n`, `cd gui && bun run build` green.

## Outcome (D)

Implemented on branch `fix/codex-ultrafast-pro200-parity` in one work-phase. All accept criteria met (AC1-AC7).
AC1 regression proven against `origin/dev`: a pool roster fixture that lists the `ultrafast` tier only for
`client_version >= 0.166.0` yields no Ultra Fast model on the base (asked at 0.144.0) and `gpt-6.2-sol` on this branch.
Retry miss (B) needed no source change: `CodexModelAvailabilityError` already extends the accepted
`CodexPoolAuthenticationError`; regression tests now pin the no-alternate path for Ultra Fast and gated models.
Final review approved after three rounds (removed-account pruning in the GUI allowlist, docs command name).

Did not improve / open: `bun run test:changed` exceeded its 900 s budget on a loaded host; the failures it printed and
the credential-watcher and Link-stop failures reproduce identically on `origin/dev`, so the full suite is left to CI.

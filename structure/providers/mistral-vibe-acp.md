# Mistral Vibe (ACP, local) Provider

`src/adapters/vibe-acp/` drives Mistral Vibe's local ACP agent (`vibe-acp`) over the Agent Client Protocol (ACP v1)
as the `mistral-vibe-acp` preset in `src/providers/registry/entries-gateways.ts`. It is a separate provider from the
`mistral` API row: Vibe owns its sign-in, OpenCodex stores no credential for it, and a Vibe turn never moves to
the Mistral API or any other route. The row is keyless (`authKind: "key"`, `keyOptional`), lists one model, `vibe`
(the agent model configured in Vibe itself), and has no live model discovery: catalog discovery
(`src/codex/catalog/provider-models.ts`) and the dashboard provider test never request a model listing for a
`vibe-acp` row, even with `liveModels` on, and a custom row defaults to `liveModels: false`.

## Launch and Environment

- `binary.ts` resolves an absolute `OPENCODEX_VIBE_ACP_BIN` (a relative override is refused, never replaced by
  discovery), then `vibe-acp` on PATH, then `~/.local/bin`, `/usr/local/bin` and `/opt/homebrew/bin` on POSIX for
  launches with a minimal PATH. The adapter launches the real path of an executable regular file only.
- `process.ts` creates one private workspace per turn outside the OpenCodex home (`0o700` on POSIX, a private
  ACL on Windows). It is the spawn cwd and the ACP session cwd. The child is spawned with an empty argv and no
  shell; the process tree is reaped and the workspace removed after every turn, with a cleanup failure reported once.
- `env.ts` builds an allowlisted environment (paths, locale, CA trust, proxy settings, a private temp directory).
  Any `MISTRAL_*`, `OPENCODEX_*`, `OCX_*` or credential-shaped key is denied even if the allowlist grows: Vibe
  prefers `MISTRAL_API_KEY` from its environment, and a leaked key would bill the Mistral API instead of the Vibe
  sign-in. The row's `proxy` / `noProxy` go through `resolveProviderEgress` before spawn: a malformed value
  ends the turn with `vibe_acp_invalid_proxy` (400), `proxy: null` drops inherited proxies, and a proxy URL replaces
  them with loopback always bypassed.

## Protocol and Tools

- `acp.ts` frames one session per turn: `initialize` (no client capabilities) -> `session/new` (no MCP servers) ->
  `session/prompt` with a single text prompt. The prompt keeps the latest user message and drops the oldest
  history first under a 180,000-byte budget. stdout is bounded per line (8 MiB) and per turn (64 MiB); stderr
  is drained and never surfaced.
- Every `session/request_permission` is answered `cancelled` and other agent requests get "method not found".
  This is not a sandbox. Vibe runs unsandboxed as the user, so a tool its own approval policy runs without asking
  (file edits under the default policy, everything under auto-approve) and MCP servers configured in Vibe still act,
  confined only by the empty workspace cwd.
- Stop sends `session/cancel`, emits no error, and reaps the agent. Each `session/prompt` reserves and reports one
  physical send from the shared request budget.

## Failures

The adapter is runTurn-only and every failure is `retryable: false` with fixed proxy wording; child error text
never reaches the client. Codes: `vibe_acp_unavailable` (503, missing or unstartable executable),
`vibe_acp_auth_required` (401, ACP `-32000` or sign-in shaped), `vibe_acp_allowance_exhausted` (429, quota
shaped; the message says the turn is not retried on the API), `vibe_acp_protocol`, `vibe_acp_refused`,
`vibe_acp_turn_limit`, `vibe_acp_timeout` (10 minutes) and `vibe_acp_invalid_proxy`.

## Use Policy and No Fallback

- `policy.ts` reuses the Antigravity ACP signals (subagent and spawned-thread turns, Codex memory and automatic
  compaction turns, combo members and decision calls, subagent fallback, remote callers) with Vibe's codes
  `vibe_acp_interactive_only` and `vibe_acp_local_only`, and also refuses a route a routing profile selected.
  The shared `localInteractiveAcpRefusal` classifier keeps Vibe local and interactive regardless of
  Antigravity's [use policy](antigravity-acp.md#use-policy), which is open by default.
- `src/server/responses/vibe-acp-preflight.ts` answers those with a 403 before sidecars run (`core-pipeline.ts`, and
  direct unattended routed Compact in `compact.ts`). The refusal is marked non-replayable and is not a policy-candidate
  refusal, so neither a combo nor a routing profile hops from Vibe to another candidate. The adapter repeats the check.
- `src/config/schema/vibe-acp-references.ts` shares the combo and unattended-selector checks of
  `agy-acp-references.ts`: it refuses an API key, key pool, account setting or non-key `authMode` on the row and any use
  as a combo target, a combo `decisionModel`, a subagent fallback, a managed subagent default, automatic compaction,
  a `memoryModels` phase or the `shadowCallIntercept` target. A disk read drops those leaves with a warning
  (`src/config/load-degrade.ts`); candidate writes reject them.
- `ocx login mistral-vibe-acp` prints the Vibe sign-in instruction, the row is outside the key-login map, key validation
  refuses it before any request, and `ocx init` asks no key question. The dashboard shows the subscription CLI warning
  pointing at the `mistral` preset instead of a key field.

Tests: `tests/adapters/vibe-acp-adapter.test.ts`, `tests/server/server-vibe-acp.test.ts`, the Vibe block of
`tests/config/agy-acp-config.test.ts`, and `gui/tests/vibe-acp-provider-workspace.test.ts`.

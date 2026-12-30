# Unified Quota Projection And Shared UI

`GET /api/unified-quotas` serves `ocx.unified-quotas/1`: one read-only projection across the
proxy's existing quota stores while keeping every configured provider strictly separate (for
example `claude-cli` stays distinct from `anthropic`, `openai` stays distinct from `openai-apikey`,
and `agy-acp` stays distinct from `google-antigravity`).

## Backend projection

`src/providers/quota-unified/unified-projection.ts` (`projectUnifiedQuotas`) projects:

- Codex OAuth accounts and windows (`listCodexAuthAccountsSnapshot` / `StoredAccountQuota`);
- held provider quota reports (`heldProviderQuotaReports` + `refreshHeldClaudeCliReports`, or
  explicit active refresh only when `refresh=1` is requested outside a passive read);
- cached per-account OAuth quotas (hydrating passive `meta-muse` disk caches before projection),
  Claude CLI usage admission state and one row per named Claude CLI profile whose saved reading
  matches the account its files name, and Mistral Vibe (ACP) multi-profile passive observations
  (`src/adapters/vibe-acp/quota.ts`);
- passive API-key response-header limits (`listPassiveKeyLimits`);
- server-side Meta Muse 429 rate-limit observations (`src/providers/quota-unified/muse-observation.ts`),
  which read the in-memory request log by request start time (`timestamp`) across every enabled,
  non-paused, non-reauth `meta-muse` OAuth account (`deriveServerMuseLimitObservationsByAccount`)
  without browser `/api/logs` scraping, attaching per-account 429 windows and superseding stale held
  reports only when a live 429 is strictly newer than both the held report and the active account reading.
  A newer passive reading takes precedence over the held report. A manual clear suppresses older observations for that account.
  Active refresh can also list models and usage via the local Muse CLI. Its separate `muse-cli` row does
  not require an OAuth login or contribute to OAuth routing health.
- the OpenAI API prepaid balance state for `openai-apikey` (see below).

`src/server/management/unified-quota-routes.ts` exposes `GET /api/unified-quotas` with optional
`?provider=<name>` and `?refresh=1` query parameters and `Cache-Control: no-store`.
`src/server/management-api.ts` loads the handler lazily per namespace so startup stays cold and
`src/lab/` remains unreachable from the core request path. `src/providers/quota.ts` is not grown.
`GET /api/provider-quotas` in `src/server/management/provider-routes.ts` also attaches the
server-side Meta Muse 429 observation when no native report exists, keeping legacy consumers and
`gui/src/muse-limit-observation.ts` backwards compatible.

An OAuth account without an alias carries `maskedLabel`, the masked sign-in email that
`GET /api/oauth/accounts` already returns. `label` stays the alias or the opaque account label.

`circuitState` is optional on a provider and on an account. `assembleUnifiedQuotas` fills it from
`collectProviderCircuitStates` (`src/providers/account-pool/unified-pool-contract.ts`). The pool kind follows
the sign-in mode: `openai` is a Codex pool only in pool mode, an Anthropic instance is an OAuth pool only
with `authMode: "oauth"`, and a key provider uses its key cooldowns. `needsReauth` uses
`accountNeedsReauthForStatus`, the same rule as the account diagnostics route.

The route is on the read-only Remote Link list ([Remote Link](remote-link.md)), where it runs passively and
`refresh` is refused.

## Command line

`ocx quota` (`src/cli/quota.ts`) prints the payload unchanged with `--json`. `src/cli/quota-table.ts` builds the
table with the dashboard thresholds. These readings never set a status: model-only windows, windows not in
effect, windows whose reset has passed, the Kiro bonus and trial pools inside the monthly window, and header
counters that are stale or older than their own window without a reset time. Antigravity is judged per model
family, where a family with an expired reading counts as unknown. A spent credit allowance stays `critical`
while `routingQuota` says the provider is available. A provider row appears beside its accounts when it carries something they do not, including a newer
reading, because a refresh of some providers updates the report and not the account cache.
Coverage: tests/cli/cli-quota.test.ts.

## OpenAI API prepaid balance

`src/providers/quota-unified/openai-prepaid-balance.ts` is the contract shared by the proxy, the CLI
and the dashboard. `src/providers/quota-unified/openai-prepaid-projection.ts` builds the row. It
appears as `extensions.openaiPrepaidBalance` in `GET /api/unified-quotas` and as the top-level
`openaiPrepaidBalance` in `GET /api/provider-quotas`, which `ocx provider quota --json` returns.

- `status: "available"` carries `remaining` USD and the `updatedAt` of that balance read.
  `status: "unavailable"` carries a `QuotaUnknownReason` and has no amount field, so a missing
  balance cannot be read as $0. Rate-limit observations never set or refresh either state, and no
  amount is derived from local usage.
- OpenAI documents no endpoint or header for a remaining prepaid balance. The proxy sends no request
  for it. The organization cost and spend-limit endpoints need an Admin key and report spend, and the
  dashboard's billing paths are undocumented. The normal state is therefore `no_balance_source`. A
  future documented reader becomes `available` by publishing `creditsUsd` in its quota report.
- `organizationId` comes from the documented `openai-organization` response header that
  `src/providers/passive-key-observation.ts` records per key in memory. `organizationKeyCount` counts
  the unpaused keys observed in it, so one balance is shown once. The active key's organization is
  never guessed from another key. Until the active key is observed, a configured
  `OpenAI-Organization` request header supplies the identifier without a count. An environment
  reference in that header is resolved as the transport resolves it. Only the `org-` form is accepted
  from the configured header, so a reference to another secret is never displayed.
- Remote Link and Hub reads run inside `src/lib/passive-read.ts` and get the balance state without
  either organization field, in both routes. `projectUnifiedQuotas` reads that scope before it enters
  its own passive scope, because afterwards every cached read looks relayed.
- `ocx quota` shows `unknown` in the credits column for an unavailable balance.
- The row exists only for an enabled `openai-apikey` provider with key authentication, a stored key
  and the `https://api.openai.com` origin. A gateway under that id, the `openai` ChatGPT login and
  every other provider have none, and the dashboard drops the field on any other row. The dashboard
  does not persist the balance in its session cache.
- `gui/src/components/quota/OpenAiPrepaidBalance.tsx` renders both states for `UnifiedQuotaCard.tsx`
  and `ProviderCurrentQuota.tsx`. The OpenAI Billing link is a constant and is never taken from the
  wire. `gui/src/i18n/openai-balance-copy.ts` holds its copy.

## Shared frontend core and component family

- `gui/src/quota/unified-model.ts` owns canonical 3-tier severity thresholds (normal < 70%,
  warn 70–89%, critical >= 90%, exhausted >= 99.5%), remaining quota formatting and
  rounding, seconds/milliseconds timestamp normalization, countdown formatting, and runtime parsing
  of `ocx.unified-quotas/1`. Both the unified parser and the legacy report adapter preserve
  `scope: "model"` and `modelId`. Either marker makes the reading model-specific. Its own bar
  retains its tier, but it cannot set the card status, provider headline, urgency order or
  account pool flag. An account with only model limits has no measured shared peak.
  Antigravity's tagged Argon chip still shows its family usage alongside shared pools.
- `gui/src/quota/use-quota-clock.ts` owns one shared visibility-aware countdown clock bucket per
  granularity (`useQuotaClock`) and unified polling cadence (`useQuotaPollingCadence`) honoring
  `QuotaLiveRefreshSetting` (`gui/src/quota-live-refresh-pref.ts`).
- `gui/src/components/quota/` provides the shared component family (`UnifiedQuotaCard.tsx`,
  `UnifiedProviderQuotasSection.tsx`, `QuotaBarRow.tsx`, `QuotaStatusPill.tsx`,
  `QuotaRefreshControl.tsx`, `ResetTicketBadge.tsx`, and `unified-quota.css`) with typed
  provider-specific extension slots (Antigravity 2 model-family groups, Claude
  extra-usage/reset-grant, Codex 5h/7d, OpenAI prepaid balance, Grok credits, and Muse MSP).
- Live production wiring: `gui/src/pages/codex-set-multiauth.tsx` (`#codex-set` / Accounts & limits)
  mounts `UnifiedProviderQuotasSection` via `useUnifiedQuotaSnapshot`, whose cards list each account through
  `ProviderAccountQuotas.tsx` when a provider has several, or when only its accounts hold a reading or a failed check; `AccountQuotaTable.tsx`
  renders `QuotaBarRow` and `QuotaStatusPill`; `ProviderCurrentQuota.tsx` delegates refresh state
  to `QuotaRefreshControl`; `AnthropicResetGrants.tsx` and `GrokResetCoupons.tsx` delegate ticket
  badges to `ResetTicketBadge`; `QuotaSummaryBar.tsx` uses `QuotaStatusPill`, `useQuotaClock`, and
  `useQuotaPollingCadence`, with browser `/api/logs` Muse scraping removed now that server-side
  `muse-observation.ts` populates `/api/provider-quotas` and `/api/unified-quotas`.
- `gui/src/i18n/unified-quota-copy.ts` carries all 12 locales in one self-contained module without
  modifying the per-locale catalog files.
- `gui/src/components/QuotaBars.tsx` renders the rows from `gui/src/quota/bar-model.ts`, which also
  formats observation ages and reset times. `gui/src/quota/unified-model.ts` owns the shared
  thresholds and timestamp normalization.

## Remaining quota

Every dashboard provider uses `remainingPercentFromUsed` in `gui/src/quota/unified-model.ts`.
For a finite reading the dashboard clamps consumption to 0–100 and subtracts the floored
value from 100. At 99.5% consumption or higher, the result is zero. Missing readings stay
unknown. The localized `quota.remainingPercent` label, accessible value and bar fill use
the same integer, so 99.49% consumed leaves a 1% fill and 99.5% leaves an empty bar.

Cards, account tables, provider details, summary chips and the web tray share these rules.
Severity follows the original reading. Warnings start at 70% consumption and critical
status at 90%. Account switching thresholds, window selection, model allowances and
wire percentages retain their original meanings. See [Companion usage](companion.md)
for native surfaces.

Coverage lives in tests/providers/unified-quota-projection.test.ts,
tests/providers/provider-openai-prepaid-balance.test.ts, gui/tests/openai-prepaid-balance.test.tsx,
tests/server/unified-quota-routes.test.ts, gui/tests/unified-quota-ui.test.tsx,
gui/tests/codex-remaining-quota.test.tsx, and gui/tests/unified-quota-copy.test.ts.

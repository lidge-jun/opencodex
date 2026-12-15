# 010 — Phase 1: implementation map

## A. Ultra Fast entitlement client version (AC1)

NEW `src/codex/entitlement-client-version.ts` (lead, mechanical move): move the client-version block from
`src/codex/model-entitlements.ts` (`isUsableCodexClientVersion`, `deriveGatedClientVersionFloor`,
`ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS`, measured minimum, fallback, `composeGatedClientVersionFloor`,
`GATED_MODEL_CLIENT_VERSION_FLOOR`, test seams, `compareClientVersions`) without behavior change; model-entitlements
re-exports every previously exported name so imports keep working. `resolveCodexEntitlementClientVersion` stays
in model-entitlements if it depends on the runtime memo there.

Add to the new module:

```ts
/** Highest minimal_client_version across every pinned native row that can carry Ultra Fast
 *  (NATIVE_ULTRAFAST_MODELS plus roster-pinned rows), never below the gated floor. */
export const ULTRA_FAST_CLIENT_VERSION_FLOOR: string; // derived; 0.177.0 with today's pinned rows
/** max(usable inbound `version` header, runtime-or-gated version, ULTRA_FAST_CLIENT_VERSION_FLOOR). */
export function ultraFastEntitlementClientVersion(inbound: string | null | undefined, baseline: string): string;
```

Rationale: a separate floor keeps the gated (gpt-5.6/Daybreak) roster question at its measured version while the
Ultra Fast question asks at a version that returns the GPT-6.x rows. A newer client version only adds rows for these models.

MODIFY `src/codex/model-entitlements.ts`:
- `isDirectCallerEntitledToUltraFast(headers, modelId)`: version = `ultraFastEntitlementClientVersion(headers.get("version"), resolveCodexEntitlementClientVersion())`.
- NEW export `cachedCodexUltraFastModelsByAccount(config): ReadonlyMap<string, readonly string[]>` — cache-only (no fetch,
  no token refresh, no main lease beyond try-acquire like `cachedCodexDaybreakModelOptions`), confirmed, unexpired entries
  whose `clientVersion` >= `ULTRA_FAST_CLIENT_VERSION_FLOOR` and whose credential identity is current. Consumed by section E.

MODIFY `src/codex/auth-context.ts` (Ultra Fast pool snapshot, ~L1334): when `ultraFastPool`, pass
`clientVersion: ultraFastEntitlementClientVersion(headers.get("version"), resolveCodexEntitlementClientVersion())` to the
entitlement resolver. Non-Ultra-Fast gated lookups unchanged. Net line growth must be <= 0 (compact or move helper out).

MODIFY `src/server/responses/main-hard-lock-routing.ts` `modelEntitledAccountIds`: when `ultraFast`, pass the same version.

TESTS: NEW `tests/codex-integration/codex-ultrafast-entitlement-version.test.ts` — fetcher that returns the GPT-6.2 rows with
`ultrafast` only for `client_version >= 0.166.0`; no runtime file; assert pool eligibility for `gpt-6.2-sol`, the floor derivation
(>= every pinned GPT-6.x row, >= gated floor), inbound `version` above the floor is used verbatim, below is raised. Must fail on origin/dev.
Existing `GATED_MODEL_CLIENT_VERSION_FLOOR` tests must stay green unchanged.

## B. Alternate-account retry miss (AC2)

MODIFY `src/server/responses/core-codex-account.ts` (~L834): add `CodexModelAvailabilityError` to the expected retry-miss
union so the flow reaches the existing `no-alternate` return; first response body is not cancelled. TEST in
`tests/codex-integration/codex-ultrafast-hard-lock-interplay.test.ts` or a new sibling: account #1 returns 429/5xx on an Ultra Fast
request, no alternate eligible → client receives account #1's status/body.

## C. Plan types (AC3)

MODIFY `src/codex/plan.ts`: NEW `CHATGPT_PLAN_TYPES: ReadonlySet<string>` = free, go, plus, pro, prolite, promax, team, business,
self_serve_business_prolite, self_serve_business_usage_based, enterprise, enterprise_cbp_automation, enterprise_cbp_trial,
enterprise_cbp_usage_based, ent26, edu, edu_plus, edu_pro, education, k12, finserv, hc, hc_consumption, law, quorum, sci, sci_plus,
free_workspace. NEW `desktopUsageIdentityStructure(plan): "personal" | "workspace" | undefined` — personal for plus/pro/prolite/promax;
workspace for paid workspace/education plans; undefined for free, go, free_workspace, unknown.
MODIFY `src/server/responses/codex-ws-metadata.ts` PLAN_TYPES → `CHATGPT_PLAN_TYPES`.
MODIFY `src/codex/desktop-compatibility/native-identity.ts`, `usage-controller.ts`, `usage-policy.ts`: use the helper; identity
structure comes from it; policy types widen to `string` plan + `"personal" | "workspace"` structure; all other checks unchanged.
TESTS: extend `tests/clients/desktop-compatibility-native-identity.test.ts` and the WS metadata test (prolite/promax/team kept; `"bogus"` dropped).

## D. Explicit Standard sentinel (AC4)

MODIFY `src/providers/fastwire.ts` / `src/server/responses/core-normalize.ts` / `src/adapters/openai-responses/canonical-forward.ts`
as needed: on canonical OpenAI-family Responses forwarding (`isCanonicalOpenAiForwardProvider` routes incl. ChatGPT Codex backend), a
caller tier folding to `default` yields TierDecision drop (body field removed) unless `fastMode === true` (operator force, documented).
Other providers unchanged (Copilot `default`/`long_context`). Verify echoed `default` does not mutate Ultra Fast routing or eligibility state;
add regression tests near `tests/routing/fastwire-*.test.ts`.

## E. Allowlist trap + eligibility surface (AC5, AC6)

MODIFY `src/config/schema/config-schema.ts`: replace `.catch(() => [])` with a preprocess salvage: array → trimmed non-empty strings
(dedupe); non-empty array with no valid entry → undefined; non-empty string → [string]; other → undefined; `[]` stays `[]`.
`ultraFastAccountIdsSchema` (strict write validation, diagnostics) unchanged. Update `tests/config/config-load-degrade.test.ts`.

MODIFY `src/codex/auth-api/account-list.ts`: DTO adds `ultraFast?: { allowed: boolean; models?: string[] }` — `allowed` from the allowlist
(omitted list → true), `models` from `cachedCodexUltraFastModelsByAccount` (absent = not observed). Passive, no fetch.

MODIFY `src/server/management/config-routes.ts` (or a sibling module if size demands): GET `/api/settings` adds
`ultraFastAccountIds: string[] | null`; PUT accepts `ultraFastAccountIds: string[] | null` (null deletes the key; array validated with
`ultraFastAccountIdsSchema`, IDs must be `__main__` or a configured account), included in rollback like `ultraFastTier` and in the 400 hint.
MODIFY `src/cli/system-settings-parity.ts`: `--ultra-fast-accounts <all|none|id[,id...]>` → null / [] / array, read-back verified.

GUI (`$dev-design`, C2 app screen): `gui/src/components/UltraFastTierSetting.tsx` (+ sibling component file) adds an account allowlist section
under the switch: segmented "All eligible accounts" / "Selected accounts"; in Selected mode a checkbox list of accounts with plan and a live
eligibility note (models confirmed / not observed). Neutral controls, existing tokens and `ui.tsx` primitives, keyboard + labels, no native select.
i18n: new keys in every locale; update `codexAuth.ultraFastDesc` in all 13 locales to name GPT-6 Astra, GPT-6.1 Sol, GPT-6.2 Astra and GPT-6.2 Sol.
Catalog: `src/codex/catalog/build-entries.ts` account-bound Ultra Fast rows — withdraw the generated tier only when a confirmed cached roster
for that account (>= Ultra Fast floor) lacks the model's `ultrafast` tier; unknown keeps today's behavior. Keep `ultrafast-tier-honesty` tests green.

Docs: `structure/config.md` (allowlist salvage semantics), owning structure docs for entitlements / management API / responses tier;
`docs-site/src/content/docs/guides/codex-app-models.md` (+ locale pages that state the malformed-list behavior).
New tests registered in `scripts/test-layout/` + `tests/fixtures/test-layout-expected*.json`.

## Verification (C)

```
bun run typecheck                                   # exit 0
bun test <every new/changed test file> tests/codex-integration/codex-ultrafast-*.test.ts tests/codex-integration/codex-model-entitlement-*.test.ts tests/routing/fastwire-*.test.ts tests/clients/desktop-compatibility-*.test.ts tests/config/config-load-degrade.test.ts   # 0 fail
bun run test:changed                                # 0 fail (env-only failures named)
bun run structure:check && bun run privacy:scan && git diff --check   # exit 0
cd gui && bun run lint:i18n && bun test tests && bun run lint && bun run build                     # exit 0
```

## Audit round 1 resolutions (binding; supersede conflicting text above)

R1 (workspace usage rewrite): desktop-compatibility stays personal-only. `desktopUsageIdentityStructure` is replaced by
`isDesktopUsagePersonalPlan(plan)` = plus | pro | prolite | promax. native-identity, usage-controller and usage-policy accept
exactly that set with structure `personal`; workspace/education/free plans stay rejected (negative tests for team, business,
enterprise, edu, free, go, unknown). Reason: the reader validates plan/account/user claims only, not workspace structure or
administrative restrictions. Pro 100 (`prolite`) and Pro 500 (`promax`) are personal plans and are added.

R2 (version budget): the Ultra Fast roster version is TRUSTED and caller-independent:
`ultraFastEntitlementClientVersion(baseline) = max(baseline, ULTRA_FAST_CLIENT_VERSION_FLOOR)` where baseline is
`resolveCodexEntitlementClientVersion()` (selected runtime raised to the gated floor; a newer selected CLI wins). The inbound
`version` header is NOT used (caller-controlled, would spend the per-account version-miss budget, and below-floor values would
re-create the defect). `resolveCodexModelEntitlements` gains option `trustedClientVersion?: string`; Ultra Fast callers pass the
same value as `clientVersion` and `trustedClientVersion` so `admitVersionMiss` never charges it. Gated floor unchanged.
Test: exhausted version-miss budget does not block the Ultra Fast question.

R3 (sentinel scope): the drop lives in `src/server/responses/core-normalize.ts` tier settlement (~L283-309) gated by
`isOpenAiOperatedResponsesDestination` (`src/providers/openai-tiers-destination.ts`), so official OpenAI API and ChatGPT Codex
backend both change; `fastMode === true` operator force retained; every other provider unchanged (Copilot test).
End-to-end regression: echoed `response.completed.service_tier: "default"` leaves Ultra Fast eligibility/routing state untouched.

R4 (allowlist salvage): salvage only when intent is recoverable, otherwise stay fail-closed:
null → undefined (null expresses no restriction); non-empty string → [trimmed]; array → trimmed non-empty strings, deduped,
when at least one survives; array/other with no recoverable ID (`[""]`, `[1]`, `42`, `{}`) → `[]` (fail-closed, as today);
explicit `[]` → `[]`. The invalid raw value is reported through config diagnostics and `GET /api/settings`
(`ultraFastAccountIdsInvalid: true`) and shown in the GUI so the lockout is no longer silent. structure/config.md L106 updated.

R5 (cache projection): `cachedCodexUltraFastModelsByAccount` reads exactly one cache key per account: the current trusted Ultra
Fast version. Entry must be confirmed, unexpired, `credentialIdentity` current; native main additionally requires the profile
claim (try-acquire), the current main bearer fingerprint (`credentialFingerprint` of the live main credential, same check
`modelsForCredential` uses) and the current credential mutation epoch if the entry records one. No multi-version merging.

R6 (docs): also update structure/catalog.md (account-bound Ultra Fast rows), structure/codex-account-controls.md (allowlist
surface), docs-site es/guides/codex-app-models.md and every locale page that states the malformed/empty list behavior.
Auth/management surface changes are called out for security review in the PR. Add a non-Ultra-Fast gated-model retry
regression for finding B. Test files registered in test layout.

## Audit round 2 resolutions (binding; supersede R2/R4/R5 where they conflict)

R4' (allowlist, final): persisted `null` → `[]` (fail-closed, unchanged). Salvage only: non-empty trimmed string → [it];
array with >= 1 recoverable trimmed non-empty string → those IDs (deduped). Whitespace-only string, `[""]`, `[1]`, numbers,
objects → `[]`. Omission → undefined. Explicit settings PUT `ultraFastAccountIds: null` deletes the key (operator intent).
Tests cover null, whitespace string, omission, mixed array, invalid array, explicit [].
Invalid flag: `src/config/diagnostics.ts` passive raw read adds a warning beginning `ultraFastAccountIds` when the raw persisted
value fails `ultraFastAccountIdsSchema` (no value contents in the message). `GET /api/settings` sets
`ultraFastAccountIdsInvalid` from `readConfigDiagnostics({ passive: true }).warnings` exactly like the existing
`mainAccountHardLock.configIssues` filter.

R2' (trusted version + eviction): no public trusted-version argument. `resolveCodexModelEntitlements` gains option
`ultraFast?: true`; when set it computes `clientVersion = trusted = ultraFastEntitlementClientVersion(resolveCodexEntitlementClientVersion(null, loader))`
internally. `boundedCacheSet` per-account trimming evicts the oldest keys whose version is NOT one of the two locally trusted
versions (runtime/gated-trusted and Ultra Fast trusted), falling back to oldest overall only if every key is protected. Tests:
four caller-version keys plus both trusted keys → trusted keys survive; `cachedCodexDaybreakModelOptions` still sees the runtime key.

R5' (projection safety): `cachedCodexUltraFastModelsByAccount` is display/advertisement-only: it feeds the account-list DTO and
can only WITHDRAW the generated Ultrafast tier from an account-bound catalog row; it never grants dispatch (dispatch always
re-resolves through `resolveCodexModelEntitlements`). It reads one key per account (the Ultra Fast trusted version), requires
confirmed + unexpired + current `credentialIdentity` (same resolver as `cachedCodexDaybreakModelOptions`) and, for native main,
the try-acquired profile claim plus `entry.credentialFingerprint === credentialFingerprint(live main token)` read once under the
claim; unreadable/busy → omitted (treated as unobserved, which keeps today's behavior). No epoch field is added.

R6' (docs): translated docs-site pages that describe generated account-bound Ultrafast tiers are updated with the English page.

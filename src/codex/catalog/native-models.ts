/** Reserve wire identity, not a globally available native catalog registration. */
export const NATIVE_RESERVE_MODEL = "gpt-reserve";

/** ChatGPT/Codex wire id observed for the account-native Daybreak Blue surface. */
export const NATIVE_DAYBREAK_BLUE_MODEL = "gpt-daybreak-blue-latest";

/**
 * SHIPPED as of 2026-09-03: openai/codex `ed391d4dd` (#42607, bundled model catalog) and
 * `1f7b99922` (#42619, Amazon Bedrock catalogs). The registration is no longer speculative —
 * `src/codex/data/upstream-models.json` now pins the real row, so this slug is SELF-DESCRIBED
 * and must not borrow another model's capability metadata.
 *
 * Still NOT wire-normalized: unlike Daybreak the slug IS the wire id.
 *
 * Deliberately NOT account-gated (owner decision, 2026-09-04, reaffirmed during rollout).
 * Upstream `available_in_plans` lists 23 plans including `free`, but the model is rolling out,
 * so a given account's Codex surface may still answer
 * `"The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account."`
 * — the same refusal Daybreak returns. Gating on an entitlement roster would hide the row until
 * that roster catches up; listing it means the request dispatches and the real upstream status
 * is what the user sees. Evidence: devlog/_plan/260904_astra_release_alignment/021.
 */
export const NATIVE_GPT6_ASTRA_MODEL = "gpt-6-astra";

/**
 * GPT-6 Sol and Luna, announced 2026-09-22 (https://openai.com/index/introducing-gpt-6-sol-and-luna/).
 *
 * SELF-DESCRIBED: the authenticated roster probe on 2026-09-23
 * (`/backend-api/codex/models?client_version=0.155.0`, main account) returned a full row for each,
 * pinned verbatim in `src/codex/data/roster-pinned-models.json` because codex-rs has not bundled
 * them yet. Sol ships low..ultra; Luna ships low..max and must not be widened to ultra.
 *
 * Not account-gated, for the same owner decision that ungated `gpt-6-astra`: the rows list 24
 * plans, and hiding a flagship until a roster confirms it reads as opencodex losing the model.
 * Listing them means the request dispatches and the user sees the real upstream status.
 */
export const NATIVE_GPT6_SOL_MODEL = "gpt-6-sol";
export const NATIVE_GPT6_LUNA_MODEL = "gpt-6-luna";

/**
 * GPT-6.1 Sol, announced 2026-09-29 (https://openai.com/index/introducing-gpt-6-1-sol/).
 * Astra and Luna stay on GPT-6.
 *
 * SELF-DESCRIBED: its row is pinned verbatim in `src/codex/data/roster-pinned-models.json` from
 * openai/codex `codex-rs/models-manager/models.json` after #49318, which also made it the Codex
 * catalog default (priority 1). Ladder low..ultra with default effort low, and the GPT-6
 * 272,000 / 872,000 context pair in that pinned row; the effective native default is now 500,000
 * (NATIVE_GPT61_SOL_CONTEXT). Ungated for the same owner decision as Sol and Luna.
 */
export const NATIVE_GPT61_SOL_MODEL = "gpt-6.1-sol";

/**
 * GPT-6.1 Terra, announced 2026-10-26 (https://openai.com/index/introducing-gpt-6-1-terra/).
 * Its verbatim openai/codex models.json row is roster-pinned (captured 2026-10-27):
 * low..ultra, default low, native 500,000 / 872,000 context, multi-agent v2, Fast only.
 * Self-described and ungated alongside GPT-5.6 Terra; no default or roster migration.
 */
export const NATIVE_GPT61_TERRA_MODEL = "gpt-6.1-terra";

/** Self-described flagships pinned from openai/codex #62106. */
export const NATIVE_GPT62_SOL_MODEL = "gpt-6.2-sol";
export const NATIVE_GPT62_ASTRA_MODEL = "gpt-6.2-astra";

/** Self-described flagship pinned from openai/codex #67276 (rust-v0.177.3). */
export const NATIVE_GPT63_ASTRA_MODEL = "gpt-6.3-astra";

/**
 * Unreleased GPT-6 Astra variant. No public row exists anywhere — neither the codex-rs bundle nor
 * the 2026-09-23 main-account roster probe carries it — so it is ACCOUNT-GATED: hidden and
 * request-refused until an authenticated `/models` roster lists it for that account. Absence is
 * the only signal that exists for it, which is exactly the Daybreak Blue situation.
 *
 * Capability metadata is borrowed from `gpt-6-astra` (a capability alias); presentation is its
 * own. No minimum client version is recorded for it: none has been measured.
 */
export const NATIVE_GPT6_ASTRA_MINOR_MODEL = "gpt-6-astra-minor";

/**
 * Context pair every GPT-6 native ships in its upstream row: a 272,000-token default window
 * against an 872,000-token ceiling (and input limit) reached only through the long-window opt-in.
 * The built-in GPT-6 rows and every configured native (below) inherit this one value, except
 * GPT-6.1 Sol and Terra and GPT-6.2 Sol, whose default windows are 500,000.
 */
export const NATIVE_GPT6_CONTEXT: Readonly<{ contextWindow: number; maxContextWindow: number; maxInputTokens: number }> =
  Object.freeze({ contextWindow: 272_000, maxContextWindow: 872_000, maxInputTokens: 872_000 });

/**
 * GPT-6.1 Sol through Codex & Work: OpenAI raised the default context from 272k to 500k
 * (Tibo Sottiaux, 2026-10-11, https://x.com/thsottiaux/status/2109430343346581527), while
 * overrides stay allowed and the model maximum is described as 1M. The original pinned row
 * reads 272,000 / 872,000, and built-in natives never take roster values, so the default
 * lives here. The 872,000 ceiling (and input limit) is kept on purpose: the announcement does
 * not say how "1M" maps onto the native window and input fields, and raising maxInputTokens
 * would assert an input allowance nobody has measured. Overrides therefore clamp to 872,000.
 */
export const NATIVE_GPT61_SOL_CONTEXT: Readonly<{ contextWindow: number; maxContextWindow: number; maxInputTokens: number }> =
  Object.freeze({ ...NATIVE_GPT6_CONTEXT, contextWindow: 500_000 });

/** GPT-6.1 Terra's native row ships 500,000 default / 872,000 maximum (not the API window). */
export const NATIVE_GPT61_TERRA_CONTEXT: Readonly<{ contextWindow: number; maxContextWindow: number; maxInputTokens: number }> =
  Object.freeze({ ...NATIVE_GPT6_CONTEXT, contextWindow: 500_000 });

/** Pinned row a configured native borrows its capability metadata from: the current Sol. */
export const CONFIGURED_NATIVE_OPENAI_TEMPLATE_MODEL = NATIVE_GPT62_SOL_MODEL;

/**
 * Native ChatGPT/Codex ids whose availability is proven per authenticated account.
 *
 * Membership is expensive: it hides the row from the catalog, `/v1/models`, the dashboard and
 * the desktop projection until an authenticated `/models` roster confirms it, AND it makes
 * `auth-context.ts` refuse the request before it is sent. Both halves fail closed on ABSENCE of
 * evidence, not on a denial.
 *
 * The flagship models are deliberately NOT here (owner decision, 2026-09-04). #3442 made
 * discovery ask upstream under an adequate client version, which guarantees the QUESTION is
 * fair but cannot guarantee an ANSWER: an unconfirmed account, a timed-out fetch, or a shard
 * that has not caught up all produce the same silent disappearance, and a model vanishing from
 * the picker reads as "opencodex lost my model" rather than "upstream did not confirm it".
 * Listing them unconditionally means the request dispatches and the user sees the real upstream
 * status. `disabledModels` remains the visibility lever.
 *
 * The cost, accepted knowingly: Pool routing no longer prefers an account that owns the model,
 * so a multi-account user may take one upstream 400 and one alternate retry where they used to
 * be routed straight to the owner. Nothing unsafe — each account still sends its own credential
 * — and `gpt-6-astra` has shipped this way since 6f634eddc.
 *
 * `gpt-daybreak-blue-latest` stays gated. It has no shipped catalog row anywhere, so absence is
 * the only signal that exists for it, and the ungating decision was scoped to the flagships.
 * Evidence: devlog/_fin/260904_flagship_native_always_visible/.
 */
export const ACCOUNT_GATED_NATIVE_OPENAI_MODELS: ReadonlySet<string> = new Set([
  NATIVE_DAYBREAK_BLUE_MODEL,
  // Same footing as Daybreak: no shipped row, so absence is the only evidence available.
  NATIVE_GPT6_ASTRA_MINOR_MODEL,
]);

/**
 * Account-native aliases whose Codex capabilities track another pinned native row.
 *
 * This is catalog metadata inheritance only. Routing always preserves the requested
 * wire id for the separately billed API-key `daybreak-*-latest` surface, so the two never
 * collapse into each other.
 *
 * On Codex login, the catalog keeps the selected Daybreak identity. The outgoing concrete
 * model and Blue program are resolved from the serving credential's authenticated roster in
 * src/server/responses/codex-daybreak-wire.ts. This capability template does not select the wire model.
 */
const NATIVE_OPENAI_CAPABILITY_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  [NATIVE_DAYBREAK_BLUE_MODEL]: "gpt-5.6-sol",
  [NATIVE_GPT6_ASTRA_MINOR_MODEL]: NATIVE_GPT6_ASTRA_MODEL,
});

/**
 * Native slugs that carry their OWN pinned upstream row rather than an alias's borrowed one.
 *
 * Membership authorizes `upstreamNativeEntryForSlug` to return the pinned entry directly. It is
 * an explicit list, not a structural `PINNED_UPSTREAM_MODELS.has(slug)` predicate: the pin also
 * holds `gpt-5.5`, `codex-auto-review` and the Daybreak rows, and admitting those into
 * `UPSTREAM_NATIVE_ENTRIES` would newly authorize replacing their persisted catalog rows during
 * sync — an invariant that map's own comment reserves for the GPT-5.6 family. The snapshot
 * keeps rows this runtime does not expose, which is exactly why presence in the pin cannot be
 * the predicate: `gpt-5.4` is still pinned (hidden, with an upgrade to Terra) after its retirement.
 */
const selfDescribedNativeModels = new Set<string>([
  NATIVE_GPT6_ASTRA_MODEL,
  // Rows come from roster-pinned-models.json via pinnedNativeModelRows(), not the codex-rs pin.
  NATIVE_GPT6_SOL_MODEL,
  NATIVE_GPT6_LUNA_MODEL,
  NATIVE_GPT61_SOL_MODEL,
  NATIVE_GPT61_TERRA_MODEL,
  NATIVE_GPT62_SOL_MODEL,
  NATIVE_GPT62_ASTRA_MODEL,
  NATIVE_GPT63_ASTRA_MODEL,
]);

export const SELF_DESCRIBED_NATIVE_OPENAI_MODELS: ReadonlySet<string> = selfDescribedNativeModels;

/**
 * Native ids whose capability metadata is inherited from another pinned native row.
 *
 * Membership here is about METADATA INHERITANCE only, and is independent of whether the
 * slug is also present in `NATIVE_OPENAI_MODELS`. `gpt-daybreak-blue-latest` is now in BOTH:
 * it inherits Sol's capability shape AND is a supported account-gated native id (owner decision,
 * devlog 260816_codexrs_multiagent_v2_and_history_perf/011).
 *
 * The maps that consume the union of these two lists (`PINNED_NATIVE_CAPABILITY_ENTRIES`,
 * `UPSTREAM_NATIVE_ENTRIES`) are keyed by slug, so an overlapping id collapses to one
 * entry. Catalog row generation iterates `NATIVE_OPENAI_MODELS`, then entitlement evidence limits
 * it to at most one bare row and one row per entitled account selector.
 */
export const NATIVE_OPENAI_CAPABILITY_ALIAS_MODELS = Object.freeze(
  Object.keys(NATIVE_OPENAI_CAPABILITY_SOURCES),
);

export function isNativeOpenAiCapabilityAliasModel(slug: string): boolean {
  return Object.hasOwn(NATIVE_OPENAI_CAPABILITY_SOURCES, slug) || (configuredNativeSlugs.has(slug) && !discoveredNativeRows.has(slug));
}

/**
 * Native slugs whose Codex-forward CUSTOM row inherits authoritative native metadata.
 *
 * Two shapes qualify and the distinction matters only to `upstreamNativeEntryForSlug`:
 * a capability ALIAS borrows another model's pinned row, while a SELF-DESCRIBED native has its
 * own. Every consumer that asks "does this custom row get real native capabilities and a real
 * product label" wants both, which is why they call this rather than the alias check —
 * `gpt-6-astra` stopped being an alias when its own row was pinned, and gating on
 * `isNativeOpenAiCapabilityAliasModel` alone would have silently demoted it to a bare-slug label
 * with no inherited ladder.
 */
export function hasNativeOpenAiCapabilityMetadata(slug: string): boolean {
  return isNativeOpenAiCapabilityAliasModel(slug) || SELF_DESCRIBED_NATIVE_OPENAI_MODELS.has(slug);
}

export function nativeOpenAiCapabilitySourceSlug(slug: string): string {
  return NATIVE_OPENAI_CAPABILITY_SOURCES[slug]
    ?? (configuredNativeSlugs.has(slug) && !discoveredNativeRows.has(slug) ? CONFIGURED_NATIVE_OPENAI_TEMPLATE_MODEL : slug);
}

/**
 * Presentation identity per capability alias. Capability metadata (context, ladder, modalities)
 * is inherited from the source model; the NAME and description are the alias's own product
 * identity — hardcoding one alias's label would present every other alias as the wrong product.
 */
export const NATIVE_OPENAI_ALIAS_PRESENTATION: Readonly<Record<string, { displayName: string; description: string }>> = Object.freeze({
  [NATIVE_DAYBREAK_BLUE_MODEL]: {
    displayName: "Daybreak Blue",
    description: "Frontier general-purpose model with safeguards for defensive cybersecurity work.",
  },
  [NATIVE_GPT6_ASTRA_MINOR_MODEL]: {
    displayName: "GPT-6-Astra-Minor",
    description: "Unreleased GPT-6 Astra variant; shown only when your account's Codex roster lists it.",
  },
});

export function nativeOpenAiAliasPresentation(slug: string): { displayName: string; description: string } | undefined {
  return NATIVE_OPENAI_ALIAS_PRESENTATION[slug]
    ?? (configuredNativeSlugs.has(slug) && !discoveredNativeRows.has(slug) ? configuredNativePresentation(slug) : undefined);
}

/** `gpt-6-nova` -> `GPT-6-Nova`, the same casing upstream uses for its own GPT-6 rows. */
export function configuredNativeOpenAiDisplayName(slug: string): string {
  return slug.split("-").map((part, index) => (
    index === 0 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)
  )).join("-");
}

function configuredNativePresentation(slug: string): { displayName: string; description: string } {
  return {
    displayName: configuredNativeOpenAiDisplayName(slug),
    description: "OpenAI native model added through providers.openai.models; uses GPT-6.2-Sol capabilities.",
  };
}

/**
 * Native OpenAI model ids that this release can route and restore with authoritative metadata.
 *
 * `gpt-daybreak-blue-latest` is entitlement-gated upstream: it is absent from codex-rs's
 * bundled catalog and reaches a client only through an authenticated `/models` response.
 * It is listed here by explicit owner decision so the capability template exists without waiting
 * for an observation, because opencodex injects `model_catalog_json` and codex-rs therefore builds
 * a `StaticModelsManager` whose refresh is a no-op — an entitled account had no way to
 * discover it on a clean install.
 *
 * Availability is not static: catalog sync and Pool routing require the account's authenticated
 * `/models` roster to contain account-gated slugs. An unconfirmed or unentitled account never
 * receives the request. `disabledModels` remains the independent user visibility control.
 *
 * Devlog: 260816_codexrs_multiagent_v2_and_history_perf/011 §4-bis.
 */
export const BUILT_IN_NATIVE_OPENAI_MODELS: readonly string[] = Object.freeze([
  "gpt-5.5",
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  NATIVE_DAYBREAK_BLUE_MODEL,
  NATIVE_GPT6_ASTRA_MODEL,
  NATIVE_GPT6_SOL_MODEL, NATIVE_GPT6_LUNA_MODEL,
  NATIVE_GPT61_SOL_MODEL,
  NATIVE_GPT61_TERRA_MODEL,
  NATIVE_GPT62_SOL_MODEL,
  NATIVE_GPT62_ASTRA_MODEL,
  NATIVE_GPT63_ASTRA_MODEL,
  NATIVE_GPT6_ASTRA_MINOR_MODEL,
]);

/**
 * The built-in list plus configured and discovered natives in registration order. The array and
 * Set below are shared by reference across the catalog, `/v1/models` and the dashboard, so
 * registration edits them in place rather than replacing them.
 */
export const NATIVE_OPENAI_MODELS: string[] = [...BUILT_IN_NATIVE_OPENAI_MODELS];

export const SUPPORTED_NATIVE_OPENAI_SLUGS = new Set(NATIVE_OPENAI_MODELS);

/**
 * Configured natives: bare `gpt-*` ids an operator lists under `providers.openai.models` on the
 * canonical Codex forward provider, so a new upstream GPT model needs a config entry rather than a
 * release — the way a Claude id listed under `providers.anthropic.models` already works.
 *
 * A configured native borrows `gpt-6.2-sol`'s pinned row (ladder, modalities, instructions, speed
 * tiers) under its own generated name, uses the GPT-6 272k/872k context pair, and is never
 * account-gated. Filtering the config lives in `src/config/derived-registries.ts`; this module stays
 * import-free because the GUI bundles it. Registration runs inside `loadConfig` and every config
 * persist/reconcile path, so any process that loads config — `ocx ensure` included — sees it.
 */
const configuredNativeSlugs = new Set<string>();
const discoveredNativeRows = new Map<string, Record<string, unknown>>();
type ConfiguredNativeListener = (current: readonly string[], removed: readonly string[]) => void;
const configuredNativeListeners: ConfiguredNativeListener[] = [];

const CONFIGURED_NATIVE_SLUG = /^gpt-[a-z0-9][a-z0-9.-]*$/;

/** Whether a bare id may become a configured native (shape, not built in, not retired or reserve). */
export function isEligibleConfiguredNativeOpenAiModel(id: string): boolean {
  return CONFIGURED_NATIVE_SLUG.test(id)
    && !BUILT_IN_NATIVE_OPENAI_MODELS.includes(id)
    && !RETIRED_NATIVE_OPENAI_MODELS.has(id)
    && id !== NATIVE_RESERVE_MODEL;
}

export function configuredNativeOpenAiModels(): readonly string[] {
  return [...configuredNativeSlugs];
}

export function isConfiguredNativeOpenAiModel(slug: string): boolean {
  return configuredNativeSlugs.has(slug);
}

/** Replace the configured set. Ineligible ids are ignored; built-in entries are never touched. */
export function setConfiguredNativeOpenAiModels(ids: readonly string[]): void {
  const next = [...new Set(ids.filter(isEligibleConfiguredNativeOpenAiModel))];
  const previous = [...configuredNativeSlugs];
  if (next.length === previous.length && next.every((id, index) => id === previous[index])) return;
  configuredNativeSlugs.clear();
  for (const id of next) configuredNativeSlugs.add(id);
  refreshDynamicNativeOpenAiModels();
}

export function discoveredNativeOpenAiModels(): readonly string[] {
  return [...discoveredNativeRows.keys()];
}

export function discoveredNativeOpenAiRow(slug: string): Record<string, unknown> | undefined {
  const row = discoveredNativeRows.get(slug);
  return row ? structuredClone(row) : undefined;
}

/** Validated roster rows stay self-described; a later built-in registration wins automatically. */
export function setDiscoveredNativeOpenAiModels(rows: readonly Record<string, unknown>[]): void {
  for (const slug of discoveredNativeRows.keys()) selfDescribedNativeModels.delete(slug);
  discoveredNativeRows.clear();
  for (const row of rows) {
    if (typeof row.slug !== "string" || !isEligibleConfiguredNativeOpenAiModel(row.slug)) continue;
    discoveredNativeRows.set(row.slug, structuredClone(row));
    selfDescribedNativeModels.add(row.slug);
  }
  refreshDynamicNativeOpenAiModels();
}

function dynamicNativeOpenAiModels(): string[] {
  return [...new Set([...configuredNativeSlugs, ...discoveredNativeRows.keys()])];
}

function refreshDynamicNativeOpenAiModels(): void {
  const next = dynamicNativeOpenAiModels();
  const removed = NATIVE_OPENAI_MODELS.filter(id => !BUILT_IN_NATIVE_OPENAI_MODELS.includes(id) && !next.includes(id));
  NATIVE_OPENAI_MODELS.splice(0, NATIVE_OPENAI_MODELS.length, ...BUILT_IN_NATIVE_OPENAI_MODELS, ...next);
  SUPPORTED_NATIVE_OPENAI_SLUGS.clear();
  for (const id of NATIVE_OPENAI_MODELS) SUPPORTED_NATIVE_OPENAI_SLUGS.add(id);
  for (const listener of configuredNativeListeners) listener(next, removed);
}

/** Keep derived tables in step with the configured/discovered union, including metadata updates. */
export function subscribeConfiguredNativeOpenAiModels(listener: ConfiguredNativeListener): void {
  configuredNativeListeners.push(listener);
  listener(dynamicNativeOpenAiModels(), []);
}

export function resetConfiguredNativeOpenAiModelsForTests(): void {
  setConfiguredNativeOpenAiModels([]);
}

/**
 * Natives this runtime used to ship that upstream has since retired.
 *
 * Leaving `NATIVE_OPENAI_MODELS` is not enough on its own. An account-bound observation admits
 * any native it sees that is NOT already in `SUPPORTED_NATIVE_OPENAI_SLUGS` — that is how a
 * genuinely new upstream model reaches one entitled account before this repo knows about it. A
 * retired slug fails that same membership test, so a stale `selector/gpt-5.4` row persisted in a
 * user's catalog or models cache would be re-observed as an unknown native and synthesized
 * straight back into the picker, one sync after the removal took it out.
 *
 * This set is the difference between the two cases: unknown-and-new is admitted, known-and-dead
 * is refused. It is deliberately explicit rather than a version heuristic, because the only
 * thing that makes a slug retired is upstream withdrawing it.
 */
export const RETIRED_NATIVE_OPENAI_MODELS: ReadonlySet<string> = new Set([
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark",
]);

/**
 * Natives that retain the physical main account as a read-free sentinel during a native-main
 * drain, instead of reading as unavailable and letting the subagent fallback chain advance.
 *
 * This used to be spelled `ACCOUNT_GATED_NATIVE_OPENAI_MODELS`, which was never what it meant:
 * the sentinel protects the atomic main claim so a routed fallback cannot bypass it, and that
 * has nothing to do with entitlement. The two sets were identical in practice, so the accident
 * went unnoticed until the flagships were ungated (2026-09-04) and the predicate would have
 * flipped false — letting a drain silently rewrite the operator's configured subagent model.
 *
 * It is an explicit list rather than `SUPPORTED_NATIVE_OPENAI_SLUGS`, which would have widened
 * the sentinel to `gpt-5.5` as well. That
 * model was never covered, and widening would turn "fell back and answered" into a
 * maintenance error for the most commonly configured fallback slug in the repo. Membership is
 * the set the drain behaviour was actually reasoned about: the account-gated natives plus the
 * flagships that just left that set.
 */
export const NATIVE_MAIN_DRAIN_SENTINEL_MODELS: ReadonlySet<string> = new Set([
  ...ACCOUNT_GATED_NATIVE_OPENAI_MODELS,
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  NATIVE_GPT6_ASTRA_MODEL,
  // Astra Minor arrives through the gated spread above; Sol and Luna are ungated flagships.
  NATIVE_GPT6_SOL_MODEL,
  NATIVE_GPT6_LUNA_MODEL,
  NATIVE_GPT61_SOL_MODEL,
  NATIVE_GPT61_TERRA_MODEL,
  NATIVE_GPT62_SOL_MODEL,
  NATIVE_GPT62_ASTRA_MODEL,
  NATIVE_GPT63_ASTRA_MODEL,
]);

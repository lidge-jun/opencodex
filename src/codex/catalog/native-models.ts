/** Reserve wire identity, not a globally available native catalog registration. */
export const NATIVE_RESERVE_MODEL = "gpt-reserve";

/** ChatGPT/Codex wire id observed for the account-native Daybreak Blue surface. */
export const NATIVE_DAYBREAK_BLUE_MODEL = "gpt-daybreak-blue-latest";

// SHIPPED as of 2026-09-03: openai/codex `ed391d4dd` (#42607, bundled model catalog) and `1f7b99922`
// (#42619, Amazon Bedrock catalogs).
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

/** Account-native aliases whose Codex capabilities track another pinned native row. */
const NATIVE_OPENAI_CAPABILITY_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  [NATIVE_DAYBREAK_BLUE_MODEL]: "gpt-5.6-sol",
  [NATIVE_GPT6_ASTRA_MINOR_MODEL]: NATIVE_GPT6_ASTRA_MODEL,
});

/** Native slugs that carry their OWN pinned upstream row rather than an alias's borrowed one. */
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

export const NATIVE_OPENAI_CAPABILITY_ALIAS_MODELS = Object.freeze(
  Object.keys(NATIVE_OPENAI_CAPABILITY_SOURCES),
);

export function isNativeOpenAiCapabilityAliasModel(slug: string): boolean {
  return Object.hasOwn(NATIVE_OPENAI_CAPABILITY_SOURCES, slug) || (configuredNativeSlugs.has(slug) && !discoveredNativeRows.has(slug));
}

/** Native slugs whose Codex-forward CUSTOM row inherits authoritative native metadata. */
export function hasNativeOpenAiCapabilityMetadata(slug: string): boolean {
  return isNativeOpenAiCapabilityAliasModel(slug) || SELF_DESCRIBED_NATIVE_OPENAI_MODELS.has(slug);
}

export function nativeOpenAiCapabilitySourceSlug(slug: string): string {
  return NATIVE_OPENAI_CAPABILITY_SOURCES[slug]
    ?? (configuredNativeSlugs.has(slug) && !discoveredNativeRows.has(slug) ? CONFIGURED_NATIVE_OPENAI_TEMPLATE_MODEL : slug);
}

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

/** Native OpenAI model ids that this release can route and restore with authoritative metadata. */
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

// Configured natives: bare `gpt-*` ids an operator lists under `providers.openai.models` on the
// canonical Codex forward provider, so a new upstream GPT model needs a config entry rather than a
// release — the way a Claude id listed under `providers.anthropic.models` already works.
const configuredNativeSlugs = new Set<string>();
const discoveredNativeRows = new Map<string, Record<string, unknown>>();
type ConfiguredNativeListener = (current: readonly string[], removed: readonly string[]) => void;
const configuredNativeListeners: ConfiguredNativeListener[] = [];

const CONFIGURED_NATIVE_SLUG = /^gpt-[a-z0-9][a-z0-9.-]*$/;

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

/** Natives this runtime used to ship that upstream has since retired. */
export const RETIRED_NATIVE_OPENAI_MODELS: ReadonlySet<string> = new Set([
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark",
]);

// Natives that retain the physical main account as a read-free sentinel during a native-main drain,
// instead of reading as unavailable and letting the subagent fallback chain advance.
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

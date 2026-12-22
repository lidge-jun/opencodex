/**
 * Add registry models to a saved roster that is still the previous registry seed.
 *
 * `enrichProviderFromRegistry` copies the registry's `models` only when a row has none, so
 * every config saved while an older roster was current keeps that roster forever. That is
 * the right posture for a hand-edited list and the wrong one for an untouched seed: a model
 * the vendor added never reaches the install, and when the vendor's live `/models` roster
 * does not list it either, nothing else can surface it.
 *
 * This rewrites one thing: a saved `models` list that is still byte-for-byte the roster
 * this file names as `from`, on a provider that still carries the registry adapter, and
 * only while the registry currently seeds `to`. A list the user changed does not match and
 * is left alone. For each added id it also fills a per-model context window, output limit
 * and default effort, but only inside a container the row already has: enrichment fills
 * those records all-or-nothing, so creating one here would hide the rest of the registry seed.
 * Same shape and restraint as `stale-context-window-migration`.
 */
import { ALIBABA_INTL_TOKEN_PLAN_BASE_URL, MOONSHOT_CN_BASE_URL, MOONSHOT_INTL_BASE_URL } from "./base-url-choices";
import { PROVIDER_REGISTRY, normalizedProviderEndpoint } from "./registry";
import {
  ANTHROPIC_MODEL_CONTEXT_WINDOWS,
  ANTHROPIC_MODEL_INPUT_MODALITIES,
  ANTHROPIC_MODELS,
  ALIBABA_TOKEN_PLAN_MODELS,
  ALIBABA_INTL_TOKEN_PLAN_MODELS,
  ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS,
  ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS,
  ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS,
  ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS,
  ALIBABA_TOKEN_PLAN_MODELS_BEFORE_QWEN4,
  QWEN4_MAX,
  KIMI_API_DEFAULT_REASONING_EFFORTS,
  KIMI_API_MODEL_CONTEXT_WINDOWS,
  KIMI_API_MODELS,
  KIMI_API_MODELS_BEFORE_K31,
  META_MODEL_API_MODELS,
  META_MODEL_API_MODELS_BEFORE_EMBER,
  META_MUSE_CONTEXT_WINDOW,
  META_MUSE_EMBER_MAX_OUTPUT_TOKENS,
  META_MUSE_EMBER_MODEL,
  META_MUSE_MODELS_BEFORE_EMBER,
  META_MUSE_WONDER_MODEL,
  MINIMAX_MODELS,
  MINIMAX_MODELS_BEFORE_DEEPSEEK_FLASH,
  MINIMAX_MODELS_BEFORE_M31,
  MINIMAX_MODELS_BEFORE_M4,
  MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS,
  MINIMAX_MODEL_MAX_OUTPUT_TOKENS,
  MINIMAX_MODEL_CONTEXT_WINDOWS,
  NEURALWATT_MODEL_HINTS,
  GOOGLE_GEMINI_API_MODELS,
  ZAI_CODING_PLAN_MODELS,
  BIGMODEL_RESPONSES_MODELS,
} from "./registry/model-seeds";
import type { OcxConfig } from "../types";
import { PROVIDER_DEFAULT_MODELS_VERSION } from "../config/default-model-versions";
import { modelRecordValue } from "../reasoning-effort";

export interface StaleModelRoster {
  /** Registry provider id whose saved rows may carry the old roster. */
  provider: string;
  /** The exact saved roster this migration may replace, and nothing else. */
  from: readonly string[];
  /** Exact old roster after id renames; metadata additions still compare against `from`. */
  afterModelRenames?: readonly string[];
  to: readonly string[];
  /**
   * Ids `from` carries that the registry has since dropped. A refreshed row keeps them after
   * `to`, so a saved defaultModel or selection naming one is never orphaned by the refresh.
   */
  retain?: readonly string[];
  /** Per-model seed values for the added ids, written only into containers that exist. */
  contextWindows?: Readonly<Record<string, number>>;
  /**
   * Custom catalog rows read the saved map directly, so an added id missing from a
   * partial map would publish without the registry output limit.
   */
  maxOutputTokens?: Readonly<Record<string, number>>;
  defaultReasoningEfforts?: Readonly<Record<string, string>>;
  /** A partial saved map would leave an added vision model without its image input. */
  inputModalities?: Readonly<Record<string, string[]>>;
  /**
   * For a provider whose saved URL may point elsewhere (pay-as-you-go or Custom), the
   * destinations whose roster `to` describes. A row on any other URL keeps its list; a row
   * with no saved URL uses the registry default and is refreshed.
   */
  destinationBaseUrls?: readonly string[];
}

export interface StaleModelRosterProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

const ALIBABA_TOKEN_PLAN_MODELS_BEFORE_1017 = [
  "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-flash",
  "deepseek-v4-pro", "deepseek-v4-flash-0731", "deepseek-v4.1-flash", "glm-5.2", "glm-5.3",
];
const ALIBABA_INTL_TOKEN_PLAN_MODELS_BEFORE_1017 = [
  "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus", "qwen3.6-flash",
  "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash", "deepseek-v4-flash-0731", "deepseek-v4.1-flash", "deepseek-v3.2",
  "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5",
  "glm-5.2", "glm-5.3", "glm-5.1", "glm-5",
  "MiniMax-M2.5",
];

const CLAUDE_CLI_MODELS_BEFORE_56: readonly (readonly string[])[] = [
  // 2026-11-10, before Claude 5.6.
  ["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5"],
  // 2026-10-08, before Fable 5.2.
  ["claude-fable-5-1", "claude-fable-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-haiku-4-5"],
  // 2026-09-29, before Haiku 5.5.
  ["claude-fable-5-1", "claude-fable-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  // 2026-09-24, before Sonnet 5.5.
  ["claude-fable-5-1", "claude-fable-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
];

function googleModelsAfterArgonRename(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const renamed = models.map(id => id === "gemini-4-argon" ? "gemini-4-carbon" : id);
  return renamed.filter(id => !seen.has(id) && seen.add(id));
}

/**
 * MiniMax-M3.1-Flash (2026-10-21). MiniMax's /v1/models roster does not list the
 * Flash, so live discovery cannot add it; the catalog keeps it only when it is configured.
 */
export const STALE_MODEL_ROSTERS: readonly StaleModelRoster[] = [
  // 261222 Claude 5.6. claude-cli has no live discovery, so a row saved with any roster it shipped
  // since 2026-09-24 stays on it. The anthropic rows discover new ids live and need no entry.
  ...CLAUDE_CLI_MODELS_BEFORE_56.map(from => ({
    provider: "claude-cli",
    from,
    to: ANTHROPIC_MODELS,
    contextWindows: ANTHROPIC_MODEL_CONTEXT_WINDOWS,
    inputModalities: ANTHROPIC_MODEL_INPUT_MODALITIES,
    destinationBaseUrls: ["https://api.anthropic.com"],
  })),
  ...([
    ["orcarouter", "https://api.orcarouter.ai/v1", ["openai/gpt-5.5", "anthropic/claude-opus-4.8", "google/gemini-3.5-flash", "orcarouter/auto"]],
    ["orcarouter-oauth", "https://api.orcarouter.ai/v1", ["openai/gpt-5.5", "anthropic/claude-opus-4.8", "google/gemini-3.5-flash", "orcarouter/auto"]],
    ["aimlapi", "https://api.aimlapi.com/v1", ["openai/gpt-5.6-terra", "openai/gpt-6.1-terra", "anthropic/claude-sonnet-5-5", "google/gemini-3.5-flash", "deepseek/deepseek-v4-flash", "z-ai/glm-5.3-flash", "moonshot/kimi-k3"]],
    ["bizrouter", "https://api.bizrouter.ai/v1", ["openai/gpt-5.6-sol", "openai/gpt-6-sol", "openai/gpt-6-luna", "anthropic/claude-sonnet-5", "google/gemini-3.5-flash"]],
  ] as const).map(([provider, destination, from]) => ({
    provider, from,
    // 261222: AI/ML also lists Claude Sonnet 5.6, seeded ahead of 5.5. No other row here seeds 5.5.
    to: ["openai/gpt-6.2-sol", ...from.flatMap(id => id === "anthropic/claude-sonnet-5-5" ? ["anthropic/claude-sonnet-5-6", id] : [id])],
    destinationBaseUrls: [destination],
    contextWindows: { "openai/gpt-6.2-sol": 1_050_000, "anthropic/claude-sonnet-5-6": 1_000_000 },
    maxOutputTokens: { "openai/gpt-6.2-sol": 128_000, "anthropic/claude-sonnet-5-6": 128_000 },
    inputModalities: { "openai/gpt-6.2-sol": ["text", "image"], "anthropic/claude-sonnet-5-6": ["text", "image"] },
  })),
  {
    provider: "neuralwatt",
    from: [
      "glm-5.3", "glm-5.3-fast", "glm-5.3-short", "glm-5.3-short-fast", "glm-5.3-flash",
      "glm-5.2", "glm-5.2-fast", "glm-5.2-short", "glm-5.2-short-fast",
      "kimi-k2.6", "kimi-k2.6-fast", "kimi-k2.7-code",
      "qwen3.5-397b", "qwen3.5-397b-fast", "qwen3.6-35b", "qwen3.6-35b-fast",
    ],
    to: NEURALWATT_MODEL_HINTS.models,
    contextWindows: NEURALWATT_MODEL_HINTS.modelContextWindows,
    maxOutputTokens: NEURALWATT_MODEL_HINTS.modelMaxOutputTokens,
    defaultReasoningEfforts: NEURALWATT_MODEL_HINTS.modelDefaultReasoningEfforts,
    destinationBaseUrls: ["https://api.neuralwatt.com/v1"],
  },
  // Both direct Meta providers shipped the two Spark tiers, then Spark plus Wonder, before Ember.
  ...(["meta-model", "meta-muse"] as const).flatMap(provider => [
    META_MUSE_MODELS_BEFORE_EMBER,
    META_MODEL_API_MODELS_BEFORE_EMBER,
  ].map(from => ({
    provider,
    from,
    to: META_MODEL_API_MODELS,
    contextWindows: {
      [META_MUSE_EMBER_MODEL]: META_MUSE_CONTEXT_WINDOW,
      [META_MUSE_WONDER_MODEL]: META_MUSE_CONTEXT_WINDOW,
    },
    maxOutputTokens: { [META_MUSE_EMBER_MODEL]: META_MUSE_EMBER_MAX_OUTPUT_TOKENS },
    defaultReasoningEfforts: { [META_MUSE_EMBER_MODEL]: "max" },
    // A Custom row may keep this id pointed at another gateway; only api.meta.ai publishes
    // the roster `to` describes.
    destinationBaseUrls: ["https://api.meta.ai/v1"],
  }))),
  {
    provider: "deepseek",
    from: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
    // The target is the registry seed today; deepseek-chat/reasoner left it on 2026-11-26 but a
    // saved row keeps them, since its defaultModel may still name one.
    to: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4-flash-vision-exp"],
    retain: ["deepseek-chat", "deepseek-reasoner"],
    contextWindows: { "deepseek-v4-pro": 1_048_576 },
    destinationBaseUrls: ["https://api.deepseek.com", "https://api.deepseek.com/v1"],
  },
  // 261126 Gemini API refresh: Gemini 4 Neon/Hydrogen/Carbon join; the redirected 3.5/3.7 Flash ids
  // left the picker but stay on a saved row, whose defaultModel may name one. Subsequent seed
  // updates (e.g. gemini-helium) migrate both fresh and retained 261126 rows as well.
  ...[
    // Pre-261126 seed (before Gemini 4 Neon/Hydrogen/Carbon joined and 3.5/3.7 Flash left the picker).
    ["gemini-4-argon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview", "gemini-3.7-flash"],
    // 261126 fresh seed (immediately before gemini-helium joined).
    ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"],
    // 261126 migrated seed (retained redirected 3.5/3.7 Flash ids).
    ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview", "gemini-3.5-flash", "gemini-3.7-flash"],
  ].map(from => ({
    provider: "google",
    from,
    afterModelRenames: googleModelsAfterArgonRename(from),
    to: GOOGLE_GEMINI_API_MODELS,
    retain: ["gemini-3.5-flash", "gemini-3.7-flash"],
    contextWindows: {
      "gemini-4-neon": 1_048_576,
      "gemini-4-hydrogen": 1_048_576,
      "gemini-helium": 1_048_576,
      "gemini-4-carbon": 1_048_576,
    },
    defaultReasoningEfforts: {
      "gemini-4-neon": "high",
      "gemini-4-hydrogen": "high",
      "gemini-helium": "high",
    },
    destinationBaseUrls: ["https://generativelanguage.googleapis.com"],
  })),
  // 261126 GLM-5.4 joined every Coding Plan tier; each static row's previous seed picks it up.
  ...([
    ["zai", ZAI_CODING_PLAN_MODELS, 1_048_576, ["https://api.z.ai"]],
    ["zhipu-bigmodel-coding", ZAI_CODING_PLAN_MODELS, 1_000_000, ["https://open.bigmodel.cn/api/coding/paas/v4"]],
    ["zhipu-bigmodel-responses", BIGMODEL_RESPONSES_MODELS, 1_048_576, ["https://open.bigmodel.cn/api/v1"]],
  ] as const).map(([provider, to, window, destinationBaseUrls]) => {
    const added = to.filter(id => id.startsWith("glm-5.4"));
    return {
      provider,
      from: to.filter(id => !id.startsWith("glm-5.4")),
      to,
      contextWindows: Object.fromEntries(added.map(id => [id, window])),
      maxOutputTokens: Object.fromEntries(added.map(id => [id, 131_072])),
      defaultReasoningEfforts: Object.fromEntries(added.map(id => [id, "max"])),
      destinationBaseUrls,
    };
  }),
  ...["minimax", "minimax-cn"].flatMap(provider => [MINIMAX_MODELS_BEFORE_DEEPSEEK_FLASH, MINIMAX_MODELS_BEFORE_M4, MINIMAX_MODELS_BEFORE_M31].map(from => ({
    provider, from,
    to: MINIMAX_MODELS,
    contextWindows: MINIMAX_MODEL_CONTEXT_WINDOWS,
    maxOutputTokens: MINIMAX_MODEL_MAX_OUTPUT_TOKENS,
    defaultReasoningEfforts: MINIMAX_MODEL_DEFAULT_REASONING_EFFORTS,
    // #7807: Custom destinations keep their roster and partial metadata maps.
    destinationBaseUrls: ["https://api.minimax.io/v1", "https://api.minimaxi.com/v1", "https://api.minimax.cn/v1"]
      .flatMap(url => [url, `${url}/chat/completions`]),
  }))),
  ...[
    {
      provider: "alibaba-token-plan", from: ALIBABA_TOKEN_PLAN_MODELS_BEFORE_1017, to: ALIBABA_TOKEN_PLAN_MODELS,
      contextWindows: ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS, maxOutputTokens: ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS,
    },
    // 261126 qwen4-max: a row saved with the pre-Qwen4 Beijing seed picks the new flagship up.
    {
      provider: "alibaba-token-plan", from: ALIBABA_TOKEN_PLAN_MODELS_BEFORE_QWEN4, to: ALIBABA_TOKEN_PLAN_MODELS,
      contextWindows: ALIBABA_TOKEN_PLAN_BEIJING_CONTEXT_WINDOWS, maxOutputTokens: ALIBABA_TOKEN_PLAN_BEIJING_MAX_OUTPUT_TOKENS,
      defaultReasoningEfforts: { [QWEN4_MAX]: "high" },
    },
    // International honors pay-as-you-go and Custom URLs, which may still serve the retired ids.
    // Beijing needs no guard: the router pins it to the registry Token Plan host.
    {
      provider: "alibaba-token-plan-intl", from: ALIBABA_INTL_TOKEN_PLAN_MODELS_BEFORE_1017, to: ALIBABA_INTL_TOKEN_PLAN_MODELS,
      destinationBaseUrls: [ALIBABA_INTL_TOKEN_PLAN_BASE_URL],
    },
  ].map(entry => ({
    contextWindows: ALIBABA_TOKEN_PLAN_CONTEXT_WINDOWS,
    maxOutputTokens: ALIBABA_TOKEN_PLAN_MAX_OUTPUT_TOKENS,
    ...entry,
    defaultReasoningEfforts: { "deepseek-v4.1-flash-1017": "high", ...("defaultReasoningEfforts" in entry ? entry.defaultReasoningEfforts : {}) },
  })),
  // Kimi K3.1 Pro (#7653). Both the International and China platforms list kimi-k3.1-pro and
  // -highspeed; a Custom URL may be another gateway, so it keeps its saved list.
  {
    provider: "moonshot",
    from: KIMI_API_MODELS_BEFORE_K31,
    afterModelRenames: KIMI_API_MODELS_BEFORE_K31.map(id => id === "kimi-k2.5" ? "kimi-k3.1-pro" : id),
    to: KIMI_API_MODELS,
    contextWindows: KIMI_API_MODEL_CONTEXT_WINDOWS,
    defaultReasoningEfforts: KIMI_API_DEFAULT_REASONING_EFFORTS,
    destinationBaseUrls: [MOONSHOT_INTL_BASE_URL, MOONSHOT_CN_BASE_URL],
  },
];

function sameList(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((item, index) => item === expected[index]);
}

function registrySeeds(provider: string, adapter: unknown, roster: readonly string[]): boolean {
  const entry = PROVIDER_REGISTRY.find(row => row.id === provider);
  return entry !== undefined && entry.adapter === adapter && sameList(entry.models, roster);
}

function servesRoster(baseUrl: unknown, destinations: readonly string[] | undefined): boolean {
  if (!destinations || baseUrl === undefined || baseUrl === "") return true;
  if (typeof baseUrl !== "string") return false;
  const saved = normalizedProviderEndpoint(baseUrl);
  return destinations.some(url => normalizedProviderEndpoint(url) === saved);
}

function fillExisting<T>(container: Record<string, T> | undefined, values: Readonly<Record<string, T>> | undefined, ids: readonly string[]): boolean {
  if (!container || !values) return false;
  let filled = false;
  for (const id of ids) {
    const value = values[id];
    if (value !== undefined && modelRecordValue(container, id) === undefined) {
      container[id] = value;
      filled = true;
    }
  }
  return filled;
}

/** Bump PROVIDER_DEFAULT_MODELS_VERSION when this list gains a released preset's next default move. */
export { PROVIDER_DEFAULT_MODELS_VERSION };
/**
 * [provider, default a released registry shipped, verified new default, canonical destination].
 * Evidence for each new default is in tests/helpers/current-gen-defaults.ts.
 */
export const PROVIDER_DEFAULT_MODEL_MOVES = [
  ["openai-apikey", "gpt-5.5", "gpt-6.2-sol", "https://api.openai.com/v1"],
  ["tokenlab", "gpt-5.6-terra", "gpt-6.2-sol", "https://api.tokenlab.sh/v1"],
  ["orcarouter", "openai/gpt-5.5", "openai/gpt-6.2-sol", "https://api.orcarouter.ai/v1"],
  ["orcarouter-oauth", "openai/gpt-5.5", "openai/gpt-6.2-sol", "https://api.orcarouter.ai/v1"],
  ["aimlapi", "openai/gpt-5.6-terra", "openai/gpt-6.2-sol", "https://api.aimlapi.com/v1"],
  ["bizrouter", "openai/gpt-5.6-sol", "openai/gpt-6.2-sol", "https://api.bizrouter.ai/v1"],
] as const;

/** Pure projection. The caller decides whether to persist. */
export function projectStaleModelRosters(
  config: OcxConfig,
  entries: readonly StaleModelRoster[] = STALE_MODEL_ROSTERS,
): StaleModelRosterProjection {
  const warnings: string[] = [];
  let changed = false;

  for (const entry of entries) {
    const prov = config.providers?.[entry.provider];
    if (!prov) continue;
    if (!registrySeeds(entry.provider, prov.adapter, entry.to)) continue;
    if (!servesRoster(prov.baseUrl, entry.destinationBaseUrls)) continue;
    const added = entry.to.filter(id => !entry.from.includes(id));
    if (sameList(prov.models, entry.to)) {
      // A row refreshed before output limits joined the refresh still has a partial map.
      // Only that record is revisited: the earlier pass already filled windows and efforts,
      // so refilling them could restore a key the operator has since removed.
      if (fillExisting(prov.modelMaxOutputTokens, entry.maxOutputTokens, added)) {
        changed = true;
        warnings.push(`filled output limits for ${added.join(", ")} on the saved "${entry.provider}" row.`);
      }
      continue;
    }
    if (!sameList(prov.models, entry.from)
      && !(entry.afterModelRenames && sameList(prov.models, entry.afterModelRenames))) continue;
    prov.models = [...entry.to, ...(entry.retain ?? []).filter(id => entry.from.includes(id) && !entry.to.includes(id))];
    fillExisting(prov.modelContextWindows, entry.contextWindows, added);
    fillExisting(prov.modelMaxOutputTokens, entry.maxOutputTokens, added);
    fillExisting(prov.modelDefaultReasoningEfforts, entry.defaultReasoningEfforts, added);
    // Cloned so the saved row never shares an array with the registry seed.
    fillExisting(prov.modelInputModalities, structuredClone(entry.inputModalities), added);
    changed = true;
    warnings.push(
      `added ${added.join(", ")} to the saved "${entry.provider}" model list, which was still `
      + "the previous registry seed.",
    );
  }

  return { config, changed, warnings };
}

/**
 * Pure projection, separate from the roster refresh and run after it, because a default only moves
 * to a model the saved list already carries.
 */
export function projectProviderDefaultMoves(config: OcxConfig): StaleModelRosterProjection {
  const warnings: string[] = [];
  let changed = false;
  // Owner decision 2026-12-22: a saved row still on the default a released registry shipped
  // moves to the verified current-generation default, once. The marker makes it one-time: a
  // later deliberate choice of the old model is the user's, and stays.
  if ((config.providerDefaultModelsVersion ?? 0) < PROVIDER_DEFAULT_MODELS_VERSION) {
    for (const [provider, from, to, destination] of PROVIDER_DEFAULT_MODEL_MOVES) {
      const saved = config.providers?.[provider];
      if (!saved) continue;
      const registry = PROVIDER_REGISTRY.find(row => row.id === provider);
      if (registry?.defaultModel === to && saved.adapter === registry.adapter
        && servesRoster(saved.baseUrl, [destination]) && saved.defaultModel === from && saved.models?.includes(to)) {
        saved.defaultModel = to;
        warnings.push(`updated the saved "${provider}" default from ${from} to ${to}.`);
      }
    }
    config.providerDefaultModelsVersion = PROVIDER_DEFAULT_MODELS_VERSION;
    changed = true;
  }
  return { config, changed, warnings };
}

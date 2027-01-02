// Shared client export contracts.
import type { ExportClientId } from "../client-ids";
export type { ExportClientId } from "../client-ids";
import { canonicalizeListedReasoningLevels } from "../../reasoning-effort";
import { providerCodexAccountMode } from "../../providers/registry";
import type { OcxConfig } from "../../types";
import type { ConfigFormat } from "../../integrations/serialize";
import type { ExportModelNames } from "./model-names";

export const DROID_DEFAULT_EFFORT_HEADER = "x-opencodex-droid-default-effort";

/** One entry opencodex owns inside a client's config: the JSON path to it and the value we put there. */
export interface ManagedFragment {
  path: readonly string[];
  value: unknown;
}

/** Everything opencodex contributes to one client's config, as one unit. */
export interface ManagedContribution {
  clientId: ExportClientId;
  fragments: readonly ManagedFragment[];
}

export type BuildContribution = (ctx: ExportContext) => ManagedContribution;

export interface OpencodeLaunchEnv {
  [key: string]: string | undefined;
}

/** Visible catalog entry keyed by the proxy's canonical namespaced selector. */
export interface OpencodeCatalogModel {
  namespaced: string;
  /** Hub-resolved Fast availability. Missing metadata means unavailable. */
  fastRowAvailable?: boolean;
  native?: boolean;
  provider?: string;
  id?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** What ocx itself requests from the provider when a client names no budget; not a model limit. */
  defaultMaxTokens?: number;
  /**
   * Authoritative input ceiling, distinct from `contextWindow` (GPT-5.6 advertises 922k usable input
   * under a 1.05M window).
   */
  maxInputTokens?: number;
  displayName?: string;
  /** Declared input modalities, carried verbatim from `/api/models`. */
  inputModalities?: readonly string[];
  /** Declared effort ladder. Exported as opencode model variants where the client reads them. */
  reasoningEfforts?: readonly string[];
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
  /** Declared default effort. Carried so every client export reads one deduped, visibility- filtered ladder per model. */
  defaultReasoningEffort?: string;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  supportsReasoningSummaries?: boolean;
}

/** One proxy-routed model destined for a client config. */
export interface ExportModel {
  /** Canonical proxy selector: `provider/id`, or bare slug for native. */
  namespaced: string;
  /** Provider-qualified alias proven equivalent by the shared management row loader. */
  aliasNamespaced?: string;
  /** Raw nested upstream selector the serving proxy proved equivalent; Pi only. */
  nestedNamespaced?: string;
  /** Hub-resolved Fast availability; exporters never infer it from local config. */
  fastRowAvailable?: boolean;
  provider: string;
  id: string;
  /** Native OpenAI entry. Read by the shared label rule. */
  native?: boolean;
  displayName?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** See {@link OpencodeCatalogModel.defaultMaxTokens}. */
  defaultMaxTokens?: number;
  /** Authoritative input ceiling; optional and never guessed from the context window. */
  maxInputTokens?: number;
  inputModalities?: string[];
  /** Optional effort ladder exported only to clients that support it. */
  reasoningEfforts?: string[];
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
  defaultReasoningEffort?: string;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  supportsReasoningSummaries?: boolean;
}

/**
 * Effective, override-applied export metadata for one model row: what a client export should
 * serialize, as distinct from the raw editor representation `/api/models` also carries.
 */
export interface EffectiveModelExportMetadata {
  contextWindow?: number;
  /** Input ceiling; distinct from `contextWindow`, carried only when a source asserts one. */
  maxInputTokens?: number;
  /** Output ceiling (a catalog row's `maxOutputTokens`). */
  maxTokens?: number;
  inputModalities?: string[];
  /** Effective ladder; `[]` is an explicit "no rungs" declaration and survives as `[]`. */
  reasoningEfforts?: string[];
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
  /**
   * A default some canonical source declared — never one synthesized from the ladder's preference
   * order, and only when it is a member of the effective ladder.
   */
  defaultReasoningEffort?: string;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  supportsReasoningSummaries?: boolean;
}

export function exportRequestDefault(value: number | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? { defaultMaxTokens: value } : {};
}

/** Canonical explicit capabilities and positive evidence for otherwise unknown booleans. */
export interface ExportCapabilityEvidence {
  native?: boolean;
  supportsReasoning?: boolean;
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  reasoningEfforts?: readonly string[];
  supportsReasoningSummaries?: boolean;
  /** Normalized upstream capability names a catalog row carried (e.g. `"tools"`). */
  capabilities?: readonly string[];
  /** Provider-level parallel tool call opt-in for this model. */
  parallelToolCalls?: boolean;
}

/** Tool support a canonical source positively asserts, or undefined when nothing is known. */
export function knownToolsSupport(evidence: ExportCapabilityEvidence): boolean | undefined {
  if (evidence.native === true) return true;
  if (evidence.capabilities?.includes("tools") === true) return true;
  if (evidence.parallelToolCalls === true) return true;
  return undefined;
}

/** Explicit reasoning support, or positive canonical evidence when no boolean is declared. */
export function knownReasoningSupport(evidence: ExportCapabilityEvidence): boolean | undefined {
  if (typeof evidence.supportsReasoning === "boolean") return evidence.supportsReasoning;
  if (evidence.supportsThinkingToggle === true || evidence.supportsReasoningEffort === true) return true;
  if (evidence.supportsReasoningSummaries === true) return true;
  if (evidence.supportsReasoningEffort !== false && evidence.reasoningEfforts !== undefined
    && canonicalizeListedReasoningLevels(evidence.reasoningEfforts).some(effort => effort !== "none")) {
    return true;
  }
  return undefined;
}

/** A native row addressed by its bare `gpt-*` slug, as opposed to an account-qualified `<namespace>/<gpt-*>` row. */
export function isBareNativeRow(
  model: { native?: boolean; namespaced: string },
  config?: Pick<OcxConfig, "codexAccountNamespaces">,
): boolean {
  if (model.native !== true) return false;
  const slash = model.namespaced.indexOf("/");
  if (slash <= 0) return true;
  const namespace = model.namespaced.slice(0, slash);
  return !Object.keys(config?.codexAccountNamespaces ?? {}).includes(namespace);
}

/** Drop bare native OpenAI `gpt-*` rows when the serving config runs canonical `openai` in Codex Direct mode. */
export function filterDirectModeBareNative<T extends { native?: boolean; namespaced: string }>(
  models: readonly T[],
  config?: OcxConfig,
): T[] {
  if (providerCodexAccountMode("openai", config?.providers?.openai) !== "direct") {
    return [...models];
  }
  return models.filter(model => !isBareNativeRow(model, config));
}

export interface ExportContext {
  modelNames?: ExportModelNames;
  /** `http://host:port/v1` — the OpenAI-compatible surface the client dials. */
  baseUrl: string;
  models: readonly ExportModel[];
  /**
   * Live proxy config. Only the OpenCode path reads it: a non-loopback bind moves
   * admission from `apiKey` to the `x-opencodex-api-key` header.
   */
  config?: OcxConfig;
  /** `baseUrl` is this Home's unauthenticated loopback listener, so inference needs no admission key. */
  keylessInference?: boolean;
  droidReasoningDefaults?: DroidReasoningDefaults;
  /** The parsed target document, when the caller has one in hand. */
  document?: unknown;
  /** The paths in "document" that a valid ownership record names. Any other value in it is the user's. */
  ownedPaths?: readonly (readonly string[])[];
  /** Read-only model IDs still referenced by non-archived client sessions (e.g. Copilot Desktop App). */
  activeSessionModels?: readonly string[];
}

/** Namespaced model selector to one of that model's declared reasoning efforts. */
export type DroidReasoningDefaults = Record<string, string>;

export interface ExportClientSpec {
  id: ExportClientId;
  /** Download filename; matches the destination file's own name (003 §5). */
  filename: string;
  /** Canonical destination for humans. Never written to. */
  destination: (env: NodeJS.ProcessEnv) => string;
  /** Env var the config references; the value is never serialized. */
  apiKeyEnv: string;
  /** Shell line the user runs before launching the client. */
  exportHint: string;
  build: (ctx: ExportContext) => unknown;
  /** Text format of the client's config file. */
  format: ConfigFormat;
  /** Count models in THIS client's document shape. */
  summarize: (document: unknown) => { modelCount: number; modelsWithoutLimits: number };
  /** The fragments opencodex owns inside this client's config. */
  buildContribution: BuildContribution;
  /** True when the generated integration deliberately supports loopback only. */
  loopbackOnly: boolean;
  /** Refuse apply/refresh without blocking status, disable or Undo. Pure and value-free. */
  validateApply?: (ctx: ExportContext) => string | null;
  /**
   * True when the destination file may carry comments and trailing commas even though `format` is
   * "json" and serialization stays pretty JSON.
   */
  jsonc?: boolean;
}

export interface PiModelEntry {
  id: string;
  name: string;
  input: string[];
  contextWindow?: number;
  maxTokens?: number;
  /** Advertised when the catalog row carries a non-empty effort ladder. */
  reasoning?: true;
  /**
   * Constrains pi's own level scale (minimal..max) to the declared ladder: members map to themselves,
   * everything else is hidden (`null`).
   */
  thinkingLevelMap?: Record<string, string | null>;
}

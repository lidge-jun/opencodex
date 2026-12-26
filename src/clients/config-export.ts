/**
 * Client-neutral config export core.
 *
 * One pure function per client, one shared input type. Every export surface (CLI,
 * management API, GUI) consumes this module so the bytes a user copies, downloads, or
 * curls can never drift between surfaces.
 *
 * Two invariants carried over from `ocx opencode` (src/cli/opencode.ts), which owned the
 * OpenCode serializer before it moved here:
 *
 * - **No secret is ever serialized.** Configs carry only the client's documented env
 *   reference (`{env:VAR}` for OpenCode, `$VAR` for Pi); the real admission key travels
 *   through the environment. AGENTS.md treats token serialization as a release blocker.
 * - **No metadata is guessed.** A model with no authoritative context window ships
 *   without context/output fields, and the client applies its own defaults. Pi's `cost`
 *   is omitted entirely rather than zero-filled, because zeros would assert "free",
 *   which is false for routed providers.
 *
 * This module never writes a file. `destination` names the canonical path for a human;
 * targeting it is the caller's explicit act.
 */
import { homedir } from "node:os";
import { gentleShellPaths } from "./gentle-shell-path";
import { absoluteClientPath, ClientPathError, isAbsoluteClientPath, piAgentDir } from "./client-path";
export { ClientPathError, piAgentDir } from "./client-path";
import { basename, dirname, join } from "node:path";
import { FORMAT_MEDIA_TYPE, serializeDocument, type ConfigFormat } from "../integrations/serialize";
import { fileIO } from "../integrations/config-io";
import { canonicalizeReasoningEfforts } from "../reasoning-effort";
import { selectNestedSelectors } from "./config-export/nested-selectors";
import { providerCodexAccountMode } from "../providers/registry";
import { namedExportContext } from "./config-export/alias-selectors";

export type { ConfigFormat } from "../integrations/serialize";
export type { ManagedFragment, ManagedContribution, BuildContribution, OpencodeLaunchEnv, OpencodeCatalogModel, ExportModel, ExportContext, ExportClientId, ExportClientSpec, PiModelEntry, DroidReasoningDefaults } from "./config-export/contracts";
export { OPENCODE_PROVIDER_ID, OPENCODE_CONFIG_SCHEMA, OPENCODE_API_KEY_ENV, OPENCODE_API_KEY_ENV_REF, KILO_API_KEY_ENV, KILO_API_KEY_ENV_REF, KILO_CONFIG_SCHEMA, HERMES_API_KEY_ENV, HERMES_API_KEY_ENV_REF, OPENCLAW_API_KEY_ENV, OPENCLAW_API_KEY_ENV_REF, LOOPBACK_API_KEY_PLACEHOLDER, GAJAE_API_KEY_ENV, SCHEMA_REQUIRED_OUTPUT_BUDGET, OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG } from "./config-export/constants";
export { normalizeExportModels } from "./config-export/model-metadata";
export type { OmpModelEntry, OmpProviderBlock, OmpGeneratedConfig } from "./config-export/omp";
export type { ZcodeModelEntry, ZcodeProviderBlock, ZcodeGeneratedConfig } from "./config-export/zcode";
export type { ZcodeStoreProviderRule, ZcodeStoreModelRule } from "./config-export/zcode-store";
export {
  ZCODE_STORE_SCHEMA_VERSION,
  ZCODE_STORE_PROVIDER_GROUP,
  ZCODE_STORE_API_TYPE,
  ZCODE_STORE_PROVIDER_NAME,
  ZCODE_STORE_PROVIDER_RULES_PATH,
  ZCODE_STORE_MODEL_RULES_PATH,
  buildZcodeStoreProviderRule,
  buildZcodeStoreContribution,
  zcodeStoreSchemaEstablished,
} from "./config-export/zcode-store";
export type { DshReasoningEffort, DshWireReasoningEffort, DshModelEntry, DshProviderBlock, DshGeneratedConfig } from "./config-export/dsh";
export { DSH_PROFILE_PROVIDER_PATH, dshProfilePatchEstablished, buildDshProfilePatchContribution } from "./config-export/dsh";
export type { McodeProviderBlock, McodeModelEntry, McodeGeneratedConfig } from "./config-export/mcode";
export type { RaycastAbility, RaycastAbilityName, RaycastModelEntry, RaycastProviderEntry, RaycastGeneratedConfig } from "./config-export/raycast";
export { buildRaycastClientConfig, summarizeRaycast, buildRaycastContribution } from "./config-export/raycast";
export { droidHomeDir, droidConfigPath, buildDroidClientConfig, summarizeDroid, buildDroidContribution, droidReasoningModels, droidDefaultsFromOwnedRows, validateDroidReasoningDefaults } from "./config-export/droid";
export type { DroidModelEntry, DroidGeneratedConfig } from "./config-export/droid";

import type { ExportModel, OpencodeLaunchEnv, ExportContext, PiModelEntry, ManagedContribution, ManagedFragment, ExportClientId, ExportClientSpec } from "./config-export/contracts";
import { filterDirectModeBareNative, isBareNativeRow } from "./config-export/contracts";
export { filterDirectModeBareNative, isBareNativeRow } from "./config-export/contracts";
import {
  buildOpencodeClientConfig,
  buildOpencodeContribution,
  opencodeGlobalConfigPath,
  summarizeOpencode,
} from "./config-export/opencode";
export type {
  OpencodeGeneratedConfig,
  OpencodeModelEntry,
  OpencodeModelVariant,
  OpencodeProviderBlock,
  OpencodeProviderBlocks,
  OpencodeProviderConnection,
  OpencodeV2ModelEntry,
  OpencodeV2ProviderBlock,
} from "./config-export/opencode";
export {
  buildOpencodeProviderBlockFromCatalog,
  opencodeGlobalConfigPath,
  opencodeProviderBlocks,
  opencodeProxyBaseUrl,
  opencodeV2ProviderBlock,
} from "./config-export/opencode";
import { OPENCODE_PROVIDER_ID, PI_API_DIALECT, LOOPBACK_API_KEY_PLACEHOLDER, HERMES_API_KEY_ENV_REF, OPENCLAW_API_KEY_ENV_REF, OPENCODE_API_KEY_ENV, HERMES_API_KEY_ENV, OPENCLAW_API_KEY_ENV, KILO_API_KEY_ENV } from "./config-export/constants";
import { exportModelLabel, authoritativeContextWindow, outputBudgetFor, inputBudgetFor, normalizeExportModels, inputModalitiesForClient, proxyAdmissionHeaders, singleFragment } from "./config-export/model-metadata";
import { buildOmpClientConfig, summarizeOmp, buildOmpContribution } from "./config-export/omp";
import { buildDshClientConfig, summarizeDsh, buildDshContribution, DSH_DESKTOP_PROFILE } from "./config-export/dsh";
import { buildMcodeClientConfig, summarizeMcode, buildMcodeContribution } from "./config-export/mcode";
import { buildZcodeClientConfig, summarizeZcode, buildZcodeContribution } from "./config-export/zcode";
import { buildClineClientConfig, summarizeCline, buildClineContribution } from "./config-export/cline";
import { buildRaycastClientConfig, summarizeRaycast, buildRaycastContribution } from "./config-export/raycast";
import { buildKiloClientConfig, summarizeKilo, buildKiloContribution, kiloConfigPath } from "./config-export/kilo";
export { kiloConfigPath, kiloHomeDir, kiloCandidatePath, KILO_CONFIG_CANDIDATES } from "./config-export/kilo";
export type { KiloGeneratedConfig, KiloProviderBlock, KiloModelEntry } from "./config-export/kilo";
import { droidConfigPath, buildDroidClientConfig, summarizeDroid, buildDroidContribution } from "./config-export/droid";
import {
  buildCommandCodeClientConfig,
  summarizeCommandCode,
  buildCommandCodeContribution,
  commandCodeProviderRoot,
  type CommandCodeGeneratedConfig,
  type CommandCodeModelEntry,
  type CommandCodeProviderBlock,
} from "./config-export/commandcode";

export type { CommandCodeGeneratedConfig, CommandCodeModelEntry, CommandCodeProviderBlock };
export { buildCommandCodeClientConfig, summarizeCommandCode, buildCommandCodeContribution, commandCodeProviderRoot };
import { agentConfigPath, buildQoderCnClientConfig, buildQoderCnContribution, buildWorkbuddyClientConfig, buildWorkbuddyContribution, summarizeWorkbuddy, workbuddyApplyRefusal } from "./config-export/agent-clients";
import { buildQoderClientConfig, summarizeQoder, buildQoderContribution, qoderConfigPath } from "./config-export/qoder";
export { buildQoderClientConfig, qoderConfigPath, qoderHomeDir, type QoderGeneratedConfig } from "./config-export/qoder";
import { buildT3CodeClientConfig, summarizeT3Code, buildT3CodeContribution, t3codeApplyRefusal, t3codeConfigPath } from "./config-export/t3code";
export { buildT3CodeClientConfig, t3codeConfigPath, t3codeHomeDir, type T3CodeGeneratedConfig } from "./config-export/t3code";
import {
  buildGithubCopilotAppClientConfig as buildCopilotApp,
  buildGithubCopilotAppContribution, githubCopilotAppApplyRefusal, githubCopilotAppConfigPath, summarizeGithubCopilotApp,
} from "./config-export/github-copilot-app";
import { buildGithubCopilotClientConfig, summarizeGithubCopilot, buildGithubCopilotContribution, githubCopilotApplyRefusal, githubCopilotConfigPath } from "./config-export/github-copilot";
export { buildGithubCopilotClientConfig, githubCopilotConfigPath, githubCopilotHomeDir, type GithubCopilotGeneratedConfig } from "./config-export/github-copilot";



import {
  piConfigPath,
  ompModelsConfigPath,
  hermesConfigPath,
  openclawConfigPath,
  kimiConfigPath,
  gajaeConfigPath,
  dshConfigPath,
  mcodeConfigPath,
  zcodeConfigPath,
  commandCodeConfigPath,
  primeConfigPath,
  omoConfigPath,
  asideConfigPath,
  raycastConfigPath,
} from "./config-export-paths";
export {
  piConfigPath,
  ompAgentDir,
  ompModelsConfigPath,
  hermesHomeDir,
  hermesConfigPath,
  openclawHomeDir,
  openclawConfigPath,
  kimiHomeDir,
  kimiConfigPath,
  gajaeHomeDir,
  gajaeConfigPath,
  dshHomeDir,
  dshConfigPath,
  dshProfilePatchPath,
  mcodeHomeDir,
  mcodeConfigPath,
  zcodeBootstrapSettingsPath,
  zcodeLegacyHomeDir,
  zcodeHomeDir,
  zcodeConfigPath,
  commandCodeUserHome,
  commandCodeHomeDir,
  commandCodeConfigPath,
  commandCodeAuthPath,
  zcodeProviderStorePath,
  primeAgentDir,
  primeConfigPath,
  omoAgentDir,
  omoConfigPath,
  asideHomeDir,
  asideAccountDir,
  asideConfigPath,
  raycastAiDir,
  raycastConfigPath,
  type ZcodePathIO,
  ZcodeSettingsPathError,
} from "./config-export-paths";
export interface PiProviderBlock {
  baseUrl: string;
  api: string;
  apiKey: string;
  compat?: PiProviderCompat;
  models: PiModelEntry[];
}

/**
 * The subset of Pi's per-provider `compat` block this export writes. Both keys are part of
 * Pi's own model-config schema; an unknown key there would empty the whole config, so nothing
 * outside this set is ever emitted.
 */
export interface PiProviderCompat {
  sendSessionAffinityHeaders?: boolean;
  supportsDeveloperRole?: boolean;
}

interface PiExportOptions {
  sendSessionAffinityHeaders?: boolean;
  /**
   * Drop bare native OpenAI `gpt-*` rows when the serving proxy runs Codex Direct
   * (`codexAccountMode: direct`). Defaults to `true` because every client built by
   * `buildPiClientConfig` (Pi, Prime, Aside, omo, Gentle Shell) sends the loopback placeholder
   * key rather than a caller-owned OpenAI bearer, so a bare native row would answer 401.
   */
  omitNativeInCodexDirect?: boolean;
  /**
   * Use the raw nested upstream selector the serving proxy proved for a row (#8172). A row
   * without that proof keeps its canonical key.
   */
  rawNestedModelIds?: boolean;
  /**
   * Tell Pi to send its system prompt as `system` rather than `developer` (#5664).
   *
   * Pi sends `developer` for reasoning models by default. On `/v1/chat/completions` the proxy
   * forwards the caller's roles verbatim unless a destination has recorded
   * `foldDeveloperRoleToSystem`, and many OpenAI-compatible upstreams reject `developer` with a
   * 400. `system` is accepted by every destination behind this one provider block, so the export
   * states it rather than leaving each user to hand-edit a block the next export rewrites.
   */
  foldDeveloperRole?: boolean;
  /** Provider dialect; omitted writes `PI_API_DIALECT`. */
  api?: "openai-completions" | "openai-responses";
}

export interface PiGeneratedConfig {
  providers: Record<string, PiProviderBlock>;
}

/**
 * Hermes `~/.hermes/config.yaml`. We emit ONLY the provider entry — never
 * `model.default` — because hijacking the user's main model is not what a
 * connect action asks for.
 */
export interface HermesProviderBlock {
  api: string;
  api_key: string;
  api_mode: "chat_completions";
  /** Header name only; Hermes supplies a dynamic per-conversation value. */
  session_affinity_header: "session-id";
  /** We supply the list, so skip their live `/models` probe. */
  discover_models: false;
  models: Record<string, HermesModelEntry>;
  extra_headers?: Record<string, string>;
}

/** Capability metadata Hermes cannot discover for a custom local provider. */
export interface HermesModelEntry {
  supports_vision?: boolean;
}

export interface HermesGeneratedConfig {
  providers: Record<string, HermesProviderBlock>;
}

export interface OpenclawModelEntry {
  id: string;
  name: string;
  contextWindow?: number;
  input?: string[];
}

export interface OpenclawProviderBlock {
  baseUrl: string;
  apiKey: string;
  api: "openai-completions";
  models: OpenclawModelEntry[];
  headers?: Record<string, string>;
}

/** `mode: "merge"` keeps OpenClaw's bundled catalog alongside ours. */
export interface OpenclawGeneratedConfig {
  models: {
    mode: "merge";
    providers: Record<string, OpenclawProviderBlock>;
  };
}

export interface KimiProviderBlock {
  type: "openai";
  base_url: string;
  api_key: string;
}

/**
 * `max_context_size` is mandatory and must be positive, so a model with no
 * authoritative context window is omitted from the document entirely rather
 * than guessed at. Catalog image input becomes `image_in`; other capabilities
 * are not inferred from routed model names.
 * A declared effort ladder becomes `support_efforts` (limited to Kimi Code's
 * documented levels) plus the `thinking` capability, and a declared default in
 * that ladder becomes `default_effort` (#8095).
 */
export interface KimiModelBlock {
  provider: string;
  model: string;
  max_context_size: number;
  display_name?: string;
  capabilities?: Array<"thinking" | "image_in">;
  support_efforts?: KimiEffort[];
  default_effort?: KimiEffort;
}

/** Kimi Code's thinking efforts, in its documented order; anything else fails its config validation. */
const KIMI_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
type KimiEffort = typeof KIMI_EFFORT_ORDER[number];

function kimiEfforts(model: ExportModel): { support_efforts?: KimiEffort[]; default_effort?: KimiEffort } {
  // An explicit "no reasoning" declaration outranks any ladder that reached the exporter.
  if (model.supportsReasoning === false || model.supportsReasoningEffort === false) return {};
  const offered = new Set((model.reasoningEfforts ?? [])
    .filter((effort): effort is string => typeof effort === "string")
    .map(effort => effort.trim().toLowerCase()));
  const support = KIMI_EFFORT_ORDER.filter(effort => offered.has(effort));
  if (support.length === 0) return {};
  const declared = typeof model.defaultReasoningEffort === "string"
    ? model.defaultReasoningEffort.trim().toLowerCase() : undefined;
  const fallback = support.find(effort => effort === declared);
  return { support_efforts: support, ...(fallback ? { default_effort: fallback } : {}) };
}

export interface KimiGeneratedConfig {
  providers: Record<string, KimiProviderBlock>;
  models: Record<string, KimiModelBlock>;
}

export interface GajaeModelEntry {
  id: string;
  name: string;
  input: string[];
  contextWindow?: number;
  maxTokens?: number;
  /** Advertised only when the catalog declares at least one wire-selectable effort. */
  reasoning?: true;
  /** GJC's per-model reasoning-effort capability declaration. */
  thinking?: {
    mode: "effort";
    minLevel: string;
    maxLevel: string;
    levels: string[];
  };
  /** Tells GJC to pass the selected level as OpenAI-compatible reasoning_effort. */
  compat?: { supportsReasoningEffort: true };
}

/** Gajae validates strictly: an unknown field fails the whole config. */
export interface GajaeProviderBlock {
  baseUrl: string;
  apiKey: string;
  api: "openai-completions";
  models: GajaeModelEntry[];
}

export interface GajaeGeneratedConfig {
  providers: Record<string, GajaeProviderBlock>;
}

/**
 * Pi's `~/.pi/agent/models.json` shape. `models` is an ARRAY (identity lives in `id`),
 * unlike OpenCode's keyed object.
 *
 * Two fields were deliberately absent once. `cost` still is: it requires all four price
 * fields and we have no price data at all, so emitting zeros would assert every routed
 * model is free. `reasoning` used to be omitted because Pi's boolean and the catalog's
 * effort ladder did not obviously map — but a NON-EMPTY ladder is the catalog's own
 * statement that the model accepts reasoning parameters (adapters honor `reasoning_effort`),
 * and an empty or absent ladder is the statement that it does not. Emitting `reasoning:
 * true` exactly for rows with a ladder is therefore not a guess; it is what makes Pi's
 * effort control appear for routed models at all. The export also emits a `thinkingLevelMap`
 * that hides every pi level outside the declared ladder, so pi never offers (and sends) an
 * effort the ladder does not contain — custom-row ladders are catalog advertisement only
 * and get no wire clamp, so this map is what keeps pi honest for those. Users who need a
 * different mapping can still hand-tune `thinkingLevelMap` afterwards.
 *
 * Pi's input enum IS verified: its documented model configuration accepts only
 * `text` and `image`, and a validation failure yields an EMPTY model config
 * rather than dropping the offending entry — one bad value costs every routed
 * model. The rest of this contract (omitting `cost`) is still ours rather than
 * a claim about Pi's acceptance.
 */
function buildPiClientConfig(ctx: ExportContext, options: PiExportOptions = {}): PiGeneratedConfig {
  const models: PiModelEntry[] = [];
  const roster = options.rawNestedModelIds ? selectNestedSelectors(ctx.models) : ctx.models;
  const omitBareNative = options.omitNativeInCodexDirect !== false
    && providerCodexAccountMode("openai", ctx.config?.providers?.openai) === "direct";
  for (const model of normalizeExportModels(roster)) {
    if (omitBareNative && isBareNativeRow(model, ctx.config)) continue;
    // Text is the one modality every routed model supports; anything richer must come
    // from the catalog rather than an assumption — and must still be inside the enum
    // Pi accepts, because one rejected value empties the whole config.
    const input = inputModalitiesForClient("pi", model.inputModalities);
    // An audio-only model has no honest representation here; claiming `text`
    // would fail at call time instead, so the row is dropped.
    if (input === null) continue;
    const entry: PiModelEntry = {
      id: model.namespaced,
      name: exportModelLabel(model),
      input,
    };
    if (Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0) {
      entry.reasoning = true;
      const efforts = model.reasoningEfforts;
      entry.thinkingLevelMap = {
        // pi's off level maps to the declared `none` sentinel (the proxy omits the
        // reasoning parameter for it); hidden when the ladder does not declare none.
        off: efforts.includes("none") ? "none" : null,
        minimal: efforts.includes("minimal") ? "minimal" : null,
        low: efforts.includes("low") ? "low" : null,
        medium: efforts.includes("medium") ? "medium" : null,
        high: efforts.includes("high") ? "high" : null,
        xhigh: efforts.includes("xhigh") ? "xhigh" : null,
        max: efforts.includes("max") ? "max" : efforts.includes("ultra") ? "ultra" : null,
      };
    }
    const context = authoritativeContextWindow(model.contextWindow);
    if (context !== undefined) {
      entry.contextWindow = context;
      entry.maxTokens = outputBudgetFor(context, model);
    }
    models.push(entry);
  }
  const compat: PiProviderCompat = {
    ...(options.sendSessionAffinityHeaders ? { sendSessionAffinityHeaders: true } : {}),
    ...(options.foldDeveloperRole ? { supportsDeveloperRole: false } : {}),
  };
  return {
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        baseUrl: ctx.baseUrl,
        api: options.api ?? PI_API_DIALECT,
        apiKey: LOOPBACK_API_KEY_PLACEHOLDER,
        ...(Object.keys(compat).length > 0 ? { compat } : {}),
        models,
      },
    },
  };
}

/**
 * Pi's export options, shared by `ocx export --client pi` and the managed contribution so the two
 * never drift apart at the first refresh. omo uses the same options: senpi documents both keys in
 * its models.json `compat` block (docs/models.md, docs/custom-provider.md).
 */
const PI_EXPORT_OPTIONS: PiExportOptions = { sendSessionAffinityHeaders: true, foldDeveloperRole: true };
const PI_NATIVE_SELECTOR_OPTIONS: PiExportOptions = { ...PI_EXPORT_OPTIONS, rawNestedModelIds: true, omitNativeInCodexDirect: true };
/**
 * Prime and Aside run the Pi runtime and read the same models.json, so they need Pi's developer-role
 * statement (#8864): without it they send their system prompt as `developer`, which DashScope and
 * Moonshot reject with a 400. Session affinity stays Pi's alone (eb8cc9ab73).
 */
const PI_DEVELOPER_ROLE_OPTIONS: PiExportOptions = { foldDeveloperRole: true };

/** Do not let provider-controlled catalog text become an environment lookup. */
function containsEnvInterpolation(value: string): boolean {
  return value.includes("${");
}

function buildHermesClientConfig(ctx: ExportContext): HermesGeneratedConfig {
  const models: Record<string, HermesModelEntry> = {};
  for (const model of normalizeExportModels(ctx.models)) {
    if (containsEnvInterpolation(model.namespaced)) continue;
    const declared = model.inputModalities;
    models[model.namespaced] = declared && declared.length > 0
      ? { supports_vision: declared.includes("image") }
      : {};
  }
  const headers = proxyAdmissionHeaders(ctx.config, HERMES_API_KEY_ENV_REF);
  return {
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        api: ctx.baseUrl,
        api_key: HERMES_API_KEY_ENV_REF,
        api_mode: "chat_completions",
        session_affinity_header: "session-id",
        discover_models: false,
        models,
        extra_headers: { originator: "hermes", ...headers },
      },
    },
  };
}

function buildOpenclawClientConfig(ctx: ExportContext): OpenclawGeneratedConfig {
  const models: OpenclawModelEntry[] = normalizeExportModels(ctx.models).flatMap(model => {
    const name = exportModelLabel(model);
    if (containsEnvInterpolation(model.namespaced) || containsEnvInterpolation(name)) return [];
    const context = authoritativeContextWindow(model.contextWindow);
    const input = [...new Set(model.inputModalities?.filter(value => ["text", "image", "video", "audio"].includes(value)))];
    return [{
      id: model.namespaced,
      name,
      ...(context !== undefined ? { contextWindow: context } : {}),
      ...(input.length > 0 ? { input } : {}),
    }];
  });
  const headers = proxyAdmissionHeaders(ctx.config, OPENCLAW_API_KEY_ENV_REF);
  return {
    models: {
      mode: "merge",
      providers: {
        [OPENCODE_PROVIDER_ID]: {
          baseUrl: ctx.baseUrl,
          apiKey: OPENCLAW_API_KEY_ENV_REF,
          api: "openai-completions",
          models,
          ...(headers ? { headers } : {}),
        },
      },
    },
  };
}

/** Kimi's model alias: one key per model, namespaced under our provider id. */
export function kimiModelAlias(namespaced: string): string {
  return `${OPENCODE_PROVIDER_ID}/${namespaced}`;
}

function buildKimiClientConfig(ctx: ExportContext): KimiGeneratedConfig {
  const models: Record<string, KimiModelBlock> = {};
  for (const model of normalizeExportModels(ctx.models)) {
    const context = authoritativeContextWindow(model.contextWindow);
    // `max_context_size` is mandatory and must be positive. We do not guess it,
    // so a model without an authoritative window is left out rather than
    // shipped with a number we invented.
    if (context === undefined) continue;
    const efforts = kimiEfforts(model);
    const capabilities: Array<"thinking" | "image_in"> = [
      ...(efforts.support_efforts ? ["thinking" as const] : []),
      ...(model.inputModalities?.includes("image") ? ["image_in" as const] : []),
    ];
    models[kimiModelAlias(model.namespaced)] = {
      provider: OPENCODE_PROVIDER_ID,
      model: model.namespaced,
      max_context_size: context,
      ...(model.displayName ? { display_name: model.displayName } : {}),
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...efforts,
    };
  }
  return {
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        type: "openai",
        base_url: ctx.baseUrl,
        api_key: LOOPBACK_API_KEY_PLACEHOLDER,
      },
    },
    models,
  };
}

function buildGajaeClientConfig(ctx: ExportContext): GajaeGeneratedConfig {
  const models: GajaeModelEntry[] = [];
  for (const model of normalizeExportModels(filterDirectModeBareNative(ctx.models, ctx.config))) {
    // Gajae's enum is text|image and it rejects the whole file over one bad
    // value, naming the offending index in the error.
    const input = inputModalitiesForClient("gajae", model.inputModalities);
    if (input === null) continue;
    const entry: GajaeModelEntry = {
      id: model.namespaced,
      name: exportModelLabel(model),
      input,
    };
    const context = authoritativeContextWindow(model.contextWindow);
    if (context !== undefined) {
      entry.contextWindow = context;
      entry.maxTokens = outputBudgetFor(context, model);
    }
    // GJC accepts the OpenAI-compatible effort ladder in model metadata. `none` means
    // no parameter and `ultra` is an OCX orchestration level that folds to `max` on the
    // wire, so neither can be offered as a GJC model-level effort.
    const declaredEfforts = model.reasoningEfforts
      // Native Codex rows do not repeat their built-in ladder in the catalog. They still
      // accept the standard effort field, so omitting this fallback hides GJC's thinking
      // control for the models most likely to need it.
      ?? (model.native && model.provider === "openai"
        ? ["low", "medium", "high", "xhigh", "max"]
        : []);
    const efforts = canonicalizeReasoningEfforts(declaredEfforts)
      .filter(effort => effort !== "none" && effort !== "ultra");
    if (efforts.length > 0) {
      entry.reasoning = true;
      entry.thinking = {
        mode: "effort",
        minLevel: efforts[0]!,
        maxLevel: efforts.at(-1)!,
        levels: efforts,
      };
      entry.compat = { supportsReasoningEffort: true };
    }
    models.push(entry);
  }
  return {
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        baseUrl: ctx.baseUrl,
        apiKey: LOOPBACK_API_KEY_PLACEHOLDER,
        api: "openai-completions",
        models,
      },
    },
  };
}

/**
 * Per-client model counts, read back off the SERIALIZED document rather than
 * recomputed from the input rows: `modelsWithoutLimits` drives a GUI line about
 * the bytes the user actually receives, so a parallel reimplementation of the
 * "authoritative context window" rule would be free to drift from it.
 */
function summarizePi(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = (document as PiGeneratedConfig | undefined)?.providers?.[OPENCODE_PROVIDER_ID]?.models ?? [];
  return { modelCount: models.length, modelsWithoutLimits: models.filter(model => model.contextWindow === undefined).length };
}

function summarizeHermes(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = (document as HermesGeneratedConfig | undefined)?.providers?.[OPENCODE_PROVIDER_ID]?.models ?? {};
  // Hermes carries capability metadata but no per-model limit to be missing.
  return { modelCount: Object.keys(models).length, modelsWithoutLimits: 0 };
}

function summarizeOpenclaw(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = (document as OpenclawGeneratedConfig | undefined)?.models?.providers?.[OPENCODE_PROVIDER_ID]?.models ?? [];
  return { modelCount: models.length, modelsWithoutLimits: models.filter(model => model.contextWindow === undefined).length };
}

function summarizeKimi(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = Object.values((document as KimiGeneratedConfig | undefined)?.models ?? {});
  // A model with no authoritative window is omitted entirely, so every model
  // present carries max_context_size by construction.
  return { modelCount: models.length, modelsWithoutLimits: 0 };
}

function summarizeGajae(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = (document as GajaeGeneratedConfig | undefined)?.providers?.[OPENCODE_PROVIDER_ID]?.models ?? [];
  return { modelCount: models.length, modelsWithoutLimits: models.filter(model => model.contextWindow === undefined).length };
}

function buildPiContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildPiClientConfig(ctx, PI_NATIVE_SELECTOR_OPTIONS);
  return singleFragment("pi", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

function buildHermesContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildHermesClientConfig(ctx);
  return singleFragment("hermes", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

function buildOpenclawContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildOpenclawClientConfig(ctx);
  return singleFragment("openclaw", ["models", "providers", OPENCODE_PROVIDER_ID], doc.models.providers[OPENCODE_PROVIDER_ID]);
}

/**
 * Kimi is why a contribution is a LIST: it owns the provider block AND one
 * `models` entry per model. A writer that only knew about the provider would
 * strand every model entry on disable.
 */
function buildKimiContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildKimiClientConfig(ctx);
  const fragments: ManagedFragment[] = [
    { path: ["providers", OPENCODE_PROVIDER_ID], value: doc.providers[OPENCODE_PROVIDER_ID] },
  ];
  for (const [alias, block] of Object.entries(doc.models)) {
    fragments.push({ path: ["models", alias], value: block });
  }
  return { clientId: "kimi", fragments };
}

function buildGajaeContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildGajaeClientConfig(ctx);
  return singleFragment("gajae", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

/**
 * Prime Agent (PrimeIntellect) is the pi coding agent shipped under a different
 * brand rather than a lookalike: its package declares a `piConfig` block, and
 * the agent derives its config directory (`.prime/agent`) and env prefix from
 * that block alone. `models.json` is therefore the SAME contract Pi reads, so
 * this client reuses Pi's builder and summarizer verbatim. Restating the shape
 * here would create a second copy of one fact, which is exactly how the
 * "anything that is not OpenCode must be Pi" summarizer bug happened.
 *
 * The one thing that could still differ is the path we own, and it does not:
 * Prime keeps our entries under the same `providers.<id>` key. So the only new
 * code is stamping the right client id on the ownership record.
 */
function buildPrimeContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildPiClientConfig(ctx, PI_DEVELOPER_ROLE_OPTIONS);
  return singleFragment("prime", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

/**
 * Aside is the strongest case yet for reusing Pi's builder, because the
 * evidence is a live file rather than a package manifest.
 *
 * The machine this landed on already had opencodex wired into Aside BY HAND:
 * `~/.aside/u/0/models.json` carried a `providers.opencodex` block with the same
 * four keys, the same `openai-completions` dialect, the same
 * `opencodex-loopback` placeholder, and 24 models using the same
 * `thinkingLevelMap` levels this builder emits. A user reproduced Pi's document
 * from scratch because that is what Aside reads.
 *
 * Key ORDER differs (the hand-written file has `apiKey` before `api`), which is
 * why the devlog claims compatibility rather than byte equality: JSON key order
 * is not semantic and Aside parses this file rather than diffing it.
 *
 * As with prime, only the ownership stamp is Aside's own, so a disable removes
 * the fragment this client recorded and not one another client wrote.
 */
function buildAsideContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildPiClientConfig(ctx, PI_DEVELOPER_ROLE_OPTIONS);
  return singleFragment("aside", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

/**
 * omo is the Pi document again, and this time the engine was checked rather
 * than inferred: `omo-ai@beta` is a launcher around `@code-yeongyu/senpi`, and
 * senpi's compiled validator accepts what `buildPiClientConfig` emits verbatim —
 * the keyed `providers`, the `models` ARRAY whose identity is `id`, the
 * `openai-completions` dialect, the loopback placeholder, and the
 * `thinkingLevelMap` levels. Evidence:
 * `devlog/_fin/260912_omo_client_integration/001_omo_contract.md`.
 *
 * The flag is passed HERE as well as in the spec's `build`, the same rule Prime
 * and Aside follow with their own options; passing it on only one would make `ocx export --client omo`
 * emit a `compat` block while enable and refresh wrote a file without it, and
 * the two would drift apart at the first refresh.
 *
 * The same rule covers the opt-in `omoClientExport.api` dialect (#7431): both paths read it from
 * the live config, so a refresh keeps the Responses dialect instead of reverting it to Chat.
 */
function buildOmoContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildPiClientConfig(ctx, omoExportOptions(ctx));
  return singleFragment("omo", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
}

function omoExportOptions(ctx: ExportContext): PiExportOptions {
  return ctx.config?.omoClientExport?.api === "openai-responses"
    ? { ...PI_EXPORT_OPTIONS, api: "openai-responses" }
    : PI_EXPORT_OPTIONS;
}

/** Cline's shared SDK store; command-local --config must be mirrored by the env override. */
export function clineConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const explicit = env.CLINE_PROVIDER_SETTINGS_PATH?.trim();
  const data = env.CLINE_DATA_DIR?.trim();
  const root = env.CLINE_DIR?.trim();
  const path = explicit ? absoluteClientPath(explicit, home, "CLINE_PROVIDER_SETTINGS_PATH")
    : join(data ? absoluteClientPath(data, home, "CLINE_DATA_DIR")
      : join(root ? absoluteClientPath(root, home, "CLINE_DIR") : join(home, ".cline"), "data"), "settings", "providers.json");
  if (basename(path).toLowerCase() === "models.json") {
    throw new ClientPathError("CLINE_PROVIDER_SETTINGS_PATH must differ from the sibling models.json catalog");
  }
  return path;
}

export function clineSettingsDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  return dirname(clineConfigPath(env, home));
}

export const EXPORT_CLIENTS: Record<ExportClientId, ExportClientSpec> = {
  qoder: {
    id: "qoder",
    filename: "qoder-settings.json",
    destination: env => qoderConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Qoder reads a non-secret placeholder from settings.json; loopback needs no key.",
    build: buildQoderClientConfig,
    format: "json",
    summarize: summarizeQoder,
    buildContribution: buildQoderContribution,
    loopbackOnly: true,
  },
  "qoder-cn": {
    id: "qoder-cn", filename: "qoder-cn-settings.json", destination: env => agentConfigPath("qoder-cn", env),
    apiKeyEnv: "", exportHint: "Qoder CN uses a non-secret loopback placeholder.", format: "json",
    build: buildQoderCnClientConfig, summarize: summarizeQoder, buildContribution: buildQoderCnContribution, loopbackOnly: true,
  },
  ...Object.fromEntries((["workbuddy", "workbuddy-ai"] as const).map(id => [id, {
    id, filename: `${id}-models.json`, destination: (env: NodeJS.ProcessEnv) => agentConfigPath(id, env),
    apiKeyEnv: "", exportHint: "WorkBuddy uses a non-secret loopback placeholder.", format: "json" as const,
    build: buildWorkbuddyClientConfig, summarize: summarizeWorkbuddy, validateApply: workbuddyApplyRefusal,
    buildContribution: (ctx: ExportContext) => buildWorkbuddyContribution(id, ctx), loopbackOnly: true,
  }])) as Record<"workbuddy" | "workbuddy-ai", ExportClientSpec>,
  opencode: {
    id: "opencode",
    filename: "opencode.json",
    destination: env => opencodeGlobalConfigPath(env),
    apiKeyEnv: OPENCODE_API_KEY_ENV,
    exportHint: `export ${OPENCODE_API_KEY_ENV}=<your key>`,
    build: buildOpencodeClientConfig,
    format: "json",
    summarize: summarizeOpencode,
    buildContribution: buildOpencodeContribution,
    // carries the dedicated header in provider options
    loopbackOnly: false,
  },
  pi: {
    id: "pi",
    filename: "pi-models.json",
    destination: env => piConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Pi reads a non-secret placeholder from models.json; loopback needs no key.",
    build: ctx => buildPiClientConfig(ctx, PI_NATIVE_SELECTOR_OPTIONS),
    format: "json",
    summarize: summarizePi,
    buildContribution: buildPiContribution,
    // No header field in Pi's provider block, so there is nowhere to put the
    // dedicated admission header a remote bind requires.
    loopbackOnly: true,
  },
  omp: {
    id: "omp",
    filename: "omp-models.yaml",
    destination: env => ompModelsConfigPath(env),
    apiKeyEnv: "",
    exportHint: "OMP reads a non-secret placeholder from models.yml; loopback needs no key.",
    build: buildOmpClientConfig,
    format: "yaml",
    summarize: summarizeOmp,
    buildContribution: buildOmpContribution,
    // OMP supports provider-level headers, but remote credential wiring is
    // intentionally deferred from this initial loopback-only integration.
    loopbackOnly: true,
  },
  hermes: {
    id: "hermes",
    filename: "hermes-config.yaml",
    destination: env => hermesConfigPath(env),
    apiKeyEnv: HERMES_API_KEY_ENV,
    exportHint: `export ${HERMES_API_KEY_ENV}=<your key>`,
    build: buildHermesClientConfig,
    format: "yaml",
    summarize: summarizeHermes,
    buildContribution: buildHermesContribution,
    // extra_headers carries the dedicated header
    loopbackOnly: false,
  },
  openclaw: {
    id: "openclaw",
    filename: "openclaw.json5",
    destination: env => openclawConfigPath(env),
    apiKeyEnv: OPENCLAW_API_KEY_ENV,
    exportHint: `export ${OPENCLAW_API_KEY_ENV}=<your key>`,
    build: buildOpenclawClientConfig,
    format: "json5",
    summarize: summarizeOpenclaw,
    buildContribution: buildOpenclawContribution,
    // headers carries the dedicated header
    loopbackOnly: false,
  },
  kimi: {
    id: "kimi",
    filename: "kimi-config.toml",
    destination: env => kimiConfigPath(env),
    // Kimi reads credentials only from its own file, so there is no env var to
    // export: a loopback bind uses the placeholder, and a remote bind is
    // refused rather than handed the user's real key.
    apiKeyEnv: "",
    exportHint: "Kimi Code reads credentials from its config file; loopback needs no key.",
    build: buildKimiClientConfig,
    format: "toml",
    summarize: summarizeKimi,
    buildContribution: buildKimiContribution,
    // no header field, and credentials come only from this file
    loopbackOnly: true,
  },
  gajae: {
    id: "gajae",
    filename: "gajae-models.yaml",
    destination: env => gajaeConfigPath(env),
    apiKeyEnv: "",
    exportHint: "No environment variable is needed for the loopback provider.",
    build: buildGajaeClientConfig,
    format: "yaml",
    summarize: summarizeGajae,
    buildContribution: buildGajaeContribution,
    // strict schema with no header field, so the dedicated header has nowhere to go
    loopbackOnly: true,
  },
  dsh: {
    id: "dsh",
    filename: "settings.yaml",
    destination: env => dshConfigPath(env),
    apiKeyEnv: "",
    exportHint: "DSH uses a non-secret loopback bearer placeholder in settings.yaml; loopback needs no key.",
    build: buildDshClientConfig,
    format: "yaml",
    summarize: summarizeDsh,
    buildContribution: buildDshContribution,
    loopbackOnly: true,
  },
  mcode: {
    id: "mcode",
    filename: "mcode-config.yaml",
    destination: env => mcodeConfigPath(env),
    apiKeyEnv: "",
    exportHint: "MiniMax Code reads a non-secret placeholder from config.yaml; loopback needs no key.",
    build: buildMcodeClientConfig,
    format: "yaml",
    summarize: summarizeMcode,
    buildContribution: buildMcodeContribution,
    // MCode persists this credential and exposes no dedicated proxy-admission
    // header field, so real keys are never serialized and remote binds refuse.
    loopbackOnly: true,
  },
  zcode: {
    id: "zcode",
    filename: "config.json",
    destination: env => zcodeConfigPath(env),
    apiKeyEnv: "",
    exportHint: "ZCode reads a non-secret placeholder from v2/config.json; loopback needs no key.",
    build: buildZcodeClientConfig,
    format: "json",
    summarize: summarizeZcode,
    buildContribution: buildZcodeContribution,
    // ZCode persists the credential in its own file and has no dedicated
    // proxy-admission header field, so real keys are never serialized and
    // remote binds refuse — same reasoning as MCode.
    loopbackOnly: true,
  },
  commandcode: {
    id: "commandcode",
    filename: "providers.json",
    destination: env => commandCodeConfigPath(env),
    // No env var exists behind this integration: buildCommandCodeClientConfig
    // writes `apiKey: false`, the documented keyless form for a loopback endpoint.
    apiKeyEnv: "",
    exportHint: "The provider is written with `apiKey: false`, the keyless form the CLI accepts. The desktop app needs its own Command Code sign-in; opencodex never writes `~/.commandcode/auth.json`.",
    build: buildCommandCodeClientConfig,
    format: "json",
    summarize: summarizeCommandCode,
    buildContribution: buildCommandCodeContribution,
    loopbackOnly: true,
  },
  prime: {
    id: "prime",
    filename: "prime-models.json",
    destination: env => primeConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Prime Agent reads a non-secret placeholder from models.json; loopback needs no key.",
    build: ctx => buildPiClientConfig(ctx, PI_DEVELOPER_ROLE_OPTIONS),
    format: "json",
    summarize: summarizePi,
    buildContribution: buildPrimeContribution,
    // Prime's provider block does accept `headers`, so a dedicated admission
    // header has somewhere to live, but remote credential wiring is deferred
    // from this initial loopback-only integration — same stance as OMP's.
    loopbackOnly: true,
  },
  aside: {
    id: "aside",
    // Not a bare `models.json`: a download lands in the user's Downloads folder,
    // where pi's and prime's files would collide with it. Prime set this
    // precedent with `prime-models.json`.
    filename: "aside-models.json",
    destination: env => asideConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Aside reads a non-secret placeholder from models.json; loopback needs no key.",
    build: ctx => buildPiClientConfig(ctx, PI_DEVELOPER_ROLE_OPTIONS),
    format: "json",
    summarize: summarizePi,
    buildContribution: buildAsideContribution,
    // The observed provider block has exactly four keys and none is `headers`,
    // so the dedicated admission header has nowhere to live and a non-loopback
    // bind would generate a config that 401s.
    loopbackOnly: true,
  },
  raycast: {
    id: "raycast",
    // Not a bare `providers.yaml`: same Downloads-folder collision argument as
    // `aside-models.json`.
    filename: "raycast-providers.yaml",
    destination: env => raycastConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Raycast reads providers.yaml with no api_keys entry; loopback needs no key.",
    build: buildRaycastClientConfig,
    format: "yaml",
    summarize: summarizeRaycast,
    buildContribution: buildRaycastContribution,
    // Raycast's provider entry has no header field, and its `api_keys` value
    // is read literally (no env interpolation), so the only way to admit a
    // remote bind would be a plaintext secret on disk. Refuse instead.
    loopbackOnly: true,
  },
  /*
   * The shared client roster preserves public landing order, not family grouping.
   * Keep this registry in the same order so its iteration agrees with the roster.
   */
  omo: {
    id: "omo",
    // Not a bare `models.json`: same Downloads-folder collision argument as
    // `prime-models.json` and `aside-models.json`.
    filename: "omo-models.json",
    destination: env => omoConfigPath(env),
    apiKeyEnv: "",
    exportHint: "omo reads a non-secret placeholder from models.json; loopback needs no key.",
    build: ctx => buildPiClientConfig(ctx, omoExportOptions(ctx)),
    format: "json",
    summarize: summarizePi,
    buildContribution: buildOmoContribution,
    /*
     * Loopback-only for OMP's and Prime's reason, NOT Pi's and Aside's. senpi's
     * provider block does accept a `headers` map and does interpolate `$ENV` in
     * its values, so unlike Aside there is somewhere the dedicated admission
     * header could live. What does not exist is a builder that emits one:
     * `buildPiClientConfig` writes no headers at all, which is why `pi` is
     * loopback-only too. Teaching the shared builder to emit them would change
     * four clients at once, so remote wiring is deferred and a non-loopback bind
     * refuses rather than generating a config that 401s.
     */
    loopbackOnly: true,
  },
  cline: {
    id: "cline",
    filename: "cline-config-bundle.json",
    destination: env => clineConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Cline CLI bundle: settings goes in providers.json, catalog in sibling models.json. Stop Cline before enabling/syncing/restoring, then restart. Select --provider opencodex; the default provider stays unchanged. Loopback only.",
    build: buildClineClientConfig,
    format: "json",
    summarize: summarizeCline,
    buildContribution: buildClineContribution,
    loopbackOnly: true,
  },
  kilo: {
    id: "kilo",
    filename: "kilo.jsonc",
    destination: env => kiloConfigPath(env),
    apiKeyEnv: KILO_API_KEY_ENV,
    exportHint: `export ${KILO_API_KEY_ENV}=<your key>`,
    build: buildKiloClientConfig,
    format: "json",
    summarize: summarizeKilo,
    buildContribution: buildKiloContribution,
    loopbackOnly: false,
    jsonc: true,
  },
  droid: {
    id: "droid",
    filename: "factory-settings.json",
    destination: env => droidConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Factory Droid reads keyless loopback custom models from settings.json. Select one with /model.",
    build: buildDroidClientConfig,
    format: "json",
    summarize: summarizeDroid,
    buildContribution: buildDroidContribution,
    loopbackOnly: true,
  },
  "gentle-shell": {
    id: "gentle-shell",
    filename: "gentle-shell-models.json",
    destination: env => gentleShellPaths(env).configPath,
    apiKeyEnv: "",
    exportHint: "Gentle Shell uses its persistent selected home; restart the shell to load the catalog. Link/shared homes use the Pi integration.",
    build: ctx => buildPiClientConfig(ctx, PI_EXPORT_OPTIONS),
    format: "json",
    summarize: summarizePi,
    buildContribution: ctx => {
      const doc = buildPiClientConfig(ctx, PI_EXPORT_OPTIONS);
      return singleFragment("gentle-shell", ["providers", OPENCODE_PROVIDER_ID], doc.providers[OPENCODE_PROVIDER_ID]);
    },
    loopbackOnly: true,
  },
  t3code: {
    id: "t3code",
    filename: "t3code-settings.json",
    destination: env => t3codeConfigPath(env),
    apiKeyEnv: "",
    exportHint: "Merge providerInstances.opencodex into T3 Code's settings.json; it reloads the file. Loopback needs no key.",
    build: buildT3CodeClientConfig,
    format: "json",
    summarize: summarizeT3Code,
    validateApply: t3codeApplyRefusal,
    buildContribution: buildT3CodeContribution,
    loopbackOnly: true,
  },
  "github-copilot-app": {
    id: "github-copilot-app",
    filename: "github-copilot-app-provider.json",
    destination: () => githubCopilotAppConfigPath(),
    apiKeyEnv: "",
    exportHint: "Reference JSON only; never copy it over data.db. Use integration client enable --client github-copilot-app for the journaled SQLite write.",
    build: buildCopilotApp,
    format: "json",
    summarize: summarizeGithubCopilotApp,
    validateApply: githubCopilotAppApplyRefusal,
    buildContribution: buildGithubCopilotAppContribution,
    loopbackOnly: true,
  },
  "github-copilot": {
    id: "github-copilot",
    filename: "providers.json",
    destination: env => githubCopilotConfigPath(env),
    apiKeyEnv: "",
    exportHint: "GitHub Copilot CLI reads providers.json (COPILOT_PROVIDERS_CONFIG or COPILOT_HOME relocate it); restart the CLI to load the catalog. Loopback needs no key.",
    build: buildGithubCopilotClientConfig,
    format: "json",
    summarize: summarizeGithubCopilot,
    validateApply: githubCopilotApplyRefusal,
    buildContribution: buildGithubCopilotContribution,
    loopbackOnly: true,
  },
};

export { EXPORT_CLIENT_IDS } from "./client-ids";

export function isExportClientId(value: string): value is ExportClientId {
  return Object.prototype.hasOwnProperty.call(EXPORT_CLIENTS, value);
}

/** Single entry point every export surface calls. */
export function buildClientConfig(client: ExportClientId, ctx: ExportContext): unknown {
  return EXPORT_CLIENTS[client].build(namedExportContext(client, ctx));
}

/**
 * The bytes a user actually receives, plus what they are. One place turns a
 * client id into text so the CLI, the API and the GUI cannot disagree about
 * format or media type — and so no consumer has to infer either from a
 * filename.
 */
export function buildClientConfigText(
  client: ExportClientId,
  ctx: ExportContext,
): { document: unknown; text: string; format: ConfigFormat; mediaType: string } {
  const spec = EXPORT_CLIENTS[client];
  const document = spec.build(namedExportContext(client, ctx));
  return {
    document,
    text: serializeDocument(document, spec.format),
    format: spec.format,
    mediaType: FORMAT_MEDIA_TYPE[spec.format],
  };
}

/** The fragments opencodex owns in a client's config (writer-side). */
export function buildClientContribution(client: ExportClientId, ctx: ExportContext): ManagedContribution {
  return EXPORT_CLIENTS[client].buildContribution(namedExportContext(client, ctx));
}

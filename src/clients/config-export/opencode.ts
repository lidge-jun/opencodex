/** OpenCode config export. */
import { proxyAdmissionHeaders } from "./model-metadata";
import { homedir } from "node:os";
import { join } from "node:path";
import { standaloneCodexRoutingTarget } from "../../codex/inject";
import { providerCodexAccountMode } from "../../providers/registry";
import { canonicalizeListedReasoningLevels } from "../../reasoning-effort";
import { probeHostname } from "../../server/proxy-liveness";
import type { OcxConfig } from "../../types";
import type { ExportContext, OpencodeCatalogModel, OpencodeLaunchEnv } from "./contracts";
import { isBareNativeRow } from "./contracts";
import {
  LOOPBACK_API_KEY_PLACEHOLDER,
  OPENCODE_API_KEY_ENV_REF,
  OPENCODE_CONFIG_SCHEMA,
  OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG,
  OPENCODE_PROVIDER_ID,
} from "./constants";
import { expandFastExportModels } from "./fast-models";
import {
  authoritativeContextWindow,
  opencodeModelLimit,
  exportModelLabel,
  normalizeExportModels,
  opencodeModelCapabilities,
} from "./model-metadata";
import { opencodeModelUsesChat } from "./opencode-wire";
import {
  exportDefaultReasoningEffort,
  exportReasoningEfforts,
  legacyReasoningMetadata,
  type LegacyEffortVariant,
} from "./reasoning-metadata";
import { providerExport } from "./provider-exports";

export interface OpencodeModelEntry {
  name: string;
  provider?: { npm: typeof OPENCODE_CHAT_NPM };
  limit?: { context: number; input?: number; output: number };
  /** opencode's own capability fields, derived from the catalog row's declared input modalities. */
  attachment?: boolean;
  modalities?: { input: string[]; output: string[] };
  tool_call?: boolean;
  reasoning?: boolean;
  interleaved?: { field: "reasoning_content" };
  options?: { reasoningEffort: string };
  variants?: Record<string, LegacyEffortVariant>;
}

/** One selectable reasoning effort. */
export interface OpencodeModelVariant {
  id: string;
  settings: { reasoningEffort: string };
}

export interface OpencodeV2ModelEntry {
  name: string;
  package?: typeof OPENCODE_CHAT_PACKAGE;
  limit?: { context: number; input?: number; output: number };
  capabilities?: { tools: boolean; input?: string[]; output?: string[] };
  compatibility?: { reasoningField: "reasoning_content" };
  settings?: { reasoningEffort: string };
  variants: OpencodeModelVariant[];
}

/** Endpoint and admission, spelled once and shared by both block generations. */
export interface OpencodeProviderConnection {
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** opencode's own client-side wait for the proxy's first response header, in ms, or `false` to disable it. */
  headerTimeout?: number | false;
  /** opencode's wait between streamed response chunks (ms) or `false`; emitted from `chunkTimeoutMs`. */
  chunkTimeout?: number | false;
  /** opencode's whole-request bound (ms) or `false`; emitted from `timeoutMs`. opencode has no default. */
  timeout?: number | false;
}

/** opencode V1 provider block: `npm` + `options`. */
export interface OpencodeProviderBlock {
  npm: string;
  name: string;
  options: OpencodeProviderConnection;
  models: Record<string, OpencodeModelEntry>;
}

/** opencode V2 provider block: `package` + `settings` and native variant arrays. */
export interface OpencodeV2ProviderBlock {
  package: string;
  name: string;
  settings: Omit<OpencodeProviderConnection, "headers">;
  headers?: Record<string, string>;
  models: Record<string, OpencodeV2ModelEntry>;
}

/**
 * Both generations, always built together: they are one document's two fragments and must agree on
 * the model set, the names, and the connection.
 */
export interface OpencodeProviderBlocks {
  v1: OpencodeProviderBlock;
  v2: OpencodeV2ProviderBlock;
}

export interface OpencodeGeneratedConfig {
  $schema: string;
  /** Legacy block. Kept so opencode V1 installs keep working; V2 merges both and this one loses. */
  provider: Record<string, OpencodeProviderBlock>;
  /** opencode V2 block. */
  providers: Record<string, OpencodeV2ProviderBlock>;
}

const OPENCODE_CHAT_NPM = "@ai-sdk/openai-compatible";
const OPENCODE_CHAT_PACKAGE = "@opencode/ai/providers/openai-compatible";
const OPENCODE_RESPONSES_NPM = "@ai-sdk/openai";
const OPENCODE_RESPONSES_PACKAGE = "@opencode/ai/providers/openai-compatible-responses";

/** Display name for the provider block, identical in both generations. */
const OPENCODE_PROVIDER_NAME = "OpenCodex";

/**
 * Resolve the user's global opencode config path. opencode uses the XDG layout on every
 * platform (including Windows, where it is %USERPROFILE%\.config\opencode).
 */
export function opencodeGlobalConfigPath(
  env: OpencodeLaunchEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : join(home, ".config");
  return join(xdg, "opencode", "opencode.json");
}

/** Compose the OpenAI-compatible proxy base URL from a live probe result. */
export function opencodeProxyBaseUrl(
  port: number,
  hostname?: string,
  config?: Pick<OcxConfig, "unauthenticatedLoopbackListener">,
): string {
  if (config?.unauthenticatedLoopbackListener?.enabled) {
    return standaloneCodexRoutingTarget(port, {
      hostname,
      unauthenticatedLoopbackListener: config.unauthenticatedLoopbackListener,
    }).baseUrl;
  }
  return `http://${probeHostname(hostname)}:${port}/v1`;
}

/** Same endpoint and credentials, with the admission header serialized by generation. */
function opencodeProviderConnection(
  baseURL: string,
  config: OcxConfig,
  keylessInference?: boolean,
): OpencodeProviderConnection {
  const options: OpencodeProviderConnection = { baseURL };
  // Opt-in opencode-side timeout overrides.
  const timeouts = config.opencodeClientExport;
  if (timeouts) {
    if (timeouts.headerTimeoutMs !== undefined) options.headerTimeout = timeouts.headerTimeoutMs;
    if (timeouts.chunkTimeoutMs !== undefined) options.chunkTimeout = timeouts.chunkTimeoutMs;
    if (timeouts.timeoutMs !== undefined) options.timeout = timeouts.timeoutMs;
  }
  // Non-loopback binds accept proxy admission only via x-opencodex-api-key so Authorization
  // stays free for Codex Direct upstream credentials when applicable.
  const headers = proxyAdmissionHeaders({ config, keylessInference }, OPENCODE_API_KEY_ENV_REF);
  if (headers) {
    options.headers = headers;
    // The OpenAI SDK requires a key even when the proxy's admission uses its own header.
    options.apiKey = LOOPBACK_API_KEY_PLACEHOLDER;
    return options;
  }
  // OpenCode refuses an empty key before it sends anything, so an unset reference fails even against a
  // listener that never reads one.
  options.apiKey = keylessInference ? LOOPBACK_API_KEY_PLACEHOLDER : OPENCODE_API_KEY_ENV_REF;
  return options;
}

// Exact declared choices. An empty array is intentional: omitting variants lets OpenCode synthesize
// low/medium/high, even for a model whose upstream declares no adjustable effort.
function opencodeEffortVariants(model: OpencodeCatalogModel): OpencodeModelVariant[] {
  return (exportReasoningEfforts(model, canonicalizeListedReasoningLevels) ?? []).map(effort => ({ id: effort, settings: { reasoningEffort: effort } }));
}

/** Both provider generations for one resolved base URL. */
export function opencodeProviderBlocks(
  baseURL: string,
  catalogModels: readonly OpencodeCatalogModel[],
  config: OcxConfig,
  { keylessInference }: { keylessInference?: boolean } = {},
): OpencodeProviderBlocks {
  const v1Models: Record<string, OpencodeModelEntry> = {};
  const v2Models: Record<string, OpencodeV2ModelEntry> = {};
  for (const model of expandFastExportModels(catalogModels)) {
    const key = model.namespaced;
    const usesChat = opencodeModelUsesChat(model, config);
    const { interleaved, ...reasoning } = legacyReasoningMetadata(model);
    const entry: OpencodeModelEntry = {
      name: exportModelLabel(model),
      ...reasoning,
      ...(usesChat ? { provider: { npm: OPENCODE_CHAT_NPM }, ...(interleaved ? { interleaved } : {}) } : {}),
    };
    const limit = opencodeModelLimit(model, authoritativeContextWindow(model.contextWindow));
    if (limit) entry.limit = limit;
    // Native V2 decoders ignore legacy attachment/modalities fields. Emit each generation's
    // actual capability shape rather than relying on migration of the other provider block.
    const capabilities = opencodeModelCapabilities(model.inputModalities);
    if (capabilities) Object.assign(entry, capabilities);
    if (typeof model.supportsTools === "boolean") entry.tool_call = model.supportsTools;
    v1Models[key] = entry;
    const defaultEffort = exportDefaultReasoningEffort(model, canonicalizeListedReasoningLevels);
    // V2 requires tools whenever capabilities exists. A partial object discards the entire
    // native block, losing explicit variants. Unknown tools use the legacy modality migration
    // rather than inventing a tools flag to make the native schema accept the declaration.
    const v2Capabilities: OpencodeV2ModelEntry["capabilities"] = typeof model.supportsTools === "boolean" ? {
      tools: model.supportsTools,
      ...(capabilities ? { input: [...capabilities.modalities.input], output: [...capabilities.modalities.output] } : {}),
    } : undefined;
    v2Models[key] = {
      name: entry.name,
      ...(entry.limit ? { limit: { ...entry.limit } } : {}),
      ...(v2Capabilities ? { capabilities: v2Capabilities } : {}),
      ...(usesChat ? { package: OPENCODE_CHAT_PACKAGE } : {}),
      ...(usesChat && interleaved ? { compatibility: { reasoningField: interleaved.field } } : {}),
      ...(defaultEffort !== undefined ? { settings: { reasoningEffort: defaultEffort } } : {}),
      variants: opencodeEffortVariants(model),
    };
  }
  const connection = opencodeProviderConnection(baseURL, config, keylessInference);
  const { headers, ...settings } = connection;
  return {
    v1: {
      npm: OPENCODE_RESPONSES_NPM,
      name: OPENCODE_PROVIDER_NAME,
      options: connection,
      models: v1Models,
    },
    v2: {
      package: OPENCODE_RESPONSES_PACKAGE,
      name: OPENCODE_PROVIDER_NAME,
      settings,
      ...(headers ? { headers } : {}),
      models: v2Models,
    },
  };
}

/** `opencodex` provider block for a resolved base URL (opencode V1 shape). */
function opencodeProviderBlock(
  baseURL: string,
  catalogModels: readonly OpencodeCatalogModel[],
  config: OcxConfig,
): OpencodeProviderBlock {
  return opencodeProviderBlocks(baseURL, catalogModels, config).v1;
}

/** `opencodex` provider block for a resolved base URL (opencode V2 shape, carries variants). */
export function opencodeV2ProviderBlock(
  baseURL: string,
  catalogModels: readonly OpencodeCatalogModel[],
  config: OcxConfig = OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG,
): OpencodeV2ProviderBlock {
  return opencodeProviderBlocks(baseURL, catalogModels, config).v2;
}

/** Build the `opencodex` provider block from proxy catalog rows keyed by each row's canonical `namespaced` selector. */
export function buildOpencodeProviderBlockFromCatalog(
  port: number,
  catalogModels: readonly OpencodeCatalogModel[],
  hostname?: string,
  config: OcxConfig = OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG,
): OpencodeProviderBlock {
  return opencodeProviderBlock(opencodeProxyBaseUrl(port, hostname), catalogModels, config);
}

/** OpenCode document: both provider generations plus `$schema`, and nothing else. */
export function buildOpencodeClientConfig(ctx: ExportContext): OpencodeGeneratedConfig {
  const config = ctx.config ?? OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG;
  // Codex Direct forwards each caller's own bearer, while opencode sends the proxy's admission key, so a
  // *bare* native row could only ever answer 401. Pi, DSH and the CLI's `ocx export` already drop those
  // rows in that mode; the managed integration is the same client surface and has to agree, or a managed
  // apply would list models that fail when selected.
  const models = normalizeExportModels(ctx.models).filter(model =>
    !(isBareNativeRow(model, config) && providerCodexAccountMode("openai", config.providers?.openai) === "direct"));
  const blocks = opencodeProviderBlocks(ctx.baseUrl, models, config, ctx);
  return {
    $schema: OPENCODE_CONFIG_SCHEMA,
    provider: { [OPENCODE_PROVIDER_ID]: blocks.v1 },
    providers: { [OPENCODE_PROVIDER_ID]: blocks.v2 },
  };
}

export const { summarize: summarizeOpencode, buildContribution: buildOpencodeContribution } =
  providerExport("opencode", buildOpencodeClientConfig);

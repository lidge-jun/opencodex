/** Route a native Responses model's hosted search through the explicitly selected sidecar. */
import type { AdapterRequest } from "../adapters/base";
import { projectHostedSearchHistory } from "../adapters/openai-responses/compaction-search-history";
import { formatErrorResponse } from "../bridge";
import type { AuxiliaryModelSend } from "../lib/request-execution-budget";
import { providerApiKeySelectionIsCurrent } from "../providers/api-key-selection";
import { routedProviderConfig } from "../providers/routed-config";
import { admissionScopeDenial } from "../server/admission-model-scope";
import type { DataPlaneAdmission } from "../server/auth-cors";
import { toolChoiceToolPredicate, type OcxConfig, type OcxParsedRequest, type OcxProviderConfig } from "../types";
import { requiresVisionPreprocessing } from "../vision";
import type { SidecarOutcome, SidecarSettings } from "./executor";
import { executeBridgeQueries } from "./passthrough-bridge";
import { runRoutedWebSearch } from "./routed-executor";
import { findRoutedWebSearchSidecar } from "./sidecar-providers";
import { buildWebSearchTool } from "./synthetic-tool";

export interface RoutedPassthroughSearch {
  providerName: string;
  provider: OcxProviderConfig;
  model: string;
  hostedTool: Record<string, unknown>;
  settings: SidecarSettings;
  maxSearches: number;
}

export class RoutedPassthroughSearchRefusal extends Error {
  constructor(readonly response: Response) { super("routed search bridge refused"); }
}

function refuse(status: number, message: string): never {
  throw new RoutedPassthroughSearchRefusal(formatErrorResponse(status, "invalid_request_error", message));
}

/** Mutate only the built upstream copy, keeping the client's original tool catalog intact. */
export function applyRoutedPassthroughSearch(
  request: AdapterRequest,
  config: OcxConfig,
  parsed: OcxParsedRequest,
  main: { providerName: string; provider: OcxProviderConfig; modelId: string },
  admission?: DataPlaneAdmission,
  nativeControl?: unknown,
): RoutedPassthroughSearch | undefined {
  const cfg = config.webSearchSidecar;
  if (cfg?.enabled === false || cfg?.useProviderSearch === true || cfg?.backend !== "routed" || !parsed._webSearch || parsed._compactionRequest) return undefined;
  if (!toolChoiceToolPredicate(parsed.options.toolChoice)(buildWebSearchTool())) return undefined;
  const selected = findRoutedWebSearchSidecar(config);
  if (!selected) refuse(400, "The selected web-search provider or model is unavailable.");
  const denied = admissionScopeDenial(config, admission, parsed.modelId, { providerName: selected.providerName, modelId: selected.model });
  if (denied) throw new RoutedPassthroughSearchRefusal(denied);
  // The selected model already performs the hosted search itself.
  if (selected.providerName === main.providerName && selected.model === main.modelId) return undefined;
  if (main.provider.authMode === "forward" || main.provider.authMode === "oauth") {
    refuse(400, "The selected search sidecar cannot override hosted search for this provider's authentication mode.");
  }
  if (parsed.stream !== true || nativeControl) refuse(400, "The selected web-search sidecar requires a streaming Responses request without native control.");
  let body: Record<string, unknown>;
  try { body = JSON.parse(request.body); } catch { refuse(400, "Cannot route web search from an invalid Responses request."); }
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.tools)) {
    refuse(400, "Cannot route web search without a readable tool catalog.");
  }
  const tools = body.tools as Array<Record<string, unknown>>;
  if (tools.some(tool => tool && tool.type === "function" && tool.name === "web_search")) {
    refuse(400, "Cannot route hosted web search alongside a client function named web_search.");
  }
  if (!tools.some(tool => tool && tool.type === "web_search")) {
    refuse(400, "Cannot locate the hosted web-search declaration in the upstream request.");
  }
  const synthetic = buildWebSearchTool();
  const replacement = { type: "function", name: synthetic.name, description: synthetic.description, parameters: synthetic.parameters, strict: false };
  const choice = body.tool_choice;
  if (choice && typeof choice === "object" && !Array.isArray(choice) && (choice as { type?: unknown }).type === "web_search") {
    body.tool_choice = { type: "function", name: synthetic.name };
  } else if (choice && typeof choice === "object" && !Array.isArray(choice)
    && (choice as { type?: unknown }).type === "allowed_tools" && Array.isArray((choice as { tools?: unknown }).tools)) {
    const allowed = choice as { tools: unknown[] };
    body.tool_choice = { ...choice, tools: allowed.tools.map(entry => entry && typeof entry === "object"
      && (entry as { type?: unknown }).type === "web_search" ? { type: "function", name: synthetic.name } : entry) };
  }
  body.tools = tools.map(tool => tool && tool.type === "web_search" ? replacement : tool);
  // Cells without a same-owner replay memo cannot be sent without their hosted tool.
  request.body = JSON.stringify(projectHostedSearchHistory(body));
  let provider: OcxProviderConfig;
  try { provider = routedProviderConfig(selected.providerName, selected.provider); }
  catch { refuse(400, "The selected web-search provider configuration is unavailable."); }
  return {
    providerName: selected.providerName,
    provider,
    model: selected.model,
    hostedTool: parsed._webSearch,
    settings: { model: selected.model, reasoning: cfg.reasoning ?? "low", timeoutMs: cfg.timeoutMs ?? 60_000,
      describeImages: requiresVisionPreprocessing(config, main.provider, main.modelId, main.providerName) },
    maxSearches: Number.isInteger(cfg.maxSearchesPerTurn) && cfg.maxSearchesPerTurn! >= 1 && cfg.maxSearchesPerTurn! <= 10
      ? cfg.maxSearchesPerTurn! : 3,
  };
}

/** Recheck selection and caller scope immediately before each physical search send. */
export function createRoutedPassthroughSearchExecutor(
  plan: RoutedPassthroughSearch,
  config: OcxConfig,
  admission?: DataPlaneAdmission,
  dispatchSidecarSend?: AuxiliaryModelSend,
): (queries: string[], signal?: AbortSignal) => Promise<SidecarOutcome> {
  const beforeDispatch = () => {
    const current = findRoutedWebSearchSidecar(config);
    if (config.webSearchSidecar?.enabled === false || config.webSearchSidecar?.useProviderSearch === true || config.webSearchSidecar?.backend !== "routed"
      || !current || current.providerName !== plan.providerName || current.model !== plan.model
      || admissionScopeDenial(config, admission, undefined, { providerName: plan.providerName, modelId: plan.model })
      || !providerApiKeySelectionIsCurrent(config, plan.providerName, plan.provider)) {
      throw new Error("selected search authority changed");
    }
  };
  return (queries, signal) => executeBridgeQueries(queries, (query, querySignal) => runRoutedWebSearch(
    query, plan.providerName, plan.provider, plan.settings, plan.hostedTool, querySignal, dispatchSidecarSend, beforeDispatch,
  ), signal);
}

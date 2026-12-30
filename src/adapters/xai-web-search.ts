import type { OcxProviderConfig } from "../types";
import { debugProviderDiagnostic } from "../lib/debug";
import { isXaiResponsesDestination } from "../providers/xai-transport";
import { isOpenCodeGoResponsesUrl } from "./opencode-go-additional-tools";
import { hasItemProvenance, isHistoricalItem } from "../responses/item-provenance";

const CODEX_WEB_SEARCH_TOOL = "web_search";
const CODEX_WEB_SEARCH_PREVIEW_TOOL = "web_search_preview";
const XAI_SEARCH_TOOL = "x_search";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCodexWebSearchToolType(value: unknown): boolean {
  return value === CODEX_WEB_SEARCH_TOOL || value === CODEX_WEB_SEARCH_PREVIEW_TOOL;
}

type ToolGroupRewrite = {
  tools: unknown[];
  changed: boolean;
};

/** Translate Codex-private hosted-search fields to xAI's public Responses schema. */
function normalizeToolGroup(tools: unknown[]): ToolGroupRewrite {
  const normalized: unknown[] = [];
  let changed = false;

  for (const tool of tools) {
    if (!isPlainObject(tool) || !isCodexWebSearchToolType(tool.type)) {
      normalized.push(tool);
      continue;
    }

    const hasExternalAccess = Object.hasOwn(tool, "external_web_access");
    if (hasExternalAccess && tool.external_web_access !== true) {
      // xAI has no cached/index-only equivalent. Fail closed instead of turning it into live search.
      changed = true;
      continue;
    }

    const searchContentTypes = Array.isArray(tool.search_content_types)
      ? tool.search_content_types
      : undefined;
    const enableImageSearch = searchContentTypes?.includes("image") === true;
    const next: Record<string, unknown> = { ...tool, type: CODEX_WEB_SEARCH_TOOL };
    // Only the two fields xAI actually refuses are removed.
    delete next.external_web_access;
    delete next.search_context_size;
    if (enableImageSearch && !Object.hasOwn(next, "enable_image_search")) {
      next.enable_image_search = true;
    }

    const toolChanged = Object.keys(next).length !== Object.keys(tool).length
      || Object.entries(next).some(([key, value]) => tool[key] !== value);
    changed ||= toolChanged;
    normalized.push(toolChanged ? next : tool);
  }

  return { tools: changed ? normalized : tools, changed };
}

function hasWebSearchTool(body: Record<string, unknown>): boolean {
  if (Array.isArray(body.tools) && body.tools.some(tool =>
    isPlainObject(tool) && isCodexWebSearchToolType(tool.type)
  )) return true;
  return Array.isArray(body.input) && body.input.some(item =>
    isPlainObject(item)
    && item.type === "additional_tools"
    && Array.isArray(item.tools)
    && item.tools.some(tool => isPlainObject(tool) && isCodexWebSearchToolType(tool.type))
  );
}

function hasAnyDeclaredTool(body: Record<string, unknown>): boolean {
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  return Array.isArray(body.input) && body.input.some(item =>
    isPlainObject(item)
    && item.type === "additional_tools"
    && Array.isArray(item.tools)
    && item.tools.length > 0
  );
}

/** Remove selectors that would still force a cached-only tool omitted above. */
function normalizeToolChoice(body: Record<string, unknown>): Record<string, unknown> {
  const choice = body.tool_choice;
  if (choice === undefined) return body;
  const hasSearch = hasWebSearchTool(body);

  if (isPlainObject(choice) && isCodexWebSearchToolType(choice.type)) {
    if (!hasSearch) return { ...body, tool_choice: "none" };
    return choice.type === CODEX_WEB_SEARCH_TOOL
      ? body
      : { ...body, tool_choice: { ...choice, type: CODEX_WEB_SEARCH_TOOL } };
  }
  if (isPlainObject(choice) && choice.type === "allowed_tools" && Array.isArray(choice.tools)) {
    let changed = false;
    const tools: unknown[] = [];
    for (const tool of choice.tools) {
      if (!isPlainObject(tool) || !isCodexWebSearchToolType(tool.type)) {
        tools.push(tool);
        continue;
      }
      if (!hasSearch) {
        changed = true;
        continue;
      }
      if (tool.type === CODEX_WEB_SEARCH_PREVIEW_TOOL) {
        tools.push({ ...tool, type: CODEX_WEB_SEARCH_TOOL });
        changed = true;
      } else {
        tools.push(tool);
      }
    }
    if (!changed) return body;
    return {
      ...body,
      tool_choice: tools.length > 0 ? { ...choice, tools } : "none",
    };
  }
  if (choice === "required" && !hasAnyDeclaredTool(body)) {
    return { ...body, tool_choice: "none" };
  }
  return body;
}

function currentInputStart(inputLength: number, replayPrefixLength: number | undefined): number {
  if (typeof replayPrefixLength !== "number" || !Number.isFinite(replayPrefixLength)) return 0;
  return Math.min(inputLength, Math.max(0, Math.trunc(replayPrefixLength)));
}

function hasToolType(tools: unknown, type: string): boolean {
  return Array.isArray(tools) && tools.some(tool => isPlainObject(tool) && tool.type === type);
}

/** OpenCode Go serves Grok on its Responses endpoint by relaying to xAI, and relays xAI's schema verbatim. */
function isOpenCodeGoGrokResponses(modelId: unknown, responseUrl: string | undefined): boolean {
  return typeof modelId === "string"
    && modelId.trim().toLowerCase().startsWith("grok-")
    && typeof responseUrl === "string"
    && isOpenCodeGoResponsesUrl(responseUrl);
}

/**
 * Make Codex's hosted web-search declaration acceptable to xAI Responses without changing other
 * providers or mutating the caller-owned request body.
 */
export function normalizeXaiResponsesWebSearch(
  body: unknown,
  provider: Pick<OcxProviderConfig, "baseUrl">,
  target?: { modelId?: unknown; responseUrl?: string },
): unknown {
  if (!isPlainObject(body)) return body;
  const xaiDestination = isXaiResponsesDestination(provider);
  if (!xaiDestination && !isOpenCodeGoGrokResponses(target?.modelId, target?.responseUrl)) return body;
  // On Go, a wrapper emptied here stays in place: Go promotion (opencode-go-additional-tools.ts)
  // removes every wrapper before the wire. Retain positions for callers with untagged input;
  // transformed adapter input carries per-item historical/live provenance instead.
  const keepEmptiedWrappers = !xaiDestination;

  let next: Record<string, unknown> = body;
  if (Array.isArray(body.tools)) {
    const rewritten = normalizeToolGroup(body.tools);
    if (rewritten.changed) {
      next = { ...next };
      if (rewritten.tools.length > 0) next.tools = rewritten.tools;
      else delete next.tools;
    }
  }

  if (Array.isArray(next.input)) {
    let inputChanged = false;
    const input: unknown[] = [];
    for (const item of next.input) {
      if (!isPlainObject(item) || item.type !== "additional_tools" || !Array.isArray(item.tools)) {
        input.push(item);
        continue;
      }
      const rewritten = normalizeToolGroup(item.tools);
      if (!rewritten.changed) {
        input.push(item);
        continue;
      }
      inputChanged = true;
      if (rewritten.tools.length > 0 || keepEmptiedWrappers) input.push({ ...item, tools: rewritten.tools });
    }
    if (inputChanged) next = { ...next, input };
  }

  const normalized = normalizeToolChoice(next);
  const choice = normalized.tool_choice;
  if ((choice === "auto" || choice === "none") && !hasAnyDeclaredTool(normalized)) {
    debugProviderDiagnostic("xai", "tool-choice-omitted", { choice });
    const { tool_choice: _toolChoice, ...rest } = normalized;
    // `auto` selects from the catalog, so a catalog with nothing in it makes it meaningless and the
    // omission says nothing the request did not already say.
    return choice === "none" && !Array.isArray(rest.tools) ? { ...rest, tools: [] } : rest;
  }
  return normalized;
}

function isLiveWebSearchTool(tool: unknown): boolean {
  return isPlainObject(tool)
    && tool.type === CODEX_WEB_SEARCH_TOOL
    && (!Object.hasOwn(tool, "external_web_access") || tool.external_web_access === true);
}

/** Add xAI's hosted X search declaration without changing web-search normalization or selectors. */
export function injectXaiResponsesXSearch(
  body: unknown,
  provider: Pick<OcxProviderConfig, "baseUrl" | "xaiResponsesXSearch">,
  replayPrefixLength?: number,
): unknown {
  if (
    !isPlainObject(body)
    || !isXaiResponsesDestination(provider)
    || provider.xaiResponsesXSearch !== true
  ) return body;

  const input = Array.isArray(body.input) ? body.input : undefined;
  const inputStart = input ? currentInputStart(input.length, replayPrefixLength) : 0;
  const currentInput = input?.some(hasItemProvenance)
    ? input.filter(item => !isHistoricalItem(item))
    : input?.slice(inputStart) ?? [];
  const currentXSearchDeclared = hasToolType(body.tools, XAI_SEARCH_TOOL)
    || currentInput.some(item =>
      isPlainObject(item)
      && item.type === "additional_tools"
      && hasToolType(item.tools, XAI_SEARCH_TOOL)
    );
  if (currentXSearchDeclared) return body;

  const liveWebSearchSurvives = Array.isArray(body.tools) && body.tools.some(isLiveWebSearchTool)
    || currentInput.some(item =>
      isPlainObject(item)
      && item.type === "additional_tools"
      && Array.isArray(item.tools)
      && item.tools.some(isLiveWebSearchTool)
    );
  if (!liveWebSearchSurvives) return body;

  // Declaration does not grant selection when `tool_choice` names a specific tool or carries an
  // `allowed_tools` set that excludes x_search, so leave that selector byte-shape untouched.
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return { ...body, tools: [...tools, { type: XAI_SEARCH_TOOL }] };
}

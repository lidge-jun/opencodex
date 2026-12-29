/** Cursor Connect tool catalog admission and eviction within count/byte budgets. */
import { isAllowedToolChoice, type OcxTool, type OcxToolChoice } from "../../types";
import {
  cursorMcpToolEncodedSize,
  cursorMcpToolsEncodedSize,
  cursorStructuredEditTools,
  cursorToolAllowedByChoice,
  cursorToolChoiceAliases,
  cursorToolWireName,
  isBareCodexShellBridgeTool,
  isCursorExecutionPathTool,
  isCursorStructuredEditToolName,
  isCursorWaitTool,
} from "./tool-definitions";

/** Probe-verified Cursor Connect boundaries, with byte headroom for the enclosing field. */
export const CURSOR_TOOL_COUNT_LIMIT = 330;
export const CURSOR_TOOL_BYTES_LIMIT = 120_000;

export interface CursorToolBudgetResult {
  tools: OcxTool[];
  omitted: OcxTool[];
}

function explicitlySelectedNames(choice: OcxToolChoice | undefined): Set<string> {
  if (!choice || choice === "auto" || choice === "none" || choice === "required") return new Set();
  return new Set("name" in choice ? [choice.name] : isAllowedToolChoice(choice) ? choice.allowedTools : []);
}

function toolPriority(tool: OcxTool, selectedNames: ReadonlySet<string>): number {
  if (isCursorExecutionPathTool(tool) || isBareCodexShellBridgeTool(tool)) return 0;
  if (isCursorWaitTool(tool)) return 1;
  if (!tool.namespace && (tool.name === "apply_patch" || isCursorStructuredEditToolName(tool.name))) return 2;
  if (cursorToolChoiceAliases(tool).some(name => selectedNames.has(name))) return 3;
  if (tool.loadedFromToolSearch) return 4;
  if (!tool.namespace) return 5;
  return 6;
}

function isPinnedCursorTool(tool: OcxTool, selectedNames: ReadonlySet<string>): boolean {
  return toolPriority(tool, selectedNames) <= 3;
}

/** Select one catalog used by both Cursor protobuf registration and call recognition. */
export function applyCursorToolBudget(
  tools: readonly OcxTool[] | undefined,
  toolChoice: OcxToolChoice | undefined,
): CursorToolBudgetResult {
  const catalog = tools ?? [];
  const baseEligible = catalog.filter(tool => cursorToolAllowedByChoice(tool, toolChoice, catalog));
  const synthetic = cursorStructuredEditTools(catalog, toolChoice);
  const eligible = [...baseEligible, ...synthetic];
  if (
    eligible.length <= CURSOR_TOOL_COUNT_LIMIT
    && cursorMcpToolsEncodedSize(eligible, toolChoice) <= CURSOR_TOOL_BYTES_LIMIT
  ) {
    return { tools: [...eligible], omitted: [] };
  }

  const selectedNames = explicitlySelectedNames(toolChoice);
  const candidates = eligible
    .map((tool, index) => ({ tool, index, priority: toolPriority(tool, selectedNames) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index);
  const kept: OcxTool[] = [];
  const keptSet = new Set<OcxTool>();
  let keptBytes = 0;

  const tryKeep = (tool: OcxTool): boolean => {
    if (keptSet.has(tool) || kept.length >= CURSOR_TOOL_COUNT_LIMIT) return keptSet.has(tool);
    const candidateBytes = cursorMcpToolEncodedSize(tool, toolChoice, eligible);
    if (keptBytes + candidateBytes > CURSOR_TOOL_BYTES_LIMIT) return false;
    kept.push(tool);
    keptSet.add(tool);
    keptBytes += candidateBytes;
    return true;
  };

  for (const candidate of candidates) {
    if (isPinnedCursorTool(candidate.tool, selectedNames)) tryKeep(candidate.tool);
  }
  for (const candidate of candidates) tryKeep(candidate.tool);

  const evictNonExecutionPath = (needBytes: number): void => {
    for (let i = kept.length - 1; i >= 0; i--) {
      const occupant = kept[i];
      if (!occupant || isCursorExecutionPathTool(occupant)) continue;
      kept.splice(i, 1);
      keptSet.delete(occupant);
      keptBytes -= cursorMcpToolEncodedSize(occupant, toolChoice, eligible);
      if (kept.length < CURSOR_TOOL_COUNT_LIMIT && keptBytes + needBytes <= CURSOR_TOOL_BYTES_LIMIT) return;
    }
  };

  for (const tool of eligible) {
    if (!isCursorExecutionPathTool(tool) || keptSet.has(tool)) continue;
    const need = cursorMcpToolEncodedSize(tool, toolChoice, eligible);
    if (need > CURSOR_TOOL_BYTES_LIMIT) continue;
    evictNonExecutionPath(need);
    tryKeep(tool);
    if (keptSet.has(tool)) break;
  }

  const eligibleHasExecutionPath = eligible.some(isCursorExecutionPathTool);
  const keptHasExecutionPath = eligible.some(tool => keptSet.has(tool) && isCursorExecutionPathTool(tool));
  if (eligibleHasExecutionPath && !keptHasExecutionPath) {
    for (const tool of eligible) {
      if (!isCursorWaitTool(tool) || !keptSet.has(tool)) continue;
      keptSet.delete(tool);
      const index = kept.indexOf(tool);
      if (index >= 0) kept.splice(index, 1);
      keptBytes -= cursorMcpToolEncodedSize(tool, toolChoice, eligible);
    }
  }

  return {
    tools: eligible.filter(tool => keptSet.has(tool)),
    omitted: baseEligible.filter(tool => !keptSet.has(tool)),
  };
}

export function catalogLimitNote(kept: readonly OcxTool[], omitted: readonly OcxTool[]): string | undefined {
  if (omitted.length === 0) return undefined;
  const recoverable = kept.some(tool => tool.toolSearch || cursorToolWireName(tool, kept) === "tool_search");
  const names = omitted.slice(0, 12).map(tool => cursorToolWireName(tool, kept));
  const remainder = omitted.length - names.length;
  const omittedSummary = `${names.join(", ")}${remainder > 0 ? `, and ${remainder} more` : ""}`;
  return recoverable
    ? `[opencodex] Cursor's transport limit allows ${kept.length} of ${kept.length + omitted.length} client tools this turn. Omitted: ${omittedSummary}. Use tool_search for a needed omitted tool; tools returned by tool_search are prioritized on the next turn.`
    : `[opencodex] Cursor's transport limit allows ${kept.length} of ${kept.length + omitted.length} client tools this turn. Omitted and unavailable this turn: ${omittedSummary}.`;
}

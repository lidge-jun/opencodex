/** Root-envelope pruning, truncation, and clipped-invocation restoration for Cursor replay. */
import {
  namespacedToolName,
  type OcxAssistantContentPart,
  type OcxMessage,
} from "../../types";
import { decodeCursorCallId } from "./call-id";
import {
  CURSOR_EXTERNAL_ROOT_BLOB_LIMIT,
  CURSOR_EXTERNAL_ROOT_BYTE_LIMIT,
  boundedUtf8ByteLength,
  callBefore,
  serializeToolCallArguments,
  serializedToolCallArgumentsText,
} from "./protobuf-tool-replay";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type RootBlobCandidate = {
  data: Uint8Array;
  byteLength: number;
  /** The exact JSON handed to storeCursorBlob(). */
  serialized: string;
  role: "system" | "user" | "assistant" | "toolResult";
  messageIndex?: number;
  /** Original JSON text payload used when an active tool result must be truncated to fit. */
  text?: string;
  /** Wire role for tool evidence on a corrective replay; logical pruning role stays toolResult. */
  toolResultRole?: "user";
  /** True when truncation stripped all of the tool result's own output. */
  outputElided?: true;
};

export function rootBlobCandidate(
  value: unknown,
  role: RootBlobCandidate["role"],
  opts?: { messageIndex?: number; text?: string; toolResultRole?: "user" },
): RootBlobCandidate {
  const serialized = JSON.stringify(value);
  const data = encoder.encode(serialized);
  return {
    data,
    byteLength: data.byteLength,
    serialized,
    role,
    ...(opts?.messageIndex !== undefined ? { messageIndex: opts.messageIndex } : {}),
    ...(opts?.text !== undefined ? { text: opts.text } : {}),
    ...(opts?.toolResultRole ? { toolResultRole: opts.toolResultRole } : {}),
  };
}

export function toolResultRootPayload(
  text: string,
  role: "assistant" | "user" = "assistant",
): { role: "assistant" | "user"; content: [{ type: "text"; text: string }] } {
  return { role, content: [{ type: "text", text }] };
}

function sumBytes(entries: readonly RootBlobCandidate[]): number {
  return entries.reduce((sum, entry) => sum + entry.byteLength, 0);
}

export function truncateToolResultBlob(entry: RootBlobCandidate, maxBytes: number): RootBlobCandidate | null {
  if (entry.byteLength <= maxBytes) return entry;
  if (entry.role !== "toolResult" || entry.text === undefined) return null;
  const marker = "\n…[truncated for Cursor external replay budget]";
  const encoded = encoder.encode(entry.text);
  let keepBytes = Math.min(encoded.byteLength, Math.max(0, maxBytes - encoder.encode(marker).byteLength - 96));
  for (let attempt = 0; attempt < 8; attempt++) {
    let end = keepBytes;
    while (end > 0 && end < encoded.byteLength && (encoded[end]! & 0xc0) === 0x80) end -= 1;
    const truncated = `${decoder.decode(encoded.subarray(0, end))}${marker}`;
    const result = rootBlobCandidate(
      toolResultRootPayload(truncated, entry.toolResultRole),
      "toolResult",
      { messageIndex: entry.messageIndex, text: truncated, toolResultRole: entry.toolResultRole },
    );
    if (result.byteLength <= maxBytes) {
      const outputStart = truncated.indexOf("\noutput:\n");
      const keptOutput = outputStart >= 0 && truncated.length > outputStart + "\noutput:\n".length + marker.length;
      return keptOutput ? result : { ...result, outputElided: true };
    }
    if (end === 0) break;
    keepBytes = Math.max(0, end - (result.byteLength - maxBytes) - 16);
  }
  const markerOnly = rootBlobCandidate(
    toolResultRootPayload(marker.trimStart(), entry.toolResultRole),
    "toolResult",
    { messageIndex: entry.messageIndex, text: marker.trimStart(), toolResultRole: entry.toolResultRole },
  );
  return markerOnly.byteLength <= maxBytes ? { ...markerOnly, outputElided: true } : null;
}

function pruneActiveToolResults(
  rawActive: readonly RootBlobCandidate[],
  historyLimit: number,
  historyBudget: number,
): { active: RootBlobCandidate[]; activeBytes: number } {
  const active = rawActive
    .map(entry => truncateToolResultBlob(entry, historyBudget))
    .filter((entry): entry is RootBlobCandidate => entry !== null);
  let activeBytes = sumBytes(active);

  // Shrink every active result toward an equal share before dropping any of them.
  if (active.length > 1 && activeBytes > historyBudget) {
    const share = Math.floor(historyBudget / active.length);
    for (let i = 0; i < active.length; i++) {
      const entry = active[i];
      if (!entry || entry.byteLength <= share) continue;
      const shrunk = truncateToolResultBlob(entry, share);
      if (shrunk) active[i] = shrunk;
    }
    activeBytes = sumBytes(active);
  }
  while (active.length > 1 && activeBytes > historyBudget) {
    activeBytes -= active.shift()?.byteLength ?? 0;
  }
  if (active.length === 1 && active[0] && activeBytes > historyBudget) {
    const truncated = truncateToolResultBlob(active[0], historyBudget);
    if (truncated) {
      active[0] = truncated;
      activeBytes = truncated.byteLength;
    } else {
      active.length = 0;
      activeBytes = 0;
    }
  }
  while (active.length > 1 && active.length > historyLimit) {
    activeBytes -= active.shift()?.byteLength ?? 0;
  }
  return { active, activeBytes };
}

function selectPriorCompleteTurns(
  prior: readonly RootBlobCandidate[],
  activeCount: number,
  activeBytes: number,
  historyLimit: number,
  historyBudget: number,
  suffixContinuesCoveredTurn: boolean,
): RootBlobCandidate[] {
  const keptPrior: RootBlobCandidate[] = [];
  let priorBytes = 0;
  let i = prior.length - 1;
  while (i >= 0 && keptPrior.length + activeCount < historyLimit) {
    let turnStart = i;
    if (!suffixContinuesCoveredTurn) {
      while (turnStart > 0 && prior[turnStart]?.role !== "user") turnStart -= 1;
    }
    const turn = prior.slice(turnStart, i + 1);
    const turnBytes = sumBytes(turn);
    if (
      keptPrior.length + activeCount + turn.length > historyLimit
      || priorBytes + activeBytes + turnBytes > historyBudget
    ) {
      break;
    }
    keptPrior.unshift(...turn);
    priorBytes += turnBytes;
    i = turnStart - 1;
  }
  return keptPrior;
}

function recoverInitiatorUserRoot(
  history: readonly RootBlobCandidate[],
  activeStart: number,
  historyEntries: RootBlobCandidate[],
  historyLimit: number,
  historyBudget: number,
): void {
  if (historyEntries.length === 0 || historyEntries[0]?.role !== "toolResult" || activeStart <= 0) return;
  let initiatorIndex = activeStart - 1;
  while (initiatorIndex >= 0 && history[initiatorIndex]?.role !== "user") initiatorIndex -= 1;
  const initiator = initiatorIndex >= 0 ? history[initiatorIndex] : undefined;
  if (!initiator) return;

  const withInitiator = [initiator, ...historyEntries];
  if (withInitiator.length <= historyLimit && sumBytes(withInitiator) <= historyBudget) {
    historyEntries.splice(0, historyEntries.length, ...withInitiator);
    return;
  }
  const kept = [...historyEntries];
  while (kept.length > 1 && kept.length + 1 > historyLimit) kept.shift();
  let keptBytes = sumBytes(kept);
  while (kept.length > 1 && initiator.byteLength + keptBytes > historyBudget) {
    keptBytes -= kept.shift()?.byteLength ?? 0;
  }
  if (kept.length === 1 && kept[0] && initiator.byteLength + keptBytes > historyBudget) {
    const room = historyBudget - initiator.byteLength;
    const shrunk = room > 0 ? truncateToolResultBlob(kept[0], room) : null;
    if (shrunk) {
      kept[0] = shrunk;
      keptBytes = shrunk.byteLength;
    }
  }
  if (kept.length + 1 <= historyLimit && initiator.byteLength + keptBytes <= historyBudget) {
    historyEntries.splice(0, historyEntries.length, initiator, ...kept);
  }
}

export function pruneExternalHistoryRoots(input: {
  entries: readonly RootBlobCandidate[];
  systemEntryCount: number;
  messageCount: number;
  knownCallsOffset: number;
  carriedRoots: { count: number; byteLength: number };
}): {
  selected: RootBlobCandidate[];
  historyMessageStart: number;
  activeMessageIndexes: number[];
} {
  const suffixContinuesCoveredTurn = input.knownCallsOffset > 0;
  const systemEntries = input.entries.slice(0, input.systemEntryCount);
  const history = input.entries.slice(input.systemEntryCount);
  const systemBytes = sumBytes(systemEntries);
  const chargeableSystemCount = suffixContinuesCoveredTurn ? 0 : input.systemEntryCount;
  const historyLimit = Math.max(0, CURSOR_EXTERNAL_ROOT_BLOB_LIMIT - chargeableSystemCount - input.carriedRoots.count);
  const historyBudget = Math.max(0, CURSOR_EXTERNAL_ROOT_BYTE_LIMIT - systemBytes - input.carriedRoots.byteLength);

  let activeEnd = history.length;
  while (activeEnd > 0 && history[activeEnd - 1]?.messageIndex === undefined) activeEnd -= 1;
  let activeStart = activeEnd;
  while (activeStart > 0 && history[activeStart - 1]?.role === "toolResult") activeStart -= 1;

  const syntheticEntries = history.slice(activeEnd);
  const syntheticBytesRaw = sumBytes(syntheticEntries);
  const syntheticAffordable = historyBudget - syntheticBytesRaw >= 0
    && historyLimit - syntheticEntries.length >= 1;
  const historyLimitForReal = Math.max(0, historyLimit - (syntheticAffordable ? syntheticEntries.length : 0));
  const historyBudgetForReal = Math.max(0, historyBudget - (syntheticAffordable ? syntheticBytesRaw : 0));

  const rawActive = history.slice(activeStart, activeEnd);
  const activeMessageIndexes = rawActive
    .map(entry => entry.messageIndex)
    .filter((index): index is number => index !== undefined);
  const { active, activeBytes } = pruneActiveToolResults(rawActive, historyLimitForReal, historyBudgetForReal);
  const keptPrior = selectPriorCompleteTurns(
    history.slice(0, activeStart),
    active.length,
    activeBytes,
    historyLimitForReal,
    historyBudgetForReal,
    suffixContinuesCoveredTurn,
  );

  const historyEntries = [...keptPrior, ...active];
  if (!suffixContinuesCoveredTurn) {
    while (historyEntries[0]?.role === "assistant" || historyEntries[0]?.role === "toolResult") {
      if (historyEntries.length <= active.length) break;
      historyEntries.shift();
    }
  }
  recoverInitiatorUserRoot(history, activeStart, historyEntries, historyLimitForReal, historyBudgetForReal);

  const trailingSynthetic = syntheticAffordable ? syntheticEntries : [];
  const selected = [...systemEntries, ...historyEntries, ...trailingSynthetic];
  const firstKept = historyEntries.find(entry => entry.messageIndex !== undefined);
  return {
    selected,
    historyMessageStart: firstKept?.messageIndex ?? input.messageCount,
    activeMessageIndexes,
  };
}

/** Refund unused envelope bytes to invocation arguments the per-call cap clipped. */
export function restoreClippedInvocationArguments(
  selected: RootBlobCandidate[],
  messages: readonly OcxMessage[],
  replayedCalls: Map<string, Extract<OcxAssistantContentPart, { type: "toolCall" }>>,
  knownCallsOffset: number,
  carriedBytes: number,
): RootBlobCandidate[] {
  let spare = CURSOR_EXTERNAL_ROOT_BYTE_LIMIT - carriedBytes - sumBytes(selected);
  if (spare <= 0) return selected;
  const restored = [...selected];
  for (let i = restored.length - 1; i >= 0 && spare > 0; i--) {
    const entry = restored[i];
    if (!entry || entry.role !== "toolResult" || entry.outputElided === true) continue;
    if (entry.text === undefined || entry.messageIndex === undefined) continue;
    const message = messages[entry.messageIndex];
    if (message?.role !== "toolResult") continue;
    const call = callBefore(replayedCalls, decodeCursorCallId(message.toolCallId), knownCallsOffset + entry.messageIndex);
    if (!call) continue;
    const full = serializeToolCallArguments(call.arguments);
    if (full === undefined) continue;
    const clipped = serializedToolCallArgumentsText(full);
    if (clipped === full) continue;
    const clippedBytes = encoder.encode(clipped).byteLength;
    if (boundedUtf8ByteLength(full, clippedBytes + spare) === undefined) continue;
    const name = namespacedToolName(call.namespace, call.name);
    const clippedLine = `\ninvoked: ${name} with ${clipped}`;
    if (!entry.text.includes(clippedLine)) continue;
    const widened = entry.text.replace(clippedLine, () => `\ninvoked: ${name} with ${full}`);
    const candidate = rootBlobCandidate(
      toolResultRootPayload(widened, entry.toolResultRole),
      "toolResult",
      { messageIndex: entry.messageIndex, text: widened, toolResultRole: entry.toolResultRole },
    );
    const cost = candidate.byteLength - entry.byteLength;
    if (cost <= 0 || cost > spare) continue;
    restored[i] = candidate;
    spare -= cost;
  }
  return restored;
}

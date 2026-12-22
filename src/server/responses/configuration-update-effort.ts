/**
 * Mid-thread `configuration_update` reasoning-effort extraction and bounded continuation
 * inheritance (issue #9578; parity with CLIProxyAPI commit f545229).
 *
 * Pure leaf module: no runtime imports from providers, Lab, routing, or request logging, so
 * both transport/adapter layers and core passthrough owners can share it without cycles or
 * boundary violations.
 */
import type { AdapterRequest } from "../../adapters/base";
import {
  connectionReplayScopeForThread,
  connectionReplayScopeLive,
  type ConnectionReplayScope,
} from "../../responses/state/connection-scope";
import type { DataPlaneAdmission } from "../auth-cors";

const DECLARED_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "disabled",
  "persistent",
]);

const MAX_RESPONSE_ID_BYTES = 4096;
const MAX_SCOPED_ENTRIES = 512;
const MAX_CONNECTION_ENTRIES = 64;
const ENTRY_TTL_MS = 30 * 60_000;

interface StoredEffortEntry {
  effort: string;
  updatedAt: number;
}

export interface ConfigurationUpdateEffortScope {
  providerName: string;
  callerPrincipal?: string;
  replayOwnerKey?: string | null;
  connectionScope?: object;
  isConnectionLive?: () => boolean;
  clientThreadId?: string;
}

type EffortLogTarget = {
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  activeAttempt?: {
    effectiveEffort?: string;
    reasoningWireField?: string;
    reasoningWireValue?: string | number | boolean;
  };
};

const scopedUpdates = new Map<string, StoredEffortEntry>();
const connectionUpdates = new WeakMap<object, Map<string, StoredEffortEntry>>();
const logEffortScopes = new WeakMap<object, ConfigurationUpdateEffortScope>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validResponseId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_RESPONSE_ID_BYTES) return undefined;
  return trimmed;
}

/** Validate and normalize a reasoning effort from `configuration_update` against the closed ladder. */
export function normalizeConfigurationUpdateEffort(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return DECLARED_REASONING_EFFORTS.has(normalized) ? normalized : undefined;
}

/**
 * Scan forwarded Responses `input` in order and return the last valid `configuration_update`
 * reasoning effort. Format-only or malformed updates never clear an earlier valid effort.
 */
export function extractLatestConfigurationUpdateEffort(body: unknown): string | undefined {
  if (!isPlainRecord(body) || !Array.isArray(body.input)) return undefined;
  let latest: string | undefined;
  for (const item of body.input) {
    if (!isPlainRecord(item) || item.type !== "configuration_update") continue;
    if (!isPlainRecord(item.reasoning)) continue;
    const effort = normalizeConfigurationUpdateEffort(item.reasoning.effort);
    if (effort) latest = effort;
  }
  return latest;
}

/** Build the closed-set `AdapterRequest["reasoningLog"]` payload for a `configuration_update` effort. */
export function configurationUpdateReasoningLog(effort: string): NonNullable<AdapterRequest["reasoningLog"]> {
  return {
    effectiveEffort: effort,
    wireField: "configuration_update",
    wireValue: effort,
  };
}

function normalizedNonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Build a collision-proof, fail-closed cache key for non-connection-scoped callers.
 * Returns `undefined` when ownership failed closed (`replayOwnerKey === null`) or when no
 * trusted caller principal, replay owner key, or thread identity exists (anonymous thread-less
 * callers never share a global empty bucket).
 */
function scopedEntryKey(scope: ConfigurationUpdateEffortScope, responseId: string): string | undefined {
  if (scope.replayOwnerKey === null) return undefined;
  const caller = normalizedNonEmpty(scope.callerPrincipal);
  const owner = normalizedNonEmpty(scope.replayOwnerKey);
  const thread = normalizedNonEmpty(scope.clientThreadId);
  if (!caller && !owner && !thread) return undefined;
  return JSON.stringify([scope.providerName, caller ?? "", owner ?? "", thread ?? "", responseId]);
}

function connectionEntryKey(scope: ConfigurationUpdateEffortScope, responseId: string): string {
  return JSON.stringify([scope.providerName, responseId]);
}

function pruneMap(map: Map<string, StoredEffortEntry>, now: number): void {
  for (const [key, entry] of map) {
    if (now - entry.updatedAt > ENTRY_TTL_MS) map.delete(key);
  }
}

function readFromMap(map: Map<string, StoredEffortEntry>, key: string, now: number): string | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (now - entry.updatedAt > ENTRY_TTL_MS) {
    map.delete(key);
    return undefined;
  }
  // Refresh LRU recency so frequently revisited branches survive eviction.
  map.delete(key);
  map.set(key, entry);
  return entry.effort;
}

function writeToMap(map: Map<string, StoredEffortEntry>, key: string, effort: string, cap: number, now: number): void {
  map.delete(key);
  if (map.size >= cap) pruneMap(map, now);
  while (map.size >= cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, { effort, updatedAt: now });
}

/**
 * Derive an owner-isolated continuation effort scope independent of `strictReplay`:
 * - Authenticated callers always include their admitted principal (`_admissionPrincipalId` or
 *   `admission` identity) so distinct callers never share a bucket even under default config.
 * - Keyless loopback WebSockets bind to their live `ConnectionReplayScope`.
 * - Explicit `replayOwnerKey: null` without a live connection scope, or unauthenticated callers
 *   with no thread/conversation identity, fail closed (`undefined`).
 */
export function buildPassthroughConfigurationUpdateEffortScope(args: {
  openAiOperated: boolean;
  providerName: string;
  admissionPrincipalId?: string;
  admission?: DataPlaneAdmission;
  inboundTransport?: "http" | "websocket";
  replayScope?: ConnectionReplayScope;
  stateOptions: { replayOwnerKey?: string | null; connectionScope?: ConnectionReplayScope; clientThreadId?: string };
  ownThreadId?: string;
  conversationId?: string;
}): ConfigurationUpdateEffortScope | undefined {
  if (!args.openAiOperated) return undefined;
  const callerPrincipal = normalizedNonEmpty(args.admissionPrincipalId)
    ?? (args.admission?.kind === "configured"
      ? normalizedNonEmpty(args.admission.contextPrincipalId)
        ?? (normalizedNonEmpty(args.admission.keyId) ? `configured:${args.admission.keyId.trim()}` : undefined)
      : args.admission?.kind === "environment" ? "environment" : undefined);
  const rawConnScope = args.stateOptions.connectionScope
    ?? (!callerPrincipal && args.inboundTransport === "websocket" && args.admission?.kind === "loopback"
      ? connectionReplayScopeForThread(args.replayScope, args.ownThreadId)
      : undefined);
  const connectionScope = rawConnScope && connectionReplayScopeLive(rawConnScope) ? rawConnScope : undefined;
  if (connectionScope) {
    return {
      providerName: args.providerName,
      connectionScope,
      isConnectionLive: () => connectionReplayScopeLive(connectionScope),
    };
  }
  if (args.stateOptions.replayOwnerKey === null) return undefined;
  const clientThreadId = normalizedNonEmpty(args.stateOptions.clientThreadId)
    ?? normalizedNonEmpty(args.ownThreadId)
    ?? normalizedNonEmpty(args.conversationId);
  if (!callerPrincipal && !normalizedNonEmpty(args.stateOptions.replayOwnerKey) && !clientThreadId) {
    return undefined;
  }
  return {
    providerName: args.providerName,
    ...(callerPrincipal ? { callerPrincipal } : {}),
    ...(args.stateOptions.replayOwnerKey !== undefined ? { replayOwnerKey: args.stateOptions.replayOwnerKey } : {}),
    ...(clientThreadId ? { clientThreadId } : {}),
  };
}

/** Look up an explicitly updated or inherited effort remembered for `previousResponseId` in `scope`. */
export function lookupConfigurationUpdateEffort(
  scope: ConfigurationUpdateEffortScope,
  previousResponseId: unknown,
  now = Date.now(),
): string | undefined {
  const id = validResponseId(previousResponseId);
  if (!id) return undefined;
  if (scope.connectionScope) {
    if (scope.isConnectionLive?.() === false) return undefined;
    const map = connectionUpdates.get(scope.connectionScope);
    return map ? readFromMap(map, connectionEntryKey(scope, id), now) : undefined;
  }
  const key = scopedEntryKey(scope, id);
  return key ? readFromMap(scopedUpdates, key, now) : undefined;
}

/**
 * Remember an explicit or inherited `configuration_update` effort for a terminal response ID.
 * Never call with a plain top-level baseline effort: absent updates stay absent so branches back
 * to a baseline-only parent keep their own new baseline.
 */
export function rememberConfigurationUpdateEffort(
  scope: ConfigurationUpdateEffortScope,
  responseId: unknown,
  effort: unknown,
  now = Date.now(),
): void {
  const id = validResponseId(responseId);
  const normalized = normalizeConfigurationUpdateEffort(effort);
  if (!id || !normalized) return;
  if (scope.connectionScope) {
    if (scope.isConnectionLive?.() === false) return;
    let map = connectionUpdates.get(scope.connectionScope);
    if (!map) {
      map = new Map<string, StoredEffortEntry>();
      connectionUpdates.set(scope.connectionScope, map);
    }
    writeToMap(map, connectionEntryKey(scope, id), normalized, MAX_CONNECTION_ENTRIES, now);
    return;
  }
  const key = scopedEntryKey(scope, id);
  if (!key) return;
  writeToMap(scopedUpdates, key, normalized, MAX_SCOPED_ENTRIES, now);
}

/** Associate a request-log context with its OpenAI-operated effort continuation scope (WeakMap-owned). */
export function bindConfigurationUpdateEffortScope(
  logCtx: object,
  scope: ConfigurationUpdateEffortScope | undefined,
): void {
  if (scope) logEffortScopes.set(logCtx, scope);
  else logEffortScopes.delete(logCtx);
}

/**
 * If an outbound OpenAI-operated request carries no explicit `configuration_update` reasoning log,
 * attach any effort inherited from its serialized top-level `previous_response_id` within `logCtx`'s
 * bound scope — without reparsing `request.body`.
 */
export function attachInheritedConfigurationUpdateReasoning(
  logCtx: object,
  request: AdapterRequest,
): void {
  if (request.reasoningLog || !request.outboundPreviousResponseId) return;
  const scope = logEffortScopes.get(logCtx);
  if (!scope) return;
  const inherited = lookupConfigurationUpdateEffort(scope, request.outboundPreviousResponseId);
  if (inherited) request.reasoningLog = configurationUpdateReasoningLog(inherited);
}

/** Remember the active `configuration_update` effort of `logCtx` for a terminal response ID. */
export function rememberConfigurationUpdateEffortForLog(
  logCtx: EffortLogTarget,
  responseId: unknown,
  now = Date.now(),
): void {
  if (logCtx.reasoningWireField !== "configuration_update" || !logCtx.effectiveEffort) return;
  const scope = logEffortScopes.get(logCtx);
  if (!scope) return;
  rememberConfigurationUpdateEffort(scope, responseId, logCtx.effectiveEffort, now);
}

/**
 * Remember effort only for the first authoritative, unrefused completed/incomplete SSE terminal.
 * Trailing terminals after a failure or undeclared-tool refusals never seed the cache.
 */
export function rememberInspectedConfigurationUpdateEffort(
  logCtx: EffortLogTarget,
  terminal: string | null,
  isFirstTerminal: boolean,
  sawUndeclaredTool: boolean,
  payload: unknown,
): void {
  if (!isFirstTerminal || sawUndeclaredTool) return;
  if (terminal !== "completed" && terminal !== "incomplete") return;
  if (!isPlainRecord(payload) || !isPlainRecord(payload.response)) return;
  if (payload.response.status === "failed") return;
  rememberConfigurationUpdateEffortForLog(logCtx, payload.response.id);
}

/**
 * Observe a native WebSocket steering/injection continuation frame before send so request and
 * attempt logs reflect explicit `configuration_update` items, genuine steering `reasoning.effort`
 * overrides (never repeated baselines or injection pinned keys), or inherited `previous_response_id`
 * updates on the active turn.
 */
export function applyNativeContinuationEffort(
  logCtx: EffortLogTarget,
  frame: { body: Record<string, unknown>; explicitReasoningOverride?: boolean },
): void {
  const scope = logEffortScopes.get(logCtx);
  if (!scope) return;
  const explicitUpdate = extractLatestConfigurationUpdateEffort(frame.body);
  if (explicitUpdate) {
    setTargetEffort(logCtx, explicitUpdate, "configuration_update");
    return;
  }
  if (frame.explicitReasoningOverride && isPlainRecord(frame.body.reasoning)) {
    const overridden = normalizeConfigurationUpdateEffort(frame.body.reasoning.effort);
    if (overridden) {
      setTargetEffort(logCtx, overridden, "reasoning.effort");
      return;
    }
  }
  const inherited = lookupConfigurationUpdateEffort(scope, frame.body.previous_response_id);
  if (inherited) {
    setTargetEffort(logCtx, inherited, "configuration_update");
  }
}

function setTargetEffort(
  logCtx: EffortLogTarget,
  effort: string,
  wireField: "configuration_update" | "reasoning.effort",
): void {
  logCtx.effectiveEffort = effort;
  logCtx.reasoningWireField = wireField;
  logCtx.reasoningWireValue = effort;
  if (logCtx.activeAttempt) {
    logCtx.activeAttempt.effectiveEffort = effort;
    logCtx.activeAttempt.reasoningWireField = wireField;
    logCtx.activeAttempt.reasoningWireValue = effort;
  }
}

/** Test-only: clear the process-local `configuration_update` continuation cache. */
export function resetConfigurationUpdateEffortForTests(): void {
  scopedUpdates.clear();
}

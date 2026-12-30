import type { OcxConfig, OcxParsedRequest } from "../../types";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";

/** The two phases Codex runs, in the order it runs them. */
export type MemoryModelPhase = "extract" | "consolidation";

/** codex-rs serializes both keys below into the JSON `x-codex-turn-metadata` header. */
const TURN_METADATA_HEADER = "x-codex-turn-metadata";
const REQUEST_KIND_KEY = "request_kind";
const THREAD_SOURCE_KEY = "thread_source";
/** `CodexResponsesRequestKind::Memory` (codex-rs `core/src/responses_metadata.rs`). */
const MEMORY_REQUEST_KIND = "memory";
/** `ThreadSource::MemoryConsolidation` / `InternalSessionSource::MemoryConsolidation`. */
const MEMORY_THREAD_SOURCE = "memory_consolidation";
const SUBAGENT_HEADER = "x-openai-subagent";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type CopyVerdict = MemoryModelPhase | "none";

function verdictOf(parsed: Record<string, unknown>): CopyVerdict {
  if (parsed[REQUEST_KIND_KEY] === MEMORY_REQUEST_KIND) return "extract";
  if (parsed[THREAD_SOURCE_KEY] === MEMORY_THREAD_SOURCE) return "consolidation";
  return "none";
}

/** Recognize a memory-pipeline turn, or null. */
export function detectMemoryModelPhase(
  body: unknown,
  headers: Headers,
  options: { transport?: "websocket" } = {},
): MemoryModelPhase | null {
  const metadata: unknown[] = [];
  const header = headers.get(TURN_METADATA_HEADER);
  if (options.transport !== "websocket" && header !== null) metadata.push(header);
  const bodyRecord = record(body);
  const rawClient = bodyRecord?.["client_metadata"];
  // Present but malformed client metadata is a turn that failed validation, not an absent
  // copy; it must not fall through to the connection-level sub-agent header below.
  if (bodyRecord && Object.hasOwn(bodyRecord, "client_metadata") && !record(rawClient)) return null;
  const client = record(rawClient);
  if (client && Object.hasOwn(client, TURN_METADATA_HEADER)) metadata.push(client[TURN_METADATA_HEADER]);

  let verdict: CopyVerdict | null = null;
  for (const value of metadata) {
    if (typeof value !== "string") return null;
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = record(JSON.parse(value));
    } catch {
      return null;
    }
    if (!parsed) return null;
    const copy = verdictOf(parsed);
    if (verdict !== null && verdict !== copy) return null;
    verdict = copy;
  }
  if (verdict === "extract" || verdict === "consolidation") return verdict;
  // A validated non-memory turn is an explicit decision. The connection-level sub-agent
  // header is only a compatibility signal when turn metadata is wholly absent.
  if (verdict === "none") return null;
  if (options.transport === "websocket") return null;
  return headers.get(SUBAGENT_HEADER) === MEMORY_THREAD_SOURCE ? "consolidation" : null;
}

export function configuredMemoryModel(
  config: Pick<OcxConfig, "memoryModels"> | undefined,
  phase: MemoryModelPhase,
): { model: string; reasoningEffort?: string } | undefined {
  const setting = config?.memoryModels?.[phase];
  if (!setting) return undefined;
  const model = typeof setting.model === "string" ? setting.model.trim() : "";
  if (!model) return undefined;
  const effort = typeof setting.reasoningEffort === "string" ? setting.reasoningEffort : undefined;
  return { model, ...(effort ? { reasoningEffort: effort } : {}) };
}

/** Force the configured effort onto a memory turn. */
export function applyMemoryModelEffort(
  parsed: OcxParsedRequest,
  config: Pick<OcxConfig, "memoryModels"> | undefined,
  phase: MemoryModelPhase,
): { from: string | undefined; to: string } | null {
  const effort = configuredMemoryModel(config, phase)?.reasoningEffort;
  if (!effort || !isDeclaredReasoningEffort(effort)) return null;
  const requested = parsed.options.reasoning;
  if (requested === effort) return null;
  parsed.options.reasoning = effort;
  const raw = parsed._rawBody as { reasoning?: { effort?: string } } | undefined;
  if (raw && typeof raw === "object") {
    raw.reasoning = { ...(record(raw.reasoning) ?? {}), effort } as { effort?: string };
  }
  return { from: requested, to: effort };
}

/** Route reason recorded for a routed memory turn, so the request log names the phase. */
export function memoryModelRouteReason(phase: MemoryModelPhase): string {
  return phase === "extract" ? "memory-extract" : "memory-consolidation";
}

/** Non-retryable: the target stays unavailable until the operator changes the setting. */
export const MEMORY_MODEL_TARGET_UNAVAILABLE_CODE = "memory_model_target_unavailable";
export const MEMORY_MODEL_TARGET_UNAVAILABLE_STATUS = 409;

const warnedPhases = new Set<MemoryModelPhase>();

/**
 * A configured phase destination that stopped resolving fails its call once, clearly, instead of
 * silently falling back to the native model the operator routed away from — the same contract the
 * shadow intercept uses for its single target.
 */
export function memoryModelTargetUnavailableResponse(
  phase: MemoryModelPhase,
): Response {
  // A hand-edited model id or resolver detail may contain a credential-bearing URL. Neither
  // belongs in logs or the client error; the settings panel already displays the saved target.
  const message = `Memory ${phase} model is unavailable. Choose another model in Memory routing or re-enable its provider.`;
  if (!warnedPhases.has(phase)) {
    warnedPhases.add(phase);
    console.warn(`memory-models: ${message}`);
  }
  return new Response(
    JSON.stringify({ error: { message, type: "invalid_request_error", code: MEMORY_MODEL_TARGET_UNAVAILABLE_CODE } }),
    { status: MEMORY_MODEL_TARGET_UNAVAILABLE_STATUS, headers: { "Content-Type": "application/json" } },
  );
}

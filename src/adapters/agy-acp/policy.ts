/**
 * Use policy for the Antigravity ACP provider (plan 080).
 *
 * This OpenCodex preset serves local, interactive use. It checks the signals available at
 * admission: a subagent turn (`x-codex-parent-thread-id`), an
 * unattended Codex turn that Codex itself labels (a memory-pipeline turn, an automatic compaction or a spawned thread), a
 * combo member or a combo's internal decision call, a route chosen by subagent fallback, and a
 * request the listener classified as remote. No heuristic beyond those is applied.
 * `OCX_AGY_ACP_DELEGATION=1` at process startup lifts the interactive and local refusals. Automatic
 * compaction and model Combo requests remain refused. Config selector rules are unchanged.
 */
import { detectMemoryModelPhase } from "../../server/responses/memory-models";
import { isThreadSpawnRequest, isThreadSpawnTurnMetadata } from "../../server/effort-policy";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import { AGY_ACP_DELEGATION } from "./acp";

export const AGY_ACP_INTERACTIVE_ONLY = "agy_acp_interactive_only";
export const AGY_ACP_LOCAL_ONLY = "agy_acp_local_only";

export interface AgyAcpPolicySignals {
  headers: Headers;
  /** The request body, for the frame's own copy of Codex's turn metadata (WebSocket turns carry it there). */
  body?: unknown;
  inboundTransport?: "websocket";
  /** HTTP ingress already saw an unattended turn label before translating the request. */
  unattendedHttpTurn?: boolean;
  /** HTTP ingress identified automatic compaction before a bridge translated its body. */
  autoCompactionHttpTurn?: boolean;
  comboAttempt?: boolean;
  subagentFallback?: boolean;
  /** A combo's internal decision call (JEV): combo machinery, refused like a combo member. */
  internalDecisionCall?: boolean;
  /** Override for tests and callers that already hold the snapshot; defaults to the request scope. */
  local?: boolean;
}

export interface AgyAcpPolicyRefusal {
  status: 403;
  errorType: "permission_error";
  code: typeof AGY_ACP_INTERACTIVE_ONLY | typeof AGY_ACP_LOCAL_ONLY;
  message: string;
}

const INTERACTIVE_MESSAGE = "OpenCodex reserves the Antigravity CLI (ACP) provider for interactive, user-directed turns only. This preset refuses subagent, memory, automatic compaction, and combo or fallback requests. For automated Gemini model requests, use a Gemini API key or Gemini Enterprise Agent Platform.";
/**
 * Codex compacts automatically once a thread nears its window. The preset still refuses that
 * request, so the refusal names the two ways forward instead of the generic API-key advice.
 */
const AUTO_COMPACTION_MESSAGE = "OpenCodex does not send Codex's automatic compaction to the Antigravity CLI (ACP) provider, which serves interactive, user-directed turns only. Run /compact to compact this conversation, or set compactionRouting with \"auto\" in its triggers to compact it automatically on another model.";
const LOCAL_MESSAGE = "The Antigravity CLI (ACP) provider requires a local connection to the proxy host. Hub links and connections classified as remote are refused. Use a Gemini API key or Gemini Enterprise Agent Platform for shared or programmatic workloads.";

/** Codex labels its own automatic compaction (`request_kind: "compaction"`, `trigger: "auto"`); a manual /compact is user-directed. */
function isAutoCompactionMetadata(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const metadata = JSON.parse(value) as { request_kind?: unknown; compaction?: { trigger?: unknown } | null } | null;
    return metadata?.request_kind === "compaction" && metadata.compaction?.trigger === "auto";
  } catch {
    return false;
  }
}

/** Codex labelled this turn as its own automatic compaction, in the frame's copy or (HTTP) the header. */
function isAutoCompactionTurn({ headers, body, inboundTransport, autoCompactionHttpTurn }: AgyAcpPolicySignals): boolean {
  // A bridge may replace the request body and headers after classifying the original ingress.
  if (autoCompactionHttpTurn === true) return true;
  const client = body && typeof body === "object" && "client_metadata" in body ? body.client_metadata : undefined;
  const turn = client && typeof client === "object" && "x-codex-turn-metadata" in client
    ? client["x-codex-turn-metadata"] : undefined;
  return isAutoCompactionMetadata(turn)
    || (inboundTransport !== "websocket" && isAutoCompactionMetadata(headers.get("x-codex-turn-metadata")));
}

function isExplicitUserTurn(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const metadata = JSON.parse(value) as { request_kind?: unknown; thread_source?: unknown } | null;
    return metadata?.request_kind === "turn" && metadata.thread_source === "user";
  } catch {
    return false;
  }
}

/**
 * A turn Codex itself labels as unattended, without a parent-thread header: Codex's memory
 * pipeline (`x-openai-subagent: memory_consolidation`, `x-openai-memgen-request`, or memory turn
 * metadata in the header or the body copy) and a spawned thread (`isThreadSpawnRequest`).
 */
function isUnattendedCodexTurn({ headers, body, inboundTransport }: AgyAcpPolicySignals): boolean {
  if (inboundTransport !== "websocket"
    && (headers.get("x-openai-subagent") === "memory_consolidation" || headers.has("x-openai-memgen-request"))) return true;
  const client = body && typeof body === "object" && "client_metadata" in body ? body.client_metadata : undefined;
  const turn = client && typeof client === "object" && "x-codex-turn-metadata" in client
    ? client["x-codex-turn-metadata"] : undefined;
  if (isThreadSpawnTurnMetadata(turn)) return true;
  if (isAutoCompactionMetadata(turn)) return true;
  if (inboundTransport !== "websocket" && isAutoCompactionMetadata(headers.get("x-codex-turn-metadata"))) return true;
  if (inboundTransport !== "websocket" && isThreadSpawnRequest(headers)) return true;
  if (inboundTransport === "websocket") {
    // collab_spawn describes the connection. Only explicit user provenance supersedes a
    // spawned-turn metadata snapshot from the upgrade; an unlabeled frame still refuses.
    if (headers.get("x-openai-subagent") === "collab_spawn"
      || (isThreadSpawnTurnMetadata(headers.get("x-codex-turn-metadata")) && !isExplicitUserTurn(turn))) return true;
  }
  // For a refusal, either turn-local copy can establish an unattended label on its own.
  if (inboundTransport !== "websocket" && detectMemoryModelPhase(undefined, headers) !== null) return true;
  return detectMemoryModelPhase(body, headers, { transport: "websocket" }) !== null;
}

/** Classify the original HTTP request before a bridge replaces its headers or body. */
export function isUnattendedAgyAcpHttpTurn(headers: Headers, body?: unknown): boolean {
  return isUnattendedCodexTurn({ headers, body });
}

/** Preserve the specific automatic-compaction reason across HTTP bridges that translate metadata. */
export function isAutoCompactionAgyAcpHttpTurn(headers: Headers, body?: unknown): boolean {
  return isAutoCompactionTurn({ headers, body });
}

/** The refusal for a turn this provider must not serve, or undefined when it may run. */
export function agyAcpPolicyRefusal(signals: AgyAcpPolicySignals): AgyAcpPolicyRefusal | undefined {
  // This invariant applies even when delegated ACP requests are enabled. An auto compaction
  // should be routed through compactionRouting or initiated manually, never sent to the CLI.
  if (isAutoCompactionTurn(signals)) {
    return { status: 403, errorType: "permission_error", code: AGY_ACP_INTERACTIVE_ONLY, message: AUTO_COMPACTION_MESSAGE };
  }
  if (signals.comboAttempt || signals.internalDecisionCall) {
    return { status: 403, errorType: "permission_error", code: AGY_ACP_INTERACTIVE_ONLY, message: INTERACTIVE_MESSAGE };
  }
  return AGY_ACP_DELEGATION ? undefined : localInteractiveAcpRefusal(signals);
}

/** Shared turn classification. Each provider owns any exception to these restrictions. */
export function localInteractiveAcpRefusal(signals: AgyAcpPolicySignals): AgyAcpPolicyRefusal | undefined {
  if (signals.headers.has("x-codex-parent-thread-id") || signals.comboAttempt === true || signals.internalDecisionCall === true
    || signals.subagentFallback === true || signals.unattendedHttpTurn === true || isUnattendedCodexTurn(signals)) {
    const delegated = signals.headers.has("x-codex-parent-thread-id") || signals.comboAttempt === true
      || signals.internalDecisionCall === true || signals.subagentFallback === true;
    const message = !delegated && isAutoCompactionTurn(signals) ? AUTO_COMPACTION_MESSAGE : INTERACTIVE_MESSAGE;
    return { status: 403, errorType: "permission_error", code: AGY_ACP_INTERACTIVE_ONLY, message };
  }
  const local = signals.local ?? currentRequestIsLocal();
  if (!local) return { status: 403, errorType: "permission_error", code: AGY_ACP_LOCAL_ONLY, message: LOCAL_MESSAGE };
  return undefined;
}

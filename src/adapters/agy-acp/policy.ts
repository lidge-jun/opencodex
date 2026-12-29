/**
 * Use policy for the Antigravity ACP provider (plan 080).
 *
 * Every request the proxy admits is allowed by default. An operator can restrict the provider to
 * local, interactive use with `restrictToLocalInteractive` on the provider row or with
 * `OCX_AGY_ACP_DELEGATION=0` at process startup. A restricted provider checks the signals available
 * at admission: a subagent turn (`x-codex-parent-thread-id`), an
 * unattended Codex turn that Codex itself labels (a memory-pipeline turn, an automatic compaction or a spawned thread), a
 * combo member or a combo's internal decision call, a route chosen by subagent fallback, and a
 * request the listener classified as remote. No heuristic beyond those is applied.
 * The process override wins over the saved setting in both directions. Neither setting changes the
 * local built-in tools, which the adapter disables on every session.
 * Automatic compaction is always refused on Antigravity ACP.
 */
import { detectMemoryModelPhase } from "../../server/responses/memory-models";
import { isThreadSpawnRequest, isThreadSpawnTurnMetadata } from "../../server/effort-policy";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import type { OcxProviderConfig } from "../../types";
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

const INTERACTIVE_MESSAGE = "This OpenCodex installation restricts the Antigravity CLI (ACP) provider to interactive, user-directed turns. It refuses subagent, memory, automatic compaction, and combo or fallback requests. Turn off restrictToLocalInteractive for this provider, or start the proxy without OCX_AGY_ACP_DELEGATION=0, to allow them.";
/**
 * Codex compacts automatically once a thread nears its window. A restricted provider refuses that
 * request, so the refusal names the two ways to compact the conversation anyway.
 */
const AUTO_COMPACTION_MESSAGE = "This OpenCodex installation restricts the Antigravity CLI (ACP) provider to interactive, user-directed turns, so it does not send Codex's automatic compaction there. Run /compact to compact this conversation, or set compactionRouting with \"auto\" in its triggers to compact it automatically on another model.";
const LOCAL_MESSAGE = "This OpenCodex installation restricts the Antigravity CLI (ACP) provider to local connections on the proxy host. It refuses hub links and connections classified as remote. Turn off restrictToLocalInteractive for this provider, or start the proxy without OCX_AGY_ACP_DELEGATION=0, to allow them.";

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
export function isAutoCompactionTurn({ headers, body, inboundTransport, autoCompactionHttpTurn }: AgyAcpPolicySignals): boolean {
  if (autoCompactionHttpTurn && inboundTransport !== "websocket") return true;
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

/** Whether this provider row serves only local, interactive turns. The process override wins. */
export function agyAcpRestricted(provider: Pick<OcxProviderConfig, "restrictToLocalInteractive"> | undefined): boolean {
  return AGY_ACP_DELEGATION === undefined ? provider?.restrictToLocalInteractive === true : !AGY_ACP_DELEGATION;
}

/** The refusal for a turn this provider must not serve, or undefined when it may run. */
export function agyAcpPolicyRefusal(
  signals: AgyAcpPolicySignals, provider: Pick<OcxProviderConfig, "restrictToLocalInteractive"> | undefined,
): AgyAcpPolicyRefusal | undefined {
  if (isAutoCompactionTurn(signals)) {
    return { status: 403, errorType: "permission_error", code: AGY_ACP_INTERACTIVE_ONLY, message: AUTO_COMPACTION_MESSAGE };
  }
  return agyAcpRestricted(provider) ? localInteractiveAcpRefusal(signals) : undefined;
}

/** Shared turn classification. Each provider owns any exception to these restrictions. */
export function localInteractiveAcpRefusal(signals: AgyAcpPolicySignals): AgyAcpPolicyRefusal | undefined {
  if (signals.headers.has("x-codex-parent-thread-id") || signals.comboAttempt === true || signals.internalDecisionCall === true
    || signals.subagentFallback === true || signals.unattendedHttpTurn === true || isAutoCompactionTurn(signals) || isUnattendedCodexTurn(signals)) {
    const delegated = signals.headers.has("x-codex-parent-thread-id") || signals.comboAttempt === true
      || signals.internalDecisionCall === true || signals.subagentFallback === true;
    const message = !delegated && isAutoCompactionTurn(signals) ? AUTO_COMPACTION_MESSAGE : INTERACTIVE_MESSAGE;
    return { status: 403, errorType: "permission_error", code: AGY_ACP_INTERACTIVE_ONLY, message };
  }
  const local = signals.local ?? currentRequestIsLocal();
  if (!local) return { status: 403, errorType: "permission_error", code: AGY_ACP_LOCAL_ONLY, message: LOCAL_MESSAGE };
  return undefined;
}

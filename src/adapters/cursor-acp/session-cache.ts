/** Zero Prompt-Cache Breakage session store for Cursor ACP (`cursor-agent --disable-auto-update acp`). */
import type { OcxParsedRequest } from "../../types";
import {
  DEFAULT_ACP_LIVE_TTL_MS,
  DEFAULT_ACP_MAX_KEPT_SESSIONS,
  DEFAULT_ACP_MAX_LIVE_SESSIONS,
  DEFAULT_ACP_RESUME_TTL_MS,
  canonicalHistoryPrefixHash,
  canonicalSystemPromptHash,
  createAcpSessionPool,
  type AcpKeepSessionParams,
  type AcpLiveChildHandle,
  type AcpResumeCandidate,
  type AcpResumeOwner,
} from "../acp-core/session";
import { canonicalToolsKey } from "./client-tools";
import { killTrackedCursorProcesses } from "./shutdown";

export const CURSOR_LIVE_TTL_MS = DEFAULT_ACP_LIVE_TTL_MS;
export const CURSOR_RESUME_TTL_MS = DEFAULT_ACP_RESUME_TTL_MS;
export const CURSOR_MAX_LIVE_SESSIONS = DEFAULT_ACP_MAX_LIVE_SESSIONS;
export const CURSOR_MAX_KEPT_SESSIONS = DEFAULT_ACP_MAX_KEPT_SESSIONS;

export { canonicalHistoryPrefixHash, canonicalSystemPromptHash as systemPromptKey };
export type {
  AcpLiveChildHandle as LiveCursorChild,
  AcpResumeCandidate as CursorResumeCandidate,
  AcpResumeOwner as ResumeOwner,
};

const cursorSessionPool = createAcpSessionPool({
  shutdownKey: "cursor-acp-sessions",
  onShutdownIncomplete: killTrackedCursorProcesses,
  includeToolCallsAnchor: true,
  requireReturnedToolCallIds: false,
});

/** Persist a session (and optionally its live initialized child) for `owner`. */
export function keepCursorSession(params: AcpKeepSessionParams): void {
  cursorSessionPool.keep(params);
}

/** Attempt to claim a kept Cursor ACP session for `parsed`. */
export function takeKeptCursorSession(
  parsed: OcxParsedRequest,
  model: string,
  profileKey?: string,
  executableIdentity?: string,
): AcpResumeCandidate | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return undefined;
  return cursorSessionPool.take({
    owner,
    parsed,
    model,
    systemKey: canonicalSystemPromptHash(parsed),
    toolsKey: canonicalToolsKey(parsed),
    profileKey,
    executableIdentity,
  });
}

/** Inspection helper for tests and diagnostics. */
export function keptCursorSessionStats(): { kept: number; live: number } {
  return { kept: cursorSessionPool.size(), live: cursorSessionPool.liveCount() };
}

export async function clearKeptCursorSessionsForTests(): Promise<void> {
  await cursorSessionPool.clear();
}

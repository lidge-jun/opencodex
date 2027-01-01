import type { OcxParsedRequest } from "../../types";
import { allocateCascadeId, devinCacheIdentity } from "./cloud-direct/chat";

const TRAJECTORY_MAX = 256;
const trajectories = new Map<string, { id: string; cascadeId: string; active: boolean }>();

export interface DevinTrajectoryClaim {
  trajectoryId?: string;
  cascadeId: string;
  release(): void;
}

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function devinPrincipal(parsed: OcxParsedRequest): string | undefined {
  return parsed._admissionPrincipalId?.trim() || parsed._reasoningReplayScope?.clientPrincipalId?.trim() || undefined;
}

function devinOwnerScope(parsed: OcxParsedRequest): string[] | undefined {
  const principal = devinPrincipal(parsed);
  if (principal) return ["principal", principal];
  const scope = parsed._reasoningReplayScope;
  if (scope?.keylessLoopback === true) return ["loopback"];
  const owner = parsed._acpResumeOwner;
  if (owner && !owner.signal.aborted && owner.key) return ["acp-owner", owner.key];
  if (scope !== undefined) return undefined;
  return ["direct"];
}

/**
 * The tagged identity of this turn's conversation. The tag keeps a caller-chosen id from aliasing a
 * parent/own pair or a derived opening.
 */
function conversationIdentity(parsed: OcxParsedRequest, headers: Headers, verifiedOwner: boolean): string[] | undefined {
  const header = (name: string) => headers.get(name)?.trim() || undefined;
  const own = header("thread-id") ?? (parsed._codexOwnThreadId?.trim() || undefined);
  if (own) {
    const parent = header("x-codex-parent-thread-id");
    return parent ? ["codex-child", parent, own] : ["standalone", own];
  }
  const promoted = parsed._promotedPromptCacheSessionId?.trim();
  const session = [header("session_id"), header("session-id"), header("x-session-affinity")]
    .find(value => value !== undefined && value !== promoted);
  if (session) return ["standalone", session];
  if (headers.has("x-codex-parent-thread-id")) return undefined;
  if (parsed._clientThreadId) return ["standalone", parsed._clientThreadId];
  const owner = parsed._acpResumeOwner;
  if (owner && !owner.signal.aborted && owner.key) return ["acp-owner", owner.key];
  if (!verifiedOwner) return undefined;
  const opening = parsed.context.messages.find(message => message.role === "user");
  return opening ? ["opening", digest([parsed._reasoningReplayScope?.clientThreadId ?? promoted ?? null, opening.content])] : undefined;
}

/** One process-local trajectory and cascade per conversation, never shared by live turns. */
export function claimDevinTrajectory(
  apiKey: string,
  host: string,
  parsed: OcxParsedRequest,
  headers: Headers,
): DevinTrajectoryClaim {
  const ownerScope = devinOwnerScope(parsed);
  if (!ownerScope) return { cascadeId: allocateCascadeId(), release() {} };
  const verifiedOwner = ownerScope[0] !== "direct";
  const identity = conversationIdentity(parsed, headers, verifiedOwner);
  if (!identity) return { cascadeId: allocateCascadeId(), release() {} };
  const unretained = (): DevinTrajectoryClaim =>
    ({ trajectoryId: crypto.randomUUID(), cascadeId: allocateCascadeId(), release() {} });
  const key = digest([devinCacheIdentity(apiKey, host), ownerScope, identity]);
  let entry = trajectories.get(key);
  if (entry?.active) return unretained();
  if (!entry) {
    if (trajectories.size >= TRAJECTORY_MAX) {
      const inactive = [...trajectories].find(([, candidate]) => !candidate.active);
      if (!inactive) return unretained();
      trajectories.delete(inactive[0]);
    }
    entry = { id: crypto.randomUUID(), cascadeId: allocateCascadeId(), active: true };
  }
  entry.active = true;
  trajectories.delete(key);
  trajectories.set(key, entry);
  const claimed = entry;
  let released = false;
  return {
    trajectoryId: claimed.id,
    cascadeId: claimed.cascadeId,
    release() {
      if (released) return;
      released = true;
      claimed.active = false;
    },
  };
}

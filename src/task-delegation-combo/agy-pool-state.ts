import { MAX_ACP_LINE_BYTES } from "../adapters/agy-acp/acp";
import { parseConfigOptions, type AcpConfigOption } from "../adapters/agy-acp/options";
import { reapProcessTree, type AgyAcpChild, type TurnWorkspace } from "../adapters/agy-acp/process";
import { type ResolvedAgyDelegationConfig } from "../agy-delegation/config";
import { type AcquireSlotResult } from "../agy-delegation/lock";
import { type AgyDelegationDeps } from "../agy-delegation/runner";
import { type AgyDelegationStreamEvent } from "../agy-delegation/stream-events";
import type { AgyDelegationEffort, AgyDelegationExecutionMode, AgyDelegationTaskRequest } from "../agy-delegation/types";
import type { OcxUsage } from "../types/request";
import { type AgyGuardErrorKind } from "./agy-guards";

export const CANCEL_GRACE_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;
export const SESSION_DELETE_GRACE_MS = 500;
export const POOL_MAX_CONCURRENT_PROMPTS = 1;
export interface AgySessionTurnRequest extends AgyDelegationTaskRequest {
  /** Existing delegation session id to continue. Omit to start a fresh session. */
  sessionId?: string;
  /** Keep the session alive/resumable after a clean `end_turn` (default true). */
  keepSession?: boolean;
}

export interface AgySessionTurnOptions {
  config: ResolvedAgyDelegationConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  idleTtlMs?: number;
  /** Internal remaining deadline budget in ms; separated from public `request.timeoutMs` validation. */
  budgetMs?: number;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onEvent?: (event: AgyDelegationStreamEvent) => void;
  /** Recheck admission immediately before each ACP prompt frame is sent. */
  beforePrompt?: (model?: string) => void;
}

export interface LivePoolChild {
  slot?: Extract<AcquireSlotResult, { ok: true }>;
  child: AgyAcpChild;
  tempWorkspace: TurnWorkspace;
  state: AcpConfigOption[];
  nextId: number;
  detachIdle: () => string;
  untrack?: () => void;
  retainTempOnClose: boolean;
  stdinWriteFailed: boolean;
}

export interface PoolSessionEntry {
  delegationSessionId: string;
  acpSessionId: string;
  workspacePath: string;
  workspaceIdentity?: { dev: number; ino: number };
  workspaceName: string;
  executionMode: AgyDelegationExecutionMode;
  model?: string;
  requestedModel?: string;
  reasoningEffort?: AgyDelegationEffort;
  cliVersion: string;
  clientVersion: string;
  idleTtlMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  live?: LivePoolChild;
  inFlight: boolean;
  closeRequested?: boolean;
  activeTurn?: { controller: AbortController; done: Promise<void> };
  reclaimedIdle: boolean;
  deps: AgyDelegationDeps;
  platform: NodeJS.Platform;
  configDir: string;
  hostBinaryPath?: string;
}

export function findModeSelector(state: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === "mode");
  const candidates = byCategory.length ? byCategory : select.filter(option => option.id === "mode");
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function defaultReap(child: AgyAcpChild, immediate: boolean, platform: NodeJS.Platform): Promise<void> {
  return reapProcessTree(child, {
    graceMs: immediate ? 0 : KILL_GRACE_MS,
    reapTimeoutMs: REAP_TIMEOUT_MS,
    platform,
  });
}

export async function reapLiveChild(
  live: LivePoolChild,
  deps: AgyDelegationDeps,
  platform: NodeJS.Platform,
  immediate: boolean,
): Promise<boolean> {
  live.detachIdle();
  let cleanupConfirmed = true;
  try {
    const reap = () => deps.reap ? deps.reap(live.child, immediate) : defaultReap(live.child, immediate, platform);
    // On Windows taskkill needs the leader PID before stdin EOF can end it.
    const pending = platform === "win32" ? reap() : undefined;
    try { live.child.stdin?.end(); } catch { /* ignore */ }
    await (pending ?? reap());
    live.untrack?.();
    live.untrack = undefined;
  } catch {
    cleanupConfirmed = false;
    live.retainTempOnClose = true;
  }
  try { live.child.stdout?.destroy(); } catch { /* ignore */ }
  try { live.child.stderr?.destroy(); } catch { /* ignore */ }
  if (cleanupConfirmed && !live.retainTempOnClose) {
    await live.tempWorkspace.remove().catch(() => { /* best effort */ });
  }
  return cleanupConfirmed;
}

export interface PoolTurnOutcome {
  kind:
    | "acp_terminal"
    | "cancelled"
    | "timed_out"
    | "failed"
    | "unavailable"
    | "invalid_request"
    | "login_required"
    | "quota_exhausted";
  code: string;
  message: string;
  stopReason?: string;
  outputText: string;
  outputTruncated: boolean;
  toolCallsObserved: number;
  permissionRefusals: number;
  selectedModel?: string;
  usage?: OcxUsage;
  acpSessionId?: string;
  state: AcpConfigOption[];
  nextId: number;
  canKeepLive: boolean;
  guardError?: AgyGuardErrorKind;
  resetAtMs?: number;
  stdoutHandoff: { buffer: string; detach: () => void };
}

export function idleConfigUpdate(line: string, sessionId: string) {
  if (!line || Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) return;
  try {
    const frame = JSON.parse(line) as {
      method?: unknown;
      params?: { sessionId?: unknown; update?: { sessionUpdate?: unknown; configOptions?: unknown } };
    };
    const params = frame.params;
    if (frame.method === "session/update" && params?.sessionId === sessionId
      && params.update?.sessionUpdate === "config_option_update") {
      return parseConfigOptions(params.update.configOptions);
    }
  } catch { /* Ignore non-JSON lines outside an active turn. */ }
}

export function attachIdleDrain(
  entry: PoolSessionEntry,
  live: LivePoolChild,
  onUnexpectedClose: (entry: PoolSessionEntry, live: LivePoolChild) => void,
  initialBuffer = "",
  detachActiveDrain?: () => void,
): void {
  detachActiveDrain?.();
  let buf = initialBuffer;
  const onData = (chunk: string): void => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const parsed = idleConfigUpdate(line, entry.acpSessionId);
      if (parsed) live.state = parsed;
    }
    if (buf.length > MAX_ACP_LINE_BYTES) buf = "";
  };
  const onClose = (): void => {
    if (entry.live === live) {
      entry.live = undefined;
      entry.reclaimedIdle = true;
      onUnexpectedClose(entry, live);
    }
  };
  const onStdinError = (): void => {
    live.stdinWriteFailed = true;
    onClose();
  };
  live.child.stdout?.on("data", onData);
  live.child.once("close", onClose);
  live.child.stdin?.on("error", onStdinError);
  live.detachIdle = () => {
    live.child.stdout?.off("data", onData);
    live.child.off("close", onClose);
    live.child.stdin?.off("error", onStdinError);
    return buf;
  };
}

// Closing or evicting a session removes it before its child finishes exiting.
// Track each reap independently, even when multiple sessions share a workspace.
export const pendingIdleReaps = new Map<PoolSessionEntry, Promise<boolean>>();

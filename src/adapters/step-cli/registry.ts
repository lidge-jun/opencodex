import { getConfigDir } from "../../config/paths";
import { didRunDrainStartHooks, didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxUsage } from "../../types";
import { clearHeaderlessStepHandles } from "./conversation";
import { buildStepCliArgs } from "./profiles";

/** How long a conversation's process survives without traffic. */
const STEP_CLI_IDLE_TIMEOUT_MS = 10 * 60_000;
import {
  resolveStepCliBinaryPath,
  stepCliProcessEnvironment,
  StepSessionError,
  type StepSessionDeps,
  type StepSessionEvent,
} from "./session";
import {
  StepSessionPool,
  type StepConversationHost,
  type StepConversationRef,
  type StepConversationSession,
} from "./session-pool";

/** Process- and turn-lifetime state that outlives a request. */

/** Per-request turn state, keyed by the process that owns it. */
interface StepTurnRuntime {
  ref: StepConversationRef;
  pool: StepConversationHost;
  emit: (event: AdapterEvent) => void;
  settle: () => void;
  emittedNames: Map<string, string>;
  catalogKey: string;
  requireToolCall?: boolean;
  batch?: { ids: Set<string>; timer: ReturnType<typeof setTimeout> };
  queryId?: string;
}

interface StepLateToolCall {
  callId: string;
  name: string;
  input: Record<string, unknown>;
}

interface StepActiveQueryContext {
  queryId: string;
  ref: StepConversationRef;
  pool: StepConversationHost;
  catalogKey: string;
  emittedNames: Map<string, string>;
  seenCallIds: Set<string>;
  lateCalls: StepLateToolCall[];
}

const turnRuntimes = new WeakMap<StepConversationSession, StepTurnRuntime>();

const lastAssistantUsage = new WeakMap<StepConversationSession, OcxUsage>();

/** Query currently owned by each session, so an abandoned turn can interrupt exactly that one. */
const lastQueryId = new WeakMap<StepConversationSession, string>();
const activeQueryContexts = new WeakMap<StepConversationSession, StepActiveQueryContext>();

/** Attach a turn to the session that owns it, replacing any turn left behind. */
export function beginTurn(session: StepConversationSession, turn: StepTurnRuntime): void {
  lastAssistantUsage.delete(session);
  turnRuntimes.set(session, turn);
  if (turn.queryId) {
    const existing = activeQueryContexts.get(session);
    if (!existing || existing.queryId !== turn.queryId) {
      activeQueryContexts.set(session, {
        queryId: turn.queryId,
        ref: turn.ref,
        pool: turn.pool,
        catalogKey: turn.catalogKey,
        emittedNames: turn.emittedNames,
        seenCallIds: new Set(),
        lateCalls: [],
      });
    }
  }
}

/** The turn currently owning this session, if any. */
export function currentTurn(session: StepConversationSession): StepTurnRuntime | undefined {
  return turnRuntimes.get(session);
}

/** Detach a session's turn. Returns true when one was actually attached. */
export function endTurn(session: StepConversationSession): boolean {
  clearTimeout(turnRuntimes.get(session)?.batch?.timer);
  return turnRuntimes.delete(session);
}

/** Record the usage the CLI reported for this session's assistant turn. */
export function recordAssistantUsage(session: StepConversationSession, usage: OcxUsage): void {
  lastAssistantUsage.set(session, usage);
}

/** The usage recorded for this session's assistant turn, if any. */
export function assistantUsage(session: StepConversationSession): OcxUsage | undefined {
  return lastAssistantUsage.get(session);
}

/** Remember which query this session is running, so an abandoned turn interrupts exactly that one. */
export function rememberQuery(session: StepConversationSession, queryId: string): void {
  lastQueryId.set(session, queryId);
  const turn = currentTurn(session);
  if (turn) {
    turn.queryId = queryId;
    activeQueryContexts.set(session, {
      queryId,
      ref: turn.ref,
      pool: turn.pool,
      catalogKey: turn.catalogKey,
      emittedNames: turn.emittedNames,
      seenCallIds: new Set(),
      lateCalls: [],
    });
  }
}

/** The query this session is running, if any. */
export function currentQuery(session: StepConversationSession): string | undefined {
  return lastQueryId.get(session);
}

/** Active query catalog and late parallel calls for a session whose turn closed after tool capture. */
export function activeQueryContext(session: StepConversationSession): StepActiveQueryContext | undefined {
  const queryId = lastQueryId.get(session);
  const ctx = activeQueryContexts.get(session);
  return queryId && ctx?.queryId === queryId ? ctx : undefined;
}

/** Forget the session's query, e.g. once its input stream has been closed. */
export function forgetQuery(session: StepConversationSession): void {
  lastQueryId.delete(session);
  activeQueryContexts.delete(session);
}

/** One pool per OpenCodex home, so two homes in one process never share a StepCode session. */
const pools = new Map<string, StepSessionPool>();

const STEP_CLI_SHUTDOWN_KEY = "step-cli-sessions";
/** Close every owned process during proxy shutdown or an explicit registry clear. */
export async function clearStepCliSessions(deadlineMs?: number): Promise<void> {
  clearHeaderlessStepHandles();
  const closed = await Promise.allSettled([...pools].map(async ([home, pool]) => {
    await pool.closeAll(deadlineMs);
    if (pools.get(home) === pool) pools.delete(home);
  }));
  const failure = closed.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

function forceStepCliShutdown(): void {
  let failed = false;
  for (const pool of pools.values()) {
    try { pool.forceShutdown(); }
    catch { failed = true; }
  }
  if (failed) throw new StepSessionError("StepCode emergency process cleanup failed.", "step_cli_cleanup_failed");
}

export function poolFor(
  home: string,
  deps: StepSessionDeps,
  handlers: { onEvent(event: StepSessionEvent): void },
): StepSessionPool {
  if (didRunDrainStartHooks() || didRunOptionalShutdownHooks()) throw new StepSessionError("StepCode cannot open sessions while the proxy is shutting down.");
  const existing = pools.get(home);
  if (existing) return existing;
  registerAsyncOptionalShutdownHook(STEP_CLI_SHUTDOWN_KEY, clearStepCliSessions, forceStepCliShutdown);
  const { env, cwd } = stepCliProcessEnvironment(home);
  const pool = new StepSessionPool(
    {
      openCodexHome: home,
      idleTimeoutMs: STEP_CLI_IDLE_TIMEOUT_MS,
      buildOptions: () => ({
        binary: resolveStepCliBinaryPath(deps.which),
        args: buildStepCliArgs(undefined, undefined),
        env,
        cwd,
        handshakeTimeoutMs: 30_000,
        requestTimeoutMs: 120_000,
        // StepCode's own tool window is 120s and answering later produces a `permission_denied`
        // message inside the model's context, so the hold is bounded shorter and fails the turn.
        reverseRequestHoldMs: 110_000,
        idleTimeoutMs: STEP_CLI_IDLE_TIMEOUT_MS,
        killGraceMs: 2_000,
      }),
    },
    handlers,
    deps,
  );
  pools.set(home, pool);
  return pool;
}

/** A reverse request the CLI is waiting on this peer to answer. */
// Exported for its regression tests: every reverse request must be ANSWERED, and the tests drive this
// exact function rather than a mirror of it.

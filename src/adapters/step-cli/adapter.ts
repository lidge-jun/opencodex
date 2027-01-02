import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { isNewReasoningLevel } from "../../reasoning-effort";
import type { AdapterRequest, IncomingMeta, ProviderAdapter } from "../base";
import { getConfigDir } from "../../config/paths";
import { CODING_AGENT_TOOL_LIMITS } from "../coding-agent/tool-catalog";
import {
  ConversationQueueFullError,
  forgetHeaderlessStepHandle,
  lookupHeaderlessStepHandle,
  ownedConversationHandle,
  ownedConversationNamespace,
  rememberHeaderlessStepReply,
  rememberHeaderlessStepTool,
  withConversationLock,
} from "./conversation";
import { STEP_CLI_HOST, STEP_CLI_TOOL_SERVER } from "./constants";
import { sessionHandlers } from "./events";
import { mapSessionFailure, refusal } from "./errors";
import {
  abortSignal,
  composePrompt,
  continuationFor,
  hasImageInput,
  latestToolResult,
  pendingUserText,
  stepModelId,
  stepThinkingTokens,
} from "./projection";
import { resolveStepCliProfile, type StepCliProfile } from "./profiles";
import {
  activeQueryContext,
  beginTurn,
  clearStepCliSessions,
  currentQuery,
  currentTurn,
  endTurn,
  forgetQuery,
  poolFor,
  rememberQuery,
} from "./registry";
import { StepSessionError, type StepSessionDeps } from "./session";
import type { StepConversationHost, StepConversationRef, StepConversationSession, StepHeldTool } from "./session-pool";
import { buildStepSdkTools, StepToolCatalogError } from "./tool-bridge";
import type { StepFrame } from "./stdio-frames";

/** Codex turns against a Step Plan subscription. */
interface StepCliAdapterDeps extends StepSessionDeps {
  /** Injection seam so tests drive the real `runTurn` path without a CLI. */
  openSession?: StepConversationHost;
}

/** Per-request turn state, keyed by the process that owns it. */

/** Hard ceiling on waiting for a terminal event from the CLI. */
const STEP_CLI_TERMINAL_DEADLINE_MS = 10 * 60_000;
const STEP_CLI_QUERY_RETRY_DELAYS_MS = [200, 600, 1500] as const;
const boundHeaderlessCleanup = new WeakSet<StepConversationSession>();

/** Run Codex turns against a StepCode subscription. */
export function createStepCliAdapter(
  provider: OcxProviderConfig,
  deps: StepCliAdapterDeps = {},
): ProviderAdapter {
  const profile: StepCliProfile | undefined = resolveStepCliProfile(provider.baseUrl);

  return {
    name: STEP_CLI_HOST,

    buildRequest(): AdapterRequest {
      return { url: provider.baseUrl, method: "POST", headers: {}, body: "" };
    },
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield {
        type: "error",
        message: "StepCode CLI adapter uses runTurn; the fetch/parseStream path is disabled.",
      };
    },

    async runTurn(parsed, incoming, emit): Promise<void> {
      if (!profile) {
        emit(
          refusal(
            "This provider row is not pointed at StepCode's canonical destination, so the CLI's own account is never reached.",
            400,
            "step_cli_profile_mismatch",
          ),
        );
        return;
      }
      if (incoming.abortSignal?.aborted) return emitPreDispatchAbort(emit);
      if (hasImageInput(parsed)) {
        emit(
          refusal(
            "StepCode image input is not enabled because this CLI route has no verified multimodal contract.",
            400,
            "unsupported_input_modality",
          ),
        );
        return;
      }

      let tools: ReturnType<typeof buildStepSdkTools>;
      try {
        tools = buildStepSdkTools(parsed, STEP_CLI_TOOL_SERVER);
      } catch (error) {
        if (!(error instanceof StepToolCatalogError)) throw error;
        // Name the numbers. Codex with many MCP servers flattens every remote tool into the function
        // catalog (measured on a real Codex 0.162.0 client: 1749 tools, 2.5 MB), and the shared
        // CLI-family ceiling is 128 tools / 2 MiB — the same bound `qoder`, `codebuddy` and `claude-cli`
        // enforce.
        const declared = parsed.context.tools?.length ?? 0;
        emit(
          refusal(
            `This request declares ${declared} tools, over the ${CODING_AGENT_TOOL_LIMITS.maxTools}-tool ceiling ` +
              `every CLI-backed provider shares. Codex flattens each MCP server's tools into this catalog, so an ` +
              `MCP-heavy setup reaches the ceiling; drop or disable MCP servers for this provider, or narrow the ` +
              `tool set in the request. Detail: ${error.message}`,
            400,
            "tool_catalog_invalid",
          ),
        );
        return;
      }

      let sessions: StepConversationHost;
      try { sessions = deps.openSession ?? poolFor(getConfigDir(), deps, sessionHandlers); }
      catch (error) { emit(mapSessionFailure(error)); return; }
      const namespace = ownedConversationNamespace(parsed, incoming, provider);
      const identified = ownedConversationHandle(parsed, incoming, provider);
      const headerlessEligible = !identified && namespace !== undefined
        && !incoming.headers.has("x-client-principal-id") && !incoming.headers.has("x-codex-parent-thread-id");
      const resumedHeaderless = headerlessEligible ? lookupHeaderlessStepHandle(namespace, parsed) : undefined;
      const retainSession = identified !== undefined || headerlessEligible;
      let ref: StepConversationRef = identified
        ? { handle: identified, sessionId: "" }
        : resumedHeaderless
          ? { handle: resumedHeaderless, sessionId: "" }
          : sessions.nextRef();

      const userText = pendingUserText(parsed);
      let session: StepConversationSession | undefined;
      const openBoundSession = async (target: StepConversationRef, existingOnly: boolean): Promise<StepConversationSession | undefined> => {
        const acquired = await sessions.open(target, { existingOnly, principalId: parsed._admissionPrincipalId });
        if (!acquired) return undefined;
        try {
          await acquired.handshake();
        } catch (error) {
          await acquired.close();
          throw error;
        }
        if (headerlessEligible && !boundHeaderlessCleanup.has(acquired)) {
          boundHeaderlessCleanup.add(acquired);
          acquired.onExit?.(() => forgetHeaderlessStepHandle(target.handle), "cleanup");
        }
        return acquired;
      };
      try {
        const acquired = await openBoundSession(ref, userText === undefined);
        if (!acquired) {
          emit(noUserText());
          return;
        }
        session = acquired;
      } catch (error) {
        emit(mapSessionFailure(error));
        return;
      }

      const makeTurnEmit = (activeRef: StepConversationRef) => {
        if (!headerlessEligible || !namespace) return emit;
        let emittedText = "";
        const emittedToolIds: string[] = [];
        return (event: AdapterEvent) => {
          if (event.type === "text_delta") emittedText += event.text;
          else if (event.type === "tool_call_start") emittedToolIds.push(event.id);
          else if (event.type === "done") {
            forgetHeaderlessStepHandle(activeRef.handle);
            if (emittedToolIds.length > 0) {
              for (const callId of emittedToolIds) rememberHeaderlessStepTool(namespace, callId, activeRef.handle);
            } else if (event.stopReason === "stop") {
              rememberHeaderlessStepReply(namespace, parsed, emittedText, activeRef.handle);
            }
          }
          emit(event);
        };
      };

      const runLocked = async (activeRef: StepConversationRef, activeSession: StepConversationSession, verifyResumed: boolean): Promise<"ok" | "stale"> => {
        let outcome: "ok" | "stale" = "ok";
        await withConversationLock(activeRef.handle, async () => {
          if (verifyResumed && namespace && lookupHeaderlessStepHandle(namespace, parsed) !== activeRef.handle) {
            outcome = "stale";
            return;
          }
          await driveTurn(parsed, incoming, makeTurnEmit(activeRef), {
            sessions,
            session: activeSession,
            ref: activeRef,
            tools,
            userText,
            headerlessHandle: headerlessEligible ? activeRef.handle : undefined,
            setTimer: deps.setTimeout ?? setTimeout,
            clearTimer: deps.clearTimeout ?? clearTimeout,
          });
        });
        return outcome;
      };

      try {
        const status = await runLocked(ref, session, resumedHeaderless !== undefined);
        if (status === "stale") {
          session = undefined;
          if (userText === undefined) { emit(noUserText()); return; }
          ref = sessions.nextRef();
          const fresh = await openBoundSession(ref, false);
          if (!fresh) { emit(noUserText()); return; }
          session = fresh;
          await runLocked(ref, session, false);
        }
      } catch (error) {
        if (error instanceof ConversationQueueFullError) {
          emit(
            refusal(error.message, 409, "step_cli_conversation_busy", "rate_limit_error", true),
          );
          return;
        }
        emit(mapSessionFailure(error));
        if (session) {
          forgetHeaderlessStepHandle(ref.handle);
          await session.close();
        }
      } finally {
        if (!retainSession && session) {
          forgetHeaderlessStepHandle(ref.handle);
          await session.close();
        }
      }
    },
  };
}

// Open a query, retrying only while the runtime reports its single slot is still busy. Every other
// failure propagates immediately: a capability or transport problem must not be turned into three silent
// attempts.
async function startQueryWithBusyRetry(
  session: StepConversationSession,
  options: { model: string | undefined; maxThinkingTokens: number | undefined; sdkTools: readonly unknown[]; streamingInput: boolean },
  signal: AbortSignal | undefined,
  onWrite?: () => void,
  delay: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<{ queryId: string; sessionId: string } | undefined> {
  let attempt = 0;
  while (!signal?.aborted) {
    try {
      return await session.startQuery(options, onWrite);
    } catch (error) {
      const busy = error instanceof StepSessionError && error.code === "step_cli_session_busy";
      if (!busy || attempt >= STEP_CLI_QUERY_RETRY_DELAYS_MS.length) throw error;
      if (signal?.aborted) return;
      await delay(STEP_CLI_QUERY_RETRY_DELAYS_MS[attempt]!);
      attempt += 1;
    }
  }
}

function noUserText(): AdapterEvent {
  return refusal(
    "StepCode carries conversation history inside its own process, so a turn must end with either user text or a tool result.",
    400,
    "step_cli_no_user_text",
  );
}

function emitPreDispatchAbort(emit: (event: AdapterEvent) => void): void {
  emit({ type: "error", message: "StepCode turn was aborted before start.", retryable: false });
}

async function flushLateStepToolCalls(
  session: StepConversationSession,
  sessions: StepConversationHost,
  ref: StepConversationRef,
  emittedBatch: readonly StepHeldTool[],
  lateBatch: readonly StepHeldTool[],
  results: readonly (ReturnType<typeof latestToolResult>)[],
  emit: (event: AdapterEvent) => void,
): Promise<boolean> {
  const activeCtx = activeQueryContext(session);
  if (!activeCtx || lateBatch.length === 0) return false;
  for (const [index, call] of emittedBatch.entries()) {
    const delivered = session.resolveHeldToolResult(
      { id: call.frameId, method: "sdk_tool.invoke" } as StepFrame,
      results[index]!,
    );
    if (!delivered) {
      emit(refusal("The held StepCode tool call expired before the tool result arrived; StepCode only waits two minutes for one.", 504, "step_cli_tool_result_too_late", "upstream_error"));
      await session.close();
      return true;
    }
  }
  for (const call of lateBatch) sessions.rememberHeldTool(ref, call);
  for (const call of activeCtx.lateCalls.splice(0)) {
    emit({ type: "tool_call_start", id: call.callId, name: call.name });
    emit({ type: "tool_call_delta", arguments: JSON.stringify(call.input) });
    emit({ type: "tool_call_end" });
  }
  emit({ type: "done", stopReason: "tool_use", providerState: continuationFor(ref, session.sessionId) });
  return true;
}

async function driveTurn(
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
  context: {
    sessions: StepConversationHost;
    session: StepConversationSession;
    ref: StepConversationRef;
    tools: ReturnType<typeof buildStepSdkTools>;
    userText: string | undefined;
    headerlessHandle?: string;
    setTimer: typeof setTimeout;
    clearTimer: typeof clearTimeout;
  },
): Promise<void> {
  if (incoming.abortSignal?.aborted) return emitPreDispatchAbort(emit);
  const { sessions, session, ref, tools, headerlessHandle, setTimer, clearTimer } = context;
  const closeOwnedSession = async (): Promise<void> => {
    if (headerlessHandle) forgetHeaderlessStepHandle(headerlessHandle);
    await session.close();
  };
  const batch: StepHeldTool[] = [];
  for (let call = sessions.takeHeldTool(ref); call; call = sessions.takeHeldTool(ref)) batch.push(call);
  const held = batch[0];
  const catalogKey = JSON.stringify(tools.sdkTools);
  if (batch.some(call => call.queryId !== currentQuery(session) || call.catalogKey !== catalogKey)) {
    emit(refusal("The held StepCode call belongs to a different query or tool catalog.", 409, "step_cli_tool_owner_mismatch"));
    await closeOwnedSession();
    return;
  }
  const activeCtx = activeQueryContext(session);
  const lateIds = new Set(activeCtx?.lateCalls.map(call => call.callId) ?? []);
  const emittedBatch = batch.filter(call => !lateIds.has(call.callId));
  const lateBatch = batch.filter(call => lateIds.has(call.callId));
  const results = emittedBatch.map(call => latestToolResult(parsed, call.callId));
  const continuedQuery = emittedBatch.length > 0 && results.every(Boolean);
  const userText = continuedQuery ? undefined : context.userText;
  if (!continuedQuery && (!userText || results.some(Boolean))) {
    for (const call of batch) sessions.rememberHeldTool(ref, call);
    emit(results.some(Boolean)
      ? refusal("Return all pending StepCode tool results together.", 400, "step_cli_incomplete_tool_results")
      : noUserText());
    return;
  }
  if (headerlessHandle) forgetHeaderlessStepHandle(headerlessHandle);
  if (continuedQuery && await flushLateStepToolCalls(session, sessions, ref, emittedBatch, lateBatch, results, emit)) {
    return;
  }
  if (held && !continuedQuery) {
    endTurn(session);
    forgetQuery(session);
    for (const call of batch) {
      session.resolveHeldToolResult(
        { id: call.frameId, method: "sdk_tool.invoke" } as StepFrame,
        { content: [{ type: "text", text: "" }], isError: true },
      );
    }
    await session.interrupt(held.queryId);
    await session.endInput(held.queryId);
  }

  let settle!: () => void;
  const done = new Promise<void>(resolve => {
    settle = resolve;
  });
  beginTurn(session, {
    ref,
    pool: sessions,
    emit,
    settle,
    emittedNames: tools.emittedNameMap,
    catalogKey,
    requireToolCall: tools.requireToolCall,
    ...(continuedQuery && held ? { queryId: held.queryId } : {}),
  });

  for (const [index, call] of emittedBatch.entries()) {
    if (!continuedQuery) break;
    const delivered = session.resolveHeldToolResult(
      { id: call.frameId, method: "sdk_tool.invoke" } as StepFrame,
      results[index]!,
    );
    if (!delivered) {
      endTurn(session);
      emit(
        refusal(
          "The held StepCode tool call expired before the tool result arrived; StepCode only waits two minutes for one.",
          504,
          "step_cli_tool_result_too_late",
          "upstream_error",
        ),
      );
      await session.close();
      return;
    }
  }

  let queryId: string | undefined;
  let deadlineTimer: unknown;
  try {
    if (!continuedQuery) {
      const maxThinkingTokens = stepThinkingTokens(parsed);
      const started = await startQueryWithBusyRetry(session, {
        model: stepModelId(parsed.modelId),
        maxThinkingTokens,
        sdkTools: tools.sdkTools,
        streamingInput: true,
      }, incoming.abortSignal, isNewReasoningLevel(parsed.options.reasoning)
        ? () => incoming.onReasoningLog?.(typeof maxThinkingTokens === "number"
          ? { effectiveEffort: "high", wireField: "thinking_budget", wireValue: maxThinkingTokens }
          : { effectiveEffort: "default" })
        : undefined);
      if (!started) {
        endTurn(session);
        settle();
        return emitPreDispatchAbort(emit);
      }
      queryId = started.queryId;
      rememberQuery(session, queryId);
      if (!incoming.abortSignal?.aborted) {
        await session.sendInput(queryId, composePrompt(parsed, userText ?? ""));
      }
    }
  } catch (error) {
    endTurn(session);
    settle();
    emit(mapSessionFailure(error));
    await session.close();
    return;
  }

  // The turn owns the response until it settles: text, a captured tool call, a completion, the
  // client's abort, or the hard deadline. Returning before that leaves the stream without a
  // terminal event; never returning would hold the conversation lock forever.
  const exited = Promise.withResolvers<void>();
  let childExited = false;
  const detach = session.onExit?.(() => { childExited = true; exited.resolve(); }, "child");
  const heartbeat = setInterval(() => {
    if (currentTurn(session)) emit({ type: "heartbeat" });
  }, 5000);
  try {
    await Promise.race([
      done,
      exited.promise,
      abortSignal(incoming),
      new Promise<void>(resolve => {
        deadlineTimer = setTimer(resolve, STEP_CLI_TERMINAL_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearInterval(heartbeat);
    detach?.();
    clearTimer(deadlineTimer as never);
  }
  if (currentTurn(session) && childExited) {
    endTurn(session);
    forgetQuery(session);
    emit(mapSessionFailure(new StepSessionError("StepCode exited before the turn settled.")));
    void closeOwnedSession().catch(() => {});
    return;
  }
  if (currentTurn(session) === undefined) return;

  // The turn is still registered, so nothing terminated it: either the client aborted, or the CLI
  // went quiet.
  endTurn(session);
  emit({
    type: "error",
    message: "The StepCode turn ended without a terminal event.",
    status: 502,
    errorType: "upstream_error",
    code: "step_cli_turn_abandoned",
    retryable: true,
  });
  settle();
  if (queryId) {
    await session.interrupt(queryId);
    if (session.closed) return;
  }
  await session.close();
}

export { clearStepCliSessions };

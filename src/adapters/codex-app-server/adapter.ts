/**
 * Separate `Codex (App Server)` (`codex-app-server`) ProviderAdapter speaking official
 * `codex app-server` JSON-RPC over stdio.
 *
 * Completely independent from `OpenAI (Codex OAuth)` (`openai-codex`):
 * - Uses isolated named `CODEX_HOME` profiles (`profiles.ts`), never `~/.codex` or `auth.json` pool.
 * - Enforces the D8 SIWC no-account-rotation guard (`policy.ts`) before spawning any child.
 * - `runTurn`-only; all failures use fixed proxy wording (`retryable: false`) so child stderr and
 *   internal error text never reach the client.
 */
import {
  codexAppServerFailure, createTurnOutput, invalidRequest, isRecord, MAX_HELD_OUTPUT_EVENTS, MAX_HELD_OUTPUT_CODE_UNITS,
  type CodexAppServerFailureCode, type ErrorEvent,
} from "./turn-output";

import { MIXED_INPUT_REFUSAL } from "./dynamic-tools";
import { CodexTurn, parkedTurns } from "./parked-turn";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { retainedEventCodeUnits } from "../run-turn-queue";
import {
  CODEX_APP_SERVER_INSTALL_HINT,
  readCodexAppServerExecutable,
  resolveCodexAppServerBinary,
} from "./binary";
import {
  CodexAppServerCleanupError,
  CodexAppServerClient,
  CodexAppServerRpcError,
  CodexAppServerTimeoutError,
  type CodexAppServerSpawn,
  type CodexTurnWorkspace,
} from "./client";
import {
  codexAppServerTurnPolicyRefusal,
  type CodexAppServerSelectionMode,
  type CodexAppServerSelectionTrigger,
} from "./policy";
import {
  InvalidProviderEgressError,
  getCodexAppServerProfile,
  getSelectedCodexAppServerProfile,
  type CodexAppServerProfile,
} from "./profiles";
import {
  CODEX_FRAME_REFUSAL,
  CodexAppServerInputError,
  buildCodexTurnPlan,
  codexTurnFrameBytes,
  modelMediaRefusal,
  type CodexTurnPlan,
} from "./input";
import {
  MAX_APP_SERVER_FRAME_BYTES,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  buildServerRequestDeclineFrame,
  extractConfiguredMcpServerNames,
  extractDiscoveredSkillPaths,
} from "./protocol";

/** Identity URL only: the transport is stdio JSON-RPC and this URL is never fetched. */
export const CODEX_APP_SERVER_IDENTITY_URL = "https://developers.openai.com/codex/app-server";

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const INTERRUPT_SETTLE_MS = 3_000;
export { codexAppServerFailure, MAX_HELD_OUTPUT_CODE_UNITS, MAX_HELD_OUTPUT_EVENTS, type CodexAppServerFailureCode } from "./turn-output";

/**
 * An app-server that predates a native input or turn option rejects `turn/start` as invalid. The
 * request is never resent without it, because that would answer a different question.
 */
function turnStartRejection(error: unknown, plan: CodexTurnPlan): ErrorEvent | undefined {
  if (!(error instanceof CodexAppServerRpcError)) return undefined;
  if (error.rpcCode !== RPC_INVALID_PARAMS && error.rpcCode !== RPC_INVALID_REQUEST) return undefined;
  if (!plan.carriesMedia && !plan.carriesOptions) return undefined;
  const reason = `JSON-RPC ${error.rpcCode} ${error.rpcCode === RPC_INVALID_PARAMS ? "Invalid params" : "Invalid Request"}`;
  return plan.carriesMedia
    ? invalidRequest("unsupported_input_modality", `The installed codex app-server rejected the turn's native media input (${reason}). Update the Codex CLI or remove the attachments.`)
    : invalidRequest("unsupported_capability", `The installed codex app-server rejected the turn options (${reason}). Update the Codex CLI or remove the options.`);
}

function classifyRpcFailure(error: unknown): CodexAppServerFailureCode {
  if (error instanceof CodexAppServerTimeoutError) return "codex_app_server_timeout";
  if (error instanceof CodexAppServerRpcError) {
    if (error.rpcCode === -32000 || error.rpcCode === 401) return "codex_app_server_auth_required";
    if (error.rpcCode === 429) return "codex_app_server_rate_limited";
  }
  return "codex_app_server_protocol";
}

export interface CodexAppServerAdapterDeps {
  configDir?: string;
  profilesRoot?: string;
  defaultCodexHome?: string;
  /** Explicit manually selected profile name; falls back to persisted manual selection. */
  profileName?: string;
  selectionMode?: CodexAppServerSelectionMode;
  candidateProfiles?: readonly string[];
  triggeredBy?: CodexAppServerSelectionTrigger;
  allowOpenAiCodexPoolFallback?: boolean;
  resolveBinary?: () => string | undefined;
  spawn?: CodexAppServerSpawn;
  createWorkspace?: () => Promise<CodexTurnWorkspace>;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  turnTimeoutMs?: number;
}

export function createCodexAppServerAdapter(
  provider: OcxProviderConfig,
  deps: CodexAppServerAdapterDeps = {},
): ProviderAdapter {
  const resolveBinary = deps.resolveBinary ?? (() => resolveCodexAppServerBinary(deps.hostEnv ?? process.env));
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;

  return {
    name: "codex-app-server",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || CODEX_APP_SERVER_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield codexAppServerFailure("codex_app_server_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;

      const selectedProfileName = deps.profileName ?? getSelectedCodexAppServerProfile({ configDir: deps.configDir });
      let profile: CodexAppServerProfile | undefined;
      if (selectedProfileName) {
        try {
          profile = getCodexAppServerProfile(selectedProfileName, {
            configDir: deps.configDir,
            profilesRoot: deps.profilesRoot,
            defaultCodexHome: deps.defaultCodexHome,
          });
        } catch {
          profile = undefined;
        }
      }

      const policyRefusal = codexAppServerTurnPolicyRefusal({
        authKind: profile?.authKind ?? "unknown",
        selectionMode: deps.selectionMode ?? "manual",
        profileName: selectedProfileName,
        candidateProfiles: deps.candidateProfiles,
        triggeredBy: deps.triggeredBy,
        allowOpenAiCodexPoolFallback: deps.allowOpenAiCodexPoolFallback,
      });
      if (policyRefusal) {
        emit({
          type: "error",
          status: policyRefusal.status,
          errorType: policyRefusal.errorType,
          code: policyRefusal.code,
          message: policyRefusal.message,
          retryable: false,
        });
        return;
      }

      let plan: CodexTurnPlan;
      try {
        plan = buildCodexTurnPlan(parsed);
      } catch (error) {
        if (!(error instanceof CodexAppServerInputError)) throw error;
        emit(invalidRequest(error.code, error.message));
        return;
      }

      if (!profile) {
        emit(codexAppServerFailure("codex_app_server_profile_unavailable"));
        return;
      }

      // A live RPC never becomes history just because more messages followed its result.
      const results = plan.tools?.results;
      if (parsed.context.messages.some(message => message.role === "toolResult"
        && !results?.has(message.toolCallId) && parkedTurns.hasOutstanding(message.toolCallId))) {
        emit(invalidRequest("unsupported_capability", MIXED_INPUT_REFUSAL));
        return;
      }
      if (plan.tools?.results.size) {
        return parkedTurns.resume(plan.tools, profile.name, incoming, emit);
      }
      const binary = resolveBinary();
      const executable = binary ? readCodexAppServerExecutable(binary) : undefined;
      if (!executable) {
        emit(codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT));
        return;
      }

      await driveTurn(executable, profile, parsed, plan, incoming, emit);
    },
  };

  async function driveTurn(
    binary: string,
    profile: CodexAppServerProfile,
    parsed: OcxParsedRequest,
    plan: CodexTurnPlan,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void> {
    let client: CodexAppServerClient;
    try {
      client = await CodexAppServerClient.spawn({
        binary,
        profile,
        provider,
        configDir: deps.configDir,
        hostEnv: deps.hostEnv,
        clientVersion: deps.clientVersion,
        spawn: deps.spawn,
        createWorkspace: deps.createWorkspace,
      });
    } catch (error) {
      if (error instanceof InvalidProviderEgressError) {
        emit(codexAppServerFailure("codex_app_server_invalid_proxy"));
        return;
      }
      emit(codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT));
      return;
    }

    const tools = plan.tools;
    let toolResponse: Promise<void> | undefined;
    let startingThread = false;
    const isolationRefusal = () => invalidRequest("unsupported_capability",
      "The installed Codex CLI did not confirm isolated dynamic tools. Update the CLI or remove tools.");
    // Reject early requests until turn/start has established the authoritative turn id.
    if (tools) client.onToolCall(id => {
      if (!client.writeFrame(buildServerRequestDeclineFrame(id, "item/tool/call"))) {
        finish({ event: codexAppServerFailure("codex_app_server_protocol") });
      }
    });
    let settled = false;
    let cancelling = false;
    let interruptSent = false;
    let turnStarted = false;
    let threadId: string | undefined;
    let turnId: string | undefined;
    const readOutput = createTurnOutput();
    // Output waits for the turn/start result, so a rejection is always the first thing reported.
    let accepted = false;
    const earlyTerminals = new Map<string, AdapterEvent>();
    let sawOutput = false;
    const heldOutput: AdapterEvent[] = [];
    let heldCodeUnits = 0;
    const canHold = (event: AdapterEvent, id = ""): boolean => {
      heldCodeUnits += id.length + retainedEventCodeUnits(event);
      if (earlyTerminals.size + heldOutput.length < MAX_HELD_OUTPUT_EVENTS && heldCodeUnits <= MAX_HELD_OUTPUT_CODE_UNITS) {
        return true;
      }
      finish({ event: codexAppServerFailure("codex_app_server_protocol", "too much output before the turn was accepted") });
      return false;
    };
    const emitOutput = (event: AdapterEvent): void => {
      if (!accepted) {
        if (settled || !canHold(event)) return;
        heldOutput.push(event);
        return;
      }
      sawOutput = true;
      emit(event);
    };
    const acceptTurn = (result: Record<string, unknown>): void => {
      const turn = isRecord(result) && isRecord(result.turn) ? result.turn : undefined;
      if (accepted || settled || cancelling || typeof turn?.id !== "string" || !turn.id) return;
      if (turnId && turnId !== turn.id) {
        finish({ event: codexAppServerFailure("codex_app_server_protocol", "inconsistent turn id") });
        return;
      }
      accepted = true;
      turnId = turn.id;
      // A response held for a start failure can be committed now.
      emit({ type: "heartbeat", preflightReady: true });
      for (const event of heldOutput.splice(0)) {
        // The consumer can abort from inside its callback.
        if (cancelling || settled) return;
        emitOutput(event);
      }
    };
    let outcome: { event?: AdapterEvent; error?: unknown } | undefined;
    let resolveTurn!: () => void;
    const finished = new Promise<void>(resolve => { resolveTurn = resolve; });
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (result: { event?: AdapterEvent; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      outcome = result;
      resolveTurn();
    };

    const sendInterrupt = (): void => {
      if (settled || interruptSent || !threadId || !turnId) return;
      interruptSent = true;
      void client.interruptTurn(threadId, turnId, { timeoutMs: INTERRUPT_SETTLE_MS }).catch(() => {});
      timers.push(setTimeout(() => finish({}), INTERRUPT_SETTLE_MS));
    };

    const onAbort = (): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (threadId && turnId) {
        sendInterrupt();
      } else if (threadId && turnStarted) {
        timers.push(setTimeout(() => finish({}), INTERRUPT_SETTLE_MS));
      } else {
        finish({});
      }
    };

    const unsubscribeNotify = client.onNotification((method, params) => {
      if (settled || !threadId || !turnStarted) return;
      // Until turn/start identifies the isolated turn, no terminal notification is authoritative.
      // Keep the first terminal per candidate so a later foreign completion cannot erase it.
      if (tools && !accepted && !cancelling && (method === "turn/completed" || method === "error")) {
        if (!isRecord(params) || params.threadId !== threadId) return;
        const id = method === "turn/completed" && isRecord(params.turn) ? params.turn.id : params.turnId;
        if (typeof id !== "string" || !id.trim() || earlyTerminals.has(id)) return;
        const event = readOutput(method, params, threadId, id);
        if (event?.type !== "error" && event?.type !== "done") return;
        if (canHold(event, id)) earlyTerminals.set(id, event);
        return;
      }
      if (!turnId && isRecord(params) && params.threadId === threadId) {
        if (typeof params.turnId === "string" && params.turnId) {
          turnId = params.turnId;
          if (cancelling) sendInterrupt();
        } else if (method === "turn/started" && isRecord(params.turn) && typeof params.turn.id === "string" && params.turn.id) {
          turnId = params.turn.id;
          if (cancelling) sendInterrupt();
        }
      }
      // Output cannot be attributed until either a notification or turn/start identifies the turn.
      if (!turnId && method !== "turn/completed") return;
      const event = readOutput(method, params, threadId, turnId);
      if (!event) return;
      if (event.type === "done" || event.type === "error") {
        if (isRecord(params)) acceptTurn({ turn: params.turn });
        finish(cancelling ? {} : { event });
      } else if (!cancelling) {
        emitOutput(event);
      }
    });

    const unsubscribeDisconnect = client.onDisconnect(error => {
      if (settled) return;
      if (cancelling) {
        finish({});
        return;
      }
      // The client's own description of the exit: a code or signal, never child stderr.
      const detail = sawOutput
        ? "child exited before turn completed"
        : `child ended before any output: ${error.message}`;
      finish({ event: codexAppServerFailure("codex_app_server_protocol", detail) });
    });

    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    tools?.owner.signal.addEventListener("abort", onAbort, { once: true });
    if (incoming.abortSignal?.aborted || tools?.owner.signal.aborted) onAbort();
    timers.push(setTimeout(() => finish({ event: codexAppServerFailure("codex_app_server_timeout") }), turnTimeoutMs));

    const sendDecision = incoming.sendBudget?.reserveDispatch({
      sendClass: "transient",
      targetKey: CODEX_APP_SERVER_IDENTITY_URL,
    });
    if (sendDecision && !sendDecision.allowed) {
      finish({ error: new SendBudgetExhaustedError() });
    } else {
      const permit = sendDecision?.permit;
      const run = async (): Promise<void> => {
        try {
          if (settled) return;
          await client.initialize({ experimentalApi: !!tools, timeoutMs: Math.min(30_000, turnTimeoutMs), signal: incoming.abortSignal });
          if (settled || cancelling) return;

          // Fail-closed enumeration of profile/layered MCP servers and host skills before thread/start.
          const setupTimeoutMs = Math.min(30_000, turnTimeoutMs);
          const [configRes, skillsRes] = await Promise.all([
            client.readConfig({ timeoutMs: setupTimeoutMs, signal: incoming.abortSignal }),
            client.listSkills({ timeoutMs: setupTimeoutMs, signal: incoming.abortSignal }),
          ]);
          if (settled || cancelling) return;
          if (!isRecord(configRes) || !isRecord(configRes.config) || !isRecord(skillsRes) || !Array.isArray(skillsRes.data)) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "could not enumerate MCP servers and skills for lockdown") });
            return;
          }
          const disabledMcpServers = extractConfiguredMcpServerNames(configRes);
          const disabledSkillPaths = extractDiscoveredSkillPaths(skillsRes);

          if (plan.carriesMedia) {
            const modalities = await client.readModelInputModalities(parsed.modelId, {
              timeoutMs: setupTimeoutMs, signal: incoming.abortSignal,
            });
            if (settled || cancelling) return;
            const refused = modelMediaRefusal(plan, modalities);
            if (refused) {
              finish({ event: invalidRequest("unsupported_input_modality", refused) });
              return;
            }
          }

          const rawSystem = parsed.context.systemPrompt;
          const developerInstructions = Array.isArray(rawSystem)
            ? rawSystem.filter(Boolean).join("\n\n") || undefined
            : typeof rawSystem === "string" && rawSystem
              ? rawSystem
              : undefined;

          startingThread = true;
          const threadRes = await client.startThread(
            {
              model: parsed.modelId || undefined,
              developerInstructions,
              dynamicTools: tools?.specs,
              disabledMcpServers,
              disabledSkillPaths,
            },
            { timeoutMs: setupTimeoutMs, signal: incoming.abortSignal },
          );
          startingThread = false;
          if (tools && threadRes?.isolatedDynamicTools !== true) {
            finish({ event: isolationRefusal() });
            return;
          }
          const threadObj = isRecord(threadRes.thread) ? threadRes.thread : undefined;
          if (!threadObj || typeof threadObj.id !== "string" || !threadObj.id) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "thread/start returned no thread id") });
            return;
          }
          threadId = threadObj.id;
          if (settled || cancelling) return;

          // The thread id is known now, so measure the exact line before anything is sent.
          const turnParams = { threadId, ...plan.params };
          if (codexTurnFrameBytes(turnParams, client.nextRequestId) > MAX_APP_SERVER_FRAME_BYTES) {
            finish({ event: invalidRequest("unsupported_input_modality", CODEX_FRAME_REFUSAL) });
            return;
          }

          let beforeSendError: unknown;
          try {
            incoming.beforePhysicalSend?.();
          } catch (error) {
            beforeSendError = error;
          }
          if (beforeSendError !== undefined) {
            finish({ error: beforeSendError });
            return;
          }
          if (permit && !permit.use()) {
            finish({ error: new SendBudgetExhaustedError() });
            return;
          }
          incoming.onPhysicalSend?.({ ordinal: 1 });
          turnStarted = true;

          const turnRes = await client.startTurn(turnParams, {
            timeoutMs: Math.min(30_000, turnTimeoutMs),
            onResult: result => {
              acceptTurn(result);
              if (!tools || !accepted || settled || cancelling || !threadId || !turnId) return;
              const terminal = earlyTerminals.get(turnId);
              earlyTerminals.clear();
              if (terminal) {
                finish({ event: terminal });
                return;
              }
              // Transfer the listeners synchronously, before the next line in this stdout chunk.
              unsubscribeNotify();
              unsubscribeDisconnect();
              const custody = new CodexTurn(client, threadId, turnId, tools, profile.name, turnTimeoutMs, readOutput);
              toolResponse = custody.start(incoming, emit);
              finish({});
            },
          });
          const turnObj = isRecord(turnRes.turn) ? turnRes.turn : undefined;
          if (!turnObj || typeof turnObj.id !== "string" || !turnObj.id) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "turn/start returned no turn id") });
            return;
          }
          turnId = turnObj.id;
          if (cancelling) sendInterrupt();
        } catch (error) {
          if (cancelling || incoming.abortSignal?.aborted) {
            finish({});
          } else if (startingThread && tools && error instanceof CodexAppServerRpcError
            && (error.rpcCode === RPC_INVALID_PARAMS || error.rpcCode === RPC_INVALID_REQUEST)) {
            finish({ event: isolationRefusal() });
          } else {
            finish({
              event: (turnStarted ? turnStartRejection(error, plan) : undefined)
                ?? codexAppServerFailure(classifyRpcFailure(error)),
            });
          }
        }
      };

      const dispatchPromise = permit?.execute ? permit.execute(run) : run();
      void dispatchPromise.catch(error => finish({ error })).finally(() => permit?.release());
    }

    await finished;

    for (const timer of timers) clearTimeout(timer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    tools?.owner.signal.removeEventListener("abort", onAbort);
    if (toolResponse) return toolResponse;
    unsubscribeNotify();
    unsubscribeDisconnect();

    let cleanupError: unknown;
    try {
      await client.close();
    } catch (error) {
      cleanupError = error;
    }

    if (outcome?.error) throw outcome.error;
    const resultEvent = outcome?.event && !(cancelling && outcome.event.type === "error") ? outcome.event : undefined;
    if (resultEvent) emit(resultEvent);
    if (cleanupError) {
      if (resultEvent) {
        console.warn(cleanupError instanceof Error ? cleanupError.message : "Codex (App Server) cleanup failed.");
      } else if (cleanupError instanceof CodexAppServerCleanupError) {
        emit(codexAppServerFailure("codex_app_server_protocol", "cleanup unconfirmed"));
      } else {
        throw cleanupError;
      }
    }
  }
}

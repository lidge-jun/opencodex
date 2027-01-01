// Separate `Codex (App Server)` (`codex-app-server`) ProviderAdapter speaking official `codex app-server`
// JSON-RPC over stdio.
import { dirname } from "node:path";
import {
  classifyTurnError, codexAppServerFailure, createTurnOutput, invalidRequest, isRecord, MAX_HELD_OUTPUT_EVENTS, MAX_HELD_OUTPUT_CODE_UNITS,
  type CodexAppServerFailureCode, type ErrorEvent,
} from "./turn-output";

import { CodexTurn, parkedTurns, type EarlyFrame } from "./parked-turn";
import { markProxyError } from "../../lib/client-error-body";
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
  automatedCodexTurn, codexAppServerTurnPolicyRefusal,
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
  prepareCodexTurn, checkCodexFrame,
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
export { MAX_HELD_OUTPUT_CODE_UNITS, MAX_HELD_OUTPUT_EVENTS } from "./turn-output";

/** An app-server that predates a native input or turn option rejects `turn/start` as invalid. */
function turnStartRejection(error: unknown, plan: CodexTurnPlan): ErrorEvent | undefined {
  if (!(error instanceof CodexAppServerRpcError)) return undefined;
  if (classifyTurnError(error.data) !== "codex_app_server_protocol") return undefined;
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
    const classified = classifyTurnError(error.data);
    if (classified !== "codex_app_server_protocol") return classified;
    if (error.rpcCode === -32000) return "codex_app_server_auth_required";
    return classifyTurnError({ httpStatusCode: error.rpcCode });
  }
  return "codex_app_server_protocol";
}

interface CodexAppServerAdapterDeps {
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

function selectTurnProfile(deps: CodexAppServerAdapterDeps, incoming: IncomingMeta): CodexAppServerProfile | ErrorEvent {
  const automated = automatedCodexTurn(incoming);
  let selectedProfileName: string | undefined;
  try {
    selectedProfileName = deps.profileName ?? getSelectedCodexAppServerProfile({ configDir: deps.configDir });
  } catch {
    if (!automated) return codexAppServerFailure("codex_app_server_profile_unavailable");
  }
  let profile: CodexAppServerProfile | undefined;
  if (selectedProfileName) {
    try {
      profile = getCodexAppServerProfile(selectedProfileName, deps);
    } catch {
      profile = undefined;
    }
  }

  const policyRefusal = codexAppServerTurnPolicyRefusal({
    authKind: profile?.authKind ?? "unknown",
    selectionMode: automated ? "pool_failover" : deps.selectionMode ?? "manual",
    profileName: selectedProfileName,
    candidateProfiles: deps.candidateProfiles,
    triggeredBy: automated ? "error_failover" : deps.triggeredBy,
    allowOpenAiCodexPoolFallback: incoming.comboAttempt || deps.allowOpenAiCodexPoolFallback,
  });
  if (policyRefusal) {
    return markProxyError<ErrorEvent>({
      type: "error",
      status: policyRefusal.status,
      errorType: policyRefusal.errorType,
      code: policyRefusal.code,
      message: policyRefusal.message,
      retryable: false,
    }, undefined, policyRefusal.code);
  }
  return profile ?? codexAppServerFailure("codex_app_server_profile_unavailable");
}

class TurnProfileRefusal extends Error {
  constructor(readonly event: ErrorEvent) {
    super(event.message);
  }
}

function spawnFailure(error: unknown): ErrorEvent {
  if (error instanceof InvalidProviderEgressError) return codexAppServerFailure("codex_app_server_invalid_proxy");
  return codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT);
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

      const profile = selectTurnProfile(deps, incoming);
      if ("type" in profile) {
        emit(profile);
        return;
      }

      let plan: CodexTurnPlan;
      try {
        const prepared = prepareCodexTurn(parsed, provider);
        plan = prepared.plan;
        if (!plan.tools?.results.size && prepared.media.needsFit) await prepared.media.fit(incoming.abortSignal);
        if (incoming.abortSignal?.aborted || plan.tools?.owner.signal.aborted) return;
        checkCodexFrame(plan);
      } catch (error) {
        if (incoming.abortSignal?.aborted) return;
        if (!(error instanceof CodexAppServerInputError)) throw error;
        emit(invalidRequest(error.code, error.message));
        return;
      }

      const heartbeat = setInterval(() => {
        if (!incoming.abortSignal?.aborted && !plan.tools?.owner.signal.aborted) emit({ type: "heartbeat" });
      }, 15_000);
      try {
        if (plan.tools?.results.size) {
          await parkedTurns.resume(plan.tools, profile, incoming, emit);
          return;
        }
        const binary = resolveBinary();
        const executable = binary ? readCodexAppServerExecutable(binary) : undefined;
        if (!executable) {
          emit(codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT));
          return;
        }

        await driveTurn(executable, profile, parsed, plan, incoming, emit);
      } finally {
        clearInterval(heartbeat);
      }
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
        binary, profile, provider,
        configDir: deps.configDir,
        hostEnv: deps.hostEnv,
        clientVersion: deps.clientVersion,
        spawn: deps.spawn,
        createWorkspace: deps.createWorkspace,
        beforeSpawn: () => {
          const pinned = { ...deps, profileName: profile.name, profilesRoot: dirname(profile.codexHome) };
          const current = selectTurnProfile(pinned, incoming);
          if ("type" in current) throw new TurnProfileRefusal(current);
          profile = current;
        },
      });
    } catch (error) {
      emit(error instanceof TurnProfileRefusal ? error.event : spawnFailure(error));
      return;
    }

    const tools = plan.tools;
    let toolResponse: Promise<void> | undefined;
    let startingThread = false;
    const isolationRefusal = () => invalidRequest("unsupported_capability",
      "The installed Codex CLI did not confirm isolated dynamic tools. Update the CLI or remove tools.");
    let settled = false;
    let cancelling = false;
    let interruptSent = false;
    let turnStarted = false;
    let threadId: string | undefined;
    let turnId: string | undefined;
    const readOutput = createTurnOutput();
    // Output waits for the turn/start result, so a rejection is always the first thing reported.
    let accepted = false;
    const earlyFrames: EarlyFrame[] = [];
    let sawOutput = false;
    const heldOutput: AdapterEvent[] = [];
    let heldCodeUnits = 0;
    const canHold = (units: number): boolean => {
      heldCodeUnits += units;
      if (earlyFrames.length + heldOutput.length < MAX_HELD_OUTPUT_EVENTS && heldCodeUnits <= MAX_HELD_OUTPUT_CODE_UNITS) {
        return true;
      }
      finish({ event: codexAppServerFailure("codex_app_server_protocol", "too much output before the turn was accepted") });
      return false;
    };
    const emitOutput = (event: AdapterEvent): void => {
      if (!accepted) {
        if (settled || !canHold(retainedEventCodeUnits(event))) return;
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

    if (tools) client.onToolCall((rpcId, params) => {
      if (turnStarted && !settled && !cancelling) {
        if (canHold(JSON.stringify([rpcId, params]).length)) earlyFrames.push({ type: "StdoutToolCall", rpcId, params });
      } else if (!client.writeFrame(buildServerRequestDeclineFrame(rpcId, "item/tool/call"))) {
        finish({ event: codexAppServerFailure("codex_app_server_protocol") });
      }
    });

    const unsubscribeNotify = client.onNotification((method, params) => {
      if (settled || !threadId || !turnStarted) return;
      if (tools && !accepted && !cancelling) {
        if (isRecord(params) && params.threadId === threadId && canHold(method.length + JSON.stringify(params).length)) {
          earlyFrames.push({ type: "Notification", method, params });
        }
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
              // Transfer the listeners synchronously, before the next line in this stdout chunk.
              unsubscribeNotify();
              unsubscribeDisconnect();
              const custody = new CodexTurn(client, threadId, turnId, tools, profile, turnTimeoutMs, readOutput);
              toolResponse = custody.start(incoming, emit, earlyFrames);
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

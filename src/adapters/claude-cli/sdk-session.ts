import { spawnOwnedCli } from "../../runtime/owned-processes";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { win32 } from "node:path";
import type { OcxMessage } from "../../types";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { commandInvocation } from "../../lib/win-exec";
import { inspectBatchDispatcher } from "../coding-agent/batch-dispatcher";
import { isBatchDispatcher, resolveCodingAgentBinary, resolveProfileByBaseUrl } from "../coding-agent/profile";
import { redactSecrets } from "../coding-agent/turn-support";
import { CLAUDE_CLI_PROFILES, type ClaudeCliProfile } from "./profiles";
import {
  claimClaudeSession,
  scheduleWorkspaceRemovalOnClose,
  type ClaudeSessionWorkspace,
} from "./session-pool";


const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_INTERRUPT_GRACE_MS = 1_500;

import { LiveClaudeProcess } from "./live-session-process";
export { LiveClaudeProcess };
import { createSessionWorkspace } from "./session-workspace";
import { refuseLossyClaudeReplay, replayOptions, sessionFingerprint } from "./session-replay";
import { executeTurnOnProcess } from "./session-turn-execution";
import type { PersistentClaudeTurnInput } from "./session-contract";

export async function runPersistentClaudeTurn(input: PersistentClaudeTurnInput): Promise<void> {
  const { provider, parsed, incoming, emit, owner, toolBridge, stagedSystemPrompt, deps } = input;
  const spawnFn = deps.spawn ?? spawnOwnedCli;
  const timeoutMs = deps.timeoutMs ?? provider.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const reapTimeoutMs = deps.reapTimeoutMs ?? (killGraceMs * 2 + 250);
  const initializeTimeoutMs = deps.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const interruptGraceMs = deps.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
  const platform = deps.platform ?? process.platform;
  const setTimeoutFn = deps.setTimeout ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeout ?? clearTimeout;
  const writeToolBridgeFile = deps.writeToolBridgeFile ?? writeFile;

  if (incoming.abortSignal?.aborted) {
    emit({ type: "error", message: "Coding-agent turn was aborted before start." });
    return;
  }

  const profile = resolveProfileByBaseUrl(CLAUDE_CLI_PROFILES, provider.baseUrl) as ClaudeCliProfile | undefined;
  if (!profile) {
    emit({
      type: "error",
      message: "Provider base URL is not a canonical region destination; the credential was not sent.",
      status: 400,
      errorType: "invalid_request_error",
      code: "non_canonical_destination",
      retryable: false,
    });
    return;
  }

  const binary = resolveCodingAgentBinary(profile, deps.which);
  if (!binary) {
    emit({
      type: "error",
      message: `${profile.label} CLI not found on PATH. Install it with: ${profile.installHint}`,
      status: 500,
      errorType: "upstream_error",
      code: "cli_not_found",
      retryable: false,
    });
    return;
  }

  const fingerprint = sessionFingerprint(input, binary);
  const nonDeveloperMessages = parsed.context.messages.filter(m => m.role !== "developer");
  const claimed = claimClaudeSession<LiveClaudeProcess>(owner, fingerprint, nonDeveloperMessages);

  const wireToolNames = toolBridge?.acceptWireToolNames
    ? new Set(toolBridge.emittedNameMap.values())
    : undefined;
  const allowedToolNames = toolBridge ? new Set(toolBridge.emittedNameMap.keys()) : undefined;
  const { vendorNameByWire, historyCharLimit } = replayOptions(input);

  let sendOrdinal = 0;

  const attemptTurn = async (
    mode:
      | { kind: "live"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[]; live: LiveClaudeProcess }
      | { kind: "resume"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[] }
      | { kind: "fresh" },
    allowLiveFallback: boolean,
    allowResumeFallback: boolean,
  ): Promise<{ retryResume?: true; retryFresh?: true }> => {
    let workspace: ClaudeSessionWorkspace;
    if (mode.kind === "fresh") {
      // Claiming the session retained its original prefix and deadline for retries.
      if (claimed && refuseLossyClaudeReplay(input)) return {};
      const staged = await createSessionWorkspace(stagedSystemPrompt, toolBridge, writeToolBridgeFile);
      if (!staged.ok) {
        emit(staged.error);
        return {};
      }
      workspace = staged.workspace;
    } else {
      workspace = mode.workspace;
    }

    const initialSessionId = mode.kind === "fresh" ? randomUUID() : mode.sessionId;
    let liveProc: LiveClaudeProcess | undefined = mode.kind === "live" ? mode.live : undefined;
    let keepWorkspace = false;
    let keepLive = false;
    let reapFailed = false;
    let producer: { close(): void } | undefined;
    let permit: SingleUseDispatchPermit | undefined;

    try {
      if (mode.kind !== "live") {
        const args = input.buildArgs(profile, parsed, provider, workspace.promptFile, {
          persistent: true,
          ...(mode.kind === "resume" ? { resumeSessionId: initialSessionId } : { sessionId: initialSessionId }),
          autoCompactWindow: input.autoCompactWindow,
        });
        if (platform === "win32" && isBatchDispatcher(binary) && args.includes("")) {
          const verdict = inspectBatchDispatcher(binary, deps.readDispatcher);
          if (!verdict.preservesEmptyArguments) {
            const natives = profile.binaryCandidates.map(candidate => `${candidate}.exe`).join(" or ");
            const cause = verdict.reason === "powershell_hop"
              ? "forwards arguments through PowerShell, which drops the empty values"
              : verdict.reason === "indirect_launch"
                ? "hands off to another launcher that could not be checked for the empty values"
                : "could not be read completely to confirm it keeps the empty values";
            emit({
              type: "error",
              message: `${profile.label} CLI resolved to the batch dispatcher ${win32.basename(binary)}, which ${cause} this provider passes for tool and settings isolation. Put the CLI's native executable (${natives}) on PATH.`,
              status: 500,
              errorType: "upstream_error",
              code: "cli_dispatcher_drops_empty_args",
              retryable: false,
            });
            return {};
          }
        }
        if (toolBridge && workspace.mcpConfigPath) {
          args.push(
            toolBridge.allowedToolsFlag ?? "--allowedTools",
            [...toolBridge.emittedNameMap.keys()].join(","),
            "--mcp-config",
            workspace.mcpConfigPath,
          );
        }

        if (incoming.abortSignal?.aborted) {
          emit({ type: "error", message: "Coding-agent turn was aborted before start.", retryable: false });
          return {};
        }

        const env = input.buildEnv(profile, "", { resume: mode.kind === "resume" });
        const invocation = commandInvocation(binary, args, platform, { env });
        const detached = platform !== "win32";
        let child: ChildProcess;
        try {
          child = spawnFn(invocation.file, invocation.args, {
            ...invocation.options,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            ...(detached ? { detached: true } : {}),
          });
        } catch (err) {
          emit({
            type: "error",
            message: redactSecrets(err instanceof Error ? err.message : String(err), profile.tokenEnv, ""),
            status: 500,
            errorType: "upstream_error",
            code: "cli_spawn_failed",
            retryable: false,
          });
          return {};
        }

        input.onChildSpawned?.(child);

        liveProc = new LiveClaudeProcess({
          child,
          detached,
          signalProcessGroup: !deps.spawn,
          platform,
          killGraceMs,
          reapTimeoutMs,
          sessionId: initialSessionId,
          trackProcess: !deps.spawn,
          killWindowsTreeFn: deps.killWindowsProcessTree,
          setTimeoutFn,
          clearTimeoutFn,
        });

        try {
          await liveProc.initialize(initializeTimeoutMs, incoming.abortSignal);
        } catch (err) {
          await liveProc.release().catch(() => { reapFailed = true; });
          if (incoming.abortSignal?.aborted) {
            emit({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
            return {};
          }
          const processError = liveProc.getProcessError();
          if (processError) {
            emit({
              type: "error",
              message: `${profile.label} CLI failed to start: ${redactSecrets(processError.message, profile.tokenEnv, "")}`,
              status: 500,
              errorType: "upstream_error",
              code: "cli_spawn_failed",
              retryable: false,
            });
            return {};
          }
          if (mode.kind === "resume" && allowResumeFallback) {
            return { retryFresh: true };
          }
          emit({
            type: "error",
            message: redactSecrets(
              `Claude CLI initialize failed: ${err instanceof Error ? err.message : String(err)}`,
              profile.tokenEnv,
              "",
            ),
            status: 502,
            errorType: "upstream_error",
            code: "protocol_error",
            retryable: false,
          });
          return {};
        }
      }

      if (incoming.abortSignal?.aborted) {
        emit({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
        return {};
      }

      // Reserve send budget & report physical send right before writing the user prompt frame,
      // so a local `--resume` initialize failure never burns a send permit.
      const ordinal = ++sendOrdinal;
      producer = incoming.sendBudget?.beginSpendProducer?.();
      const decision = incoming.sendBudget?.reserveDispatch({
        sendClass: ordinal === 1 ? "initial" : "transient",
        targetKey: `${provider.adapter}|${profile.canonicalBaseUrl}|${parsed.modelId}`,
      });
      if (decision && !decision.allowed) throw new SendBudgetExhaustedError();
      permit = decision?.allowed ? decision.permit : undefined;
      incoming.beforePhysicalSend?.();
      if (permit && !permit.use()) throw new SendBudgetExhaustedError();
      incoming.onPhysicalSend?.({ ordinal });

      const result = await executeTurnOnProcess({
        liveProc: liveProc!,
        mode,
        workspace,
        profile,
        parsed,
        incoming,
        emit,
        owner,
        fingerprint,
        nonDeveloperMessages,
        toolBridge,
        wireToolNames,
        allowedToolNames,
        vendorNameByWire,
        historyCharLimit,
        timeoutMs,
        interruptGraceMs,
        setTimeoutFn,
        clearTimeoutFn,
        structuredOutput: input.structuredOutput,
        classifyFailure: input.classifyFailure,
        onCliOutputError: input.onCliOutputError,
        onRateLimitEvent: input.onRateLimitEvent,
        allowLiveFallback: mode.kind === "live" && allowLiveFallback,
        allowResumeFallback: mode.kind === "resume" && allowResumeFallback,
        poolOptions: deps,
      });
      keepWorkspace = result.keepWorkspace;
      keepLive = result.keepLive;
      return {
        ...(result.retryResume ? { retryResume: true } : {}),
        ...(result.retryFresh ? { retryFresh: true } : {}),
      };
    } finally {
      try { permit?.release(); }
      finally {
        try { producer?.close(); }
        finally {
          if (!keepLive && liveProc) {
            await liveProc.release().catch(() => { reapFailed = true; });
          }
          if (!keepWorkspace) {
            if (reapFailed && liveProc) {
              scheduleWorkspaceRemovalOnClose(liveProc, workspace);
            } else if (!reapFailed) {
              await workspace.remove().catch(() => {});
            }
          }
        }
      }
    }
  };

  if (claimed?.reaping) {
    try {
      await claimed.reaping;
    } catch {
      if (claimed.reapingLive) scheduleWorkspaceRemovalOnClose(claimed.reapingLive, claimed.workspace);
      await attemptTurn({ kind: "fresh" }, false, false);
      return;
    }
  }

  if (claimed?.live && claimed.live.isAlive()) {
    const liveOutcome = await attemptTurn(
      {
        kind: "live",
        sessionId: claimed.sessionId,
        workspace: claimed.workspace,
        deltaMessages: claimed.deltaMessages,
        live: claimed.live,
      },
      true,
      false,
    );
    if (liveOutcome.retryResume) {
      const resumeOutcome = await attemptTurn(
        {
          kind: "resume",
          sessionId: claimed.sessionId,
          workspace: claimed.workspace,
          deltaMessages: claimed.deltaMessages,
        },
        false,
        true,
      );
      if (resumeOutcome.retryFresh) {
        await attemptTurn({ kind: "fresh" }, false, false);
      }
    }
    return;
  }

  if (claimed) {
    const outcome = await attemptTurn(
      {
        kind: "resume",
        sessionId: claimed.sessionId,
        workspace: claimed.workspace,
        deltaMessages: claimed.deltaMessages,
      },
      false,
      true,
    );
    if (outcome.retryFresh) {
      await attemptTurn({ kind: "fresh" }, false, false);
    }
    return;
  }

  await attemptTurn({ kind: "fresh" }, false, false);
}

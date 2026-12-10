import {
  ACP_AUTH_REQUIRED,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  acpTerminal,
  agyDisabledTools,
  classifyFrame,
  initializeFrame,
  mapAcpUsage,
  mapAcpUsageUpdate,
  methodNotFoundFrame,
  permissionCancelledFrame,
  sessionCancelFrame,
  sessionNewFrame,
  sessionPromptFrame,
  setConfigOptionFrame,
  type JsonRpcId,
} from "../adapters/agy-acp/acp";
import {
  AGY_ACP_MIN_VERSION,
  AGY_INSTALL_HINT,
  MAX_AGY_VERSION_OUTPUT_LENGTH,
  probeAgyVersion,
  readAgyExecutable,
  type AgyVersionProbe,
} from "../adapters/agy-acp/binary";
import { agyAcpNetworkEnv, agyAcpProbeEnv, InvalidProviderEgressError } from "../adapters/agy-acp/env";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import {
  currentSelection,
  effortLabels,
  findSelector,
  matchValue,
  parseConfigOptions,
  type AcpConfigOption,
} from "../adapters/agy-acp/options";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import {
  AgyAcpCleanupError,
  AgyAcpTreeCleanupError,
  agySpawnCreatedNoProcess,
  createTurnWorkspace,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
  type TurnWorkspace,
} from "../adapters/agy-acp/process";
import {
  AGY_ACP_QUOTA_EXHAUSTED_CODE,
  AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  AcpQuotaBannerGate,
} from "../adapters/agy-acp/quota-banner";
import { trackAgyChild } from "../adapters/agy-acp/shutdown";
import { createHarnessFailureScanner } from "../adapters/agy-acp/stderr";
import { getConfigDir } from "../config/paths";
import type { OcxProviderConfig } from "../types/provider";
import type { OcxUsage } from "../types/request";
import { DEFAULT_DELEGATION_TIMEOUT_MS, DEFAULT_MAX_CONCURRENT_TASKS, resolveDelegationBinary, type ResolvedAgyDelegationConfig } from "./config";
import { captureGitStatusSnapshot, diffGitStatusSnapshots, type GitStatusSnapshot, type RunGitStatus } from "./git-evidence";
import { buildDelegationPrompt, extractAgentReport, MAX_OUTPUT_CHARS, validateTaskRequest } from "./prompt";
import type { AgyDelegationStatus, AgyDelegationTaskRequest, AgyDelegationTaskResult } from "./types";
import { validateAuthorizedWorkspace, type WorkspaceFs } from "./workspace";

const AGY_DELEGATION_ARGS = ["acp", "--sandbox"] as const;
const VERSION_TIMEOUT_MS = 10_000;
const CANCEL_GRACE_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

export interface AgyDelegationLimiter {
  tryAcquire(limit: number): (() => void) | null;
  activeCount(): number;
}

export function createAgyDelegationLimiter(): AgyDelegationLimiter {
  let active = 0;
  return {
    tryAcquire(limit: number): (() => void) | null {
      const cap = Math.max(1, limit);
      if (active >= cap) return null;
      active++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
      };
    },
    activeCount: () => active,
  };
}

const defaultLimiter = createAgyDelegationLimiter();

export interface AgyDelegationRunOptions {
  config: ResolvedAgyDelegationConfig;
  configDir?: string;
  hostBinaryPath?: string;
  extraAllowedWorkspaces?: readonly string[];
  providerEgress?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
}

export interface AgyDelegationDeps {
  spawn?: AgyAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  createTempWorkspace?: () => Promise<TurnWorkspace>;
  reap?: (child: AgyAcpChild, immediate: boolean) => Promise<void>;
  platform?: NodeJS.Platform;
  workspaceFs?: WorkspaceFs;
  runGitStatus?: RunGitStatus;
  limiter?: AgyDelegationLimiter;
  clientVersion?: string;
  env?: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
}

function makeFailureResult(
  startedAt: number,
  status: AgyDelegationStatus,
  code: string,
  message: string,
  extra?: {
    summary?: string;
    gitDiff?: ReturnType<typeof diffGitStatusSnapshots>;
    toolCallsObserved?: number;
    permissionRefusals?: number;
    outputTruncated?: boolean;
    model?: string;
    cliVersion?: string;
    usage?: OcxUsage;
  },
): AgyDelegationTaskResult {
  const gitDiff = extra?.gitDiff ?? { gitRepo: false, changedFiles: [], changedFilesStatus: "unavailable" as const };
  const summary = extra?.summary ?? message;
  return {
    status,
    summary,
    changedFiles: gitDiff.changedFiles,
    observed: {
      gitRepo: gitDiff.gitRepo,
      changedFiles: gitDiff.changedFiles,
      changedFilesStatus: gitDiff.changedFilesStatus,
      toolCallsObserved: extra?.toolCallsObserved ?? 0,
      permissionRefusals: extra?.permissionRefusals ?? 0,
      verificationExecutedByOpenCodex: false,
    },
    agentReported: extractAgentReport(extra?.summary ?? ""),
    diagnostics: {
      code,
      message,
      outputTruncated: extra?.outputTruncated ?? false,
      ...(extra?.model ? { model: extra.model } : {}),
      ...(extra?.cliVersion ? { cliVersion: extra.cliVersion } : {}),
    },
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(extra?.usage ? { usage: extra.usage } : {}),
  };
}

async function runDelegationVersionProbe(
  binary: string,
  makeTempWorkspace: () => Promise<TurnWorkspace>,
  spawnChild: AgyAcpSpawn,
  reapChild: (child: AgyAcpChild, immediate: boolean) => Promise<void>,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let tempWorkspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let closed = false;
  let version: string | undefined;
  try {
    tempWorkspace = await makeTempWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) {
      throw new Error("Version probe cancelled before spawn");
    }
    const probe = spawnChild(executable.path, ["--version"], {
      cwd: tempWorkspace.dir,
      env: agyAcpProbeEnv(tempWorkspace),
    });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = agySpawnCreatedNoProcess(probe, error);
        finish();
      });
      probe.once("close", (code: number | null) => {
        closed = true;
        finish(code);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) {
        out = undefined;
        return;
      }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) {
          out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
        }
      });
      stderr.on("data", () => { /* discard raw stderr */ });
      stdin.on("error", () => { /* ignore pipe error */ });
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch {
    /* probe failed */
  } finally {
    if (tempWorkspace) {
      let retainWorkspace = false;
      if (child && !spawnFailed && !(closed && platform === "win32")) {
        try {
          await reapChild(child, true);
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainWorkspace = true;
            if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") {
              version = undefined;
            }
          }
        }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!retainWorkspace) {
        await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
      }
    }
  }
  return signal?.aborted ? undefined : version;
}

/**
 * Execute one explicit, opt-in delegated task through the unmodified official Antigravity CLI (`agy acp --sandbox`).
 * Separate from OpenCodex's `antigravity-acp` model-routing adapter.
 */
export async function runAgyDelegatedTask(
  rawRequest: AgyDelegationTaskRequest,
  options: AgyDelegationRunOptions,
  deps: AgyDelegationDeps = {},
): Promise<AgyDelegationTaskResult> {
  const startedAt = Date.now();
  const platform = deps.platform ?? process.platform;
  const configDir = options.configDir ?? getConfigDir();

  if (!options.config.enabled) {
    return makeFailureResult(
      startedAt,
      "invalid_request",
      "delegation_disabled",
      "Antigravity task delegation is disabled. Enable it explicitly with `ocx agy-task enable --workspace <path>`.",
    );
  }

  const validatedTask = validateTaskRequest(rawRequest);
  if (!validatedTask.ok) {
    return makeFailureResult(startedAt, "invalid_request", "invalid_task_request", validatedTask.message);
  }
  const request = validatedTask.request;

  const mergedAllowed = [...options.config.allowedWorkspaces, ...(options.extraAllowedWorkspaces ?? [])];
  const workspaceResult = await validateAuthorizedWorkspace(request.workspace, mergedAllowed, {
    configDir,
    platform,
    fs: deps.workspaceFs,
  });
  if (!workspaceResult.ok) {
    return makeFailureResult(startedAt, "invalid_request", workspaceResult.code, workspaceResult.message);
  }

  const limiter = deps.limiter ?? defaultLimiter;
  const maxConcurrent = options.config.maxConcurrentTasks || DEFAULT_MAX_CONCURRENT_TASKS;
  const releaseSlot = limiter.tryAcquire(maxConcurrent);
  if (!releaseSlot) {
    return makeFailureResult(
      startedAt,
      "busy",
      "delegation_busy",
      `Antigravity task delegation concurrency limit (${maxConcurrent}) reached. Retry after an active task finishes.`,
    );
  }

  try {
    if (options.signal?.aborted) {
      return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before starting.");
    }

    const tracked = new WeakMap<AgyAcpChild, () => void>();
    const spawnChild: AgyAcpSpawn = (binary, args, spawnOptions) => {
      const child = (deps.spawn ?? defaultAgyAcpSpawn)(binary, args, spawnOptions);
      if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackAgyChild(child));
      return child;
    };
    const reapChild = async (child: AgyAcpChild, immediate: boolean): Promise<void> => {
      await (deps.reap
        ? deps.reap(child, immediate)
        : reapProcessTree(child, {
          graceMs: immediate ? 0 : KILL_GRACE_MS,
          reapTimeoutMs: REAP_TIMEOUT_MS,
          platform,
        }));
      tracked.get(child)?.();
      tracked.delete(child);
    };
    const makeTempWorkspace = deps.createTempWorkspace ?? (() => createTurnWorkspace(configDir));

    const binary = deps.resolveBinary
      ? deps.resolveBinary()
      : resolveDelegationBinary({
        hostBinaryPath: options.hostBinaryPath,
        configBinaryPath: options.config.binaryPath,
        env: deps.env,
        which: deps.which,
      });
    if (!binary) {
      return makeFailureResult(startedAt, "unavailable", "agy_binary_missing", AGY_INSTALL_HINT);
    }
    const initialExec = readAgyExecutable(binary);
    if (!initialExec) {
      return makeFailureResult(startedAt, "unavailable", "agy_binary_unreadable", AGY_INSTALL_HINT);
    }

    const probeVersion = deps.probeVersion ?? ((target, signal) =>
      probeAgyVersion(target, bin => runDelegationVersionProbe(bin, makeTempWorkspace, spawnChild, reapChild, platform, signal)));
    const version = await probeVersion(initialExec.path, options.signal);
    if (options.signal?.aborted) {
      return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled during CLI verification.");
    }
    if (!version.ok) {
      const detail = version.reason === "too_old"
        ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required; found ${version.version}.`
        : "The Antigravity CLI version could not be verified.";
      return makeFailureResult(startedAt, "unavailable", "agy_version_unsupported", detail);
    }

    let tempWorkspace: TurnWorkspace;
    try {
      tempWorkspace = await makeTempWorkspace();
    } catch {
      return makeFailureResult(startedAt, "unavailable", "agy_temp_workspace_failed", "Could not create a private temporary directory for Antigravity CLI.");
    }

    let retainTempWorkspace = false;
    let beforeGit: GitStatusSnapshot | null = null;
    let child: AgyAcpChild | undefined;
    let spawnFailed = false;
    let childClosed = false;

    try {
      const executable = readAgyExecutable(binary);
      if (options.signal?.aborted) {
        return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.");
      }
      if (!executable || executable.identity !== initialExec.identity) {
        return makeFailureResult(startedAt, "unavailable", "agy_binary_changed", "The Antigravity CLI executable changed during startup.");
      }

      let childEnv: Record<string, string>;
      try {
        childEnv = agyAcpNetworkEnv(tempWorkspace, options.providerEgress, deps.env);
      } catch (error) {
        if (error instanceof InvalidProviderEgressError) {
          return makeFailureResult(startedAt, "invalid_request", "agy_invalid_proxy", "The Antigravity proxy configuration is invalid.");
        }
        throw error;
      }

      beforeGit = await captureGitStatusSnapshot(workspaceResult.workspacePath, deps.runGitStatus);
      if (options.signal?.aborted) {
        return makeFailureResult(startedAt, "cancelled", "agy_delegation_cancelled", "The delegated task was cancelled before launch.");
      }

      try {
        child = spawnChild(executable.path, [...AGY_DELEGATION_ARGS], {
          cwd: workspaceResult.workspacePath,
          env: childEnv,
        });
      } catch {
        return makeFailureResult(startedAt, "unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
      }

      const activeChild = child;
      const timeoutMs = request.timeoutMs ?? options.config.defaultTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
      const outcome = await driveDelegationSession({
        child: activeChild,
        workspacePath: workspaceResult.workspacePath,
        workspaceName: workspaceResult.workspaceName,
        request,
        cliVersion: version.version,
        clientVersion: deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
        timeoutMs,
        signal: options.signal,
        onProgress: options.onProgress,
        onSpawnNoProcess: () => { spawnFailed = true; },
        onChildClosed: () => { childClosed = true; },
      });

      const leaderAlreadyExited = childClosed || activeChild.exitCode !== null || activeChild.signalCode !== null;
      const shouldReap = !spawnFailed && !(leaderAlreadyExited && platform === "win32");
      if (shouldReap) {
        try {
          const immediate = outcome.status === "cancelled" || outcome.status === "timed_out";
          await reapChild(activeChild, immediate);
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainTempWorkspace = true;
            if (outcome.status === "completed") {
              const afterGit = await captureGitStatusSnapshot(workspaceResult.workspacePath, deps.runGitStatus);
              const gitDiff = diffGitStatusSnapshots(beforeGit, afterGit);
              return makeFailureResult(
                startedAt,
                "failed",
                "agy_cleanup_unconfirmed",
                error.message,
                {
                  summary: outcome.outputText || error.message,
                  gitDiff,
                  toolCallsObserved: outcome.toolCallsObserved,
                  permissionRefusals: outcome.permissionRefusals,
                  outputTruncated: outcome.outputTruncated,
                  model: outcome.selectedModel,
                  cliVersion: version.version,
                  usage: outcome.usage,
                },
              );
            }
          } else {
            throw error;
          }
        }
      }

      const afterGit = await captureGitStatusSnapshot(workspaceResult.workspacePath, deps.runGitStatus);
      const gitDiff = diffGitStatusSnapshots(beforeGit, afterGit);
      const summary = outcome.outputText || outcome.message;
      return {
        status: outcome.status,
        summary,
        changedFiles: gitDiff.changedFiles,
        observed: {
          gitRepo: gitDiff.gitRepo,
          changedFiles: gitDiff.changedFiles,
          changedFilesStatus: gitDiff.changedFilesStatus,
          toolCallsObserved: outcome.toolCallsObserved,
          permissionRefusals: outcome.permissionRefusals,
          verificationExecutedByOpenCodex: false,
        },
        agentReported: extractAgentReport(outcome.outputText),
        diagnostics: {
          code: outcome.code,
          message: outcome.message,
          outputTruncated: outcome.outputTruncated,
          ...(outcome.selectedModel ? { model: outcome.selectedModel } : {}),
          cliVersion: version.version,
        },
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
      };
    } finally {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!retainTempWorkspace) {
        await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
      }
    }
  } finally {
    releaseSlot();
  }
}

interface SessionOutcome {
  status: AgyDelegationStatus;
  code: string;
  message: string;
  outputText: string;
  outputTruncated: boolean;
  toolCallsObserved: number;
  permissionRefusals: number;
  selectedModel?: string;
  usage?: OcxUsage;
}

async function driveDelegationSession(params: {
  child: AgyAcpChild;
  workspacePath: string;
  workspaceName: string;
  request: AgyDelegationTaskRequest;
  cliVersion: string;
  clientVersion: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
  onSpawnNoProcess: () => void;
  onChildClosed: () => void;
}): Promise<SessionOutcome> {
  const { child, workspacePath, workspaceName, request, cliVersion, clientVersion, timeoutMs, signal, onProgress } = params;
  const { stdin, stdout, stderr } = child;

  type Pending = "initialize" | "session/new" | "set_model" | "set_thought" | "prompt";
  const outstanding = new Map<JsonRpcId, Pending>();
  let nextId = 1;
  let sessionId: string | undefined;
  let state: AcpConfigOption[] = [];
  let selectedModel: string | undefined;
  let prompting = false;
  let settled = false;
  let sawFrame = false;
  let totalBytes = 0;
  let buffer = "";
  let outputText = "";
  let outputTruncated = false;
  let toolCallsObserved = 0;
  let permissionRefusals = 0;
  let provisionalUsage: OcxUsage | undefined;
  let promptReplyUsage: OcxUsage | undefined;
  let harnessFailed = false;
  let cancelPending: { status: "cancelled" | "timed_out"; code: string; message: string } | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;

  const appendOutput = (text: string): void => {
    if (!text || outputTruncated) return;
    if (outputText.length + text.length > MAX_OUTPUT_CHARS) {
      outputText += text.slice(0, MAX_OUTPUT_CHARS - outputText.length);
      outputTruncated = true;
      return;
    }
    outputText += text;
  };

  const output = new AcpTurnOutput((type, text) => {
    if (type === "text_delta") appendOutput(text);
  });
  const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
  const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));

  let resolveSession!: (outcome: SessionOutcome) => void;
  const done = new Promise<SessionOutcome>(resolve => { resolveSession = resolve; });

  const finish = (status: AgyDelegationStatus, code: string, message: string, flushGates = false): void => {
    if (settled) return;
    settled = true;
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    signal?.removeEventListener("abort", onCallerAbort);
    child.off("error", onChildError);
    child.off("close", onChildClose);
    stdout?.off("data", onStdoutData);
    stdout?.off("end", onStdoutEnd);
    if (flushGates) {
      invalidEnvelope.flush();
      quotaBanner.flush();
      output.flush();
    }
    const usage = promptReplyUsage ?? provisionalUsage;
    resolveSession({
      status,
      code,
      message,
      outputText,
      outputTruncated,
      toolCallsObserved,
      permissionRefusals,
      selectedModel,
      usage,
    });
  };

  const send = (frame: Record<string, unknown>): void => {
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      stdin.write(`${JSON.stringify(frame)}\n`);
    }
  };

  const sendRequest = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
    const id = nextId++;
    outstanding.set(id, kind);
    send(build(id));
  };

  const beginCancel = (status: "cancelled" | "timed_out", code: string, message: string): void => {
    if (settled || cancelPending) return;
    if (!sessionId || !prompting) {
      finish(status, code, message);
      return;
    }
    cancelPending = { status, code, message };
    send(sessionCancelFrame(sessionId));
    cancelTimer = setTimeout(() => finish(status, code, message), CANCEL_GRACE_MS);
  };

  const onCallerAbort = (): void => {
    beginCancel("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
  };

  const sendPrompt = (): void => {
    if (settled || !sessionId) return;
    const prompt = buildDelegationPrompt(request, workspaceName);
    const frame = sessionPromptFrame(nextId, sessionId, prompt);
    const line = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP frame limit.");
      return;
    }
    prompting = true;
    onProgress?.({ phase: "running", toolCallsObserved });
    sendRequest("prompt", id => sessionPromptFrame(id, sessionId!, prompt));
  };

  const afterModelSelected = (): void => {
    if (request.reasoningEffort) {
      const labels = effortLabels(request.reasoningEffort);
      const found = findSelector(state, "thought_level");
      if (!found.ok || !labels) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      const match = matchValue(found.selector.values, labels);
      if (!match.ok) {
        finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
        return;
      }
      if (currentSelection(found.selector)?.value !== match.value.value) {
        sendRequest("set_thought", id => setConfigOptionFrame(id, sessionId!, found.selector.id, match.value.value));
        return;
      }
    }
    sendPrompt();
  };

  const onReply = (kind: Pending, result: unknown, error?: { code?: unknown; signInRequired?: boolean }): void => {
    if (error) {
      if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) {
        finish("login_required", "agy_login_required", "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.");
        return;
      }
      const codeNum = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      finish("failed", "agy_acp_protocol", `${kind} failed${codeNum !== undefined ? ` (code ${codeNum})` : ""}.`);
      return;
    }
    const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
    if (kind === "initialize") {
      if (r.protocolVersion !== 1) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned an unsupported ACP protocol version.");
        return;
      }
      onProgress?.({ phase: "initializing", toolCallsObserved });
      sendRequest("session/new", id => sessionNewFrame(id, workspacePath, undefined, [], "session", cliVersion));
      return;
    }
    if (kind === "session/new") {
      if (typeof r.sessionId !== "string" || !r.sessionId) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI did not return a session identifier.");
        return;
      }
      sessionId = r.sessionId;
      const parsedState = parseConfigOptions(r.configOptions);
      state = parsedState ?? [];
      const modelSelector = findSelector(state, "model");
      if (modelSelector.ok) {
        selectedModel = currentSelection(modelSelector.selector)?.value;
      }
      if (request.model) {
        if (!modelSelector.ok) {
          finish("invalid_request", "agy_model_not_offered", "The Antigravity CLI did not expose a model selector.");
          return;
        }
        const matched = matchValue(modelSelector.selector.values, [request.model]);
        if (!matched.ok) {
          finish("invalid_request", "agy_model_not_offered", "The requested model is not offered by this Antigravity CLI.");
          return;
        }
        if (currentSelection(modelSelector.selector)?.value !== matched.value.value) {
          sendRequest("set_model", id => setConfigOptionFrame(id, sessionId!, modelSelector.selector.id, matched.value.value));
          return;
        }
      }
      afterModelSelected();
      return;
    }
    if (kind === "set_model") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting model.");
        return;
      }
      state = parsedState;
      const modelSelector = findSelector(state, "model");
      if (modelSelector.ok) {
        selectedModel = currentSelection(modelSelector.selector)?.value;
      }
      if (request.model) {
        const matched = modelSelector.ok ? matchValue(modelSelector.selector.values, [request.model]) : { ok: false as const };
        if (!matched.ok || selectedModel !== matched.value.value) {
          finish("failed", "agy_model_unconfirmed", "Antigravity CLI did not confirm the requested model.");
          return;
        }
      }
      afterModelSelected();
      return;
    }
    if (kind === "set_thought") {
      const parsedState = parseConfigOptions(r.configOptions);
      if (!parsedState) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned invalid config options after setting reasoning effort.");
        return;
      }
      state = parsedState;
      if (request.reasoningEffort) {
        const labels = effortLabels(request.reasoningEffort);
        const found = findSelector(state, "thought_level");
        const matched = found.ok && labels ? matchValue(found.selector.values, labels) : { ok: false as const };
        if (!found.ok || !matched.ok || currentSelection(found.selector)?.value !== matched.value.value) {
          finish("failed", "agy_effort_unconfirmed", "Antigravity CLI did not confirm the requested reasoning effort.");
          return;
        }
      }
      sendPrompt();
      return;
    }
    // prompt reply
    if (cancelPending) {
      finish(cancelPending.status, cancelPending.code, cancelPending.message, true);
      return;
    }
    promptReplyUsage = mapAcpUsage(r.usage) ?? promptReplyUsage;
    const terminal = acpTerminal(r.stopReason, signal?.aborted === true);
    if (terminal.kind === "aborted") {
      finish("cancelled", "agy_delegation_cancelled", "The delegated task was cancelled.");
      return;
    }
    if (terminal.kind === "refusal") {
      finish("failed", "agy_acp_refusal", "Antigravity refused the delegated task.", true);
      return;
    }
    if (terminal.kind === "error") {
      if (terminal.code === "agy_acp_cancelled" && permissionRefusals > 0) {
        finish(
          "permission_refused",
          "agy_permission_refused",
          "Antigravity requested interactive permission that was refused under headless delegation.",
          true,
        );
        return;
      }
      if (terminal.code === "agy_acp_turn_limit") {
        finish("failed", "agy_acp_turn_limit", "Antigravity reached its turn limit before completing the task.", true);
        return;
      }
      finish("failed", terminal.code, "Antigravity failed or cancelled the delegated task.", true);
      return;
    }
    if (!terminal.stopReason && invalidEnvelope.finish()) {
      finish("invalid_request", "agy_upstream_invalid_argument", "Antigravity CLI reported an invalid upstream request.");
      return;
    }
    if (!terminal.stopReason && quotaBanner.finishAsQuotaExhausted()) {
      finish("quota_exhausted", AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE);
      return;
    }
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    if (permissionRefusals > 0 && !outputText.trim()) {
      finish(
        "permission_refused",
        "agy_permission_refused",
        "Antigravity requested interactive permission that was refused under headless delegation.",
        true,
      );
      return;
    }
    finish("completed", "ok", "Antigravity completed the delegated task.", true);
  };

  const handleFrame = (raw: unknown): void => {
    const frame = classifyFrame(raw);
    if (frame.kind === "invalid") {
      finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      return;
    }
    if (frame.kind === "request") {
      if (frame.method === "session/request_permission") {
        permissionRefusals++;
        send(permissionCancelledFrame(frame.id));
        return;
      }
      send(methodNotFoundFrame(frame.id));
      return;
    }
    if (frame.kind === "response") {
      const kind = outstanding.get(frame.id);
      if (!kind) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted an unexpected JSON-RPC reply.");
        return;
      }
      outstanding.delete(frame.id);
      onReply(kind, frame.result, frame.error);
      return;
    }
    if (frame.method !== "session/update") return;
    const fParams = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!sessionId || fParams?.sessionId !== sessionId) return;
    const update = fParams.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      const parsedState = parseConfigOptions(update.configOptions);
      if (parsedState) state = parsedState;
      return;
    }
    if (!prompting) return;
    if (kind === "usage_update") {
      const nextUsage = mapAcpUsageUpdate(update, provisionalUsage);
      if (nextUsage) provisionalUsage = nextUsage;
      onProgress?.({ phase: "running", toolCallsObserved });
      return;
    }
    if (kind === "tool_call") {
      toolCallsObserved++;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      onProgress?.({ phase: "tool_call", toolCallsObserved });
      return;
    }
    if (kind === "tool_call_update") {
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      onProgress?.({ phase: "tool_update", toolCallsObserved });
      return;
    }
    if (kind === "agent_message_chunk") {
      const content = update.content;
      const text = typeof content === "string"
        ? content
        : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
          ? (content as { text: string }).text
          : "";
      if (text) invalidEnvelope.pushText(text);
      return;
    }
    if (kind === "agent_thought_chunk") {
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
    }
  };

  const flushLine = (rawLine: string): void => {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
      return;
    }
    const line = rawLine.trim();
    if (!line || settled) return;
    let parsedFrame: unknown;
    try {
      parsedFrame = JSON.parse(line);
    } catch {
      if (sawFrame || line.startsWith("{")) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      }
      return;
    }
    sawFrame = true;
    try {
      handleFrame(parsedFrame);
    } catch {
      finish("failed", "agy_acp_protocol", "Antigravity CLI frame handling failed.");
    }
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    if (agySpawnCreatedNoProcess(child, error)) params.onSpawnNoProcess();
    finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
  };

  const onChildClose = (code: number | null): void => {
    params.onChildClosed();
    if (settled) return;
    if (cancelPending) {
      finish(cancelPending.status, cancelPending.code, cancelPending.message, true);
      return;
    }
    flushLine(buffer);
    buffer = "";
    if (settled) return;
    if (harnessFailed) {
      finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
      return;
    }
    if (!stdin || !stdout || !stderr) {
      finish("unavailable", "agy_spawn_failed", AGY_INSTALL_HINT);
      return;
    }
    if (permissionRefusals > 0) {
      finish(
        "permission_refused",
        "agy_permission_refused",
        "Antigravity exited after a permission request was refused.",
        true,
      );
      return;
    }
    finish(
      "failed",
      "agy_acp_protocol",
      `Antigravity CLI exited before completing the task${typeof code === "number" ? ` (exit code ${code})` : ""}.`,
    );
  };

  const onStdoutData = (chunk: string): void => {
    if (settled) return;
    totalBytes += Buffer.byteLength(chunk, "utf8");
    if (totalBytes > MAX_ACP_TOTAL_BYTES) {
      finish("failed", "agy_acp_output_limit", "Antigravity CLI stdout exceeded the per-task byte limit.");
      return;
    }
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      flushLine(line);
      if (settled) return;
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");
    }
  };

  const onStdoutEnd = (): void => {
    const tail = buffer;
    buffer = "";
    flushLine(tail);
    if (!settled) {
      finish("failed", "agy_acp_protocol", "Antigravity CLI stdout closed before completing the task.");
    }
  };

  turnTimer = setTimeout(() => {
    beginCancel("timed_out", "agy_delegation_timeout", `The delegated task exceeded the ${timeoutMs} ms timeout.`);
  }, timeoutMs);

  signal?.addEventListener("abort", onCallerAbort, { once: true });
  child.on("error", onChildError);
  child.on("close", onChildClose);
  if (!stdin || !stdout || !stderr) {
    return done;
  }
  child.on("error", () => { /* prevent unhandled error after settle */ });
  stdin.on("error", () => { /* ignore broken pipe */ });
  const scanStderr = createHarnessFailureScanner(() => {
    harnessFailed = true;
    finish("failed", "agy_acp_harness_failed", "The Antigravity CLI harness failed during the task.");
  });
  stderr.on("data", scanStderr);
  stdout.setEncoding("utf8");
  stdout.on("data", onStdoutData);
  stdout.on("end", onStdoutEnd);

  if (signal?.aborted) {
    onCallerAbort();
  } else {
    sendRequest("initialize", id => initializeFrame(id, clientVersion));
  }

  return done;
}

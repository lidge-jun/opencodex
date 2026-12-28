import { spawnOwnedCli } from "../../runtime/owned-processes";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { AdapterEvent, OcxAssistantContentPart, OcxAssistantMessage, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { commandInvocation } from "../../lib/win-exec";
import { isStandaloneBinary } from "../../lib/standalone";
import { modelRecordValue } from "../../reasoning-effort";
import { modelIdWithoutBracketSuffix } from "../../lib/model-suffix";
import { isTruncatedStopReason } from "../../responses/truncated-stop-reason";
import type { IncomingMeta } from "../base";
import { inspectBatchDispatcher } from "../coding-agent/batch-dispatcher";
import { killWindowsProcessTree } from "../coding-agent/process-tree";
import { isBatchDispatcher, resolveCodingAgentBinary, resolveProfileByBaseUrl } from "../coding-agent/profile";
import {
  CodingAgentProtocolError,
  CodingAgentStreamLimitError,
  MAX_STREAM_LINE_BYTES,
  MAX_STREAM_TOTAL_BYTES,
  MAX_TOOL_BLOCK_STARTS,
  mapStreamMessageToEvents,
  projectedHistoryCharLimit,
  releaseOpenToolBlocks,
  toolBridgeInitError,
  type StreamMessage,
  type StreamParseState,
} from "../coding-agent/protocol";
import {
  codeBuddyMcpInvocation,
  EXIT_DRAIN_MS,
  killOrphanedGroup,
  redactSecrets,
  type CodingAgentDeps,
  type CodingAgentFailure,
  type CodingAgentToolBridgeInput,
} from "../coding-agent/turn";
import type { CodeBuddyToolBridge } from "../codebuddy/tool-bridge";
import { CLAUDE_CLI_PROFILES, type ClaudeCliProfile } from "./profiles";
import {
  claimClaudeSession,
  getClaudeReplayHistories,
  keepClaudeFallbackHistory,
  matchesClaudeSession,
  keepClaudeSession,
  scheduleWorkspaceRemovalOnClose,
  sha256Hex,
  type ClaudeResumeOwner,
  type ClaudeSessionFingerprint,
  type ClaudeSessionHistory,
  type ClaudeSessionPoolOptions,
  type ClaudeSessionWorkspace,
  type LiveClaudeHandle,
} from "./session-pool";
import { trackClaudeChild } from "./shutdown";
import {
  buildStableClaudeConversationInput,
  buildStableClaudeDeltaInput,
  planClaudeReplay,
  hashCanonicalClaudeMessage,
} from "./stable-replay";
import {
  attachClaudeUsageDiagnostics,
  buildControlCancel,
  buildControlRequest,
  buildInitializeControlRequest,
  buildInterruptControlRequest,
  classifyClaudeInboundFrame,
  createClaudeTurnDiagnosticsState,
  handleInboundControlRequest,
  makeControlRequestId,
  observeClaudeDiagnosticsFrame,
  type ClaudeInboundFrame,
  type ClaudeSystemInitInfo,
} from "./stream-control";

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_INTERRUPT_GRACE_MS = 1_500;
const MAX_STDERR_BYTES = 8 * 1024;

export interface ClaudePersistentDeps extends CodingAgentDeps, ClaudeSessionPoolOptions {
  /** Timeout for the `control_request` `initialize` handshake (ms). */
  initializeTimeoutMs?: number;
  /** Grace window for `control_request` `interrupt` before forceful reap (ms). */
  interruptGraceMs?: number;
}

export interface PersistentClaudeTurnInput {
  provider: OcxProviderConfig;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  /** Returns the effective client-bound terminal after any adapter validation wrapper ran. */
  emit: (event: AdapterEvent) => AdapterEvent | void;
  owner: ClaudeResumeOwner;
  bridge: CodeBuddyToolBridge;
  toolBridge?: CodingAgentToolBridgeInput;
  stagedSystemPrompt: string;
  /** The structured-output wrapper withholds truncated text, so that checkpoint must not be kept. */
  structuredOutput?: boolean;
  effort?: string;
  autoCompactWindow?: number;
  /** Resolved multi-account profile identity so sessions never cross `CLAUDE_CONFIG_DIR` boundaries. */
  profileName?: string;
  profileConfigDir?: string;
  profileAuthority?: string;
  buildArgs: (
    profile: ClaudeCliProfile,
    parsed: OcxParsedRequest,
    provider: OcxProviderConfig,
    systemPromptFile: string,
    options: { persistent: true; sessionId?: string; resumeSessionId?: string; autoCompactWindow?: number },
  ) => string[];
  buildEnv: (profile: ClaudeCliProfile, apiKey: string, options?: { resume?: boolean }) => Record<string, string>;
  classifyFailure: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  onCliOutputError?: (message: string, rateLimitResetAt?: number) => void;
  onRateLimitEvent?: (frame: StreamMessage) => void;
  onChildSpawned?: (child: ChildProcess) => void;
  deps: ClaudePersistentDeps;
}

interface PendingControl {
  subtype: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Long-lived Claude Code CLI process speaking stream-json with bidirectional control requests.
 *
 * Maintains one continuous stdout NDJSON decoder across turns, answers CLI-originated
 * `control_request` frames (`can_use_tool`, `hook_callback`, `mcp_message`, etc.) fail-closed,
 * correlates outbound control requests (`initialize`, `interrupt`) by `request_id`, and reaps
 * the full process group cleanly on release.
 */
export class LiveClaudeProcess implements LiveClaudeHandle {
  private readonly child: ChildProcess;
  private readonly detached: boolean;
  private readonly signalProcessGroup: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly killGraceMs: number;
  private readonly reapTimeoutMs: number;
  private readonly killWindowsTreeFn: (pid: number) => void;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly untrackChild: () => void;
  private readonly processLifecycle: Promise<void>;

  private closed = false;
  private leaderExited = false;
  private killed = false;
  private killTimer?: ReturnType<typeof setTimeout>;
  private exitTimer?: ReturnType<typeof setTimeout>;
  private stdoutEnded = false;
  private processError?: Error;
  private stderrTail = "";
  private nextControlOrdinal = 0;
  private readonly pendingControls = new Map<string, PendingControl>();
  private releasePromise?: Promise<void>;

  private initValidated = false;
  private initInfo?: ClaudeSystemInitInfo;
  private lastInitMessage?: StreamMessage;
  private sessionId: string;

  private activeTurnHandler?: (frame: ClaudeInboundFrame) => void;
  private activeTurnEofHandler?: (err?: Error) => void;
  private activeAllowedToolNames?: ReadonlySet<string>;
  private turnTotalBytes = 0;

  private readonly decoder = new TextDecoder();
  private lineParts: string[] = [];
  private lineBytes = 0;

  constructor(options: {
    child: ChildProcess;
    detached: boolean;
    signalProcessGroup: boolean;
    platform: NodeJS.Platform;
    killGraceMs: number;
    reapTimeoutMs: number;
    sessionId: string;
    trackProcess: boolean;
    killWindowsTreeFn?: (pid: number) => void;
    setTimeoutFn?: typeof setTimeout;
    clearTimeoutFn?: typeof clearTimeout;
  }) {
    this.child = options.child;
    this.detached = options.detached;
    this.signalProcessGroup = options.signalProcessGroup;
    this.platform = options.platform;
    this.killGraceMs = options.killGraceMs;
    this.reapTimeoutMs = options.reapTimeoutMs;
    this.sessionId = options.sessionId;
    this.killWindowsTreeFn = options.killWindowsTreeFn ?? killWindowsProcessTree;
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.untrackChild = options.trackProcess ? trackClaudeChild(this.child) : () => {};

    this.child.once("exit", () => {
      const shouldSweepGroup = this.signalProcessGroup && this.detached && !this.leaderExited;
      const pid = this.child.pid;
      this.leaderExited = true;
      if (this.killTimer !== undefined) {
        this.clearTimeoutFn(this.killTimer);
        this.killTimer = undefined;
      }
      if (shouldSweepGroup && pid !== undefined) {
        // Also for a CLI that ended by itself. A helper left in the group would outlive it, and one that holds
        // stdout would keep the stream and the turn open. Synchronous with the exit event, never delayed.
        killOrphanedGroup(pid);
      }
      this.untrackChild();
      // A helper outside of the group can hold stdout for as long as it lives.
      if (!this.closed) {
        this.exitTimer = this.setTimeoutFn(() => {
          this.onStdoutEnd();
          try { this.child.stdout?.destroy(); } catch { /* already closed */ }
          try { this.child.stderr?.destroy(); } catch { /* already closed */ }
        }, EXIT_DRAIN_MS);
      }
    });

    this.processLifecycle = new Promise<void>(resolve => {
      const settle = (): void => {
        if (this.closed) return;
        this.closed = true;
        this.leaderExited = true;
        if (this.exitTimer !== undefined) this.clearTimeoutFn(this.exitTimer);
        if (this.killTimer !== undefined) {
          this.clearTimeoutFn(this.killTimer);
          this.killTimer = undefined;
        }
        this.untrackChild();
        this.rejectPendingControls(new Error("Claude exited before answering"));
        resolve();
      };
      this.child.once("error", err => {
        this.processError = err;
        if (this.child.pid === undefined) settle();
      });
      this.child.once("close", settle);
      if (this.child.exitCode !== null) settle();
    });

    this.child.stdin?.on("error", () => { /* EPIPE handled through EOF/close */ });
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      if (!chunk) return;
      if (chunk.length >= MAX_STDERR_BYTES) {
        this.stderrTail = chunk.slice(-MAX_STDERR_BYTES);
        return;
      }
      this.stderrTail += chunk;
      if (this.stderrTail.length > MAX_STDERR_BYTES) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_BYTES);
      }
    });

    const stdout = this.child.stdout;
    if (stdout) {
      stdout.on("data", (chunk: Uint8Array | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        this.onStdoutChunk(bytes);
      });
      stdout.on("end", () => {
        this.onStdoutEnd();
      });
      stdout.on("error", (err: Error) => {
        this.onStdoutFailure(err);
      });
    } else {
      this.stdoutEnded = true;
    }
  }

  whenClosed(): Promise<void> {
    return this.processLifecycle;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  isInitValidated(): boolean {
    return this.initValidated;
  }

  markInitValidated(): void {
    this.initValidated = true;
  }

  getLastInitMessage(): StreamMessage | undefined {
    return this.lastInitMessage;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  getProcessError(): Error | undefined {
    return this.processError;
  }

  getExitCode(): number | null {
    return this.child.exitCode;
  }

  isAlive(): boolean {
    const stdin = this.child.stdin;
    return !this.closed
      && !this.killed
      && !this.leaderExited
      && !this.stdoutEnded
      && this.child.exitCode === null
      && Boolean(stdin && !stdin.destroyed && !stdin.writableEnded);
  }

  supportsInterruptCancelQueued(): boolean {
    return this.initInfo?.supportsInterruptCancelQueued === true;
  }

  beginTurn(
    allowedToolNames: ReadonlySet<string> | undefined,
    onFrame: (frame: ClaudeInboundFrame) => void,
    onEof: (err?: Error) => void,
  ): void {
    this.turnTotalBytes = 0;
    this.activeAllowedToolNames = allowedToolNames;
    this.activeTurnHandler = onFrame;
    this.activeTurnEofHandler = onEof;
    if (this.stdoutEnded || this.closed) {
      onEof(this.processError);
    }
  }

  endTurn(): void {
    this.activeTurnHandler = undefined;
    this.activeTurnEofHandler = undefined;
    this.activeAllowedToolNames = undefined;
  }

  writeFrame(frame: Record<string, unknown>): boolean {
    return this.writeLine(JSON.stringify(frame));
  }

  writeLine(line: string): boolean {
    if (!this.isAlive() || !this.child.stdin) return false;
    try {
      this.child.stdin.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  }

  sendControl(
    request: Record<string, unknown>,
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<unknown> {
    if (abortSignal?.aborted) {
      return Promise.reject(new Error("Claude control request aborted"));
    }
    if (!this.isAlive()) {
      return Promise.reject(new Error("Claude is not running"));
    }
    const requestId = makeControlRequestId(++this.nextControlOrdinal);
    const subtype = typeof request.subtype === "string" ? request.subtype : "control";
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pendingControls.delete(requestId)) return;
        if (entry.timer) this.clearTimeoutFn(entry.timer);
        this.writeFrame(buildControlCancel(requestId));
        reject(new Error(`Control request aborted: ${subtype}`));
      };
      const cleanup = (): void => {
        abortSignal?.removeEventListener("abort", onAbort);
      };
      const entry: PendingControl = {
        subtype,
        resolve: value => {
          cleanup();
          resolve(value);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
      };
      entry.timer = this.setTimeoutFn(() => {
        if (!this.pendingControls.delete(requestId)) return;
        cleanup();
        this.writeFrame(buildControlCancel(requestId));
        reject(new Error(`Control request timeout: ${subtype}`));
      }, timeoutMs);
      (entry.timer as { unref?: () => void }).unref?.();
      abortSignal?.addEventListener("abort", onAbort, { once: true });
      this.pendingControls.set(requestId, entry);
      if (!this.writeFrame(buildControlRequest(requestId, request))) {
        this.pendingControls.delete(requestId);
        if (entry.timer) this.clearTimeoutFn(entry.timer);
        cleanup();
        reject(new Error("Claude is not running"));
      }
    });
  }

  async initialize(timeoutMs: number, abortSignal?: AbortSignal): Promise<unknown> {
    return this.sendControl(buildInitializeControlRequest(), timeoutMs, abortSignal);
  }

  async interrupt(timeoutMs: number): Promise<void> {
    if (!this.isAlive()) return;
    try {
      await this.sendControl(
        buildInterruptControlRequest(this.supportsInterruptCancelQueued() ? true : undefined),
        timeoutMs,
      );
    } catch {
      /* best effort interrupt */
    }
  }

  private signalChild(signal: "SIGTERM" | "SIGKILL"): void {
    const leaderAlive = !this.closed && !this.leaderExited
      && this.child.exitCode == null && this.child.signalCode == null;
    if (
      this.signalProcessGroup
      && this.detached
      && leaderAlive
      && typeof this.child.pid === "number"
      && this.child.pid > 0
    ) {
      try { process.kill(-this.child.pid, signal); } catch { /* group already gone */ }
    }
    if (leaderAlive) {
      try { this.child.kill(signal); } catch { /* already gone */ }
    }
  }

  private killTree(): ReturnType<typeof setTimeout> | undefined {
    if (this.killed || this.child.killed) return undefined;
    this.killed = true;
    // The pid of a CLI that has exited may belong to somebody else by now.
    if (this.leaderExited) return undefined;
    if (this.platform === "win32" && this.signalProcessGroup && this.child.pid !== undefined) {
      try {
        this.killWindowsTreeFn(this.child.pid);
        return undefined;
      } catch { /* fall back */ }
    }
    this.signalChild("SIGTERM");
    const timer = this.setTimeoutFn(() => {
      if (!this.closed && !this.leaderExited) this.signalChild("SIGKILL");
    }, this.killGraceMs);
    (timer as { unref?: () => void }).unref?.();
    this.killTimer = timer;
    return timer;
  }

  release(): Promise<void> {
    if (this.releasePromise) return this.releasePromise;
    this.endTurn();
    this.rejectPendingControls(new Error("Claude session closed"));
    this.releasePromise = (async () => {
      try { this.child.stdin?.end(); } catch { /* ignore */ }
      try { this.child.stdin?.destroy(); } catch { /* ignore */ }
      const killTimer = this.killTree();
      let reapTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.processLifecycle,
        new Promise<void>(resolve => {
          reapTimer = this.setTimeoutFn(resolve, this.reapTimeoutMs);
          (reapTimer as { unref?: () => void }).unref?.();
        }),
      ]);
      if (reapTimer) this.clearTimeoutFn(reapTimer);
      if (killTimer) this.clearTimeoutFn(killTimer);
      if (this.killTimer !== undefined) {
        this.clearTimeoutFn(this.killTimer);
        this.killTimer = undefined;
      }
      if (!this.closed && !this.leaderExited) {
        if (this.platform === "win32" && this.signalProcessGroup && this.child.pid !== undefined) {
          try { this.killWindowsTreeFn(this.child.pid); } catch { this.signalChild("SIGKILL"); }
        } else {
          this.signalChild("SIGKILL");
        }
      }
      try { this.child.stdout?.destroy(); } catch { /* ignore */ }
      try { this.child.stderr?.destroy(); } catch { /* ignore */ }
      if (this.closed) {
        this.untrackChild();
        return;
      }
      throw new Error("Claude CLI process could not be reaped before the reap timeout.");
    })();
    return this.releasePromise;
  }

  private rejectPendingControls(error: Error): void {
    for (const [id, entry] of [...this.pendingControls]) {
      this.pendingControls.delete(id);
      if (entry.timer) this.clearTimeoutFn(entry.timer);
      entry.reject(error);
    }
  }

  private onStdoutChunk(chunk: Uint8Array): void {
    if (this.stdoutEnded) return;
    if (this.activeTurnHandler) {
      this.turnTotalBytes += chunk.byteLength;
      if (this.turnTotalBytes > MAX_STREAM_TOTAL_BYTES) {
        this.onStdoutFailure(new CodingAgentStreamLimitError("Coding-agent stream exceeded the total byte ceiling"));
        return;
      }
    }
    try {
      this.consumeDecodedText(this.decoder.decode(chunk, { stream: true }));
    } catch (err) {
      this.onStdoutFailure(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onStdoutEnd(): void {
    if (this.stdoutEnded) return;
    try {
      this.consumeDecodedText(this.decoder.decode());
      const finalLine = this.lineParts.join("");
      this.lineParts = [];
      this.lineBytes = 0;
      if (finalLine.trim()) this.handleRawLine(finalLine);
    } catch (err) {
      this.onStdoutFailure(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.stdoutEnded = true;
    this.rejectPendingControls(new Error("Claude exited before answering"));
    const handler = this.activeTurnEofHandler;
    if (handler) handler();
  }

  private onStdoutFailure(error: Error): void {
    if (this.stdoutEnded) return;
    this.stdoutEnded = true;
    this.rejectPendingControls(error);
    const handler = this.activeTurnEofHandler;
    if (handler) handler(error);
  }

  private consumeDecodedText(text: string): void {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const part = text.slice(start, end);
      this.lineBytes += Buffer.byteLength(part);
      if (this.lineBytes > MAX_STREAM_LINE_BYTES) {
        throw new CodingAgentStreamLimitError("Coding-agent stream line exceeded the byte ceiling");
      }
      if (part) this.lineParts.push(part);
      if (newline < 0) break;
      const line = this.lineParts.join("");
      this.lineParts = [];
      this.lineBytes = 0;
      this.handleRawLine(line);
      start = newline + 1;
    }
  }

  private handleRawLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const snippet = trimmed.slice(0, 64).replace(/[\r\n]+/g, " ");
      throw new CodingAgentProtocolError(`Malformed stream-json frame received from coding-agent CLI: ${snippet}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      const snippet = trimmed.slice(0, 64).replace(/[\r\n]+/g, " ");
      throw new CodingAgentProtocolError(`Non-object stream-json frame received from coding-agent CLI: ${snippet}`);
    }

    const frame = classifyClaudeInboundFrame(parsed as StreamMessage);
    if (frame.kind === "control_response") {
      const pending = this.pendingControls.get(frame.requestId);
      if (pending) {
        this.pendingControls.delete(frame.requestId);
        if (pending.timer) this.clearTimeoutFn(pending.timer);
        if (frame.ok) pending.resolve(frame.response);
        else pending.reject(new Error(frame.error));
      }
      return;
    }
    if (frame.kind === "control_request") {
      const reply = handleInboundControlRequest(frame.requestId, frame.request, {
        activeTurn: Boolean(this.activeTurnHandler),
        allowedToolNames: this.activeAllowedToolNames,
      });
      this.writeFrame(reply);
      return;
    }
    if (frame.kind === "control_cancel_request") {
      return;
    }

    if (frame.kind === "message" && frame.message.type === "system" && frame.message.subtype === "init") {
      this.lastInitMessage = frame.message;
      const probe = createClaudeTurnDiagnosticsState();
      const obs = observeClaudeDiagnosticsFrame(frame.message, probe);
      if (obs.sessionId) this.sessionId = obs.sessionId;
      if (probe.init) this.initInfo = probe.init;
    }

    this.activeTurnHandler?.(frame);
  }
}

async function createSessionWorkspace(
  stagedSystemPrompt: string,
  toolBridge: CodingAgentToolBridgeInput | undefined,
  writeToolBridgeFile: typeof writeFile,
): Promise<{ ok: true; workspace: ClaudeSessionWorkspace } | { ok: false; error: Extract<AdapterEvent, { type: "error" }> }> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "ocx-claude-cli-session-"));
    const promptFile = join(dir, "system-prompt.txt");
    await writeFile(promptFile, stagedSystemPrompt, { encoding: "utf8", mode: 0o600, flag: "wx" });
    let mcpConfigPath: string | undefined;
    if (toolBridge) {
      if (toolBridge.tools.length === 0 || toolBridge.emittedNameMap.size === 0) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return {
          ok: false,
          error: {
            type: "error",
            message: "Coding-agent tool bridge was supplied without any isolated tools.",
            status: 500,
            errorType: "server_error",
            code: "tool_bridge_empty",
            retryable: false,
          },
        };
      }
      try {
        const catalogPath = join(dir, "catalog.json");
        mcpConfigPath = join(dir, "mcp.json");
        await writeToolBridgeFile(catalogPath, JSON.stringify(toolBridge.tools), { encoding: "utf8", mode: 0o600, flag: "wx" });
        await writeToolBridgeFile(
          mcpConfigPath,
          JSON.stringify({
            mcpServers: {
              [toolBridge.serverName]: {
                type: "stdio",
                command: process.execPath,
                args: toolBridge.standaloneEntrypoint
                  ? (isStandaloneBinary()
                    ? [toolBridge.standaloneEntrypoint, catalogPath]
                    : [toolBridge.serverModulePath, catalogPath])
                  : codeBuddyMcpInvocation(toolBridge.serverModulePath, catalogPath),
                defer_loading: false,
                alwaysLoad: true,
              },
            },
          }),
          { encoding: "utf8", mode: 0o600, flag: "wx" },
        );
      } catch {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return {
          ok: false,
          error: {
            type: "error",
            message: "Coding-agent tool bridge could not be staged securely.",
            status: 500,
            errorType: "server_error",
            code: "tool_bridge_setup_failed",
            retryable: false,
          },
        };
      }
    }
    const workspaceDir = dir;
    return {
      ok: true,
      workspace: {
        dir: workspaceDir,
        promptFile,
        mcpConfigPath,
        remove: () => rm(workspaceDir, { recursive: true, force: true }),
      },
    };
  } catch {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      error: {
        type: "error",
        message: "Claude Code system prompt could not be staged securely.",
        status: 500,
        errorType: "upstream_error",
        code: "system_prompt_staging_failed",
        retryable: false,
      },
    };
  }
}

type SynthesizedAssistantEntry =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; argParts: string[] };

function buildSynthesizedAssistantMessage(
  entries: ReadonlyArray<SynthesizedAssistantEntry>,
): OcxAssistantMessage {
  const content: OcxAssistantContentPart[] = [];
  for (const entry of entries) {
    if (entry.type === "text") {
      if (entry.text.length > 0) content.push({ type: "text", text: entry.text });
      continue;
    }
    let args: Record<string, unknown> = {};
    const raw = entry.argParts.join("");
    if (raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch { /* fallback empty */ }
    }
    content.push({ type: "toolCall", id: entry.id, name: entry.name, arguments: args });
  }
  return { role: "assistant", content, timestamp: 0 };
}

/** Persistent and stateless turns must agree on the assistant message a client replays. */
function createHistoryRecorder(messages: readonly OcxMessage[]) {
  const entries: SynthesizedAssistantEntry[] = [];
  let call: Extract<SynthesizedAssistantEntry, { type: "toolCall" }> | undefined;
  return {
    observe(event: AdapterEvent): void {
      if (event.type === "text_delta") {
        const last = entries.at(-1);
        if (last?.type === "text") last.text += event.text;
        else entries.push({ type: "text", text: event.text });
      } else if (event.type === "tool_call_start") {
        call = { type: "toolCall", id: event.id, name: event.name, argParts: [] };
      } else if (event.type === "tool_call_delta" && call) {
        call.argParts.push(event.arguments);
      } else if (event.type === "tool_call_end" && call) {
        entries.push(call);
        call = undefined;
      }
    },
    hashes: () => [...messages.map(hashCanonicalClaudeMessage), hashCanonicalClaudeMessage(buildSynthesizedAssistantMessage(entries))],
  };
}

function enrichFreshUserFrame(line: string, sessionId: string, uuid: string): string {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.type === "user") {
      return JSON.stringify({
        ...parsed,
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid,
      });
    }
  } catch { /* pass through */ }
  return line;
}

function sessionFingerprint(input: PersistentClaudeTurnInput, binary: string): ClaudeSessionFingerprint {
  const { parsed, bridge, stagedSystemPrompt } = input;
  return {
    modelId: parsed.modelId,
    effort: input.effort ?? "",
    thinkingKey: JSON.stringify({
      thinkingEnabled: parsed.options.thinkingEnabled ?? null,
      hideThinkingSummary: parsed.options.hideThinkingSummary ?? null,
    }),
    systemKey: sha256Hex(stagedSystemPrompt),
    toolsKey: sha256Hex(JSON.stringify({
      tools: bridge.tools,
      emitted: [...bridge.emittedNameMap],
      requireToolCall: bridge.requireToolCall,
      toolChoice: parsed.options.toolChoice ?? null,
    })),
    envKey: sha256Hex(JSON.stringify({
      binary,
      profileName: input.profileName ?? "default",
      configDir: input.profileConfigDir ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? "",
      profileAuthority: input.profileAuthority ?? "",
      autoCompactWindow: input.autoCompactWindow ?? null,
    })),
    ...(input.profileName ? { profileName: input.profileName } : {}),
  };
}

function replayOptions({ provider, parsed, toolBridge }: PersistentClaudeTurnInput) {
  const vendorNameByWire = toolBridge?.projectHistoryToolNames
    ? new Map([...toolBridge.emittedNameMap].map(([emitted, wire]) => [wire, emitted]))
    : undefined;

  const explicitWindow = modelRecordValue(provider.modelContextWindows, parsed.modelId);
  const suffixed1m = explicitWindow === undefined && /\[1m\]$/i.test(parsed.modelId) ? 1_000_000 : undefined;
  const baseModelId = modelIdWithoutBracketSuffix(parsed.modelId);
  const baseWindow = explicitWindow === undefined && suffixed1m === undefined && baseModelId !== parsed.modelId
    ? modelRecordValue(provider.modelContextWindows, baseModelId)
    : undefined;
  const historyCharLimit = projectedHistoryCharLimit(
    explicitWindow ?? suffixed1m ?? baseWindow ?? provider.contextWindow,
  );
  return { vendorNameByWire, historyCharLimit };
}

/** Protect prior history on fresh replay and record even the first owned stateless success. */
export function prepareClaudeReplay(
  input: PersistentClaudeTurnInput,
  beforeCheck: readonly (ClaudeSessionHistory | undefined)[] = [],
  canPersist = false,
): { matched?: ClaudeSessionHistory; observe?: (event: AdapterEvent) => void } {
  const { provider, parsed, owner, deps } = input;
  const current = getClaudeReplayHistories(owner);
  const [, session, detached] = current;
  const observedSession = session ?? detached;
  const resumable = canPersist ? session : undefined;
  const candidates = new Set([...current, ...beforeCheck]);
  candidates.delete(undefined);
  candidates.delete(resumable);
  // Leave the ordinary persistent path to claimClaudeSession's single prefix check.
  if (canPersist && !candidates.size) return {};
  const profile = resolveProfileByBaseUrl(CLAUDE_CLI_PROFILES, provider.baseUrl);
  const binary = profile && resolveCodingAgentBinary(profile, deps.which);
  if (!binary) return {};
  const fingerprint = sessionFingerprint(input, binary);
  const messages = parsed.context.messages.filter(message => message.role !== "developer");
  let matched: ClaudeSessionHistory | undefined;
  if (resumable && matchesClaudeSession(owner, fingerprint, messages, resumable)) return {};
  for (const candidate of candidates) {
    if (matchesClaudeSession(owner, fingerprint, messages, candidate)) {
      matched = candidate;
      break;
    }
  }
  if (canPersist) return { matched };
  const recorder = createHistoryRecorder(messages);
  return {
    matched,
    observe(event) {
      recorder.observe(event);
      if (event.type !== "done" || input.incoming.abortSignal?.aborted || owner.signal.aborted) return;
      try {
        const history = Object.freeze({
          fingerprint: Object.freeze(fingerprint),
          expectedHashes: Object.freeze(recorder.hashes()),
        });
        keepClaudeFallbackHistory(owner, history, deps, { observedSession });
      } catch { /* As with a persistent turn, never suppress a completed response if hashing fails. */ }
    },
  };
}

/** A fresh persistent session uses the same bounded replay as a stateless turn. */
export function refuseLossyClaudeReplay(input: PersistentClaudeTurnInput, busy = false): boolean {
  try {
    const { vendorNameByWire, historyCharLimit } = replayOptions(input);
    if (!planClaudeReplay(input.parsed, { vendorNameByWire, maxHistoryChars: historyCharLimit }).omitted) return false;
  } catch {
    input.emit({ type: "error", status: 502, errorType: "upstream_error", message: "Claude replay could not be prepared.", retryable: false });
    return true;
  }
  input.emit(busy
    ? { type: "error", status: 503, errorType: "server_error", code: "claude_transcript_check_busy",
        message: "Claude session storage checks are busy. Retry shortly to keep the session history.", retryable: true }
    : { type: "error", status: 413, errorType: "invalid_request_error", code: "context_length_exceeded",
        message: "Claude session continuity is unavailable and replay would omit history. Restore storage or compact the conversation.",
        retryable: false });
  return true;
}

/**
 * Run one owned-conversation Claude CLI turn using persistent stream-json sessions with live
 * process reuse, `--resume=<session_id>` continuation, strict prefix/config validation, and
 * GOAT2 stream-json control/diagnostics parity.
 */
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

function isRecoverableSessionError(
  event: Extract<AdapterEvent, { type: "error" }>,
  state: StreamParseState,
  diagnostics: ReturnType<typeof createClaudeTurnDiagnosticsState>,
): boolean {
  if (
    event.status === 401
    || event.status === 429
    || event.status === 503
    || event.code === "context_length_exceeded"
    || event.code === "insufficient_quota"
    || event.code === "model_not_found"
    || diagnostics.rateLimitRejected
    || state.rateLimitRejected
    || state.assistantError === "authentication_failed"
  ) {
    return false;
  }
  return true;
}

async function executeTurnOnProcess(ctx: {
  liveProc: LiveClaudeProcess;
  mode:
    | { kind: "live"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[]; live: LiveClaudeProcess }
    | { kind: "resume"; sessionId: string; workspace: ClaudeSessionWorkspace; deltaMessages: OcxMessage[] }
    | { kind: "fresh" };
  workspace: ClaudeSessionWorkspace;
  profile: ClaudeCliProfile;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  /** Returns the effective client-bound terminal after any adapter validation wrapper ran. */
  emit: (event: AdapterEvent) => AdapterEvent | void;
  owner: ClaudeResumeOwner;
  fingerprint: ClaudeSessionFingerprint;
  nonDeveloperMessages: readonly OcxMessage[];
  structuredOutput?: boolean;
  toolBridge?: CodingAgentToolBridgeInput;
  wireToolNames?: ReadonlySet<string>;
  allowedToolNames?: ReadonlySet<string>;
  vendorNameByWire?: ReadonlyMap<string, string>;
  historyCharLimit: number;
  timeoutMs: number;
  interruptGraceMs: number;
  setTimeoutFn: typeof setTimeout;
  clearTimeoutFn: typeof clearTimeout;
  classifyFailure: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  onCliOutputError?: (message: string, rateLimitResetAt?: number) => void;
  onRateLimitEvent?: (frame: StreamMessage) => void;
  allowLiveFallback: boolean;
  allowResumeFallback: boolean;
  poolOptions: ClaudeSessionPoolOptions;
}): Promise<{ keepWorkspace: boolean; keepLive: boolean; retryResume?: true; retryFresh?: true }> {
  const { liveProc, mode, workspace, profile, parsed, incoming, emit, toolBridge, wireToolNames, allowedToolNames } = ctx;
  // Always read the authoritative session_id (including any early system/init emitted right after initialize).
  let sessionId = liveProc.getSessionId();
  let terminalEmitted = false;
  let emittedClientOutput = false;
  let turnOutcome: "done" | "tool_use_parked" | "incomplete" | "error" | "session_error" | "aborted" | "eof" | undefined;
  let streamProtocolError: string | undefined;
  let streamProtocolCode: string | undefined;
  let turnError: string | undefined;
  let deferredSessionError: {
    event: Extract<AdapterEvent, { type: "error" }>;
    cliOutputError?: string;
    resetAt?: number;
  } | undefined;
  let timedOut = false;
  let deferredResultDone: Extract<AdapterEvent, { type: "done" }> | undefined;

  const recorder = createHistoryRecorder(ctx.nonDeveloperMessages);

  const diagnostics = createClaudeTurnDiagnosticsState();
  const state: StreamParseState = {
    sawPartialText: false,
    sawPartialThinking: false,
    sawTerminalResult: false,
    openToolBlocks: new Map(),
    translatorBudget: incoming.translatorBudget,
    maxToolBlockStarts: toolBridge?.maxTurnToolCalls,
    strictToolBlockCapture: Boolean(toolBridge),
    partialToolCallIds: toolBridge ? new Set<string>() : undefined,
    completeAssistantToolUse: toolBridge?.completeAssistantToolUse,
  };
  const toolTurnCompletionSignal = toolBridge?.toolTurnCompletionSignal ?? "message_stop";
  const sawSelectedToolTurnStop = (): boolean => toolTurnCompletionSignal === "assistant_tool_use_stop"
    ? state.sawAssistantToolUseStop === true
    : state.sawMessageStop === true;

  const emitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number): AdapterEvent | undefined => {
    if (event.type === "done" || event.type === "error" || event.type === "incomplete") {
      if (terminalEmitted) return undefined;
      terminalEmitted = true;
    } else if (
      event.type === "text_delta"
      || event.type === "thinking_delta"
      || event.type === "tool_call_start"
    ) {
      emittedClientOutput = true;
    }
    recorder.observe(event);
    if (event.type === "error" && cliOutputError !== undefined) {
      try {
        ctx.onCliOutputError?.(cliOutputError, rateLimitResetAt);
      } catch { /* observer failure must not drop terminal event */ }
    }
    const delivered = emit(event);
    return delivered ?? undefined;
  };

  if (incoming.abortSignal?.aborted) {
    emitOnce({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
    return { keepWorkspace: false, keepLive: false };
  }

  let initValidated = liveProc.isInitValidated();
  if (toolBridge && !initValidated) {
    const earlyInit = liveProc.getLastInitMessage();
    if (earlyInit) {
      const initError = toolBridgeInitError(earlyInit, toolBridge.serverName);
      if (initError) {
        emitOnce({
          type: "error",
          message: initError,
          status: 502,
          errorType: "upstream_error",
          code: "tool_bridge_init_mismatch",
          retryable: false,
        });
        return { keepWorkspace: false, keepLive: false };
      }
      initValidated = true;
      liveProc.markInitValidated();
    }
  }
  let resolveTurn!: () => void;
  const turnFinished = new Promise<void>(resolve => {
    resolveTurn = resolve;
  });
  let settled = false;
  const finishTurn = (outcome: NonNullable<typeof turnOutcome>): void => {
    if (settled) return;
    settled = true;
    turnOutcome = outcome;
    liveProc.endTurn();
    resolveTurn();
  };

  const onAbort = (): void => {
    finishTurn("aborted");
  };
  incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
  const timeoutTimer = ctx.timeoutMs === 0 ? undefined : ctx.setTimeoutFn(() => {
    timedOut = true;
    finishTurn("error");
  }, ctx.timeoutMs);

  let inputLines: string[];
  try {
    const turnUuid = randomUUID();
    if (mode.kind === "fresh") {
      inputLines = buildStableClaudeConversationInput(parsed, {
        maxHistoryChars: ctx.historyCharLimit,
        vendorNameByWire: ctx.vendorNameByWire,
      }).map(line => enrichFreshUserFrame(line, sessionId, turnUuid));
    } else {
      inputLines = buildStableClaudeDeltaInput(mode.deltaMessages, {
        vendorNameByWire: ctx.vendorNameByWire,
        sessionId,
        uuid: turnUuid,
      });
    }
  } catch (err) {
    turnError = err instanceof Error ? err.message : String(err);
    finishTurn("error");
    inputLines = [];
  }

  if (!settled) {
    liveProc.beginTurn(
      allowedToolNames,
      frame => {
        if (settled) return;
        if (incoming.abortSignal?.aborted) {
          finishTurn("aborted");
          return;
        }
        if (frame.kind === "keep_alive") {
          emitOnce({ type: "heartbeat" });
          return;
        }
        if (frame.kind !== "message") return;
        const message = frame.message;

        try {
          if (message.type === "rate_limit_event") {
            ctx.onRateLimitEvent?.(message);
          }
          const obs = observeClaudeDiagnosticsFrame(message, diagnostics);
          if (obs.sessionId) {
            sessionId = obs.sessionId;
            liveProc.setSessionId(obs.sessionId);
          }
          if (obs.emitHeartbeat) {
            emitOnce({ type: "heartbeat" });
          }

          if (toolBridge) {
            const initError = toolBridgeInitError(message, toolBridge.serverName);
            if (initError) {
              emitOnce({
                type: "error",
                message: initError,
                status: 502,
                errorType: "upstream_error",
                code: "tool_bridge_init_mismatch",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
            if (message.type === "system" && message.subtype === "init") {
              initValidated = true;
              liveProc.markInitValidated();
            }
            const rawEvent = message.type === "stream_event" && message.event !== null && typeof message.event === "object"
              ? message.event as Record<string, unknown>
              : undefined;
            const rawBlock = rawEvent?.content_block;
            if (
              !initValidated
              && rawEvent?.type === "content_block_start"
              && rawBlock !== null
              && typeof rawBlock === "object"
              && !Array.isArray(rawBlock)
              && (rawBlock as Record<string, unknown>).type === "tool_use"
            ) {
              emitOnce({
                type: "error",
                message: "Coding-agent CLI called a tool before the tool bridge init handshake completed.",
                status: 502,
                errorType: "upstream_error",
                code: "tool_bridge_init_missing",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
          }

          const mappedEvents = mapStreamMessageToEvents(message, state).map(event => {
            if (message.type !== "result" || event.type !== "error") return event;
            return ctx.classifyFailure({ source: "result", frame: message, error: event, profile });
          });

          if (state.toolCallLimitExceeded) {
            emitOnce({
              type: "error",
              message: `Coding-agent CLI returned more than the ${Math.min(MAX_TOOL_BLOCK_STARTS, state.maxToolBlockStarts ?? MAX_TOOL_BLOCK_STARTS)}-tool-call turn limit.`,
              status: 502,
              errorType: "upstream_error",
              code: "tool_call_limit",
              retryable: false,
            });
            finishTurn("error");
            return;
          }
          if (toolBridge && state.uncapturedToolUse) {
            emitOnce({
              type: "error",
              message: "Coding-agent CLI returned a tool call without a partial tool capture.",
              status: 502,
              errorType: "upstream_error",
              code: "protocol_error",
              retryable: false,
            });
            finishTurn("error");
            return;
          }

          for (const rawEvent of mappedEvents) {
            if (toolBridge && !initValidated && rawEvent.type === "done") {
              emitOnce({
                type: "error",
                message: "Coding-agent CLI ended before the tool bridge init handshake completed.",
                status: 502,
                errorType: "upstream_error",
                code: "tool_bridge_init_missing",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
            if (toolBridge && rawEvent.type === "tool_call_start") {
              const wireName = toolBridge.emittedNameMap.get(rawEvent.name)
                ?? (wireToolNames?.has(rawEvent.name) ? rawEvent.name : undefined);
              if (wireName === undefined) {
                emitOnce({
                  type: "error",
                  message: "Coding-agent CLI called a tool outside the isolated catalog.",
                  status: 502,
                  errorType: "upstream_error",
                  code: "undeclared_tool_call",
                  retryable: false,
                });
                finishTurn("error");
                return;
              }
              emitOnce({ ...rawEvent, name: wireName });
              continue;
            }
            if (
              toolBridge?.requireToolCall === true
              && !terminalEmitted
              && rawEvent.type === "done"
              && rawEvent.stopReason !== "tool_use"
              && (state.completedToolCalls ?? 0) === 0
            ) {
              emitOnce({
                type: "error",
                message: "Coding-agent CLI finished without calling the required tool.",
                status: 502,
                errorType: "upstream_error",
                code: "tool_call_required",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
            if (
              toolBridge
              && !terminalEmitted
              && rawEvent.type === "done"
              && (state.toolBlockStarts ?? 0) > 0
              && (state.completedToolCalls ?? 0) !== (state.toolBlockStarts ?? 0)
            ) {
              emitOnce({
                type: "error",
                message: "Coding-agent CLI ended with an incomplete tool call.",
                status: 502,
                errorType: "upstream_error",
                code: "protocol_error",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
            if (
              toolBridge
              && !terminalEmitted
              && rawEvent.type === "done"
              && (state.toolBlockStarts ?? 0) > 0
              && (state.completedToolCalls ?? 0) === (state.toolBlockStarts ?? 0)
            ) {
              deferredResultDone = rawEvent;
              continue;
            }

            const resetAt = diagnostics.rateLimitResetAt ?? state.rateLimitResetAt;
            if (rawEvent.type === "done" || rawEvent.type === "incomplete") {
              const usage = attachClaudeUsageDiagnostics(rawEvent.usage, diagnostics);
              const delivered = emitOnce({ ...rawEvent, ...(usage ? { usage } : {}) });
              const withheldTruncation = rawEvent.type === "done"
                && ctx.structuredOutput === true
                && isTruncatedStopReason(rawEvent.stopReason);
              finishTurn(rawEvent.type === "done" && delivered?.type === "done" && !withheldTruncation ? "done" : "incomplete");
              return;
            }
            if (rawEvent.type === "error") {
              const usage = attachClaudeUsageDiagnostics(rawEvent.usage, diagnostics);
              const redacted = redactSecrets(rawEvent.message, profile.tokenEnv, "");
              const redactedEvent: Extract<AdapterEvent, { type: "error" }> = {
                ...rawEvent,
                message: redacted,
                ...(usage ? { usage } : {}),
              };
              const cliErr = message.type === "result" ? redacted : undefined;
              const cliResetAt = message.type === "result" ? resetAt : undefined;
              if (
                (ctx.allowResumeFallback || ctx.allowLiveFallback)
                && !emittedClientOutput
                && message.type === "result"
                && isRecoverableSessionError(redactedEvent, state, diagnostics)
              ) {
                deferredSessionError = { event: redactedEvent, cliOutputError: cliErr, resetAt: cliResetAt };
                finishTurn("session_error");
                return;
              }
              emitOnce(redactedEvent, cliErr, cliResetAt);
              finishTurn("error");
              return;
            }
            emitOnce(rawEvent);
          }

          const sawToolTurnStop = sawSelectedToolTurnStop();
          if (
            toolBridge
            && !terminalEmitted
            && sawToolTurnStop
            && (state.toolBlockStarts ?? 0) > 0
            && (state.completedToolCalls ?? 0) !== (state.toolBlockStarts ?? 0)
          ) {
            emitOnce({
              type: "error",
              message: "Coding-agent CLI ended with an incomplete tool call.",
              status: 502,
              errorType: "upstream_error",
              code: "protocol_error",
              retryable: false,
            });
            finishTurn("error");
            return;
          }
          if (
            toolBridge
            && !terminalEmitted
            && sawToolTurnStop
            && (state.toolBlockStarts ?? 0) > 0
            && (state.completedToolCalls ?? 0) === (state.toolBlockStarts ?? 0)
          ) {
            if (!initValidated) {
              emitOnce({
                type: "error",
                message: "Coding-agent CLI ended before the tool bridge init handshake completed.",
                status: 502,
                errorType: "upstream_error",
                code: "tool_bridge_init_missing",
                retryable: false,
              });
              finishTurn("error");
              return;
            }
            const terminalUsage = attachClaudeUsageDiagnostics(
              deferredResultDone?.usage ?? state.partialUsage,
              diagnostics,
            );
            const delivered = emitOnce({
              type: "done",
              stopReason: "tool_use",
              endTurn: false,
              ...(terminalUsage ? { usage: terminalUsage } : {}),
            });
            finishTurn(delivered?.type === "done" ? "tool_use_parked" : "incomplete");
            return;
          }
        } catch (err) {
          streamProtocolError = err instanceof Error ? err.message : String(err);
          if (isTranslatorBudgetExceededError(err)) streamProtocolCode = err.code;
          finishTurn("error");
        }
      },
      err => {
        if (err) {
          streamProtocolError = err.message;
          if (isTranslatorBudgetExceededError(err)) streamProtocolCode = err.code;
          finishTurn("error");
        } else {
          finishTurn("eof");
        }
      },
    );

    if (!settled) {
      for (const line of inputLines) {
        if (!liveProc.writeLine(line)) {
          finishTurn("eof");
          break;
        }
      }
    }
  }

  await turnFinished;
  if (timeoutTimer !== undefined) ctx.clearTimeoutFn(timeoutTimer);
  incoming.abortSignal?.removeEventListener("abort", onAbort);
  releaseOpenToolBlocks(state);

  // Clean text completion: keep live process AND resumable sessionId.
  // Always pass `live: liveProc` so even a process that hit EOF right after `result` is reaped
  // through `session-pool.ts` and awaited before the next `--resume`.
  if (turnOutcome === "done" && !incoming.abortSignal?.aborted) {
    try {
      keepClaudeSession(
        ctx.owner,
        {
          sessionId,
          fingerprint: ctx.fingerprint,
          expectedHashes: recorder.hashes(),
          workspace,
          live: liveProc,
        },
        ctx.poolOptions,
      );
      return { keepWorkspace: true, keepLive: true };
    } catch {
      return { keepWorkspace: false, keepLive: false };
    }
  }

  // Clean tool-capture completion: unwind parked MCP call via interrupt, reap parked child,
  // and keep sessionId + workspace for `--resume=<session_id>` on the next toolResult turn.
  if (turnOutcome === "tool_use_parked" && !incoming.abortSignal?.aborted) {
    await liveProc.interrupt(ctx.interruptGraceMs);
    let reapFailed = false;
    await liveProc.release().catch(() => { reapFailed = true; });
    if (reapFailed) {
      // Retain workspace while the timed-out process may still read it; delete once it closes.
      scheduleWorkspaceRemovalOnClose(liveProc, workspace);
      return { keepWorkspace: true, keepLive: false };
    }
    try {
      keepClaudeSession(
        ctx.owner,
        {
          sessionId,
          fingerprint: ctx.fingerprint,
          expectedHashes: recorder.hashes(),
          workspace,
        },
        ctx.poolOptions,
      );
      return { keepWorkspace: true, keepLive: false };
    } catch {
      return { keepWorkspace: false, keepLive: false };
    }
  }

  // On abort or timeout: send `control_request` `interrupt` first, then reap the process tree.
  if (turnOutcome === "aborted" || timedOut) {
    await liveProc.interrupt(ctx.interruptGraceMs);
  }
  let reapFailed = false;
  await liveProc.release().catch(() => { reapFailed = true; });

  // Pre-output recovery: a dead live process falls back to cold `--resume=<session_id>`
  // (keeping workspace), and a failing cold `--resume` falls back once to a fresh session.
  const canRecover = !terminalEmitted
    && !emittedClientOutput
    && !incoming.abortSignal?.aborted
    && !timedOut
    && !turnError
    && !streamProtocolError
    && !diagnostics.rateLimitRejected
    && !state.rateLimitRejected
    && state.assistantError !== "authentication_failed";
  if (canRecover && ctx.allowLiveFallback && !reapFailed) {
    return { keepWorkspace: true, keepLive: false, retryResume: true };
  }
  if (canRecover && ctx.allowResumeFallback) {
    if (reapFailed) scheduleWorkspaceRemovalOnClose(liveProc, workspace);
    return { keepWorkspace: reapFailed, keepLive: false, retryFresh: true };
  }

  if (!terminalEmitted && deferredSessionError) {
    emitOnce(deferredSessionError.event, deferredSessionError.cliOutputError, deferredSessionError.resetAt);
  }

  if (reapFailed) {
    scheduleWorkspaceRemovalOnClose(liveProc, workspace);
  }

  if (!terminalEmitted) {
    const stderr = redactSecrets(liveProc.getStderrTail().trim(), profile.tokenEnv, "");
    const resetAt = diagnostics.rateLimitResetAt ?? state.rateLimitResetAt;
    const processError = liveProc.getProcessError();
    const exitCode = liveProc.getExitCode();
    if (incoming.abortSignal?.aborted || turnOutcome === "aborted") {
      emitOnce({ type: "error", message: `${profile.label} turn was aborted.`, retryable: false });
    } else if (timedOut) {
      emitOnce({
        type: "error",
        message: `${profile.label} turn timed out.`,
        status: 504,
        errorType: "upstream_error",
        code: "timeout",
        retryable: true,
      });
    } else if (processError) {
      emitOnce({
        type: "error",
        message: `${profile.label} CLI failed to start: ${redactSecrets(processError.message, profile.tokenEnv, "")}`,
        status: 500,
        errorType: "upstream_error",
        code: "cli_spawn_failed",
        retryable: false,
      });
    } else if (turnError) {
      emitOnce({
        type: "error",
        message: redactSecrets(turnError, profile.tokenEnv, ""),
        status: 502,
        errorType: "upstream_error",
      });
    } else if (streamProtocolError) {
      emitOnce({
        type: "error",
        message: redactSecrets(streamProtocolError, profile.tokenEnv, ""),
        status: 502,
        errorType: "upstream_error",
        code: streamProtocolCode ?? "protocol_error",
        retryable: false,
      });
    } else if (exitCode !== null && exitCode !== 0) {
      const exitMsg = stderr
        ? `${profile.label} CLI exited with code ${exitCode}: ${stderr}`
        : `${profile.label} CLI exited with non-zero exit code ${exitCode}`;
      const error: Extract<AdapterEvent, { type: "error" }> = {
        type: "error",
        message: exitMsg,
        status: 502,
        errorType: "upstream_error",
        code: "process_exit_error",
        retryable: false,
      };
      emitOnce(
        ctx.classifyFailure({ source: "process-exit", exitCode, stderr, error, profile }),
        stderr || undefined,
        resetAt,
      );
    } else if (toolBridge && deferredResultDone !== undefined && !sawSelectedToolTurnStop()) {
      emitOnce({
        type: "error",
        message: `${profile.label} CLI delivered a terminal result before the authoritative tool-turn stop on a tool-bridge turn.`,
        status: 502,
        errorType: "upstream_error",
        code: "protocol_error",
        retryable: false,
      });
    } else if (!state.sawTerminalResult) {
      const msg = stderr
        ? `${profile.label} CLI ended without a terminal result frame: ${stderr}`
        : `${profile.label} CLI ended without a terminal result frame`;
      emitOnce({
        type: "error",
        message: msg,
        status: 502,
        errorType: "upstream_error",
        code: "protocol_error",
        retryable: false,
      }, stderr || undefined, resetAt);
    }
  }

  return { keepWorkspace: reapFailed, keepLive: false };
}

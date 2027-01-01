import type { ChildProcess } from "node:child_process";
import {
  CodingAgentProtocolError,
  CodingAgentStreamLimitError,
  MAX_STREAM_LINE_BYTES,
  MAX_STREAM_TOTAL_BYTES,
  type StreamMessage,
} from "../coding-agent/protocol";
import { EXIT_DRAIN_MS, killOrphanedGroup } from "../coding-agent/turn-support";
import { killWindowsProcessTree } from "../coding-agent/process-tree";
import { trackClaudeChild } from "./shutdown";
import {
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
import type { LiveClaudeHandle } from "./session-pool";

const MAX_STDERR_BYTES = 8 * 1024;

type PendingControl = {
  subtype: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

/** Claude went away or stayed silent, as opposed to answering a control request with a refusal. */
export class ClaudeControlUnansweredError extends Error {}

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
        this.rejectPendingControls(new ClaudeControlUnansweredError("Claude exited before answering"));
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
      return Promise.reject(new ClaudeControlUnansweredError("Claude is not running"));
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
        reject(new ClaudeControlUnansweredError(`Control request timeout: ${subtype}`));
      }, timeoutMs);
      (entry.timer as { unref?: () => void }).unref?.();
      abortSignal?.addEventListener("abort", onAbort, { once: true });
      this.pendingControls.set(requestId, entry);
      if (!this.writeFrame(buildControlRequest(requestId, request))) {
        this.pendingControls.delete(requestId);
        if (entry.timer) this.clearTimeoutFn(entry.timer);
        cleanup();
        reject(new ClaudeControlUnansweredError("Claude is not running"));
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
    this.rejectPendingControls(new ClaudeControlUnansweredError("Claude exited before answering"));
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

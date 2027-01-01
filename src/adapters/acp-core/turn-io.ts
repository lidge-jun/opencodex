/**
 * Shared sequential raw-line stdout pump, raw-stream lifecycle wiring, and abort cancel-grace
 * waiter for ACP turn drivers. Preserves line-by-line stop-on-settle semantics so unread
 * post-settlement bytes remain intact for parked live-child handoff or post-cancel settlement.
 */
import { buildSessionCancelFrame, MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, type JsonRpcFrame, type JsonRpcId } from "./framing";
import type { AcpChildProcess } from "./process";

/** Write a JSON-RPC frame line to child stdin when still writable; returns false on broken pipe. */
export function writeJsonRpcFrame(child: Pick<AcpChildProcess, "stdin">, frame: JsonRpcFrame): boolean {
  const stdin = child.stdin;
  if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
  try {
    stdin.write(`${JSON.stringify(frame)}\n`);
    return true;
  } catch {
    return false;
  }
}

interface RawLinePumpOptions {
  initialBuffer?: string;
  initialSawFrame?: boolean;
  maxLineBytes?: number;
  maxTotalBytes?: number;
  isSettled: () => boolean;
  onFrame: (parsed: unknown) => void;
  onMalformedLine: () => void;
  onLineLimit: () => void;
  onTotalLimit: () => void;
}

export interface RawLinePump {
  push(chunk: string): void;
  flushTail(): void;
  takeBuffer(): string;
}

/**
 * Sequential newline-delimited raw JSON frame pump that stops immediately once `isSettled()` turns
 * true, leaving unread bytes in `takeBuffer()`. Leading non-JSON banner lines before the first
 * frame are tolerated unless they begin with `{`.
 */
export function createRawLinePump(options: RawLinePumpOptions): RawLinePump {
  const maxLineBytes = options.maxLineBytes ?? MAX_ACP_LINE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ACP_TOTAL_BYTES;
  let buffer = options.initialBuffer ?? "";
  let sawFrame = options.initialSawFrame ?? false;
  let totalBytes = 0;

  const flushLine = (rawLine: string): void => {
    if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) { options.onLineLimit(); return; }
    const line = rawLine.trim();
    if (!line || options.isSettled()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch {
      if (sawFrame || line.startsWith("{")) options.onMalformedLine();
      return;
    }
    sawFrame = true;
    try { options.onFrame(parsed); } catch { options.onMalformedLine(); }
  };

  return {
    push(chunk: string): void {
      if (options.isSettled()) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > maxTotalBytes) { options.onTotalLimit(); return; }
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        flushLine(line);
        if (options.isSettled()) return;
      }
      if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) options.onLineLimit();
    },
    flushTail(): void {
      const tail = buffer;
      buffer = "";
      flushLine(tail);
    },
    takeBuffer(): string {
      const tail = buffer;
      buffer = "";
      return tail;
    },
  };
}

interface RawTurnStreamOptions {
  child: AcpChildProcess;
  isLiveReuse: boolean;
  isSettled: () => boolean;
  pump: RawLinePump;
  abortSignal?: AbortSignal;
  onAbort: () => void;
  onChildError: (error: NodeJS.ErrnoException) => void;
  onMissingStreams: () => void;
  onHeartbeat?: () => void;
  onUnexpectedClose: (code: number | null) => void;
  onUnexpectedStdoutEnd: () => void;
  /** Optional stderr data handler attached once on freshly spawned children (default drains stderr). */
  onStderrData?: (chunk: Buffer) => void;
}

/**
 * Attach per-turn error/close/stdout listeners (plus one-time stderr/stdin setup for fresh
 * children). Returns `{ hasStreams, detach }` so live-child handoff detaches only per-turn hooks.
 */
export function attachRawTurnStreams(options: RawTurnStreamOptions): { hasStreams: boolean; detach: () => void } {
  const { child, pump } = options;
  const { stdin, stdout, stderr } = child;
  const onChildClose = (code: number | null): void => {
    if (options.isSettled()) return;
    pump.flushTail();
    if (options.isSettled()) return;
    if (!stdin || !stdout || !stderr) return options.onMissingStreams();
    options.onUnexpectedClose(code);
  };
  const onStdoutData = (chunk: string): void => pump.push(chunk);
  const onStdoutEnd = (): void => {
    pump.flushTail();
    if (!options.isSettled()) options.onUnexpectedStdoutEnd();
  };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const detach = (): void => {
    clearInterval(heartbeat);
    child.off("error", options.onChildError);
    child.off("close", onChildClose);
    stdout?.off("data", onStdoutData);
    stdout?.off("end", onStdoutEnd);
  };

  options.abortSignal?.addEventListener("abort", options.onAbort, { once: true });
  child.on("error", options.onChildError);
  child.on("close", onChildClose);
  if (!stdin || !stdout || !stderr) return { hasStreams: false, detach };
  if (!options.isLiveReuse) {
    child.on("error", () => { /* keep surviving live child resilient */ });
    stdin.on("error", () => { /* broken pipe handled via close */ });
    stderr.on("data", options.onStderrData ?? (() => { /* drain stderr so child never blocks */ }));
    stdout.setEncoding("utf8");
  }
  if (options.onHeartbeat) {
    heartbeat = setInterval(() => {
      if (!options.isSettled() && !options.abortSignal?.aborted) options.onHeartbeat?.();
    }, 15_000);
    heartbeat.unref?.();
  }
  stdout.on("data", onStdoutData);
  stdout.on("end", onStdoutEnd);
  return { hasStreams: true, detach };
}

interface AbortCancelWaitOptions {
  child: AcpChildProcess;
  sessionId: string;
  promptId: JsonRpcId | undefined;
  initialTail: string;
  graceMs: number;
  isPromptReply: (parsedFrame: unknown, promptId: JsonRpcId | undefined) => boolean;
  onSettled: () => void;
}

/** Send `session/cancel` and briefly wait for the prompt reply or child close before aborting cleanly. */
function startAbortCancelWait(options: AbortCancelWaitOptions): () => void {
  const { child, sessionId, promptId, graceMs, isPromptReply, onSettled } = options;
  const stdout = child.stdout;
  if (!stdout) { onSettled(); return () => {}; }
  let tail = options.initialTail;
  let done = false;
  const cleanup = (): void => {
    clearTimeout(timer);
    stdout.off("data", onData);
    child.off("close", settle);
  };
  const settle = (): void => {
    if (done) return;
    done = true;
    cleanup();
    onSettled();
  };
  const onData = (chunk: string | Buffer): void => {
    tail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (let end = tail.indexOf("\n"); end >= 0; end = tail.indexOf("\n")) {
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      try { if (isPromptReply(JSON.parse(line), promptId)) return settle(); } catch { /* ignore non-JSON */ }
    }
    if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
  };
  const timer = setTimeout(settle, graceMs);
  stdout.on("data", onData);
  child.once("close", settle);
  writeJsonRpcFrame(child, buildSessionCancelFrame(sessionId));
  return cleanup;
}

interface TurnAbortOptions {
  child: AcpChildProcess;
  sessionId: string | undefined;
  prompting: boolean;
  promptReplied: boolean;
  promptId: JsonRpcId | undefined;
  graceMs: number;
  abortSignal?: AbortSignal;
  onAbort: () => void;
  turnTimer: ReturnType<typeof setTimeout>;
  detachTurn: () => void;
  takeBuffer: () => string;
  isPromptReply: (parsedFrame: unknown, promptId: JsonRpcId | undefined) => boolean;
  onFinishAborted: () => void;
}

/** Handle caller abort: either finish immediately or send `session/cancel` and wait briefly for settlement. */
export function runAcpTurnAbort(options: TurnAbortOptions): () => void {
  if (!options.sessionId || !options.prompting || options.promptReplied || !options.child.stdout) {
    options.onFinishAborted();
    return () => {};
  }
  options.abortSignal?.removeEventListener("abort", options.onAbort);
  clearTimeout(options.turnTimer);
  options.detachTurn();
  return startAbortCancelWait({
    child: options.child,
    sessionId: options.sessionId,
    promptId: options.promptId,
    initialTail: options.takeBuffer(),
    graceMs: options.graceMs,
    isPromptReply: options.isPromptReply,
    onSettled: options.onFinishAborted,
  });
}

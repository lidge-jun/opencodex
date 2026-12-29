/**
 * Shared idle live-child parking helper for ACP adapters: drains stdout while a child waits
 * between turns, observes idle `session/update` frames (tool call IDs, `config_option_update`),
 * hands off unread bytes on `claim()`, and enforces Windows EOF-after-kill ordering on `release()`.
 */
import type { StringDecoder } from "node:string_decoder";
import { MAX_ACP_LINE_BYTES } from "./framing";
import type { AcpChildProcess } from "./process";

export interface ParkLiveChildOptions {
  child: AcpChildProcess;
  pendingTail: string;
  reap: () => Promise<void>;
  onIdleJsonLine?: (frame: Record<string, unknown>) => boolean | void;
  onGone?: () => void;
  maxBufferedBytes?: number;
  utf8Decoder?: StringDecoder;
  /** On POSIX start `reap()` before `stdin.end()` so descendant observers snapshot detached helpers first. */
  reapBeforeEndOnPosix?: boolean;
  /** When true, call `stdin.end()` and `stdout.destroy()` on `release()`. Defaults to true. */
  closeStreamsOnRelease?: boolean;
}

export interface ParkedLiveChildControl {
  claim(): string | undefined;
  release(): Promise<void>;
  detach(): void;
  isGone(): boolean;
}

/** True when a child's stdio pipes and process state still permit live reuse. */
export function isLiveAcpChildUsable(child: AcpChildProcess): boolean {
  const { stdin, stdout } = child;
  return Boolean(
    stdin && stdout
    && !stdin.destroyed && !stdin.writableEnded
    && !stdout.destroyed && !stdout.readableEnded
    && child.exitCode === null && child.signalCode === null,
  );
}

function parseIdleJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function releaseParkedStreams(
  child: AcpChildProcess,
  reap: () => Promise<void>,
  closeStreams: boolean,
  reapBeforeEndOnPosix: boolean,
): Promise<void> {
  if (!closeStreams) return reap();
  const endInput = (): void => { try { child.stdin?.end(); } catch { /* already closed */ } };
  const destroyOut = (): void => { try { child.stdout?.destroy(); } catch { /* already closed */ } };
  if (process.platform === "win32") {
    destroyOut();
    const released = reap();
    void released.then(endInput, endInput);
    return released;
  }
  if (reapBeforeEndOnPosix) {
    const released = reap();
    endInput();
    destroyOut();
    return released;
  }
  endInput();
  destroyOut();
  return reap();
}

/** Attach bounded idle stdout draining and return `{ claim, release, detach }` for a parked child. */
export function parkLiveAcpChild(options: ParkLiveChildOptions): ParkedLiveChildControl {
  const { child, reap, onIdleJsonLine, onGone, maxBufferedBytes, utf8Decoder } = options;
  const stdin = child.stdin!;
  const stdout = child.stdout!;

  let tail = "";
  let bufferedBytes = 0;
  let gone = false;
  let claimed = false;
  let released: Promise<void> | undefined;

  const markGone = (): void => {
    if (gone || claimed) return;
    gone = true;
    onGone?.();
  };
  const onStdinError = (): void => { /* prevent unhandled EPIPE while parked idle */ };
  const detachIdleListeners = (): void => {
    stdout.off("data", onIdleData);
    child.off("exit", markGone);
    child.off("close", markGone);
    child.off("error", markGone);
  };
  const detach = (): void => {
    stdin.off("error", onStdinError);
    detachIdleListeners();
  };
  const onIdleData = (chunk: string | Buffer): void => {
    if (claimed || gone) return;
    bufferedBytes += typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
    if (maxBufferedBytes !== undefined && bufferedBytes > maxBufferedBytes) {
      detachIdleListeners();
      markGone();
      return;
    }
    tail += typeof chunk === "string" ? chunk : utf8Decoder ? utf8Decoder.write(chunk) : chunk.toString("utf8");
    for (let nl = tail.indexOf("\n"); nl >= 0; nl = tail.indexOf("\n")) {
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      bufferedBytes = Buffer.byteLength(tail, "utf8");
      const frame = parseIdleJsonLine(line);
      if (frame && onIdleJsonLine?.(frame) === false) {
        detachIdleListeners();
        markGone();
        return;
      }
    }
    if (maxBufferedBytes === undefined && tail.length > MAX_ACP_LINE_BYTES) { tail = ""; bufferedBytes = 0; }
  };

  stdin.on("error", onStdinError);
  if (options.pendingTail) onIdleData(options.pendingTail);
  if (!gone && !claimed) {
    stdout.on("data", onIdleData);
    child.on("exit", markGone);
    child.on("close", markGone);
    child.on("error", markGone);
  }

  return {
    detach,
    isGone: () => gone,
    claim(): string | undefined {
      claimed = true;
      detach();
      if (gone || !isLiveAcpChildUsable(child)) return undefined;
      const handed = tail;
      tail = "";
      bufferedBytes = 0;
      return handed;
    },
    release(): Promise<void> {
      claimed = true;
      if (!released) {
        detachIdleListeners();
        released = releaseParkedStreams(child, reap, options.closeStreamsOnRelease ?? true, options.reapBeforeEndOnPosix ?? false);
      }
      return released;
    },
  };
}

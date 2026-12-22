import type { ChildProcess, SpawnOptions } from "node:child_process";
import { guardedRun, guardedSpawn, type UpdateMutationAuthorizer } from "./mutation-guard.mjs";

export interface MutationChildResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface MutationChildIo {
  spawnFn?: typeof import("node:child_process").spawn;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  onOverrun?: () => void;
}

const OUTPUT_DRAIN_MS = 5_000;
/** What is kept of each stream. The failure lines and the stop marker a caller reads come last. */
export const OUTPUT_TAIL_BYTES = 1024 * 1024;

/**
 * Read a stream continuously but keep only its tail. The wait has no limit, so an unbounded buffer
 * could exhaust the worker while the child is still replacing files.
 */
function tailCollector(): { push: (chunk: Buffer | string) => void; text: () => string } {
  // One fixed ring: retaining the chunks themselves would cost an object per event, however small.
  let ring: Buffer | undefined;
  let next = 0;
  let wrapped = false;
  return {
    push(chunk) {
      ring ??= Buffer.alloc(OUTPUT_TAIL_BYTES);
      const bytes = Buffer.from(chunk as Buffer);
      const kept = bytes.subarray(Math.max(0, bytes.length - OUTPUT_TAIL_BYTES));
      const first = kept.copy(ring, next);
      if (first < kept.length) kept.copy(ring, 0, first);
      if (next + kept.length >= OUTPUT_TAIL_BYTES) wrapped = true;
      next = (next + kept.length) % OUTPUT_TAIL_BYTES;
    },
    text() {
      if (!ring) return "";
      return (wrapped ? Buffer.concat([ring.subarray(next), ring.subarray(0, next)]) : ring.subarray(0, next)).toString("utf8");
    },
  };
}

/**
 * Spawn a mutating child and wait for its own exit. `timeoutMs` is advisory: passing it calls
 * `onOverrun` once and never signals the child, because a kill mid-replacement or mid-repair
 * skips that child's own rollback (#9273).
 */
export function runMutationChild(
  authorizeMutation: UpdateMutationAuthorizer,
  kind: Parameters<UpdateMutationAuthorizer>[0],
  file: string,
  args: string[],
  options: SpawnOptions & { timeoutMs: number },
  io: MutationChildIo = {},
): Promise<MutationChildResult> {
  const { timeoutMs, ...spawnOptions } = options;
  const childOptions: SpawnOptions = { ...spawnOptions, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
  const child: ChildProcess = io.spawnFn
    ? guardedRun(authorizeMutation, kind, io.spawnFn, [file, args, childOptions])
    : guardedSpawn(authorizeMutation, kind, file, args, childOptions);
  const stdout = tailCollector();
  const stderr = tailCollector();
  child.stdout?.on("data", stdout.push);
  child.stderr?.on("data", stderr.push);
  const setTimer = io.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer = io.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  return new Promise(resolve => {
    let settled = false;
    let overrunNotified = false;
    let overrunTimer: unknown;
    let drainTimer: unknown;
    const cleanup = () => {
      if (overrunTimer !== undefined) clearTimer(overrunTimer);
      if (drainTimer !== undefined) clearTimer(drainTimer);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.removeListener("error", onError);
    };
    const settle = (result: MutationChildResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onClose = (status: number | null, signal: NodeJS.Signals | null) => {
      settle({ status, signal, stdout: stdout.text(), stderr: stderr.text() });
    };
    // `close` also waits for every holder of the output pipes. A proxy the child started may keep one
    // open for good, so once the child itself has exited its status stands after a short drain.
    const onExit = (status: number | null, signal: NodeJS.Signals | null) => {
      drainTimer = setTimer(() => {
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        onClose(status, signal);
      }, OUTPUT_DRAIN_MS);
    };
    const onError = (error: Error) => {
      settle({ status: null, signal: null, stdout: stdout.text(), stderr: stderr.text(), error });
    };
    child.once("exit", onExit);
    child.once("close", onClose);
    child.once("error", onError);
    overrunTimer = setTimer(() => {
      if (!settled && !overrunNotified) {
        overrunNotified = true;
        // Only a notice. An error thrown from this timer would end the worker while the child is
        // still replacing files, so it is reported and the wait goes on.
        try { io.onOverrun?.(); }
        catch (error) { console.error("[update] could not record that a step takes longer than expected: " + (error instanceof Error ? error.name : "unknown error")); }
      }
    }, Math.max(0, timeoutMs));
  });
}

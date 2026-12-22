import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { guardedRun, type UpdateMutationAuthorizer } from "./mutation-guard.mjs";

export interface MutationChildResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface MutationChildIo {
  spawnFn?: typeof spawn;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  onOverrun?: () => void;
}

/** Spawn a mutating child and wait for its real close event after the advisory limit. */
export function runMutationChild(
  authorizeMutation: UpdateMutationAuthorizer,
  kind: Parameters<UpdateMutationAuthorizer>[0],
  file: string,
  args: string[],
  options: SpawnOptions & { timeoutMs: number },
  io: MutationChildIo = {},
): Promise<MutationChildResult> {
  const { timeoutMs, ...spawnOptions } = options;
  const child = guardedRun(authorizeMutation, kind, io.spawnFn ?? spawn, [
    file,
    args,
    { ...spawnOptions, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  ]) as ChildProcess;
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", chunk => stdout.push(Buffer.from(chunk).toString("utf8")));
  child.stderr?.on("data", chunk => stderr.push(Buffer.from(chunk).toString("utf8")));
  const setTimer = io.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer = io.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  return new Promise(resolve => {
    let settled = false;
    let overrunNotified = false;
    let overrunTimer: unknown;
    const cleanup = () => {
      if (overrunTimer !== undefined) clearTimer(overrunTimer);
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
      settle({ status, signal, stdout: stdout.join(""), stderr: stderr.join("") });
    };
    const onError = (error: Error) => {
      settle({ status: null, signal: null, stdout: stdout.join(""), stderr: stderr.join(""), error });
    };
    child.once("close", onClose);
    child.once("error", onError);
    overrunTimer = setTimer(() => {
      if (!settled && !overrunNotified) {
        overrunNotified = true;
        io.onOverrun?.();
      }
    }, Math.max(0, timeoutMs));
  });
}

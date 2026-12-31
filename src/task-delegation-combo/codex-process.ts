import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { reapProcessTree } from "../adapters/agy-acp/process";
import { trackAgyChild } from "../adapters/agy-acp/shutdown";
import { resolveWindowsCommand } from "../lib/win-exec";

interface CodexExit {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  cleanupConfirmed: boolean;
  failed: boolean;
}

const uncertain: CodexExit = { exitCode: null, stdout: "", stderr: "", cleanupConfirmed: false, failed: true };

async function runWindows(command: string, args: string[], cwd: string, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<CodexExit> {
  const { startWindowsCliChild, cleanupUnstartedWindowsChild } = await import("../codex/windows-cli-child");
  let executable = resolveWindowsCommand(command);
  if (/\.cmd$/i.test(executable)) {
    // Use npm's JS entry point, never interpolate the task prompt into a shell command.
    const dir = dirname(executable);
    const modules = /[\\/]node_modules[\\/]\.bin$/i.test(dir) ? dirname(dir) : join(dir, "node_modules");
    const entry = join(modules, "@openai", "codex", "bin", "codex.js");
    if (!existsSync(entry)) throw new Error("A native Codex executable or npm installation is required.");
    executable = existsSync(join(dir, "node.exe")) ? join(dir, "node.exe") : Bun.which("node.exe") ?? "";
    args = [entry, ...args];
  }
  signal.throwIfAborted();
  const child = startWindowsCliChild({ executable, args, cwd, env, policy: "delegation", killOnJobClose: true });
  if (!child.process) {
    await cleanupUnstartedWindowsChild(child);
    throw new Error(child.setupFailure ?? "Could not start Codex.");
  }
  const result = await child.wait(signal).catch(() => null);
  if (!result?.terminal) {
    // Close our kill-on-close Job even when accounting failed. This is not proof of exit.
    try {
      child.native.close(child.job);
      await Promise.allSettled([child.pipe.dispose(), child.errorPipe?.dispose()]);
      child.native.close(child.process);
      child.native.dispose();
    } catch {
      // A post-launch cleanup exception must never be classified as a spawn failure.
      return uncertain;
    }
    return uncertain;
  }
  return { ...result, stderr: result.stderr ?? "", cleanupConfirmed: result.cleanupComplete };
}

export async function runCodexProcess(
  [command, ...args]: [string, ...string[]], cwd: string, signal: AbortSignal, env: NodeJS.ProcessEnv = process.env,
): Promise<CodexExit> {
  if (process.platform === "win32") return runWindows(command, args, cwd, signal, env);
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const untrack = trackAgyChild(child);
    const out: Buffer[] = [], err: Buffer[] = [];
    let failed = false;
    let bytes = 0;
    let cleanup: Promise<boolean> | undefined;
    const stop = () => {
      cleanup ??= reapProcessTree(child, { graceMs: 100, reapTimeoutMs: 5000 })
        .then(() => { untrack(); return true; }, () => false);
      return cleanup;
    };
    let finish: (() => void) | undefined;
    const onAbort = () => finish?.();
    const onError = () => { failed = true; finish?.(); };
    const capture = (chunks: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) onError();
      else chunks.push(chunk);
    };
    child.stdout.on("data", capture(out)).on("error", onError);
    child.stderr.on("data", capture(err)).on("error", onError);
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    try {
      const confirmed = await new Promise<boolean>((resolve, reject) => {
        finish = () => resolve(stop());
        child.once("error", error => {
          if (!child.pid) return reject(error);
          onError();
        });
        child.once("exit", finish);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) finish();
      });
      if (!confirmed) return uncertain;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      const closeTimeout = new Promise<false>(resolve => { closeTimer = setTimeout(() => resolve(false), 1_000); });
      const didClose = await Promise.race([closed.then(() => true as const), closeTimeout]);
      if (closeTimer !== undefined) clearTimeout(closeTimer);
      if (!didClose) return uncertain;
      return { exitCode: child.exitCode, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(),
        cleanupConfirmed: true, failed: failed || child.signalCode !== null };
    } finally {
      signal.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
    }
  } catch (error) {
    if (!child.pid) throw error;
    // Once a PID exists, a failure cannot prove that the task never started.
    return uncertain;
  }
}

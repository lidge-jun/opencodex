import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";

type SpawnResult = { status: number | null; signal: NodeJS.Signals | null; stdout?: string; stderr?: string };

/** Answers the dashboard worker's async mutation spawn with a child that prints and exits at once. */
export function spawnWithResult(run: (file: string, args: string[]) => SpawnResult): typeof spawn {
  return ((file: string, args: readonly string[]) => {
    const result = run(file, [...args]);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (result.stdout) child.stdout.emit("data", result.stdout);
      if (result.stderr) child.stderr.emit("data", result.stderr);
      child.emit("exit", result.status, result.signal);
      child.emit("close", result.status, result.signal);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
}

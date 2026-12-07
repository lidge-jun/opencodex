/** Best-effort synchronous fallback for owned ACP process trees. */
import { execFileSync } from "node:child_process";
import { registerOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";

export function createAgyProcessRegistry(kill: (pid: number) => void) {
  const pids = new Set<number>();
  return {
    track(pid: number): () => void {
      pids.add(pid);
      return () => { pids.delete(pid); };
    },
    killAll(): void {
      for (const pid of pids) {
        try { kill(pid); } catch { /* best effort at process exit */ }
      }
    },
  };
}

const registry = createAgyProcessRegistry(pid => {
  if (process.platform === "win32") {
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
  } else process.kill(-pid, "SIGKILL");
});
let registered = false;
export function trackAgyProcess(pid: number): () => void {
  if (!registered) {
    registered = true;
    process.once("exit", registry.killAll);
  }
  registerOptionalShutdownHook("agy-acp-processes", registry.killAll);
  return registry.track(pid);
}

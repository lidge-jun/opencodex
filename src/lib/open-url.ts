import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

function windowsRundll32(): string {
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const candidate = join(windowsRoot, "System32", "rundll32.exe");
  return existsSync(candidate) ? candidate : "rundll32";
}

export type OpenUrlResult =
  | { status: "started" }
  | { status: "failed"; reason: "invalid-url" | "spawn-error" | "launcher-exit" };

const LAUNCHER_SETTLE_MS = 400;

/**
 * Never rejects. A browser that would not open is an inconvenience, not a login failure: the
 * URL is still a valid thing to open by hand, so the caller decides what to say about it.
 * Callers that genuinely do not care use `void openUrl(...)`.
 */
export function openUrl(url: string): Promise<OpenUrlResult> {
  if (!/^https?:\/\//i.test(url)) return Promise.resolve({ status: "failed", reason: "invalid-url" });
  const cmd =
    process.platform === "darwin" ? "open"
    : process.platform === "win32" ? windowsRundll32()
    : "xdg-open";
  const args = process.platform === "win32"
    ? ["url.dll,FileProtocolHandler", url]
    : [url];
  return new Promise<OpenUrlResult>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: OpenUrlResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", shell: false });
    // Headless hosts (no xdg-open) emit ENOENT as an async 'error' event; without a
    // listener that is an uncaught exception that kills the whole proxy/login flow.
    // It is also the signal itself: on Windows this is how a missing rundll32 arrives.
    child.on("error", () => settle({ status: "failed", reason: "spawn-error" }));
    child.on("spawn", () => {
      // Unref'd either way: this never keeps the process alive, it only decides what to report.
      timer = setTimeout(() => settle({ status: "started" }), LAUNCHER_SETTLE_MS);
      timer.unref?.();
    });
    child.on("exit", code => settle(code === 0 || code === null
      ? { status: "started" }
      : { status: "failed", reason: "launcher-exit" }));
    child.unref();
  });
}

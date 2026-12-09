import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

/** Inputs for WSL detection; every field is a test seam that defaults to this process. */
export type WslRuntimeDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
  release?: string;
  procVersion?: string | null;
};

function readProcVersion(): string | null {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return null;
  }
}

/** True when this Linux process runs inside WSL (WSL env markers, or a Microsoft kernel string). */
export function isWslRuntime(deps: WslRuntimeDeps = {}): boolean {
  if ((deps.platform ?? process.platform) !== "linux") return false;
  const env = deps.env ?? process.env;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const version = `${deps.release ?? ""}\n${deps.procVersion ?? readProcVersion() ?? ""}`;
  return /microsoft|wsl/i.test(version);
}

/** Runs `wslinfo --networking-mode` and resolves its stdout; rejects with the spawn or exit error. */
export type WslinfoRunner = (timeoutMs: number) => Promise<string>;

const WSLINFO_TIMEOUT_MS = 2_000;
let conclusive: { mode: string | undefined } | undefined;
let pending: Promise<string | undefined> | undefined;

function runWslinfo(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("wslinfo", ["--networking-mode"], { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 4096 },
      (error, stdout) => { if (error) reject(error); else resolve(stdout); });
  });
}

/**
 * WSL's networking mode as `wslinfo` prints it ("nat", "mirrored", ...), lower-cased, or undefined
 * when it cannot be read. Concurrent callers share one lookup; each waits at most its own budget and
 * reads an unfinished lookup as undefined. Only a conclusive answer is cached: the printed mode, or a
 * missing `wslinfo` (an older WSL with no mode to read). A timeout or any other failure is not cached,
 * so a later call with budget left asks again.
 */
export async function wslNetworkingMode(budgetMs: number, run: WslinfoRunner = runWslinfo): Promise<string | undefined> {
  if (conclusive) return conclusive.mode;
  if (!(budgetMs > 0)) return undefined;
  if (!pending) {
    const lookup = run(WSLINFO_TIMEOUT_MS).then(
      stdout => {
        const mode = stdout.trim().toLowerCase();
        conclusive = { mode: /^[a-z0-9-]{1,32}$/.test(mode) ? mode : undefined };
        return conclusive.mode;
      },
      (error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === "ENOENT") conclusive = { mode: undefined };
        return undefined;
      },
    ).finally(() => {
      if (pending === lookup) pending = undefined;
    });
    pending = lookup;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([pending, budget]);
  } finally {
    clearTimeout(timer);
  }
}

export function resetWslNetworkingModeForTests(): void {
  conclusive = undefined;
  pending = undefined;
}

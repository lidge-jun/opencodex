import { isStandaloneBinary } from "../../lib/standalone";

const INHERITED_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TEMP", "TMP",
  "SHELL", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMSPEC", "PATHEXT", "SYSTEMDRIVE", "USERNAME", "TZ",
] as const;

export const EXIT_DRAIN_MS = 1_000;

export function baseScopedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
}

export function redactSecrets(text: string, tokenEnv: string | undefined, credential?: string): string {
  let redacted = text;
  if (credential) redacted = redacted.split(credential).join("[redacted]");
  if (tokenEnv) {
    const escaped = tokenEnv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    redacted = redacted.replace(new RegExp(`(${escaped}\\s*[:=]\\s*)\\S+`, "gi"), "$1[redacted]");
  }
  return redacted
    .replace(/(authorization\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{6,})\b/g, "[redacted]");
}

export function killOrphanedGroup(leaderPid: number): void {
  try {
    process.kill(leaderPid, 0);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
  }
  try { process.kill(-leaderPid, "SIGKILL"); } catch { /* usually nothing is left */ }
}

export function codeBuddyMcpInvocation(serverModulePath: string, catalogPath: string, standalone = isStandaloneBinary()): string[] {
  return standalone ? ["__codebuddy-mcp", catalogPath] : [serverModulePath, catalogPath];
}

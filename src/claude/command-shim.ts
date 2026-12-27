import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getConfigDir } from "../config";
import { tryAcquireShimRestoreLock } from "../codex/shim-restore-lock";
import { findExecutableOnPath } from "../remote-control/workspace-executable";
import { CLAUDE_SHIM_MARKER, findNativePosixClaude, supportsClaudeShim } from "./native-executable";
import { assertClientWritesAllowed } from "../features/kill-switches";

const names = ["claude", "activate.sh", "receipt.json"] as const;
const quote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";
const digest = (s: string): string => createHash("sha256").update(s).digest("hex");
const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const launcherUnavailable = "Claude shim launcher is unavailable. Run ocx claude-shim uninstall, then reinstall the shim with the current ocx launcher on PATH.";

function lockRecoveryMessage(lock: string): string {
  return `Claude shim lock is busy or its owner cannot be verified: ${lock}. Retry after the owner exits. If the lock is empty or has an unreadable owner record, verify that no shim operation is running, then move the lock directory out of the way and retry.`;
}

function privateEntry(path: string, directory: boolean, mode: number): void {
  const s = lstatSync(path);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)
      || s.uid !== process.getuid?.() || (s.mode & 0o777) !== mode) {
    throw new Error(`Unsafe or foreign Claude shim entry: ${path}`);
  }
}

function contents(path: string, mode: number): string {
  privateEntry(path, false, mode);
  if (lstatSync(path).size > 8192) throw new Error("Unexpected Claude shim artifact size.");
  return readFileSync(path, "utf8");
}

function inspect(root: string): { launcher: string | null } | null {
  try { privateEntry(root, true, 0o700); } catch (error) { if (missing(error)) return null; throw error; }
  if (readdirSync(root).sort().join(",") !== [...names].sort().join(",")) {
    throw new Error("Unexpected Claude shim directory contents; leaving them untouched.");
  }
  const receipt = contents(join(root, "receipt.json"), 0o600);
  const wrapper = contents(join(root, "claude"), 0o700);
  const activation = contents(join(root, "activate.sh"), 0o600);
  const hashes = [digest(wrapper), digest(activation)];
  if (wrapper.startsWith(`#!/bin/sh\n${CLAUDE_SHIM_MARKER}\n`)) {
    if (receipt === JSON.stringify(hashes)) return { launcher: null };
    try {
      const saved: unknown = JSON.parse(receipt);
      const launcher: unknown = Array.isArray(saved) ? saved[2] : undefined;
      if (typeof launcher === "string" && isAbsolute(launcher) && receipt === JSON.stringify([...hashes, launcher])) {
        return { launcher };
      }
    } catch { /* An unreadable receipt is handled as a mismatch below. */ }
  }
  throw new Error("Claude shim no longer matches its receipt; leaving it untouched.");
}

function assertLauncherAvailable(launcher: string | null): void {
  if (!launcher) {
    throw new Error("Claude shim receipt does not record the launcher. Run ocx claude-shim uninstall, then reinstall the shim.");
  }
  try {
    if (statSync(launcher).isFile()) {
      accessSync(launcher, constants.X_OK);
      return;
    }
  } catch { /* The recorded launcher cannot be executed. */ }
  throw new Error(launcherUnavailable);
}

export function claudeShimRoot(): string {
  return join(resolve(getConfigDir()), "claude-shim");
}

export function hasManagedClaudeShim(): boolean {
  try { return supportsClaudeShim() && inspect(claudeShimRoot()) !== null; } catch { return false; }
}

/** Private overlay only. An atomic directory rename makes all files visible together. */
export function manageClaudeShim(args: readonly string[]): number {
  if (args.length !== 1 || !["install", "status", "uninstall"].includes(args[0]!)) {
    console.error("Usage: ocx claude-shim <install|status|uninstall>");
    return 2;
  }
  if (!supportsClaudeShim()) {
    console.error("Claude command shims are supported on Linux and macOS.");
    return 1;
  }
  const root = claudeShimRoot();
  const activation = join(root, "activate.sh");
  const wrapper = join(root, "claude");
  const lock = `${root}.lock`;
  const action = args[0];
  try {
    if (action === "status") {
      if (lstatSync(lock, { throwIfNoEntry: false })) console.warn(lockRecoveryMessage(lock));
      const installed = inspect(root);
      if (!installed) { console.log("Claude shim: not installed"); return 0; }
      assertLauncherAvailable(installed.launcher);
      const selected = findExecutableOnPath("claude");
      const target = selected ? statSync(selected, { bigint: true }) : undefined;
      const own = statSync(wrapper, { bigint: true });
      console.log(`Claude shim: installed, ${target?.dev === own.dev && target?.ino === own.ino ? "active" : "inactive on PATH"}`);
      console.log(`Native Claude: ${findNativePosixClaude() ?? "not found"}\nActivation: . ${quote(activation)}`);
      return 0;
    }
    const home = dirname(root);
    if (action === "uninstall" && !inspect(root)) { console.log("Claude shim: not installed"); return 0; }
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const parent = lstatSync(home);
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o022)) {
      throw new Error("Claude shim requires a user-owned OpenCodex home that is not group/world writable.");
    }
    const lease = tryAcquireShimRestoreLock(undefined, lock);
    if (!lease) throw new Error(lockRecoveryMessage(lock));
    try {
      const installed = inspect(root);
      if (action === "install") {
        if (!installed) {
          assertClientWritesAllowed();
          const launcher = findExecutableOnPath("ocx");
          if (!launcher || !isAbsolute(launcher) || !findNativePosixClaude()) throw new Error("Put native Claude and the installed ocx launcher on PATH first.");
          const data = `#!/bin/sh\n${CLAUDE_SHIM_MARKER}\n`
            + `if [ ! -f ${quote(launcher)} ] || [ ! -x ${quote(launcher)} ]; then\n`
            + `  printf '%s\\n' ${quote(launcherUnavailable)} >&2\n  exit 127\nfi\n`
            // Open both channels, then unlink them before writing the credential-bearing plan.
            + `handoff=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/ocx-claude-exec.XXXXXXXX") || exit 1
{
  /bin/rm -f -- "$handoff/plan" "$handoff/command" && /bin/rmdir -- "$handoff" || exit 1
  cancel() {
    if [ -n "$!" ]; then
      kill -TERM "$!" 2>/dev/null
      wait "$!" 2>/dev/null
    fi
    trap - "$1"
    kill -s "$1" "$$"
    exit "$2"
  }
  trap 'cancel INT 130' INT
  trap 'cancel HUP 129' HUP
  trap 'cancel TERM 143' TERM
  OPENCODEX_HOME=${quote(home)} ${quote(launcher)} internal claude-shim-prepare -- "$@" <&7 4<&- 6<&- 7<&- &
  wait "$!" || exit "$?"
  trap - INT HUP TERM
  command=$(/bin/cat <&6) || exit 1
  [ -n "$command" ] || exit 1
  exec 3>&- 5>&- 6<&- 7<&-
  eval "$command"
} 3>"$handoff/plan" 4<"$handoff/plan" 5>"$handoff/command" 6<"$handoff/command" 7<&0
`;
          const env = `# Activate the OpenCodex Claude command shim\ncase "$PATH" in\n  ${quote(root)}|${quote(root)}:*) ;;\n  *) export PATH=${quote(root)}\${PATH:+:$PATH} ;;\nesac\n`;
          const stage = mkdtempSync(`${root}.stage-`);
          try {
            writeFileSync(join(stage, "claude"), data, { mode: 0o700, flag: "wx" });
            writeFileSync(join(stage, "activate.sh"), env, { mode: 0o600, flag: "wx" });
            writeFileSync(join(stage, "receipt.json"), JSON.stringify([digest(data), digest(env), launcher]), { mode: 0o600, flag: "wx" });
            inspect(stage);
            renameSync(stage, root);
          } finally { rmSync(stage, { recursive: true, force: true }); }
        } else assertLauncherAvailable(installed.launcher);
        console.log(`Claude shim: installed\nActivation: . ${quote(activation)}\nExecutable: ${wrapper}`);
      } else if (installed) {
        // Quarantine before removing so PATH never sees a partly uninstalled wrapper.
        const stage = mkdtempSync(`${root}.remove-`);
        const owned = join(stage, "owned");
        let deleted = false;
        try {
          renameSync(root, owned);
          if (!inspect(owned)) throw new Error("Claude shim changed during removal.");
          for (const name of names) { unlinkSync(join(owned, name)); deleted = true; }
          rmdirSync(owned);
        } catch (error) {
          if (deleted) throw new Error(`Claude shim removal interrupted; retained files at ${owned}`);
          if (readdirSync(stage).includes("owned")) {
            try { renameSync(owned, root); } catch { throw new Error(`Claude shim removal interrupted; retained files at ${owned}`); }
          }
          throw error;
        } finally {
          if (readdirSync(stage).length === 0) rmdirSync(stage);
        }
        console.log("Claude shim removed. Remove any activation line you added and refresh your shell command cache.");
      }
      return 0;
    } finally { lease.release(); }
  } catch (error) {
    console.error(`Claude shim: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

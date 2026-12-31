/**
 * Run src/oauth/credential-protocol/drain.mjs before an older version takes over this home.
 *
 * Shared by the npm launcher (plain Node) and the Bun updater. Every way back to an older version goes
 * through drainForDowngrade: a plain or orchestrated update to a lower version, the automatic rollback of
 * a version that did not start, the repair of a broken install from its backup, and the rollback command of the
 * container image (docker/state.ts).
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";
import { guardedSpawnSync } from "./mutation-guard.mjs";
import { effectiveCodexHome } from "./npm-state-snapshot.mjs";

const DRAIN = fileURLToPath(new URL("../oauth/credential-protocol/drain.mjs", import.meta.url));
/** Above the sum of the drain's own waits in practice. A drain that hangs must not hang the update. */
const DRAIN_TIMEOUT_MS = 120_000;

/** False only when this home has never exchanged a token under the protocol.
 * @param {string} home */
export function credentialDrainNeeded(home) {
  if (existsSync(join(home, "credential-retired.sqlite"))) return true;
  try { return readdirSync(join(home, "credential-wal")).some(name => name.endsWith(".json")); }
  catch (error) { return /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT"; }
}

/** @param {unknown} blocked @returns {string[]} */
function blockedLoginLines(blocked) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const entry of Array.isArray(blocked) ? blocked : []) {
    const name = entry?.store === "codex" ? "Codex pool" : String(entry?.provider ?? "").replace(/[^a-zA-Z0-9._-]/g, "");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size === 0) return [];
  return ["opencodex: these logins were paused, because their last refresh token may be used up: "
    + [...counts].map(([name, count]) => name + (count > 1 ? " (" + count + ")" : "")).join(", ") + ".",
  "  In the older version, sign in again first and then resume the account. Resuming without a new login can make the provider revoke it."];
}

/**
 * Returns null when the older version may start, otherwise the reason why it may not.
 *
 * @param {{
 *   home: string, bun: () => string | undefined, codexHome?: string, env?: Record<string, string | undefined>,
 *   say?: (line: string) => void,
 *   run?: (bin: string, args: string[], options: object) => { status: number | null, stdout?: unknown, error?: unknown, signal?: unknown },
 * }} options The caller has just been authorized to replace the package.
 * @returns {string | null}
 */
export function drainForDowngrade({
  home, bun, codexHome, env = process.env, say = line => console.error(line),
  run = (bin, args, options) => guardedSpawnSync(() => true, "package", bin, args, options),
}) {
  if (!credentialDrainNeeded(home)) return null;
  const refuse = (/** @type {string} */ why) => "recovery_required: interrupted login refreshes must be finished before an older version may run, and " + why;
  let directory;
  try {
    const runtime = bun();
    if (!runtime) return refuse("the Bun runtime for that is missing.");
    // Outside the package, which may be replaced or incomplete. Nothing else of this version is loaded.
    directory = mkdtempSync(join(tmpdir(), "ocx-credential-drain-"));
    const program = join(directory, "drain.mjs");
    copyFileSync(DRAIN, program);
    const system = process.platform === "win32" ? [trustedWindowsSystemDirectory()] : [];
    const result = run(runtime, ["--no-env-file", program, home, codexHome ?? effectiveCodexHome(), ...system], {
      cwd: directory, encoding: "utf8", timeout: DRAIN_TIMEOUT_MS, maxBuffer: 1_048_576, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], env,
    });
    const answer = typeof result.stdout === "string" ? JSON.parse(result.stdout) : undefined;
    if (answer?.schemaVersion !== 1) return refuse("the program for that gave no answer.");
    if (result.status === 0 && !result.error && !result.signal && (answer.status === "clean" || answer.status === "drained")) {
      if (answer.saved > 0) say("opencodex: finished " + answer.saved + " interrupted login refresh" + (answer.saved === 1 ? "" : "es") + " before the version change.");
      for (const line of blockedLoginLines(answer.blocked)) say(line);
      return null;
    }
    return refuse(typeof answer.message === "string" ? answer.message : "the program for that failed.");
  } catch {
    return refuse("the program for that could not run.");
  } finally {
    if (directory) { try { rmSync(directory, { recursive: true, force: true }); } catch { /* it holds no secret */ } }
  }
}

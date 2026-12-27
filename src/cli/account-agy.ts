import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import { baseScopedEnv } from "../adapters/coding-agent/turn";
import { resolveAgyBinary } from "../adapters/agy-acp/binary";
import { nextProfileName, profileLaunch, profileNames, profileRoot, registeredProfileNames, removeProfile, requireProfileVersion, selectedName, selectProfile, signedInProfile, validProfileName } from "../adapters/agy-acp/profiles";
import { RELOGIN_TICKET_ENV, reloginProfile } from "../adapters/agy-acp/relogin";

const usage = "Usage: ocx account agy list | add [name] | login <name|default> | use <name|default> | remove <name>";
const KILL_GRACE_MS = 3_000;

export function addProfile(root: string, name: string, login: (dir: string) => void): void {
  if (!validProfileName(name)) throw new Error("Use a lowercase account label starting with a letter (up to 32 letters, digits or hyphens).");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  profileNames(root); // Check ownership and permissions before starting login.
  const target = join(root, name);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("That account label already exists.");
  const pending = mkdtempSync(join(root, ".login-"));
  try {
    login(pending);
    if (!signedInProfile(pending)) throw new Error("agy did not finish signing in to this private account directory.");
    renameSync(pending, target);
  } finally {
    if (existsSync(pending)) rmSync(pending, { recursive: true, force: true });
  }
}

/** The installed CLI and its scoped environment, once a person can answer it. Only named accounts need a newer CLI. */
function interactiveCli(name: string): { binary: string; env: Record<string, string> } {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run account sign-in in a local interactive terminal.");
  const binary = resolveAgyBinary();
  if (!binary) throw new Error("Install the Antigravity CLI first.");
  const env = baseScopedEnv();
  if (name !== "default") requireProfileVersion(execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 10000, env }).trim());
  return { binary, env };
}

/** The CLI's own sign-in in this terminal. It stops with the terminal or when `signal` aborts. */
async function signIn({ binary, env }: ReturnType<typeof interactiveCli>, dir: string | undefined, signal: AbortSignal): Promise<void> {
  const profile = dir === undefined ? { args: [], env: {} } : profileLaunch(dir);
  const child = spawn(binary, ["acp", "--login", ...profile.args], { cwd: dir ?? homedir(), env: { ...env, ...profile.env }, stdio: "inherit" });
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    force ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
  };
  // Ctrl-C reaches the CLI by itself.
  process.on("SIGTERM", stop).on("SIGHUP", stop);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject).once("close", resolve); });
    if (code !== 0) throw new Error("Antigravity account sign-in did not complete.");
  } finally {
    clearTimeout(force);
    process.off("SIGTERM", stop).off("SIGHUP", stop);
    signal.removeEventListener("abort", stop);
  }
}

export async function cmdAgyAccount(args: string[]): Promise<number> {
  if (process.platform === "win32") throw new Error("Named agy profiles currently require macOS or Linux.");
  const root = profileRoot();
  const action = args[0];
  const name = args[1] ?? (action === "add" ? nextProfileName(root) : undefined);
  if (action === "list" && args.length === 1) {
    const active = selectedName();
    const signedIn = new Set(["default", ...profileNames(root)]);
    for (const label of ["default", ...registeredProfileNames(root)]) {
      console.log(label + (label === active ? " (selected)" : "") + (signedIn.has(label) ? "" : " (signed out)"));
    }
    return 0;
  }
  if (action === "use" && args.length === 2 && name) {
    selectProfile(name, getConfigDir(), root);
    console.log("Selected " + name + " for new Antigravity ACP turns.");
    return 0;
  }
  if (action === "remove" && args.length === 2 && name) {
    removeProfile(name, getConfigDir(), root);
    console.log("Removed " + name + " from Antigravity ACP accounts.");
    return 0;
  }
  if (action === "add" && args.length <= 2 && name) {
    const { binary, env } = interactiveCli(name);
    addProfile(root, name, dir => {
      const profile = profileLaunch(dir);
      const result = spawnSync(binary, ["acp", "--login", ...profile.args], {
        cwd: dir, env: { ...env, ...profile.env }, stdio: "inherit",
      });
      if (result.status !== 0) throw new Error("Antigravity account sign-in did not complete.");
    });
    console.log("Added " + name + ". Select it with ocx account agy use " + name + ".");
    return 0;
  }
  if (action === "login" && args.length === 2 && name) {
    const reserved = process.env[RELOGIN_TICKET_ENV] || undefined;
    // A Terminal closed right after the sign-in must not lose it, so the last steps always run.
    const finish = () => {};
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, finish);
    // The CLI is checked once the label is held, so a failed check also ends the wait in the dashboard.
    try { await reloginProfile(name, async (dir, signal) => signIn(interactiveCli(name), dir, signal), { config: getConfigDir(), root, reserved }); }
    finally { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, finish); }
    console.log("Signed in to " + name + " again.");
    return 0;
  }
  console.error(usage);
  return 1;
}

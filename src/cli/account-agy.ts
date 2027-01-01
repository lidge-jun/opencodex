import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import { baseScopedEnv } from "../adapters/coding-agent/turn";
import { resolveAgyBinary } from "../adapters/agy-acp/binary";
import { defaultProfileLaunch, nextProfileName, profileLaunch, profileNames, profileRoot, registeredProfileNames, removeProfile, requireProfileVersion, selectedName, selectProfile, signedInProfile, validProfileName } from "../adapters/agy-acp/profiles";
import { RELOGIN_TICKET_ENV, ReloginOpenError, reloginProfile } from "../adapters/agy-acp/relogin";
import { readTicket } from "../adapters/agy-acp/relogin-ticket";
import { cmdAgyStatus, type LocalAgyAccounts } from "./account-agy-status";
import type { AccountDeps } from "./account-api";
import { accountUsage, reportAccountSelectorError } from "./account-usage";

const USAGE = "Usage: ocx account agy [status|list] [--provider <id>] [--refresh] [--json] | add [name] | login <name|default> | use <name|default> | remove <name>";
const LABEL_RULE = "Use a lowercase account label starting with a letter (up to 32 letters, digits or hyphens).";
const KILL_GRACE_MS = 3_000;

export function addProfile(root: string, name: string, login: (dir: string) => void): void {
  if (!validProfileName(name)) throw new Error(LABEL_RULE);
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
export async function signInAgy(
  { binary, env }: ReturnType<typeof interactiveCli>, dir: string | undefined, signal: AbortSignal,
  recordWriter?: (pid: number) => Promise<void>,
): Promise<void> {
  const profile = dir === undefined ? defaultProfileLaunch() : profileLaunch(dir);
  const options = { cwd: dir ?? homedir(), env: { ...env, ...profile.env } };
  // Keep the terminal on fd 0. Only a registered default writer may exec agy.
  // If the wrapper dies first, EOF on fd 3 exits the shell without running it.
  const child = recordWriter
    ? spawn("/bin/sh", ["-c", 'IFS= read -r ack <&3 && [ "$ack" = start ] && exec "$@" 3<&-', "agy-login", binary, "acp", "--login", ...profile.args],
      { ...options, stdio: ["inherit", "inherit", "inherit", "pipe"] })
    : spawn(binary, ["acp", "--login", ...profile.args], { ...options, stdio: "inherit" });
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
    let failed = false;
    const closed = new Promise<number | null>(resolve => {
      child.once("error", () => { failed = true; }).once("close", resolve);
    });
    if (recordWriter && child.pid) {
      const gate = child.stdio[3];
      try {
        if (!gate || !("end" in gate)) throw new Error("Could not start sign-in.");
        gate.once("error", () => { failed = true; });
        await recordWriter(child.pid);
        signal.throwIfAborted();
        gate.end("start\n");
      } catch (error) {
        gate?.destroy();
        stop();
        await closed;
        throw error;
      }
    }
    const code = await closed;
    if (failed || code !== 0) throw new Error("Antigravity account sign-in did not complete.");
  } finally {
    clearTimeout(force);
    process.off("SIGTERM", stop).off("SIGHUP", stop);
    signal.removeEventListener("abort", stop);
  }
}

/** The accounts saved on this machine. A signed-out one keeps its label and stays listed. */
function localAccounts(root: string): LocalAgyAccounts {
  const named = process.platform === "win32" ? [] : registeredProfileNames(root);
  const signedIn = new Set(named.length > 0 ? profileNames(root) : []);
  return { names: ["default", ...named], selected: selectedName(), signedOut: named.filter(name => !signedIn.has(name)) };
}

export async function cmdAgyAccount(args: string[], deps: AccountDeps = {}): Promise<number> {
  const usage = accountUsage("agy", args, USAGE);
  const action = args[0] === undefined || args[0].startsWith("-") ? "status" : args[0];
  const root = profileRoot();
  if (action === "status") return cmdAgyStatus(args[0] === "status" ? args.slice(1) : args, deps, usage);
  if (action === "list") return cmdAgyStatus(args.slice(1), deps, usage, () => localAccounts(root));
  if (!["add", "login", "use", "remove"].includes(action) || args.length > 2 || (action !== "add" && !args[1])) return usage();
  const defaultAllowed = action === "use" || action === "login";
  if (args[1] && !validProfileName(args[1]) && !(defaultAllowed && args[1] === "default")) return usage(`Error: ${LABEL_RULE}`);
  if (process.platform === "win32") throw new Error("Named agy profiles currently require macOS or Linux.");
  const name = args[1] || nextProfileName(root);
  const held = lstatSync(join(root, name), { throwIfNoEntry: false }) !== undefined;
  if (action === "add") {
    // A directory without a finished sign-in is not listed, but it still holds the label.
    if (held) return reportAccountSelectorError("exists", "That account label already exists. Sign in to a listed account again with ocx account agy login.", false);
  } else {
    // Only a signed-in account can be selected. Signing in again and removal also work on a signed-out one.
    const known = name === "default" || (action === "use" ? profileNames(root) : registeredProfileNames(root)).includes(name);
    // removeProfile also clears what is left without the account's directory: a removal that was cut short, or a killed sign-in.
    const leftover = action === "remove" && !held
      && (lstatSync(join(root, ".removing-" + name), { throwIfNoEntry: false }) !== undefined || readTicket(name, root) !== undefined);
    if (!known && !leftover) return reportAccountSelectorError("not_found", action === "use" ? "Unknown or signed-out Antigravity account." : "Unknown Antigravity account.", false);
  }
  if (action === "use") {
    selectProfile(name, getConfigDir(), root);
    console.log("Selected " + name + " for new Antigravity ACP turns.");
    return 0;
  }
  if (action === "remove") {
    removeProfile(name, getConfigDir(), root);
    console.log("Removed " + name + " from Antigravity ACP accounts.");
    return 0;
  }
  if (action === "login") {
    const reserved = process.env[RELOGIN_TICKET_ENV] || undefined;
    // A Terminal closed right after the sign-in must not lose it, so the last steps always run.
    const finish = () => {};
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, finish);
    // The CLI is checked once the label is held, so a failed check also ends the wait in the dashboard.
    try { await reloginProfile(name, (dir, signal, recordWriter) => signInAgy(interactiveCli(name), dir, signal, recordWriter), { config: getConfigDir(), root, reserved }); }
    catch (error) {
      if (error instanceof ReloginOpenError) return reportAccountSelectorError("busy", error.message, false);
      throw error;
    }
    finally { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, finish); }
    console.log("Signed in to " + name + " again.");
    return 0;
  }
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

/**
 * opencode v2 background service detection for `ocx opencode` (#9045).
 *
 * `ocx opencode` hands its provider blocks to opencode through `OPENCODE_CONFIG_CONTENT` in the
 * launched client's environment. An opencode v2 client attaches to a background service that is
 * already running, and that service loaded its config before the variable existed, so the blocks
 * never apply there. `--standalone` runs a private server that does read the variable. This module
 * asks `opencode service status` whether a service is running and decides, from the user's own
 * arguments, whether the launch can be moved to `--standalone` without changing what they asked for.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { commandInvocation } from "../lib/win-exec";

export type OpencodeServiceState =
  | { kind: "running"; url?: string }
  | { kind: "stopped" }
  | { kind: "unknown" };

/** Runs `opencode service status` and resolves its stdout; rejects on spawn failure, exit or timeout. */
export type OpencodeServiceStatusRunner = (env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<string>;

export const OPENCODE_SERVICE_STATUS_TIMEOUT_MS = 2_500;
const STATUS_STDOUT_MAX_BYTES = 16 * 1024;
const PRINTABLE_URL = /^https?:\/\/[A-Za-z0-9.:[\]-]{1,200}\/?$/;

/** `opencode service status` prints the service URL when it runs and `stopped` when it does not. */
export function parseOpencodeServiceStatus(stdout: string): OpencodeServiceState {
  const url = /https?:\/\/\S+/.exec(stdout)?.[0];
  if (url) return PRINTABLE_URL.test(url) ? { kind: "running", url } : { kind: "running" };
  if (/\bstopped\b/i.test(stdout)) return { kind: "stopped" };
  return { kind: "unknown" };
}

function runServiceStatus(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  const inv = commandInvocation("opencode", ["service", "status"]);
  return new Promise((resolveRun, reject) => {
    // stderr is discarded at the source so its volume can never fail the probe; stdout is capped.
    const child = spawn(inv.file, inv.args, { ...inv.options, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill("SIGKILL");
        reject(error);
      } else {
        resolveRun(Buffer.concat(chunks).toString("utf8"));
      }
    };
    const timer = setTimeout(() => settle(new Error("opencode service status timed out")), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > STATUS_STDOUT_MAX_BYTES) settle(new Error("opencode service status printed too much"));
      else chunks.push(chunk);
    });
    child.on("error", error => settle(error));
    child.on("close", (code, signal) => {
      if (code === 0 && !signal) settle();
      else settle(new Error(`opencode service status exited with ${signal ?? code}`));
    });
  });
}

/**
 * Whether an opencode background service is running. Every failure is "unknown": opencode v1 has no
 * `service` command, a missing CLI is ENOENT (or exit 9009 through cmd.exe), and a slow probe times
 * out. Callers keep today's behaviour for "unknown", so v1 users are not affected.
 */
export async function probeOpencodeService(
  env: NodeJS.ProcessEnv,
  run: OpencodeServiceStatusRunner = runServiceStatus,
  timeoutMs = OPENCODE_SERVICE_STATUS_TIMEOUT_MS,
): Promise<OpencodeServiceState> {
  try {
    return parseOpencodeServiceStatus(await run(env, timeoutMs));
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Top-level opencode commands and aliases, including older names. Any of these as the first positional
 * is an explicit command whose arguments are left alone; listing a name opencode lacks only withholds
 * the automatic flag from a project directory of that name.
 */
const OPENCODE_COMMANDS = new Set([
  "acp", "agent", "api", "attach", "auth", "completion", "debug", "export", "github", "import", "login",
  "logout", "machine", "mcp", "mini", "models", "pair", "plugin", "pr", "reload", "run", "serve", "service",
  "session", "stats", "uninstall", "update", "upgrade", "web",
]);

/** Flags that take a separate value, so that value is not read as a command or project path. */
const VALUE_FLAGS = new Set([
  "-m", "--model", "--agent", "--port", "--hostname", "--server", "-s", "--session", "-p", "--prompt",
  "--log-level", "--title",
]);

export type OpencodeLaunchMode =
  /** The user chose `--standalone`: the private server reads the injected blocks. */
  | "standalone"
  /** The user named a server with `--server`; the blocks cannot reach it. */
  | "server"
  /** A TUI, `run`, `mini`, `debug config` or `debug agents` launch that accepts `--standalone`. */
  | "eligible"
  /** Any other command: its arguments are passed through unchanged. */
  | "other";

function optionArgs(args: readonly string[]): readonly string[] {
  const separator = args.indexOf("--");
  return separator < 0 ? args : args.slice(0, separator);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(resolve(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Classify the user's arguments; only those before a bare `--` count. */
export function classifyOpencodeLaunch(
  args: readonly string[],
  deps: { isDirectory?: (path: string) => boolean } = {},
): OpencodeLaunchMode {
  const options = optionArgs(args);
  if (options.includes("--standalone")) return "standalone";
  if (options.some(arg => arg === "--server" || arg.startsWith("--server="))) return "server";
  const positionals: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i]!;
    if (arg.startsWith("-")) {
      if (VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    positionals.push(arg);
  }
  const [first, second] = positionals;
  if (first === undefined) return "eligible";
  if (first === "run" || first === "mini") return "eligible";
  if (first === "debug") return second === "config" || second === "agents" ? "eligible" : "other";
  if (OPENCODE_COMMANDS.has(first)) return "other";
  // A TUI launch can name a project directory; any other word may be a command this list lacks.
  return (deps.isDirectory ?? isDirectory)(first) ? "eligible" : "other";
}

/** Add `--standalone` before a bare `--` separator, or at the end. */
export function withStandalone(args: readonly string[]): string[] {
  const separator = args.indexOf("--");
  return separator < 0 ? [...args, "--standalone"] : [...args.slice(0, separator), "--standalone", ...args.slice(separator)];
}


/**
 * Finding and running the official `qwencloud` CLI.
 *
 * Three places can provide it, in this order: the `OPENCODEX_QWENCLOUD_BIN` override, `qwencloud`
 * on PATH, and the copy the dashboard installs under the OpenCodex home. The last one runs under
 * this process's Bun, so it needs neither Node nor a global install.
 */
import { accessSync, constants, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { killWindowsProcessTreeAsync } from "../../adapters/coding-agent/process-tree";
import { getConfigDir } from "../../config/paths";

export const QWENCLOUD_BIN_ENV = "OPENCODEX_QWENCLOUD_BIN";
const MAX_OUTPUT_BYTES = 256 * 1024;

/**
 * What the child may see. Anything else, provider API keys and the OpenCodex admin token included,
 * stays in this process.
 */
const CLI_ENV_NAMES = [
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "PATHEXT", "TMPDIR", "TEMP", "TMP",
  "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
  "QWENCLOUD_CONFIG_DIR", "QWENCLOUD_KEYRING",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
  // Windows: the `.cmd` shim and the keychain's PowerShell calls need these.
  "windir", "ComSpec", "PSModulePath",
];

export type QwenCli = {
  /** Command and leading arguments; the CLI's own arguments follow. */
  argv: string[];
  source: "override" | "path" | "managed";
};

export type QwenCliResult = { exitCode: number; stdout: string };
export type QwenCliRunner = (cli: QwenCli, args: readonly string[], timeoutMs: number) => Promise<QwenCliResult | null>;

let accountEpoch = 0;

/** Changes when the CLI account signs in or out, so a status run cannot outlive that account. */
export function qwenAccountEpoch(): number {
  return accountEpoch;
}

export function advanceQwenAccountEpoch(): void {
  accountEpoch += 1;
}

/** A set override that is not an absolute runnable path. It must not fall through to another CLI. */
export function invalidQwenCliOverride(
  env: NodeJS.ProcessEnv = process.env,
  runnable: (path: string) => boolean = isRunnable,
): boolean {
  const override = env[QWENCLOUD_BIN_ENV]?.trim();
  return Boolean(override) && !(override !== undefined && isAbsolute(override) && runnable(override));
}

/** Directory the dashboard install owns. `cli/` holds the package, `auth/` its sign-in. */
export function managedQwenCliRoot(): string {
  return join(getConfigDir(), "tools", "qwencloud");
}

export function managedQwenCliEntry(cliDir = join(managedQwenCliRoot(), "cli")): string {
  return join(cliDir, "node_modules", "@qwencloud", "qwencloud-cli", "dist", "bin", "qwencloud.js");
}

function isRunnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveQwenCli(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  runnable: (path: string) => boolean = isRunnable,
  managedEntry: string = managedQwenCliEntry(),
): QwenCli | undefined {
  const override = env[QWENCLOUD_BIN_ENV]?.trim();
  // A stale override must not count as an installed CLI, nor silently select another one.
  if (override) return isAbsolute(override) && runnable(override) ? { argv: [override], source: "override" } : undefined;
  const onPath = which("qwencloud");
  if (onPath) return { argv: [onPath], source: "path" };
  return existsSync(managedEntry) ? { argv: [process.execPath, managedEntry], source: "managed" } : undefined;
}

export function scopedQwenCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  cli?: QwenCli,
  cwd = process.cwd(),
): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const name of CLI_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined) scoped[name] = value;
  }
  // The CLI resolves a relative config dir against its cwd. Each spawn uses a fresh temp cwd, so
  // an inherited relative path would split one sign-in across directories.
  const inherited = env.QWENCLOUD_CONFIG_DIR?.trim();
  if (inherited) scoped.QWENCLOUD_CONFIG_DIR = isAbsolute(inherited) ? inherited : resolve(cwd, inherited);
  else if (cli?.source === "managed") scoped.QWENCLOUD_CONFIG_DIR = join(managedQwenCliRoot(), "auth");
  if (cli?.source === "managed") {
    // A compiled OpenCodex binary runs a script as Bun only with this set.
    scoped.BUN_BE_BUN = "1";
  } else if (cli) {
    // The npm shim is `#!/usr/bin/env node`, and a service manager's PATH often lacks the directory
    // that holds both (nvm, volta, Homebrew).
    scoped.PATH = [dirname(cli.argv[0]!), scoped.PATH].filter(Boolean).join(delimiter);
  }
  return scoped;
}

async function readBounded(stream: ReadableStream<Uint8Array>): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_OUTPUT_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function killQwenCli(child: { pid: number; kill(signal: "SIGKILL"): void }): void {
  // On Windows the npm install is a `.cmd` shim: killing it alone would leave Node running.
  if (process.platform === "win32") void killWindowsProcessTreeAsync(child.pid).catch(() => child.kill("SIGKILL"));
  else child.kill("SIGKILL");
}

/** Spawns in an empty private directory; the caller removes it through `dispose`. */
export function spawnQwenCli(cli: QwenCli, args: readonly string[]) {
  // The CLI reads `.qwencloud.json` from its working directory: a file in whatever directory the
  // proxy was started from must not redirect its endpoints.
  const cwd = mkdtempSync(join(tmpdir(), "ocx-qwencloud-"));
  const dispose = () => {
    // A straggler can still hold the directory on Windows; a leftover temp folder is not a failure.
    try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  try {
    const child = Bun.spawn([...cli.argv, ...args], {
      cwd,
      env: scopedQwenCliEnv(process.env, cli),
      stdin: "ignore",
      stdout: "pipe",
      // Never read or logged: CLI diagnostics can carry account identifiers.
      stderr: "ignore",
      windowsHide: true,
    });
    return { child, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export const runQwenCli: QwenCliRunner = async (cli, args, timeoutMs) => {
  const { child, dispose } = spawnQwenCli(cli, args);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { timedOut = true; killQwenCli(child); resolve(null); }, timeoutMs);
    });
    // Raced, not just killed: a grandchild holding stdout open must not stall the caller.
    const finished = readBounded(child.stdout).then(async stdout => {
      if (stdout === null) { killQwenCli(child); return null; }
      return { exitCode: await child.exited, stdout };
    });
    const result = await Promise.race([finished, deadline]);
    return timedOut ? null : result;
  } finally {
    clearTimeout(timer);
    dispose();
  }
};

export function parseQwenCliJson(stdout: string): Record<string, unknown> | null {
  // Notices such as an update hint may precede the document.
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const value: unknown = JSON.parse(stdout.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

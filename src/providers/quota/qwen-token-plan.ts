/**
 * Qwen Cloud Token Plan quota, read through the official `qwencloud` CLI.
 *
 * The plan's `sk-sp-` API key cannot read remaining quota: Qwen Cloud serves it only to a signed-in
 * account, and the CLI holds that sign-in (OAuth device flow, `qwencloud auth login`). OpenCodex
 * never reads the CLI's stored credentials and never calls its gateway itself; it runs one fixed,
 * read-only command and parses the documented `--format json` output.
 *
 * The figures belong to the account the CLI is signed in to, which OpenCodex cannot match against
 * the configured API key. So they are display-only and reported per provider, never per key, and
 * never used for routing.
 */
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { killWindowsProcessTreeAsync } from "../../adapters/coding-agent/process-tree";
import { QWEN_CLOUD_TOKEN_PLAN_BASE_URL } from "../base-url-choices";
import { markDisplayOnlyQuota, type ProviderQuota } from "../quota-types";
import { normalizePercent, normalizeResetAt, asRecord } from "../quota-wire";
import type { OcxProviderConfig } from "../../types";
import {
  AUTHORITATIVE_EMPTY_QUOTA,
  report,
  TERMINAL_QUOTA_FAILURE,
  type ProviderQuotaProbeResult,
} from "./report-cache";

export const QWENCLOUD_BIN_ENV = "OPENCODEX_QWENCLOUD_BIN";
const STATUS_ARGS = ["subscription", "tokenplan", "status", "--edition", "individual", "--format", "json"];
/**
 * The CLI starts Node and makes several gateway calls, so it gets more room than an HTTP probe, but
 * the quota report waits for it: this stays well under the dashboard's 20-second fetch deadline.
 */
const CLI_TIMEOUT_MS = 12_000;
export const QWEN_CLI_QUOTA_SOURCE = "qwen-cloud:cli-token-plan";
const MAX_OUTPUT_BYTES = 256 * 1024;
/** The CLI's documented exit code for a missing or expired sign-in. */
const CLI_AUTH_EXIT_CODE = 2;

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

export type QwenCliRunner = (binary: string) => Promise<{ exitCode: number; stdout: string } | null>;

/** The configured absolute override, else `qwencloud` on PATH; undefined when neither resolves. */
export function resolveQwenCloudBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  runnable: (path: string) => boolean = isRunnable,
): string | undefined {
  const override = env[QWENCLOUD_BIN_ENV]?.trim();
  // A stale override must not count as an installed CLI.
  if (override) return isAbsolute(override) && runnable(override) ? override : undefined;
  return which("qwencloud") ?? undefined;
}

function isRunnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function scopedQwenCliEnv(env: NodeJS.ProcessEnv = process.env, binary?: string): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const name of CLI_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined) scoped[name] = value;
  }
  // The npm shim is `#!/usr/bin/env node`, and a service manager's PATH often lacks the directory
  // that holds both (nvm, volta, Homebrew).
  if (binary) scoped.PATH = [dirname(binary), scoped.PATH].filter(Boolean).join(delimiter);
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

function killCli(child: { pid: number; kill(signal: "SIGKILL"): void }): void {
  // On Windows the npm install is a `.cmd` shim: killing it alone would leave Node running.
  if (process.platform === "win32") void killWindowsProcessTreeAsync(child.pid).catch(() => child.kill("SIGKILL"));
  else child.kill("SIGKILL");
}

const runQwenCliOnce: QwenCliRunner = async binary => {
  // The CLI reads `.qwencloud.json` from its working directory, so it gets an empty private one:
  // a file in whatever directory the proxy was started from must not redirect its endpoints.
  const cwd = mkdtempSync(join(tmpdir(), "ocx-qwencloud-"));
  try {
    const child = Bun.spawn([binary, ...STATUS_ARGS], {
      cwd,
      env: scopedQwenCliEnv(process.env, binary),
      stdin: "ignore",
      stdout: "pipe",
      // Never read or logged: CLI diagnostics can carry account identifiers.
      stderr: "ignore",
      windowsHide: true,
    });
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { timedOut = true; killCli(child); resolve(null); }, CLI_TIMEOUT_MS);
    });
    try {
      // Raced, not just killed: a grandchild holding stdout open must not stall the quota refresh.
      const finished = readBounded(child.stdout).then(async stdout => {
        if (stdout === null) { killCli(child); return null; }
        return { exitCode: await child.exited, stdout };
      });
      const result = await Promise.race([finished, deadline]);
      return timedOut ? null : result;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    // A straggler can still hold the directory on Windows; a leftover temp folder is not a failure.
    try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
  }
};

const running = new Map<string, ReturnType<QwenCliRunner>>();

/** Forced refreshes skip the report cache, so concurrent ones share the run already in progress. */
export function shareQwenCliRuns(run: QwenCliRunner): QwenCliRunner {
  return binary => {
    const pending = running.get(binary);
    if (pending) return pending;
    const next = run(binary).finally(() => running.delete(binary));
    running.set(binary, next);
    return next;
  };
}

const runQwenCli = shareQwenCliRuns(runQwenCliOnce);

function parseStatusJson(stdout: string): Record<string, unknown> | null {
  // Notices such as an update hint may precede the document.
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return asRecord(JSON.parse(stdout.slice(start, end + 1)));
  } catch {
    return null;
  }
}

/**
 * Personal edition windows from `subscription tokenplan status`. Absolute Credits are omitted by
 * the CLI for this edition, so only the used percentage and reset time are read.
 */
export function parseQwenTokenPlanStatus(body: Record<string, unknown> | null): ProviderQuota | null | "not_subscribed" {
  const individual = asRecord(body?.individual);
  if (!individual) return null;
  if (individual.status === "not_subscribed") return "not_subscribed";
  if (individual.status !== "active") return null;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  const tiers = Array.isArray(individual.tiers) ? individual.tiers.map(asRecord) : [];
  for (const window of ["weekly", "monthly"] as const) {
    const tier = tiers.find(row => row?.windowType === window);
    const credits = asRecord(individual[`${window}Credits`]);
    const percent = normalizePercent(tier?.usedPct ?? credits?.usedPct);
    if (percent === undefined) continue;
    const resetAt = normalizeResetAt(tier?.resetAt ?? credits?.resetTime);
    quota[`${window}Percent`] = percent;
    if (resetAt !== undefined) quota[`${window}ResetAt`] = resetAt;
  }
  return quota.weeklyPercent === undefined && quota.monthlyPercent === undefined ? null : quota;
}

export async function fetchQwenTokenPlanQuota(
  provider: string,
  binary: string,
  run: QwenCliRunner = runQwenCli,
): Promise<ProviderQuotaProbeResult> {
  const result = await run(binary);
  if (!result) return null;
  // Signed out: drop the previous reading instead of showing it as current.
  if (result.exitCode === CLI_AUTH_EXIT_CODE) return TERMINAL_QUOTA_FAILURE;
  if (result.exitCode !== 0) return null;
  const quota = parseQwenTokenPlanStatus(parseStatusJson(result.stdout));
  if (quota === "not_subscribed") return AUTHORITATIVE_EMPTY_QUOTA;
  if (!quota) return null;
  return report(provider, QWEN_CLI_QUOTA_SOURCE, markDisplayOnlyQuota(quota));
}

/**
 * The CLI reader applies only to a key provider pointed at Qwen Cloud's own Token Plan endpoint
 * on a machine that has the CLI. Pay-as-you-go, custom and lookalike destinations get nothing.
 */
export function qwenTokenPlanQuotaBinary(config: OcxProviderConfig): string | undefined {
  if (config.disabled === true || (config.authMode ?? "key") !== "key") return undefined;
  if (config.baseUrl?.replace(/\/+$/, "") !== QWEN_CLOUD_TOKEN_PLAN_BASE_URL) return undefined;
  return resolveQwenCloudBinary();
}

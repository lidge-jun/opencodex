import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../quota-types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Accept only the CLI's local usage command, never a model response. */
export function parseAgyUsage(value: unknown): ProviderQuota | null {
  const root = record(value), command = record(root?.command), data = record(command?.data);
  if (root?.status !== "SUCCESS" || root.num_turns !== 0 || command?.name !== "usage" || !Array.isArray(data?.groups)) return null;
  const windows = new Map<string, ProviderQuotaWindow>();
  for (const item of data.groups) {
    const group = record(item);
    if (!group || !Array.isArray(group.buckets)) continue;
    const name = typeof group.name === "string" ? group.name : "Other";
    for (const item of group.buckets) {
      const bucket = record(item);
      if (!bucket || (bucket.window !== "5h" && bucket.window !== "weekly") || typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) continue;
      const identity = `${typeof bucket.id === "string" ? bucket.id : ""} ${name}`;
      const family = /gemini/i.test(identity) ? "Gem" : /claude|\b3p\b|gpt|opus|sonnet/i.test(identity) ? "Cla" : name.slice(0, 100);
      const label = `${family}${bucket.window === "weekly" ? " (Weekly)" : ""}`;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      if (!windows.has(label)) windows.set(label, { label, percent: (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100, ...(Number.isFinite(reset) && reset > 0 ? { resetAt: reset } : {}) });
    }
  }
  return windows.size ? markDisplayOnlyQuota({ customWindows: [...windows.values()], updatedAt: Date.now() }) : null;
}

import { StringDecoder } from "node:string_decoder";
import { accountReportCurrent, report } from "./report-cache";
import { getConfigDir } from "../../config/paths";
import { agyAcpNetworkEnv, agyAcpProbeEnv } from "../../adapters/agy-acp/env";
import { parseAgyVersion, probeAgyVersion, readAgyExecutable, resolveAgyBinary, versionAtLeast } from "../../adapters/agy-acp/binary";
import { AgyAcpCleanupError, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn } from "../../adapters/agy-acp/process";
import { agyCatalogSelection, launchForProfile } from "../../adapters/agy-acp/profiles";
import type { OcxProviderConfig } from "../../types";

export const MIN_USAGE_VERSION = [1, 5, 20] as const;
const failed = { ok: false, detail: "agy usage check failed or timed out" } as const;
type UsageResult = { ok: true; quota: ProviderQuota } | { ok: false; detail: string };
type Run = (binary: string, args: string[], options: { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }) => Promise<string | undefined>;

export interface AgyChildIo {
  spawn: AgyAcpSpawn;
  reap: (child: AgyAcpChild) => Promise<void>;
  platform: NodeJS.Platform;
}
const defaultChildIo: AgyChildIo = {
  spawn: defaultAgyAcpSpawn,
  reap: child => reapProcessTree(child, { graceMs: 0, reapTimeoutMs: 5000 }),
  platform: process.platform,
};

/**
 * Collect a bounded response; stderr is drained without being retained. A process tree that is
 * still running (timeout, abort, oversize) is always reaped. After a natural Windows exit taskkill
 * can no longer address the tree (it needs the live leader's PID), so the completed answer is kept;
 * a descendant that outlived a normally exiting `agy -p` is not reached on Windows. Elsewhere an
 * unconfirmed reap rejects with AgyAcpCleanupError and the caller keeps the workspace.
 */
export async function runAgyChild(binary: string, args: string[], options: { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }, io: AgyChildIo = defaultChildIo): Promise<string | undefined> {
  let child: AgyAcpChild | undefined;
  let closed = false;
  try {
    child = io.spawn(binary, args, { cwd: options.cwd, env: options.env });
    const active = child;
    return await new Promise<string | undefined>(resolve => {
      let output = "", size = 0, done = false;
      const decoder = new StringDecoder("utf8");
      const finish = (result?: string) => { if (done) return; done = true; clearTimeout(timer); options.signal?.removeEventListener("abort", abort); resolve(result); };
      const abort = () => finish();
      const timer = setTimeout(abort, Math.max(0, options.timeout));
      if (options.signal?.aborted) finish(); else options.signal?.addEventListener("abort", abort, { once: true });
      active.stderr?.resume();
      active.stdin?.on("error", () => {});
      active.stdin?.end();
      active.stdout?.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 256 * 1024) finish(); else output += decoder.write(chunk); });
      active.once("error", () => finish());
      active.once("close", (code: number | null) => { closed = true; finish(code === 0 ? output + decoder.end() : undefined); });
    });
  } finally {
    if (child?.pid !== undefined && !(closed && io.platform === "win32")) await io.reap(child);
  }
}

export interface AgyUsageDeps {
  binary?: string;
  version?: (binary: string, env: Record<string, string>, cwd: string) => Promise<string | undefined>;
  run?: Run;
  profileEnv?: Record<string, string>;
  hostEnv?: NodeJS.ProcessEnv;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  configDir?: string;
  profile?: string;
  signal?: AbortSignal;
  budgetMs?: number;
}

/** A local CLI probe, isolated from turn execution and bounded by one deadline. */
export async function runAgyUsage(deps: AgyUsageDeps = {}): Promise<UsageResult> {
  const started = Date.now(), budget = deps.budgetMs ?? 30_000;
  const binary = deps.binary ?? resolveAgyBinary();
  const executable = binary && readAgyExecutable(binary);
  if (!executable) return { ok: false, detail: "agy CLI < 1.5.20 — run agy update" };
  let workspace: Awaited<ReturnType<typeof createTurnWorkspace>> | undefined;
  // Like the turn reaper: a tree that could not be confirmed gone keeps its workspace.
  let retainWorkspace = false;
  const noteCleanup = (error: unknown): void => { if (error instanceof AgyAcpCleanupError) retainWorkspace = true; };
  try {
    workspace = await createTurnWorkspace(deps.configDir ?? getConfigDir());
    const offline = agyAcpProbeEnv(workspace, deps.hostEnv);
    const verdict = deps.version
      ? await deps.version(executable.path, offline, workspace.dir)
      : await probeAgyVersion(executable.path, path => runAgyChild(path, ["--version"], { cwd: workspace!.dir, env: offline, timeout: Math.min(5000, Math.max(1, budget - (Date.now() - started))), signal: deps.signal }).catch(error => { noteCleanup(error); return undefined; })).then(v => v.ok || v.reason === "too_old" ? v.version : undefined);
    if (retainWorkspace) return failed;
    const parsed = verdict && parseAgyVersion(verdict);
    if (!parsed || !versionAtLeast(parsed, MIN_USAGE_VERSION)) return { ok: false, detail: `agy ${parsed ? parsed.join(".") : "CLI"} < 1.5.20 — run agy update` };
    if (readAgyExecutable(binary!)?.identity !== executable.identity || deps.signal?.aborted) return failed;
    const remaining = budget - (Date.now() - started);
    if (remaining <= 0) return failed;
    const profile = deps.profileEnv ?? launchForProfile(deps.profile ?? "default", verdict!).env;
    const env = { ...agyAcpNetworkEnv(workspace, deps.provider, deps.hostEnv), ...profile };
    const output = await (deps.run ?? runAgyChild)(executable.path, ["-p", "/usage", "--output-format", "json", "--print-timeout", "25s"], { cwd: workspace.dir, env, timeout: remaining, signal: deps.signal });
    if (output === undefined) return failed;
    const quota = parseAgyUsage(JSON.parse(output));
    return quota ? { ok: true, quota } : failed;
  } catch (error) { noteCleanup(error); return failed; }
  finally { if (workspace && !retainWorkspace) await workspace.remove().catch(() => { /* remove() warns with fixed text */ }); }
}

const flights = new Map<string, Promise<UsageResult>>();
/** The last probe queued per profile and binary: one `agy -p` at a time for the same identity. */
const queues = new Map<string, Promise<unknown>>();
export function probeAgyUsage(provider: Pick<OcxProviderConfig, "proxy" | "noProxy">, configDir = getConfigDir()): Promise<UsageResult> {
  const selection = agyCatalogSelection(configDir), binary = resolveAgyBinary(), executable = binary && readAgyExecutable(binary);
  if (!selection || !executable) return Promise.resolve(failed);
  const owner = JSON.stringify([selection.authority, executable.identity]);
  // Share a flight only when the child would also take the same network route.
  const key = JSON.stringify([owner, provider.proxy ?? null, provider.noProxy ?? null]);
  const existing = flights.get(key);
  if (existing) return existing;
  const previous = queues.get(owner) ?? Promise.resolve();
  const pending: Promise<UsageResult> = previous.catch(() => undefined)
    .then(() => runAgyUsage({ binary, configDir, profile: selection.name, provider }))
    .finally(() => {
      flights.delete(key);
      if (queues.get(owner) === pending) queues.delete(owner);
    });
  flights.set(key, pending);
  queues.set(owner, pending);
  return pending;
}

export async function fetchAgyAcpQuota(name: string, provider: OcxProviderConfig) {
  const configDir = getConfigDir(), selection = agyCatalogSelection(configDir);
  const binary = resolveAgyBinary(), identity = binary && readAgyExecutable(binary)?.identity;
  if (!selection || !identity) return null;
  const current = () => agyCatalogSelection(configDir)?.authority === selection.authority && readAgyExecutable(binary!)?.identity === identity;
  const result = await probeAgyUsage(provider, configDir);
  if (!result.ok || !current()) return null;
  const row = report(name, "agy-acp:usage", result.quota);
  if (row) accountReportCurrent.set(row, current);
  return row;
}

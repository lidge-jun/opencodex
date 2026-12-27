/**
 * Account quota from the official Antigravity CLI (`agy usage --json`).
 *
 * The command answers from the account service without a model turn, and a reply that reports a turn
 * is rejected. A CLI from 1.5.20 without the `usage` subcommand answers the same data through
 * `agy -p /usage`. Each probe runs in its own private workspace with the scoped environment, under one
 * deadline, and its process tree is reaped. The CLI's error text is matched against fixed patterns
 * and dropped: it is never stored, logged or returned.
 */
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getConfigDir } from "../../config/paths";
import { accountDisplayLabel } from "../../lib/privacy";
import type {
  QuotaBucket, QuotaDetail, QuotaGroup, QuotaStatus, QuotaWindowKind, UnifiedAccountQuota,
} from "../../providers/quota-unified/types";
import type { OcxProviderConfig } from "../../types";
import { parseAgyVersion, probeAgyVersion, readAgyExecutable, resolveAgyBinary, versionAtLeast } from "./binary";
import { agyAcpNetworkEnv, agyAcpProbeEnv } from "./env";
import { AgyAcpCleanupError, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn } from "./process";
import { agyAccountAuthority, namedProfileDir, profileRoot } from "./profiles";

export const MIN_USAGE_VERSION = [1, 5, 20] as const;
export const AGY_USAGE_TTL_MS = 60_000;
/** A failed attempt keeps showing the last reading, marked stale, up to this age. */
const LAST_GOOD_MAX_AGE_MS = 30 * 60_000;
const PROBE_BUDGET_MS = 30_000;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_CHARS = 4 * 1024;
const FILE_STORAGE = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" } as const;

export type AgyQuotaFamily = "gemini" | "3p";
/** The quota group a model spends from. Every other model the CLI serves shares the third-party group. */
export const agyQuotaFamily = (model: string): AgyQuotaFamily => /^gemini[-.]/i.test(model) ? "gemini" : "3p";

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
const WINDOWS: Readonly<Record<string, QuotaWindowKind>> = { "5h": "5h", weekly: "weekly" };
const WINDOW_ORDER: readonly QuotaWindowKind[] = ["5h", "daily", "weekly", "monthly"];

function groupId(name: string, bucketId: string): string {
  const identity = `${bucketId} ${name}`;
  if (/gemini/i.test(identity)) return "gemini";
  if (/claude|\b3p\b|gpt|opus|sonnet/i.test(identity)) return "3p";
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 64) || "other";
}

/** Read a usage reply. Undefined for anything but the local usage command: a model turn never counts. */
export function parseAgyUsageGroups(value: unknown): QuotaGroup[] | undefined {
  const root = record(value), command = record(root?.command), data = record(command?.data);
  if (root?.status !== "SUCCESS" || root.num_turns !== 0 || command?.name !== "usage" || !Array.isArray(data?.groups)) return undefined;
  const groups = new Map<string, QuotaGroup>();
  for (const rawGroup of data.groups) {
    const row = record(rawGroup);
    if (!row || !Array.isArray(row.buckets)) continue;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 100) : "Other";
    for (const rawBucket of row.buckets) {
      const bucket = record(rawBucket);
      const window = typeof bucket?.window === "string" && Object.hasOwn(WINDOWS, bucket.window) ? WINDOWS[bucket.window] : undefined;
      if (!bucket || !window || typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) continue;
      const id = groupId(name, typeof bucket.id === "string" ? bucket.id : "");
      const group = groups.get(id) ?? { id, name, buckets: [] };
      groups.set(id, group);
      if (group.buckets.some(known => known.window === window)) continue;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const parsed: QuotaBucket = {
        id: `${id}-${window}`, window, remainingFraction: Math.max(0, Math.min(1, bucket.remaining_fraction)),
        ...(Number.isFinite(reset) && reset > 0 ? { resetAt: reset } : {}),
      };
      group.buckets.push(parsed);
    }
  }
  for (const group of groups.values()) group.buckets.sort((a, b) => WINDOW_ORDER.indexOf(a.window) - WINDOW_ORDER.indexOf(b.window));
  return groups.size ? [...groups.values()] : undefined;
}

export interface AgyCommandResult { code: number | null; stdout: string; stderr: string }
type Reading =
  | { status: "ok"; groups: QuotaGroup[]; email?: string; planLabel?: string; loginStatusKnown?: boolean }
  | { status: Exclude<QuotaStatus, "ok">; detail?: QuotaDetail };

export interface AgyLoginStatusInfo {
  email?: string;
  planLabel?: string;
}

const MAX_PLAN_LABEL_LEN = 80;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;

/**
 * Parse the official 0-turn `agy login --status` stdout (never reads token files):
 * - `Signed in as user@example.com (Google AI Pro).` -> `{ email: "user@example.com", planLabel: "Google AI Pro" }`
 * - `Signed in as user@example.com (Google OAuth).` -> `{ email: "user@example.com" }` (sign-in method omitted)
 * - `Signed in as Pay-as-you-go.` -> `{ planLabel: "Pay-as-you-go" }`
 */
export function parseAgyLoginStatus(result: AgyCommandResult): AgyLoginStatusInfo | undefined {
  if (result.code !== 0) return undefined;
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^Signed in as\s+(.+?)\.?$/i.exec(line);
    if (!match) continue;
    const body = match[1]!.trim();
    if (/^pay-as-you-go$/i.test(body)) {
      return { planLabel: "Pay-as-you-go" };
    }
    const emailMatch = /^([^\s()]+@[^\s()]+?)(?:\s*\((.+)\))?$/.exec(body);
    if (!emailMatch) continue;
    const email = emailMatch[1]!.trim();
    if (!email || email.length > 254 || CONTROL_OR_FORMAT_RE.test(email)) continue;
    const rawPlan = emailMatch[2]?.trim();
    const planLabel = rawPlan
      && !/^google\s+oauth$/i.test(rawPlan)
      && rawPlan.length <= MAX_PLAN_LABEL_LEN
      && !CONTROL_OR_FORMAT_RE.test(rawPlan)
      ? rawPlan
      : undefined;
    return { email, ...(planLabel ? { planLabel } : {}) };
  }
  return undefined;
}

/** Top-level `agy` ignores GEMINI_HOME and takes these flags, with underscores, before the subcommand. */
export function agyLoginStatusArgs(profileDir: string | undefined): string[] {
  return [
    ...(profileDir ? ["--gemini_dir", profileDir, "--app_data_dir", "antigravity-cli"] : []),
    "login",
    "--status",
  ];
}

/** Turn one finished usage command into a reading. */
export function classifyAgyUsage(result: AgyCommandResult): Reading {
  let value: unknown;
  try { value = JSON.parse(result.stdout); } catch { /* an error is reported as text */ }
  const groups = result.code === 0 ? parseAgyUsageGroups(value) : undefined;
  if (groups) return { status: "ok", groups };
  // A successful reply is data, so its text never counts as an error message.
  const text = record(value)?.status === "SUCCESS" ? result.stderr : `${result.stderr}\n${result.stdout}`;
  if (/please sign in\b/i.test(text)) return { status: "needs_login" };
  if (/eligibility check failed\b/i.test(text)) return { status: "not_eligible" };
  return { status: "error", detail: result.code === 0 ? "invalid_output" : "probe_failed" };
}

/** Top-level `agy` ignores GEMINI_HOME and takes these flags, with underscores, before the subcommand. */
export function agyUsageArgs(profileDir: string | undefined, subcommand: boolean): string[] {
  return [
    ...(profileDir ? ["--gemini_dir", profileDir, "--app_data_dir", "antigravity-cli"] : []),
    ...(subcommand ? ["usage", "--json"] : ["-p", "/usage", "--output-format", "json", "--print-timeout", "25s"]),
  ];
}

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
export interface AgyCommandOptions { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }

/**
 * Collect one bounded command. Undefined when it did not finish (timeout, abort, oversize, spawn error);
 * a process tree that is still running is always reaped. After a natural Windows exit taskkill can no
 * longer address the tree (it needs the live leader's PID), so the completed answer is kept; a
 * descendant that outlived a normally exiting `agy` is not reached on Windows. Elsewhere an
 * unconfirmed reap rejects with AgyAcpCleanupError and the caller keeps the workspace.
 */
export async function runAgyCommand(
  binary: string, args: string[], options: AgyCommandOptions, io: AgyChildIo = defaultChildIo,
): Promise<AgyCommandResult | undefined> {
  let child: AgyAcpChild | undefined;
  let closed = false;
  try {
    child = io.spawn(binary, args, { cwd: options.cwd, env: options.env });
    const active = child;
    return await new Promise<AgyCommandResult | undefined>(resolve => {
      let stdout = "", stderr = "", size = 0, done = false;
      const out = new StringDecoder("utf8"), err = new StringDecoder("utf8");
      const finish = (result?: AgyCommandResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, Math.max(0, options.timeout));
      if (options.signal?.aborted) finish(); else options.signal?.addEventListener("abort", abort, { once: true });
      active.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + err.write(chunk)).slice(0, MAX_STDERR_CHARS); });
      active.stdin?.on("error", () => {});
      active.stdin?.end();
      active.stdout?.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_STDOUT_BYTES) finish(); else stdout += out.write(chunk); });
      active.once("error", () => finish());
      active.once("close", (code: number | null) => { closed = true; finish({ code, stdout: stdout + out.end(), stderr }); });
    });
  } finally {
    if (child?.pid !== undefined && !(closed && io.platform === "win32")) await io.reap(child);
  }
}

/** Whether this CLI lists `usage` and `login` subcommands. `agy help` is offline, and an older CLI never receives an unknown word as a prompt. */
const usageSubcommand = new Map<string, { identity: string; supported: boolean; loginStatus: boolean }>();

export interface AgyUsageDeps {
  binary?: string;
  run?: (binary: string, args: string[], options: AgyCommandOptions) => Promise<AgyCommandResult | undefined>;
  hostEnv?: NodeJS.ProcessEnv;
  profiles?: string;
  signal?: AbortSignal;
  budgetMs?: number;
}

/**
 * A named account's login is a token file in its directory. The default account keeps its login wherever
 * the CLI put it, often the system keychain, and forcing file storage would report that one as signed out.
 * Turns launch both the same way (./profiles.ts), so a reading always describes the login a turn uses.
 */
const storageEnv = (name: string): Record<string, string> => name === "default" ? {} : FILE_STORAGE;

/** One uncached probe of one account. */
export async function probeAgyUsage(
  name: string, provider: Pick<OcxProviderConfig, "proxy" | "noProxy">, configDir = getConfigDir(), deps: AgyUsageDeps = {},
): Promise<Reading> {
  const failed: Reading = { status: "error", detail: "probe_failed" };
  const deadline = Date.now() + (deps.budgetMs ?? PROBE_BUDGET_MS);
  const binary = deps.binary ?? resolveAgyBinary();
  const executable = binary && readAgyExecutable(binary);
  if (!binary || !executable) return { status: "unavailable", detail: "cli_missing" };
  const current = () => readAgyExecutable(binary)?.identity === executable.identity && !deps.signal?.aborted;
  const run = deps.run ?? runAgyCommand;
  let workspace: Awaited<ReturnType<typeof createTurnWorkspace>> | undefined;
  // Like the turn reaper: a tree that could not be confirmed gone keeps its workspace.
  let retainWorkspace = false;
  try {
    const profileDir = name === "default" ? undefined : namedProfileDir(name, deps.profiles);
    workspace = await createTurnWorkspace(configDir);
    const cwd = workspace.dir;
    const offline = agyAcpProbeEnv(workspace, deps.hostEnv);
    const command = async (args: string[], env: Record<string, string>, cap: number) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !current()) return undefined;
      try {
        return await run(executable.path, args, { cwd, env, timeout: Math.min(cap, remaining), signal: deps.signal });
      } catch (error) {
        if (error instanceof AgyAcpCleanupError) retainWorkspace = true;
        throw error;
      }
    };
    const verdict = await probeAgyVersion(executable.path, async () => {
      const result = await command(["--version"], offline, 5_000);
      return result?.code === 0 ? result.stdout : undefined;
    });
    const version = "version" in verdict ? parseAgyVersion(verdict.version) : undefined;
    if (!version) return failed;
    if (!versionAtLeast(version, MIN_USAGE_VERSION)) return { status: "unavailable", detail: "cli_outdated" };
    let support = usageSubcommand.get(executable.path);
    if (support?.identity !== executable.identity) {
      const help = await command(["help"], offline, 5_000);
      if (!help) return failed;
      const helpText = `${help.stdout}\n${help.stderr}`;
      support = {
        identity: executable.identity,
        supported: /^[ \t]+usage\b/m.test(helpText),
        loginStatus: /^[ \t]+login\b/m.test(helpText),
      };
      usageSubcommand.set(executable.path, support);
    }
    const network = agyAcpNetworkEnv(workspace, provider, deps.hostEnv);
    const scopedEnv = { ...network, ...storageEnv(name) };
    const result = await command(agyUsageArgs(profileDir, support.supported), scopedEnv, PROBE_BUDGET_MS);
    const reading = result ? classifyAgyUsage(result) : failed;
    if (reading.status !== "ok" || !support.loginStatus) return reading;
    // Best-effort 0-turn account email/plan probe: never downgrades a valid quota reading.
    try {
      const statusResult = await command(agyLoginStatusArgs(profileDir), scopedEnv, 5_000);
      const identity = statusResult ? parseAgyLoginStatus(statusResult) : undefined;
      if (identity) {
        return {
          ...reading,
          loginStatusKnown: true,
          ...(identity.email ? { email: identity.email } : {}),
          ...(identity.planLabel ? { planLabel: identity.planLabel } : {}),
        };
      }
      if (statusResult && /\bnot signed in\b/i.test(`${statusResult.stdout}\n${statusResult.stderr}`)) {
        return { ...reading, loginStatusKnown: true };
      }
    } catch {
      // `command()` already records `retainWorkspace = true` on AgyAcpCleanupError.
    }
    return reading;
  } catch {
    return failed;
  } finally {
    if (workspace && !retainWorkspace) await workspace.remove().catch(() => { /* remove() warns with fixed text */ });
  }
}

interface CacheEntry { identity: string; quota: UnifiedAccountQuota; rawEmail?: string }
/** Latest result per OpenCodex home and account. */
const cache = new Map<string, CacheEntry>();
const flights = new Map<string, Promise<CacheEntry>>();
/** The last probe queued per account and binary: one CLI process at a time for the same login. */
const queues = new Map<string, Promise<unknown>>();

export interface AgyQuotaRequest {
  /** The provider row name the reading belongs to. */
  providerName: string;
  account: string;
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy" | "quotaPolling">;
  /** Whether to mask email addresses in `accountLabel`. Defaults to `true` (fail-closed). */
  maskEmails?: boolean;
  configDir?: string;
  deps?: AgyUsageDeps;
}

function quotaKeys({ account, provider, configDir = getConfigDir(), deps }: AgyQuotaRequest) {
  const authority = agyAccountAuthority(account, configDir, deps?.profiles ?? profileRoot());
  const binary = deps?.binary ?? resolveAgyBinary();
  const executable = binary && readAgyExecutable(binary)?.identity;
  const owner = JSON.stringify([authority ?? null, executable ?? null]);
  // Share a probe only when the child would also take the same network route.
  return { authority, slot: JSON.stringify([configDir, account]), owner, identity: JSON.stringify([owner, provider.proxy ?? null, provider.noProxy ?? null]) };
}

function shape(request: AgyQuotaRequest, reading: Reading, checkedAt: number | null): UnifiedAccountQuota {
  return {
    provider: request.providerName, accountId: request.account, source: "agy-cli", status: reading.status,
    ...("detail" in reading && reading.detail ? { detail: reading.detail } : {}),
    ...(reading.status === "ok" && reading.planLabel ? { planLabel: reading.planLabel } : {}),
    groups: reading.status === "ok" ? reading.groups : [], updatedAt: reading.status === "ok" ? checkedAt : null, checkedAt, stale: false,
  };
}

function projectEntry(entry: CacheEntry, request: AgyQuotaRequest, stale: boolean): UnifiedAccountQuota {
  const accountLabel = accountDisplayLabel(entry.rawEmail, request.maskEmails !== false);
  const { accountLabel: _omitted, ...rest } = entry.quota;
  return {
    ...rest,
    provider: request.providerName,
    stale,
    ...(accountLabel ? { accountLabel } : {}),
  };
}

/** The last known quota without starting a probe; undefined when this login was never read. */
export function peekAgyAccountQuota(request: AgyQuotaRequest, now = Date.now()): UnifiedAccountQuota | undefined {
  const { slot, identity } = quotaKeys(request);
  const entry = cache.get(slot);
  if (entry?.identity !== identity) return undefined;
  const aged = entry.quota.updatedAt !== null && now - entry.quota.updatedAt >= AGY_USAGE_TTL_MS;
  return projectEntry(entry, request, entry.quota.stale || aged);
}

/**
 * The account's quota, at most one minute old. `refresh` skips the cache but joins a probe that is
 * already running. With `quotaPolling: false` only a refresh starts a probe.
 */
export async function readAgyAccountQuota(request: AgyQuotaRequest, refresh = false): Promise<UnifiedAccountQuota> {
  const { authority, slot, owner, identity } = quotaKeys(request);
  if (!authority) return shape(request, { status: "needs_login" }, null);
  const running = flights.get(identity);
  if (running) {
    const resolved = await running;
    return projectEntry(resolved, request, resolved.quota.stale);
  }
  if (!refresh) {
    const entry = cache.get(slot);
    const fresh = entry?.identity === identity && Date.now() - (entry.quota.checkedAt ?? 0) < AGY_USAGE_TTL_MS;
    if (fresh || request.provider.quotaPolling === false) {
      return peekAgyAccountQuota(request) ?? shape(request, { status: "unavailable", detail: "polling_off" }, null);
    }
  }
  const previous = queues.get(owner) ?? Promise.resolve();
  const pending: Promise<CacheEntry> = previous.catch(() => undefined)
    .then(() => probeAgyUsage(request.account, request.provider, request.configDir, request.deps))
    .then(reading => {
      const now = Date.now();
      const last = cache.get(slot);
      const sameGood = last?.identity === identity && last.quota.status === "ok";
      // A failed attempt says nothing about the account, so the last reading stays, marked stale.
      const keep = (reading.status === "error" || reading.status === "unavailable") && sameGood
        && now - (last.quota.updatedAt ?? 0) < LAST_GOOD_MAX_AGE_MS;
      // A transient `login --status` failure while `usage` succeeded should not drop a previously
      // known email/plan for the exact same login identity.
      const retainIdentity = reading.status === "ok" && !reading.loginStatusKnown && sameGood;
      const baseQuota = keep ? { ...last.quota, checkedAt: now, stale: true } : shape(request, reading, now);
      const quota = retainIdentity && last.quota.planLabel && !baseQuota.planLabel
        ? { ...baseQuota, planLabel: last.quota.planLabel }
        : baseQuota;
      const rawEmail = keep || retainIdentity ? last.rawEmail : (reading.status === "ok" ? reading.email : undefined);
      const entry: CacheEntry = { identity, quota, ...(rawEmail ? { rawEmail } : {}) };
      // A login replaced while the probe ran keeps nothing from it.
      if (quotaKeys(request).identity === identity) cache.set(slot, entry);
      return entry;
    })
    .finally(() => {
      flights.delete(identity);
      if (queues.get(owner) === pending) queues.delete(owner);
    });
  flights.set(identity, pending);
  queues.set(owner, pending);
  const resolved = await pending;
  return projectEntry(resolved, request, resolved.quota.stale);
}

export function clearAgyUsageCacheForTests(): void {
  cache.clear();
  usageSubcommand.clear();
}

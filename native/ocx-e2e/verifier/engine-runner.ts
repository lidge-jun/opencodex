import { isBrokenUpload } from "./types";
import { findSecrets } from "../compare/secrets";
import { M1_SCENARIOS, modelProbe, scenario as lookup, type M1Case } from "../sim/cases";
import { localSimulator, startUpstreamServer } from "../sim/server";
import { driveTurns } from "./turns";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { assertSafePort, createIsolatedHomes, removeTemporaryFolder } from "../drive/guards";
import { assertCleanTeardown, errorText, launchIsolated, stopAfter, TeardownError, type IsolatedProcess } from "../drive/launch";
import { allocateLoopbackPort } from "../drive/loopback";
import { assertEgressBlocked } from "../drive/network";
import { teardownProblems, type ProcessExit, type TeardownReport } from "../drive/protocol";
import { collectDashboardProbe } from "./wave2-dashboard";
import type {
  EngineKind,
  EngineRemains,
  ManagementSnapshot,
  NormalizedLogRow,
  ScenarioId,
  ScenarioTrace,
  UpstreamInspectResponse,
  UsageTotalsSnapshot,
} from "./types";

import { httpRequestJson } from "./client";
export { httpRequestJson, releaseUpstreamGate, sendResponsesRequest } from "./client";

export const REPO_ROOT = resolve(dirname(import.meta.path), "..", "..", "..");

export interface UpstreamHandle {
  baseUrl: string;
  /** Rejects when a process ignored SIGTERM or ended early. undefined when the harness did not start the upstream. */
  stop: () => Promise<TeardownReport | undefined>;
}

export interface EngineHandle {
  kind: EngineKind;
  port: number;
  baseUrl: string;
  adminToken: string;
  homeDir: string;
  buildSha: string | null;
  buildDirty: boolean | null;
  /** Rejects when a process of the engine ignored SIGTERM, or when the engine ended before this call. */
  stop: () => Promise<TeardownReport | undefined>;
  /** Known once stop() has ended, also when it failed. null when the supervisor was lost. */
  remains: () => Omit<EngineRemains, "upstreamSockets"> | null;
}

export interface UpstreamLaunchOptions {
  upstreamUrl?: string;
  upstreamScript?: string;
  upstreamCmd?: string;
  /** Start the fixture even though it could reach the public network. */
  allowOpenEgress?: boolean;
}

export interface EngineLaunchOptions {
  kind: EngineKind;
  upstreamBaseUrl: string;
  rustBin?: string;
  startupTimeoutMs?: number;
  /** How long the engine may take to end after SIGTERM. */
  graceMs?: number;
  /** The port to listen on. Without it the engine gets a free one. The user's own port is refused. */
  port?: number;
  /** Where the engine's temporary homes are created: the system's temporary folder or a folder inside it. */
  homesParent?: string;
  /** Start the engine even though it could reach the public network. */
  allowOpenEgress?: boolean;
  fixture?: M1Case;
  /** A program with its first arguments that gets the engine's command line appended and must end up executing it. */
  launcher?: readonly string[];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateLoopbackUpstreamUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid upstream URL: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(`Upstream fixture URL must use http:// on loopback, got ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Upstream fixture URL must not embed credentials: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`Upstream fixture URL must not include query or fragment: ${JSON.stringify(rawUrl)}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Upstream fixture URL must target loopback (127.0.0.1, localhost, or [::1]), got ${JSON.stringify(rawUrl)}`,
    );
  }
  assertSafePort(Number(parsed.port || 80));
  return rawUrl.replace(/\/+$/, "");
}

/**
 * Ends the process tree and removes its files. When either fails, the error names every problem and still
 * carries the report. `anyExit` is for a process whose early exit is already reported as a start failure.
 */
async function endIsolated(
  label: string, proc: IsolatedProcess, root: string, anyExit = false, beforeRemoval?: (report: TeardownReport) => void,
): Promise<TeardownReport> {
  const problems: string[] = [];
  let report: TeardownReport | null = null;
  try {
    report = await proc.stop();
    beforeRemoval?.(report);
    assertCleanTeardown(label, report, anyExit);
  } catch (err) {
    problems.push(errorText(err));
  }
  try {
    removeTemporaryFolder(root);
  } catch (err) {
    problems.push(`${label} left a temporary folder that could not be removed: ${errorText(err)}`);
  }
  if (report === null) throw new Error(problems.join("\n"));
  if (problems.length > 0) throw new TeardownError(problems.join("\n"), report);
  return report;
}

/** Stops a process that never became ready, without hiding why. */
async function abandonIsolated(label: string, proc: IsolatedProcess, root: string, failure: unknown): Promise<void> {
  await stopAfter(() => endIsolated(label, proc, root, true), failure);
}

async function assertNotListening(baseUrl: string, timeoutMs = 2_000): Promise<void> {
  const parsed = new URL(baseUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillOpen = await new Promise<boolean>((resolveOpen) => {
      const sock = net.connect({ host, port });
      const done = (open: boolean) => {
        sock.destroy();
        resolveOpen(open);
      };
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
      sock.setTimeout(150, () => done(false));
    });
    if (!stillOpen) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Upstream fixture at ${baseUrl} remained listening after stop() (leaked child process)`);
}

export async function startUpstream(options: UpstreamLaunchOptions): Promise<UpstreamHandle> {
  if (options.upstreamUrl) {
    const baseUrl = validateLoopbackUpstreamUrl(options.upstreamUrl);
    const health = await httpRequestJson(`${baseUrl}/control/health`, { timeoutMs: 5_000 });
    if (health.status !== 200) {
      throw new Error(`Upstream health check failed at ${baseUrl}/control/health: HTTP ${health.status}`);
    }
    return {
      baseUrl,
      stop: async () => undefined,
    };
  }

  let argv: string[];
  let cwd: string | undefined;
  if (options.upstreamCmd) {
    // The command is written for the repository root, as on the run's own command line.
    cwd = REPO_ROOT;
    // Not a login shell: that would read profile files, which can export the user's secrets.
    argv = ["sh", "-c", options.upstreamCmd];
  } else if (options.upstreamScript) {
    const scriptPath = resolve(REPO_ROOT, options.upstreamScript);
    if (!existsSync(scriptPath)) {
      throw new Error(`Upstream script does not exist: ${scriptPath}`);
    }
    argv = [process.execPath, scriptPath, "--port", "0"];
  } else {
    const simulator = await startUpstreamServer({ controls: false });
    return { baseUrl: simulator.baseUrl, stop: async () => { await simulator.close(); return undefined; } };
  }

  const { allowOpenEgress = false } = options;
  if (!allowOpenEgress) await assertEgressBlocked();
  const homes = createIsolatedHomes("ocx-e2e-upstream");
  let proc: IsolatedProcess;
  try {
    proc = await launchIsolated({ argv, cwd, homes, listenPort: null, allowOpenEgress });
  } catch (err) {
    removeTemporaryFolder(homes.root);
    throw err;
  }

  const stderrChunks: string[] = [];
  // The supervisor keeps the pipes open after the fixture ends. Stopping it then lets the reads below finish.
  proc.exited.then(() => proc.stop()).catch(() => undefined);
  const stderrReader = proc.stderr.getReader();
  const stderrDecoder = new TextDecoder();
  (async () => {
    try {
      while (true) {
        const { done, value } = await stderrReader.read();
        if (done) break;
        if (value) stderrChunks.push(stderrDecoder.decode(value, { stream: true }));
      }
    } catch {
      /* ignore */
    }
  })();

  const stdoutReader = proc.stdout.getReader();
  const stdoutDecoder = new TextDecoder();
  let lineBuf = "";
  const deadline = Date.now() + 15_000;
  let baseUrl: string | null = null;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(100, deadline - Date.now());
      const readRes = await Promise.race([
        stdoutReader.read(),
        new Promise<{ done: true; value: undefined; timedOut: true }>((r) =>
          setTimeout(() => r({ done: true, value: undefined, timedOut: true }), remaining),
        ),
      ]);
      if ("timedOut" in readRes) {
        throw new Error(`Timed out waiting for upstream READY line. stderr=${stderrChunks.join("")}`);
      }
      if (readRes.done) {
        throw new Error(`Upstream exited before READY line. stdout=${lineBuf} stderr=${stderrChunks.join("")}`);
      }
      if (readRes.value) {
        lineBuf += stdoutDecoder.decode(readRes.value, { stream: true });
        const nl = lineBuf.indexOf("\n");
        if (nl >= 0) {
          const firstLine = lineBuf.slice(0, nl).trim();
          if (!firstLine.startsWith("READY ")) {
            throw new Error(`Unexpected upstream first stdout line: ${JSON.stringify(firstLine)}`);
          }
          const parsed = JSON.parse(firstLine.slice("READY ".length)) as { port?: number; baseUrl?: string };
          if (typeof parsed.baseUrl !== "string") {
            throw new Error(`Invalid READY payload: ${firstLine}`);
          }
          baseUrl = validateLoopbackUpstreamUrl(parsed.baseUrl);
          break;
        }
      }
    }
    if (!baseUrl) {
      throw new Error(`Failed to read upstream READY line. stderr=${stderrChunks.join("")}`);
    }
    // Keep draining stdout in background so pipe never blocks.
    (async () => {
      try {
        while (true) {
          const { done } = await stdoutReader.read();
          if (done) break;
        }
      } catch {
        /* ignore */
      }
    })();
    const health = await httpRequestJson(`${baseUrl}/control/health`, { timeoutMs: 5_000 });
    if (health.status !== 200) {
      throw new Error(`Upstream health check failed: HTTP ${health.status}`);
    }
  } catch (err) {
    await abandonIsolated("The upstream fixture", proc, homes.root, err);
    throw err;
  }

  return {
    baseUrl,
    stop: async () => {
      const report = await endIsolated("The upstream fixture", proc, homes.root);
      try {
        await assertNotListening(baseUrl);
      } catch (err) {
        throw new TeardownError(errorText(err), report);
      }
      return report;
    },
  };
}

export function buildIsolatedConfig(
  port: number,
  upstreamBaseUrl: string,
  fixture = lookup(M1_SCENARIOS[0]!),
): Record<string, unknown> {
  assertSafePort(port);
  const config = structuredClone(fixture.config);
  const base = validateLoopbackUpstreamUrl(upstreamBaseUrl);
  for (const provider of Object.values(config.providers)) provider.baseUrl = base + new URL(provider.baseUrl).pathname;
  return { ...config, port };
}

/**
 * The TypeScript engine otherwise sets up the local Codex before it is ready. For that it takes locks in
 * /tmp/opencodex-runtime-v1-<uid>, a fixed path that the user's own OpenCodex shares. The Rust engine has no such step.
 */
export const TS_CONFIG_ADDITIONS = { clientIntegrations: { codex: false } } as const;

export function createEngineAdminToken(): string {
  return randomBytes(32).toString("hex");
}

type StartupLogs = Record<"stdout" | "stderr", string[]>;

export function formatEngineStartupLogs(logs: StartupLogs, adminToken: string): string {
  // A credential may span reads. Join each pipe before inserting any labels.
  return (["stdout", "stderr"] as const)
    .filter((tag) => logs[tag].length)
    .map((tag) => `[${tag}] ${logs[tag].join("").replaceAll(adminToken, "[redacted]")}`)
    .join("\n");
}

function listFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort();
}

export async function startEngine(options: EngineLaunchOptions): Promise<EngineHandle> {
  if (options.port !== undefined) assertSafePort(options.port);
  let command: string[];
  if (options.kind === "ts") {
    command = [process.execPath, "run", join(REPO_ROOT, "src", "cli", "index.ts"), "start"];
  } else {
    if (!options.rustBin || !existsSync(options.rustBin)) {
      throw new Error(`BLOCKED: rust binary not found at ${options.rustBin ?? "<unset>"}`);
    }
    command = [resolve(options.rustBin)];
  }
  command.unshift(...(options.launcher ?? []));
  const label = `The ${options.kind} engine`;
  const adminToken = createEngineAdminToken();
  const { allowOpenEgress = false } = options;
  if (!allowOpenEgress) await assertEgressBlocked();
  const port = options.port ?? (await allocateLoopbackPort());
  // Nothing is awaited between here and the start of the guard, which removes the folder if the harness is killed.
  const homes = createIsolatedHomes(`ocx-e2e-${options.kind}`, options.homesParent);
  let proc: IsolatedProcess;
  try {
    const config = buildIsolatedConfig(port, options.upstreamBaseUrl, options.fixture);
    if (options.kind === "ts") Object.assign(config, TS_CONFIG_ADDITIONS);
    writeFileSync(join(homes.ocxHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    proc = await launchIsolated({
      argv: [...command, "--port", String(port)],
      homes,
      env: { OPENCODEX_ADMIN_AUTH_TOKEN: adminToken },
      listenPort: port,
      allowOpenEgress,
      graceMs: options.graceMs,
    });
  } catch (err) {
    removeTemporaryFolder(homes.root);
    throw err;
  }
  const baseUrl = `http://127.0.0.1:${port}`;

  const logs: StartupLogs = { stdout: [], stderr: [] };
  const startupLogs = () => formatEngineStartupLogs(logs, adminToken);
  const drainPipe = async (stream: ReadableStream<Uint8Array>, tag: keyof StartupLogs) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) logs[tag].push(dec.decode(value, { stream: true }));
      }
      const tail = dec.decode();
      if (tail) logs[tag].push(tail);
    } catch {
      /* ignore */
    }
  };
  void drainPipe(proc.stdout, "stdout");
  void drainPipe(proc.stderr, "stderr");

  const startupTimeoutMs = options.startupTimeoutMs ?? 45_000;
  const deadline = Date.now() + startupTimeoutMs;
  const early: { exit: ProcessExit | null } = { exit: null };
  // The promise rejects when the supervisor is lost. stop() reports that.
  void proc.exited.then((exit) => { early.exit = exit; }, () => undefined);

  let healthOk = false;
  let readyOk = false;
  let buildSha: string | null = null;
  let buildDirty: boolean | null = null;
  while (Date.now() < deadline) {
    if (early.exit) {
      const failure = new Error(
        `${options.kind} engine exited early (code=${early.exit.code}, signal=${early.exit.signal}) before /readyz.\n${startupLogs()}`,
      );
      await abandonIsolated(label, proc, homes.root, failure);
      throw failure;
    }
    try {
      if (!healthOk) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const h = await httpRequestJson(`${baseUrl}/healthz`, { timeoutMs: Math.min(1_000, remaining) });
        if (h.status === 200) {
          healthOk = true;
          if (isRec(h.json)) {
            buildSha =
              typeof h.json.buildSha === "string" && h.json.buildSha.trim().length > 0
                ? h.json.buildSha.trim()
                : null;
            buildDirty = typeof h.json.buildDirty === "boolean" ? h.json.buildDirty : null;
          }
        }
      }
      if (healthOk) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const r = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: Math.min(1_000, remaining) });
        if (r.status === 200) {
          readyOk = true;
          break;
        }
      }
    } catch {
      /* retry until deadline */
    }
    const sleepMs = Math.min(80, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }

  if (!healthOk || !readyOk) {
    const failure = new Error(
      `${options.kind} engine did not become ready (healthOk=${healthOk}, readyOk=${readyOk}) within ${startupTimeoutMs}ms.\n${startupLogs()}`,
    );
    await abandonIsolated(label, proc, homes.root, failure);
    throw failure;
  }

  let remains: ReturnType<EngineHandle["remains"]> = null;
  return {
    kind: options.kind,
    port,
    baseUrl,
    adminToken,
    homeDir: homes.root,
    buildSha,
    buildDirty,
    stop: () => endIsolated(label, proc, homes.root, false, (report) => {
      // A second call reports the same end, but the files are gone by then.
      remains ??= { shutdownProblems: teardownProblems(report), homeFiles: listFiles(homes.root) };
    }),
    remains: () => remains,
  };
}

export async function resetUpstream(upstreamBaseUrl: string, scenario: ScenarioId): Promise<void> {
  const local = localSimulator(upstreamBaseUrl);
  if (local) return local.reset(scenario);
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/reset`, {
    method: "POST",
    body: { scenario },
    timeoutMs: 5_000,
  });
  if (res.status !== 200) {
    throw new Error(`POST /control/reset(${scenario}) failed: HTTP ${res.status} ${res.text}`);
  }
}

export async function inspectUpstream(
  upstreamBaseUrl: string,
  timeoutMs = 5_000,
): Promise<UpstreamInspectResponse> {
  const local = localSimulator(upstreamBaseUrl);
  if (local) return local.settled();
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/inspect`, { timeoutMs });
  if (res.status !== 200 || !res.json || typeof res.json !== "object") {
    throw new Error(`GET /control/inspect failed: HTTP ${res.status} ${res.text}`);
  }
  return res.json as UpstreamInspectResponse;
}

function asNumberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asStringOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export async function fetchManagementSnapshot(
  engine: EngineHandle,
  opts?: {
    beforeLogCount?: number;
    expectActiveZero?: boolean;
    expectLogCount?: number;
    expectLog499?: boolean;
    expectUsageRequests?: number;
    pollTimeoutMs?: number;
  },
): Promise<ManagementSnapshot> {
  const authHeaders = { authorization: `Bearer ${engine.adminToken}` };
  const pollTimeoutMs = Math.max(1, opts?.pollTimeoutMs ?? 4_000);
  const deadline = Date.now() + pollTimeoutMs;
  const beforeLogCount = opts?.beforeLogCount ?? 0;

  let lastValidSnapshot: ManagementSnapshot | null = null;
  let lastFailure: string | null = null;
  let attempt = 0;

  while (true) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining <= 0) {
      break;
    }
    attempt += 1;
    const reqTimeoutMs = Math.max(1, Math.min(5_000, remaining > 0 ? remaining : pollTimeoutMs));

    const [memOutcome, logsOutcome, usageOutcome] = await Promise.allSettled([
      httpRequestJson(`${engine.baseUrl}/api/system/memory`, { headers: authHeaders, timeoutMs: reqTimeoutMs }),
      httpRequestJson(`${engine.baseUrl}/api/logs`, { headers: authHeaders, timeoutMs: reqTimeoutMs }),
      httpRequestJson(`${engine.baseUrl}/api/usage?range=all&surface=all`, {
        headers: authHeaders,
        timeoutMs: reqTimeoutMs,
      }),
    ]);

    const failures: string[] = [];

    let activeTurnCount = -1;
    let isDraining = false;
    if (memOutcome.status === "rejected") {
      failures.push(`/api/system/memory (${memOutcome.reason instanceof Error ? memOutcome.reason.message : String(memOutcome.reason)})`);
    } else if (
      memOutcome.value.status !== 200 ||
      !isRec(memOutcome.value.json) ||
      typeof memOutcome.value.json.activeTurnCount !== "number" ||
      !Number.isFinite(memOutcome.value.json.activeTurnCount)
    ) {
      failures.push(`/api/system/memory (HTTP ${memOutcome.value.status}, invalid payload)`);
    } else {
      activeTurnCount = memOutcome.value.json.activeTurnCount;
      isDraining = memOutcome.value.json.isDraining === true;
    }

    let rawLogs: unknown[] | null = null;
    if (logsOutcome.status === "rejected") {
      failures.push(`/api/logs (${logsOutcome.reason instanceof Error ? logsOutcome.reason.message : String(logsOutcome.reason)})`);
    } else if (
      logsOutcome.value.status !== 200 ||
      !isRec(logsOutcome.value.json) ||
      !Array.isArray(logsOutcome.value.json.logs)
    ) {
      failures.push(`/api/logs (HTTP ${logsOutcome.value.status}, invalid payload)`);
    } else {
      rawLogs = logsOutcome.value.json.logs;
    }

    let totals: Record<string, unknown> | null = null;
    if (usageOutcome.status === "rejected") {
      failures.push(`/api/usage (${usageOutcome.reason instanceof Error ? usageOutcome.reason.message : String(usageOutcome.reason)})`);
    } else if (
      usageOutcome.value.status !== 200 ||
      !isRec(usageOutcome.value.json) ||
      !isRec(usageOutcome.value.json.summary)
    ) {
      failures.push(`/api/usage (HTTP ${usageOutcome.value.status}, missing canonical summary payload)`);
    } else {
      const candidate = usageOutcome.value.json.summary;
      const requiredUsageKeys = [
        "requests",
        "sends",
        "settledSends",
        "unresolvedSends",
        "inputTokens",
        "outputTokens",
        "totalTokens",
      ] as const;
      const badUsageField = requiredUsageKeys.find(
        (key) => typeof candidate[key] !== "number" || !Number.isFinite(candidate[key]),
      );
      if (badUsageField) {
        failures.push(`/api/usage (HTTP ${usageOutcome.value.status}, invalid numeric field ${badUsageField})`);
      } else {
        totals = candidate;
      }
    }

    if (failures.length === 0 && rawLogs !== null && totals !== null) {
      const allLogs: NormalizedLogRow[] = rawLogs.map((entry) => {
        const rec = isRec(entry) ? entry : {};
        const usage = isRec(rec.usage) ? rec.usage : null;
        const spend = isRec(rec.spend) ? rec.spend : null;
        const attempts = Array.isArray(rec.attempts) ? rec.attempts : [];
        return {
          requestId: asStringOrNull(rec.requestId),
          status: asNumberOrNull(rec.status),
          closeReason: asStringOrNull(rec.closeReason),
          terminalSource: asStringOrNull(rec.terminalSource),
          provider: asStringOrNull(rec.provider),
          model: asStringOrNull(rec.model),
          requestedModel: asStringOrNull(rec.requestedModel),
          inputTokens: usage ? asNumberOrNull(usage.inputTokens) : null,
          outputTokens: usage ? asNumberOrNull(usage.outputTokens) : null,
          totalTokens: usage ? asNumberOrNull(usage.totalTokens) : null,
          attemptCount: attempts.length,
          spendSends: spend ? asNumberOrNull(spend.sends) : null,
          spendSettled: spend ? asNumberOrNull(spend.settled) : null,
          spendUnresolved: spend ? asNumberOrNull(spend.unresolved) : null,
        };
      });
      const logs = beforeLogCount > 0 ? allLogs.slice(beforeLogCount) : allLogs;

      const usageTotals: UsageTotalsSnapshot = {
        requests: totals.requests as number,
        sends: totals.sends as number,
        settledSends: totals.settledSends as number,
        unresolvedSends: totals.unresolvedSends as number,
        inputTokens: totals.inputTokens as number,
        outputTokens: totals.outputTokens as number,
        totalTokens: totals.totalTokens as number,
      };

      lastValidSnapshot = {
        activeTurnCount,
        isDraining,
        logsTotal: logs.length,
        logs,
        usageTotals,
      };
      lastFailure = null;

      const activeSatisfied = !opts?.expectActiveZero || activeTurnCount === 0;
      const logCountSatisfied = opts?.expectLogCount === undefined || logs.length >= opts.expectLogCount;
      const log499Satisfied =
        !opts?.expectLog499 ||
        logs.some((row) => row.status === 499 && row.closeReason === "client_cancel");
      const usageSatisfied =
        opts?.expectUsageRequests === undefined ||
        usageTotals.requests >= opts.expectUsageRequests;

      if (activeSatisfied && logCountSatisfied && log499Satisfied && usageSatisfied) {
        return lastValidSnapshot;
      }
    } else {
      lastFailure = failures.join("; ");
    }

    if (Date.now() >= deadline) {
      break;
    }
    const sleepMs = Math.min(80, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }

  if (lastFailure === null && lastValidSnapshot !== null) {
    return lastValidSnapshot;
  }
  throw new Error(`Management API read failed before poll deadline (${pollTimeoutMs}ms): ${lastFailure ?? "no valid snapshot"}`);
}

async function pollUpstreamAborted(upstreamBaseUrl: string, timeoutMs = 3_000): Promise<UpstreamInspectResponse> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  let latest = await inspectUpstream(upstreamBaseUrl, Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
  while (Date.now() < deadline) {
    if (latest.dispatches.some((d) => d.aborted)) {
      return latest;
    }
    const sleepMs = Math.min(50, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    latest = await inspectUpstream(upstreamBaseUrl, Math.max(1, Math.min(3_000, remaining)));
  }
  return latest;
}

/** Before the client starts, only empty model-list probes to configured providers are expected.
 * The dashboard fixture also has a third, read-only provider. Its key belongs only on its own probe. */
export function checkStartup(upstream: UpstreamInspectResponse, fixture: M1Case, adminToken: string) {
  if (upstream.receivedRequests || upstream.dispatches.length || upstream.activeResponses) {
    throw new Error("Unexpected Responses dispatch during engine startup");
  }
  const providers = Object.entries(fixture.config.providers);
  for (const request of upstream.otherRequests) {
    const provider = modelProbe(fixture, request);
    if (!provider) {
      throw new Error("Unexpected upstream request during engine startup");
    }
    const secrets = [
      { name: "admin token", text: adminToken },
      ...providers.filter(([, config]) => config.apiKey !== fixture.config.providers[provider]!.apiKey)
        .map(([, config]) => ({ name: "another provider key", text: config.apiKey })),
    ];
    if (findSecrets(secrets, [{ name: "model list", text: JSON.stringify(request.rawHeaders) }]).length) {
      throw new Error("Unexpected credential during engine startup");
    }
  }
}

/** A normal run breaks off at the first failed check. A fault run collects them, so that the comparator judges the whole trace. */
export type OnFailedCheck = (error: unknown) => void;
const breakOff: OnFailedCheck = (error) => { throw error; };

function checked(check: () => void, onFailedCheck: OnFailedCheck): void {
  try {
    check();
  } catch (error) {
    onFailedCheck(error);
  }
}

export async function executeScenario(
  engine: EngineHandle, upstreamBaseUrl: string, scenario: ScenarioId, onFailedCheck: OnFailedCheck = breakOff,
): Promise<ScenarioTrace> {
  const spec = lookup(scenario);
  const before = await fetchManagementSnapshot(engine, { pollTimeoutMs: 1500 });
  // The suite reset the upstream before starting the engine. Keep that epoch through shutdown.
  const startup = await inspectUpstream(upstreamBaseUrl);
  if (startup.scenario !== scenario) throw new Error("Wrong upstream scenario at startup");
  checkStartup(startup, spec, engine.adminToken);
  const startedAtMs = Date.now();
  const turns = await driveTurns(engine.baseUrl, upstreamBaseUrl, spec, undefined, onFailedCheck !== breakOff);
  const finishedAtMs = Date.now();
  const aborted = turns.find(t => t.abortedByClient);
  if (aborted) await pollUpstreamAborted(upstreamBaseUrl);
  const management = await fetchManagementSnapshot(engine, {
    beforeLogCount: before.logs.length, expectActiveZero: true, expectLogCount: turns.length,
    expectLog499: !!aborted, expectUsageRequests: spec.checks.settleUsage ? turns.length : undefined,
    pollTimeoutMs: 5000,
  });
  // A detached retry may fire even after the 499 row and active turn count have settled.
  if (aborted) await Bun.sleep(500);
  const dashboard = spec.checks.dashboard ? await collectDashboardProbe(engine, spec, { startedAtMs, finishedAtMs }) : null;
  const upstream = await inspectUpstream(upstreamBaseUrl);
  if (aborted && aborted.clientAbortedAtMs !== null) {
    const events = localSimulator(upstreamBaseUrl)?.timeline.events;
    const cancel = events?.find(e => e.name === "t" + (aborted.turnIndex + 1) + ".abort");
    const closed = events?.find(e => e.name === spec.value.expect.dispatches[0]?.id + ".closed");
    const at = upstream.dispatches[0]?.abortedAtMs;
    if (cancel && closed) aborted.abortPropagationMs = (closed.tMonoNs - cancel.tMonoNs) / 1e6;
    else if (at != null) aborted.abortPropagationMs = at - aborted.clientAbortedAtMs;
  }
  checked(() => localSimulator(upstreamBaseUrl)?.timeline.check(spec.value.expect.happensBefore), onFailedCheck);
  checked(() => checkRequests(upstream), onFailedCheck);
  return { engine: engine.kind, scenario, turns, upstream, management, ...(dashboard ? { dashboard } : {}) };
}

/**
 * Completes a trace once the engine has ended: with the requests it made while it shut down, also on an external
 * diagnostic upstream, and with what it left behind. engine.stop() must have returned or failed before.
 */
export async function concludeScenario(
  engine: EngineHandle, trace: ScenarioTrace, upstreamBaseUrl: string, assigned: NonNullable<ScenarioTrace["assigned"]>,
  onFailedCheck: OnFailedCheck = breakOff,
): Promise<ScenarioTrace> {
  const simulator = localSimulator(upstreamBaseUrl);
  const upstreamSockets = simulator ? await simulator.drain() : null;
  checked(() => {
    if (upstreamSockets) throw new Error("Engine left " + upstreamSockets + " upstream sockets open");
  }, onFailedCheck);
  const upstream = await inspectUpstream(upstreamBaseUrl);
  checked(() => checkRequests(upstream), onFailedCheck);
  checked(() => {
    if (upstream.scenario !== trace.scenario || upstream.receivedRequests !== trace.upstream.receivedRequests ||
      upstream.dispatches.length !== trace.upstream.dispatches.length) throw new Error("Unexpected dispatch during shutdown");
  }, onFailedCheck);
  const remains = engine.remains();
  return { ...trace, upstream, assigned, ...(remains ? { remains: { ...remains, upstreamSockets } } : {}) };
}

export function checkRequests(upstream: UpstreamInspectResponse) {
  if (upstream.activeResponses) throw new Error("Upstream response still active after the turn");
  if (upstream.dispatches.some(d => d.path !== "/" + d.target + "/v1/responses")) throw new Error("Unscripted dispatch path");
  const fixture = lookup(upstream.scenario);
  if (upstream.otherRequests.some(request => !modelProbe(fixture, request) && !isBrokenUpload(request))) throw new Error("Unexpected unscripted upstream request");
}

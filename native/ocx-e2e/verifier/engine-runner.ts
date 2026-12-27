import { randomBytes } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { assertSafePort, createIsolatedHomes, LIVE_PORT } from "../drive/guards";
import { assertCleanTeardown, errorText, launchIsolated, stopAfter, TeardownError, type IsolatedProcess } from "../drive/launch";
import { assertEgressBlocked } from "../drive/network";
import type { ProcessExit, TeardownReport } from "../drive/protocol";
import { normalizeMediaType } from "./comparator";
import { createSseSpecParser } from "./sse-spec-parser";
import { collectDashboardProbe, R10_SECRET_SENTINELS } from "./wave2-dashboard";
import type {
  DashboardProbe,
  EngineKind,
  ManagementSnapshot,
  NormalizedLogRow,
  ScenarioId,
  ScenarioTrace,
  SseEvent,
  TurnTrace,
  UpstreamInspectResponse,
  UsageTotalsSnapshot,
} from "./types";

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
  /** "r10-dashboard" adds the secret-bearing provider p3 that R10 reads back through the dashboard. */
  configVariant?: EngineConfigVariant;
}

export type EngineConfigVariant = "r10-dashboard";

export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolvePort(port === LIVE_PORT ? allocateLoopbackPort() : port);
      });
    });
  });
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

export function httpRequestJson(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string>; text: string; json: unknown }> {
  const url = new URL(urlStr);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error(`Unsupported URL scheme ${JSON.stringify(url.protocol)} for ${urlStr}`));
  }
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const timeoutMs = Math.max(1, opts.timeoutMs ?? 15_000);
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  if (bodyStr !== undefined) {
    reqHeaders["content-type"] = "application/json";
    reqHeaders["content-length"] = String(Buffer.byteLength(bodyStr));
  }

  return new Promise((resolveRes, reject) => {
    let settled = false;
    let resEnded = false;
    let activeRes: http.IncomingMessage | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };
    const settleResolve = (val: { status: number; headers: Record<string, string>; text: string; json: unknown }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRes(val);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(
      {
        hostname: url.hostname,
        port: Number(url.port || defaultPort),
        path: url.pathname + url.search,
        method: opts.method ?? "GET",
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resEnded = true;
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          settleResolve({ status: res.statusCode ?? 0, headers, text, json });
        });
        res.on("close", () => {
          if (!resEnded && !settled) {
            settleReject(new Error(`HTTP response closed prematurely on ${opts.method ?? "GET"} ${urlStr}`));
          }
        });
        res.on("error", (err) => settleReject(err));
      },
    );

    deadlineTimer = setTimeout(() => {
      const err = new Error(`HTTP deadline exceeded (${timeoutMs}ms) on ${opts.method ?? "GET"} ${urlStr}`);
      activeRes?.destroy(err);
      req.destroy(err);
      settleReject(err);
    }, timeoutMs);

    req.on("timeout", () => {
      const err = new Error(`HTTP timeout on ${opts.method ?? "GET"} ${urlStr}`);
      activeRes?.destroy(err);
      req.destroy(err);
      settleReject(err);
    });
    req.on("error", (err) => settleReject(err));
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

/**
 * Ends the process tree and removes its files. When either fails, the error names every problem and still
 * carries the report. `anyExit` is for a process whose early exit is already reported as a start failure.
 */
async function endIsolated(label: string, proc: IsolatedProcess, root: string, anyExit = false): Promise<TeardownReport> {
  const problems: string[] = [];
  let report: TeardownReport | null = null;
  try {
    report = await proc.stop();
    assertCleanTeardown(label, report, anyExit);
  } catch (err) {
    problems.push(errorText(err));
  }
  try {
    rmSync(root, { recursive: true, force: true });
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
    throw new Error("One of --upstream-url, --upstream-script, or --upstream-cmd is required");
  }

  const { allowOpenEgress = false } = options;
  if (!allowOpenEgress) await assertEgressBlocked();
  const homes = createIsolatedHomes("ocx-e2e-upstream");
  let proc: IsolatedProcess;
  try {
    proc = await launchIsolated({ argv, cwd, homes, listenPort: null, allowOpenEgress });
  } catch (err) {
    rmSync(homes.root, { recursive: true, force: true });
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
  variant?: EngineConfigVariant,
): Record<string, unknown> {
  assertSafePort(port);
  const config: Record<string, unknown> & { providers: Record<string, unknown> } = {
    hostname: "127.0.0.1",
    port,
    defaultProvider: "p1",
    providers: {
      p1: {
        adapter: "openai-responses",
        baseUrl: `${upstreamBaseUrl}/p1/v1`,
        authMode: "key",
        apiKey: "synth-key",
        allowPrivateNetwork: true,
        upstreamWebsocket: false,
        transientRetryOn5xx: {
          enabled: true,
          attempts: 1,
        },
      },
      p2: {
        adapter: "openai-responses",
        baseUrl: `${upstreamBaseUrl}/p2/v1`,
        authMode: "key",
        apiKey: "synth-key",
        allowPrivateNetwork: true,
        upstreamWebsocket: false,
        transientRetryOn5xx: {
          enabled: true,
          attempts: 1,
        },
      },
    },
    combos: {
      ov: {
        strategy: "failover",
        waitForCooldownMs: 0,
        targets: [
          { provider: "p1", model: "m-combo-fail" },
          { provider: "p2", model: "m2" },
        ],
      },
      cd: {
        strategy: "failover",
        waitForCooldownMs: 0,
        targets: [
          { provider: "p1", model: "m-r09-a" },
          { provider: "p2", model: "m-r09-b" },
        ],
      },
    },
  };
  if (variant === "r10-dashboard") {
    // Never dispatched: R10 only reads it back and checks that its key stays hidden.
    config.providers.p3 = {
      adapter: "openai-responses",
      baseUrl: `${upstreamBaseUrl}/p3/v1`,
      authMode: "key",
      apiKey: R10_SECRET_SENTINELS[0],
      allowPrivateNetwork: true,
      upstreamWebsocket: false,
      // A native id with its own slash: TS advertises it as routedSlug "p3/org-r10-model".
      models: ["m-r10", "org/r10-model"],
    };
    // Set but empty: /api/config echoes the stored field as written.
    (config.providers.p1 as Record<string, unknown>).models = [];
  }
  return config;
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
  const label = `The ${options.kind} engine`;
  const adminToken = createEngineAdminToken();
  const { allowOpenEgress = false } = options;
  if (!allowOpenEgress) await assertEgressBlocked();
  const port = options.port ?? (await allocateLoopbackPort());
  // Nothing is awaited between here and the start of the guard, which removes the folder if the harness is killed.
  const homes = createIsolatedHomes(`ocx-e2e-${options.kind}`, options.homesParent);
  let proc: IsolatedProcess;
  try {
    const config = buildIsolatedConfig(port, options.upstreamBaseUrl, options.configVariant);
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
    rmSync(homes.root, { recursive: true, force: true });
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

  return {
    kind: options.kind,
    port,
    baseUrl,
    adminToken,
    homeDir: homes.root,
    buildSha,
    buildDirty,
    stop: () => endIsolated(label, proc, homes.root),
  };
}

export async function resetUpstream(upstreamBaseUrl: string, scenario: ScenarioId): Promise<void> {
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/reset`, {
    method: "POST",
    body: { scenario },
    timeoutMs: 5_000,
  });
  if (res.status !== 200) {
    throw new Error(`POST /control/reset(${scenario}) failed: HTTP ${res.status} ${res.text}`);
  }
}

export type UpstreamGate = "r01_completion" | "r07a_close" | "r07c_rst";

export async function releaseUpstreamGate(upstreamBaseUrl: string, gate: UpstreamGate = "r01_completion"): Promise<void> {
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/release`, {
    method: "POST",
    body: { gate },
    timeoutMs: 5_000,
  });
  if (res.status !== 200) {
    throw new Error(`POST /control/release(${gate}) failed: HTTP ${res.status} ${res.text}`);
  }
}

export async function inspectUpstream(
  upstreamBaseUrl: string,
  timeoutMs = 5_000,
): Promise<UpstreamInspectResponse> {
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/inspect`, { timeoutMs });
  if (res.status !== 200 || !res.json || typeof res.json !== "object") {
    throw new Error(`GET /control/inspect failed: HTTP ${res.status} ${res.text}`);
  }
  return res.json as UpstreamInspectResponse;
}

interface StreamingRequestOptions {
  engineBaseUrl: string;
  body: Record<string, unknown>;
  turnIndex: number;
  model: string;
  timeoutMs?: number;
  /** Called synchronously as each SSE event is parsed during live streaming. */
  onEvent?: (ev: SseEvent, controls: { abortClient: () => void }) => void;
  /** Optional safety release timer for R01 if the engine buffers and never delivers first delta. */
  fallbackReleaseAfterMs?: { ms: number; onTimeout: (controls: { abortClient: () => void }) => Promise<void> };
}

export function sendResponsesRequest(opts: StreamingRequestOptions): Promise<TurnTrace> {
  const url = new URL(`${opts.engineBaseUrl}/v1/responses`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error(`Unsupported engine URL scheme ${JSON.stringify(url.protocol)}`));
  }
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const timeoutMs = Math.max(1, opts.timeoutMs ?? 20_000);
  const payloadStr = JSON.stringify(opts.body);
  const startedAt = Date.now();

  return new Promise((resolveTrace) => {
    let status = 0;
    let contentType: string | null = null;
    let headers: Record<string, string> = {};
    let isSse = false;
    let abortedByClient = false;
    let clientAbortedAtMs: number | null = null;
    let networkError: string | null = null;
    let settled = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const sseParser = createSseSpecParser();
    const rawChunks: Buffer[] = [];

    const finishTrace = () => {
      if (settled) return;
      settled = true;
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      const rawBody = Buffer.concat(rawChunks);
      const rawBodyText = rawBody.toString("utf8");
      let jsonBody: Record<string, unknown> | null = null;
      if (!isSse && rawBodyText.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawBodyText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            jsonBody = parsed as Record<string, unknown>;
          }
        } catch {
          jsonBody = null;
        }
      }
      resolveTrace({
        turnIndex: opts.turnIndex,
        model: opts.model,
        status,
        contentType,
        headers,
        sse: isSse ? sseParser.finish() : null,
        jsonBody,
        rawBodyText,
        rawBodyBase64: rawBody.toString("base64"),
        firstDeltaBeforeRelease: null,
        abortedByClient,
        clientAbortedAtMs,
        abortPropagationMs: null,
        networkError,
        elapsedMs: Date.now() - startedAt,
      });
    };

    let req!: http.ClientRequest;
    const abortClient = () => {
      if (abortedByClient) return;
      abortedByClient = true;
      clientAbortedAtMs = Date.now();
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    };

    req = transport.request(
      {
        hostname: url.hostname,
        port: Number(url.port || defaultPort),
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "content-length": String(Buffer.byteLength(payloadStr)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        status = res.statusCode ?? 0;
        headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
        }
        contentType = headers["content-type"] ?? null;
        isSse = normalizeMediaType(contentType) === "text/event-stream";

        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          rawChunks.push(buf);
          if (isSse) {
            sseParser.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), (ev) => {
              opts.onEvent?.(ev, { abortClient });
              if (abortedByClient || settled) return false;
            });
          }
        });

        res.on("end", () => {
          finishTrace();
        });

        res.on("close", () => {
          finishTrace();
        });

        res.on("error", (err) => {
          if (!abortedByClient) {
            networkError = err.message;
          }
          finishTrace();
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      networkError = `request deadline exceeded after ${timeoutMs}ms`;
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    }, timeoutMs);

    if (opts.fallbackReleaseAfterMs) {
      releaseTimer = setTimeout(() => {
        void opts.fallbackReleaseAfterMs?.onTimeout({ abortClient }).catch(() => undefined);
      }, opts.fallbackReleaseAfterMs.ms);
    }

    req.on("timeout", () => {
      if (settled) return;
      networkError = `request timeout after ${timeoutMs}ms`;
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    });

    req.on("error", (err) => {
      if (!abortedByClient && networkError === null) {
        networkError = err.message;
      }
      finishTrace();
    });

    req.write(payloadStr);
    req.end();
  });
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

/** The R07A text the client must hold before the upstream may close the socket. */
export const R07A_CLOSE_SENTINEL = "before-reset";

/** The R07C pre-RST text the client must hold before the upstream may inject the RST. */
export const R07C_RST_SENTINEL = "before-rst";

/**
 * Fires once, on the event whose accumulated output_text deltas first contain `sentinel`.
 * An empty or partial delta does not fire, and a sentinel split across deltas fires on its
 * completing piece. Only a tail as long as the sentinel is kept between events.
 */
export function createDeltaSentinelWatch(sentinel: string): (ev: SseEvent) => boolean {
  let fired = false;
  let tail = "";
  return (ev) => {
    if (fired || ev.effectiveType !== "response.output_text.delta") return false;
    const delta = ev.json?.delta;
    if (typeof delta !== "string" || delta.length === 0) return false;
    const text = tail + delta;
    if (text.includes(sentinel)) {
      fired = true;
      return true;
    }
    tail = text.slice(-Math.max(0, sentinel.length - 1));
    return false;
  };
}

/**
 * Releases one upstream gate once, retrying the control call up to three times. A failed
 * release aborts the client stream so the scenario ends instead of waiting for the deadline.
 */
/** The release control the scenario wiring drives; `createGateReleaser` is the live one. */
export interface GateRelease {
  state: { attempted: boolean; acked: boolean; error: string | null };
  trigger: (abortClient: () => void) => Promise<void>;
  isIdle: () => boolean;
}

/**
 * R07A and R07C client-side wiring: release `gate` on the event whose deltas complete `sentinel`
 * (recording firstDeltaBeforeRelease), or from the fallback timer without that record.
 */
export function createSentinelGateRelease(gate: GateRelease, sentinel: string, fallbackMs = 3_000) {
  const sentinelComplete = createDeltaSentinelWatch(sentinel);
  let firstDeltaBeforeRelease = false;
  return {
    onEvent: (ev: SseEvent, { abortClient }: { abortClient: () => void }): void => {
      if (!gate.state.attempted && sentinelComplete(ev)) {
        firstDeltaBeforeRelease = true;
        void gate.trigger(abortClient);
      }
    },
    fallbackReleaseAfterMs: {
      ms: fallbackMs,
      onTimeout: async ({ abortClient }: { abortClient: () => void }): Promise<void> => {
        if (gate.isIdle()) {
          await gate.trigger(abortClient);
        }
      },
    },
    firstDeltaBeforeRelease: (): boolean => firstDeltaBeforeRelease,
  };
}

function createGateReleaser(upstreamBaseUrl: string, gate: UpstreamGate) {
  const state = { attempted: false, acked: false, error: null as string | null };
  let inFlight: Promise<void> | null = null;
  const trigger = (abortClient: () => void): Promise<void> => {
    if (state.acked) return Promise.resolve();
    if (inFlight) return inFlight;
    state.attempted = true;
    const task = (async () => {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await releaseUpstreamGate(upstreamBaseUrl, gate);
          state.acked = true;
          state.error = null;
          return;
        } catch (err) {
          lastErr = err;
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          }
        }
      }
      state.error = lastErr instanceof Error ? lastErr.message : String(lastErr);
      abortClient();
    })().finally(() => {
      if (inFlight === task) {
        inFlight = null;
      }
    });
    inFlight = task;
    return task;
  };
  const settle = async (): Promise<void> => {
    if (inFlight) await inFlight;
  };
  const isIdle = (): boolean => !state.acked && inFlight === null;
  return { state, trigger, settle, isIdle };
}

/**
 * One turn whose connection the upstream ends early. The upstream waits until this client has received
 * `sentinel` through the engine, so the engine has read those bytes before the end can discard them. A
 * fallback release keeps a buffering engine from hanging. The trace then has firstDeltaBeforeRelease false.
 */
async function sendUntilConnectionLoss(
  engine: EngineHandle,
  upstreamBaseUrl: string,
  { scenario, gateName, sentinel, content }: { scenario: ScenarioId; gateName: UpstreamGate; sentinel: string; content: string },
): Promise<TurnTrace> {
  const gate = createGateReleaser(upstreamBaseUrl, gateName);
  const release = createSentinelGateRelease(gate, sentinel);
  const trace = await sendResponsesRequest({
    engineBaseUrl: engine.baseUrl,
    turnIndex: 0,
    model: "p1/m1",
    body: { model: "p1/m1", stream: true, input: [{ role: "user", content }] },
    onEvent: release.onEvent,
    fallbackReleaseAfterMs: release.fallbackReleaseAfterMs,
  });
  await gate.settle();
  trace.firstDeltaBeforeRelease = release.firstDeltaBeforeRelease();
  if (gate.state.error !== null) {
    throw new Error(`${scenario} /control/release failed (firstDeltaBeforeRelease=${trace.firstDeltaBeforeRelease}): ${gate.state.error}`);
  }
  return trace;
}

export async function executeScenario(
  engine: EngineHandle,
  upstreamBaseUrl: string,
  scenario: ScenarioId,
): Promise<ScenarioTrace> {
  const beforeLogs = await fetchManagementSnapshot(engine, { pollTimeoutMs: 1_500 });
  const beforeLogCount = beforeLogs.logs.length;
  await resetUpstream(upstreamBaseUrl, scenario);
  const turns: TurnTrace[] = [];
  let r10TurnWindow: { startedAtMs: number; finishedAtMs: number } | null = null;

  if (scenario === "R01") {
    const gate = createGateReleaser(upstreamBaseUrl, "r01_completion");
    let firstDeltaBeforeRelease = false;

    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [{ role: "user", content: "r01-gated-stream" }],
      },
      onEvent: (ev, { abortClient }) => {
        if (!gate.state.attempted && ev.effectiveType === "response.output_text.delta") {
          firstDeltaBeforeRelease = true;
          void gate.trigger(abortClient);
        }
      },
      fallbackReleaseAfterMs: {
        ms: 3_000,
        onTimeout: async ({ abortClient }) => {
          if (gate.isIdle()) {
            await gate.trigger(abortClient);
          }
        },
      },
    });
    await gate.settle();
    trace.firstDeltaBeforeRelease = firstDeltaBeforeRelease;
    if (gate.state.error !== null) {
      throw new Error(`R01 /control/release failed (firstDeltaBeforeRelease=${firstDeltaBeforeRelease}): ${gate.state.error}`);
    }
    turns.push(trace);
  } else if (scenario === "R02") {
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [{ role: "user", content: "r02-utf8-framing" }],
      },
    });
    turns.push(trace);
  } else if (scenario === "R03") {
    const turn1 = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [{ role: "user", content: "r03-turn-1" }],
        tools: [
          {
            type: "function",
            name: "probe",
            description: "synthetic probe tool",
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
              required: ["q"],
            },
          },
        ],
      },
    });
    turns.push(turn1);

    const fn = turn1.sse?.functionCalls[0];
    const callId = fn?.callId ?? "call_r03_missing";
    const fnName = fn?.name ?? "probe";
    const fnArgs = fn?.arguments || '{"q":"ok"}';
    const turn2 = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 1,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [
          { role: "user", content: "r03-turn-1" },
          {
            type: "function_call",
            call_id: callId,
            name: fnName,
            arguments: fnArgs,
          },
          {
            type: "function_call_output",
            call_id: callId,
            output: '{"status":"probe-ok"}',
          },
        ],
      },
    });
    turns.push(turn2);
  } else if (scenario === "R04") {
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "combo/ov",
      body: {
        model: "combo/ov",
        stream: true,
        input: [{ role: "user", content: "r04-cancel-after-output" }],
      },
      onEvent: (ev, { abortClient }) => {
        if (ev.effectiveType === "response.output_text.delta") {
          abortClient();
        }
      },
    });
    turns.push(trace);
  } else if (scenario === "R05") {
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "combo/ov",
      body: {
        model: "combo/ov",
        stream: true,
        input: [{ role: "user", content: "r05-pre-output-failover" }],
      },
    });
    turns.push(trace);
  } else if (scenario === "R06") {
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "combo/ov",
      body: {
        model: "combo/ov",
        stream: true,
        input: [{ role: "user", content: "r06-post-output-no-failover" }],
      },
    });
    turns.push(trace);
  } else if (scenario === "R07A") {
    turns.push(await sendUntilConnectionLoss(engine, upstreamBaseUrl, {
      scenario,
      gateName: "r07a_close",
      sentinel: R07A_CLOSE_SENTINEL,
      content: "r07a-tcp-reset",
    }));
  } else if (scenario === "R07B") {
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [{ role: "user", content: "r07b-truncated-eof" }],
      },
    });
    turns.push(trace);
  } else if (scenario === "R07C") {
    turns.push(await sendUntilConnectionLoss(engine, upstreamBaseUrl, {
      scenario,
      gateName: "r07c_rst",
      sentinel: R07C_RST_SENTINEL,
      content: "r07c-tcp-rst",
    }));
  } else if (scenario === "R09") {
    // Turn 1: p1 fails, p2 serves. Turn 2: p1 is cooling, p2 only. Turn 3: p2 fails too.
    // Turn 4: every target is cooling, so nothing is sent and the combo is unavailable.
    for (let i = 0; i < 4; i++) {
      turns.push(
        await sendResponsesRequest({
          engineBaseUrl: engine.baseUrl,
          turnIndex: i,
          model: "combo/cd",
          body: {
            model: "combo/cd",
            stream: true,
            input: [{ role: "user", content: `r09-t${i + 1}` }],
          },
        }),
      );
    }
  } else if (scenario === "R10") {
    r10TurnWindow = { startedAtMs: Date.now(), finishedAtMs: 0 };
    turns.push(
      await sendResponsesRequest({
        engineBaseUrl: engine.baseUrl,
        turnIndex: 0,
        model: "p2/m2",
        body: { model: "p2/m2", stream: true, input: [{ role: "user", content: "r10-usage-row" }] },
      }),
    );
    r10TurnWindow.finishedAtMs = Date.now();
  } else if (scenario === "R08") {
    turns.push(
      await sendResponsesRequest({
        engineBaseUrl: engine.baseUrl,
        turnIndex: 0,
        model: "p1/m1",
        body: {
          model: "p1/m1",
          stream: true,
          input: [{ role: "user", content: "r08-turn-1-ok" }],
        },
      }),
    );
    turns.push(
      await sendResponsesRequest({
        engineBaseUrl: engine.baseUrl,
        turnIndex: 1,
        model: "p1/m-fail",
        body: {
          model: "p1/m-fail",
          stream: true,
          input: [{ role: "user", content: "r08-turn-2-400" }],
        },
      }),
    );
    turns.push(
      await sendResponsesRequest({
        engineBaseUrl: engine.baseUrl,
        turnIndex: 2,
        model: "combo/ov",
        body: {
          model: "combo/ov",
          stream: true,
          input: [{ role: "user", content: "r08-turn-3-failover" }],
        },
      }),
    );
  }

  let upstream: UpstreamInspectResponse;
  let management: ManagementSnapshot;

  if (scenario === "R04") {
    const firstAbortInspect = await pollUpstreamAborted(upstreamBaseUrl, 3_000);
    management = await fetchManagementSnapshot(engine, {
      beforeLogCount,
      expectActiveZero: true,
      expectLogCount: 1,
      expectLog499: true,
      pollTimeoutMs: 5_000,
    });
    // Stabilization wait after activeTurnCount===0 & 499 log to catch any detached
    // backoff/failover task firing a late p2 dispatch post-abort.
    await new Promise((r) => setTimeout(r, 500));
    upstream = await inspectUpstream(upstreamBaseUrl);

    const turn0 = turns[0];
    const upstreamAbortedAtMs =
      upstream.dispatches[0]?.abortedAtMs ?? firstAbortInspect.dispatches[0]?.abortedAtMs ?? null;
    if (turn0 && turn0.clientAbortedAtMs !== null && upstreamAbortedAtMs !== null) {
      turn0.abortPropagationMs = Math.max(0, upstreamAbortedAtMs - turn0.clientAbortedAtMs);
    }
  } else {
    management = await fetchManagementSnapshot(engine, {
      beforeLogCount,
      expectActiveZero: true,
      expectLogCount: scenario === "R09" ? 4 : scenario === "R08" ? 3 : scenario === "R03" ? 2 : 1,
      expectUsageRequests: scenario === "R09" ? 4 : scenario === "R08" ? 3 : undefined,
      pollTimeoutMs: scenario === "R08" || scenario === "R09" ? 5_000 : 2_000,
    });
    upstream = await inspectUpstream(upstreamBaseUrl);
  }

  const dashboard: DashboardProbe | null = scenario === "R10" ? await collectDashboardProbe(engine, r10TurnWindow) : null;

  return {
    engine: engine.kind,
    scenario,
    turns,
    upstream,
    management,
    ...(dashboard ? { dashboard } : {}),
  };
}

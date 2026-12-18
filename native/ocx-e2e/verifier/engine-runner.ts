import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createSseSpecParser } from "./sse-spec-parser";
import type {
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

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

export const REPO_ROOT = resolve(dirname(import.meta.path), "..", "..", "..");

export interface UpstreamHandle {
  baseUrl: string;
  stop: () => Promise<void>;
}

export interface EngineHandle {
  kind: EngineKind;
  port: number;
  baseUrl: string;
  adminToken: string;
  homeDir: string;
  stop: () => Promise<void>;
}

export interface UpstreamLaunchOptions {
  upstreamUrl?: string;
  upstreamScript?: string;
  upstreamCmd?: string;
}

export interface EngineLaunchOptions {
  kind: EngineKind;
  upstreamBaseUrl: string;
  rustBin?: string;
  startupTimeoutMs?: number;
}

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
        else resolvePort(port);
      });
    });
  });
}

function cleanChildEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if ((PROXY_ENV_KEYS as readonly string[]).includes(k)) continue;
    if (k === "OPENCODEX_HOME" || k === "OPENCODEX_ADMIN_AUTH_TOKEN" || k === "CODEX_HOME") continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function httpRequestJson(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string>; text: string; json: unknown }> {
  const url = new URL(urlStr);
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  if (bodyStr !== undefined) {
    reqHeaders["content-type"] = "application/json";
    reqHeaders["content-length"] = String(Buffer.byteLength(bodyStr));
  }

  return new Promise((resolveRes, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname + url.search,
        method: opts.method ?? "GET",
        headers: reqHeaders,
        timeout: opts.timeoutMs ?? 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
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
          resolveRes({ status: res.statusCode ?? 0, headers, text, json });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP timeout on ${opts.method ?? "GET"} ${urlStr}`));
    });
    req.on("error", reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

async function waitForProcessExit(proc: ReturnType<typeof Bun.spawn>, graceMs = 3_000): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
  ]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    await proc.exited.catch(() => undefined);
  }
}

export async function startUpstream(options: UpstreamLaunchOptions): Promise<UpstreamHandle> {
  if (options.upstreamUrl) {
    const baseUrl = options.upstreamUrl.replace(/\/+$/, "");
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
  if (options.upstreamCmd) {
    argv = ["sh", "-lc", options.upstreamCmd];
  } else if (options.upstreamScript) {
    const scriptPath = resolve(REPO_ROOT, options.upstreamScript);
    if (!existsSync(scriptPath)) {
      throw new Error(`Upstream script does not exist: ${scriptPath}`);
    }
    argv = [process.execPath, scriptPath, "--port", "0"];
  } else {
    throw new Error("One of --upstream-url, --upstream-script, or --upstream-cmd is required");
  }

  const proc = Bun.spawn(argv, {
    cwd: REPO_ROOT,
    env: cleanChildEnv({}),
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderrChunks: string[] = [];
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
          if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.startsWith("http://127.0.0.1:")) {
            throw new Error(`Invalid READY payload: ${firstLine}`);
          }
          baseUrl = parsed.baseUrl.replace(/\/+$/, "");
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
    await waitForProcessExit(proc);
    throw err;
  }

  return {
    baseUrl,
    stop: async () => {
      await waitForProcessExit(proc);
    },
  };
}

export function buildIsolatedConfig(port: number, upstreamBaseUrl: string): Record<string, unknown> {
  return {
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
    },
  };
}

export async function startEngine(options: EngineLaunchOptions): Promise<EngineHandle> {
  const port = await allocateLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const rootDir = mkdtempSync(join(tmpdir(), `ocx-e2e-${options.kind}-`));
  const ocxHome = join(rootDir, "ocx-home");
  const fakeHome = join(rootDir, "home");
  const codexHome = join(rootDir, "codex-home");
  mkdirSync(ocxHome, { recursive: true, mode: 0o700 });
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });

  const adminToken = "synth-e2e-admin-token-m1v1";
  const config = buildIsolatedConfig(port, options.upstreamBaseUrl);
  writeFileSync(join(ocxHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  let argv: string[];
  if (options.kind === "ts") {
    argv = [process.execPath, "run", "src/cli/index.ts", "start", "--port", String(port)];
  } else {
    if (!options.rustBin || !existsSync(options.rustBin)) {
      rmSync(rootDir, { recursive: true, force: true });
      throw new Error(`BLOCKED: rust binary not found at ${options.rustBin ?? "<unset>"}`);
    }
    argv = [options.rustBin, "--port", String(port)];
  }

  const proc = Bun.spawn(argv, {
    cwd: REPO_ROOT,
    env: cleanChildEnv({
      HOME: fakeHome,
      OPENCODEX_HOME: ocxHome,
      CODEX_HOME: codexHome,
      OPENCODEX_ADMIN_AUTH_TOKEN: adminToken,
      OCX_TELEMETRY: "0",
      NO_COLOR: "1",
    }),
    stdout: "pipe",
    stderr: "pipe",
  });

  const logs: string[] = [];
  const drainPipe = async (stream: ReadableStream<Uint8Array>, tag: string) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) logs.push(`[${tag}] ${dec.decode(value, { stream: true })}`);
      }
    } catch {
      /* ignore */
    }
  };
  void drainPipe(proc.stdout, "stdout");
  void drainPipe(proc.stderr, "stderr");

  const startupTimeoutMs = options.startupTimeoutMs ?? 45_000;
  const deadline = Date.now() + startupTimeoutMs;
  let exitedEarly = false;
  let exitCode: number | null = null;
  void proc.exited.then((code) => {
    exitedEarly = true;
    exitCode = code;
  });

  let healthOk = false;
  let readyOk = false;
  while (Date.now() < deadline) {
    if (exitedEarly) {
      rmSync(rootDir, { recursive: true, force: true });
      throw new Error(
        `${options.kind} engine exited early (code=${exitCode}) before /readyz.\n${logs.join("")}`,
      );
    }
    try {
      if (!healthOk) {
        const h = await httpRequestJson(`${baseUrl}/healthz`, { timeoutMs: 1_000 });
        if (h.status === 200) healthOk = true;
      }
      if (healthOk) {
        const r = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: 1_000 });
        if (r.status === 200) {
          readyOk = true;
          break;
        }
      }
    } catch {
      /* retry until deadline */
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  if (!healthOk || !readyOk) {
    await waitForProcessExit(proc);
    rmSync(rootDir, { recursive: true, force: true });
    throw new Error(
      `${options.kind} engine did not become ready (healthOk=${healthOk}, readyOk=${readyOk}) within ${startupTimeoutMs}ms.\n${logs.join("")}`,
    );
  }

  return {
    kind: options.kind,
    port,
    baseUrl,
    adminToken,
    homeDir: rootDir,
    stop: async () => {
      await waitForProcessExit(proc);
      rmSync(rootDir, { recursive: true, force: true });
    },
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

export async function releaseUpstreamGate(upstreamBaseUrl: string, gate = "r01_completion"): Promise<void> {
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/release`, {
    method: "POST",
    body: { gate },
    timeoutMs: 5_000,
  });
  if (res.status !== 200) {
    throw new Error(`POST /control/release(${gate}) failed: HTTP ${res.status} ${res.text}`);
  }
}

export async function inspectUpstream(upstreamBaseUrl: string): Promise<UpstreamInspectResponse> {
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/inspect`, { timeoutMs: 5_000 });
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
  fallbackReleaseAfterMs?: { ms: number; onTimeout: () => Promise<void> };
}

function sendResponsesRequest(opts: StreamingRequestOptions): Promise<TurnTrace> {
  const url = new URL(`${opts.engineBaseUrl}/v1/responses`);
  const payloadStr = JSON.stringify(opts.body);
  const startedAt = Date.now();

  return new Promise((resolveTrace) => {
    let status = 0;
    let contentType: string | null = null;
    let headers: Record<string, string> = {};
    let isSse = false;
    let abortedByClient = false;
    let networkError: string | null = null;
    let settled = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;

    const sseParser = createSseSpecParser();
    const rawChunks: Buffer[] = [];

    const finishTrace = () => {
      if (settled) return;
      settled = true;
      if (releaseTimer) clearTimeout(releaseTimer);
      const rawBodyText = Buffer.concat(rawChunks).toString("utf8");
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
        firstDeltaBeforeRelease: null,
        abortedByClient,
        networkError,
        elapsedMs: Date.now() - startedAt,
      });
    };

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "content-length": String(Buffer.byteLength(payloadStr)),
        },
        timeout: opts.timeoutMs ?? 20_000,
      },
      (res) => {
        status = res.statusCode ?? 0;
        headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
        }
        contentType = headers["content-type"] ?? null;
        isSse = typeof contentType === "string" && contentType.toLowerCase().includes("text/event-stream");

        const abortClient = () => {
          if (abortedByClient) return;
          abortedByClient = true;
          res.destroy();
          req.destroy();
          finishTrace();
        };

        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          rawChunks.push(buf);
          if (isSse) {
            const parsed = sseParser.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            for (const ev of parsed) {
              opts.onEvent?.(ev, { abortClient });
              if (abortedByClient) break;
            }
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

    if (opts.fallbackReleaseAfterMs) {
      releaseTimer = setTimeout(() => {
        void opts.fallbackReleaseAfterMs?.onTimeout().catch(() => undefined);
      }, opts.fallbackReleaseAfterMs.ms);
    }

    req.on("timeout", () => {
      networkError = `request timeout after ${opts.timeoutMs ?? 20_000}ms`;
      req.destroy();
      finishTrace();
    });

    req.on("error", (err) => {
      if (!abortedByClient) {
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
  const deadline = Date.now() + (opts?.pollTimeoutMs ?? 4_000);
  const beforeLogCount = opts?.beforeLogCount ?? 0;

  let lastSnapshot: ManagementSnapshot = {
    activeTurnCount: -1,
    isDraining: false,
    logsTotal: 0,
    logs: [],
    usageTotals: null,
  };

  while (true) {
    const [memRes, logsRes, usageRes] = await Promise.all([
      httpRequestJson(`${engine.baseUrl}/api/system/memory`, { headers: authHeaders, timeoutMs: 5_000 }),
      httpRequestJson(`${engine.baseUrl}/api/logs`, { headers: authHeaders, timeoutMs: 5_000 }),
      httpRequestJson(`${engine.baseUrl}/api/usage?range=all&surface=all`, { headers: authHeaders, timeoutMs: 5_000 }),
    ]);

    const memJson = isRec(memRes.json) ? memRes.json : {};
    const activeTurnCount = typeof memJson.activeTurnCount === "number" ? memJson.activeTurnCount : -1;
    const isDraining = memJson.isDraining === true;

    const logsJson = isRec(logsRes.json) ? logsRes.json : {};
    const rawLogs = Array.isArray(logsJson.logs) ? logsJson.logs : [];
    const allLogs: NormalizedLogRow[] = rawLogs.map((entry) => {
      const rec = isRec(entry) ? entry : {};
      const usage = isRec(rec.usage) ? rec.usage : null;
      const attempts = Array.isArray(rec.attempts) ? rec.attempts : [];
      return {
        status: asNumberOrNull(rec.status),
        closeReason: asStringOrNull(rec.closeReason),
        provider: asStringOrNull(rec.provider),
        model: asStringOrNull(rec.model),
        requestedModel: asStringOrNull(rec.requestedModel),
        inputTokens: usage ? asNumberOrNull(usage.inputTokens ?? usage.input_tokens) : null,
        outputTokens: usage ? asNumberOrNull(usage.outputTokens ?? usage.output_tokens) : null,
        totalTokens: usage ? asNumberOrNull(usage.totalTokens ?? usage.total_tokens) : null,
        attemptCount: attempts.length,
      };
    });
    const logs = beforeLogCount > 0 ? allLogs.slice(beforeLogCount) : allLogs;

    const usageJson = isRec(usageRes.json) ? usageRes.json : {};
    const totals = isRec(usageJson.summary)
      ? usageJson.summary
      : isRec(usageJson.totals)
        ? usageJson.totals
        : null;
    const usageTotals: UsageTotalsSnapshot | null = totals
      ? {
          requests: Number(totals.requests ?? 0),
          sends: Number(totals.sends ?? 0),
          settledSends: Number(totals.settledSends ?? 0),
          unresolvedSends: Number(totals.unresolvedSends ?? 0),
          inputTokens: Number(totals.inputTokens ?? 0),
          outputTokens: Number(totals.outputTokens ?? 0),
          totalTokens: Number(totals.totalTokens ?? 0),
        }
      : null;

    lastSnapshot = {
      activeTurnCount,
      isDraining,
      logsTotal: logs.length,
      logs,
      usageTotals,
    };

    const activeSatisfied = !opts?.expectActiveZero || activeTurnCount === 0;
    const logCountSatisfied = opts?.expectLogCount === undefined || logs.length >= opts.expectLogCount;
    const log499Satisfied =
      !opts?.expectLog499 ||
      logs.some((row) => row.status === 499 && row.closeReason === "client_cancel");
    const usageSatisfied =
      opts?.expectUsageRequests === undefined ||
      (usageTotals !== null && usageTotals.requests >= opts.expectUsageRequests);

    if (activeSatisfied && logCountSatisfied && log499Satisfied && usageSatisfied) {
      return lastSnapshot;
    }
    if (Date.now() >= deadline) {
      return lastSnapshot;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function pollUpstreamAborted(upstreamBaseUrl: string, timeoutMs = 3_000): Promise<UpstreamInspectResponse> {
  const deadline = Date.now() + timeoutMs;
  let latest = await inspectUpstream(upstreamBaseUrl);
  while (Date.now() < deadline) {
    if (latest.dispatches.some((d) => d.aborted)) {
      return latest;
    }
    await new Promise((r) => setTimeout(r, 50));
    latest = await inspectUpstream(upstreamBaseUrl);
  }
  return latest;
}

export async function executeScenario(
  engine: EngineHandle,
  upstreamBaseUrl: string,
  scenario: ScenarioId,
): Promise<ScenarioTrace> {
  const beforeLogs = await fetchManagementSnapshot(engine, { pollTimeoutMs: 500 });
  const beforeLogCount = beforeLogs.logs.length;
  await resetUpstream(upstreamBaseUrl, scenario);
  const turns: TurnTrace[] = [];

  if (scenario === "R01") {
    let released = false;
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
      onEvent: (ev) => {
        if (!released && ev.effectiveType === "response.output_text.delta") {
          firstDeltaBeforeRelease = true;
          released = true;
          void releaseUpstreamGate(upstreamBaseUrl, "r01_completion");
        }
      },
      fallbackReleaseAfterMs: {
        ms: 3_000,
        onTimeout: async () => {
          if (!released) {
            released = true;
            await releaseUpstreamGate(upstreamBaseUrl, "r01_completion");
          }
        },
      },
    });
    trace.firstDeltaBeforeRelease = firstDeltaBeforeRelease;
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
    const trace = await sendResponsesRequest({
      engineBaseUrl: engine.baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: {
        model: "p1/m1",
        stream: true,
        input: [{ role: "user", content: "r07a-tcp-reset" }],
      },
    });
    turns.push(trace);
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

  const upstream =
    scenario === "R04"
      ? await pollUpstreamAborted(upstreamBaseUrl, 3_000)
      : await inspectUpstream(upstreamBaseUrl);

  const management = await fetchManagementSnapshot(engine, {
    beforeLogCount,
    expectActiveZero: true,
    expectLogCount: scenario === "R08" ? 3 : scenario === "R03" ? 2 : 1,
    expectLog499: scenario === "R04",
    expectUsageRequests: scenario === "R08" ? 3 : undefined,
    pollTimeoutMs: scenario === "R04" || scenario === "R08" ? 5_000 : 2_000,
  });

  return {
    engine: engine.kind,
    scenario,
    turns,
    upstream,
    management,
  };
}

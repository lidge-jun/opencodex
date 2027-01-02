import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { assertSafePort, createIsolatedHomes, removeTemporaryFolder } from "../../drive/guards";
import { launchIsolated, type IsolatedProcess } from "../../drive/launch";
import { allocateLoopbackPort } from "../../drive/loopback";
import { assertEgressBlocked } from "../../drive/network";
import { teardownProblems, type TeardownReport } from "../../drive/protocol";
import { sampleEngineMetrics } from "../../soak/metrics";
import { startSoakUpstream, type SoakUpstreamOptions } from "../../soak/upstream";
import { httpRequestJson } from "../../verifier/client";
import { buildIsolatedConfig, createEngineAdminToken, REPO_ROOT, TS_CONFIG_ADDITIONS } from "../../verifier/engine-runner";
import type { EngineKind } from "../../verifier/types";

interface MalformedJsonCase {
  id: string;
  body?: string;
  bodyBase64?: string;
  depth?: number;
}

interface MalformedPathCase {
  id: string;
  method: string;
  rawPath?: string;
  overlongSegmentLength?: number;
}

interface MalformedWsCase {
  id: string;
  rawRequest: string;
  trailingFrameHex?: string;
}

export interface FuzzCorpus {
  version: 1;
  malformedJson: MalformedJsonCase[];
  malformedSse: NonNullable<SoakUpstreamOptions["malformedSseMode"]>[];
  malformedPath: MalformedPathCase[];
  malformedWs: MalformedWsCase[];
}

export interface FuzzCaseResult {
  category: "malformed-json" | "malformed-sse" | "malformed-path" | "malformed-ws";
  id: string;
  status: number | null;
  hung: boolean;
  error: string | null;
}

export interface MalformedFuzzResult {
  passed: boolean;
  engine: EngineKind;
  pid: number;
  pidStable: boolean;
  crashed: boolean;
  postFuzzHealthy: boolean;
  baselineRssBytes: number;
  postFuzzRssBytes: number;
  rssDeltaBytes: number;
  fdDelta: number | null;
  orphanChildCount: number;
  openUpstreamSockets: number;
  cases: FuzzCaseResult[];
  problems: string[];
}

export interface MalformedFuzzOptions {
  engine: EngineKind;
  rustBin?: string;
  allowOpenEgress: boolean;
  maxRssDeltaBytes?: number;
  maxFdDelta?: number;
  perCaseTimeoutMs?: number;
}

const CORPUS_PATH = join(dirname(import.meta.path), "fuzz-corpus.json");
const HEADER_END = "\r\n\r\n";

export function loadFuzzCorpus(): FuzzCorpus {
  return JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as FuzzCorpus;
}

function rawHttpExchange(
  port: number,
  rawBuffer: Buffer,
  timeoutMs: number,
): Promise<{ status: number | null; hung: boolean; error: string | null }> {
  return new Promise((resolveExchange) => {
    let settled = false;
    const chunks: Buffer[] = [];
    const socket = net.connect({ host: "127.0.0.1", port });

    const finish = (hung: boolean, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const head = Buffer.concat(chunks).toString("latin1").split("\r\n")[0] ?? "";
      const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
      resolveExchange({ status: match ? Number(match[1]) : null, hung, error });
    };

    const timer = setTimeout(() => {
      // If headers already arrived on a keep-alive/upgraded socket, that is a bounded response, not a hang.
      const hasHead = Buffer.concat(chunks).includes(Buffer.from(HEADER_END));
      finish(!hasHead, hasHead ? null : `timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    socket.once("connect", () => {
      socket.write(rawBuffer);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunks.reduce((sum, c) => sum + c.byteLength, 0) > 65_536) finish(false, null);
    });
    socket.once("end", () => finish(false, null));
    socket.once("close", () => finish(false, null));
    socket.once("error", (err) => {
      const hasHead = chunks.length > 0;
      finish(false, hasHead ? null : err.message);
    });
  });
}

function httpPostRaw(
  port: number,
  path: string,
  payload: Buffer,
  timeoutMs: number,
): Promise<{ status: number | null; hung: boolean; error: string | null }> {
  return new Promise((resolveReq) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (status: number | null, hung: boolean, error: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveReq({ status, hung, error });
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          connection: "close",
          "content-length": String(payload.byteLength),
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.once("end", () => finish(res.statusCode ?? null, false, null));
        res.once("close", () => finish(res.statusCode ?? null, false, null));
        res.once("error", (err) => finish(res.statusCode ?? null, false, err.message));
      },
    );

    timer = setTimeout(() => {
      req.destroy();
      finish(null, true, `timeout after ${timeoutMs}ms`);
    }, timeoutMs);
    req.on("error", (err) => finish(null, false, err.message));
    req.write(payload);
    req.end();
  });
}

function buildJsonPayload(item: MalformedJsonCase): Buffer {
  if (item.bodyBase64 !== undefined) return Buffer.from(item.bodyBase64, "base64");
  if (item.depth !== undefined) {
    return Buffer.from(`${'{"a":'.repeat(item.depth)}1${"}".repeat(item.depth)}`, "utf8");
  }
  return Buffer.from(item.body ?? "", "utf8");
}

async function checkAlivePid(baseUrl: string): Promise<{ ok: boolean; pid: number | null }> {
  try {
    const res = await httpRequestJson(`${baseUrl}/healthz`, { timeoutMs: 2_000 });
    if (res.status !== 200 || !res.json || typeof res.json !== "object") return { ok: false, pid: null };
    const pid = (res.json as Record<string, unknown>).pid;
    return { ok: true, pid: typeof pid === "number" ? pid : null };
  } catch {
    return { ok: false, pid: null };
  }
}

function orphanCount(report: TeardownReport): number {
  const unique = new Set<string>();
  for (const note of [...report.leftovers, ...report.killed, ...report.survivors]) {
    unique.add(`${note.pid}@${note.startTime}`);
  }
  return unique.size + (report.treeGone ? 0 : 1);
}

/**
 * Runs malformed JSON, SSE, URL path, and raw WebSocket fuzz inputs against an isolated engine,
 * proving zero crashes, stable PID, bounded RSS/FD growth, and clean SIGTERM teardown.
 */
export async function runMalformedFuzzCase(options: MalformedFuzzOptions): Promise<MalformedFuzzResult> {
  if (!options.allowOpenEgress) await assertEgressBlocked();
  const corpus = loadFuzzCorpus();
  const timeoutMs = options.perCaseTimeoutMs ?? 5_000;
  const maxRssDeltaBytes = options.maxRssDeltaBytes ?? 160 * 1024 * 1024;
  const maxFdDelta = options.maxFdDelta ?? 24;

  const upstream = await startSoakUpstream({ chunksPerResponse: 2 });
  try {
    const port = assertSafePort(await allocateLoopbackPort());
    const adminToken = createEngineAdminToken();
    const homes = createIsolatedHomes(`ocx-fuzz-${options.engine}`);

    let argv: string[];
    if (options.engine === "ts") {
      argv = [process.execPath, "run", join(REPO_ROOT, "src", "cli", "index.ts"), "start", "--port", String(port)];
    } else {
      if (!options.rustBin || !existsSync(options.rustBin)) {
        removeTemporaryFolder(homes.root);
        throw new Error(`BLOCKED: rust binary not found at ${options.rustBin ?? "<unset>"}`);
      }
      argv = [resolve(options.rustBin), "--port", String(port)];
    }

    let proc: IsolatedProcess;
    try {
      const config = buildIsolatedConfig(port, upstream.baseUrl);
      if (options.engine === "ts") Object.assign(config, TS_CONFIG_ADDITIONS);
      writeFileSync(join(homes.ocxHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      proc = await launchIsolated({
        argv,
        homes,
        env: { OPENCODEX_ADMIN_AUTH_TOKEN: adminToken },
        listenPort: port,
        allowOpenEgress: options.allowOpenEgress,
      });
    } catch (err) {
      removeTemporaryFolder(homes.root);
      throw err;
    }

    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      try {
        while (!(await reader.read()).done) { /* discard */ }
      } catch { /* ignore */ }
    };
    void drain(proc.stdout);
    void drain(proc.stderr);

    const baseUrl = `http://127.0.0.1:${port}`;
    let stopping = false;
    let crashed = false;
    void proc.exited.then(() => {
      if (!stopping) crashed = true;
    }, () => undefined);

    const problems: string[] = [];
    const results: FuzzCaseResult[] = [];
    let teardown: TeardownReport;
    let baselineRss = 0;
    let postFuzzRss = 0;
    let baselineFd: number | null = null;
    let postFuzzFd: number | null = null;
    let pidStable = true;
    let postFuzzHealthy = false;

    try {
      const deadline = Date.now() + 30_000;
      let ready = false;
      while (Date.now() < deadline && !crashed) {
        const health = await checkAlivePid(baseUrl);
        if (health.ok) {
          const readyRes = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: 1_000 }).catch(() => null);
          if (readyRes?.status === 200) {
            ready = true;
            break;
          }
        }
        await Bun.sleep(60);
      }
      if (!ready) throw new Error(`${options.engine} engine did not become ready for malformed fuzzing`);

      // Warm-up valid turn before taking baseline RSS/FD sample.
      const validBody = Buffer.from(JSON.stringify({ model: "p1/m1", stream: true, input: "warmup" }), "utf8");
      await httpPostRaw(port, "/v1/responses", validBody, timeoutMs);
      await Bun.sleep(100);
      const baseline = await sampleEngineMetrics(proc.pid, baseUrl, adminToken);
      baselineRss = baseline.rssBytes ?? 0;
      baselineFd = baseline.fdCount;

      const assertStillAlive = async (phase: string) => {
        const alive = await checkAlivePid(baseUrl);
        if (!alive.ok || crashed) {
          crashed = true;
          problems.push(`engine crashed or became unhealthy after ${phase}`);
        } else if (alive.pid !== null && alive.pid !== proc.pid) {
          pidStable = false;
          problems.push(`engine PID changed from ${proc.pid} to ${alive.pid} after ${phase}`);
        }
      };

      for (const item of corpus.malformedJson) {
        const out = await httpPostRaw(port, "/v1/responses", buildJsonPayload(item), timeoutMs);
        results.push({ category: "malformed-json", id: item.id, ...out });
        if (out.hung) problems.push(`malformed-json/${item.id} hung`);
      }
      await assertStillAlive("malformed-json");

      for (const mode of corpus.malformedSse) {
        upstream.setBehavior({ malformedSseMode: mode });
        const out = await httpPostRaw(port, "/v1/responses", validBody, timeoutMs);
        results.push({ category: "malformed-sse", id: mode, ...out });
        if (out.hung) problems.push(`malformed-sse/${mode} hung`);
      }
      upstream.setBehavior({ malformedSseMode: "none" });
      await assertStillAlive("malformed-sse");

      for (const item of corpus.malformedPath) {
        const rawPath = item.overlongSegmentLength
          ? `/v1/${"a".repeat(item.overlongSegmentLength)}`
          : (item.rawPath ?? "/");
        const raw = Buffer.from(`${item.method} ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`, "latin1");
        const out = await rawHttpExchange(port, raw, timeoutMs);
        results.push({ category: "malformed-path", id: item.id, ...out });
        if (out.hung) problems.push(`malformed-path/${item.id} hung`);
      }
      await assertStillAlive("malformed-path");

      for (const item of corpus.malformedWs) {
        const reqBytes = Buffer.from(item.rawRequest, "latin1");
        const frameBytes = item.trailingFrameHex ? Buffer.from(item.trailingFrameHex, "hex") : Buffer.alloc(0);
        const out = await rawHttpExchange(port, Buffer.concat([reqBytes, frameBytes]), Math.min(timeoutMs, 1_500));
        results.push({ category: "malformed-ws", id: item.id, ...out });
        if (out.hung) problems.push(`malformed-ws/${item.id} hung`);
      }
      await assertStillAlive("malformed-ws");

      // Verify the engine still cleanly serves a valid turn after surviving the entire fuzz corpus.
      const recoveryTurn = await httpPostRaw(port, "/v1/responses", validBody, timeoutMs);
      const finalHealth = await checkAlivePid(baseUrl);
      postFuzzHealthy = finalHealth.ok && recoveryTurn.status === 200 && !crashed;
      if (!postFuzzHealthy) {
        problems.push(`engine failed post-fuzz recovery (health=${finalHealth.ok}, turnStatus=${recoveryTurn.status})`);
      }

      await Bun.sleep(200);
      const after = await sampleEngineMetrics(proc.pid, baseUrl, adminToken);
      postFuzzRss = after.rssBytes ?? baselineRss;
      postFuzzFd = after.fdCount;
    } finally {
      stopping = true;
      try {
        teardown = await proc.stop();
      } finally {
        removeTemporaryFolder(homes.root);
      }
    }
    if (teardown.exitedBeforeStop) crashed = true;

    const openUpstreamSockets = await upstream.drainSockets(1_000);
    const rssDeltaBytes = postFuzzRss - baselineRss;
    const fdDelta = baselineFd !== null && postFuzzFd !== null ? postFuzzFd - baselineFd : null;
    const orphanChildCount = orphanCount(teardown);
    const stopProblems = teardownProblems(teardown);

    if (rssDeltaBytes > maxRssDeltaBytes) problems.push(`post-fuzz RSS delta ${rssDeltaBytes}B exceeded ${maxRssDeltaBytes}B`);
    if (fdDelta !== null && fdDelta > maxFdDelta) problems.push(`post-fuzz FD delta ${fdDelta} exceeded ${maxFdDelta}`);
    if (orphanChildCount > 0) problems.push(`${orphanChildCount} orphan child process(es) survived SIGTERM`);
    if (openUpstreamSockets > 0) problems.push(`${openUpstreamSockets} upstream sockets remained open`);
    problems.push(...stopProblems);

    return {
      passed: problems.length === 0 && !crashed && pidStable && postFuzzHealthy,
      engine: options.engine,
      pid: proc.pid,
      pidStable,
      crashed,
      postFuzzHealthy,
      baselineRssBytes: baselineRss,
      postFuzzRssBytes: postFuzzRss,
      rssDeltaBytes,
      fdDelta,
      orphanChildCount,
      openUpstreamSockets,
      cases: results,
      problems,
    };
  } finally {
    await upstream.close();
  }
}

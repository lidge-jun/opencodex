import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  assertSafePort,
  assertTemporaryHome,
  createIsolatedHomes,
  removeTemporaryFolder,
  type IsolatedHomes,
} from "../../drive/guards";
import { assertCleanTeardown, launchIsolated, type IsolatedProcess } from "../../drive/launch";
import { allocateLoopbackPort } from "../../drive/loopback";
import { httpRequestJson } from "../../verifier/client";

const REPO_ROOT = resolve(dirname(import.meta.path), "..", "..", "..", "..");
const TS_CLI_ENTRY = join(REPO_ROOT, "src", "cli", "index.ts");
const DRILL_SPEC_PATH = join(REPO_ROOT, "native/ocx-e2e/cases/switch/switch.ts_rust_ts_handoff/drill.json");

export const SYNTHETIC_INPUT_TOKENS = 12;
export const SYNTHETIC_OUTPUT_TOKENS = 4;
export const SYNTHETIC_TOTAL_TOKENS = 16;

export const KNOWN_CROSS_ENGINE_LEASE_GAP =
  "Cross-engine different-port home exclusion requires ocx-host to implement home-lease.sqlite (structure/home-lease.md); currently ocx-host locks ocx-host.lock while TS locks home-lease.sqlite.";

const drillSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  caseId: z.string().min(1),
  rollbackBudgetMs: z.number().int().positive(),
  expectedUnportedStatus: z.literal(501),
  expectedUnportedCode: z.literal("engine_route_unported"),
  expectedUnportedType: z.literal("not_implemented"),
  unportedRouteProbes: z.array(z.strictObject({
    method: z.enum(["GET", "POST", "PUT", "DELETE"]),
    path: z.string().startsWith("/api/"),
    phase: z.string().min(1),
    auth: z.enum(["admin", "none"]),
    body: z.record(z.string(), z.unknown()).optional(),
  })).min(1),
  unknownRouteProbe: z.strictObject({
    method: z.enum(["GET", "POST", "PUT", "DELETE"]),
    path: z.string().startsWith("/api/"),
    expectedStatus: z.literal(404),
    expectedCode: z.literal("not_found"),
  }),
  tsTransientLockFiles: z.array(z.string().min(1)).min(1),
});

const usageRowSchema = z.object({
  requestId: z.string().min(1),
  timestamp: z.number().finite().positive(),
  provider: z.literal("p1"),
  model: z.literal("m1"),
  status: z.literal(200),
  usageStatus: z.literal("reported"),
  usage: z.object({
    inputTokens: z.literal(SYNTHETIC_INPUT_TOKENS),
    outputTokens: z.literal(SYNTHETIC_OUTPUT_TOKENS),
    totalTokens: z.literal(SYNTHETIC_TOTAL_TOKENS),
  }),
  totalTokens: z.literal(SYNTHETIC_TOTAL_TOKENS),
  spend: z.object({
    sends: z.literal(1),
    settled: z.literal(1),
    unresolved: z.literal(0),
  }),
});

export type DrillSpec = z.infer<typeof drillSpecSchema>;
export type ValidatedUsageRow = z.infer<typeof usageRowSchema>;

export interface UsageSummarySnapshot {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UnportedProbeResult {
  method: string;
  path: string;
  status: number;
  code: string | null;
  type: string | null;
  message: string | null;
  contentType: string | null;
  retryAfter: string | null;
}

export interface HomeTreeDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

export interface DualEngineRefusalResult {
  direction: "rust-while-ts-same-port" | "ts-while-rust-same-port" | "rust-while-rust-same-home-diff-port";
  exitCode: number | null;
  signal: string | null;
  homeDiff: HomeTreeDiff;
  unexpectedHomeDiff: HomeTreeDiff;
  homeMutated: boolean;
  survivorCount: number;
  incumbentHealthy: boolean;
}

export interface SwitchDrillResult {
  port: number;
  tsEpochInitial: number;
  tsEpochReturn: number;
  usageLinesAfterTsInitial: number;
  usageLinesAfterRust: number;
  usageLinesAfterTsReturn: number;
  rustObservedUsage: UsageSummarySnapshot;
  tsReturnObservedUsage: UsageSummarySnapshot;
  unportedProbes: UnportedProbeResult[];
  unknownProbeStatus: number;
  unknownProbeCode: string | null;
  refusals: DualEngineRefusalResult[];
  knownCrossEngineLeaseGap: string;
  staleLockFilesAfterStops: string[];
  configPreserved: boolean;
  adminTokenPreserved: boolean;
  rollbackElapsedMs: number;
  rollbackRustKillSignal: string | null;
  rollbackUsageLines: number;
  rollbackObservedUsage: UsageSummarySnapshot;
}

export interface SwitchDrillOptions {
  rustBin?: string;
  allowOpenEgress?: boolean;
  startupTimeoutMs?: number;
  homesParent?: string;
  port?: number;
}

interface RunningEngine {
  kind: "ts" | "rust";
  proc: IsolatedProcess;
  logs: { stdout: string[]; stderr: string[] };
}

interface FileDigest {
  bytes: number;
  sha256: string;
}

export function loadDrillSpec(path = DRILL_SPEC_PATH): DrillSpec {
  return drillSpecSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function resolveOcxHostBinary(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.OCX_HOST_BIN,
    join(REPO_ROOT, "native/target/debug/ocx-host"),
    join(REPO_ROOT, "native/target/release/ocx-host"),
    join(REPO_ROOT, "native/target/debug/ocx-host.exe"),
    join(REPO_ROOT, "native/target/release/ocx-host.exe"),
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

function snapshotHomeTree(root: string): Map<string, FileDigest> {
  const out = new Map<string, FileDigest>();
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).replaceAll("\\", "/");
        let buf: Buffer;
        try {
          buf = readFileSync(full);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        out.set(rel, {
          bytes: buf.byteLength,
          sha256: createHash("sha256").update(buf).digest("hex"),
        });
      }
    }
  };
  walk(root);
  return out;
}

function diffHomeTrees(
  before: ReadonlyMap<string, FileDigest>,
  after: ReadonlyMap<string, FileDigest>,
): HomeTreeDiff {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const allKeys = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const key of allKeys) {
    const prev = before.get(key);
    const next = after.get(key);
    if (!prev && next) added.push(key);
    else if (prev && !next) removed.push(key);
    else if (prev && next && (prev.bytes !== next.bytes || prev.sha256 !== next.sha256)) modified.push(key);
  }
  return { added, modified, removed };
}

function filterAllowedDiff(diff: HomeTreeDiff, allowedAdded: ReadonlySet<string>): HomeTreeDiff {
  return {
    added: diff.added.filter((p) => !allowedAdded.has(p)),
    modified: [...diff.modified],
    removed: [...diff.removed],
  };
}

function hasAnyDiff(diff: HomeTreeDiff): boolean {
  return diff.added.length > 0 || diff.modified.length > 0 || diff.removed.length > 0;
}

async function allocateDistinctPort(avoid: number): Promise<number> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = await allocateLoopbackPort();
    if (candidate !== avoid) return candidate;
  }
  throw new Error(`unable to allocate a loopback port distinct from ${avoid}`);
}

function startSyntheticUpstream(): { baseUrl: string; stop: () => void } {
  let turns = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/p1/v1/models" && req.method === "GET") {
        return Response.json({ object: "list", data: [{ id: "m1", object: "model" }] });
      }
      if (url.pathname === "/p1/v1/responses" && req.method === "POST") {
        turns += 1;
        const id = `resp_switch_${turns}`;
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, object: "response", status: "in_progress", model: "m1", output: [] } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: `msg_${turns}`, type: "message", status: "in_progress", role: "assistant", content: [] } })}\n\n`,
          `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: `msg_${turns}`, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: `msg_${turns}`, output_index: 0, content_index: 0, delta: `switch-turn-${turns}` })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: `msg_${turns}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `switch-turn-${turns}`, annotations: [] }] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, object: "response", status: "completed", model: "m1", output: [{ id: `msg_${turns}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: `switch-turn-${turns}`, annotations: [] }] }], usage: { input_tokens: SYNTHETIC_INPUT_TOKENS, output_tokens: SYNTHETIC_OUTPUT_TOKENS, total_tokens: SYNTHETIC_TOTAL_TOKENS } } })}\n\n`,
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" },
        });
      }
      return Response.json({ error: { message: `unexpected path ${url.pathname}` } }, { status: 404 });
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function buildSharedConfig(port: number, upstreamBaseUrl: string): Record<string, unknown> {
  assertSafePort(port);
  return {
    hostname: "127.0.0.1",
    port,
    defaultProvider: "p1",
    allowPrivateNetwork: true,
    providers: {
      p1: {
        adapter: "openai-responses",
        baseUrl: `${upstreamBaseUrl}/p1/v1`,
        apiKey: "synthetic-key-switch-drill",
        allowPrivateNetwork: true,
        models: ["m1"],
      },
    },
  };
}

function seedIsolatedHome(
  homes: IsolatedHomes,
  port: number,
  upstreamBaseUrl: string,
  seedAdminToken: boolean,
): { config: Record<string, unknown>; adminToken: string | null } {
  assertTemporaryHome(homes.ocxHome);
  const config = buildSharedConfig(port, upstreamBaseUrl);
  writeFileSync(join(homes.ocxHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  if (!seedAdminToken) return { config, adminToken: null };
  const adminToken = `ocx_admin_${randomBytes(32).toString("base64url")}`;
  const tokenPath = join(homes.ocxHome, "admin-api-token");
  writeFileSync(tokenPath, `${adminToken}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tokenPath, 0o600);
  return { config, adminToken };
}

function engineArgv(kind: "ts" | "rust", port: number, rustBin: string): string[] {
  assertSafePort(port);
  return kind === "ts"
    ? [process.execPath, "run", TS_CLI_ENTRY, "start", "--port", String(port)]
    : [resolve(rustBin), "--port", String(port)];
}

function engineEnv(kind: "ts" | "rust"): Record<string, string> {
  return kind === "ts" ? { OCX_DISABLE_FEATURES: "client-writers", NODE_ENV: "test" } : {};
}

function attachLogDrains(proc: IsolatedProcess): { stdout: string[]; stderr: string[] } {
  const logs = { stdout: [] as string[], stderr: [] as string[] };
  const drain = async (stream: ReadableStream<Uint8Array>, out: string[]) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) out.push(dec.decode(value, { stream: true }));
      }
    } catch {
      return;
    }
  };
  void drain(proc.stdout, logs.stdout);
  void drain(proc.stderr, logs.stderr);
  return logs;
}

async function startEngineOnHome(
  kind: "ts" | "rust",
  homes: IsolatedHomes,
  port: number,
  rustBin: string,
  allowOpenEgress: boolean,
  startupTimeoutMs: number,
): Promise<RunningEngine> {
  const proc = await launchIsolated({
    argv: engineArgv(kind, port, rustBin),
    homes,
    env: engineEnv(kind),
    listenPort: port,
    allowOpenEgress,
  });
  const logs = attachLogDrains(proc);
  let earlyExit: { code: number | null; signal: string | null } | null = null;
  void proc.exited.then((e) => { earlyExit = e; }, () => undefined);

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (earlyExit) {
      await proc.stop().catch(() => undefined);
      throw new Error(`${kind} exited early (code=${earlyExit.code}, signal=${earlyExit.signal})\n${logs.stderr.join("")}`);
    }
    try {
      const ready = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: 800 });
      if (ready.status === 200) return { kind, proc, logs };
    } catch {
      // Retry until ready or deadline.
    }
    await Bun.sleep(60);
  }
  await proc.stop().catch(() => undefined);
  throw new Error(`${kind} did not become ready on :${port} within ${startupTimeoutMs}ms\n${logs.stderr.join("")}`);
}

async function stopEngineCleanly(running: RunningEngine): Promise<void> {
  const report = await running.proc.stop();
  assertCleanTeardown(`${running.kind} engine`, report, false);
}

function readUsageJsonl(ocxHome: string): ValidatedUsageRow[] {
  const path = join(ocxHome, "usage.jsonl");
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`corrupted usage.jsonl line ${index + 1}: ${String(error)}`);
    }
    const checked = usageRowSchema.safeParse(parsed);
    if (!checked.success) {
      const detail = checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      throw new Error(`usage.jsonl line ${index + 1} schema mismatch: ${detail}`);
    }
    return checked.data;
  });
}

function readTsLeaseState(ocxHome: string): { writerEpoch: number; holder: string | null } {
  const dbPath = join(ocxHome, "home-lease.sqlite");
  if (!existsSync(dbPath)) throw new Error("home-lease.sqlite missing after TS run");
  const db = new Database(dbPath, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    const row = db.query("SELECT writer_epoch, holder FROM home_lease WHERE singleton = 1").get() as
      { writer_epoch: number; holder: string | null } | null;
    if (!row) throw new Error("home_lease singleton row missing");
    return { writerEpoch: row.writer_epoch, holder: row.holder };
  } finally {
    db.close();
  }
}

async function sendLiveTurn(port: number, prompt: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "p1/m1", stream: true, input: prompt }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`POST /v1/responses failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  if (!text.includes("response.completed")) throw new Error(`POST /v1/responses missing response.completed: ${text.slice(0, 300)}`);
  return text;
}

async function waitForUsageSummary(
  port: number,
  adminToken: string,
  expectedRequests: number,
  timeoutMs = 4_000,
  extraQuery = "",
): Promise<UsageSummarySnapshot> {
  const deadline = Date.now() + timeoutMs;
  let lastSummary: UsageSummarySnapshot | null = null;
  while (Date.now() < deadline) {
    const res = await httpRequestJson(`http://127.0.0.1:${port}/api/usage?range=all&surface=all${extraQuery}`, {
      headers: { authorization: `Bearer ${adminToken}` },
      timeoutMs: 1_500,
    });
    if (res.status === 200 && res.json && typeof res.json === "object") {
      const s = (res.json as Record<string, unknown>).summary as Record<string, unknown> | undefined;
      if (
        s
        && typeof s.requests === "number"
        && typeof s.inputTokens === "number"
        && typeof s.outputTokens === "number"
        && typeof s.totalTokens === "number"
      ) {
        lastSummary = {
          requests: s.requests,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          totalTokens: s.totalTokens,
        };
        if (
          lastSummary.requests >= expectedRequests
          && lastSummary.inputTokens === lastSummary.requests * SYNTHETIC_INPUT_TOKENS
          && lastSummary.outputTokens === lastSummary.requests * SYNTHETIC_OUTPUT_TOKENS
          && lastSummary.totalTokens === lastSummary.requests * SYNTHETIC_TOTAL_TOKENS
        ) {
          return lastSummary;
        }
      }
    }
    await Bun.sleep(80);
  }
  throw new Error(
    `expected /api/usage summary requests>=${expectedRequests} with ${SYNTHETIC_INPUT_TOKENS}/${SYNTHETIC_OUTPUT_TOKENS}/${SYNTHETIC_TOTAL_TOKENS} tokens/turn, got ${JSON.stringify(lastSummary)}`,
  );
}

async function probeUnportedRoutes(port: number, adminToken: string, spec: DrillSpec): Promise<{
  unported: UnportedProbeResult[];
  unknownStatus: number;
  unknownCode: string | null;
}> {
  const unported: UnportedProbeResult[] = [];
  for (const probe of spec.unportedRouteProbes) {
    const headers: Record<string, string> = {};
    if (probe.auth === "admin") headers.authorization = `Bearer ${adminToken}`;
    const res = await httpRequestJson(`http://127.0.0.1:${port}${probe.path}`, {
      method: probe.method,
      headers,
      ...(probe.body !== undefined ? { body: probe.body } : {}),
      timeoutMs: 3_000,
    });
    const err = res.json && typeof res.json === "object" ? (res.json as Record<string, unknown>).error : null;
    const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
    unported.push({
      method: probe.method,
      path: probe.path,
      status: res.status,
      code: typeof errObj?.code === "string" ? errObj.code : null,
      type: typeof errObj?.type === "string" ? errObj.type : null,
      message: typeof errObj?.message === "string" ? errObj.message : null,
      contentType: res.headers["content-type"] ?? null,
      retryAfter: res.headers["retry-after"] ?? null,
    });
  }
  const unknown = await httpRequestJson(`http://127.0.0.1:${port}${spec.unknownRouteProbe.path}`, {
    method: spec.unknownRouteProbe.method,
    headers: { authorization: `Bearer ${adminToken}` },
    timeoutMs: 3_000,
  });
  const unkErr = unknown.json && typeof unknown.json === "object" ? (unknown.json as Record<string, unknown>).error : null;
  const unkObj = unkErr && typeof unkErr === "object" ? (unkErr as Record<string, unknown>) : null;
  return {
    unported,
    unknownStatus: unknown.status,
    unknownCode: typeof unkObj?.code === "string" ? unkObj.code : null,
  };
}

async function runDualEngineRefusal(
  direction: DualEngineRefusalResult["direction"],
  intruderKind: "ts" | "rust",
  homes: IsolatedHomes,
  incumbentPort: number,
  intruderPort: number,
  rustBin: string,
  allowOpenEgress: boolean,
  adminToken: string,
): Promise<DualEngineRefusalResult> {
  const before = snapshotHomeTree(homes.ocxHome);
  const intruder = await launchIsolated({
    argv: engineArgv(intruderKind, intruderPort, rustBin),
    homes,
    env: engineEnv(intruderKind),
    listenPort: intruderPort,
    allowOpenEgress,
  });
  attachLogDrains(intruder);

  let exit: { code: number | null; signal: string | null } | null = null;
  let report: Awaited<ReturnType<IsolatedProcess["stop"]>> | null = null;
  try {
    exit = await Promise.race([
      intruder.exited,
      Bun.sleep(10_000).then(() => null),
    ]);
  } finally {
    report = await intruder.stop();
  }

  const after = snapshotHomeTree(homes.ocxHome);
  const homeDiff = diffHomeTrees(before, after);
  // Rust acquires ocx-host.lock before TcpListener::bind fails with EADDRINUSE, then unlocks it on drop.
  const allowedAdded = direction === "rust-while-ts-same-port" ? new Set(["ocx-host.lock"]) : new Set<string>();
  const unexpectedHomeDiff = filterAllowedDiff(homeDiff, allowedAdded);
  const health = await httpRequestJson(`http://127.0.0.1:${incumbentPort}/api/config`, {
    headers: { authorization: `Bearer ${adminToken}` },
    timeoutMs: 2_000,
  });
  return {
    direction,
    exitCode: exit?.code ?? null,
    signal: exit?.signal ?? null,
    homeDiff,
    unexpectedHomeDiff,
    homeMutated: hasAnyDiff(unexpectedHomeDiff),
    survivorCount: report?.survivors.length ?? 1,
    incumbentHealthy: health.status === 200,
  };
}

async function runEmergencyRollbackDrill(
  homesParent: string | undefined,
  rustBin: string,
  upstreamBaseUrl: string,
  allowOpenEgress: boolean,
  startupTimeoutMs: number,
  spec: DrillSpec,
): Promise<{
  rollbackElapsedMs: number;
  rollbackRustKillSignal: string | null;
  rollbackUsageLines: number;
  rollbackObservedUsage: UsageSummarySnapshot;
}> {
  const homes = createIsolatedHomes("ocx-switch-rollback", homesParent);
  let rustProc: RunningEngine | null = null;
  let tsProc: RunningEngine | null = null;
  try {
    const port = await allocateLoopbackPort();
    const seeded = seedIsolatedHome(homes, port, upstreamBaseUrl, true);
    const config = seeded.config;
    const adminToken = seeded.adminToken!;
    rustProc = await startEngineOnHome("rust", homes, port, rustBin, allowOpenEgress, startupTimeoutMs);
    await sendLiveTurn(port, "rust turn before emergency rollback");
    await waitForUsageSummary(port, adminToken, 1);

    const rollbackStart = performance.now();
    process.kill(rustProc.proc.pid, "SIGKILL");
    const rustReport = await rustProc.proc.stop();
    rustProc = null;
    if (rustReport.exit.signal !== "SIGKILL") {
      throw new Error(`expected forced Rust rollback exit signal SIGKILL, got ${JSON.stringify(rustReport.exit)}`);
    }
    if (rustReport.survivors.length > 0 || !rustReport.treeGone) {
      throw new Error(`emergency rollback left Rust survivors: ${JSON.stringify(rustReport.survivors)}`);
    }

    tsProc = await startEngineOnHome("ts", homes, port, rustBin, allowOpenEgress, startupTimeoutMs);
    const cfgRes = await httpRequestJson(`http://127.0.0.1:${port}/api/config`, {
      headers: { authorization: `Bearer ${adminToken}` },
      timeoutMs: 3_000,
    });
    if (cfgRes.status !== 200) throw new Error(`TS rollback /api/config returned ${cfgRes.status}`);
    await sendLiveTurn(port, "ts turn after emergency rollback");
    const rollbackObservedUsage = await waitForUsageSummary(port, adminToken, 2);
    const rollbackElapsedMs = Math.round(performance.now() - rollbackStart);
    if (rollbackElapsedMs > spec.rollbackBudgetMs) {
      throw new Error(`emergency rollback took ${rollbackElapsedMs}ms > budget ${spec.rollbackBudgetMs}ms`);
    }

    await stopEngineCleanly(tsProc);
    tsProc = null;
    const finalConfig = JSON.parse(readFileSync(join(homes.ocxHome, "config.json"), "utf8")) as Record<string, unknown>;
    for (const [key, expectedValue] of Object.entries(config)) {
      if (!isDeepStrictEqual(finalConfig[key], expectedValue)) {
        throw new Error(`emergency rollback lost config.json field ${key}`);
      }
    }
    const finalToken = readFileSync(join(homes.ocxHome, "admin-api-token"), "utf8").trim();
    if (finalToken !== adminToken) throw new Error("emergency rollback mutated admin-api-token");
    const usageRows = readUsageJsonl(homes.ocxHome);
    if (usageRows.length < 2) throw new Error(`expected >= 2 usage.jsonl rows after rollback, got ${usageRows.length}`);
    return {
      rollbackElapsedMs,
      rollbackRustKillSignal: rustReport.exit.signal,
      rollbackUsageLines: usageRows.length,
      rollbackObservedUsage,
    };
  } finally {
    if (rustProc) await rustProc.proc.stop().catch(() => undefined);
    if (tsProc) await tsProc.proc.stop().catch(() => undefined);
    removeTemporaryFolder(homes.root);
  }
}

export async function runEngineSwitchDrill(options: SwitchDrillOptions = {}): Promise<SwitchDrillResult> {
  const rustBin = resolveOcxHostBinary(options.rustBin);
  if (!rustBin) throw new Error("ocx-host binary not found; build with cargo build --locked --manifest-path native/Cargo.toml -p ocx-host");

  const allowOpenEgress = options.allowOpenEgress ?? true;
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const spec = loadDrillSpec();
  const port = options.port !== undefined ? assertSafePort(options.port) : await allocateLoopbackPort();
  const homes = createIsolatedHomes("ocx-switch-drill", options.homesParent);

  let upstream: { baseUrl: string; stop: () => void } | null = null;
  let active: RunningEngine | null = null;
  const staleLockFilesAfterStops: string[] = [];
  const refusals: DualEngineRefusalResult[] = [];

  try {
    const altPort = await allocateDistinctPort(port);
    upstream = startSyntheticUpstream();
    const { config: initialConfig } = seedIsolatedHome(homes, port, upstream.baseUrl, false);

    active = await startEngineOnHome("ts", homes, port, rustBin, allowOpenEgress, startupTimeoutMs);
    const tokenPath = join(homes.ocxHome, "admin-api-token");
    if (!existsSync(tokenPath)) throw new Error("TS did not create admin-api-token on startup");
    const adminToken = readFileSync(tokenPath, "utf8").trim();
    if (!/^ocx_admin_[A-Za-z0-9_-]{43}$/.test(adminToken)) {
      throw new Error("TS admin-api-token did not match canonical format");
    }
    const authHeaders = { authorization: `Bearer ${adminToken}` };

    const tsHealth = await httpRequestJson(`http://127.0.0.1:${port}/healthz`, { timeoutMs: 2_000 });
    if (tsHealth.status !== 200) throw new Error(`initial TS /healthz failed: ${tsHealth.status}`);
    const tsCfg = await httpRequestJson(`http://127.0.0.1:${port}/api/config`, { headers: authHeaders, timeoutMs: 2_000 });
    if (tsCfg.status !== 200) throw new Error(`initial TS /api/config failed: ${tsCfg.status}`);
    const leaseWhileTsRunning = join(homes.ocxHome, "home-lease.json");
    if (!existsSync(leaseWhileTsRunning)) throw new Error("home-lease.json missing while TS engine is active");
    const tsDescriptor = JSON.parse(readFileSync(leaseWhileTsRunning, "utf8")) as { engine?: unknown; writerEpoch?: unknown };
    if (tsDescriptor.engine !== "ts" || typeof tsDescriptor.writerEpoch !== "number") {
      throw new Error(`unexpected TS home-lease.json descriptor: ${JSON.stringify(tsDescriptor)}`);
    }

    await sendLiveTurn(port, "ts initial turn");
    await waitForUsageSummary(port, adminToken, 1);

    refusals.push(await runDualEngineRefusal("rust-while-ts-same-port", "rust", homes, port, port, rustBin, allowOpenEgress, adminToken));

    await stopEngineCleanly(active);
    active = null;
    for (const file of spec.tsTransientLockFiles) {
      if (existsSync(join(homes.ocxHome, file))) staleLockFilesAfterStops.push(`after-ts-initial:${file}`);
    }
    const leaseAfterTsInitial = readTsLeaseState(homes.ocxHome);
    if (leaseAfterTsInitial.holder !== null) throw new Error("TS did not clear home_lease holder on clean stop");
    const configAfterTsInitial = JSON.parse(readFileSync(join(homes.ocxHome, "config.json"), "utf8")) as Record<string, unknown>;
    const usageAfterTsInitial = readUsageJsonl(homes.ocxHome);
    if (usageAfterTsInitial.length < 1) throw new Error("TS did not persist usage.jsonl line");

    active = await startEngineOnHome("rust", homes, port, rustBin, allowOpenEgress, startupTimeoutMs);
    const rustHealth = await httpRequestJson(`http://127.0.0.1:${port}/healthz`, { timeoutMs: 2_000 });
    if (rustHealth.status !== 200 || (rustHealth.json as Record<string, unknown> | null)?.engine !== "rust-m1") {
      throw new Error(`Rust /healthz mismatch: status=${rustHealth.status} body=${rustHealth.text}`);
    }
    const rustCfg = await httpRequestJson(`http://127.0.0.1:${port}/api/config`, { headers: authHeaders, timeoutMs: 2_000 });
    if (rustCfg.status !== 200) throw new Error(`Rust /api/config rejected persisted admin-api-token: ${rustCfg.status}`);
    const rustObservedUsage = await waitForUsageSummary(port, adminToken, usageAfterTsInitial.length);

    const { unported: unportedProbes, unknownStatus: unknownProbeStatus, unknownCode: unknownProbeCode } =
      await probeUnportedRoutes(port, adminToken, spec);

    await sendLiveTurn(port, "rust active turn");
    await waitForUsageSummary(port, adminToken, usageAfterTsInitial.length + 1);

    refusals.push(await runDualEngineRefusal("ts-while-rust-same-port", "ts", homes, port, port, rustBin, allowOpenEgress, adminToken));
    refusals.push(await runDualEngineRefusal("rust-while-rust-same-home-diff-port", "rust", homes, port, altPort, rustBin, allowOpenEgress, adminToken));

    await stopEngineCleanly(active);
    active = null;
    const usageAfterRust = readUsageJsonl(homes.ocxHome);
    if (usageAfterRust.length <= usageAfterTsInitial.length) {
      throw new Error(`Rust did not append usage.jsonl row (${usageAfterRust.length} vs ${usageAfterTsInitial.length})`);
    }

    active = await startEngineOnHome("ts", homes, port, rustBin, allowOpenEgress, startupTimeoutMs);
    const tsReturnHealth = await httpRequestJson(`http://127.0.0.1:${port}/healthz`, { timeoutMs: 2_000 });
    if (tsReturnHealth.status !== 200) throw new Error(`return TS /healthz failed: ${tsReturnHealth.status}`);
    const tsReturnCfg = await httpRequestJson(`http://127.0.0.1:${port}/api/config`, { headers: authHeaders, timeoutMs: 2_000 });
    if (tsReturnCfg.status !== 200) throw new Error(`return TS /api/config failed: ${tsReturnCfg.status}`);
    const tsReturnObservedUsage = await waitForUsageSummary(port, adminToken, usageAfterRust.length);

    await sendLiveTurn(port, "ts return turn");
    // Unfiltered /api/usage retains a 60s cache on the same TS instance; provider filter forces a fresh scan.
    await waitForUsageSummary(port, adminToken, usageAfterRust.length + 1, 4_000, "&provider=p1");

    await stopEngineCleanly(active);
    active = null;
    for (const file of spec.tsTransientLockFiles) {
      if (existsSync(join(homes.ocxHome, file))) staleLockFilesAfterStops.push(`after-ts-return:${file}`);
    }
    const leaseAfterTsReturn = readTsLeaseState(homes.ocxHome);
    if (leaseAfterTsReturn.holder !== null) throw new Error("return TS did not clear home_lease holder on clean stop");
    const usageAfterTsReturn = readUsageJsonl(homes.ocxHome);
    if (usageAfterTsReturn.length <= usageAfterRust.length) {
      throw new Error(`return TS did not flush usage.jsonl row (${usageAfterTsReturn.length} vs ${usageAfterRust.length})`);
    }

    const finalConfig = JSON.parse(readFileSync(join(homes.ocxHome, "config.json"), "utf8")) as Record<string, unknown>;
    const finalToken = readFileSync(join(homes.ocxHome, "admin-api-token"), "utf8").trim();
    const seededFieldsPreserved = Object.entries(initialConfig).every(([k, v]) => isDeepStrictEqual(finalConfig[k], v));
    const configPreserved = seededFieldsPreserved && isDeepStrictEqual(finalConfig, configAfterTsInitial);

    const rollback = await runEmergencyRollbackDrill(
      options.homesParent,
      rustBin,
      upstream.baseUrl,
      allowOpenEgress,
      startupTimeoutMs,
      spec,
    );

    return {
      port,
      tsEpochInitial: leaseAfterTsInitial.writerEpoch,
      tsEpochReturn: leaseAfterTsReturn.writerEpoch,
      usageLinesAfterTsInitial: usageAfterTsInitial.length,
      usageLinesAfterRust: usageAfterRust.length,
      usageLinesAfterTsReturn: usageAfterTsReturn.length,
      rustObservedUsage,
      tsReturnObservedUsage,
      unportedProbes,
      unknownProbeStatus,
      unknownProbeCode,
      refusals,
      knownCrossEngineLeaseGap: KNOWN_CROSS_ENGINE_LEASE_GAP,
      staleLockFilesAfterStops,
      configPreserved,
      adminTokenPreserved: finalToken === adminToken,
      rollbackElapsedMs: rollback.rollbackElapsedMs,
      rollbackRustKillSignal: rollback.rollbackRustKillSignal,
      rollbackUsageLines: rollback.rollbackUsageLines,
      rollbackObservedUsage: rollback.rollbackObservedUsage,
    };
  } finally {
    if (active) await active.proc.stop().catch(() => undefined);
    upstream?.stop();
    removeTemporaryFolder(homes.root);
  }
}

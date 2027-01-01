import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { isRandomUuid, type MessageFacts, type RunView } from "../compare/allowlist";
import { viewBytes, viewHeaderMap } from "../compare/body-view";
import { escapePointerPart } from "../compare/json-view";
import type { JsonValue } from "../schema";
import type { DashboardProbe, DashboardRead, EngineKind } from "./types";

import { cases, type M1Case } from "../sim/cases";

export const providerKeys = new Map<string, Set<string>>();
for (const { config, value } of cases.values()) {
  for (const [name, provider] of Object.entries(config.providers)) {
    const targets = providerKeys.get(provider.apiKey) ?? new Set<string>();
    if (Object.hasOwn(value.upstreams, name)) targets.add(name);
    providerKeys.set(provider.apiKey, targets);
  }
}

function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string>; bytes: Buffer }> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false, timeout: 5_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") out[k] = v;
            else if (Array.isArray(v)) out[k] = v.join(", ");
          }
          resolve({ status: res.statusCode ?? 0, headers: out, bytes: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(method + " " + path + " timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function read(baseUrl: string, method: string, path: string, headers: Record<string, string>, auth: boolean): Promise<DashboardRead> {
  const startedAtMs = Date.now();
  const res = await rawRequest(baseUrl, method, path, headers);
  const finishedAtMs = Date.now();
  const rawText = res.bytes.toString("utf8");
  let json: unknown = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = null;
  }
  return { method, path, auth, status: res.status, headers: res.headers, json, rawText, rawBodyBase64: res.bytes.toString("base64"), startedAtMs, finishedAtMs };
}

/** The secret a local verifier reads: TS publishes it in runtime-port.json, Rust in its own file. */
export function readAttestationSecret(ocxHome: string): string | null {
  const runtime = join(ocxHome, "runtime-port.json");
  if (existsSync(runtime)) {
    try {
      const parsed = JSON.parse(readFileSync(runtime, "utf8")) as { attestationSecret?: unknown };
      if (typeof parsed.attestationSecret === "string") return parsed.attestationSecret;
    } catch {
      /* fall through */
    }
  }
  const file = join(ocxHome, "attestation-secret");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

/** createLocalAttestationProof (src/lib/local-management-attestation.ts), recomputed independently. */
export function expectedAttestationProof(secret: string, challenge: string, pid: number, port: number): string {
  return createHmac("sha256", secret).update("opencodex-local-management-v1\n" + challenge + "\n" + pid + "\n" + port).digest("base64url");
}

export async function collectDashboardProbe(
  engine: { baseUrl: string; port: number; adminToken: string; homeDir: string },
  spec: M1Case,
  turnWindow: { startedAtMs: number; finishedAtMs: number } | null = null,
): Promise<DashboardProbe> {
  const auth = { authorization: "Bearer " + engine.adminToken };
  const reads: DashboardRead[] = [];
  const challenges: { value: string; response: DashboardRead }[] = [];
  for (const step of spec.reads) {
    const { method, path, headers } = step.request;
    const supplied = Object.fromEntries(headers ?? []);
    const admin = step.do === "admin";
    const response = await read(engine.baseUrl, method, path, admin ? { ...supplied, ...auth } : supplied, admin);
    if (response.status !== spec.value.expect.client[step.id]!.status) throw new Error("Unexpected status on " + step.id);
    reads.push(response);
    const value = supplied["x-opencodex-attestation-challenge"];
    if (value) challenges.push({ value, response });
  }
  const valid = challenges.find(c => /^[A-Za-z0-9_-]{43}$/.test(c.value));
  const invalid = challenges.find(c => c !== valid);
  if (!valid || !invalid) throw new Error("Dashboard requires both attestation challenges");
  const healthPid = (reads[0]?.json as { pid?: unknown } | null)?.pid;
  const pid = typeof healthPid === "number" ? healthPid : null;
  const secret = readAttestationSecret(join(engine.homeDir, "ocx-home"));
  return {
    enginePort: engine.port,
    adminToken: engine.adminToken,
    pid,
    probedAtMs: Date.now(),
    turnStartedAtMs: turnWindow?.startedAtMs ?? null,
    turnFinishedAtMs: turnWindow?.finishedAtMs ?? null,
    reads,
    attestation: {
      proof: valid.response.headers["x-opencodex-attestation-proof"] ?? null,
      expectedProof: secret && pid !== null ? expectedAttestationProof(secret, valid.value, pid, engine.port) : null,
      invalidChallengeProof: invalid.response.headers["x-opencodex-attestation-proof"] ?? null,
      secretFound: secret !== null,
    },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function pick(v: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = k in v ? v[k] : "<absent>";
  return out;
}

const SUMMARY_KEYS = ["requests", "attemptCount", "measuredRequests", "reportedRequests", "unreportedRequests", "inputTokens", "outputTokens", "totalTokens", "sends", "settledSends", "unresolvedSends"] as const;

/** Start of the UTC day (the harness pins TZ=UTC) `days` back from `now`, or null for `all`. */
export function expectedUsageSince(range: string, now: number): number | null {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const back = range === "today" ? 0 : range === "7d" ? 6 : range === "30d" ? 29 : null;
  return back === null ? null : midnight - back * 86_400_000;
}

/** A window is right if it is the one for the moment the read was sent or answered. */
export function sinceFitsRead(range: string, read: DashboardRead, since: unknown): boolean {
  return since === expectedUsageSince(range, read.startedAtMs) || since === expectedUsageSince(range, read.finishedAtMs);
}

/**
 * The request counts a window starting at `since` may report for the one R10 turn: the turn is
 * in the window, out of it (it ran before a UTC midnight the read came after), or either when
 * the turn itself spanned that midnight.
 */
export function allowedTurnCounts(since: unknown, probe: DashboardProbe): number[] {
  const start = probe.turnStartedAtMs;
  const end = probe.turnFinishedAtMs;
  if (since === null || typeof since !== "number" || start === null || end === null) return [1];
  if (start >= since) return [1];
  if (end < since) return [0];
  return [0, 1];
}

/**
 * `today`'s whole summary as the turn window allows it: the same totals as `all` (which holds
 * exactly the one R10 turn) when the turn is counted, every field zero when midnight put it
 * before this window. Checking only the request count would let wrong tokens or spend pass.
 */
export function todaySummaryFitsTurnWindow(probe: DashboardProbe): boolean {
  const usage = (range: string) => probe.reads.find((x) => x.auth && x.path === "/api/usage?range=" + range)?.json;
  const today = usage("today");
  const all = usage("all");
  if (!isRecord(today) || !isRecord(all)) return false;
  const todaySummary = pick(today.summary, SUMMARY_KEYS);
  const allSummary = pick(all.summary, SUMMARY_KEYS);
  if (!todaySummary || !allSummary) return false;
  const allowed = allowedTurnCounts(today.since, probe);
  const counted = allowed.includes(1) && JSON.stringify(todaySummary) === JSON.stringify(allSummary);
  const excluded = allowed.includes(0) && SUMMARY_KEYS.every((k) => todaySummary[k] === 0);
  return counted || excluded;
}

const UTC_DAY_MS = 86_400_000;

/**
 * Whether midnight UTC fell between the start of the turn and the end of the last read. The turn and a read are then on
 * different days of the usage pages, and two such runs of one engine would differ.
 */
export function crossesMidnight({ turnStartedAtMs, reads }: Pick<DashboardProbe, "turnStartedAtMs" | "reads">): boolean {
  const times = [turnStartedAtMs ?? reads[0]?.startedAtMs ?? 0, ...reads.map((read) => read.finishedAtMs)];
  return Math.floor(Math.min(...times) / UTC_DAY_MS) !== Math.floor(Math.max(...times) / UTC_DAY_MS);
}

/** A usage body lists its days in order and ends with the day of the read. */
function isUsageDay(value: unknown, position: number, days: number, read: DashboardRead): boolean {
  return [read.startedAtMs, read.finishedAtMs].some((time) =>
    value === new Date(time - (days - 1 - position) * UTC_DAY_MS).toISOString().slice(0, 10));
}

/** The body as received. A read that is written by hand has only its text. */
const bodyOf = (read: DashboardRead): Buffer => (read.rawBodyBase64 === undefined ? Buffer.from(read.rawText) : Buffer.from(read.rawBodyBase64, "base64"));

/** What the harness can derive on its own for the clock values of a usage body. */
function messageFacts(read: DashboardRead, probe: DashboardProbe): MessageFacts {
  const facts: MessageFacts = {
    bodyBytes: bodyOf(read).byteLength,
    window: { fromMs: read.startedAtMs, toMs: read.finishedAtMs },
    attestationProof: probe.attestation.expectedProof,
  };
  const body = isRecord(read.json) ? read.json : null;
  if (!body || !read.path.startsWith("/api/usage?")) return facts;
  const { snapshotWindowStart: from, snapshotWindowEnd: to } = body;
  const summary = isRecord(body.summary) ? body.summary : {};
  const days = Array.isArray(body.days) ? body.days.length : 0;
  const range = new URL(read.path, "http://127.0.0.1").searchParams.get("range") ?? "";
  return {
    ...facts,
    window: { fromMs: probe.turnStartedAtMs ?? read.startedAtMs, toMs: read.finishedAtMs },
    usage: {
      isWindowStart: (value) => sinceFitsRead(range, read, value),
      isDay: (value, position) => isUsageDay(value, position, days, read),
      isWindowOrdered: typeof from === "number" && typeof to === "number" && from <= to,
      turnMs: (probe.turnFinishedAtMs ?? 0) - (probe.turnStartedAtMs ?? 0),
      tokensPerSecond: (Number(summary.throughputOutputTokens) * 1_000) / Number(summary.throughputDurationMs),
    },
  };
}

/**
 * Every dashboard answer in full, by its request. A repeated request gets a number: GET /healthz #2 carries the valid
 * attestation challenge and #3 the malformed one.
 */
export function viewDashboardProbe(probe: DashboardProbe, run: RunView, pointer: string): JsonValue {
  const counts = new Map<string, number>();
  return {
    reads: Object.fromEntries(probe.reads.map((read) => {
      const name = read.method + " " + read.path + (read.auth ? " (admin)" : "");
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      const request = count === 1 ? name : name + " #" + count;
      const at = pointer + "/reads/" + escapePointerPart(request);
      const message = messageFacts(read, probe);
      const date = { ...message, window: { fromMs: read.startedAtMs, toMs: read.finishedAtMs } };
      return [request, {
        status: read.status,
        headers: viewHeaderMap(read.headers, { run, pointer: at + "/headers", message: date }),
        body: viewBytes(bodyOf(read), { run, pointer: at + "/body", message }),
      }];
    })),
    attestation: {
      secretFound: probe.attestation.secretFound,
      proofMatchesExpected: probe.attestation.proof !== null && probe.attestation.proof === probe.attestation.expectedProof,
      invalidChallengeProof: probe.attestation.invalidChallengeProof,
    },
  };
}

/** Planted secrets and the admin token echoed anywhere in a dashboard response body. */
export function dashboardSecretLeaks(probe: DashboardProbe): string[] {
  const secrets = [...providerKeys.keys(), probe.adminToken];
  const leaks: string[] = [];
  for (const r of probe.reads) {
    const text = r.rawText.toLowerCase();
    for (const s of secrets) if (text.includes(s.toLowerCase())) leaks.push(r.method + " " + r.path + ": " + s);
  }
  return leaks;
}

/** Contract checks for the management reads specified by the case. */
export function validateDashboard(probe: DashboardProbe | null | undefined, spec: M1Case, engine: EngineKind): string[] {
  const errors: string[] = [];
  if (!probe) return [spec.value.covers.scenario + ": dashboard probe missing"];
  const get = (method: string, path: string, auth: boolean) =>
    probe.reads.find((r) => r.method === method && r.path === path && r.auth === auth);
  const { unauthorized, redactedProvider } = spec.checks.dashboard!;
  const ranges: string[] = [];
  for (const { id, request, do: action } of spec.reads) {
    const { method, path } = request;
    const expected = spec.value.expect.client[id]!.status;
    const r = get(method, path, action === "admin");
    if (expected === 401) {
      if (r?.status !== expected || JSON.stringify(r.json) !== JSON.stringify(unauthorized)) errors.push(path + " without a token: expected 401 and the denial body");
    } else if (expected === 404) {
      if (r?.status !== expected || !isRecord(r.json) || !isRecord(r.json.error) || r.json.error.code !== "not_found") errors.push(path + ": expected JSON 404 not_found");
    } else if (r?.status !== expected) errors.push(path + ": expected HTTP " + expected);
    if (action === "admin" && path.startsWith("/api/usage?range=")) ranges.push(path.slice(path.indexOf("=") + 1));
  }
  for (const range of ranges) {
    const r = get("GET", "/api/usage?range=" + range, true);
    const body = isRecord(r?.json) ? r.json : null;
    const summary = body && isRecord(body.summary) ? body.summary : null;
    // Required per engine: the diff alone would accept two engines that are wrong the same way.
    if (!r || body?.range !== range || !sinceFitsRead(range, r, body.since)) {
      const expected = r ? expectedUsageSince(range, r.startedAtMs) : null;
      errors.push(spec.value.covers.scenario + " /api/usage?range=" + range + ": expected range=" + range + " since=" + expected + ", got range=" + JSON.stringify(body?.range) + " since=" + JSON.stringify(body?.since));
    }
    const allowed = allowedTurnCounts(body?.since, probe);
    if (!allowed.includes(summary?.requests as number)) {
      errors.push(spec.value.covers.scenario + " /api/usage?range=" + range + ": expected the " + spec.value.covers.scenario + " turn counted " + allowed.join(" or ") + " time(s), got " + JSON.stringify(summary?.requests));
    }
    if (typeof body?.generatedAt !== "number") errors.push(spec.value.covers.scenario + " /api/usage?range=" + range + ": generatedAt must be epoch ms, got " + JSON.stringify(body?.generatedAt));
  }
  if (!todaySummaryFitsTurnWindow(probe)) {
    errors.push(spec.value.covers.scenario + " /api/usage?range=today: summary must equal range=all when the turn is counted, or be all zero when it is not");
  }
  for (const path of ["/healthz", "/readyz"]) {
    const body = get("GET", path, false)?.json;
    if (!isRecord(body) || body.port !== probe.enginePort || typeof body.pid !== "number") {
      errors.push(spec.value.covers.scenario + " GET " + path + ": expected this engine's port and a numeric pid, got " + JSON.stringify(isRecord(body) ? { port: body.port, pid: body.pid } : body));
    }
  }
  const ready = get("GET", "/readyz", false)?.json;
  if (!isRecord(ready) || ready.managementUrl !== "http://127.0.0.1:" + probe.enginePort) {
    errors.push(spec.value.covers.scenario + " GET /readyz: managementUrl must name this engine, got " + JSON.stringify(isRecord(ready) ? ready.managementUrl : ready));
  }
  if (!probe.attestation.secretFound) errors.push(spec.value.covers.scenario + ": attestation secret not found under the engine home");
  if (probe.attestation.proof === null || probe.attestation.proof !== probe.attestation.expectedProof) {
    errors.push(spec.value.covers.scenario + ": /healthz attestation proof " + JSON.stringify(probe.attestation.proof) + " does not match the HMAC " + JSON.stringify(probe.attestation.expectedProof));
  }
  if (get("GET", "/healthz", false)?.headers["x-opencodex-attestation-proof"] !== undefined) errors.push(spec.value.covers.scenario + ": /healthz sent a proof without a challenge");
  if (probe.attestation.invalidChallengeProof !== null) errors.push(spec.value.covers.scenario + ": a malformed challenge was answered with a proof");
  const config = get("GET", "/api/config", true)?.json;
  const provider = isRecord(config) && isRecord(config.providers) ? config.providers[redactedProvider] : null;
  if (!isRecord(provider) || provider.hasApiKey !== true || "apiKey" in provider) errors.push(spec.value.covers.scenario + " /api/config: " + redactedProvider + " must report hasApiKey=true without its key");
  // The rule for the fence hides its value, so two TypeScript runs without one would be equal. The comparison itself
  // reports a fence that only Rust leaves out, and known-differences.json has to list that.
  const combos = get("GET", "/api/combos", true)?.json;
  const fence = isRecord(combos) ? combos.writeFence : undefined;
  if (fence === undefined ? engine === "ts" : !isRandomUuid(fence)) {
    errors.push(spec.value.covers.scenario + " /api/combos: writeFence must be a random UUID, got " + JSON.stringify(fence));
  }
  for (const leak of dashboardSecretLeaks(probe)) errors.push(spec.value.covers.scenario + " secret leak: " + leak);
  return errors;
}


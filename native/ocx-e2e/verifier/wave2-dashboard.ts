import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import type { DashboardProbe, DashboardRead } from "./types";

/**
 * Secrets R10 plants; no dashboard response may echo any of them. Both engines refuse a
 * provider baseUrl with userinfo, a query or a fragment at load, so the key is the planted one.
 */
export const R10_SECRET_SENTINELS = ["sk-r10-api-key-secret", "synth-key"] as const;

/**
 * R10: black-box reads of the Tier 1 dashboard surface. Each engine is probed with the same
 * requests; the comparator then diffs the projection below, which keeps the TypeScript
 * contract fields and drops what only one engine can produce (pids, uptimes, ports, the
 * TS-only OpenAI catalog, capability flags and spend-ledger state).
 */

export const R10_MANAGEMENT_PATHS = [
  "/api/system/health",
  "/api/config",
  "/api/providers",
  "/api/models",
  "/api/combos",
  "/api/settings",
  "/api/usage?range=today",
  "/api/usage?range=7d",
  "/api/usage?range=30d",
  "/api/usage?range=all",
] as const;

export const R10_NOT_FOUND_READS: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/readyz/" },
  { method: "GET", path: "/readyz%2F" },
  { method: "GET", path: "/readyz%2f" },
  { method: "POST", path: "/readyz" },
];

/** A fixed, valid 43-character base64url challenge and a malformed one. */
export const R10_VALID_CHALLENGE = "r10ChallengeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
export const R10_INVALID_CHALLENGE = "not-a-challenge";
export const UNAUTHORIZED_BODY = { error: "opencodex admin token required" } as const;

function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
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
          resolve({ status: res.statusCode ?? 0, headers: out, text: Buffer.concat(chunks).toString("utf8") });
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
  let json: unknown = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    json = null;
  }
  return { method, path, auth, status: res.status, headers: res.headers, json, rawText: res.text, startedAtMs, finishedAtMs };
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
  turnWindow: { startedAtMs: number; finishedAtMs: number } | null = null,
): Promise<DashboardProbe> {
  const auth = { authorization: "Bearer " + engine.adminToken };
  const reads: DashboardRead[] = [];
  for (const path of ["/healthz", "/readyz"]) {
    reads.push(await read(engine.baseUrl, "GET", path, {}, false));
  }
  for (const path of R10_MANAGEMENT_PATHS) {
    reads.push(await read(engine.baseUrl, "GET", path, auth, true));
    reads.push(await read(engine.baseUrl, "GET", path, {}, false));
  }
  for (const r of R10_NOT_FOUND_READS) {
    reads.push(await read(engine.baseUrl, r.method, r.path, {}, false));
  }
  const valid = await read(engine.baseUrl, "GET", "/healthz", { "x-opencodex-attestation-challenge": R10_VALID_CHALLENGE }, false);
  const invalid = await read(engine.baseUrl, "GET", "/healthz", { "x-opencodex-attestation-challenge": R10_INVALID_CHALLENGE }, false);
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
      proof: valid.headers["x-opencodex-attestation-proof"] ?? null,
      expectedProof: secret && pid !== null ? expectedAttestationProof(secret, R10_VALID_CHALLENGE, pid, engine.port) : null,
      invalidChallengeProof: invalid.headers["x-opencodex-attestation-proof"] ?? null,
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

const PROVIDER_KEYS = ["adapter", "baseUrl", "allowPrivateNetwork", "upstreamWebsocket", "transientRetryOn5xx", "authMode", "models", "hasApiKey", "hasHeaders", "apiKey"] as const;
const SUMMARY_KEYS = ["requests", "attemptCount", "measuredRequests", "reportedRequests", "unreportedRequests", "inputTokens", "outputTokens", "totalTokens", "sends", "settledSends", "unresolvedSends"] as const;
const CONFIGURED_PROVIDERS = new Set(["p1", "p2", "p3"]);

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

function projectBody(r: DashboardRead, probe: DashboardProbe): unknown {
  const body = r.json;
  const port = probe.enginePort;
  if (r.status === 401 || r.status === 404) return body;
  const p = r.path.split("?")[0];
  if (!isRecord(body) && !Array.isArray(body)) return { nonJson: true };
  switch (p) {
    case "/healthz":
    case "/api/system/health":
    case "/readyz": {
      const b = body as Record<string, unknown>;
      return {
        status: b.status,
        service: b.service,
        versionIsString: typeof b.version === "string",
        uptimeIsNumber: typeof b.uptime === "number",
        pidIsNumber: typeof b.pid === "number",
        ...(p === "/api/system/health" ? {} : { portMatches: b.port === port }),
        ...(p === "/readyz"
          ? {
              protocol: b.protocol,
              minimumClientProtocol: b.minimumClientProtocol,
              managementUrlMatches: b.managementUrl === "http://127.0.0.1:" + port,
              featuresIsArray: Array.isArray(b.features),
            }
          : {}),
      };
    }
    case "/api/config": {
      const b = body as Record<string, unknown>;
      const providers = isRecord(b.providers) ? b.providers : {};
      return {
        portMatches: b.port === port,
        hostname: b.hostname,
        defaultProvider: b.defaultProvider,
        hasCombosKey: "combos" in b,
        providers: Object.fromEntries(Object.keys(providers).sort().map((k) => [k, pick(providers[k], PROVIDER_KEYS)])),
      };
    }
    case "/api/providers":
      return Array.isArray(body)
        ? body.map((row) => pick(row, ["name", ...PROVIDER_KEYS, "disabled"]))
        : { notArray: true };
    case "/api/models":
      return Array.isArray(body)
        ? body
            .filter((row) => isRecord(row) && typeof row.provider === "string" && CONFIGURED_PROVIDERS.has(row.provider))
            .map((row) => pick(row, ["id", "provider", "namespaced", "displayName", "displayNameSource", "disabled"]))
        : { notArray: true };
    case "/api/combos": {
      const combos = isRecord(body) && Array.isArray(body.combos) ? body.combos : null;
      return combos
        ? combos.map((c) => ({
            ...pick(c, ["id", "model", "strategy"]),
            targets: isRecord(c) && Array.isArray(c.targets) ? c.targets.map((t) => pick(t, ["provider", "model"])) : null,
          }))
        : { notList: true };
    }
    case "/api/settings": {
      const b = body as Record<string, unknown>;
      return { timeZone: b.timeZone, portMatches: b.port === port, hostname: b.hostname };
    }
    case "/api/usage": {
      const b = body as Record<string, unknown>;
      const range = typeof b.range === "string" ? b.range : "";
      const summary = pick(b.summary, SUMMARY_KEYS);
      return {
        range: b.range,
        surface: b.surface,
        sinceMatchesUtcWindow: sinceFitsRead(range, r, b.since),
        generatedAtIsNumber: typeof b.generatedAt === "number",
        // `today` alone can lose the turn to a UTC midnight, at a different moment for each
        // engine, so its count is checked per engine; 7d, 30d and all always hold the turn.
        summary: range === "today" ? { fitsTurnWindow: todaySummaryFitsTurnWindow(probe) } : summary,
      };
    }
    default:
      return { unprojected: true };
  }
}

/** The compared view of one engine's probe. */
export function normalizeDashboardProbe(probe: DashboardProbe | null | undefined): unknown {
  if (!probe) return null;
  return {
    reads: probe.reads.map((r) => ({
      request: r.method + " " + r.path + (r.auth ? " (admin)" : ""),
      status: r.status,
      mediaType: (r.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase(),
      body: projectBody(r, probe),
    })),
    attestation: {
      secretFound: probe.attestation.secretFound,
      proofMatchesExpected: probe.attestation.proof !== null && probe.attestation.proof === probe.attestation.expectedProof,
      invalidChallengeProof: probe.attestation.invalidChallengeProof,
    },
    secretLeaks: dashboardSecretLeaks(probe),
  };
}

/** Planted secrets and the admin token echoed anywhere in a dashboard response body. */
export function dashboardSecretLeaks(probe: DashboardProbe): string[] {
  const secrets = [...R10_SECRET_SENTINELS, probe.adminToken];
  const leaks: string[] = [];
  for (const r of probe.reads) {
    const text = r.rawText.toLowerCase();
    for (const s of secrets) if (text.includes(s.toLowerCase())) leaks.push(r.method + " " + r.path + ": " + s);
  }
  return leaks;
}

/** R10 invariants a single engine must satisfy on its own. */
export function validateR10Invariants(probe: DashboardProbe | null | undefined): string[] {
  const errors: string[] = [];
  if (!probe) return ["R10: dashboard probe missing"];
  const get = (method: string, path: string, auth: boolean) =>
    probe.reads.find((r) => r.method === method && r.path === path && r.auth === auth);
  for (const path of ["/healthz", "/readyz"]) {
    const r = get("GET", path, false);
    if (r?.status !== 200) errors.push("R10 GET " + path + ": expected 200 without a token, got " + r?.status);
  }
  for (const path of R10_MANAGEMENT_PATHS) {
    const ok = get("GET", path, true);
    if (ok?.status !== 200) errors.push("R10 GET " + path + " (admin): expected 200, got " + ok?.status);
    const denied = get("GET", path, false);
    if (denied?.status !== 401 || JSON.stringify(denied.json) !== JSON.stringify(UNAUTHORIZED_BODY)) {
      errors.push("R10 GET " + path + " without a token: expected 401 " + JSON.stringify(UNAUTHORIZED_BODY) + ", got " + denied?.status + " " + denied?.rawText.slice(0, 160));
    }
  }
  for (const nf of R10_NOT_FOUND_READS) {
    const r = get(nf.method, nf.path, false);
    const code = isRecord(r?.json) && isRecord(r.json.error) ? r.json.error.code : undefined;
    if (r?.status !== 404 || code !== "not_found") errors.push("R10 " + nf.method + " " + nf.path + ": expected JSON 404 not_found, got " + r?.status);
  }
  for (const range of ["today", "7d", "30d", "all"]) {
    const r = get("GET", "/api/usage?range=" + range, true);
    const body = isRecord(r?.json) ? r.json : null;
    const summary = body && isRecord(body.summary) ? body.summary : null;
    // Required per engine: the diff alone would accept two engines that are wrong the same way.
    if (!r || body?.range !== range || !sinceFitsRead(range, r, body.since)) {
      const expected = r ? expectedUsageSince(range, r.startedAtMs) : null;
      errors.push("R10 /api/usage?range=" + range + ": expected range=" + range + " since=" + expected + ", got range=" + JSON.stringify(body?.range) + " since=" + JSON.stringify(body?.since));
    }
    const allowed = allowedTurnCounts(body?.since, probe);
    if (!allowed.includes(summary?.requests as number)) {
      errors.push("R10 /api/usage?range=" + range + ": expected the R10 turn counted " + allowed.join(" or ") + " time(s), got " + JSON.stringify(summary?.requests));
    }
    if (typeof body?.generatedAt !== "number") errors.push("R10 /api/usage?range=" + range + ": generatedAt must be epoch ms, got " + JSON.stringify(body?.generatedAt));
  }
  if (!todaySummaryFitsTurnWindow(probe)) {
    errors.push("R10 /api/usage?range=today: summary must equal range=all when the turn is counted, or be all zero when it is not");
  }
  for (const path of ["/healthz", "/readyz"]) {
    const body = get("GET", path, false)?.json;
    if (!isRecord(body) || body.port !== probe.enginePort || typeof body.pid !== "number") {
      errors.push("R10 GET " + path + ": expected this engine's port and a numeric pid, got " + JSON.stringify(isRecord(body) ? { port: body.port, pid: body.pid } : body));
    }
  }
  const ready = get("GET", "/readyz", false)?.json;
  if (!isRecord(ready) || ready.managementUrl !== "http://127.0.0.1:" + probe.enginePort) {
    errors.push("R10 GET /readyz: managementUrl must name this engine, got " + JSON.stringify(isRecord(ready) ? ready.managementUrl : ready));
  }
  if (!probe.attestation.secretFound) errors.push("R10: attestation secret not found under the engine home");
  if (probe.attestation.proof === null || probe.attestation.proof !== probe.attestation.expectedProof) {
    errors.push("R10: /healthz attestation proof " + JSON.stringify(probe.attestation.proof) + " does not match the HMAC " + JSON.stringify(probe.attestation.expectedProof));
  }
  if (probe.attestation.invalidChallengeProof !== null) errors.push("R10: a malformed challenge was answered with a proof");
  const config = get("GET", "/api/config", true)?.json;
  const p3 = isRecord(config) && isRecord(config.providers) ? config.providers.p3 : null;
  if (!isRecord(p3) || p3.hasApiKey !== true || "apiKey" in p3) errors.push("R10 /api/config: p3 must report hasApiKey=true without its key");
  for (const leak of dashboardSecretLeaks(probe)) errors.push("R10 secret leak: " + leak);
  return errors;
}


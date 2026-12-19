import assert from "node:assert/strict";
import { normalizeTraceForDiff } from "./comparator";
import { parseSseText } from "./sse-spec-parser";
import type { DashboardProbe, DashboardRead, ScenarioTrace, TurnTrace } from "./types";
import { preOutputFailureClass } from "./wave2-cooldown";
import {
  expectedAttestationProof,
  expectedUsageSince,
  normalizeDashboardProbe,
  R10_MANAGEMENT_PATHS,
  R10_NOT_FOUND_READS,
  R10_VALID_CHALLENGE,
  UNAUTHORIZED_BODY,
  validateR10Invariants,
} from "./wave2-dashboard";

function turn(overrides: Partial<TurnTrace>): TurnTrace {
  return {
    turnIndex: 2,
    model: "combo/cd",
    status: 200,
    contentType: "text/event-stream",
    headers: {},
    sse: null,
    jsonBody: null,
    rawBodyText: "",
    firstDeltaBeforeRelease: null,
    abortedByClient: false,
    clientAbortedAtMs: null,
    abortPropagationMs: null,
    networkError: null,
    elapsedMs: 1,
    ...overrides,
  };
}

function assertR09Projection(): void {
  const failedSse = parseSseText(
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n',
  );
  const rustShape = turn({ sse: failedSse });
  const tsShape = turn({
    status: 503,
    contentType: "application/json",
    jsonBody: { error: { message: "Provider error 503: ...", type: "server_error", code: "server_is_overloaded" } },
  });
  const want = { failedBeforeOutput: true, code: "server_is_overloaded" };
  assert.deepEqual(preOutputFailureClass(rustShape), want);
  assert.deepEqual(preOutputFailureClass(tsShape), want);
  // A stream that produced text first, a different code, and a success are different classes.
  const withText = parseSseText(
    'data: {"type":"response.output_text.delta","delta":"x"}\n\n' +
      'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n',
  );
  assert.equal(preOutputFailureClass(turn({ sse: withText }))?.failedBeforeOutput, false);
  assert.equal(preOutputFailureClass(turn({ status: 200, jsonBody: { ok: true } })), null);
  assert.notDeepEqual(
    preOutputFailureClass(turn({ status: 503, jsonBody: { error: { code: "rate_limit_exceeded" } } })),
    want,
  );

  // The projection applies to R09 turn[2] only: the same turn elsewhere is compared in full.
  const trace = (scenario: "R09" | "R08"): ScenarioTrace => ({
    engine: "ts",
    scenario,
    turns: [turn({ turnIndex: 0 }), turn({ turnIndex: 1 }), tsShape],
    upstream: { scenario, activeResponses: 0, dispatches: [], dispatchesByTarget: { p1: 0, p2: 0 }, gates: { r01_completion: { waiting: false, released: false } } },
    management: { activeTurnCount: 0, isDraining: false, logsTotal: 0, logs: [], usageTotals: null },
  });
  const r09 = normalizeTraceForDiff(trace("R09")).turns[2] as Record<string, unknown>;
  assert.deepEqual(Object.keys(r09).sort(), ["model", "preOutputFailure", "turnIndex"]);
  const r08 = normalizeTraceForDiff(trace("R08")).turns[2] as Record<string, unknown>;
  assert.ok("jsonBody" in r08 && !("preOutputFailure" in r08), "only R09 turn[2] is projected");
}

function goodProbe(): DashboardProbe {
  const port = 4242;
  const now = Date.UTC(2026, 11, 19, 12);
  const reads: DashboardRead[] = [];
  const add = (method: string, path: string, auth: boolean, status: number, json: unknown) =>
    reads.push({ method, path, auth, status, headers: { "content-type": "application/json" }, json, rawText: JSON.stringify(json) });
  add("GET", "/healthz", false, 200, { status: "ok", service: "opencodex", version: "x", uptime: 1, pid: 7, port });
  add("GET", "/readyz", false, 200, { status: "ready", service: "opencodex", pid: 7, port, protocol: 1, minimumClientProtocol: 1, managementUrl: "http://127.0.0.1:" + port, features: [] });
  for (const path of R10_MANAGEMENT_PATHS) {
    const range = path.includes("range=") ? path.split("range=")[1]! : null;
    const json = path === "/api/config"
      ? { port, providers: { p3: { hasApiKey: true, hasHeaders: false } } }
      : range
        ? { range, surface: "all", since: expectedUsageSince(range, now), generatedAt: now, summary: { requests: 1 } }
        : {};
    add("GET", path, true, 200, json);
    add("GET", path, false, 401, UNAUTHORIZED_BODY);
  }
  for (const nf of R10_NOT_FOUND_READS) {
    add(nf.method, nf.path, false, 404, { error: { message: "Unknown endpoint: " + nf.method + " " + nf.path, type: "not_found", code: "not_found" } });
  }
  const secret = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
  const proof = expectedAttestationProof(secret, R10_VALID_CHALLENGE, 7, port);
  return {
    enginePort: port,
    adminToken: "synth-e2e-admin-token-m1v1",
    pid: 7,
    probedAtMs: now,
    reads,
    attestation: { proof, expectedProof: proof, invalidChallengeProof: null, secretFound: true },
  };
}

function assertR10Invariants(): void {
  // The verifier's HMAC must equal the TypeScript authority's vector (attestation.rs test).
  const bytes = (start: number) => Buffer.from(Array.from({ length: 32 }, (_, i) => start + i)).toString("base64url");
  assert.equal(expectedAttestationProof(bytes(0), bytes(32), 4242, 10100), "X-S6x4Re6O-d_DYYhw3rLDsAElRbb_9K_CJhIRc9WWY");
  assert.equal(expectedUsageSince("today", Date.UTC(2026, 11, 19, 23, 59)), Date.UTC(2026, 11, 19));
  assert.equal(expectedUsageSince("7d", Date.UTC(2026, 11, 19, 1)), Date.UTC(2026, 11, 13));
  assert.equal(expectedUsageSince("30d", Date.UTC(2026, 11, 19, 1)), Date.UTC(2026, 10, 20));
  assert.equal(expectedUsageSince("all", Date.UTC(2026, 11, 19, 1)), null);

  assert.deepEqual(validateR10Invariants(goodProbe()), []);
  const broken: Array<[string, (p: DashboardProbe) => void, string]> = [
    ["a planted key in a response", (p) => { p.reads[2]!.rawText += "sk-r10-api-key-secret"; }, "secret leak"],
    ["the admin token in a response", (p) => { p.reads[2]!.rawText += p.adminToken; }, "secret leak"],
    ["a different 401 body", (p) => { p.reads[3]!.json = { error: { type: "unauthorized" } }; }, "without a token"],
    ["a 200 without a token", (p) => { p.reads[3]!.status = 200; }, "without a token"],
    ["a forged proof", (p) => { p.attestation.proof = "x"; }, "attestation proof"],
    ["no proof", (p) => { p.attestation.proof = null; }, "attestation proof"],
    ["a proof for a malformed challenge", (p) => { p.attestation.invalidChallengeProof = "x"; }, "malformed challenge"],
    ["an HTML 404", (p) => { p.reads.at(-1)!.json = null; }, "JSON 404"],
    ["a usage range missing the turn", (p) => {
      const r = p.reads.find((x) => x.path === "/api/usage?range=7d" && x.auth)!;
      r.json = { summary: { requests: 0 } };
    }, "range=7d"],
    ["a usage window starting at the wrong day", (p) => {
      const r = p.reads.find((x) => x.path === "/api/usage?range=30d" && x.auth)!;
      (r.json as { since: number }).since -= 86_400_000;
    }, "since="],
    ["an ISO generatedAt", (p) => {
      const r = p.reads.find((x) => x.path === "/api/usage?range=all" && x.auth)!;
      (r.json as { generatedAt: unknown }).generatedAt = "2026-12-19T12:00:00.000Z";
    }, "generatedAt must be epoch ms"],
    ["a /healthz for another port", (p) => { (p.reads[0]!.json as { port: number }).port = 1; }, "GET /healthz: expected this engine's port"],
    ["a /readyz management URL for another host", (p) => {
      (p.reads[1]!.json as { managementUrl: string }).managementUrl = "http://localhost:4242";
    }, "managementUrl must name this engine"],
    ["an exposed apiKey field", (p) => {
      const r = p.reads.find((x) => x.path === "/api/config" && x.auth)!;
      r.json = { providers: { p3: { hasApiKey: true, apiKey: "<redacted>" } } };
    }, "p3 must report"],
  ];
  for (const [label, mutate, expected] of broken) {
    const probe = goodProbe();
    mutate(probe);
    assert.ok(validateR10Invariants(probe).some((e) => e.includes(expected)), "R10 must reject " + label);
  }
  // The normalized view keeps the unauthorized body and the usage window verdict.
  const normalized = normalizeDashboardProbe(goodProbe()) as { reads: Array<{ request: string; body: unknown }> };
  assert.deepEqual(normalized.reads.find((r) => r.request === "GET /api/config")?.body, UNAUTHORIZED_BODY);
  const today = normalized.reads.find((r) => r.request === "GET /api/usage?range=today (admin)")?.body as { sinceMatchesUtcWindow?: boolean };
  assert.equal(today.sinceMatchesUtcWindow, true);
}

export function assertWave2Checks(): void {
  assertR09Projection();
  assertR10Invariants();
  console.log("[PASS] R09 final-target failure projection and R10 dashboard invariants (leaks, 401 body, attestation HMAC, JSON 404, UTC usage windows)");
}


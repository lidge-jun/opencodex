import assert from "node:assert/strict";
import { RunView } from "../compare/allowlist";
import { scenario } from "../sim/cases";
import { compareTraces, validateScenarioInvariants } from "./comparator";
import { recordedRequest } from "./negative-controls";
import { parseSseText } from "./sse-spec-parser";
import type { DashboardProbe, DashboardRead, ScenarioTrace, TurnTrace } from "./types";
import { preOutputFailureClass, retryMessage, retryAfterFacts } from "./wave2-cooldown";
import {
  allowedTurnCounts,
  crossesMidnight,
  expectedAttestationProof,
  expectedUsageSince,
  validateDashboard,
  viewDashboardProbe,
} from "./wave2-dashboard";

const R10_MANAGEMENT_PATHS = [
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

const R10_NOT_FOUND_READS: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/readyz/" },
  { method: "GET", path: "/readyz%2F" },
  { method: "GET", path: "/readyz%2f" },
  { method: "POST", path: "/readyz" },
];

/** A fixed, valid 43-character base64url challenge and a malformed one. */
const R10_VALID_CHALLENGE = "r10ChallengeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const UNAUTHORIZED_BODY = { error: "opencodex admin token required" } as const;


const validateR10Invariants = (probe: DashboardProbe, engine: "ts" | "rust" = "ts") => validateDashboard(probe, scenario("R10"), engine);
const r09ComboUnavailableMessage = (seconds: number) => retryMessage(seconds, scenario("R09").checks.turns[3]!.retry!);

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

function assertR09Checks(): void {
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
  // A second terminal after the failure is not the failure class, whatever the first tuple says.
  const extraTerminal = parseSseText(
    'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n' +
      'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  );
  assert.equal(extraTerminal.terminalCount, 2);
  assert.equal(preOutputFailureClass(turn({ sse: extraTerminal })), null);

  // The refusal advice follows each engine's own Retry-After: ~58s and ~1m are both valid, a
  // suffix that disagrees with the header is not.
  assert.ok(r09ComboUnavailableMessage(58).endsWith("(retry in ~58s)"));
  assert.ok(r09ComboUnavailableMessage(60).endsWith("(retry in ~1m)"));
  const refusal = (seconds: number, message = r09ComboUnavailableMessage(seconds)) =>
    turn({
      turnIndex: 3,
      status: 503,
      headers: { "retry-after": String(seconds), "x-opencodex-request-id": "r09-refusal" },
      jsonBody: { error: { message, type: "server_error", code: "combo_unavailable",
        combo: { cause: "transient", targets: 2, attempted: 0, causes: { transient: 2 } } } },
    });
  const r09Errors = (t4: TurnTrace) => validateScenarioInvariants({
    engine: "rust",
    scenario: "R09",
    turns: [turn({ turnIndex: 0 }), turn({ turnIndex: 1 }), turn({ sse: parseSseText(
      'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n') }), t4],
    upstream: { scenario: "R09", activeResponses: 0, receivedRequests: 1, otherRequests: [], dispatches: [], dispatchesByTarget: { p1: 0, p2: 0 }, gates: { r01_completion: { waiting: false, released: false } } },
    management: { activeTurnCount: 0, isDraining: false, logsTotal: 4, logs: Array.from({ length: 4 }, () => ({ requestId: "r09-refusal", status: 503, attemptCount: 0, spendSends: null } as ScenarioTrace["management"]["logs"][number])), usageTotals: null },
  }).filter((e) => e.startsWith("R09 turn[3]"));
  assert.deepEqual(r09Errors(refusal(58)), []);
  assert.deepEqual(r09Errors(refusal(60)), []);
  assert.ok(r09Errors(refusal(58, r09ComboUnavailableMessage(60))).some((e) => e.includes("does not match Retry-After")));

  const refusalTrace = (t4: TurnTrace, elapsedMs: number): ScenarioTrace => ({
    ...r09Trace("ts", tsShape),
    turns: [turn({ turnIndex: 0, elapsedMs }), turn({ turnIndex: 1 }), tsShape, t4],
  });
  // The advice may be left out only as far as the run can explain it: 2.5 s of turns leave at least 56 s.
  const explained = (seconds: number, elapsedMs: number) => retryAfterFacts(refusalTrace(refusal(seconds), elapsedMs));
  assert.deepEqual(explained(60, 10), { header: "60", message: r09ComboUnavailableMessage(60) });
  assert.equal(explained(56, 2_500)?.header, "56");
  assert.equal(explained(55, 2_500), null);
  assert.equal(explained(61, 10), null);

  // How the final failure reaches the client is compared: status, headers and body all count.
  const presentation = compareTraces(r09Trace("ts", tsShape), r09Trace("rust", rustShape)).differences.map((difference) => difference.pointer);
  assert.ok(presentation.includes("/client/t3/status"), presentation.join(", "));
  assert.ok(presentation.some((pointer) => /^\/client\/t3\/(?:body|events)/.test(pointer)), presentation.join(", "));
}

function r09Trace(engine: "ts" | "rust", finalFailure: TurnTrace): ScenarioTrace {
  return {
    engine,
    scenario: "R09",
    turns: [turn({ turnIndex: 0 }), turn({ turnIndex: 1 }), finalFailure],
    upstream: {
      scenario: "R09",
      activeResponses: 0, receivedRequests: 1, otherRequests: [],
      dispatches: [{ seq: 1, target: "p1", scenario: "R09", method: "POST", path: "/p1/v1/responses", ...recordedRequest({}), startedAtMs: 1, aborted: false, abortedAtMs: null, completed: true, statusSent: 200 }],
      dispatchesByTarget: { p1: 1, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: { activeTurnCount: 0, isDraining: false, logsTotal: 0, logs: [], usageTotals: null },
  };
}

/** The usage summary of the one R10 turn, and of a window that does not hold it. */
const TURN_SUMMARY = {
  requests: 1, attemptCount: 1, measuredRequests: 1, reportedRequests: 1, unreportedRequests: 0,
  inputTokens: 4, outputTokens: 3, totalTokens: 7, sends: 1, settledSends: 1, unresolvedSends: 0,
};
const EMPTY_SUMMARY = Object.fromEntries(Object.keys(TURN_SUMMARY).map((k) => [k, 0]));
const FENCES = ["86eb5eb9-0c1d-4e2f-8a3b-4c5d6e7f8091", "f5dede37-1a2b-4c3d-9e4f-5a6b7c8d9e0f"] as const;

function goodProbe(): DashboardProbe {
  const port = 4242;
  const now = Date.UTC(2026, 11, 19, 12);
  const reads: DashboardRead[] = [];
  const add = (method: string, path: string, auth: boolean, status: number, json: unknown) =>
    reads.push({ method, path, auth, status, headers: { "content-type": "application/json" }, json, rawText: JSON.stringify(json), startedAtMs: now, finishedAtMs: now });
  add("GET", "/healthz", false, 200, { status: "ok", service: "opencodex", version: "x", uptime: 1, pid: 7, port });
  add("GET", "/readyz", false, 200, { status: "ready", service: "opencodex", pid: 7, port, protocol: 1, minimumClientProtocol: 1, managementUrl: "http://127.0.0.1:" + port, features: [] });
  for (const path of R10_MANAGEMENT_PATHS) {
    const range = path.includes("range=") ? path.split("range=")[1]! : null;
    const json = path === "/api/config"
      ? { port, providers: { p3: { hasApiKey: true, hasHeaders: false } } }
      : path === "/api/combos"
        ? { writeFence: FENCES[0], combos: [] }
        : range
          ? { range, surface: "all", since: expectedUsageSince(range, now), generatedAt: now, summary: { ...TURN_SUMMARY } }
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
    turnStartedAtMs: now - 1_000,
    turnFinishedAtMs: now - 900,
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
    ["a proof without a challenge", (p) => { p.reads[0]!.headers["x-opencodex-attestation-proof"] = p.attestation.expectedProof!; }, "proof without a challenge"],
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
  // UTC midnight between the turn and a read, or inside one read, is a valid run: each read's
  // window may follow its send or its answer, and `today` then no longer holds the turn.
  const midnight = Date.UTC(2026, 11, 20);
  const crossing = goodProbe();
  crossing.turnStartedAtMs = midnight - 2_000;
  crossing.turnFinishedAtMs = midnight - 1_900;
  for (const r of crossing.reads) {
    r.startedAtMs = midnight - 100;
    r.finishedAtMs = midnight + 100;
    if (r.auth && r.path.startsWith("/api/usage?range=")) {
      const range = r.path.split("range=")[1]!;
      (r.json as { since: number | null }).since = expectedUsageSince(range, r.finishedAtMs);
      if (range === "today") (r.json as { summary: unknown }).summary = { ...EMPTY_SUMMARY };
    }
  }
  assert.deepEqual(validateR10Invariants(crossing), []);
  // It is still repeated, because it cannot be compared with a run on one day.
  assert.deepEqual([crossesMidnight(crossing), crossesMidnight(goodProbe())], [true, false]);
  // Only the request count right is not enough: tokens must follow the same verdict.
  const wrongTokens = goodProbe();
  const sameDay = wrongTokens.reads.find((x) => x.path === "/api/usage?range=today" && x.auth)!;
  (sameDay.json as { summary: { inputTokens: number } }).summary.inputTokens = 99;
  assert.ok(validateR10Invariants(wrongTokens).some((e) => e.includes("range=today: summary must equal range=all")));
  const leftoverTokens = structuredClone(crossing);
  const crossedToday = leftoverTokens.reads.find((x) => x.path === "/api/usage?range=today" && x.auth)!;
  (crossedToday.json as { summary: { totalTokens: number } }).summary.totalTokens = 7;
  assert.ok(validateR10Invariants(leftoverTokens).some((e) => e.includes("range=today: summary must equal range=all")));
  assert.deepEqual(allowedTurnCounts(midnight, crossing), [0]);
  const stillCounted = structuredClone(crossing);
  const todayRead = stillCounted.reads.find((x) => x.path === "/api/usage?range=today" && x.auth)!;
  (todayRead.json as { summary: { requests: number } }).summary.requests = 1;
  assert.ok(validateR10Invariants(stillCounted).some((e) => e.includes("range=today: expected the R10 turn counted 0")));
  const straddling = structuredClone(crossing);
  straddling.turnFinishedAtMs = midnight + 50;
  assert.deepEqual(allowedTurnCounts(midnight, straddling), [0, 1]);
  // A window for neither end of the read is still wrong.
  const stale = structuredClone(crossing);
  const week = stale.reads.find((x) => x.path === "/api/usage?range=7d" && x.auth)!;
  (week.json as { since: number | null }).since = expectedUsageSince("7d", midnight - 2 * 86_400_000);
  assert.ok(validateR10Invariants(stale).some((e) => e.includes("range=7d: expected range=7d since=")));

  // The compared view holds every body in full, except values that the run itself explains.
  type View = { reads: Record<string, { body: { value: Record<string, unknown> } }> };
  const bodyOf = (probe: DashboardProbe, request: string) =>
    (viewDashboardProbe(probe, new RunView("R10", { pid: probe.pid, enginePort: probe.enginePort }), "/dashboard") as unknown as View).reads[request]!.body.value;
  const change = (path: string, edit: (body: Record<string, unknown>) => void): DashboardProbe => {
    const probe = goodProbe();
    const read = probe.reads.find((candidate) => candidate.path === path && (candidate.auth || !path.startsWith("/api/")))!;
    edit(read.json as Record<string, unknown>);
    read.rawText = JSON.stringify(read.json);
    return probe;
  };
  assert.deepEqual(bodyOf(goodProbe(), "GET /api/config"), UNAUTHORIZED_BODY);
  assert.deepEqual(bodyOf(goodProbe(), "GET /healthz"), {
    status: "ok", service: "opencodex", version: "x", uptime: "<<run:N6-uptime>>", pid: "<<run:N6-pid>>", port: "<<run:N1-engine-port>>",
  });
  assert.equal(bodyOf(change("/healthz", (body) => { body.pid = 8; }), "GET /healthz").pid, 8, "another pid is not this engine's");
  assert.equal(bodyOf(change("/healthz", (body) => { body.onlyHere = true; }), "GET /healthz").onlyHere, true, "a field of one engine is kept");
  const usagePath = "/api/usage?range=today";
  assert.equal(bodyOf(goodProbe(), "GET " + usagePath + " (admin)").since, "<<run:N4-usage-window>>");
  assert.equal(bodyOf(change(usagePath, (body) => { body.since = 1; }), "GET " + usagePath + " (admin)").since, 1);

  // Two valid fences are equal in the comparison. A missing or invalid one is never replaced, whichever engine sent it.
  const withFence = (fence: unknown) => change("/api/combos", (body) => { if (fence === undefined) delete body.writeFence; else body.writeFence = fence; });
  const fenceError = "/api/combos: writeFence must be a random UUID";
  const r10Trace = (engine: "ts" | "rust", fence: unknown): ScenarioTrace => ({ ...r09Trace(engine, turn({})), scenario: "R10", dashboard: withFence(fence) });
  const compared = (first: unknown, engine: "ts" | "rust", second: unknown) => compareTraces(r10Trace("ts", first), r10Trace(engine, second));
  const fencePlace = "/dashboard/reads/GET ~1api~1combos (admin)/body/writeFence";
  const fenceDifferences = (first: unknown, engine: "ts" | "rust", second: unknown) =>
    compared(first, engine, second).differences.filter(({ pointer }) => pointer === fencePlace);
  const fenceProblems = (first: unknown, engine: "ts" | "rust", second: unknown) =>
    compared(first, engine, second).problems.filter((problem) => problem.includes(fenceError)).length;
  assert.equal(bodyOf(withFence(FENCES[1]), "GET /api/combos (admin)").writeFence, "<<run:N3-combo-write-fence:0>>");
  for (const engine of ["ts", "rust"] as const) {
    assert.deepEqual(validateR10Invariants(withFence(FENCES[1]), engine), []);
    assert.deepEqual(fenceDifferences(FENCES[0], engine, FENCES[1]), []);
    assert.equal(fenceProblems(FENCES[0], engine, FENCES[1]), 0);
    for (const invalid of ["", "generated-1", FENCES[1].replaceAll("-", ""), FENCES[1].toUpperCase(), FENCES[1] + " ", "00000000-0000-0000-0000-000000000000", 1, null]) {
      const label = engine + " with the fence " + JSON.stringify(invalid);
      assert.equal(bodyOf(withFence(invalid), "GET /api/combos (admin)").writeFence, invalid, label);
      assert.ok(validateR10Invariants(withFence(invalid), engine).some((error) => error.includes(fenceError)), label);
      // Only the second run has it, only the first one has it, and both have the same one, which is no difference.
      assert.deepEqual([fenceDifferences(FENCES[0], engine, invalid).length, fenceProblems(FENCES[0], engine, invalid)], [1, 1], label);
      assert.deepEqual([fenceDifferences(invalid, engine, FENCES[1]).length, fenceProblems(invalid, engine, FENCES[1])], [1, 1], label + " after an invalid one of ts");
      assert.deepEqual([fenceDifferences(invalid, engine, invalid).length, fenceProblems(invalid, engine, invalid)], [0, 2], label + " after the same one of ts");
    }
    // A fence that only one run has is a difference. One that TypeScript leaves out is also a problem of its own.
    assert.deepEqual(fenceDifferences(FENCES[0], engine, undefined).map(({ rust }) => rust.type), ["absent"], engine + " without a fence");
    assert.deepEqual(fenceDifferences(undefined, engine, FENCES[1]).map(({ ts }) => ts.type), ["absent"], "ts without a fence, then " + engine);
    assert.equal(fenceProblems(undefined, engine, FENCES[1]), 1, "ts without a fence, then " + engine);
    assert.equal(fenceProblems(undefined, engine, undefined), engine === "ts" ? 2 : 1, "ts and " + engine + " without a fence");
  }
  assert.ok(validateR10Invariants(withFence(undefined), "ts").some((error) => error.includes(fenceError)));
}

export function assertWave2Checks(): void {
  assertR09Checks();
  assertR10Invariants();
  console.log("[PASS] R09 failure and retry advice checks, R10 dashboard view and invariants (leaks, 401 body, attestation HMAC, JSON 404, UTC usage windows)");
}


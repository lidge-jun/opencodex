import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RunView, type RunFacts, type TimeWindow } from "../compare/allowlist";
import { bodyKind, viewAnswer, viewBytes, viewHeaderMap, viewHeaders } from "../compare/body-view";
import { findSecrets, type Secret, type SecretPlace } from "../compare/secrets";
import { base64Schema, type JsonValue } from "../schema";
import { streamEnds } from "../compare/stream-ends";
import { parseSseText } from "./sse-spec-parser";
import type { ScenarioTrace, TurnTrace, UpstreamDispatchRecord } from "./types";
import { r09RetryAfter } from "./wave2-cooldown";
import { R10_SECRET_SENTINELS, viewDashboardProbe } from "./wave2-dashboard";

/**
 * What a trace comparison leaves out, apart from the values that rules.json lists.
 * - Durations and time stamps of the harness: elapsedMs, startedAtMs, clientAbortedAtMs, abortedAtMs and
 *   abortPropagationMs. validateScenarioInvariants limits the last one per engine.
 * - The letter case of header names and the order of different names, see viewHeaders. The runner also hands over
 *   response headers as a map, which joins repeated ones.
 * - Whether an upstream gate has somebody waiting, because it is empty after every scenario.
 * - usageTotals outside USAGE_SETTLED_SCENARIOS.
 * - The parsed copies of a body, of its content type and of the request headers, because the raw ones are compared. A
 *   parsed body that the checks read has to match the raw one.
 * - Upstream requests before the first scenario of an engine, because the reset of the upstream drops them. An engine
 *   asks for the model lists in the background after its start, and such a request can also arrive later, so
 *   GET /p1/v1/models and /p2/v1/models are left out everywhere. Comparing them needs a list per engine start from
 *   engine-runner.ts.
 * - The scenario of a dispatch and admittedRequests, which repeat other fields.
 */

const isModelList = ({ method, path }: EndedRequest): boolean => method === "GET" && /^\/p[12]\/v1\/models$/.test(path);

/** The runner waits for /api/usage to settle only here. Elsewhere the totals depend on when it was read. */
const USAGE_SETTLED_SCENARIOS: ReadonlySet<string> = new Set(["R08", "R09", "R10"]);

function traceWindow(trace: ScenarioTrace): TimeWindow | null {
  const starts = trace.upstream.dispatches.map((dispatch) => dispatch.startedAtMs);
  if (starts.length === 0) return null;
  // A turn has no start time of its own. Every turn lies within the summed length of all turns around a dispatch.
  const elapsedMs = trace.turns.reduce((sum, turn) => sum + turn.elapsedMs, 0);
  return { fromMs: Math.min(...starts) - elapsedMs, toMs: Math.max(...starts) + elapsedMs };
}

function runFacts(trace: ScenarioTrace): RunFacts {
  return {
    enginePort: trace.assigned?.enginePort ?? null,
    upstreamPort: trace.assigned?.upstreamPort ?? null,
    pid: trace.dashboard?.pid ?? null,
    packageVersion: trace.assigned?.packageVersion ?? null,
    window: traceWindow(trace),
    retryAfter: trace.scenario === "R09" ? r09RetryAfter(trace) : null,
  };
}

/** What the comparison needs from the upstream. One that was started with --upstream-url or --upstream-cmd may lack some of it. */
const countSchema = z.int().min(0);
const requestSchema = z.object({ method: z.string(), path: z.string(), rawHeaders: z.array(z.tuple([z.string(), z.string()])), bodyBase64: base64Schema });
/** A request that was still open has no body yet and is refused. */
const otherRequestSchema = requestSchema.extend({ aborted: z.boolean() });
type EndedRequest = z.infer<typeof otherRequestSchema>;
const dispatchSchema = requestSchema.extend({
  seq: countSchema, target: z.enum(["p1", "p2"]), scenario: z.string(), headers: z.record(z.string(), z.string()), connection: countSchema, startedAtMs: z.number(),
  aborted: z.boolean(), abortedAtMs: z.number().nullable(), completed: z.boolean(), statusSent: countSchema.nullable(), rstInjected: z.boolean().optional(),
});
const upstreamSchema = z.object({
  scenario: z.string(), activeResponses: countSchema, receivedRequests: countSchema,
  otherRequests: z.array(otherRequestSchema), dispatches: z.array(dispatchSchema), dispatchesByTarget: z.object({ p1: countSchema, p2: countSchema }),
  gates: z.record(z.string(), z.object({ waiting: z.boolean(), released: z.boolean() }).optional()),
});

/** The requests that can be shown. recordingProblems reports the others, and the comparison then fails. */
function otherRequests({ upstream }: ScenarioTrace): readonly EndedRequest[] {
  const requests: unknown = upstream.otherRequests;
  return Array.isArray(requests) ? requests.filter((request) => otherRequestSchema.safeParse(request).success) : [];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function dispatchesOf({ upstream }: ScenarioTrace): readonly UpstreamDispatchRecord[] {
  return upstream.dispatches.map((dispatch) => (requestSchema.safeParse(dispatch).success ? dispatch : { ...dispatch, rawHeaders: [], bodyBase64: "" }));
}

/** The parsed events drive the invariants and the raw text drives the comparison, so both must show the same stream. */
function recordingProblems(trace: ScenarioTrace): string[] {
  const problems: string[] = [];
  // The invariants read the text and the comparison reads the bytes, so both must be the same body. Without the bytes, a
  // U+FFFD in the text can stand for bytes that are not UTF-8.
  const checkBody = (name: string, text: string, base64: string | undefined) => {
    if (base64 !== undefined && (!base64Schema.safeParse(base64).success || Buffer.from(base64, "base64").toString("utf8") !== text)) problems.push(name + ": the text of the body and its bytes differ");
    if (base64 === undefined && text.includes("\uFFFD")) problems.push(name + ": the body contains U+FFFD, and the trace did not keep the bytes");
  };
  const checkParsed = (name: string, text: string, parsed: unknown) => {
    if (!isDeepStrictEqual(parseJson(text), parsed)) problems.push(name + ": the raw body and the parsed one differ");
  };
  for (const read of trace.dashboard?.reads ?? []) {
    checkBody(read.method + " " + read.path, read.rawText, read.rawBodyBase64);
    checkParsed(read.method + " " + read.path, read.rawText, read.json);
  }
  for (const dispatch of dispatchesOf(trace)) checkParsed("dispatch " + dispatch.seq, Buffer.from(dispatch.bodyBase64, "base64").toString("utf8"), dispatch.body);
  for (const turn of trace.turns) {
    checkBody("turn[" + turn.turnIndex + "]", turn.rawBodyText, turn.rawBodyBase64);
    if (turn.jsonBody) checkParsed("turn[" + turn.turnIndex + "]", turn.rawBodyText, turn.jsonBody);
    if (!turn.sse) continue;
    const parsed = JSON.stringify(turn.sse.events);
    const raw = parseSseText(turn.rawBodyText).events;
    // The parser stops where the client aborted, the raw text can hold the rest of that read.
    if (JSON.stringify(turn.abortedByClient ? raw.slice(0, turn.sse.events.length) : raw) !== parsed) {
      problems.push("turn[" + turn.turnIndex + "]: the raw body and the parsed events differ");
    }
  }
  const recorded = upstreamSchema.safeParse(trace.upstream);
  for (const issue of recorded.error?.issues ?? []) problems.push("the upstream did not record " + issue.path.join(".") + " as needed: " + issue.message);
  return problems;
}

function viewTurn(turn: TurnTrace, run: RunView, pointer: string): JsonValue {
  const body = turn.rawBodyBase64 === undefined ? Buffer.from(turn.rawBodyText) : Buffer.from(turn.rawBodyBase64, "base64");
  return {
    turnIndex: turn.turnIndex,
    model: turn.model,
    status: turn.status,
    headers: viewHeaderMap(turn.headers, { run, pointer: pointer + "/headers", message: { bodyBytes: body.byteLength } }),
    firstDeltaBeforeRelease: turn.firstDeltaBeforeRelease,
    abortedByClient: turn.abortedByClient,
    networkError: run.value(pointer + "/networkError", turn.networkError),
    ends: streamEnds(turn.rawBodyText),
    ...viewAnswer(body, bodyKind(turn.contentType), { run, pointer }),
  };
}

function viewRequest({ rawHeaders, bodyBase64 }: Pick<EndedRequest, "rawHeaders" | "bodyBase64">, run: RunView, pointer: string): { [field: string]: JsonValue } {
  const body = Buffer.from(bodyBase64, "base64");
  return {
    headers: viewHeaders(rawHeaders.map(([name, value]) => ({ name, value })), { run, pointer: pointer + "/headers", message: { bodyBytes: body.byteLength } }),
    body: viewBytes(body, { run, pointer: pointer + "/body" }),
  };
}

function viewDispatch(dispatch: UpstreamDispatchRecord, dispatches: readonly UpstreamDispatchRecord[], run: RunView, pointer: string): JsonValue {
  return {
    seq: dispatch.seq,
    // The first dispatch that used the same connection. Its number depends on what the engine did before.
    connection: "opened by dispatch " + (dispatches.findIndex((earlier) => earlier.connection === dispatch.connection) + 1),
    target: dispatch.target,
    method: dispatch.method,
    path: dispatch.path,
    ...viewRequest(dispatch, run, pointer),
    aborted: dispatch.aborted,
    completed: dispatch.completed,
    statusSent: dispatch.statusSent,
    rstInjected: dispatch.rstInjected === true,
  };
}

/** The provider keys and the admin token of a run. */
export function secretsOf(trace: ScenarioTrace): Secret[] {
  const [r10Key, providerKey] = R10_SECRET_SENTINELS;
  return [
    { name: "key of the unused provider p3", text: r10Key },
    { name: "provider key", text: providerKey, allowedUpstreams: ["p1", "p2"] },
    ...(trace.assigned ? [{ name: "admin token", text: trace.assigned.adminToken }] : []),
  ];
}

/** The admin token and the provider keys of the run may appear nowhere, except the key of p1 and p2 in the path and headers of their requests. */
function leakedSecrets(trace: ScenarioTrace, secrets: readonly Secret[]): string[] {
  const text = (...parts: unknown[]) => parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join("\n");
  const places: SecretPlace[] = [
    ...trace.turns.map((turn) => ({ name: "turn[" + turn.turnIndex + "]", text: text(turn.model, turn.networkError, turn.headers, turn.rawBodyText) })),
    ...[...dispatchesOf(trace), ...otherRequests(trace)].flatMap((request, index) => {
      const name = "seq" in request ? "dispatch " + request.seq : "request " + (index - trace.upstream.dispatches.length + 1) + " to another endpoint";
      return [
        { name, upstream: /^\/([^/?]+)\//.exec(request.path)?.[1], text: text(request.path, request.rawHeaders) },
        { name: name + " body", text: text(request.method, Buffer.from(request.bodyBase64, "base64").toString("utf8")) },
      ];
    }),
    ...(trace.dashboard?.reads ?? []).map((read) => ({ name: read.method + " " + read.path, text: text(read.headers, read.rawText) })),
    { name: "the request log", text: text(trace.management) },
  ];
  return findSecrets(secrets, places);
}

/** The output of one engine that is compared and that ledger pointers refer to. */
export function normalizeTrace(trace: ScenarioTrace, secrets: readonly Secret[] = secretsOf(trace)): { output: JsonValue; problems: string[]; leaks: string[] } {
  const run = new RunView(trace.scenario, runFacts(trace));
  const { upstream, management } = trace;
  const output: JsonValue = {
    scenario: trace.scenario,
    // The names that a case gives its steps, so that one ledger entry fits a trace and a record.
    client: Object.fromEntries(trace.turns.map((turn, index) => ["t" + (index + 1), viewTurn(turn, run, "/client/t" + (index + 1))])),
    upstream: {
      scenario: upstream.scenario,
      activeResponses: upstream.activeResponses,
      receivedRequests: upstream.receivedRequests ?? null,
      otherRequests: otherRequests(trace).filter((request) => !isModelList(request)).map((request, index) => {
        const pointer = "/upstream/otherRequests/" + index;
        return { method: request.method, path: request.path, aborted: request.aborted, ...viewRequest(request, run, pointer) };
      }),
      releasedGates: Object.entries(upstream.gates).filter(([, gate]) => gate?.released).map(([name]) => name).sort(),
      dispatchesByTarget: { ...upstream.dispatchesByTarget },
      dispatches: dispatchesOf(trace).map((dispatch, index, dispatches) => viewDispatch(dispatch, dispatches, run, "/upstream/dispatches/" + index)),
    },
    management: {
      activeTurnCount: management.activeTurnCount,
      isDraining: management.isDraining,
      logsTotal: management.logsTotal,
      logs: management.logs.map((row, index) => ({ ...row, requestId: run.value("/management/logs/" + index + "/requestId", row.requestId) })),
      usageTotals: USAGE_SETTLED_SCENARIOS.has(trace.scenario) && management.usageTotals ? { ...management.usageTotals } : null,
    },
    dashboard: trace.dashboard ? viewDashboardProbe(trace.dashboard, run, "/dashboard") : null,
  };
  return { output, problems: [...recordingProblems(trace), ...run.problems], leaks: leakedSecrets(trace, secrets) };
}

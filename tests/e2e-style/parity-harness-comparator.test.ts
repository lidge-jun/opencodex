import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ALLOW_RULES, RunView, type RunFacts } from "../../native/ocx-e2e/compare/allowlist";
import { viewAnswer, viewBytes, viewContent, viewHeaders } from "../../native/ocx-e2e/compare/body-view";
import { findDifferences, type Difference, type Observation } from "../../native/ocx-e2e/compare/diff";
import { classify, fingerprint } from "../../native/ocx-e2e/compare/fingerprint";
import { judge, type LedgerInput } from "../../native/ocx-e2e/compare/judge";
import { viewJson } from "../../native/ocx-e2e/compare/json-view";
import { neverExcusable } from "../../native/ocx-e2e/compare/ledger-policy";
import { loadLedger, loadRecords } from "../../native/ocx-e2e/compare/load";
import { createParityRecorder, writeRecord, type NewEvent } from "../../native/ocx-e2e/compare/recorder";
import { compareRecords, type RecordComparison, type RecordSide } from "../../native/ocx-e2e/compare/records";
import { findSecrets, maskSecrets } from "../../native/ocx-e2e/compare/secrets";
import { streamEndProblem, streamEnds } from "../../native/ocx-e2e/compare/stream-ends";
import { compareTraces } from "../../native/ocx-e2e/verifier/comparator";
import { buildBaselineR01Trace, recordedRequest } from "../../native/ocx-e2e/verifier/negative-controls";
import { startUpstreamServer } from "../../native/ocx-e2e/upstream/server";
import { parseSseText } from "../../native/ocx-e2e/verifier/sse-spec-parser";
import { normalizeTrace } from "../../native/ocx-e2e/verifier/trace-view";
import { scenario } from "../../native/ocx-e2e/sim/cases";
import { retryMessage } from "../../native/ocx-e2e/verifier/wave2-cooldown";
import type { DashboardProbe, OtherRequest } from "../../native/ocx-e2e/verifier/types";
import type { JsonValue, LedgerEntry, ParityCase, ParityRecord, RecordEvent } from "../../native/ocx-e2e/schema";

const CLOCK = { now: new Date("2027-01-10T12:00:00.000Z"), currentPhase: "phase-17" };
const CASE_ID = "pool.failover";
const encode = (text: string) => new TextEncoder().encode(text);

let root = "";
let counter = 0;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "ocx-parity-compare-")); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

function write(path: string, content: string | Uint8Array): string {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return path;
}

const event = (type: string, fields = "") => "event: " + type + '\ndata: {"type":"' + type + '"' + fields + "}\n\n";
const DELTA = event("response.output_text.delta", ',"delta":"hi"');
const failed = (message: string) => event("response.failed", ',"response":{"error":{"message":' + JSON.stringify(message) + "}}");
const DONE = "data: [DONE]\n\n";

interface Run {
  engine: "ts" | "rust";
  runId?: string;
  requestBody?: string;
  userAgent?: string;
  /** The id in the response head and the id that the usage row names. */
  requestId?: string;
  loggedId?: string;
  /** More headers of the upstream requests and of the client answer. */
  sent?: [string, string][];
  answered?: [string, string][];
  /** The client got the first delta only after the gate opened. */
  buffered?: boolean;
  /** Read sizes of the client body. */
  chunk?: number;
  /** What follows the first delta. */
  rest?: string;
  /** p2 is asked before p1 answered. */
  parallel?: boolean;
  /** Changes the recorded events before they are checked. */
  edit?: (events: any[]) => void;
}

const PORTS = { ts: { enginePort: 4100, upstreamPort: 4101 }, rust: { enginePort: 4200, upstreamPort: 4201 } } as const;

/** A failover from p1 to p2 with a gated stream, one client answer and the state around it. */
function runRecord(run: Run): ParityRecord {
  const { engine } = run;
  const id = run.requestId ?? (engine === "ts" ? "ocx-1111111111" : "req_2222222222");
  let clock = 0;
  const recorder = createParityRecorder({
    runId: run.runId ?? "run-1", caseId: CASE_ID, engine, platform: "linux", startedAt: "2027-01-10T11:59:00.000Z",
    commit: "a".repeat(40), dirty: false, binarySha256: engine === "rust" ? "b".repeat(64) : null, toolchain: "bun 1.5.0",
    harnessHash: "0123456789abcdef", fixtureHash: null,
  }, { monotonicNs: () => clock, saveFile: (path, bytes) => { write(path, bytes); } });
  const add = (next: NewEvent) => { clock += engine === "ts" ? 1_000 : 7_000; recorder.add(next); };
  const state = (moment: "before" | "after") => {
    const usage = '{"requestId":"' + (run.loggedId ?? id) + '"}\n';
    add({ actor: "engine", kind: "state.files", moment, files: [
      { type: "file", path: "config.json", mode: "0600", size: 2, sha256: "0".repeat(64) },
      ...(moment === "after" ? [{ type: "file" as const, path: "usage.jsonl", mode: "0600", size: usage.length, sha256: createHash("sha256").update(usage).digest("hex") }] : []),
    ] });
  };
  const ask = (upstream: string, credential: string) => add({
    actor: "upstream", kind: "upstream.request", upstream, connection: engine + "-c1", attempt: 1, credential, method: "POST", path: "/v1/responses",
    headers: [["Host", "127.0.0.1:" + PORTS[engine].upstreamPort], ["User-Agent", run.userAgent ?? "opencodex"], ["Connection", engine === "ts" ? "keep-alive" : "close"], ...(run.sent ?? [])],
    body: recorder.bytes(encode(run.requestBody ?? '{"model":"m1","stream":true,"temperature":42.0}')),
  });
  const answer = (upstream: string) => {
    const firstByteNs = clock + 1;
    add({ actor: "upstream", kind: "upstream.closed", upstream, connection: engine + "-c1", attempt: 1, firstByteNs, lastByteNs: firstByteNs + 1, reason: "complete" });
  };
  state("before");
  ask("p1", "acct-a");
  if (run.parallel) ask("p2", "acct-b");
  answer("p1");
  if (!run.parallel) ask("p2", "acct-b");
  answer("p2");
  add({ actor: "client", kind: "client.head", step: "t1", statusLine: "HTTP/1.1 200 OK", status: 200, headers: [
    ["Content-Type", "text/event-stream"], ["Date", "Sun, 10 Jan 2027 11:59:0" + (engine === "ts" ? 0 : 1) + " GMT"], ["X-OpenCodex-Request-Id", id], ...(run.answered ?? []),
  ] });
  let offset = 0;
  const send = (text: string) => {
    const bytes = encode(text);
    for (let at = 0; at < bytes.length; at += run.chunk ?? bytes.length) {
      const part = bytes.subarray(at, at + (run.chunk ?? bytes.length));
      add({ actor: "client", kind: "client.read", step: "t1", offset, bytes: recorder.bytes(part) });
      offset += part.length;
    }
  };
  if (!run.buffered) send(DELTA);
  add({ actor: "harness", kind: "gate.released", gate: "g1" });
  if (run.buffered) send(DELTA);
  send((run.rest ?? event("response.completed")) + DONE);
  add({ actor: "client", kind: "client.closed", step: "t1", terminalCount: 1, reason: "complete" });
  add({ actor: "engine", kind: "state.values", moment: "after", source: "usage.jsonl", value: [{ requestId: run.loggedId ?? id, provider: "p2", closeReason: "terminal", totalTokens: 5 }] });
  state("after");
  add({ actor: "engine", kind: "process.tree", moment: "after", processes: [], listening: [], sockets: engine === "ts" ? [{ pid: null, local: "a", remote: "b", state: "TIME_WAIT" }] : [] });
  const events = structuredClone(recorder.finish()) as RecordEvent[];
  run.edit?.(events);
  events.forEach((item, index) => { item.seq = index; });
  return events;
}

function side(record: ParityRecord, engine: "ts" | "rust"): RecordSide {
  return {
    record: loadRecords([write("run-" + counter++ + "/events.jsonl", writeRecord(record))], { root })[0]!,
    facts: PORTS[engine],
    secrets: [{ name: "admin token", text: "synth-admin-token" }, { name: "provider key", text: "synth-provider-key", allowedUpstreams: ["p1", "p2"] }],
  };
}

const sideOf = (run: Run) => side(runRecord(run), run.engine);
function compareRuns(ts: Omit<Run, "engine">, rust: Omit<Run, "engine">, ledger?: LedgerInput): RecordComparison {
  return compareRecords(sideOf({ engine: "ts", ...ts }), sideOf({ engine: "rust", ...rust }), { ...(ledger ? { ledger } : {}) });
}
type Path = (string | number)[];
/** Every single value inside an event with its place. */
function valuesIn(value: unknown, path: Path = []): { path: Path; value: unknown }[] {
  if (typeof value !== "object" || value === null) return [{ path, value }];
  return Object.entries(value).flatMap(([key, child]) => valuesIn(child, [...path, Array.isArray(value) ? Number(key) : key]));
}
function setAt(target: any, path: Path, value: unknown): void {
  path.slice(0, -1).reduce((inner, key) => inner[key], target)[path.at(-1)!] = value;
}
/** Other values to try. The first that leaves the record valid is used. */
function othersFor(value: unknown): unknown[] {
  if (typeof value === "number") return [value + 1, value - 1];
  if (typeof value === "boolean") return [!value];
  if (value === null) return ["other", 1_000_000, "0".repeat(64)];
  const text = String(value);
  return [text + "x", text.replace(/^./, (first) => (first === "0" ? "1" : "0")), Buffer.from("other").toString("base64"), "reset", "macos", "0700", "2027-01-10T11:58:00.000Z"];
}

/** Changes every value of a full record on one side, and puts a secret into every text. */
function sweepRecord(): { missed: string[]; leaking: string[] } {
  let events: any[] = [];
  const build = (engine: "ts" | "rust", edit: (events: any[]) => void = () => {}): RecordSide => sideOf({ engine, edit: (list) => {
    const tree = list.findLast((item) => item.kind === "process.tree");
    tree.processes.push({ pid: 5, startTime: "s", executable: "e", ppid: 1 });
    tree.listening.push({ pid: 5, address: "127.0.0.1", port: 9 });
    tree.sockets.push({ pid: 5, local: "a", remote: "b", state: "ESTABLISHED" });
    list.splice(-1, 0, { seq: 0, tMonoNs: tree.tMonoNs, actor: "engine", kind: "state.api", moment: "after", path: "/api/logs", status: 200, body: { note: "a" } });
    edit(list);
  } });
  // null when the changed record is not valid.
  const changed = (path: Path, value: unknown) => {
    try {
      return build("rust", (list) => setAt(list, path, value));
    } catch {
      return null;
    }
  };
  const ts = build("ts");
  expect(compareRecords(ts, build("rust", (list) => { events = structuredClone(list); })).ok).toBe(true);
  const [missed, leaking] = [new Set<string>(), new Set<string>()];
  for (const { path, value } of valuesIn(events)) {
    const [event, ...inner] = path;
    const name = events[event as number].kind + ":" + inner.map((part) => (typeof part === "number" ? "N" : part)).join(".");
    const other = othersFor(value).filter((next) => next !== value).map((next) => changed(path, next)).find(Boolean);
    if (other && compareRecords(ts, other).ok) missed.add(name);
    if (typeof value !== "string") continue;
    const planted = changed(path, name.endsWith("base64") ? Buffer.from("synth-admin-token").toString("base64") : "synth-admin-token");
    if (planted && !compareRecords(ts, planted).problems.some((problem) => problem.includes('"admin token"'))) leaking.add(name);
  }
  return { missed: [...missed].sort(), leaking: [...leaking].sort() };
}

/** The leaks that a comparison reports. Nothing it returns may repeat a secret of the tests. */
function leaksOf(result: RecordComparison | ReturnType<typeof compareTraces>): string[] {
  const isLeak = (problem: string) => /^[AB]: secret /.test(problem);
  if (result.problems.some(isLeak)) {
    expect(result).toMatchObject({ ok: false, differences: [], ledgerProblems: [], normalizedA: null, normalizedB: null });
    expect(JSON.stringify(result)).not.toMatch(/synth-(?:provider-key|key|admin-token)|sk-r10|a\\+"b/i);
  }
  return result.problems.filter(isLeak).map((problem) => problem.replace(/^[AB]: secret /, ""));
}
const pointers = (result: { differences: { pointer: string }[] }) => result.differences.map((difference) => difference.pointer);

/** Entries as somebody would write them, loaded through the real loader. */
function ledger(...entries: Partial<LedgerEntry>[]): LedgerInput {
  const files = entries.map((entry) => write("ledger-" + counter + "/" + counter++ + ".json", JSON.stringify({
    v: 1, id: "known-" + counter, class: "runtime-text", cases: [CASE_ID], where: "/client/t1/events/-1/data/response/error/message",
    ts: { matches: "^Upstream: .{1,200}$" }, rust: { matches: "^Upstream: .{1,200}$" }, reason: "The runtimes word it differently",
    openedAt: "2027-01-01", owner: "jun", approvedIn: "#1", expires: "phase-18", ...entry,
  })));
  return { entries: loadLedger(files, { root, ...CLOCK }).map((loaded) => loaded.value), ...CLOCK };
}

describe("parity comparator: records", () => {
  test("two runs that differ only in ids, ports, clock, read sizes, transport and closed sockets are equal", () => {
    const result = compareRuns({ chunk: 5 }, { chunk: 7 });
    expect(result.problems).toEqual([]);
    expect(pointers(result)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(compareRecords(sideOf({ engine: "ts" }), sideOf({ engine: "ts", runId: "run-2", requestId: "ocx-3333333333" })).ok).toBe(true);
  });

  const both = (place: string) => ["/upstream/p1/0/" + place, "/upstream/p2/0/" + place];
  const find = (events: any[], kind: string, last = false) => events.filter((item) => item.kind === kind).at(last ? -1 : 0);
  test.each<[string, Omit<Run, "engine">, string[]]>([
    ["JSON key order", { requestBody: '{"stream":true,"model":"m1","temperature":42.0}' }, both("body/keyOrder/")],
    ["the spelling of a float", { requestBody: '{"model":"m1","stream":true,"temperature":42}' }, both("body/temperature")],
    ["User-Agent", { userAgent: "opencodex/2" }, both("headers/user-agent/0")],
    ["a header that Rust adds upstream", { sent: [["X-New", "1"]] }, both("headers/x-new")],
    ["a header that Rust adds for the client", { answered: [["X-New", "1"]] }, ["/client/t1/headers/x-new"]],
    ["a usage row that names another request", { loggedId: "req_9999999999" }, ["/state/after/values/usage.jsonl/0/requestId"]],
    ["asking p2 before p1 answered", { parallel: true }, ["/timeline/request p2 1/0"]],
    ["a delta that arrives only after the gate opened", { buffered: true }, ["/client/t1/progress/0/events", "/client/t1/progress/0/gates", "/client/t1/progress/1"]],
    ["a field that Rust adds to an event", { rest: failed("a") }, ["/client/t1/events/1/data/response", "/client/t1/events/1/data/keyOrder/"]],
    ["another account", { edit: (events) => { find(events, "upstream.request").credential = "acct-b"; } }, ["/upstream/p1/0/credential"]],
    ["another path", { edit: (events) => { find(events, "upstream.request").path = "/v2"; } }, ["/upstream/p1/0/path"]],
    ["another method", { edit: (events) => { find(events, "upstream.request").method = "PUT"; } }, ["/upstream/p1/0/method"]],
    ["another end of an upstream answer", { edit: (events) => { find(events, "upstream.closed").reason = "reset"; } }, ["/upstream/p1/0/reason"]],
    ["another status", { edit: (events) => { Object.assign(find(events, "client.head"), { status: 201, statusLine: "HTTP/1.1 201 OK" }); } }, ["/client/t1/status", "/client/t1/statusLine"]],
    ["another end of the client answer", { edit: (events) => { find(events, "client.closed").reason = "reset"; } }, ["/client/t1/reason"]],
    ["another number of terminal events", { edit: (events) => { find(events, "client.closed").terminalCount = 2; } }, ["/client/t1/terminalCount"]],
    ["an interim head", { edit: (events) => { events.splice(events.indexOf(find(events, "client.head")), 0, { ...find(events, "client.head"), status: 103, statusLine: "HTTP/1.1 103 Early Hints", headers: [] }); } }, ["/client/t1/interim"]],
    ["another gate", { edit: (events) => { find(events, "gate.released").gate = "g2"; } }, ["/gates/0"]],
    ["another file mode", { edit: (events) => { find(events, "state.files", true).files[1].mode = "0644"; } }, ["/state/after/files/0/usage.jsonl/mode"]],
    ["another file content", { edit: (events) => { find(events, "state.files", true).files[0].sha256 = "1".repeat(64); } }, ["/state/after/files/0/config.json/sha256"]],
    ["another usage total", { edit: (events) => { find(events, "state.values").value[0].totalTokens = 6; } }, ["/state/after/values/usage.jsonl/0/totalTokens"]],
    ["a process that is left", { edit: (events) => { find(events, "process.tree").processes.push({ pid: 9, startTime: "1", executable: null, ppid: 1 }); } }, ["/state/after/processes/0"]],
    ["a listener that is left", { edit: (events) => { find(events, "process.tree").listening.push({ pid: 9, address: "127.0.0.1", port: 1 }); } }, ["/state/after/listening/0/0"]],
    ["a socket that is left", { edit: (events) => { find(events, "process.tree").sockets.push({ pid: 9, local: "a", remote: "b", state: "ESTABLISHED" }); } }, ["/state/after/sockets/0"]],
    ["an API answer", { edit: (events) => { events.splice(-1, 0, { ...find(events, "run.end"), actor: "engine", kind: "state.api", moment: "after", path: "/api/logs", status: 200, body: {}, outcome: undefined, message: undefined }); } }, ["/state/after/api/~1api~1logs"]],
  ])("%s is rejected", (_name, mutation, expected) => {
    const result = compareRuns({ rest: mutation.rest ? event("response.failed") : event("response.completed") }, { ...mutation });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([]);
    expect(pointers(result)).toEqual(expected);
  });

  test("asking p2 before p1 failed is rejected, also when p1 never sent a byte", () => {
    const silent = (parallel: boolean): Omit<Run, "engine"> => ({ parallel, edit: (events) => { Object.assign(find(events, "upstream.closed"), { firstByteNs: null, lastByteNs: null, reason: "reset" }); } });
    expect(compareRuns(silent(false), silent(false)).ok).toBe(true);
    expect(pointers(compareRuns(silent(false), silent(true)))).toEqual(["/timeline/request p2 1/0"]);
  });

  test("a body without events is compared by the gate after which it ended", () => {
    const json = (late: boolean): Omit<Run, "engine"> => ({ edit: (events) => {
      find(events, "client.head").headers[0][1] = "application/json";
      const read = { ...find(events, "client.read"), offset: 0, bytes: { base64: Buffer.from('{"a":1}').toString("base64") } };
      const at = events.findIndex((item) => item.kind === "gate.released") + (late ? 1 : 0);
      const gate = events.find((item) => item.kind === "gate.released");
      const rest = events.filter((item) => item.kind !== "client.read");
      const place = rest.indexOf(gate) + (late ? 1 : 0);
      rest.splice(place, 0, { ...read, tMonoNs: events[at].tMonoNs });
      if (!late) gate.tMonoNs = events[at].tMonoNs;
      events.splice(0, events.length, ...rest);
    } });
    expect(compareRuns(json(true), json(true)).ok).toBe(true);
    expect(pointers(compareRuns(json(true), json(false)))).toEqual(["/client/t1/progress/0/gates"]);
  });

  test("requests that overlap in the case have no timeline", () => {
    const parityCase = (...steps: object[]) => ({ steps }) as unknown as ParityCase;
    const [t1, t2, closed] = [{ do: "http", id: "t1" }, { do: "http", id: "t2" }, { do: "await", event: "client.closed", of: "t1" }];
    const pair = [sideOf({ engine: "ts" }), sideOf({ engine: "rust", parallel: true })] as const;
    expect(compareRecords(...pair, { parityCase: parityCase(t1!, t2!) }).ok).toBe(true);
    for (const steps of [[t1!, closed!, t2!], [t1!, { do: "abort", of: "t1" }, t2!], [t1!, { do: "kill", signal: "SIGKILL" }, t2!], [{ do: "ws.open", id: "t1" }, { do: "ws.close", of: "t1" }, t2!]]) {
      expect(pointers(compareRecords(...pair, { parityCase: parityCase(...steps) }))).toEqual(["/timeline/request p2 1/0"]);
    }
    // Its times are still checked.
    const early = sideOf({ engine: "ts", edit: (events) => { find(events, "upstream.closed").firstByteNs = 1; } });
    expect(compareRecords(early, pair[1], { parityCase: parityCase(t1!, t2!) }).problems[0]).toContain("not on the clock of the record");
  });

  test("state that is recorded twice for one moment is a problem", () => {
    const twice = (events: any[]) => { events.splice(events.indexOf(find(events, "state.values")), 0, { ...find(events, "state.values"), value: [] }); };
    expect(compareRuns({ edit: twice }, { edit: twice }).problems).toEqual(["A", "B"].map((name) => name + ': usage.jsonl is recorded twice for the moment "after"'));
    const api = (events: any[]) => {
      const { tMonoNs } = events.at(-1);
      events.splice(-1, 0, ...[1, 2].map((body) => ({ seq: 0, tMonoNs, actor: "engine", kind: "state.api", moment: "after", path: "/api/logs", status: 200, body })));
    };
    expect(compareRuns({ edit: api }, { edit: api }).problems).toEqual(["A", "B"].map((name) => name + ': /api/logs is recorded twice for the moment "after"'));
  });

  test("the reuse of a connection is compared", () => {
    const twice = (engine: "ts" | "rust", connection: string) => sideOf({ engine, edit: (events) => {
      const at = events.findIndex((item) => item.kind === "client.head");
      const [request, closed] = [find(events, "upstream.request"), find(events, "upstream.closed")].map((item) => ({ ...item, attempt: 2, connection, tMonoNs: events[at].tMonoNs }));
      events.splice(at, 0, request, { ...closed, firstByteNs: request.tMonoNs, lastByteNs: request.tMonoNs });
    } });
    expect(compareRecords(twice("ts", "ts-c1"), twice("rust", "rust-c1")).ok).toBe(true);
    expect(pointers(compareRecords(twice("ts", "ts-c1"), twice("rust", "rust-c2")))).toEqual(["/upstream/p1/1/connection"]);
    // The builder uses one connection for both upstreams.
    const apart: Omit<Run, "engine"> = { edit: (events) => { for (const kind of ["upstream.request", "upstream.closed"]) find(events, kind, true).connection = "own"; } };
    expect(pointers(compareRuns({}, apart))).toEqual(["/upstream/p2/0/connection"]);
  });

  test("a stream that ends differently is a problem, and reads that split an event do not matter", () => {
    for (const rest of [event("response.completed") + event("response.completed"), event("response.done"), DONE]) {
      expect(compareRuns({}, { rest }).problems[0]).toStartWith('client t1 ends differently: "response.completed", "[DONE]" and ');
    }
    expect(compareRuns({}, { rest: 'event: ping\ndata: {"type":"response.completed"}\n\n' }).problems).toHaveLength(1);
    expect(streamEndProblem("x", ["a, b"], ["a", "b"])).toEqual(['x ends differently: "a, b" and "a", "b"']);
    expect(streamEndProblem("x", ["a", "b"], ["a", "b"])).toEqual([]);
  });

  test("events without raw bytes, such as WebSocket messages, are compared as they were read", () => {
    const socket = (engine: "ts" | "rust", data: string[]) => sideOf({ engine, edit: (events) => {
      const template = find(events, "client.read");
      const at = events.indexOf(template);
      const kept = events.filter((item) => item.kind !== "client.read");
      kept.splice(at, 0, ...data.map((text) => ({ seq: 0, tMonoNs: template.tMonoNs, actor: "client", kind: "client.event", step: "t1", type: "message", data: text })));
      events.splice(0, events.length, ...kept);
    } });
    expect(compareRecords(socket("ts", ['{"a":1.0}']), socket("rust", ['{"a":1.0}'])).ok).toBe(true);
    expect(pointers(compareRecords(socket("ts", ['{"a":1.0}', "b"]), socket("rust", ['{"a":1}', "b"])))).toEqual(["/client/t1/events/0/data/a"]);
  });

  test("events without raw bytes are compared by the gate after which they arrived", () => {
    const socket = (engine: "ts" | "rust", early: number) => sideOf({ engine, edit: (events) => {
      const gate = find(events, "gate.released");
      const kept = events.filter((item) => item.kind !== "client.read");
      const messages = ["a", "b"].map((data) => ({ seq: 0, tMonoNs: gate.tMonoNs, actor: "client", kind: "client.event", step: "t1", type: "message", data }));
      gate.tMonoNs = kept[kept.indexOf(gate) - 1].tMonoNs;
      for (const message of messages) message.tMonoNs = gate.tMonoNs;
      kept.splice(kept.indexOf(gate), 1, ...messages.slice(0, early), gate, ...messages.slice(early));
      events.splice(0, events.length, ...kept);
    } });
    expect(compareRecords(socket("ts", 1), socket("rust", 1)).ok).toBe(true);
    for (const early of [0, 2]) {
      const places = pointers(compareRecords(socket("ts", 1), socket("rust", early)));
      expect(places.length).toBeGreaterThan(0);
      for (const place of places) expect(place).toStartWith("/client/t1/progress");
    }
  });

  test("a record that cannot be judged is a problem that no ledger excuses", () => {
    const problems = (edit: (events: any[]) => void) => compareRuns({ edit }, { edit }).problems;
    const without = (kind: string) => (events: any[]) => { events.splice(events.findLastIndex((item) => item.kind === kind), 1); };
    expect(problems(without("process.tree"))).toEqual(["A", "B"].map((name) => name + ': process.tree for the moment "after" is missing'));
    expect(problems(without("state.files"))).toEqual(["A", "B"].map((name) => name + ': state.files for the moment "after" is missing'));
    expect(problems(without("client.closed"))).toEqual(["A", "B"].map((name) => name + ': client.closed for the step "t1" is missing'));
    expect(problems((events) => { Object.assign(events.at(-1), { outcome: "timed-out", message: "no end" }); })).toEqual(["ts", "rust"].map((name) => "the record of " + name + " is partial: timed-out, no end"));
    expect(problems((events) => { find(events, "upstream.closed").firstByteNs = 1; })[0]).toContain("not on the clock of the record");
    const forged = { requestBody: '{"id":"<<run:N3-request-id:0>>"}' };
    expect(compareRuns(forged, forged)).toMatchObject({ ok: false, differences: [] });
  });

  test("two records must come from one run of the same harness and commit", () => {
    const start = (change: Record<string, unknown>) => compareRuns({}, { edit: (events) => { Object.assign(events[0], change); } }).problems;
    for (const [field, value] of Object.entries({ caseId: "pool.other", runId: "run-2", platform: "windows", commit: "c".repeat(40), harnessHash: "f".repeat(16), fixtureHash: "f".repeat(16) })) {
      expect(start({ [field]: value })[0]).toStartWith(field + " differs");
    }
    const same = sideOf({ engine: "ts" });
    expect(compareRecords(same, sideOf({ engine: "ts" })).problems).toEqual(["both sides are the same run"]);
  });

  test("a start time in whole seconds leaves room for the rest of the second", () => {
    const at = (startedAt: string) => compareRuns(...[950, 951].map((ms) => ({ edit: (events: any[]) => {
      events[0].startedAt = startedAt;
      find(events, "state.values").value[0].timestamp = Date.parse("2027-01-10T11:59:00Z") + ms;
    } })) as [Omit<Run, "engine">, Omit<Run, "engine">]).differences.length;
    expect([at("2027-01-10T11:59:00Z"), at("2027-01-10T11:59:00.9Z"), at("2027-01-10T11:59:00.000Z")]).toEqual([0, 0, 1]);
    // The extra time is not a part of the run.
    const lasting = (durationMs: number): Omit<Run, "engine"> => ({ edit: (events) => {
      events[0].startedAt = "2027-01-10T11:59:00Z";
      find(events, "state.values").value[0].durationMs = durationMs;
    } });
    expect(pointers(compareRuns(lasting(0), lasting(900)))).toEqual(["/state/after/values/usage.jsonl/0/durationMs"]);
  });

  test("a file that is listed twice is a problem", () => {
    const edit = (events: any[]) => { const { files } = find(events, "state.files", true); files.push({ ...files[0], size: 9 }); };
    expect(compareRuns({}, { edit }).problems).toEqual(['B: config.json is recorded twice for the moment "after"']);
  });

  test("a request without an end is a problem, even when both sides lack it", () => {
    const edit = (events: any[]) => { events.splice(events.indexOf(find(events, "upstream.closed", true)), 1); };
    expect(compareRuns({ edit }, { edit })).toMatchObject({ ok: false, differences: [], problems: ["A: upstream.closed for p2 1 is missing", "B: upstream.closed for p2 1 is missing"] });
  });

  test("every value of a record is compared or left out on purpose, and every text is searched for secrets", () => {
    const { missed, leaking } = sweepRecord();
    expect(leaking).toEqual([]);
    // See the comment of compareRecords. A few enumerations have no second value that keeps the record valid.
    expect(missed.filter((name) => !/:(?:seq|tMonoNs)$/.test(name))).toEqual([
      "run.start:binarySha256", "run.start:dirty", "run.start:toolchain", "upstream.closed:firstByteNs", "upstream.closed:lastByteNs",
      "state.files:files.N.sha256", "state.files:files.N.size", ...["executable", "pid", "ppid", "startTime"].map((field) => "process.tree:processes.N." + field),
      "process.tree:listening.N.pid", "process.tree:listening.N.port", ...["local", "pid", "remote", "state"].map((field) => "process.tree:sockets.N." + field),
    ].sort());
  });

  test("parsed events that contradict the raw answer are a problem", () => {
    const withEvents = (list: [string, string][], answered?: [string, string][]) => compareRuns({}, {
      ...(answered ? { answered } : {}),
      edit: (events) => {
        const at = events.findLastIndex((item) => item.kind === "client.read");
        events.splice(at + 1, 0, ...list.map(([type, data]) => ({ ...find(events, "client.closed"), kind: "client.event", type, data, terminalCount: undefined, reason: undefined })).map((item) => JSON.parse(JSON.stringify(item))));
      },
    }).problems;
    const delta = "response.output_text.delta";
    const good: [string, string][] = [[delta, '{"type":"' + delta + '","delta":"hi"}'], ["response.completed", '{"type":"response.completed"}']];
    const problem = ['B: client.read and client.event of the step "t1" show different events'];
    expect(withEvents(good)).toEqual([]);
    expect(withEvents([...good, ["message", "[DONE]"]])).toEqual([]);
    expect(withEvents([good[0]!, ["response.failed", good[1]![1]]])).toEqual(problem);
    expect(withEvents([good[0]!, ["response.completed", '{"type":"response.failed"}']])).toEqual(problem);
    expect(withEvents([good[1]!, good[0]!])).toEqual(problem);
    expect(withEvents([good[0]!])).toEqual(problem);
  });

  test("a secret is a problem wherever it appears, also in another case or split by reads", () => {
    const leaks = (run: Omit<Run, "engine">) => leaksOf(compareRuns({}, run));
    const own = compareRuns({ sent: [["authorization", "Bearer synth-provider-key"]] }, { sent: [["authorization", "Bearer Synth-provider-key2"]] });
    expect(own.differences[0]).toMatchObject({ ts: { value: "Bearer <provider key>" }, rust: { value: "Bearer <provider key>2" } });
    expect(leaks({ rest: ": synth-ADMIN-token\n\n" + event("response.completed"), chunk: 4 })).toEqual(['"admin token" appears in client t1']);
    expect(leaks({ answered: [["x-debug", "synth-provider-key"]] })).toEqual(['"provider key" appears in client t1']);
    expect(leaks({ sent: [["x-debug", "synth-admin-token"]] })).toEqual(["p1", "p2"].map((name) => '"admin token" appears in upstream ' + name + " 1"));
    expect(leaks({ sent: [["authorization", "synth-provider-key"]] })).toEqual([]);
    const ownKey = { ...sideOf({ engine: "rust", sent: [["authorization", "synth-provider-key"]] }), secrets: [{ name: "key of p1", text: "synth-provider-key", allowedUpstreams: ["p1"] }] };
    expect(leaksOf(compareRecords(sideOf({ engine: "ts" }), ownKey))).toEqual(['"provider key" appears in upstream p2 1']);
    expect(leaks({ rest: ': {"a":"synth\\u002dadmin-token"}\n\n' + event("response.completed") })).toEqual(['"admin token" appears in client t1']);
    const keys = ["sk-1234", "sk-1234-5678"].map((text, index) => ({ name: "key " + index, text, allowedUpstreams: ["p1", "p2"] }));
    const nestedKeys = compareRecords({ ...sideOf({ engine: "ts" }), secrets: keys }, sideOf({ engine: "rust", sent: [["authorization", "Bearer sk-1234-5678"]] }));
    expect(nestedKeys.differences[0]).toMatchObject({ ts: { type: "absent" }, rust: { value: ["Bearer <key 1>"] } });
    const quoted = (rest: string) => {
      const secrets = [{ name: "quoted", text: 'a"b\\c' }];
      return leaksOf(compareRecords(sideOf({ engine: "ts" }), { ...sideOf({ engine: "rust", rest: rest + event("response.completed") }), secrets }));
    };
    const json = JSON.stringify({ note: 'a"b\\c' });
    const nested = [json];
    for (let level = 0; level < 6; level++) nested.push(JSON.stringify({ inner: nested.at(-1) }));
    for (const text of nested) expect(quoted("data: " + text + "\n\n")).toEqual(['"quoted" appears in client t1']);
    expect(quoted("data: {}\n\n")).toEqual([]);
    expect(leaks({ edit: (events) => { find(events, "state.files", true).files[0].path = "synth-admin-token"; } })).toEqual(['"admin token" appears in state.files after']);
    expect(leaks({ edit: (events) => { find(events, "state.values").value[0].note = "synth-provider-key"; } })).toEqual(['"provider key" appears in state.values after']);
    const overlapping = ["tokenABC", "ABCdefghij"].map((text, index) => ({ name: "s" + index, text }));
    expect(maskSecrets("x tokenABCdefghij y", overlapping)).toBe("x <s0> y");
  });

  test("a text with too many levels of escapes fails without showing the text", () => {
    const secrets = [{ name: "admin token", text: "synth-admin-token" }];
    const endless = "\\" + "u005c".repeat(50_000);
    const startedAt = performance.now();
    expect(findSecrets(secrets, [{ name: "client t1", text: endless }])).toEqual(["the escapes in client t1 are nested too deeply to search them for secrets"]);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    const result = compareRuns({}, { rest: ": " + endless + "\n\n" + event("response.completed") });
    expect(result).toMatchObject({ ok: false, differences: [], normalizedA: null, normalizedB: null });
    expect(result.problems[0]).toBe("B: the escapes in client t1 are nested too deeply to search them for secrets");
    expect(JSON.stringify(result)).not.toContain("u005c");
    // The limit does not depend on the secrets that a run has.
    const bare = (engine: "ts" | "rust") => ({ ...sideOf({ engine, requestBody: endless }), secrets: [] });
    expect(compareRecords(bare("ts"), bare("rust")).problems[0]).toBe("A: the escapes in upstream p1 1 body are nested too deeply to search them for secrets");
  });

  test("ids keep their numbers when two clients overlap", () => {
    const overlapping = (engine: "ts" | "rust", order: string[]) => sideOf({ engine, edit: (events) => {
      const at = events.findIndex((item) => item.kind === "gate.released");
      events.splice(at, 0, ...order.flatMap((step) => [
        { ...find(events, "client.head"), step, tMonoNs: events[at].tMonoNs, headers: [["x-opencodex-request-id", "req_" + engine + "_" + step + "_77"]] },
        { ...find(events, "client.closed"), step, tMonoNs: events[at].tMonoNs },
      ]));
    } });
    expect(compareRecords(overlapping("ts", ["a2", "a3"]), overlapping("rust", ["a3", "a2"])).ok).toBe(true);
  });

  test("a large body lives in a file that must not change after the load", () => {
    const requestBody = JSON.stringify({ input: "x".repeat(20_000) });
    const [ts, rust] = [sideOf({ engine: "ts", requestBody }), sideOf({ engine: "rust", requestBody })];
    expect(ts.record.references.length).toBeGreaterThan(0);
    expect(compareRecords(ts, rust).ok).toBe(true);
    write(ts.record.references[0]!.path, "changed");
    expect(compareRecords(ts, rust).problems[0]).toContain("does not match its size and digest");
    rmSync(join(root, ts.record.references[0]!.path));
    const missing = compareRecords(ts, rust);
    expect(missing.problems[0]).toMatch(/^A: .*: the file cannot be read$/);
    expect(JSON.stringify(missing)).not.toContain(root);
  });
});

describe("parity comparator: ledger", () => {
  const [ts, rust] = [{ rest: failed("Upstream: reset by Bun") }, { rest: failed("Upstream: reset by peer") }];
  const problemOf = (input: LedgerInput, other = rust) => {
    const result = compareRuns(ts, other, input);
    expect(result.ok).toBe(result.ledgerProblems.length === 0 && result.differences.every((difference) => difference.excusedBy !== null));
    return result.ledgerProblems.map((problem) => problem.replace(/^ledger entry "[^"]+" does not apply: /, ""));
  };

  test("an entry excuses the difference at its place, by -1 or by number", () => {
    expect(compareRuns(ts, rust).ok).toBe(false);
    for (const where of ["/client/t1/events/-1/data/response/error/message", "/client/t1/events/1/data/response/error/message"]) {
      const result = compareRuns(ts, rust, ledger({ where }));
      expect(result.ledgerProblems).toEqual([]);
      expect(result).toMatchObject({ ok: true, differences: [{ excusedBy: expect.stringContaining("known-") }] });
    }
    const unused = ["it is unused, because its difference did not occur"];
    for (const where of ["/client/t1/events/0/data/response/error/message", "/client/t1/events/-1/data/response/error"]) expect(problemOf(ledger({ where }))).toEqual(unused);
    // The difference is in the event before the last one.
    const [left, right] = [ts, rust].map((run) => ({ rest: run.rest + event("ping") }));
    expect(compareRuns(left!, right!, ledger({})).ledgerProblems[0]).toContain(unused[0]!);
  });

  test("an unpinned difference, another text and another case still fail", () => {
    expect(compareRuns(ts, { ...rust, userAgent: "x" }, ledger({})).ok).toBe(false);
    for (const other of ["ts", "rust"]) expect(problemOf(ledger({ [other]: { matches: "^Upstream: closed$" } }))).toEqual(["it is unused, because its difference did not occur"]);
    const own = ledger({ ts: { matches: "^Upstream: reset by Bun$" }, rust: { matches: "^Upstream: reset by peer$" } });
    expect(compareRuns(ts, rust, own).ok).toBe(true);
    expect(compareRecords(sideOf({ engine: "rust", ...rust }), sideOf({ engine: "ts", ...ts }), { ledger: own }).ok).toBe(true);
    expect(compareRuns(ts, rust, ledger({ cases: ["pool.other"] }))).toMatchObject({ ok: false, ledgerProblems: [] });
    expect(compareRuns(ts, rust, { ...ledger({ cases: ["pool.other"] }), caseId: "pool.other" }).ok).toBe(true);
  });

  test("an entry whose difference is gone fails the comparison until it is removed", () => {
    expect(problemOf(ledger({}), ts)).toEqual(["it is unused, because its difference did not occur"]);
  });

  test("an expired entry excuses nothing, even when it is passed in directly", () => {
    const dated = ledger({ expires: "2027-01-10" });
    expect(problemOf(dated)).toEqual([]);
    expect(problemOf({ ...dated, now: new Date("2027-01-11T00:00:00.000Z") })).toEqual(["it has expired"]);
    expect(problemOf({ ...ledger({}), currentPhase: "phase-19" })).toEqual(["it has expired"]);
    expect(() => ledger({ openedAt: "2026-12-01", expires: "2027-01-09" })).toThrow("expired");
  });

  test("a date may not be further than 90 days ahead", () => {
    expect(problemOf(ledger({ expires: "2027-04-10" }))).toEqual([]);
    expect(problemOf(ledger({ expires: "2027-04-11" }))).toEqual(["it must expire within 90 days"]);
    expect(problemOf(ledger({ expires: "phase-49" }))).toEqual([]);
  });

  test("two entries for one place excuse nothing", () => {
    const twice = ledger({}, { where: "/client/t1/events/1/data/response/error/message" });
    expect(problemOf(twice)).toEqual(Array(2).fill("another entry covers the same place"));
  });

  test("the ledger never applies to two runs of one engine", () => {
    const pair = [sideOf({ engine: "ts", ...ts }), sideOf({ engine: "ts", runId: "run-2", ...rust })] as const;
    expect(compareRecords(...pair, { ledger: ledger({}) })).toMatchObject({ ok: false, ledgerProblems: [], differences: [{ excusedBy: null }] });
  });

  test("a wide pattern excuses nothing that the engines may not differ in", () => {
    const wide = { matches: "^[^~]{0,99}$" };
    const cases: [string, Omit<Run, "engine">, Omit<Run, "engine">, string][] = [
      ["/upstream/p1/0/headers/x-a/0", { sent: [["x-a", "keep"]] }, { sent: [["x-a", ""]] }, "must not lose"],
      ["/upstream/p1/0/body/model", { requestBody: '{"model":"a"}' }, { requestBody: '{"model":""}' }, "must not lose"],
      ["/client/t1/events/1/data/response/provider/name", { rest: event("x", ',"response":{"provider":{"name":"a"}}') }, { rest: event("x", ',"response":{"provider":{"name":"b"}}') }, "only wording may differ"],
      ["/client/t1/headers/x-request-id/0", { answered: [["x-request-id", "a"]] }, { answered: [["x-request-id", "b"]] }, "only wording may differ"],
      ["/client/t1/events/1/before", { rest: "event: a\ndata: {}\n\n" }, { rest: "event: b\ndata: {}\n\n" }, "only wording may differ"],
    ];
    for (const [where, left, right, reason] of cases) {
      const result = compareRuns(left, right, ledger({ where, ts: wide, rust: wide }));
      expect(result.ok).toBe(false);
      expect(result.differences.find((difference) => difference.pointer === where)).toMatchObject({ excusedBy: null, neverExcusable: expect.stringContaining(reason) });
      expect(result.ledgerProblems[0]).toContain(reason);
    }
  });
});

describe("parity comparator: what no ledger entry may excuse", () => {
  const value = (json: JsonValue): Observation => ({ type: "value", value: json });
  const absent: Observation = { type: "absent" };
  const banOf = (pointer: string, a: Observation, b: Observation, isWhole = false) => neverExcusable({ pointer, a, b, isOrder: false, isWhole, lastItems: [] });
  const WORDING = "only wording may differ";
  const texts = (pointer: string): [string, Observation, Observation, string] => [pointer, value("a"), value("b"), WORDING];

  test.each<[string, Observation, Observation, string]>([
    ["/upstream/p1/0/body/metadata", value({ a: 1 }), absent, "must not lose"],
    ["/upstream/p1/0/body/metadata", value({ a: 1 }), value(null), "must not lose"],
    ["/upstream/p1/0/body/metadata", value({ a: 1 }), value("a"), "must not lose"],
    ["/upstream/p1/0/body/metadata", value(["a"]), value({ a: 1 }), "must not lose"],
    ["/upstream/p1/0/body/note", value("a"), value(""), "must not lose"],
    ["/client/t1/headers/x-frame-options", value(["DENY"]), absent, "must not lose"],
    ["/management/logs/0/closeReason", value("terminal"), value(null), "must not lose"],
    ["/dashboard/reads/GET ~1api~1config (admin)/body/providers/p1/models", value(["m"]), absent, "must not lose"],
    ["/client/t1/events/2/data/a", absent, value("b"), "two texts"],
    ["/client/t1/events/2/data/a", value(1), value(2), "two texts"],
    ["/client/t1/events/2/data/a", value({ $number: "42.0" }), value(42), "two texts"],
    ["/client/t1/events/2/data/a", value(null), value("b"), "two texts"],
    ["/timeline/request p2 1/0", value("p1 1"), value("p3 1"), WORDING],
    ["/gates/0", value("a"), value("b"), WORDING],
    ["/state/after/files/0/a/sha256", value("a"), value("b"), WORDING],
    ["/management/note", value("a"), value("b"), WORDING],
    ...["target", "credential", "connection", "method", "path"].map((field) => texts("/upstream/p1/0/" + field)),
    ...["authorization", "ChatGPT-Account-Id", "api-key", "cookie", "x-goog-api-key", "openai-organization", "openai-project", "x-amz-security-token"].map((name) => texts("/upstream/p1/0/headers/" + name + "/0")),
    ...["project", "credential/id", "metadata/provider/name", "account/owner/email", "accounts/0/region"].map((name) => texts("/upstream/p1/0/body/" + name)),
    ...["activeProvider/baseUrl", "enabledProviders", "providers/0/id", "providers/0", "accounts/a/workspaceId"].map((name) => texts("/dashboard/reads/GET ~1api~1config (admin)/body/" + name)),
    texts("/management/logs/0/provider"),
    texts("/state/after/values/usage.jsonl/0/provider"),
    texts("/state/after/api/~1api~1config/body/activeProvider"),
    texts("/client/t1/events/5/data/response/usage/note"),
    texts("/client/t1/events/5/data/usageMetadata/a"),
    texts("/state/after/values/a.json/estimatedCostUsd"),
    texts("/client/t1/reason"),
    texts("/client/t1/networkError"),
    texts("/upstream/p1/0/reason"),
    texts("/management/logs/0/requestId"),
    texts("/state/after/values/usage.jsonl/0/requestId"),
    ["/client/t1/events/1/before", value("id: 7\ndata: "), value("data: "), WORDING],
    ...([['{"a":1,"b":2}', '{"a":1}'], ['{"a":1}', "a"], ['{"a":9007199254740993}', '{"a":9007199254740992}'], ['{"a":1,"a":2}', '{"a":2}'], ['{"text":"abc', '{"']] as const)
      .map(([a, b]): [string, Observation, Observation, string] => ["/client/t1/events/1/data/error/message", value(a), value(b), "JSON inside a string"]),
    ...["delta", "item/arguments", "item/name", "part/text", "response/instructions"].map((name) => texts("/client/t1/events/1/data/" + name)),
    ...["item/call_id", "response/status"].map((name) => texts("/client/t1/events/1/data/" + name)),
    ...["output/0/content/0/text", "terror/text", "errorless/text", "mirrors/0"].map((name) => texts("/client/t1/body/" + name)),
    ...["x-total-cost", "x-ratelimit-remaining-requests", "x-usage"].map((name) => texts("/client/t1/headers/" + name)),
    ...["input", "instructions", "input/0/content/0/text", "metadata/note", "error/message"].map((name) => texts("/upstream/p1/0/body/" + name)),
    texts("/client/t1/events/1/type"),
    texts("/client/t1/events/1/data/type"),
    texts("/client/t1/interim/0/headers/set-cookie/0"),
    texts("/client/t1/headers/x-opencodex-provider/0"),
    ["/upstream/p1/0/body/note", value("a"), value(" "), "must not lose"],
    texts("/management/logs/2/closeReason"),
    ...["/client/t1/body/error", "/client/t1/body/error/message", "/management/logs/2/upstreamError"].map((place): [string, Observation, Observation, string] => [place, value("invalid_grant"), value("not a grant"), WORDING]),
    ["/client/t1/statusLine", value("HTTP/1.1 200 OK"), value("HTTP/1.0 200 OK"), WORDING],
    ...["ModelId", "models/0", "baseUrl", "adapter", "restartCapability", "note"].map((name) => texts("/dashboard/reads/GET ~1api~1config (admin)/body/x/" + name)),
    ...["referrer-policy", "permissions-policy", "content-type", "cache-control", "x-anything"].map((name) => texts("/client/t1/headers/" + name)),
    texts("/dashboard/reads/GET ~1healthz/headers/server"),
    ...["/client/t1/message", "/client/t1/interim/0/message", "/state/after/files/message", "/dashboard/attestation/message", "/new/x/y/message"].map((place) => texts(place)),
    texts("/management/logs/2/terminalSource"),
    ...["/management/logs/2/requestedModel", "/management/logs/2/model", "/state/after/values/usage.jsonl/0/routed_model"].map((place) => texts(place)),
    ...["model", "progress/0/gates", "firstDeltaBeforeRelease"].map((name) => texts("/client/t1/" + name)),
    ...["Access-Control-Allow-Origin", "content-security-policy", "x-frame-options"].map((name) => texts("/client/t1/headers/" + name)),
    ...["/headers/x-opencodex-attestation-proof", "/body/managementUrl"].map((name): [string, Observation, Observation, string] =>
      ["/dashboard/reads/GET ~1healthz #2" + name, value("<<run:N6-attestation-proof>>"), value("b"), "belongs to the run"]),
    ...["error/code", "error/id", "error/type", "errors/0/code", "error/details/0/errorCode"].map((name) => texts("/client/t1/body/" + name)),
    ...["/client/t1/body/", "/state/after/values/config.json/", "/state/after/api/~1api~1x/body/", "/dashboard/reads/GET ~1api~1x (admin)/body/", "/management/logs/0/"]
      .flatMap((place) => ["error/param", "last_error/data/note"].map((name) => texts(place + name))),
    texts("/client/t1/events/4/data/response/error/code"),
    texts("/state/after/values/notes.json/exit_status"),
    texts("/upstream/otherRequests/0"),
    ...["user-agent", "accept-encoding", "x-a"].map((name) => texts("/upstream/p2/0/headers/" + name + "/0")),
    texts("/upstream/otherRequests/0/path"),
  ])("%s", (pointer, a, b, reason) => {
    expect(banOf(pointer, a, b)).toContain(reason);
  });

  test("a whole body, event or stored file, under any name", () => {
    for (const pointer of ["/client/t1/body", "/client/t1/events/2", "/client/t1/done", "/upstream/p1/0/body", "/state/after/values/notes.txt", "/state/after/api/~1x/body"]) {
      expect(banOf(pointer, value("a"), value("b"), true)).toContain("whole body");
    }
    const sent = (requestBody: string) => compareRuns({}, { requestBody }).differences.map(({ pointer, neverExcusable: ban }) => [pointer, ban]);
    expect(sent("plain").at(0)).toEqual(["/upstream/p1/0/body", expect.any(String)]);
    const plain = compareRuns({ requestBody: "one" }, { requestBody: "two" });
    expect(plain.differences[0]).toMatchObject({ pointer: "/upstream/p1/0/body", neverExcusable: "it covers a whole body or event" });
  });

  test.each<[string, Observation, Observation]>([
    ["/client/t1/events/4/data/response/error/message", value("an a"), value("a b")],
    ["/client/t1/events/3/after", value("\n\n\n\n"), value("\n\n")],
    ["/client/t1/events/3/before", value("event: a\ndata: "), value(": hi\nevent: a\ndata:")],
    ["/client/t1/statusLine", value("HTTP/1.1 200 OK"), value("HTTP/1.1 200 Ok")],
    ...["headers/Server", "interim/0/headers/via/0", "headers/x-powered-by/0"].map((name): [string, Observation, Observation] => ["/client/t1/" + name, value("a"), value("other")]),
    ...["error", "error/message", "error/details/0", "errors/0/message", "last_error/message", "upstreamError/detail"].map((name): [string, Observation, Observation] => ["/client/t1/body/" + name, value("an a"), value("a b")]),
    ["/management/logs/2/upstreamError", value("an a"), value("a b")],
    ["/dashboard/reads/GET ~1api~1settings (admin)/body/codexRuntime/warning", value("an a"), value("a b")],
    ["/state/after/values/notes.json/last_error/message", value("an a"), value("a b")],
    ["/state/after/api/~1api~1x/body/error/message", value('{"a":"x y","b":2}'), value('{"b":2,"a":"x y"}')],
  ])("%s may be excused", (pointer, a, b) => {
    expect(banOf(pointer, a, b)).toBeNull();
  });

  test("wherever Rust has nothing in place of a value, no entry excuses it", () => {
    const seen: string[] = [];
    const walk = (output: JsonValue, pointer: string) => {
      if (output === null) return;
      seen.push(pointer);
      for (const rust of [absent, value(null)]) expect([pointer, banOf(pointer, value(output), rust)]).toEqual([pointer, "Rust must not lose a field, a header or an event"]);
      if (typeof output === "object") for (const [key, inner] of Object.entries(output)) walk(inner as JsonValue, pointer + "/" + key);
    };
    walk(normalizeTrace(buildBaselineR01Trace("ts")).output, "");
    walk(compareRuns({}, {}).normalizedA, "");
    expect(seen.length).toBeGreaterThan(100);
  });
});

describe("parity comparator: scripted upstream", () => {
  test("it records every header line, the query, the exact body and requests that break off", async () => {
    const upstream = await startUpstreamServer({ initialScenario: "R01" });
    try {
      const body = '{"b":1.0, "a":2}';
      const send = (text: string, close: boolean) => new Promise<void>((resolve, reject) => {
        const socket = connect(upstream.port, "127.0.0.1", () => { socket.write(text, () => { if (close) socket.destroy(); }); });
        socket.once("data", () => socket.destroy());
        socket.once("close", () => resolve());
        socket.once("error", reject);
      });
      const head = "POST /p1/v1/responses?api-version=9 HTTP/1.1\r\nHost: x\r\nUser-Agent: a\r\nuser-agent: b\r\nAuthorization: one\r\nauthorization: two\r\n";
      await send(head + "Content-Length: " + body.length + "\r\n\r\n" + body, false);
      await send(head + "Content-Length: 99\r\n\r\n{", true);
      const inspect = async () => (await (await fetch(upstream.baseUrl + "/control/inspect")).json()) as any;
      for (let tries = 0; tries < 200 && (await inspect()).receivedRequests < 2; tries++) await Bun.sleep(5);
      const { receivedRequests, dispatches } = await inspect();
      expect([receivedRequests, dispatches.length]).toEqual([2, 1]);
      expect(dispatches[0]).toMatchObject({ path: "/p1/v1/responses?api-version=9", bodyBase64: Buffer.from(body).toString("base64") });
      // Two requests on one connection, then one each on two others.
      await fetch(upstream.baseUrl + "/control/reset", { method: "POST", body: '{"scenario":"R02"}' });
      const whole = head + "Content-Length: " + body.length + "\r\n\r\n" + body;
      const socket = connect(upstream.port, "127.0.0.1", () => { socket.write(whole + whole); });
      socket.resume();
      const dispatched = async (count: number) => {
        for (let tries = 0; tries < 200 && (await inspect()).dispatches.length < count; tries++) await Bun.sleep(5);
        return (await inspect()).dispatches.map((dispatch: any) => dispatch.connection);
      };
      await dispatched(2);
      socket.destroy();
      for (const count of [3, 4]) {
        await send(whole, false);
        await dispatched(count);
      }
      const [first, second, third, fourth] = await dispatched(4);
      expect([second === first, third === first, fourth === third]).toEqual([true, false, false]);
      expect(dispatches[0].rawHeaders).toEqual([["Host", "x"], ["User-Agent", "a"], ["user-agent", "b"], ["Authorization", "one"], ["authorization", "two"], ["Content-Length", "16"]]);
      const otherHead = "PUT /p3/x?a=1 HTTP/1.1\r\nHost: x\r\nX-A: 1\r\nContent-Length: " + body.length + "\r\n\r\n";
      await send(otherHead + body, false);
      expect((await inspect()).otherRequests).toEqual([
        { method: "PUT", path: "/p3/x?a=1", rawHeadBase64: Buffer.from(otherHead).toString("base64"), rawHeaders: [["Host", "x"], ["X-A", "1"], ["Content-Length", "16"]], bodyBase64: Buffer.from(body).toString("base64"), aborted: false },
      ]);
    } finally {
      await upstream.close();
    }
  });
});

describe("parity comparator: fingerprints", () => {
  const view = (text: string) => viewContent(text, { run: new RunView("c"), pointer: "" });
  test.each<[string, string, string]>([
    ['{"a":42.0}', '{"a":42}', "run|/a|2|-2|number"],
    ['{"a":42.0}', '{"a":43}', "run|/a|1|-2|value"],
    ['{"a":"\\u00e9"}', '{"a":"é"}', "run|/a|1|-4|escape"],
    ['{"a":1,"b":2}', '{"b":2,"a":1}', "run|/keyOrder/|2|0|order"],
    ['{"a":1,"b":22}', '{"a":1}', "run|/b|0|-2|missing"],
    ['{"a":1.0}', '{"a":1.00}', "run|/a|3|1|number"],
    ['{"a":1e2}', '{"a":100}', "run|/a|1|0|number"],
    ['{"a":1,"x|y":"é"}', '{"a":1}', "run|/x%7Cy|0|-2|missing"],
    ["[1]", "[1,2]", "run|/1|0|1|extra"],
    ['{"x%7Cy":1}', '{"x%7Cy":2}', "run|/x%257Cy|0|0|value"],
    ['{"a":9007199254740993}', '{"a":9007199254740992}', "run|/a|15|0|value"],
    ['{"a":"\\u00e9"}', '{"a":"\\u00E9"}', "run|/a|5|0|escape"],
    ['{"keyOrder":{"x":1}}', '{"keyOrder":{"x":2}}', "run|/keyOrder/x|0|0|value"],
    ['{"a":"same é1"}', '{"a":"same é22"}', "run|/a|7|1|value"],
  ])("%s and %s", (ts, rust, expected) => {
    expect(findDifferences(view(ts), view(rust)).map(fingerprint)).toEqual([expected]);
  });

  test("it names the point of the request, and timing is a class of its own", () => {
    const at = (pointer: string): Difference => ({ pointer, a: { type: "value", value: 1 }, b: { type: "value", value: 2 }, isOrder: false, isWhole: false, lastItems: [] });
    for (const [pointer, stage] of [
      ["/client/t1/status", "down.events"], ["/upstream/p1/0/method", "up.request"], ["/management/logs/0/a", "usage.row"], ["/management/logsTotal", "end.settle"],
      ["/dashboard/reads/a/status", "state.diff"], ["/state/after/values/usage.jsonl/0/a", "usage.row"], ["/state/after/files/0/a/mode", "state.diff"], ["/state/after/sockets/0", "end.settle"], ["/gates/0", "run"],
    ] as const) expect(fingerprint(at(pointer))).toStartWith(stage + "|" + pointer + "|");
    expect(["/timeline/request p2 1/0", "/client/t1/progress/0/events", "/client/t1/status"].map((pointer) => classify(at(pointer)))).toEqual(["timing", "timing", "value"]);
    const late = compareRuns({}, { edit: (events) => { events.find((item) => item.kind === "client.head").headers[1][1] = "Sun, 10 Jan 2027 10:00:00 GMT"; } });
    expect(late.differences.map((difference) => difference.fingerprint)).toEqual([expect.stringMatching(/^down\.events\|.*\|timing$/)]);
  });
});

describe("parity comparator: allowlist", () => {
  const PORT = "/upstream/dispatches/0/headers/host/0";
  const facts: RunFacts = { upstreamPort: 4100, pid: 7, window: { fromMs: Date.UTC(2027, 0, 10), toMs: Date.UTC(2027, 0, 10, 0, 1) } };
  const one = (pointer: string, value: string | number, caseId = "R01", known = facts) => (typeof value === "string"
    ? new RunView(caseId, known).header(pointer, value, { bodyBytes: 3, hasOneFraming: true })
    : new RunView(caseId, known).value(pointer, value));

  test("rules are unique, have a class and name exact places", () => {
    expect(new Set(ALLOW_RULES.map((rule) => rule.id)).size).toBe(ALLOW_RULES.length);
    expect([...new Set(ALLOW_RULES.map((rule) => rule.id.slice(0, 2)))]).toEqual(["N1", "N3", "N4", "N5", "N6", "N7"]);
    for (const rule of ALLOW_RULES) for (const pointer of rule.at) expect(pointer.split("/").at(-1) === "*" && !/headers\/[^/]+\/\*$/.test(pointer)).toBe(false);
  });

  test("a port must be the assigned one", () => {
    expect(one(PORT, "127.0.0.1:4100")).toBe("127.0.0.1:<<run:N1-upstream-port>>");
    for (const other of ["127.0.0.1:41000", "127.0.0.1:4101", "10.127.0.0.1:4100", "example.com:4100"]) expect(one(PORT, other)).toBe(other);
    expect(one(PORT, "127.0.0.1:4100", "R01", {})).toBe("127.0.0.1:4100");
  });

  test("a rule applies only at its place and in its case", () => {
    expect(one("/upstream/dispatches/0/headers/x-host/0", "127.0.0.1:4100")).toBe("127.0.0.1:4100");
    const retry = { retryAfter: { header: "58", message: "m" } };
    expect(one("/client/t4/headers/retry-after", "58", "R09", retry)).toBe("<<run:N7-retry-after>>");
    expect(one("/client/t4/headers/retry-after", "57", "R09", retry)).toBe("57");
    expect(one("/client/t3/headers/retry-after", "58", "R09", retry)).toBe("58");
    expect(one("/client/t4/headers/retry-after", "58", "R08", retry)).toBe("58");
  });

  test("transport headers are left out only with an accepted value", () => {
    const at = "/client/t1/headers/";
    expect([one(at + "connection", "close"), one(at + "transfer-encoding", "chunked"), one(at + "content-length", "3")]).toEqual([undefined, undefined, undefined]);
    expect(new RunView("R01", facts).header(at + "content-length", "3", { bodyBytes: 3 })).toBe("3");
    expect([one(at + "connection", "upgrade"), one(at + "transfer-encoding", "gzip"), one(at + "content-length", "4")]).toEqual(["upgrade", "gzip", "4"]);
    expect(one(at + "accept-encoding", "gzip")).toBe("gzip");
  });

  test("ids keep their identity", () => {
    const run = new RunView("R01", facts);
    const ids = ["ocx-aaa1", "ocx-bbb2", "ocx-aaa1"].map((id, index) => run.value("/management/logs/" + index + "/requestId", id));
    expect(ids).toEqual(["<<run:N3-request-id:0>>", "<<run:N3-request-id:1>>", "<<run:N3-request-id:0>>"]);
    for (const other of ["undefined", "null", "a b 1"]) expect(run.value("/management/logs/0/requestId", other)).toBe(other);
  });

  test("the time and duration of a stored row must fit the run", () => {
    const at = "/state/after/values/usage.jsonl/0/";
    expect([one(at + "timestamp", facts.window!.fromMs), one(at + "timestamp", 5)]).toEqual(["<<run:N4-row-time>>", 5]);
    expect([one(at + "durationMs", 60_000), one(at + "durationMs", 60_001), one(at + "durationMs", -1)]).toEqual(["<<run:N4-row-duration>>", 60_001, -1]);
    expect(one(at + "durationMs", 1, "R01", {})).toBe(1);
  });

  test("usage durations, rates and days must follow from the run", () => {
    const page = "/dashboard/reads/GET ~1api~1usage?range=7d (admin)/body/";
    const usage = { isWindowStart: (value: number) => value === 5, isDay: (value: string, position: number) => value === "2027-01-10" && position === 1, isWindowOrdered: true, turnMs: 80, tokensPerSecond: 3_000 / 43 };
    const see = (at: string, value: string | number, change: Partial<typeof usage> = {}) =>
      new RunView("R10", facts).value(page + at, value, { usage: { ...usage, ...change } });
    expect(see("summary/durationMs", 77)).toBe("<<run:N4-turn-duration>>");
    for (const other of [0, 81, 7.5, -1]) expect(see("summary/durationMs", other)).toBe(other);
    expect(see("models/0/throughputTokensPerSec", 3 / 0.043)).toBe("<<run:N4-tokens-per-second>>");
    expect(see("models/0/throughputTokensPerSec", 70)).toBe(70);
    for (const tokensPerSecond of [Number.POSITIVE_INFINITY, Number.NaN]) expect(see("models/0/throughputTokensPerSec", 987, { tokensPerSecond })).toBe(987);
    expect([see("since", 5), see("since", 6)]).toEqual(["<<run:N4-usage-window>>", 6]);
    expect([see("days/1/date", "2027-01-10"), see("days/0/date", "2027-01-10")]).toEqual(["<<run:N4-usage-day>>", "2027-01-10"]);
    expect(see("days/1/date", "2027-01-09")).toBe("2027-01-09");
    const time = facts.window!.fromMs;
    for (const name of ["snapshotWindowStart", "snapshotWindowEnd"]) {
      expect([see(name, time), see(name, 5), see(name, time, { isWindowOrdered: false })]).toEqual(["<<run:N4-usage-snapshot>>", 5, time]);
    }
  });

  test("process values must be the ones of this run", () => {
    const at = "/dashboard/reads/GET ~1healthz/body/";
    expect([one(at + "pid", 7), one(at + "pid", 8)]).toEqual(["<<run:N6-pid>>", 8]);
    expect([one(at + "uptime", 0.5), one(at + "uptime", 0), one(at + "uptime", "1")]).toEqual(["<<run:N6-uptime>>", 0, "1"]);
    expect([one(at + "buildSha", "a".repeat(40)), one(at + "buildSha", "unknown")]).toEqual(["<<run:N6-build-sha>>", "unknown"]);
  });

  test("a clock value must lie within the run", () => {
    const at = "/client/t1/headers/date";
    expect(one(at, "Sun, 10 Jan 2027 00:00:30 GMT")).toBe("<<run:N5-date>>");
    for (const other of ["Sun, 10 Jan 2027 00:02:00 GMT", "2027-01-10T00:00:30Z", "today"]) expect(one(at, other)).toBe(other);
  });
});

describe("parity comparator: M1 traces", () => {
  type Trace = ReturnType<typeof buildBaselineR01Trace>;
  const compare = (mutate: (rust: Trace) => void) => {
    const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    for (const trace of [ts, rust]) {
      const port = trace === ts ? 4100 : 4200;
      trace.assigned = { enginePort: port, upstreamPort: port + 1, adminToken: "synth-admin-token", packageVersion: "2.0.0" };
      trace.turns[0]!.headers["access-control-allow-origin"] = "http://localhost:" + port;
      Object.assign(trace.upstream.dispatches[0]!, recordedRequest({}, { "User-Agent": "opencodex", Host: "127.0.0.1:" + (port + 1) }));
      setBody('{"model":"m1","temperature":42.0}')(trace);
    }
    mutate(rust);
    return compareTraces(ts, rust);
  };
  const setBody = (body: string) => (trace: Trace) => { Object.assign(trace.upstream.dispatches[0]!, { bodyBase64: Buffer.from(body).toString("base64"), body: JSON.parse(body) }); };

  const UPSTREAM = "/upstream/dispatches/0/headers/";
  const raw = (trace: Trace) => trace.upstream.dispatches[0]!.rawHeaders;
  const other = (method: string, path: string, header = "a", body = "{}"): OtherRequest => ({ method, path, rawHeaders: [["X-A", header]], bodyBase64: Buffer.from(body).toString("base64"), aborted: false });

  test("the unchanged pair is equal", () => {
    expect(compare(() => {}).mismatches).toEqual([]);
    const upperCase = (trace: Trace) => {
      const { headers } = trace.turns[0]!;
      trace.turns[0]!.headers = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toUpperCase(), value]));
    };
    expect(compare(upperCase).differences).toEqual([]);
    // Two spellings of one name are two values, not one.
    expect(compare((trace) => { trace.turns[0]!.headers["Content-Type"] = trace.turns[0]!.headers["content-type"]!; }).differences.map(({ pointer }) => pointer)).toEqual(["/client/t1/headers/content-type"]);
  });

  test.each<[string, (trace: Trace) => void, string[]]>([
    ["request key order", setBody('{"temperature":42.0,"model":"m1"}'), ["/upstream/dispatches/0/body/keyOrder/"]],
    ["request float spelling", setBody('{"model":"m1","temperature":42}'), ["/upstream/dispatches/0/body/temperature"]],
    ["User-Agent", (trace) => { raw(trace)[0]![1] = "other"; }, [UPSTREAM + "user-agent/0"]],
    ["a missing User-Agent", (trace) => { raw(trace).shift(); }, [UPSTREAM + "user-agent"]],
    ["a second User-Agent", (trace) => { raw(trace).push(["user-agent", "other"]); }, [UPSTREAM + "user-agent/1"]],
    ["accept-encoding", (trace) => { raw(trace).push(["Accept-Encoding", "gzip"]); }, [UPSTREAM + "accept-encoding"]],
    ["another upstream port", (trace) => { raw(trace)[1]![1] = "127.0.0.1:9999"; }, [UPSTREAM + "host/0"]],
    ["another engine port", (trace) => { trace.turns[0]!.headers["access-control-allow-origin"] = "http://localhost:9999"; }, ["/client/t1/headers/access-control-allow-origin"]],
    ["a request to another endpoint", (trace) => { trace.upstream.otherRequests.push(other("GET", "/p1/v1/models", "a", ""), other("POST", "/p1/v1/responses/compact")); }, ["/upstream/otherRequests/0"]],
    ["another target", (trace) => { trace.upstream.dispatches[0]!.target = "p2"; }, ["/upstream/dispatches/0/target"]],
    ["another count per target", (trace) => { trace.upstream.dispatchesByTarget.p2 = 1; }, ["/upstream/dispatchesByTarget/p2"]],
    ["another sequence number", (trace) => { trace.upstream.dispatches[0]!.seq = 9; }, ["/upstream/dispatches/0/seq"]],
    ["an open turn", (trace) => { trace.management.activeTurnCount = 1; }, ["/management/activeTurnCount"]],
    ["a draining engine", (trace) => { trace.management.isDraining = true; }, ["/management/isDraining"]],
    ["another number of log rows", (trace) => { trace.management.logsTotal = 7; }, ["/management/logsTotal"]],
    ["an aborted turn", (trace) => { trace.turns[0]!.abortedByClient = true; }, ["/client/t1/abortedByClient"]],
    ["a request that broke off", (trace) => { trace.upstream.receivedRequests++; }, ["/upstream/receivedRequests"]],
    ["another query", (trace) => { trace.upstream.dispatches[0]!.path += "?v=2"; }, ["/upstream/dispatches/0/path"]],
    ["an open upstream answer", (trace) => { trace.upstream.activeResponses = 1; }, ["/upstream/activeResponses"]],
    ["another method", (trace) => { trace.upstream.dispatches[0]!.method = "PUT"; }, ["/upstream/dispatches/0/method"]],
    ["an aborted dispatch", (trace) => { Object.assign(trace.upstream.dispatches[0]!, { aborted: true, completed: false }); }, ["/upstream/dispatches/0/aborted", "/upstream/dispatches/0/completed"]],
    ["another upstream status", (trace) => { trace.upstream.dispatches[0]!.statusSent = 503; }, ["/upstream/dispatches/0/statusSent"]],
    ["a buffered first delta", (trace) => { trace.turns[0]!.firstDeltaBeforeRelease = false; }, ["/client/t1/firstDeltaBeforeRelease"]],
    ["an injected reset", (trace) => { trace.upstream.dispatches[0]!.rstInjected = true; }, ["/upstream/dispatches/0/rstInjected"]],
    ["another gate", (trace) => { trace.upstream.gates.r01_completion!.released = false; }, ["/upstream/releasedGates/0"]],
    ["response key order", (trace) => {
      const raw = trace.turns[0]!.rawBodyText.replace('"type":"response.output_text.delta","item_id":"msg_r01"', '"item_id":"msg_r01","type":"response.output_text.delta"');
      trace.turns[0]!.rawBodyText = raw;
      trace.turns[0]!.sse = parseSseText(raw);
    }, ["/client/t1/events/3/data/keyOrder/"]],
    ["a log row for another request", (trace) => { trace.management.logs[0]!.requestId = "ocx-other-request"; }, ["/management/logs/0/requestId"]],
  ])("%s is rejected", (_name, mutate, expected) => {
    const result = compare(mutate);
    expect(result.ok).toBe(false);
    expect(result.differences.map((difference) => difference.pointer)).toEqual(expected);
  });

  test("requests to other endpoints are compared in full, apart from the model lists", () => {
    const pair = (a: OtherRequest, b: OtherRequest) => {
      const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
      ts.upstream.otherRequests.push(a);
      rust.upstream.otherRequests.push(b);
      return compareTraces(ts, rust);
    };
    const [method, path] = ["POST", "/p1/v1/responses/compact"];
    expect(pair(other(method, path), other(method, path)).ok).toBe(true);
    expect(pointers(pair(other(method, path), other("PUT", path + "?a", "b", '{"a":1}')))).toEqual(["body/a", "headers/x-a/0", "method", "path"].map((name) => "/upstream/otherRequests/0/" + name));
    expect(pair(other("GET", "/p1/v1/models", "a", ""), other("GET", "/p2/v1/models", "b", "")).ok).toBe(true);
    expect(pair(other("GET", "/p1/v1/models", "a"), other("GET", "/p2/v1/models", "b")).ok).toBe(false);
    const leak = pair(other(method, path), other("GET", "/p1/v1/models?a", "sk-r10-api-key-secret"));
    expect(leak.mismatches.some((line) => line.endsWith("appears in request 1 without a dispatch"))).toBe(true);
  });

  test("uploads that broke off are compared by what arrived", () => {
    const pair = (...bodies: string[]) => {
      const [ts, rust] = bodies.map((body, index) => {
        const trace = buildBaselineR01Trace(index === 0 ? "ts" : "rust");
        trace.upstream.receivedRequests += 1;
        trace.upstream.otherRequests.push({ ...other("POST", "/p1/v1/responses", "a", body), aborted: true });
        return trace;
      });
      return compareTraces(ts!, rust!);
    };
    expect(pair("ab", "ab").ok).toBe(true);
    expect(pointers(pair("ab", "cd"))).toEqual(["/upstream/otherRequests/0/body"]);
    expect(leaksOf(pair("ab", "synth-key"))).toEqual(['"provider key" appears in request 1 without a dispatch body']);
  });

  test("a secret of the run is a problem in every turn, header, dashboard answer and log", () => {
    const problems = (mutate: (rust: Trace) => void) => leaksOf(compare(mutate));
    expect(problems((trace) => { trace.turns[0]!.headers["x-debug"] = "Bearer synth-key"; })).toEqual(['"provider key" appears in turn[0]']);
    expect(problems((trace) => { raw(trace).push(["Authorization", "Bearer synth-key"]); })).toEqual([]);
    // The token of the other engine is a secret, too.
    expect(problems((trace) => {
      trace.assigned!.adminToken = "synth-other-token";
      trace.turns[0]!.headers["x-debug"] = "synth-admin-token";
    })).toEqual(['"admin token" appears in turn[0]']);
    expect(JSON.stringify(compare((trace) => { raw(trace).push(["Authorization", "Bearer synth-key"]); }))).not.toContain("synth-key");
    // A description shows a part of a long value, which can begin or end inside a key.
    for (const length of [30, 45, 151]) for (const text of ["synth-key" + "p".repeat(length), "p".repeat(length) + "synth-key"]) {
      const cut = compare((trace) => { trace.upstream.dispatches[0]!.path = "/p1/v1/responses?" + text + "&end"; });
      expect(cut.mismatches).toHaveLength(1);
      expect(cut.mismatches[0]).not.toMatch(/synth|-key/);
    }
    // Two wrong spellings of a key look the same when masked, and their hashes still differ.
    const digests = ["Bearer Synth-key", "Bearer SYNTH-KEY"].map((value) => compare((trace) => { raw(trace).push(["Authorization", value]); }).differences[0]!.digests.rust);
    expect(new Set(digests).size).toBe(2);
    const wrongKey = compare((trace) => { raw(trace).push(["Authorization", "Bearer synth-key-2"]); });
    expect(wrongKey.mismatches).toHaveLength(1);
    expect(JSON.stringify([wrongKey.mismatches, wrongKey.differences])).not.toContain("synth-key");
    expect(problems((trace) => { raw(trace).push(["X-Debug", "synth-admin-token"]); })).toEqual(['"admin token" appears in dispatch 1']);
    expect(problems(setBody('{"key":"synth-key"}'))).toEqual(['"provider key" appears in dispatch 1 body']);
    const sendsKeyTo = (path: string) => problems((trace) => { trace.upstream.otherRequests.push(other("GET", path, "Bearer synth-key")); });
    expect(sendsKeyTo("/p2/v1/models")).toEqual([]);
    expect(problems((trace) => { trace.upstream.otherRequests.push(other("synth-key", "/p1/v1/x")); })).toEqual(['"provider key" appears in request 1 without a dispatch body']);
    for (const path of ["/p3/private", "/private", "/p1"]) expect(sendsKeyTo(path)).toEqual(['"provider key" appears in request 1 without a dispatch']);
    expect(problems((trace) => { trace.management.logs[0]!.model = "synth-admin-token"; })).toEqual(['"admin token" appears in the request log']);
    expect(problems((trace) => { trace.dashboard = dashboard({ "x-debug": "synth-admin-token" }, "{}"); })).toEqual(['"admin token" appears in GET /healthz']);
  });

  const dashboard = (headers: Record<string, string>, rawText: string, status = 200): DashboardProbe => ({
    enginePort: 1, adminToken: "synth-admin-token", pid: 7, probedAtMs: 0, turnStartedAtMs: 0, turnFinishedAtMs: 1,
    reads: [{ method: "GET", path: "/healthz", auth: false, status, headers, json: JSON.parse(rawText), rawText, startedAtMs: 0, finishedAtMs: 1 }],
    attestation: { proof: "a", expectedProof: "a", invalidChallengeProof: null, secretFound: true },
  });

  test("a dashboard answer is compared by status, header and body", () => {
    const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    ts.dashboard = dashboard({ "x-a": "1" }, '{"pid":7,"new":1}');
    rust.dashboard = dashboard({ "X-A": "1" }, '{"pid":7,"new":1}');
    expect(compareTraces(ts, rust).differences).toEqual([]);
    rust.dashboard = dashboard({ "x-a": "2" }, '{"pid":7,"new":2}', 201);
    expect(compareTraces(ts, rust).differences.map((difference) => difference.pointer))
      .toEqual(["body/new", "headers/x-a", "status"].map((place) => "/dashboard/reads/GET ~1healthz/" + place));
  });

  test("repeated dashboard requests are all compared, and only the valid challenge explains a proof", () => {
    const probe = (change: (reads: DashboardProbe["reads"]) => void = () => {}): Trace => {
      const trace = buildBaselineR01Trace("ts");
      trace.dashboard = dashboard({}, '{"pid":7}');
      const [read] = trace.dashboard.reads;
      trace.dashboard.reads.push({ ...structuredClone(read!), headers: { "x-opencodex-attestation-proof": "a" } }, structuredClone(read!));
      change(trace.dashboard.reads);
      return trace;
    };
    const differences = (change: (reads: DashboardProbe["reads"]) => void) => pointers(compareTraces(probe(), probe(change)));
    const at = (name: string) => ["/dashboard/reads/GET ~1healthz" + name];
    expect(differences(() => {})).toEqual([]);
    for (const [index, name] of ["", " #2", " #3"].entries()) expect(differences((reads) => { reads[index]!.rawText = '{"pid":8}'; })).toEqual(at(name + "/body/pid"));
    for (const [index, name] of [[1, " #2"], [2, " #3"]] as const) {
      expect(differences((reads) => { reads[index]!.headers["x-opencodex-attestation-proof"] = "b"; })).toEqual(at(name + "/headers/x-opencodex-attestation-proof"));
    }
    const other = probe();
    Object.assign(other.dashboard!.attestation, { proof: "b", expectedProof: "b" });
    other.dashboard!.reads[1]!.headers["x-opencodex-attestation-proof"] = "b";
    expect(compareTraces(probe(), other).differences).toEqual([]);
  });

  test("a dashboard is compared by its identity proof, and its dates must fit each read", () => {
    const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    ts.dashboard = dashboard({}, "{}");
    rust.dashboard = dashboard({}, "{}");
    rust.dashboard.attestation.proof = "b";
    expect(pointers(compareTraces(ts, rust))).toEqual(["/dashboard/attestation/proofMatchesExpected"]);
    // The dispatch is later than this read, so the window of the whole run would accept its date.
    for (const trace of [ts, rust]) trace.upstream.dispatches[0]!.startedAtMs = 1_000_000;
    rust.dashboard = dashboard({ date: new Date(1_000_000).toUTCString() }, "{}");
    ts.dashboard = dashboard({ date: new Date(0).toUTCString() }, "{}");
    expect(pointers(compareTraces(ts, rust))).toEqual(["/dashboard/reads/GET ~1healthz/headers/date"]);
    // A usage page counts from the start of the turn, but its Date header belongs to the read.
    const usage = (date: number) => {
      const probe = dashboard({ date: new Date(date).toUTCString() }, "{}");
      Object.assign(probe.reads[0]!, { path: "/api/usage?range=7d", startedAtMs: 1_000_000, finishedAtMs: 1_000_000 });
      return probe;
    };
    [ts.dashboard, rust.dashboard] = [usage(1_000_000), usage(1_001_000)];
    expect(compareTraces(ts, rust).differences).toEqual([]);
    rust.dashboard = usage(500_000);
    expect(pointers(compareTraces(ts, rust))).toEqual(["/dashboard/reads/GET ~1api~1usage?range=7d/headers/date"]);
    // The clock values of a window count as such only when both ends are there and in order.
    const window = (snapshotWindowStart: unknown, snapshotWindowEnd?: unknown) => {
      const probe = usage(1_000_000);
      const json = { snapshotWindowStart, snapshotWindowEnd };
      Object.assign(probe.reads[0]!, { json, rawText: JSON.stringify(json) });
      return probe;
    };
    const places = (a: DashboardProbe, b: DashboardProbe) => {
      [ts.dashboard, rust.dashboard] = [a, b];
      return pointers(compareTraces(ts, rust)).map((pointer) => pointer.split("/").at(-1));
    };
    expect([places(window(5, 9), window(7, 7)), places(window(null, null), window(null, null))]).toEqual([[], []]);
    for (const end of [undefined, null, "9"]) expect(places(window(5, end), window(7, end))).toEqual(["snapshotWindowStart"]);
    expect(places(window(5, 9), window(9, 5)).sort()).toEqual(["snapshotWindowEnd", "snapshotWindowStart"]);
  });

  test("a ledger entry that does not apply fails a trace comparison", () => {
    const [left, right] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    const result = compareTraces(left, right, { ...ledger({}), caseId: CASE_ID });
    expect(result).toMatchObject({ ok: false, differences: [], mismatches: [expect.stringContaining("it is unused")] });
  });

  test("the R09 refusal message must agree with its header", () => {
    const pointersFor = (message: string) => {
      const [ts, rust] = (["ts", "rust"] as const).map((engine) => {
        const trace = buildBaselineR01Trace(engine);
        const refusal = { ...trace.turns[0]!, turnIndex: 3, sse: null, contentType: "application/json", headers: { "retry-after": "60" }, rawBodyText: JSON.stringify({ error: { message: engine === "rust" ? message : retryMessage(60, scenario("R09").checks.turns[3]!.retry!) } }) };
        return { ...trace, scenario: "R09" as const, turns: [trace.turns[0]!, trace.turns[0]!, trace.turns[0]!, refusal] };
      });
      return compareTraces(ts!, rust!).differences.map((difference) => difference.pointer);
    };
    expect(pointersFor(retryMessage(60, scenario("R09").checks.turns[3]!.retry!))).toEqual([]);
    expect(pointersFor(retryMessage(58, scenario("R09").checks.turns[3]!.retry!))).toEqual(["/client/t4/body/error/message"]);
  });

  test("usage totals are compared where the runner waits for them", () => {
    const totals = (sends: number) => ({ requests: 1, sends, settledSends: 1, unresolvedSends: 0, inputTokens: 1, outputTokens: 1, totalTokens: 2 });
    const pointersFor = (scenario: "R01" | "R08" | "R09" | "R10") => {
      const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")].map((trace, index) => {
        trace.management.usageTotals = totals(1 + index);
        return { ...trace, scenario };
      });
      return compareTraces(ts!, rust!).differences.map((difference) => difference.pointer);
    };
    for (const scenario of ["R08", "R09", "R10"] as const) expect(pointersFor(scenario)).toEqual(["/management/usageTotals/sends"]);
    expect(pointersFor("R01")).toEqual([]);
  });

  test("a second [DONE] is a difference in how the stream ends, which no ledger entry covers", () => {
    const result = compare((trace) => {
      trace.turns[0]!.rawBodyText += "data: [DONE]\n\n";
      trace.turns[0]!.sse = parseSseText(trace.turns[0]!.rawBodyText);
    });
    expect(pointers(result)).toEqual(["/client/t1/ends/2", "/client/t1/events/7"]);
    const text = (value: string): Observation => ({ type: "value", value });
    expect(neverExcusable({ pointer: "/client/t1/ends/0", a: text("response.completed"), b: text("response.failed"), isOrder: false, isWhole: false, lastItems: [] })).toBe("only wording may differ");
  });

  test("an answer is compared by its bytes", () => {
    const answer = (...bytes: number[]) => {
      const trace = buildBaselineR01Trace("ts");
      const body = Buffer.concat([Buffer.from(trace.turns[0]!.rawBodyText), Buffer.from([0x3a, ...bytes, 0x0a, 0x0a])]);
      Object.assign(trace.turns[0]!, { rawBodyText: body.toString("utf8"), rawBodyBase64: body.toString("base64") });
      trace.turns[0]!.sse = parseSseText(trace.turns[0]!.rawBodyText);
      trace.dashboard = dashboard({}, "{}");
      const page = Buffer.from([0x22, ...bytes, 0x22]);
      Object.assign(trace.dashboard.reads[0]!, { rawText: page.toString("utf8"), rawBodyBase64: page.toString("base64"), json: JSON.parse(page.toString("utf8")) });
      return trace;
    };
    const both = ["/client/t1/body", "/dashboard/reads/GET ~1healthz/body"];
    // The first two are not UTF-8 and look the same as text. The last is a real U+FFFD.
    expect(compareTraces(answer(0xff), answer(0xff)).differences).toEqual([]);
    expect(compareTraces(answer(0xff), answer(0xfe)).problems).toEqual([]);
    expect(pointers(compareTraces(answer(0xff), answer(0xfe)))).toEqual(both);
    expect(compareTraces(answer(0xef, 0xbf, 0xbd), answer(0xef, 0xbf, 0xbd)).mismatches).toEqual([]);
    expect(pointers(compareTraces(answer(0xef, 0xbf, 0xbd), answer(0xff)))).toContain("/dashboard/reads/GET ~1healthz/body");
    const forged = answer(0x41);
    forged.turns[0]!.rawBodyBase64 = Buffer.from("other").toString("base64");
    forged.dashboard!.reads[0]!.rawBodyBase64 += "x";
    expect(compareTraces(answer(0x41), forged).problems).toEqual(["GET /healthz", "turn[0]"].map((name) => "[recording:B] " + name + ": the text of the body and its bytes differ"));
  });

  test("only the version of package.json stands for a release number", () => {
    const pair = (ts: string, rust: string) => {
      const traces = ([["ts", ts, "2.0.0"], ["rust", rust, "2.1.0"]] as const).map(([engine, version, packageVersion]) => {
        const trace = buildBaselineR01Trace(engine);
        trace.assigned = { enginePort: 1, upstreamPort: 2, adminToken: "synth-admin-token", packageVersion };
        trace.dashboard = dashboard({}, JSON.stringify({ version }));
        return trace;
      });
      return compareTraces(traces[0]!, traces[1]!).differences;
    };
    expect(pair("2.0.0", "2.1.0")).toEqual([]);
    expect(pair("2.0.0", "2.0.0")).toMatchObject([{ ts: { value: "<<run:N6-package-version>>" }, rust: { value: "2.0.0" } }]);
  });

  test("an answer that is not UTF-8 cannot pass when the trace holds only its text", () => {
    const broken = (trace: Trace) => { trace.turns[0]!.rawBodyText += Buffer.from([0x3a, 0xff, 0x0a, 0x0a]).toString("utf8"); };
    const [ts, rust] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    broken(ts);
    broken(rust);
    expect(compareTraces(ts, rust).mismatches.filter((mismatch) => mismatch.includes("turn[0]: the body contains U+FFFD"))).toHaveLength(2);
    const [left, right] = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
    left.dashboard = right.dashboard = dashboard({}, '{"a":"\uFFFD"}');
    expect(compareTraces(left, right).mismatches.filter((mismatch) => mismatch.includes("GET /healthz: the body contains U+FFFD"))).toHaveLength(2);
  });

  test("a parsed body that contradicts the raw one is a problem", () => {
    const problems = (mutate: (rust: Trace) => void) => compare(mutate).problems;
    expect(problems((trace) => { trace.upstream.dispatches[0]!.body = { model: "m1", temperature: 1 }; })).toEqual(["[recording:B] dispatch 1: the raw body and the parsed one differ"]);
    expect(problems((trace) => { trace.dashboard = { ...dashboard({}, "{}"), reads: [{ ...dashboard({}, "{}").reads[0]!, json: { a: 1 } }] }; })).toEqual(["[recording:B] GET /healthz: the raw body and the parsed one differ"]);
    expect(problems((trace) => { trace.turns[0]!.jsonBody = {}; })).toEqual(["[recording:B] turn[0]: the raw body and the parsed one differ"]);
  });

  test("requests that an older upstream recorded without headers cannot pass", () => {
    const result = compare((trace) => { trace.upstream.otherRequests = ["GET /p1/v1/models"] as unknown as OtherRequest[]; });
    expect(result.mismatches).toEqual([expect.stringMatching(/^\[recording:B\] the upstream did not record otherRequests\.0 as needed/)]);
  });

  test("a recording from an upstream that leaves out a field cannot pass, even when both sides do", () => {
    const problemsWithout = (remove: (upstream: any) => void) => {
      const traces = [buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust")];
      for (const trace of traces) {
        trace.upstream.otherRequests.push(other("POST", "/p1/v1/x"));
        remove(trace.upstream);
      }
      return compareTraces(traces[0]!, traces[1]!).problems.map((problem) => problem.replace(/^\[recording:.\] the upstream did not record (\S+) .*/, "$1"));
    };
    expect(problemsWithout(() => {})).toEqual([]);
    for (const field of ["method", "path", "rawHeaders", "bodyBase64", "aborted"]) expect(problemsWithout((upstream) => { delete upstream.otherRequests[0][field]; })).toEqual(Array(2).fill("otherRequests.0." + field));
    for (const field of ["rawHeaders", "bodyBase64", "connection", "startedAtMs", "abortedAtMs", "target", "aborted", "completed", "statusSent"]) expect(problemsWithout((upstream) => { delete upstream.dispatches[0][field]; })).toContain("dispatches.0." + field);
    for (const field of ["receivedRequests", "otherRequests", "activeResponses"]) expect(problemsWithout((upstream) => { delete upstream[field]; })).toContain(field);
    // null stands for a request that was still open.
    for (const body of ["e30", null]) expect(problemsWithout((upstream) => { upstream.otherRequests[0].bodyBase64 = body; })).toEqual(Array(2).fill("otherRequests.0.bodyBase64"));
    expect(problemsWithout((upstream) => { upstream.dispatches[0].rawHeaders = [null]; })).toContain("dispatches.0.rawHeaders.0");
  });

  test("the reuse of an upstream connection is compared, whatever the numbers are", () => {
    const pair = (a: [number, number], b: [number, number]) => {
      const traces = [a, b].map((numbers, index) => {
        const trace = buildBaselineR01Trace(index === 0 ? "ts" : "rust");
        const [dispatch] = trace.upstream.dispatches;
        trace.upstream.dispatches = numbers.map((connection, at) => ({ ...dispatch!, seq: at + 1, connection }));
        return trace;
      });
      return pointers(compareTraces(traces[0]!, traces[1]!));
    };
    expect(pair([3, 3], [8, 8])).toEqual([]);
    expect(pair([3, 4], [8, 9])).toEqual([]);
    expect(pair([3, 3], [8, 9])).toEqual(["/upstream/dispatches/1/connection"]);
  });

  test("a recording without raw bodies cannot pass", () => {
    const result = compare((trace) => { Object.assign(trace.upstream.dispatches[0]!, { bodyBase64: undefined }); });
    expect(result.mismatches.some((line) => line.includes("did not record dispatches.0.bodyBase64"))).toBe(true);
    expect(compare((trace) => { trace.turns[0]!.rawBodyText = ""; }).mismatches.some((line) => line.includes("raw body and the parsed events differ"))).toBe(true);
  });
});

describe("parity comparator: views", () => {
  const differ = (a: string, b: string, kind: "json" | "sse" = "json") =>
    findDifferences(...([a, b].map((text) => (kind === "sse" ? viewAnswer(encode(text), kind, { run: new RunView("c"), pointer: "" }) : viewContent(text, { run: new RunView("c"), pointer: "" }))) as [JsonValue, JsonValue])).map((difference) => difference.pointer);

  test.each<[string, string]>([
    ['{"a":1.0}', '{"a":1}'],
    ['{"a":1e3}', '{"a":1000}'],
    ['{"a":-0}', '{"a":0}'],
    ['{"a":12345678901234567890}', '{"a":12345678901234567000}'],
    ['{"a":"\\u00e9"}', '{"a":"é"}'],
    ['{"a":"\\/"}', '{"a":"/"}'],
    ['{"a":1,"a":2}', '{"a":2}'],
    ['{"\\u0061":1}', '{"a":1}'],
    ['{"a": 1}', '{"a":1}'],
    ['{"a":1}\n', '{"a":1}'],
    ['{"a":{"$number":"1.0"}}', '{"a":1.0}'],
    ['{"a":{"$string":"\\"\\\\/\\""}}', '{"a":"\\/"}'],
    ['{"__proto__":{"a":1}}', "{}"],
    ['{"a":null}', "{}"],
    ['{"a":[]}', '{"a":{}}'],
    ['{"b":1,"a":2}', '{"a":2,"b":1}'],
    ['[{"b":1,"a":2}]', '[{"a":2,"b":1}]'],
    ['{"format":"json","keyOrder":{},"value":1}', '{"format":"json","keyOrder":{"":["a"]},"value":1}'],
    ['{"constructor":1}', "{}"],
    ['"a"', '"a" '],
  ])("%s and %s are different", (a, b) => {
    expect(JSON.parse(a)).toBeDefined();
    expect(differ(a, b)).not.toEqual([]);
    expect(differ(b, a)).not.toEqual([]);
    expect(differ(a, a)).toEqual([]);
  });

  test("every single-character change of a nested document is visible", () => {
    const text = '{"id":"r1","n":[1,2.50,-3,true,null],"o":{"b":"x\\n","a":{"k":""}},"z":[{},[]]}';
    for (let index = 0; index < text.length; index++) {
      for (const char of ["", "0", '"', " ", "a", ",", "}"]) {
        const changed = text.slice(0, index) + char + text.slice(index + 1);
        if (changed !== text) expect({ changed, found: differ(text, changed).length > 0 }).toEqual({ changed, found: true });
      }
    }
  });

  test("every single-character change of a stream is visible", () => {
    const text = 'event: a\ndata: {"type":"a","n":1.0}\n\n: ping\n\ndata:{"x":[1]}\r\n\r\ndata: [DONE]\n\ndata: {"tru';
    for (let index = 0; index < text.length; index++) {
      for (const char of ["", "0", " ", "\n", "\r", ":"]) {
        const changed = text.slice(0, index) + char + text.slice(index + 1);
        if (changed !== text) expect({ changed, found: differ(text, changed, "sse").length > 0 }).toEqual({ changed, found: true });
      }
    }
  });

  test("the place of a key that only the second side has counts, and that of a missing one does not", () => {
    const orders = (ts: string, rust: string) => findDifferences(viewContent(ts, { run: new RunView("c"), pointer: "" }), viewContent(rust, { run: new RunView("c"), pointer: "" }))
      .filter(({ isOrder }) => isOrder).map(({ pointer, a, b }) => [pointer, ...[a, b].map((side) => (side.type === "value" ? (side.value as string[]).join("") : null))]);
    expect(orders('{"a":1,"c":3}', '{"a":1,"b":2,"c":3}')).toEqual([["/keyOrder/", "ac", "abc"]]);
    expect(orders('{"a":1,"c":3}', '{"b":2,"a":1,"c":3}')).toEqual([["/keyOrder/", "ac", "bac"]]);
    expect(orders('{"o":{"a":1}}', '{"o":{"b":2,"a":1}}')).toEqual([["/keyOrder/~1o", "a", "ba"]]);
    expect(orders('{"o":{}}', '{"o":{"b":2,"a":1}}')).toEqual([["/keyOrder/~1o", "", "ba"]]);
    expect(orders('{"a":1,"b":2,"c":3}', '{"a":1,"c":3}')).toEqual([]);
    expect(orders('{"a":1,"b":2,"c":3}', '{"c":3,"a":1}')).toEqual([["/keyOrder/", "ac", "ca"]]);
    // JavaScript moves keys that are numbers to the front, so the value alone would lose their place.
    expect(orders('{"a":1}', '{"a":1,"n":{"x":1,"2":1}}')).toEqual([["/keyOrder/", "a", "an"], ["/keyOrder/~1n", "2x", "x2"]]);
  });

  test("a missing key is one difference, and a changed form of a body is one difference", () => {
    expect(differ('{"a":1,"b":2,"c":3}', '{"a":1,"c":3}')).toEqual(["/b"]);
    expect(differ('{"a":1}', "oops")).toEqual([""]);
    expect(differ('"oops"', "oops")).toEqual([""]);
    expect(differ("data: {}\n\n", "data: {\n\n", "sse")).toEqual(["/events/0"]);
  });

  test("a stream ends where its protocol says so", () => {
    const sse = (...data: unknown[]) => data.map((item) => "data: " + (typeof item === "string" ? item : JSON.stringify(item)) + "\n\n").join("");
    const named = (type: string, name = type) => "event: " + name + '\ndata: {"type":"' + type + '"}\n\n';
    expect(streamEnds(sse({ type: "response.output_text.delta" }) + named("response.completed") + sse("[DONE]"))).toEqual(["response.completed", "[DONE]"]);
    expect(streamEnds(named("message_stop") + named("message_stop"))).toEqual(["message_stop", "message_stop"]);
    expect(streamEnds(named("message_stop", "ping") + named("ping", "message_stop"))).toEqual(["message_stop in event ping", "ping in event message_stop"]);
    expect(streamEnds(sse({ choices: [{ finish_reason: null }] }, { choices: [{ finish_reason: "stop" }] }))).toEqual(["finish stop"]);
    expect(streamEnds(sse({ candidates: [{ finishReason: "STOP" }] }) + named("error") + named("response.done"))).toEqual(["finish STOP", "error", "response.done"]);
    expect(streamEnds('{"id":1,"result":{}}')).toEqual([]);
  });

  test("Content-Length is checked against the body", () => {
    const answer = (length: number): Omit<Run, "engine"> => ({ answered: [["Content-Length", String(length)]] });
    const length = (DELTA + event("response.completed") + DONE).length;
    expect(compareRuns({ answered: [["Transfer-Encoding", "chunked"]] }, answer(length)).ok).toBe(true);
    expect(pointers(compareRuns({ answered: [["Transfer-Encoding", "chunked"]] }, answer(1)))).toEqual(["/client/t1/headers/content-length"]);
    expect(pointers(compareRuns({}, { answered: [["Transfer-Encoding", "chunked"], ["Content-Length", String(length)]] }))).toEqual(["/client/t1/headers/content-length", "/client/t1/headers/transfer-encoding"]);
  });

  test("an event with many comment lines is split in no time", () => {
    const started = performance.now();
    expect(viewAnswer(encode(": ping\r\n".repeat(5_000) + "\r\n"), "sse", { run: new RunView("c"), pointer: "" }).events).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("events are split where the parser splits them, also with mixed line ends", () => {
    const ends = ["\n", "\r", "\r\n"];
    for (const first of ends) for (const second of ends) {
      // A line end of \r and one of \n are one line end together.
      const isBlank = first + second !== "\r\n";
      const text = 'data: {"a":1}' + first + second + 'data: {"b":2}\n\n';
      expect([text, (viewAnswer(encode(text), "sse", { run: new RunView("c"), pointer: "" }).events as JsonValue[]).length]).toEqual([text, isBlank ? 2 : 1]);
      expect(parseSseText(text).events).toHaveLength(isBlank ? 2 : 1);
    }
    // The blank line takes the name away from the event, so it is no spacing that an entry may cover.
    for (const [ts, rust] of [["event: a\ndata: {}\n\n", "event: a\n\r\ndata: {}\n\n"], ['data: {"a":1}\ndata: {"b":2}\n\n', 'data: {"a":1}\n\r\ndata: {"b":2}\n\n']] as const) {
      const found = compareRuns({ rest: ts }, { rest: rust }).differences;
      expect(found.filter((difference) => difference.neverExcusable !== null).map((difference) => difference.pointer)).toContain("/client/t1/events/2");
    }
  });

  test("the end marker is apart from the events, so that -1 names the last real one", () => {
    expect(differ("data: {}\n\ndata: [DONE]\n\n", "data: {}\n\n", "sse")).toEqual(["/done"]);
    expect(differ("data: [DONE]\n\n", "data: [DONE]\n\ndata: [DONE]\n\n", "sse")).toEqual(["/events/0"]);
  });

  test("a header named format is an ordinary header", () => {
    const head = (value: string) => viewHeaders([{ name: "format", value }], { run: new RunView("c"), pointer: "/client/t1/headers" });
    expect(findDifferences(head("a"), head("a"))).toEqual([]);
    expect(findDifferences(head("a"), head("b")).map((difference) => difference.pointer)).toEqual(["/format/0"]);
  });

  test("bytes that are not UTF-8 are compared as bytes", () => {
    const view = (...bytes: number[]) => viewBytes(new Uint8Array(bytes), { run: new RunView("c"), pointer: "" });
    expect(view(0xff, 0x00)).toEqual({ format: "base64", value: "/wA=" });
    expect(findDifferences(view(0xff), view(0xfe))).toHaveLength(1);
    expect(findDifferences(view(0xef, 0xbb, 0xbf, 0x31), view(0x31))).toHaveLength(1);
  });

  test("extra blank lines belong to the event before them and do not shift the next one", () => {
    const [a, b] = ["\n\n\n\n", "\n\n"].map((gap) => "data: {}" + gap + 'data: {"m":' + gap.length + "}\n\n");
    expect(differ(a!, b!, "sse")).toEqual(["/events/0/after", "/events/1/data/m"]);
  });

  test("a very deep or very long document is still compared", () => {
    const deep = (inner: string) => "[".repeat(5_000) + inner + "]".repeat(5_000);
    expect(viewJson(deep("1"), (_pointer, value) => value)).toBeNull();
    expect(differ(deep("1"), deep("2"))).toEqual([""]);
    const long = JSON.stringify({ s: "x\n".repeat(500_000) });
    expect(differ(long, long)).toEqual([]);
    expect(differ(long, long.replace("x", "y"))).toEqual(["/s"]);
  });
});

describe("parity recorder", () => {
  test("a finished recording is closed, and later changes of the caller's data do not reach it", () => {
    const [start] = runRecord({ engine: "ts" }) as [Extract<RecordEvent, { kind: "run.start" }>];
    const { seq, tMonoNs, actor, kind, ...identity } = start;
    const saved: string[] = [];
    const recorder = createParityRecorder(identity, { monotonicNs: () => 5, saveFile: (path) => { saved.push(path); } });
    const value = { count: 1 };
    recorder.add({ actor: "engine", kind: "state.values", moment: "after", source: "a", value });
    value.count = 2;
    expect(recorder.bytes(encode("abc"))).toEqual({ base64: "YWJj" });
    const large = new Uint8Array(20_000);
    expect(recorder.bytes(large)).toEqual({ file: "blobs/" + createHash("sha256").update(large).digest("hex"), size: 20_000 });
    expect(saved).toHaveLength(1);
    const record = recorder.finish({ outcome: "timed-out", message: "late" });
    expect(record.map((item) => item.kind)).toEqual(["run.start", "state.values", "run.end"]);
    expect(record[1]).toMatchObject({ seq: 1, tMonoNs: 0, value: { count: 1 } });
    expect(record[2]).toMatchObject({ outcome: "timed-out", message: "late" });
    expect(() => recorder.add({ actor: "harness", kind: "gate.released", gate: "g" })).toThrow("already finished");
    expect(() => recorder.finish()).toThrow("already finished");
    for (const bytes of [encode("abc"), new Uint8Array(20_001)]) expect(() => recorder.bytes(bytes)).toThrow("already finished");
    expect(saved).toHaveLength(1);
  });
});

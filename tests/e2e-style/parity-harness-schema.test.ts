import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findArtifactFiles,
  loadCases,
  loadLedger,
  loadParitySuite,
  loadRecords,
  loadVectors,
  ParityLoadError,
} from "../../native/ocx-e2e/compare/load";
import { ledgerSideMatches } from "../../native/ocx-e2e/schema";

const CLOCK = { now: new Date("2027-01-10T12:00:00.000Z"), currentPhase: "phase-17" };
const CASE_ID = "pool.d12.pre_output_429_switches_once";
const RAW = Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0x00, 0x0a]);
const RAW_FILE = "blobs/" + createHash("sha256").update(RAW).digest("hex");

let base = "";
let root = "";
let counter = 0;
beforeAll(() => { base = mkdtempSync(join(tmpdir(), "ocx-parity-schema-")); });
afterAll(() => { rmSync(base, { recursive: true, force: true }); });
beforeEach(() => {
  root = join(base, String(counter++));
  write("homes/two-accounts/config.json", "{}");
  write("homes/two-accounts/auth.synthetic.json", "{}");
  write("bodies/hello.sse", "data: x\n\n");
  write(RAW_FILE, RAW);
});

function write(path: string, content: unknown): string {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" || content instanceof Uint8Array ? content : JSON.stringify(content, null, 2));
  return path;
}

/**
 * The example of the format description, word for word. Builders return any on purpose: most tests
 * break one field.
 */
function caseFile(overrides: Record<string, unknown> = {}): any {
  return {
    v: 1,
    id: CASE_ID,
    summary: "A 429 before any output moves the request to the second account exactly once",
    origin: { kind: "contract", refs: ["prd-src/parity-and-tos.md#parked-mcp-D12"], behaviours: ["d12-1"] },
    covers: { endpoint: "POST /v1/responses", client: "codex-http", adapter: "anthropic", scenario: "account-429-before-output", phase: "15b" },
    home: { config: { file: "homes/two-accounts/config.json" }, files: { "auth.json": { file: "homes/two-accounts/auth.synthetic.json" } } },
    time: { mode: "real", timeZone: "Asia/Seoul" },
    upstreams: {
      anthropic: {
        origin: "https://api.anthropic.com",
        script: [
          {
            match: { method: "POST", path: "/v1/messages", credential: "acct-a" },
            times: 1,
            reply: {
              status: 429,
              headers: [["content-type", "application/json"], ["retry-after", "60"]],
              body: [{ json: { type: "error", error: { type: "rate_limit_error", message: "synthetic" } } }],
            },
          },
          {
            match: { method: "POST", path: "/v1/messages", credential: "acct-b" },
            times: 1,
            reply: {
              status: 200,
              headers: [["content-type", "text/event-stream"]],
              body: [
                { file: "bodies/hello.sse", until: "event:first-text-delta" },
                { gate: "first-delta-seen" },
                { file: "bodies/hello.sse", from: "event:first-text-delta", splitAt: [1, 7, 8] },
              ],
            },
          },
        ],
      },
    },
    steps: [
      { do: "http", id: "t1", request: { method: "POST", path: "/v1/responses", auth: "data-plane", body: { json: { model: "anthropic/synthetic", stream: true, input: "hi" } } } },
      { do: "await", event: "client.delta", of: "t1", text: "Hel" },
      { do: "release", gate: "first-delta-seen" },
      { do: "await", event: "client.closed", of: "t1" },
    ],
    expect: {
      dispatches: [
        { id: "d1", upstream: "anthropic", credential: "acct-a" },
        { id: "d2", upstream: "anthropic", credential: "acct-b", bodySameAs: "d1" },
      ],
      client: { t1: { status: 200, terminal: "response.completed", terminalCount: 1, text: "Hello" } },
      happensBefore: [["t1.delta:Hel", "gate:first-delta-seen"]],
      state: [{ read: "file:usage.jsonl", newRows: 1 }],
      after: { activeTurns: 0, openUpstreamSockets: 0, engineChildren: 0, stopSignal: "SIGTERM" },
    },
    targets: { ts: "supported", rust: "pending" },
    ...overrides,
  };
}

/** A case with every step kind, content kind and optional field that the example does not use. */
function fullCase(): any {
  const value = caseFile({ platforms: ["linux", "macos"], supersedes: ["R05"] });
  value.origin.license = "MIT";
  value.time = { mode: "controlled", startAt: "2027-01-01T00:00:00Z", timeZone: "UTC" };
  value.home = { config: { json: { port: 0 } }, files: { "a/b.txt": { text: "x" }, "c.bin": { base64: "AP8=" } } };
  value.upstreams.anthropic.script[0].reply.end = "reset";
  value.upstreams.anthropic.script[0].reply.body.push({ text: "x" }, { base64: "AP8=" });
  value.steps.push(
    { do: "admin", id: "a1", request: { method: "GET", path: "/api/logs", headers: [["accept", "application/json"]] } },
    { do: "ws.open", id: "w1", path: "/v1/responses", auth: "none", headers: [["x-a", "b"]] },
    { do: "ws.send", of: "w1", message: { file: "bodies/hello.sse" } },
    { do: "ws.close", of: "w1", code: 1000 },
    { do: "await", event: "client.head", of: "t1" },
    { do: "await", event: "client.event", of: "t1", type: "response.created" },
    { do: "await", event: "upstream.request", upstream: "anthropic", count: 2 },
    { do: "await", event: "upstream.closed", upstream: "anthropic", count: 1 },
    { do: "abort", of: "t1" },
    { do: "pauseRead", of: "t1" },
    { do: "resumeRead", of: "t1" },
    { do: "advance", ms: 1000 },
    { do: "restartEngine" },
    { do: "kill", signal: "SIGKILL" },
    { do: "swapEngine", to: "rust" },
    { do: "snapshotState", id: "s1" },
  );
  value.expect.client.w1 = { status: null, terminal: null };
  value.expect.happensBefore.push(["d1.request", "t1.closed"]);
  return value;
}

/** The example of the format description, word for word. */
function vectorFile(overrides: Record<string, unknown> = {}): any {
  return {
    v: 1,
    id: "wire.chat.parallel_late_tool_name",
    kernel: "wire.chat.decode_stream",
    origin: { kind: "contract", refs: ["cc-switch@26cc203eb4:preserves_parallel_tool_order_when_earlier_name_arrives_late"], license: "MIT" },
    now: "2026-12-27T00:00:00Z",
    random: ["00000001"],
    input: { chunksB64: ["ZGF0YTog"], end: "eof" },
    expect: { events: [], terminal: "incomplete", error: null },
    byteExact: ["/tools", "/messages"],
    adjudication: { oracle: "ocx-ts", secondOpinion: "different", reason: "written by the reviewer" },
    ...overrides,
  };
}

/** One event of every kind, numbered in order. */
function recordEvents(start: Record<string, unknown> = {}, moment = "snapshot:s1"): any[] {
  const events: any[] = [
    {
      actor: "harness", kind: "run.start", runId: "run-1", caseId: CASE_ID, engine: "ts", platform: "linux",
      startedAt: "2027-01-10T11:59:00.000Z", commit: "a".repeat(40), dirty: false, binarySha256: null,
      toolchain: "bun 1.5.0", harnessHash: "0123456789abcdef", fixtureHash: null, ...start,
    },
    { actor: "engine", kind: "state.files", moment: "before", files: [{ type: "file", path: "config.json", mode: "0600", size: 2, sha256: "0".repeat(64) }, { type: "directory", path: "a:b", mode: "2700" }, { type: "other", path: "s", mode: null }] },
    {
      actor: "upstream", kind: "upstream.request", upstream: "anthropic", connection: "c1", attempt: 1, credential: "acct-a",
      method: "POST", path: "/v1/messages", headers: [["a", "1"], ["a", "2"]], body: { file: RAW_FILE, size: RAW.length },
    },
    { actor: "client", kind: "client.head", step: "t1", statusLine: "HTTP/1.1 200 OK", status: 200, headers: [] },
    { actor: "client", kind: "client.read", step: "t1", offset: 0, bytes: { base64: RAW.toString("base64") } },
    { actor: "client", kind: "client.read", step: "t1", offset: RAW.length, bytes: { file: RAW_FILE, size: RAW.length } },
    { actor: "client", kind: "client.event", step: "t1", type: "response.completed", data: "{}" },
    { actor: "harness", kind: "gate.released", gate: "first-delta-seen" },
    { actor: "upstream", kind: "upstream.closed", upstream: "anthropic", connection: "c1", attempt: 1, firstByteNs: 1, lastByteNs: 2, reason: "reset" },
    { actor: "client", kind: "client.closed", step: "t1", terminalCount: 1, reason: "complete" },
    { actor: "engine", kind: "state.values", moment, source: "config.json", value: null },
    { actor: "engine", kind: "state.api", moment: "after", path: "/api/logs", status: 200, body: { value: 1 } },
    {
      actor: "engine", kind: "process.tree", moment: "mid-turn",
      processes: [{ pid: 2, startTime: "100", executable: "/usr/bin/bun", ppid: 0 }],
      listening: [{ pid: 2, address: "127.0.0.1", port: 4000 }, { pid: 2, address: "/tmp/s", port: null }],
      sockets: [{ pid: 2, local: "127.0.0.1:4000", remote: "127.0.0.1:4001", state: "ESTABLISHED" }],
    },
    { actor: "harness", kind: "run.end", outcome: "completed", message: null },
  ];
  return events.map((event, index) => ({ seq: index, tMonoNs: index * 10, ...event }));
}

const lines = (events: unknown[]) => events.map((event) => JSON.stringify(event) + "\n").join("");

/** The example of the format description, word for word. */
function ledgerEntry(overrides: Record<string, unknown> = {}): any {
  return {
    v: 1,
    id: "xd-0001-upstream-reset-detail",
    class: "runtime-text",
    cases: ["responses.r07c_mid_stream_rst"],
    where: "/client/t1/events/-1/data/response/error/message",
    ts: { matches: "^Upstream stream terminated unexpectedly: .{1,200}$" },
    rust: { matches: "^Upstream stream terminated unexpectedly: .{1,200}$" },
    reason: "The suffix comes from the runtime socket error",
    openedAt: "2026-12-27",
    owner: "maintainer",
    approvedIn: "PR number",
    expires: "phase-18",
    ...overrides,
  };
}

/** Loads must fail, and the error must list exactly these "file: field: message" lines or patterns. */
function expectIssues(load: () => unknown, expected: (string | RegExp)[]): void {
  let error: unknown;
  try {
    load();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(ParityLoadError);
  const found = (error as ParityLoadError).message.split("\n");
  expect(found, found.join("\n")).toHaveLength(expected.length);
  expected.forEach((pattern, index) => {
    if (typeof pattern === "string") expect(found[index]).toBe(pattern);
    else expect(found[index]).toMatch(pattern);
  });
}

const loadOneCase = (value: unknown) => () => loadCases([write("c.json", value)], { root });
const loadOneVector = (value: unknown) => () => loadVectors([write("v.json", value)], { root });
const loadOneRecord = (value: unknown) => () => loadRecords([write("events.jsonl", Array.isArray(value) ? lines(value) : value)], { root });
const loadOneEntry = (value: unknown) => () => loadLedger([write("l.json", value)], { root, ...CLOCK });

describe("parity harness: valid artifacts", () => {
  test("a case keeps every field and lists its files in order", () => {
    const [loaded] = loadOneCase(caseFile())();
    expect(loaded!.value).toEqual(caseFile());
    expect(loaded!.file).toBe("c.json");
    expect(loaded!.references.map((reference) => reference.path)).toEqual([
      "homes/two-accounts/config.json", "homes/two-accounts/auth.synthetic.json", "bodies/hello.sse", "bodies/hello.sse",
    ]);
    expect(loaded!.references[0]!.absolutePath).toBe(join(root, "homes", "two-accounts", "config.json"));
    expect(loadOneCase(loaded!.value)()[0]!.value).toEqual(loaded!.value);
  });

  test("a case can use every step kind and optional field", () => {
    const [loaded] = loadOneCase(fullCase())();
    expect(loaded!.value).toEqual(fullCase());
    expect(new Set(loaded!.value.steps.map((step) => step.do)).size).toBe(15);
    expect(loaded!.references.map((reference) => reference.path)).toContain("bodies/hello.sse");
  });

  test("a vector keeps every field", () => {
    const [loaded] = loadOneVector(vectorFile())();
    expect(loaded!.value).toEqual(vectorFile());
    expect(loadOneVector(loaded!.value)()[0]!.value).toEqual(loaded!.value);
    const { byteExact, adjudication, ...required } = vectorFile();
    expect(loadOneVector(required)()[0]!.value).toEqual(required);
  });

  test("a record keeps every event and raw bytes that are not UTF-8", () => {
    const [loaded] = loadOneRecord(recordEvents())();
    expect(loaded!.value).toEqual(recordEvents());
    expect(loaded!.references.map((reference) => reference.path)).toEqual([RAW_FILE, RAW_FILE]);
    expect(loadOneRecord(loaded!.value)()[0]!.value).toEqual(loaded!.value);
  });

  test("a ledger entry keeps every field", () => {
    expect(loadOneEntry(ledgerEntry())()[0]!.value).toEqual(ledgerEntry());
    const decided = ledgerEntry({ class: "intentional-change", decision: "D12" });
    expect(loadOneEntry(decided)()[0]!.value).toEqual(decided);
  });

  test("a suite loads all four kinds, in path order whatever the input order", () => {
    write("b.json", caseFile({ id: "responses.r07c_mid_stream_rst" }));
    write("a.json", caseFile());
    const load = (cases: string[]) => loadParitySuite({
      root, ...CLOCK, cases,
      vectors: [write("v.json", vectorFile())],
      records: [write("events.jsonl", lines(recordEvents({}, "after")))],
      ledger: [write("l.json", ledgerEntry())],
    });
    const suite = load(["b.json", "a.json"]);
    expect(suite.cases.map((loaded) => loaded.file)).toEqual(["a.json", "b.json"]);
    expect(suite).toEqual(load(["a.json", "b.json"]));
    expect([suite.vectors.length, suite.records.length, suite.ledger.length]).toEqual([1, 1, 1]);
  });
});

describe("parity harness: unknown and missing fields", () => {
  /** Every object the schemas close, as [field path, object]. Free-form JSON and named maps are left out. */
  function closedObjects(value: any, path = "", key = "", parent: any = undefined): [string, any][] {
    if (typeof value !== "object" || value === null) return [];
    const freeForm = key === "json" || (parent?.kernel && (key === "input" || key === "expect")) ||
      (key === "value" && parent.kind === "state.values") || (key === "body" && parent.kind === "state.api");
    if (freeForm) return [];
    const children = Object.entries(value).flatMap(([name, child]) => {
      const plain = /^[A-Za-z_$][\w$]*$/.test(name);
      const below = Array.isArray(value) ? path + "[" + name + "]" : !plain ? path + "[" + JSON.stringify(name) + "]" : path === "" ? name : path + "." + name;
      return closedObjects(child, below, name, value);
    });
    const isMap = key === "upstreams" || (key === "files" && !Array.isArray(value)) || (key === "client" && parent.dispatches);
    return Array.isArray(value) || isMap ? children : [[path, value], ...children];
  }

  test("an unknown field is rejected in every object of every variant", () => {
    const samples: [string, any, (value: unknown) => () => unknown][] = [
      ["c.json", caseFile(), loadOneCase], ["c.json", fullCase(), loadOneCase],
      ["v.json", vectorFile(), loadOneVector],
      ["events.jsonl", recordEvents(), loadOneRecord],
      ["l.json", ledgerEntry(), loadOneEntry],
    ];
    let checked = 0;
    for (const [name, value, load] of samples) {
      expect(load(value)).not.toThrow();
      for (const [path, object] of closedObjects(value)) {
        object.bogus = 1;
        expectIssues(load(value), [name + ": " + (path === "" ? "" : path + ".") + "bogus: unknown field"]);
        delete object.bogus;
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  test("a missing field is named", () => {
    const parityCase = caseFile();
    delete parityCase.summary;
    delete parityCase.home.config;
    delete parityCase.steps[1].event;
    delete parityCase.steps[3].do;
    expectIssues(loadOneCase(parityCase), [
      /^c\.json: summary: is required/, /^c\.json: home\.config: is required/,
      /^c\.json: steps\[1\]\.event: is required/, /^c\.json: steps\[3\]\.do: is required/,
    ]);
  });

  test("a __proto__ key is rejected instead of being dropped", () => {
    const text = JSON.stringify(caseFile());
    expectIssues(loadOneCase(text.replace("{", '{"__proto__":{},')), ["c.json: __proto__: this key is not allowed"]);
    expectIssues(loadOneCase(text.replace('"files":{', '"files":{"__proto__":{"text":"x"},')), ["c.json: home.files.__proto__: this key is not allowed"]);
  });

  test("a repeated key is rejected, however it is spelled", () => {
    const entry = JSON.stringify(ledgerEntry()).replace('"expires":', '"expires":"phase-1","expires":');
    expectIssues(loadOneEntry(entry), ["l.json: expires: duplicate key"]);
    const escaped = JSON.stringify(vectorFile({ input: { x: 1 } })).replace('"x":1', '"a\\"":[1,"]"],"a\\u0022":1');
    expectIssues(loadOneVector(escaped), ['v.json: input["a\\""]: duplicate key']);
  });

  test("JSON that serde_json reads differently is rejected", () => {
    const withData = (json: string) => JSON.stringify(vectorFile({ input: { x: 1 } })).replace('"x":1', '"n":' + json);
    for (const number of ["9007199254740993", "1000000000000000100", "1152921504606847000", "-1000000000000000100", "18446744073709550000", "9007199254740993.0", "1e30", "1e999", "1.0", "1e3", "-0", "0.10"]) {
      expectIssues(loadOneVector(withData("[0," + number + "]")), [
        "v.json: input.n[1]: number " + number + " is not read the same way in TypeScript and Rust, write it as JSON.stringify does or as a string",
      ]);
    }
    expectIssues(loadOneVector(withData('"\\ud800"')), ["v.json: input.n: contains half of a surrogate pair"]);
    expectIssues(loadOneVector(withData("[".repeat(200) + "]".repeat(200))), ["v.json: input.n[0][0][0][0]: is nested deeper than 100 levels"]);
    const portable = withData('[-9007199254740991,9007199254740992,1000000000000000000,18446744073709552000,-9223372036854776000,1.5e+21,0.1,1e-7,"\\ud83d\\ude00",' + "[".repeat(80) + "]".repeat(80) + "]");
    expect(loadOneVector(portable)()).toHaveLength(1);
  });

  test("broken JSON, broken UTF-8 and an unreadable artifact name the file", () => {
    expectIssues(loadOneCase("{"), [/^c\.json: \(root\): is not valid JSON: /]);
    expectIssues(loadOneCase(Buffer.from([0x22, 0xff, 0x22])), ["c.json: (root): is not valid UTF-8"]);
    expectIssues(loadOneCase("\uFEFF{}"), [/^c\.json: \(root\): is not valid JSON: /]);
    expectIssues(() => loadCases(["nope.json"], { root }), ["nope.json: (root): cannot be read (ENOENT)"]);
    expectIssues(loadOneRecord(Buffer.from([0x22, 0xff, 0x22])), ["events.jsonl: (root): is not valid UTF-8"]);
  });
});

describe("parity harness: duplicate ids", () => {
  test("cases, vectors, records and ledger entries reject an id used twice", () => {
    write("a/c.json", caseFile());
    write("b/c.json", caseFile());
    expectIssues(() => loadCases(["b/c.json", "a/c.json"], { root }), [
      'b/c.json: id: duplicate id "' + CASE_ID + '", already used by the case at a/c.json: id',
    ]);
    write("v1.json", vectorFile());
    write("v2.json", vectorFile());
    expectIssues(() => loadVectors(["v1.json", "v2.json"], { root }), [/^v2\.json: id: duplicate id "wire\.chat/]);
    write("r1.jsonl", lines(recordEvents()));
    write("r2.jsonl", lines(recordEvents()));
    expectIssues(() => loadRecords(["r1.jsonl", "r2.jsonl"], { root }), [/^r2\.jsonl: \[0\]\.runId: duplicate id "run-1\/pool\.d12.*\/ts"/]);
    write("l1.json", ledgerEntry());
    write("l2.json", ledgerEntry({ id: "XD-0001-upstream-reset-detail", cases: ["a.b"] }));
    expectIssues(() => loadLedger(["l1.json", "l2.json"], { root, ...CLOCK }), [/^l2\.json: id: duplicate id "XD-0001/]);
  });

  test("a suite rejects one id used by two kinds", () => {
    const cases = [write("c.json", caseFile())];
    const vectors = [write("v.json", vectorFile({ id: CASE_ID }))];
    expectIssues(() => loadParitySuite({ root, ...CLOCK, cases, vectors }), [
      'v.json: id: duplicate id "' + CASE_ID + '", already used by the case at c.json: id',
    ]);
  });
});

describe("parity harness: referenced files", () => {
  test("a missing file is rejected wherever it is named", () => {
    const parityCase = fullCase();
    parityCase.home = { config: { file: "none.config" }, files: { "a.json": { file: "none.home" } } };
    parityCase.upstreams.anthropic.script[1].reply.body[0].file = "none.reply";
    parityCase.steps[0].request.body = { file: "none.http" };
    parityCase.steps[4].request.body = { file: "none.admin" };
    parityCase.steps[6].message = { file: "none.ws" };
    expectIssues(loadOneCase(parityCase), [
      "c.json: home.config.file: file not found: none.config",
      'c.json: home.files["a.json"].file: file not found: none.home',
      "c.json: upstreams.anthropic.script[1].reply.body[0].file: file not found: none.reply",
      "c.json: steps[0].request.body.file: file not found: none.http",
      "c.json: steps[4].request.body.file: file not found: none.admin",
      "c.json: steps[6].message.file: file not found: none.ws",
    ]);
    const events = recordEvents();
    events[2].body = { file: "none.body", size: 0 };
    events[5].bytes = { file: "none.read", size: 9 };
    expectIssues(loadOneRecord(events), [
      "events.jsonl: [2].body.file: file not found: none.body",
      "events.jsonl: [5].bytes.file: file not found: none.read",
    ]);
  });

  const withConfig = (file: string) => {
    const value = caseFile();
    value.home.config = { file };
    return value;
  };

  test("a directory, a wrong spelling and a path that leaves the root are rejected", () => {
    expectIssues(loadOneCase(withConfig("homes")), ["c.json: home.config.file: is not a regular file: homes"]);
    expectIssues(loadOneCase(withConfig("Bodies/hello.sse")), [/^c\.json: home\.config\.file: file not found/]);
    expectIssues(loadOneCase(withConfig("bodies/hello.sse/x")), ["c.json: home.config.file: file not found: bodies/hello.sse/x"]);
    for (const path of ["../x", "/etc/hosts", "a//b", "./a", "a\\b", "C:/x", ""]) {
      expectIssues(loadOneCase(withConfig(path)), [/^c\.json: home\.config\.file: must be a relative path/]);
    }
    for (const path of ["aux", "a/NUL.txt", "com1.log", "a?b", "a.", "a /b", "a\nb"]) {
      expectIssues(loadOneCase(withConfig(path)), [/^c\.json: home\.config\.file: must be a name that Windows can create/]);
    }
  });

  test.skipIf(process.platform === "win32")("a link out of the root is rejected", () => {
    writeFileSync(join(base, "outside.txt"), "x");
    symlinkSync(join(base, "outside.txt"), join(root, "link.txt"));
    expectIssues(loadOneCase(withConfig("link.txt")), ["c.json: home.config.file: file is outside the load root: link.txt"]);
    mkdirSync(join(root, "cases"));
    symlinkSync(join(root, "bodies"), join(root, "cases", "more"));
    symlinkSync(join(root, "bodies"), join(root, "cases", "again"));
    expectIssues(() => findArtifactFiles("cases", { root }), [
      "cases/again: (root): is neither a regular file nor a directory",
      "cases/more: (root): is neither a regular file nor a directory",
    ]);
  });

  // Root and Windows ignore the missing read permission.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a directory that cannot be listed is reported at the field", () => {
    write("locked/data.bin", RAW);
    chmodSync(join(root, "locked"), 0o311);
    try {
      expectIssues(loadOneCase(withConfig("locked/data.bin")), ["c.json: home.config.file: file cannot be read (EACCES): locked/data.bin"]);
    } finally {
      chmodSync(join(root, "locked"), 0o755);
    }
  });

  test("artifact discovery is sorted and refuses a missing or empty directory", () => {
    write("cases/b/z/case.json", {});
    write("cases/a/case.json", {});
    write("cases/a/data.json", {});
    write("cases/notes.txt", "x");
    expect(findArtifactFiles("cases", { root, name: "case.json" })).toEqual(["cases/a/case.json", "cases/b/z/case.json"]);
    expect(findArtifactFiles("cases", { root })).toEqual(["cases/a/case.json", "cases/a/data.json", "cases/b/z/case.json"]);
    expectIssues(() => findArtifactFiles("cases", { root, name: "events.jsonl" }), ["cases: (root): contains no events.jsonl files"]);
    mkdirSync(join(root, "empty"));
    expectIssues(() => findArtifactFiles("empty", { root }), ["empty: (root): contains no .json files"]);
    expectIssues(() => findArtifactFiles("none", { root }), ["none: (root): directory cannot be read (ENOENT)"]);
    write("upper/Case.JSON", {});
    expectIssues(() => findArtifactFiles("upper", { root, name: "case.json" }), ["upper/Case.JSON: (root): must be spelled in lowercase"]);
  });
});

describe("parity harness: ledger rules", () => {
  test("an entry without an expiry is rejected", () => {
    const { expires, ...entry } = ledgerEntry();
    expectIssues(loadOneEntry(entry), ["l.json: expires: is required: a ledger entry needs an expiry"]);
  });

  test.each([[null], [""], ["never"], ["phase-"], ["phase-18B"], ["phase 18"], ["2027-02-29"], ["2027-13-01"], ["2027-1-5"], ["31/01/2027"], ["2027-01-31T00:00:00Z"], [1_800_000_000]])(
    "the expiry %p is rejected",
    (expires) => {
      expectIssues(loadOneEntry(ledgerEntry({ expires })), [
        "l.json: expires: must be a real calendar date written as YYYY-MM-DD, or a phase such as phase-18",
      ]);
    },
  );

  test("a pending Rust entry needs a date, and every other class takes a date or a phase", () => {
    expectIssues(loadOneEntry(ledgerEntry({ class: "rust-pending" })), ['l.json: expires: must be a date (YYYY-MM-DD) for class "rust-pending"']);
    expect(loadOneEntry(ledgerEntry({ class: "rust-pending", expires: "2027-01-31" }))()).toHaveLength(1);
    for (const kind of ["runtime-text", "platform", "ts-bug-fixed-in-rust", "intentional-change"]) {
      const decision = kind === "intentional-change" ? { decision: "D12" } : {};
      for (const expires of ["phase-18", "phase-18a", "2027-01-31"]) {
        expect(loadOneEntry(ledgerEntry({ class: kind, expires, ...decision }))()).toHaveLength(1);
      }
    }
  });

  test("an expired entry fails the load, after its last UTC day or its last phase", () => {
    const load = (expires: string, now: string, currentPhase: string) => () =>
      loadLedger([write("l.json", ledgerEntry({ expires }))], { root, now: new Date(now), currentPhase });
    const day = "2027-01-10T23:59:59.999Z";
    expect(load("2027-01-10", day, "phase-99")()).toHaveLength(1);
    expectIssues(load("2027-01-10", "2027-01-11T00:00:00.000Z", "phase-1"), ["l.json: expires: expired: 2027-01-10"]);
    for (const [expires, phase] of [["phase-18", "phase-18"], ["phase-18", "phase-9"], ["phase-15b", "phase-15a"], ["phase-15b", "phase-15"]]) {
      expect(load(expires!, day, phase!)(), expires + " in " + phase).toHaveLength(1);
    }
    for (const [expires, phase] of [["phase-18", "phase-19"], ["phase-9", "phase-10"], ["phase-15a", "phase-15b"], ["phase-15", "phase-15a"]]) {
      expectIssues(load(expires!, day, phase!), ["l.json: expires: expired: " + expires]);
    }
    expectIssues(load("2027-01-10", "+275760-09-13T00:00:00.000Z", "phase-1"), ["l.json: expires: expired: 2027-01-10"]);
    expect(load("phase-18", "nonsense", "phase-1")).toThrow(TypeError);
    expect(load("phase-18", day, "18")).toThrow(TypeError);
  });

  test("an entry names one place that may differ", () => {
    for (const where of ["", "client/t1/x"]) expectIssues(loadOneEntry(ledgerEntry({ where })), [/where: must be a JSON Pointer/]);
    expectIssues(loadOneEntry(ledgerEntry({ where: "/client/*/status" })), ["l.json: where: must name one place, wildcards are not allowed"]);
    expectIssues(loadOneEntry(ledgerEntry({ where: "/client/t1" })), ["l.json: where: must name one place inside a result, not a whole section"]);
    for (const where of [
      "/client/t1/usage", "/client/t1/events/-1/data/response/usage/total_tokens", "/client/t1/events/-1/data/usageMetadata/totalTokenCount",
      "/client/t1/terminalCount", "/client/t1/terminal_count", "/client/t1/inputTokens", "/upstream/anthropic/0/headers/authorization", "/state/file:usage.jsonl/newRows", "/state/x/newRows", "/expect/dispatches/0/id",
      "/upstream/anthropic/attempt", "/upstream/anthropic/credential", "/upstream/anthropic/accountId", "/process/mid-turn/processes",
      "/state/after/engineChildren", "/state/after/openUpstreamSockets", "/state/mid-turn/listening", "/state/after/activeTurns",
    ]) {
      expectIssues(loadOneEntry(ledgerEntry({ where })), ["l.json: where: must not cover requests, accounts, terminal event counts, usage or leftover processes"]);
    }
    for (const part of ["after", "body", "rawBody", "bytes", "text", "events", "data", "response", "headers"]) {
      expectIssues(loadOneEntry(ledgerEntry({ where: "/client/t1/" + part })), ["l.json: where: must not end at a whole section or body"]);
    }
  });

  test("names chosen by an author and single fields are not mistaken for protected places", () => {
    for (const where of [
      "/client/attempt2/events/-1/data/response/error/message", "/connections/http:token-refresh/1/content/message", "/upstream/account-b/0/reason", "/upstreams/account-b/0/reason",
      "/client/t1/events/-1/data/delta/text", "/client/t1/events/-1/data/response/output/0/content/0/text",
      "/upstream/anthropic/0/body/messages/0/text", "/connections/http:t1/1/content/value/error/data/text", "/state/values/log/body",
    ]) {
      expect(loadOneEntry(ledgerEntry({ where }))(), where).toHaveLength(1);
    }
  });

  test("a whole body is refused behind an index too", () => {
    for (const where of [
      "/client/t1/events/-1/data", "/client/t1/turns/0/text", "/upstream/anthropic/0/body", "/upstream/anthropic/-1/rawBody", "/upstreams/anthropic/0/body",
      "/upstream/anthropic/requests/0/body", "/upstream/anthropic/0/body/text", "/connections/http:t1/0/body", "/connections/http:t1/1/content/text", "/state/api/body",
    ]) {
      expectIssues(loadOneEntry(ledgerEntry({ where })), ["l.json: where: must not end at a whole section or body"]);
    }
  });

  test("a side can be empty text", () => {
    for (const matches of ["^$", "^(?: detail)?$"]) expect(loadOneEntry(ledgerEntry({ rust: { matches } }))()).toHaveLength(1);
  });

  test("a side is a pattern for one whole string, so it cannot excuse a lost field or an object", () => {
    for (const side of [{ equals: 1 }, { absent: true }]) {
      expectIssues(loadOneEntry(ledgerEntry({ rust: side })), [/^l\.json: rust\.matches: is required/, /^l\.json: rust\.(?:equals|absent): unknown field$/]);
    }
    const side = { matches: "^a|b$" };
    expect(["a", "b"].every((value) => ledgerSideMatches(side, value))).toBe(true);
    expect(["ax", "xb", "", null, undefined, 1, ["a"], { a: "a" }].some((value) => ledgerSideMatches(side, value))).toBe(false);
  });

  test("an entry cannot be dated in the future, whatever the author's time zone", () => {
    expect(loadOneEntry(ledgerEntry({ openedAt: "2027-01-11" }))()).toHaveLength(1);
    expectIssues(loadOneEntry(ledgerEntry({ openedAt: "2027-01-12" })), ["l.json: openedAt: is in the future"]);
  });

  test("an expired entry is reported even when another file is invalid", () => {
    write("l1.json", ledgerEntry({ expires: "phase-1" }));
    write("l2.json", "{");
    expectIssues(() => loadLedger(["l1.json", "l2.json"], { root, ...CLOCK }), [/^l2\.json: \(root\): is not valid JSON/, "l1.json: expires: expired: phase-1"]);
  });

  test("a decision belongs to an intentional change, and to nothing else", () => {
    const message = 'l.json: decision: is required for class "intentional-change" and not allowed for any other';
    expectIssues(loadOneEntry(ledgerEntry({ class: "intentional-change" })), [message]);
    expectIssues(loadOneEntry(ledgerEntry({ decision: "D12" })), [message]);
    expectIssues(loadOneEntry(ledgerEntry({ class: "intentional-change", decision: "we talked about it" })), [
      "l.json: decision: must be the id of a decision record, such as D12",
    ]);
  });

  test("only one entry may cover a place in a case", () => {
    write("l1.json", ledgerEntry({ cases: ["a.b", "c.d"] }));
    write("l2.json", ledgerEntry({ id: "again", cases: ["e.f", "c.d"] }));
    const expected = ['l2.json: cases[1]: entry "xd-0001-upstream-reset-detail" already covers /client/t1/events/-1/data/response/error/message in this case'];
    expectIssues(() => loadLedger(["l1.json", "l2.json"], { root, ...CLOCK }), expected);
    expectIssues(() => loadParitySuite({ root, ...CLOCK, cases: [write("c.json", caseFile())], ledger: ["l1.json", "l2.json"] }), expected);
  });
});

/** [field, bad value, message]. Every message pattern belongs to the rule that must refuse the value. */
type Bad = [string, unknown, RegExp];

/** Loads the value with one field replaced. The error must be one line at or below that field. */
function expectRejected(value: any, load: (value: unknown) => () => unknown, [path, bad, message]: Bad): void {
  const parts = path.split(/[.[\]]+/).filter(Boolean);
  const parent = parts.slice(0, -1).reduce((current, part) => current[part], value);
  parent[parts.at(-1)!] = bad;
  let error: unknown;
  try { load(value)(); } catch (caught) { error = caught; }
  const label = path + " = " + JSON.stringify(bad);
  expect(error, label).toBeInstanceOf(ParityLoadError);
  const issues = (error as ParityLoadError).issues;
  expect(issues.length, label + "\n" + (error as Error).message).toBe(1);
  expect(issues[0]!.message, label).toMatch(message);
  expect(issues[0]!.field.startsWith(path), label + " at " + issues[0]!.field).toBe(true);
}

describe("parity harness: one bad value per rule", () => {
  const ANY = /./;
  const CASES: Bad[] = [
    ["v", 2, ANY],
    ["id", "nodots", /must be lowercase words joined by dots/],
    ["id", "A.b", /must be lowercase words joined by dots/],
    ["id", "a." + "b".repeat(127), /at most 128 characters/],
    ["summary", " ", /must not be blank/],
    ["origin.kind", "guess", ANY],
    ["origin.refs", [""], /must not be blank/],
    ["covers.phase", "", /must not be blank/],
    ["home.config", { json: 1, text: "x" }, /exactly one of json, text, base64, file/],
    ["home.config", [], /exactly one of json, text, base64, file/],
    ["home.config", { base64: "YQ" }, /must be canonical padded base64/],
    ["home.files", { "../a": { text: "x" } }, /must be a relative path/],
    ["home.files", { "Config.json": { text: "x" } }, /conflicts with home\.config/],
    ["home.files", { "a.txt": { text: "x" }, "A.txt": { text: "x" } }, /conflicts with a\.txt/],
    ["home.files", { "\u00e9": { text: "x" }, "e\u0301": { text: "x" } }, /conflicts with \u00e9/],
    ["home.files", { a: { text: "x" }, "a/b": { text: "x" } }, /conflicts with a$/],
    ["home.files", { "a/b": { text: "x" }, A: { text: "x" } }, /conflicts with a\/b/],
    ["time.mode", "fake", ANY],
    ["time.timeZone", "Mars/Base", /must be a time zone name/],
    ["time.timeZone", "asia/seoul", /must be a time zone name/],
    ["time.timeZone", "Asia/SEOUL", /must be a time zone name/],
    ["time.timeZone", "+09:00", /must be a time zone name/],
    ["time.startAt", "2027-01-01T00:00:00.5Z", /must be a UTC time with whole seconds/],
    ["time.startAt", "2027-02-30T00:00:00Z", /must be a UTC time with whole seconds/],
    ["upstreams.anthropic.origin", "https://a.b/c", /must be an http or https origin/],
    ["upstreams.anthropic.origin", "https://a:99999", /must be an http or https origin/],
    ["upstreams.anthropic.origin", "ws://a.b", /must be an http or https origin/],
    ["upstreams.anthropic.script[1].reply.body[1].gate", "a b", /must be 1 to 128 letters/],
    ["upstreams.anthropic.script[0].times", 0, ANY],
    ["upstreams.anthropic.script[0].times", 1.5, ANY],
    ["upstreams.anthropic.script[0].match.method", "TRACE", ANY],
    ["upstreams.anthropic.script[0].match.path", "v1", /must be an origin-relative path/],
    ["upstreams.anthropic.script[0].reply.status", 99, ANY],
    ["upstreams.anthropic.script[0].reply.status", 600, ANY],
    ["upstreams.anthropic.script[0].reply.status", 200.5, ANY],
    ["upstreams.anthropic.script[0].reply.headers[0]", ["a:b", "c"], /must be an HTTP header name/],
    ["upstreams.anthropic.script[0].reply.headers[0]", ["a", "b\r\nc: d"], /must not contain CR, LF or NUL/],
    ["upstreams.anthropic.script[0].reply.headers[0]", ["a"], ANY],
    ["upstreams.anthropic.script[0].reply.end", "maybe", ANY],
    ["upstreams.anthropic.script[1].reply.body[0].until", "delta", /must be a mark such as/],
    ["upstreams.anthropic.script[1].reply.body[2].splitAt", [], /must not be empty/],
    ["upstreams.anthropic.script[1].reply.body[2].splitAt", [0], ANY],
    ["upstreams.anthropic.script[1].reply.body[2].splitAt", [1.5], ANY],
    ["upstreams.anthropic.script[1].reply.body[2].splitAt", [7, 7], /must be in ascending order/],
    ["steps[0].request.path", "//host/x", /must be an origin-relative path/],
    ["steps[0].request.auth", "admin", ANY],
    ["steps[0].request.headers", [["Authorization", "Bearer x"]], /must not contain a credential header/],
    ["steps[0].request.headers", [["X-OpenCodex-API-Key", "x"]], /must not contain a credential header/],
    ["steps[0].request.path", "/v1beta/models?a=1&key=AIza", /must not contain a credential, use auth/],
    ["steps[0].request.path", "/x?a?&%6bEy=AIza", /must not contain a credential, use auth/],
    ["steps[5].path", "/v1/responses?access_token=x", /must not contain a credential, use auth/],
    ...["x-api-key", "x-goog-api-key", "proxy-authorization", "Cookie"].map((name): Bad =>
      ["steps[4].request.headers", [[name, "x"]], /must not contain a credential header/]),
    ["steps[5].headers", [["authorization", "x"]], /must not contain a credential header/],
    ["steps[1].text", "", /must not be empty/],
    ["steps[1].event", "client.sneezed", ANY],
    ["steps[1].of", "t9", /no earlier request step has the id "t9"/],
    ["steps[1].of", "w1", /no earlier request step has the id "w1"/],
    ["steps[4].id", "t1", /duplicate step id "t1"/],
    ["steps[6].of", "t1", /no earlier ws\.open step has the id "t1"/],
    ["steps[7].of", "t1", /no earlier ws\.open step has the id "t1"/],
    ["steps[7].code", 999, ANY],
    ["steps[7].code", 5000, ANY],
    ["steps[7].code", 1000.5, ANY],
    ["steps[9].type", "", /must not be blank/],
    ["steps[10].upstream", "openai", /unknown upstream "openai"/],
    ["steps[10].count", 0, ANY],
    ["steps[10].count", 1.5, ANY],
    ["steps[11].count", 0, ANY],
    ["steps[11].count", 1.5, ANY],
    ["steps[15].ms", 0, ANY],
    ["steps[15].ms", 1.5, ANY],
    ["steps[17].signal", "SIGHUP", ANY],
    ["steps[18].to", "go", ANY],
    ["expect.dispatches[0].upstream", "openai", /unknown upstream "openai"/],
    ["expect.dispatches[1].credential", "acct-c", /no reply of this upstream matches the credential "acct-c"/],
    ["expect.dispatches[1].id", "d1", /duplicate dispatch id "d1"/],
    ["expect.dispatches[1].bodySameAs", "d2", /no earlier dispatch has the id "d2"/],
    ["expect.client.t1.terminal", "", /must not be blank/],
    ["expect.client.t1.terminalCount", -1, ANY],
    ["expect.client.t1.terminalCount", 1.5, ANY],
    ["expect.client.s1", { status: 200 }, /no request step has this id/],
    ["expect.happensBefore[0]", ["t1.delta:Hel", "gate:other"], /names a gate that no reply has/],
    ["expect.happensBefore[0]", ["t1.dleta:Hel", "t1.closed"], /is not a moment that "t1" has/],
    ["expect.happensBefore[0]", ["t1.delta", "t1.closed"], /is not a moment that "t1" has/],
    ["expect.happensBefore[0]", ["d1.head", "t1.closed"], /is not a moment that "d1" has/],
    ["expect.happensBefore", [["t1.closed", "t1.closed"]], /contains a cycle/],
    ["expect.happensBefore", [["t1.sent", "t1.head"], ["d1.request", "t1.sent"], ["t1.head", "d1.request"]], /contains a cycle/],
    ["expect.happensBefore[0]", ["t9.delta", "gate:first-delta-seen"], /names no gate, step or dispatch/],
    ["expect.happensBefore[0]", ["t1", "gate:first-delta-seen"], /names no gate, step or dispatch/],
    ["expect.state[0].read", "usage.jsonl", /must be a file in the engine's home/],
    ["expect.state[0].newRows", -1, ANY],
    ["expect.state[0].newRows", 1.5, ANY],
    ["expect.after.activeTurns", -1, ANY],
    ["expect.after.activeTurns", 0.5, ANY],
    ["expect.after.openUpstreamSockets", -1, ANY],
    ["expect.after.openUpstreamSockets", 0.5, ANY],
    ["expect.after.engineChildren", -1, ANY],
    ["expect.after.engineChildren", 0.5, ANY],
    ["targets.rust", "maybe", ANY],
    ["targets", { ts: "not-applicable", rust: "not-applicable" }, /must include an engine/],
    ["supersedes", ["R05", "R05"], /must not repeat a value/],
    ["supersedes", [CASE_ID], /must not name the case itself/],
    ["platforms", [], /must not be empty/],
    ["platforms", ["linux", "linux"], /must not repeat a value/],
    ["supersedes", ["a b"], /must be 1 to 128 letters/],
  ];
  const VECTORS: Bad[] = [
    ["v", 2, ANY],
    ["id", "Wire.chat", /must be lowercase words joined by dots/],
    ["kernel", "decode", /must be lowercase words joined by dots/],
    ["now", "2026-12-27", /must be a UTC time with whole seconds/],
    ["random", ["1"], /must be 8 lowercase hex digits/],
    ["input", [], /must be a JSON object/],
    ["expect", null, /must be a JSON object/],
    ["byteExact", [""], /must be a JSON Pointer/],
    ["byteExact", ["/a~2"], /must be a JSON Pointer/],
    ["byteExact", ["/a", "/a"], /must not repeat a value/],
    ["adjudication.reason", "", /must not be blank/],
  ];
  const RECORDS: Bad[] = [
    ["[0].runId", "a b", /must be 1 to 128 letters/],
    ["[0].engine", "go", ANY],
    ["[0].engine", "rust", /./],
    ["[0].platform", "beos", ANY],
    ["[0].startedAt", "2027-01-10", /must be a UTC timestamp/],
    ["[0].startedAt", "2027-01-10T11:59:00+09:00", /must be a UTC timestamp/],
    ["[0].commit", "abc", /must be a full lowercase commit SHA/],
    ["[0].binarySha256", "A".repeat(64), /must be 64 lowercase hex digits/],
    ["[0].harnessHash", "abc", /must be 16 lowercase hex digits/],
    ["[1].actor", "client", ANY],
    ["[1].kind", "state.dreams", ANY],
    ["[1].seq", 7, /must be 1, the position of the event/],
    ["[1].tMonoNs", 1.5, ANY],
    ["[0].tMonoNs", -1, ANY],
    ["[1].moment", "later", /must be before, mid-turn, after or snapshot/],
    ["[1].files[0].mode", "600", /must be a file mode of four octal digits/],
    ["[1].files[0].sha256", null, ANY],
    ["[1].files[0].size", -1, ANY],
    ["[3].status", 201, /does not match statusLine/],
    ["[11].status", 99, ANY],
    ["[11].status", 1000, ANY],
    ["[11].status", 200.5, ANY],
    ["[2].body", { base64: "YQ" }, /must be canonical padded base64/],
    ["[2].body", {}, /exactly one of base64, file/],
    ["[2].body.size", 1, /is 1, but the file holds 9 bytes/],
    ["[2].body.size", -1, ANY],
    ["[2].body.size", 9.5, ANY],
    ["[2].body.file", "bodies/hello.sse", ANY],
    ["[5].offset", 8, /must be 9, right after the previous read/],
    ["[5].tMonoNs", 0, /must not be earlier than the previous event/],
    ["[8].attempt", 2, /no open request has this upstream, connection and attempt/],
    ["[9].reason", "no-response", /must not be no-response after a response head/],
    ["[9].terminalCount", 1.5, ANY],
    ["[8].lastByteNs", null, /must be null exactly when firstByteNs is/],
    ["[8].lastByteNs", 0, /must not be earlier than firstByteNs/],
    ["[8].reason", "bored", ANY],
    ["[9].reason", "bored", ANY],
    ["[12].processes[0].pid", 0, ANY],
    ["[12].processes[0].pid", 1.5, ANY],
    ["[12].listening[0].port", 0, ANY],
    ["[12].listening[0].port", 65_536, ANY],
    ["[12].listening[0].port", 80.5, ANY],
    ["[13].message", "fine", /must be null for a completed run/],
    ["[13].outcome", "passed", ANY],
  ];
  const ENTRIES: Bad[] = [
    ["v", 2, ANY],
    ["class", "misc", ANY],
    ["cases", [], /must not be empty/],
    ["cases", ["a.b", "a.b"], /must not repeat a value/],
    ["ts.matches", "^($", /must be a valid regular expression/],
    ["ts.matches", "", /must be a pattern for the whole text/],
    ["ts.matches", "socket error", /must be a pattern for the whole text/],
    ...["^[^]*$", "^[^]+$", "^.*$", "^(?:.|\\n)+$", "^x|[^]*$", "^.{2,}$", "^[ -~]+$", "^[^]{2,100}$"].map((pattern): Bad => ["rust.matches", pattern, /must not match any text/]),
    ["where", "/client/t1/body", /must not end at a whole section or body/],
    ["reason", "", /must not be blank/],
    ["owner", " ", /must not be blank/],
    ["approvedIn", "", /must not be blank/],
    ["openedAt", "2026-02-30", /must be a real calendar date/],
    ["expires", "2026-12-26", /must not be earlier than openedAt/],
  ];

  test("cases", () => { for (const bad of CASES) expectRejected(fullCase(), loadOneCase, bad); });
  test("vectors", () => { for (const bad of VECTORS) expectRejected(vectorFile(), loadOneVector, bad); });
  test("ledger entries", () => { for (const bad of ENTRIES) expectRejected(ledgerEntry(), loadOneEntry, bad); });
  test("records", () => {
    for (const [path, bad, message] of RECORDS) {
      const events = recordEvents();
      if (path === "[0].engine" && bad === "rust") {
        events[0].engine = "rust";
        expectIssues(loadOneRecord(events), ['events.jsonl: [0].binarySha256: is required for engine "rust"']);
      } else if (path === "[2].body.file") {
        events[2].body.file = bad;
        expectIssues(loadOneRecord(events), ["events.jsonl: [2].body.file: must be named after the SHA-256 of its content"]);
      } else {
        expectRejected(events, loadOneRecord, [path, bad, message]);
      }
    }
  });

  test("a clock can only be moved when it is controlled", () => {
    const value = fullCase();
    value.time = { mode: "real", timeZone: "UTC" };
    expectIssues(loadOneCase(value), ['c.json: steps[15].do: needs time.mode "controlled"']);
  });

  test("every gate in a reply is released, and only those", () => {
    const extra = fullCase();
    extra.steps.push({ do: "release", gate: "other" });
    expectIssues(loadOneCase(extra), ['c.json: steps[20].gate: no upstream reply has the gate "other"']);
    const value = caseFile();
    value.steps.splice(2, 1);
    value.expect.happensBefore = [];
    expectIssues(loadOneCase(value), ["c.json: upstreams.anthropic.script[1].reply.body[1].gate: no step releases this gate"]);
  });

  test("a time zone can be any exact name", () => {
    for (const timeZone of ["UTC", "GMT", "Etc/GMT+9", "America/Argentina/Buenos_Aires", "America/Port-au-Prince", "Asia/Calcutta", "Asia/Kolkata"]) {
      expect(loadOneCase(caseFile({ time: { mode: "real", timeZone } }))(), timeZone).toHaveLength(1);
    }
  });

  test("a reply that names no credential answers any of them", () => {
    const value = caseFile();
    delete value.upstreams.anthropic.script[1].match.credential;
    expect(loadOneCase(value)()).toHaveLength(1);
  });

  test("a snapshot is not a request that a step can wait for", () => {
    const value = fullCase();
    value.steps.push({ do: "abort", of: "s1" });
    expectIssues(loadOneCase(value), ['c.json: steps[20].of: no earlier request step has the id "s1"']);
  });

  test("text that explains something is not blank", () => {
    const fields: [any, (value: unknown) => () => unknown, string[]][] = [
      [caseFile(), loadOneCase, ["summary", "origin.license", "origin.behaviours", "covers.endpoint", "covers.client", "covers.adapter", "covers.scenario", "covers.phase"]],
      [vectorFile(), loadOneVector, ["adjudication.oracle", "adjudication.secondOpinion", "adjudication.reason"]],
      [ledgerEntry(), loadOneEntry, ["reason", "owner", "approvedIn"]],
      [recordEvents(), loadOneRecord, [
        "[0].toolchain", "[2].method", "[2].path", "[6].type", "[10].source", "[11].path", "[1].files[0].path", "[1].files[1].path", "[1].files[2].path",
        "[12].processes[0].startTime", "[12].processes[0].executable", "[12].listening[0].address",
        "[12].sockets[0].local", "[12].sockets[0].remote", "[12].sockets[0].state",
      ]],
    ];
    for (const [value, load, paths] of fields) {
      for (const path of paths) expectRejected(structuredClone(value), load, [path, path.endsWith("behaviours") ? [" "] : " ", /must not be blank/]);
    }
  });

  test("a case needs a step", () => {
    const value = caseFile({ steps: [] });
    value.expect = { ...value.expect, client: {}, happensBefore: [] };
    value.upstreams.anthropic.script[1].reply.body = [];
    expectIssues(loadOneCase(value), ["c.json: steps: must not be empty"]);
  });
});

describe("parity harness: whole records", () => {
  const renumber = (events: any[]) => events.map((event, index) => ({ ...event, seq: index, tMonoNs: index }));

  test("a record starts with run.start, ends with run.end and has each once", () => {
    const events = recordEvents();
    expectIssues(loadOneRecord(renumber(events.slice(1))), [/^events\.jsonl: \[0\]\.kind: run\.start must be the first/]);
    expectIssues(loadOneRecord(renumber(events.slice(0, -1))), [/^events\.jsonl: \[12\]\.kind: run\.end must be the last/]);
    expectIssues(loadOneRecord(renumber([events[0], events[0], events[13]])), [/^events\.jsonl: \[1\]\.kind: run\.start must be the first/]);
    expectIssues(loadOneRecord(renumber([events[0], events[13], events[13]])), [/^events\.jsonl: \[1\]\.kind: run\.end must be the last/]);
  });

  test("an empty, cut off or broken file is rejected at its line", () => {
    expectIssues(loadOneRecord(""), ["events.jsonl: (root): must not be empty"]);
    expectIssues(loadOneRecord(lines(recordEvents()).slice(0, -1)), ["events.jsonl: [13]: the last line has no newline, so it may be cut off"]);
    expectIssues(loadOneRecord(lines(recordEvents().slice(0, 2)) + '{"seq":2\n'), [/^events\.jsonl: \[2\]: is not valid JSON/]);
    expectIssues(loadOneRecord(lines(recordEvents()).replace('"seq":1,', '"seq":1,"seq":1,')), ["events.jsonl: [1].seq: duplicate key"]);
  });

  test("the first read of a step starts at offset 0", () => {
    const events = recordEvents();
    events.splice(5, 1);
    events[4].offset = 1;
    expectIssues(loadOneRecord(renumber(events)), ["events.jsonl: [4].offset: must be 0, right after the previous read of this step"]);
  });

  test("a run that did not complete says why", () => {
    const events = recordEvents();
    events[13].outcome = "timed-out";
    expectIssues(loadOneRecord(events), ["events.jsonl: [13].message: must be null for a completed run and explain any other outcome"]);
    events[13].message = " ";
    expectIssues(loadOneRecord(events), ["events.jsonl: [13].message: must not be blank"]);
    events[13].message = "no answer in 10 s";
    expect(loadOneRecord(events)()).toHaveLength(1);
  });

  /** The events at these positions of the sample, renumbered. */
  const pick = (...positions: number[]) => {
    const events = recordEvents();
    return renumber(positions.map((position) => events[position]));
  };

  test("the events of one response cannot contradict each other", () => {
    expect(loadOneRecord(pick(0, 3, 4, 9, 13))()).toHaveLength(1);
    expectIssues(loadOneRecord(pick(0, 3, 3, 9, 13)), ["events.jsonl: [2].kind: comes after the final response head of this step"]);
    expectIssues(loadOneRecord(pick(0, 3, 9, 4, 9, 13)), [
      "events.jsonl: [3].kind: comes after client.closed of the same step",
      "events.jsonl: [4].kind: comes after client.closed of the same step",
    ]);
    expectIssues(loadOneRecord(pick(0, 4, 3, 9, 13)), ["events.jsonl: [1].kind: comes before client.head of the same step"]);
    expectIssues(loadOneRecord(pick(0, 9, 13)), ["events.jsonl: [1].reason: must not be complete without a response head"]);
    const silent = pick(0, 9, 13);
    for (const reason of ["no-response", "client-abort", "reset"]) {
      silent[1].reason = reason;
      expect(loadOneRecord(silent)(), reason).toHaveLength(1);
    }
    const interim = pick(0, 3, 3, 4, 9, 13);
    Object.assign(interim[1], { status: 103, statusLine: "HTTP/1.1 103 Early Hints" });
    expect(loadOneRecord(interim)()).toHaveLength(1);
    Object.assign(interim[1], { status: 101, statusLine: "HTTP/1.1 101 Switching Protocols" });
    expectIssues(loadOneRecord(interim), ["events.jsonl: [2].kind: comes after the final response head of this step"]);
  });

  test("attempts count from 1 for each upstream, and each request ends once", () => {
    expectIssues(loadOneRecord(pick(0, 2, 2, 13)), ["events.jsonl: [2].attempt: must be 2, the next request to this upstream"]);
    const elsewhere = recordEvents();
    elsewhere[8].connection = "c99";
    expectIssues(loadOneRecord(elsewhere), ["events.jsonl: [8].attempt: no open request has this upstream, connection and attempt"]);
    expectIssues(loadOneRecord(pick(0, 2, 8, 8, 13)), ["events.jsonl: [3].attempt: no open request has this upstream, connection and attempt"]);
    for (const attempt of [0, 1.5]) {
      const events = recordEvents();
      events[2].attempt = events[8].attempt = attempt;
      expect(loadOneRecord(events)).toThrow(ParityLoadError);
    }
    const two = pick(0, 2, 2, 8, 13);
    two[2] = { ...two[2], upstream: "openai", connection: "c2" };
    expect(loadOneRecord(two)()).toHaveLength(1);
  });

  test("what an engine did wrong is recorded, not refused", () => {
    const events = recordEvents();
    Object.assign(events[2], { method: "BREW", path: "https://a.b//v1/messages", headers: [["bad name", "a\r\nb"]] });
    Object.assign(events[3], { status: 999, statusLine: "HTTP/1.1 999" });
    events[12].processes[0].executable = events[12].listening[0].pid = events[12].sockets[0].pid = null;
    expect(loadOneRecord(events)()).toHaveLength(1);
  });

  test("a response that sent no byte has no byte times", () => {
    const events = recordEvents();
    events[8].firstByteNs = events[8].lastByteNs = null;
    expect(loadOneRecord(events)()).toHaveLength(1);
  });
});

describe("parity harness: a suite", () => {
  const suite = (input: Partial<Parameters<typeof loadParitySuite>[0]>) => () => loadParitySuite({ root, ...CLOCK, ...input, cases: input.cases ?? [write("c.json", caseFile())] });

  test("a record must fit its case", () => {
    const events = recordEvents();
    for (const event of events) {
      if (event.step) event.step = "t9";
      if (event.upstream) event.upstream = "openai";
    }
    events[7].gate = "other";
    events[10].moment = "snapshot:s9";
    const cases = [write("c.json", caseFile({ targets: { ts: "not-applicable", rust: "supported" }, platforms: ["windows"] }))];
    const records = [write("a.jsonl", lines(events)), write("b.jsonl", lines(recordEvents({ caseId: "a.b" })))];
    const name = 'case "' + CASE_ID + '"';
    expectIssues(suite({ cases, records }), [
      "a.jsonl: [0].engine: " + name + ' does not apply to engine "ts"',
      "a.jsonl: [0].platform: " + name + ' does not run on "linux"',
      "a.jsonl: [2].upstream: " + name + ' has no upstream "openai"',
      ...[3, 4, 5, 6].map((index) => "a.jsonl: [" + index + "].step: " + name + ' has no request step "t9"'),
      "a.jsonl: [7].gate: " + name + ' does not release the gate "other"',
      "a.jsonl: [8].upstream: " + name + ' has no upstream "openai"',
      "a.jsonl: [9].step: " + name + ' has no request step "t9"',
      "a.jsonl: [10].moment: " + name + ' has no snapshotState step for "snapshot:s9"',
      'b.jsonl: [0].caseId: unknown case "a.b"',
    ]);
  });

  test("a ledger entry must fit its cases", () => {
    expectIssues(suite({ ledger: [write("l.json", ledgerEntry())] }), ['l.json: cases[0]: unknown case "responses.r07c_mid_stream_rst"']);
    const cases = [write("c.json", caseFile({ targets: { ts: "supported", rust: "not-applicable" } }))];
    expectIssues(suite({ cases, ledger: [write("l.json", ledgerEntry({ cases: [CASE_ID] }))] }), [
      'l.json: cases[0]: case "' + CASE_ID + '" does not apply to both engines',
    ]);
    expectIssues(suite({ cases, ledger: [write("l.json", ledgerEntry({ cases: [CASE_ID], expires: "phase-1" }))] }), ["l.json: expires: expired: phase-1"]);
  });

  test("a suite needs a case and a valid clock", () => {
    expectIssues(suite({ cases: [] }), [".: cases: must not be empty: a run over no cases would pass"]);
    expect(suite({ currentPhase: "soon" })).toThrow(TypeError);
  });

  test("records can have their own directory, and errors name them apart from the other files", () => {
    const recordRoot = join(base, "out-" + counter);
    mkdirSync(join(recordRoot, "blobs"), { recursive: true });
    writeFileSync(join(recordRoot, RAW_FILE), RAW);
    writeFileSync(join(recordRoot, "c.json"), lines(recordEvents()));
    const recordName = join(recordRoot, "c.json").replaceAll("\\", "/");
    const cases = [write("c.json", fullCase())];
    const [record] = suite({ cases, recordRoot, records: ["c.json"] })().records;
    expect(record!.file).toBe(recordName);
    expect(record!.references[0]!.absolutePath).toBe(join(recordRoot, RAW_FILE));
    writeFileSync(join(recordRoot, "c.json"), "x\n");
    expectIssues(suite({ recordRoot, records: ["c.json"] }), [new RegExp("^" + recordName.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + ": \\[0\\]: is not valid JSON")]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOW_RULES, type AllowRule } from "../../native/ocx-e2e/compare/allowlist";
import { jsonEdits } from "../../native/ocx-e2e/mutate/json-edits";
import { ALL_LIVE_FAULTS, judgeLiveRun, LIVE_FAULTS, PULL_REQUEST_FAULTS, untilStopped, type LiveRun } from "../../native/ocx-e2e/mutate/live";
import { startRelay, type Relay, type RelayFault } from "../../native/ocx-e2e/mutate/relay";
import { RequestReader } from "../../native/ocx-e2e/mutate/request-reader";
import { ReplyEditor, type FrameEdit } from "../../native/ocx-e2e/mutate/reply-editor";
import { parseLiveArgs } from "../../native/ocx-e2e/mutate/run-live";
import { checkTraceMutations, createTraceMutations, MUTATION_KINDS, runMutation, widenEachRule } from "../../native/ocx-e2e/mutate/trace";
import { startUpstreamServer } from "../../native/ocx-e2e/sim/server";
import { compareTraces } from "../../native/ocx-e2e/verifier/comparator";
import { httpRequestJson } from "../../native/ocx-e2e/verifier/client";
import { listHarnessFiles } from "../../native/ocx-e2e/verifier/run-m1";
import { driveTurns } from "../../native/ocx-e2e/verifier/turns";
import { scenario } from "../../native/ocx-e2e/sim/cases";
import { buildBaselineR01Trace, runNegativeControls } from "../../native/ocx-e2e/verifier/negative-controls";
import type { ScenarioTrace } from "../../native/ocx-e2e/verifier/types";

const recording = (run: 0 | 1): ScenarioTrace => ({
  ...buildBaselineR01Trace("ts"),
  assigned: { enginePort: 4100 + run, upstreamPort: 4200 + run, adminToken: "synthetic-admin", packageVersion: "1.0.0" },
  remains: { shutdownProblems: [], upstreamSockets: 0, homeFiles: ["ocx-home/config.json"] },
});
const widened = (id: string, ...at: string[]): AllowRule[] => ALLOW_RULES.map((rule) => (rule.id === id ? { ...rule, at: [...rule.at, ...at] } : rule));

describe("recorded mutations", () => {
  test("every change is reported at its place, and every compared value is changed", () => {
    const { results, problems } = checkTraceMutations(recording(0), recording(1));
    expect(problems).toEqual([]);
    expect(results.length).toBeGreaterThan(200);
    expect(new Set(results.map(({ mutation }) => mutation.kind))).toEqual(new Set(MUTATION_KINDS));
    expect(results.every(({ mismatches }) => mismatches.length > 0)).toBe(true);
  });

  test("the four controls of the native parity job are among them", () => {
    const controls = createTraceMutations(recording(1)).flatMap(({ control }) => control ?? []);
    expect(controls.sort()).toEqual(["NC01", "NC02", "NC03", "NC04"]);
    const reasons = Object.fromEntries(runNegativeControls().map(({ id, rejectedAsExpected, reasons: found }) => [id, rejectedAsExpected ? found.join("\n") : "accepted"]));
    expect(reasons.NC01).toContain("expected textConcat=");
    expect(reasons.NC02).toContain("expected dispatches p1");
    expect(reasons.NC03).toContain("|/client/t1/events/1");
    expect(reasons.NC04).toContain("wrong terminalCount");
  });

  test("two recordings that differ or share their ports prove nothing", () => {
    expect(checkTraceMutations(recording(0), recording(0)).problems).toContain("the two runs did not use different ports");
    const other = recording(1);
    other.management.logs[0]!.totalTokens = 16;
    expect(checkTraceMutations(recording(0), other).problems.join("\n")).toContain("the two runs differ: ");
  });

  test("each rule is noticed when it is widened, and the comparator really loses a difference", () => {
    const results = widenEachRule(recording(0), recording(1));
    expect(results.map(({ ruleId }) => ruleId)).toEqual(ALLOW_RULES.map(({ id }) => id));
    for (const { ruleId, problems, isDifferenceHidden, isShownHere } of results) {
      expect(problems.join("\n"), ruleId).toContain("rule " + ruleId + " covers this place");
      expect(isDifferenceHidden, ruleId).toBe(isShownHere);
      if (isShownHere) expect(problems, ruleId).toContain("the comparator accepts it");
    }
    const shown = ALLOW_RULES.filter((_rule, index) => results[index]!.isShownHere).map(({ check }): string => check);
    expect([...new Set(shown)].sort()).toEqual([
      "build_sha", "clock_ms", "connection", "content_length", "duration", "engine_port", "generated_id", "http_date", "random_uuid", "transfer_encoding", "upstream_port", "uptime",
    ]);
  });

  test.each([
    ["N3-request-id", "/client/*/events/*/data/item_id"],
    ["N4-row-duration", "/management/logs/*/totalTokens"],
    ["N5-connection", "/client/*/headers/*"],
    ["N1-upstream-port", "/upstream/dispatches/*/headers/*/*"],
  ])("the whole check fails when %s also covers %s", (id, place) => {
    expect(checkTraceMutations(recording(0), recording(1), widened(id, place)).problems.join("\n")).toContain("rule " + id + " covers this place");
  });

  test("a value that no change is aimed at is a problem, also when its whole record is deleted", () => {
    const all = createTraceMutations(recording(1));
    const without = (isLeftOut: (pointer: string) => boolean) => {
      const { problems } = checkTraceMutations(recording(0), recording(1), ALLOW_RULES, all.filter(({ kind, pointer }) => kind !== "value" || pointer === null || !isLeftOut(pointer)));
      return problems;
    };
    for (const place of [
      "/client/t1/model", "/client/t1/headers/content-type", "/client/t1/events/3/data/delta", "/client/t1/events/6/data/response/usage/total_tokens", "/client/t1/done",
      "/upstream/dispatches/0/statusSent", "/upstream/dispatches/0/body/input/0/content", "/management/logs/0/closeReason", "/management/isDraining",
    ]) expect(without((pointer) => pointer === place)).toEqual([place + ": no mutation changes this value"]);
    expect(without((pointer) => pointer.startsWith("/client/t1/events/")).length).toBeGreaterThan(40);
  });

  test("a rule for one more place fails, also when the recording does not have the place", () => {
    const place = "/client/*/events/*/data/response/output/*/call_id";
    expect(checkTraceMutations(recording(0), recording(1), widened("N3-request-id", place)).problems)
      .toEqual(["rule N3-request-id: " + place + " is not a known place for a value of the run"]);
  });

  test("a mutation that the comparator misses is a problem", () => {
    const [mutation] = createTraceMutations(recording(1));
    const { result } = runMutation(recording(0), recording(1), { ...mutation!, reasons: ["something else"], apply: () => {} });
    expect(result.problems).toEqual(["the comparator accepts it", 'no mismatch says "something else"']);
  });

  test("a JSON document is changed in one place at a time", () => {
    const edits = jsonEdits('{"a":[1,"x"],"b/c":{}}');
    expect(edits).toEqual([
      { kind: "delete", pointer: "/a", text: '{"b/c":{}}' },
      { kind: "delete", pointer: "/b~1c", text: '{"a":[1,"x"]}' },
      { kind: "key-order", pointer: "/keyOrder/", text: '{"b/c":{},"a":[1,"x"]}' },
      { kind: "value", pointer: "/a/0", text: '{"a":[2,"x"],"b/c":{}}' },
      { kind: "number-format", pointer: "/a/0", text: '{"a":[1.0,"x"],"b/c":{}}' },
      { kind: "value", pointer: "/a/1", text: '{"a":[1,"x~"],"b/c":{}}' },
      { kind: "value", pointer: "/b~1c", text: '{"a":[1,"x"],"b/c":{"added":null}}' },
    ]);
    expect(() => jsonEdits('{ "a": 1 }')).toThrow("Only compact JSON");
  });

  test("the mutation engines are part of the harness hash", () => {
    for (const name of ["trace", "live", "relay"]) expect(listHarnessFiles()).toContain("native/ocx-e2e/mutate/" + name + ".ts");
  });
});

describe("what an engine leaves behind", () => {
  test("only decides between two runs of one engine, and needs both", () => {
    const [first, second] = [recording(0), recording(1)];
    second.remains!.homeFiles = ["ocx-home/config.json", "ocx-home/price-catalog-cache.json"];
    expect(compareTraces(first, second).mismatches).toEqual([]);
    second.remains!.homeFiles.push("ocx-home/more.json");
    expect(compareTraces(first, second).mismatches).toEqual(['[remains] only B left the home file "ocx-home/more.json"']);
    expect(compareTraces(first, { ...second, engine: "rust" }).mismatches).toEqual([]);
    delete second.remains;
    expect(compareTraces(first, second).mismatches).toEqual(["[remains] only one side recorded what the engine left behind"]);
  });
});

const head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
const chunk = (text: string) => Buffer.byteLength(text).toString(16) + "\r\n" + text + "\r\n";
const frame = (text: string) => "data: " + text + "\n\n";
const twice: FrameEdit = { frame: (text) => (text.includes("two") ? [text, text] : [text]) };

describe("the reply editor", () => {
  test("sends a frame as soon as it is complete, so a gate behind it can open", () => {
    const editor = new ReplyEditor(twice);
    expect(editor.push(Buffer.from(head + chunk(frame("one") + "data: tw"))).toString()).toBe(head + chunk(frame("one")));
    expect(editor.push(Buffer.from(chunk("o\n\n"))).toString()).toBe(chunk(frame("two") + frame("two")));
  });

  test("gives the same answer wherever the reads split, also with several answers on a connection", () => {
    const json = "HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\n" + "one\n\ntw";
    const wire = Buffer.from(json + head + chunk(frame("é one")) + chunk(frame("two")) + chunk("rest") + "0\r\nX-Trailer: 1\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n" + json, "utf8");
    const whole = json + head + chunk(frame("é one")) + chunk(frame("two") + frame("two")) + chunk("rest") + "0\r\nX-Trailer: 1\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n" + json;
    for (let size = 1; size <= wire.length; size++) {
      const editor = new ReplyEditor(twice);
      let out = "";
      for (let at = 0; at < wire.length; at += size) out += editor.push(wire.subarray(at, at + size)).toString("latin1");
      expect(Buffer.from(out, "latin1").toString("utf8").replace(chunk(frame("é one")) + chunk(frame("two") + frame("two")) + chunk("rest"), "BODY"), "reads of " + size)
        .toBe(whole.replace(chunk(frame("é one")) + chunk(frame("two") + frame("two")) + chunk("rest"), "BODY"));
    }
  });

  test("holds a body back until its end only when the fault asks for it", () => {
    const editor = new ReplyEditor({ ...twice, isHeldBack: true });
    expect(editor.push(Buffer.from(head + chunk(frame("one")) + chunk(frame("two")))).toString()).toBe(head);
    expect(editor.push(Buffer.from("0\r\n\r\n")).toString()).toBe(chunk(frame("one") + frame("two") + frame("two")) + "0\r\n\r\n");
  });

  test("refuses a stream that it cannot edit", () => {
    expect(() => new ReplyEditor(twice).push(Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 5\r\n\r\n"))).toThrow("chunked");
    expect(() => new ReplyEditor(twice).push(Buffer.from(head + "zz\r\n"))).toThrow("Invalid chunk size");
  });
});

test("the request reader finds every request wherever the reads split", () => {
  const requests = [
    "GET /a HTTP/1.1\r\nHost: x\r\n\r\n", "POST /b HTTP/1.1\r\nContent-Length: 9\r\n\r\nPOST /\r\n\n",
    "POST /c HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nPOST \r\n0\r\nX: 1\r\n\r\n", "POST /d HTTP/1.1\r\nContent-Length: 0\r\n\r\n",
  ];
  const wire = Buffer.from(requests.join(""));
  for (let size = 1; size <= wire.length; size++) {
    const reader = new RequestReader();
    for (let at = 0; at < wire.length; at += size) reader.push(wire.subarray(at, at + size));
    expect([reader.count, reader.method, reader.last()?.toString()], "reads of " + size).toEqual([4, "POST", requests[3]]);
  }
  const reader = new RequestReader();
  expect(reader.last()).toBeNull();
  reader.push(Buffer.from(requests[1]!.slice(0, -1)));
  expect([reader.count, reader.last()]).toEqual([1, null]);
  reader.push(Buffer.from("\n"));
  expect(reader.last()?.toString()).toBe(requests[1]!);
  expect(() => reader.push(Buffer.from("no request\r\n\r\n"))).toThrow("Not a request");
});

describe("the relay", () => {
  const cleanup: (() => Promise<unknown> | void)[] = [];
  afterEach(async () => { for (const end of cleanup.splice(0).reverse()) await end(); });

  /** A server that keeps every POST open, and what has arrived there. */
  async function startTarget() {
    const requests: string[] = [];
    const open = new Set<Socket>();
    const server: Server = createServer((request, response) => {
      requests.push(request.method + " " + request.url);
      request.resume();
      if (request.method === "GET") return void response.end("{}");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame("one"));
    });
    server.on("connection", (socket) => {
      open.add(socket);
      socket.once("close", () => open.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of open) socket.destroy();
    }));
    return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, requests, open };
  }
  async function relayTo(url: string, fault?: RelayFault): Promise<Relay> {
    const relay = await startRelay(url, fault);
    cleanup.push(relay.close);
    return relay;
  }
  async function post(relay: Relay): Promise<Socket> {
    const socket = connect(relay.port, "127.0.0.1");
    socket.on("error", () => {});
    const answered = new Promise<void>((resolve) => socket.once("data", () => resolve()));
    socket.write("POST /p1 HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}");
    await answered;
    return socket;
  }
  /** Ends as soon as the state is reached. The test's own time limit is the only clock. */
  async function until(isReached: () => boolean): Promise<void> {
    while (!isReached()) await Bun.sleep(5);
  }

  test("passes an answer through unchanged and ends the far side with the near one", async () => {
    const target = await startTarget();
    const relay = await relayTo(target.url);
    expect((await httpRequestJson(relay.baseUrl + "/x", { headers: { connection: "close" } })).text).toBe("{}");
    const socket = await post(relay);
    expect(target.open.size).toBeGreaterThan(0);
    socket.destroy();
    await until(() => relay.connections().every(({ isNearOpen, isFarOpen }) => !isNearOpen && !isFarOpen) && target.open.size === 0);
    expect(relay.connections().filter(({ carriedPost }) => carriedPost)).toHaveLength(1);
  });

  test("keeps only the connection of a POST open when it ignores a cancellation, and close() ends it", async () => {
    const target = await startTarget();
    const relay = await relayTo(target.url, { afterClose: { do: "hold" } });
    const read = connect(relay.port, "127.0.0.1");
    read.write("GET /models HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise<void>((resolve) => read.once("data", () => resolve()));
    read.destroy();
    const socket = await post(relay);
    socket.destroy();
    await until(() => relay.connections().every(({ isNearOpen }) => !isNearOpen) && target.open.size === 1);
    expect(relay.connections()).toEqual([
      { carriedPost: false, isNearOpen: false, isFarOpen: false },
      { carriedPost: true, isNearOpen: false, isFarOpen: true },
    ]);
    await relay.close();
    expect(relay.connections().some(({ isFarOpen }) => isFarOpen)).toBe(false);
    await until(() => target.open.size === 0);
  });

  test("recognizes each POST of a connection, also when the reads split its method", async () => {
    const target = await startTarget();
    let posts = 0;
    const relay = await relayTo(target.url, { onPost: () => { posts++; } });
    const socket = connect(relay.port, "127.0.0.1");
    socket.setNoDelay(true);
    const answer = () => new Promise<void>((resolve) => socket.once("data", () => resolve()));
    const first = answer();
    socket.write("GET /POST HTTP/1.1\r\nHost: x\r\n\r\n");
    await first;
    expect(relay.connections()).toEqual([{ carriedPost: false, isNearOpen: true, isFarOpen: true }]);
    const second = answer();
    for (const part of ["P", "OS", "T /p1 HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\n", "POST "]) {
      socket.write(part);
      await Bun.sleep(20);
    }
    await second;
    expect([posts, relay.connections()[0]!.carriedPost]).toEqual([1, true]);
    socket.destroy();
  });

  test("close() does not wait for a delayed cancellation, an idle connection or an open answer", async () => {
    const target = await startTarget();
    const relay = await relayTo(target.url, { afterClose: { do: "delay", ms: 3_600_000 } });
    const canceled = await post(relay);
    canceled.destroy();
    await until(() => relay.connections()[0]!.isNearOpen === false);
    await post(relay);
    connect(relay.port, "127.0.0.1").on("error", () => {});
    await until(() => relay.connections().length === 3);
    await Promise.all([relay.close(), relay.close()]);
    expect(relay.connections().every(({ isNearOpen, isFarOpen }) => !isNearOpen && !isFarOpen)).toBe(true);
    await until(() => target.open.size === 0);
    await expect(httpRequestJson(relay.baseUrl + "/x")).rejects.toThrow();
  });

  test("close() also ends a repeated request that never gets a complete answer", async () => {
    const target = await startTarget();
    const relay = await relayTo(target.url, { isPostRepeated: true });
    const socket = connect(relay.port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write("POST /p1 HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}");
    await until(() => target.requests.length === 2);
    await relay.close();
    expect(target.requests).toEqual(["POST /p1", "POST /p1"]);
    await until(() => target.open.size === 0);
  });

  test("names the reason when it cannot edit an answer, and ends both sides", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream", "content-length": "5" });
      response.end("data:");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    const relay = await relayTo("http://127.0.0.1:" + (server.address() as AddressInfo).port, { editReply: twice });
    await expect(httpRequestJson(relay.baseUrl + "/x")).rejects.toThrow();
    expect(relay.problems).toEqual(["Only a chunked event stream can be edited"]);
  });
});

test("a held answer ends the turn with a gate that opened unseen, and only when a fault run asks for it", async () => {
  const simulator = await startUpstreamServer({ controls: false });
  const relay = await startRelay(simulator.baseUrl, { editReply: { isHeldBack: true, frame: (text) => [text] } });
  // The simulator answers like an engine when the client asks it for its scripted path.
  const front = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (bytes: Buffer) => chunks.push(bytes));
    request.on("end", () => {
      void fetch(relay.baseUrl + "/p1/v1/responses", { method: "POST", body: Buffer.concat(chunks) }).then(async (answer) => {
        response.writeHead(answer.status, { "content-type": "text/event-stream" });
        response.end(await answer.text());
      }).catch(() => response.destroy());
    });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (front.address() as AddressInfo).port;
  try {
    simulator.reset("R01");
    const [turn] = await driveTurns(url, simulator.baseUrl, scenario("R01"), 300, true);
    expect(turn).toMatchObject({ status: 200, firstDeltaBeforeRelease: false, networkError: null });
    expect(turn!.sse!.textConcat).toBe("first second");
    simulator.reset("R01");
    await expect(driveTurns(url, simulator.baseUrl, scenario("R01"), 300)).rejects.toThrow("No client delta before gate r01_completion");
  } finally {
    await relay.close();
    front.closeAllConnections();
    await new Promise<void>((resolve) => front.close(() => resolve()));
    await simulator.close();
  }
});

describe("the live faults", () => {
  test("cover every defect class, with one of each part of a recording on every pull request", () => {
    expect(ALL_LIVE_FAULTS).toEqual([
      "drop-character", "drop-byte", "buffer-until-eof", "duplicate-frame", "extra-terminal-event", "duplicate-upstream-request",
      "ignore-cancellation", "delay-cancellation", "leaked-upstream-socket", "leaked-child", "extra-home-file",
    ]);
    expect([...PULL_REQUEST_FAULTS]).toEqual([
      "drop-character", "buffer-until-eof", "ignore-cancellation", "delay-cancellation", "leaked-child", "extra-home-file",
    ]);
    expect(Object.values(LIVE_FAULTS).every(({ reasons }) => reasons.length > 0)).toBe(true);
  });

  const over = { openConnections: 0, upstreamSockets: 0, activeResponses: 0, unfinishedDispatches: 0 };
  const run = (trace: ScenarioTrace, applied: number): LiveRun => ({
    trace, evidence: { applied, beforeStop: { upstreamConnections: [], upstreamAborted: [], activeResponses: 0 }, afterClose: over, relayProblems: [] },
  });

  test("a fault that did not happen, was not reported or came with something else is not detected", () => {
    expect(judgeLiveRun(null, recording(0), run(recording(1), 0)).problems).toEqual([]);
    expect(judgeLiveRun("extra-home-file", recording(0), run(recording(1), 0)).problems)
      .toEqual(["the fault never happened", 'no mismatch matches /only B left the home file "ocx-home\\/unexpected\\.json"/']);
    const found = recording(1);
    found.remains!.homeFiles.push("ocx-home/unexpected.json");
    expect(judgeLiveRun("extra-home-file", recording(0), run(found, 1)).problems).toEqual([]);
    found.management.isDraining = true;
    expect(judgeLiveRun("extra-home-file", recording(0), run(found, 1)).problems.join()).toMatch(/^unexpected mismatch: R01 .*isDraining/);
    expect(judgeLiveRun(null, recording(0), run(found, 0)).problems).toHaveLength(2);
  });

  test("a connection that outlives the relays or a failed relay is a problem of any run", () => {
    const { trace, evidence } = run(recording(1), 0);
    const left = { ...evidence, afterClose: { ...over, upstreamSockets: 1 }, relayProblems: ["x"] };
    expect(judgeLiveRun(null, recording(0), { trace, evidence: left }).problems).toEqual(["a relay failed: x", "upstreamSockets is 1 after the relays closed"]);
  });

  test("a canceled request is followed to the upstream, with and without the fault", () => {
    const trace = recording(1);
    trace.turns[0]!.abortedByClient = true;
    const judged = (isNearOpen: boolean, isFarOpen: boolean, aborted: boolean, activeResponses: number, id: "ignore-cancellation" | null = null) =>
      judgeLiveRun(id, recording(0), {
        trace, evidence: { applied: 1, relayProblems: [], afterClose: over, beforeStop: { upstreamConnections: [{ carriedPost: true, isNearOpen, isFarOpen }], upstreamAborted: [aborted], activeResponses } },
      }).problems.filter((problem) => !/mismatch/.test(problem));
    expect(judged(false, false, true, 0)).toEqual([]);
    expect(judged(true, true, false, 1)).toEqual([
      "the engine kept the connection of the canceled request open", "the connection to the upstream is open after the cancellation",
      "the upstream did not see the cancellation", "the upstream still answers 1 requests after the cancellation",
    ]);
    expect(judged(false, true, false, 1, "ignore-cancellation")).toEqual([]);
    expect(judged(false, false, true, 0, "ignore-cancellation")).toEqual([
      "the connection to the upstream is closed after the cancellation", "the upstream saw the cancellation", "the upstream still answers 0 requests after the cancellation",
    ]);
  });

  test("a failed stop is left to the comparator only when it is about the processes and the home is gone", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-live-home-"));
    const engine = (homeDir: string, ...shutdownProblems: string[]) =>
      ({ homeDir, remains: () => ({ shutdownProblems, homeFiles: [] }), stop: () => Promise.reject(new Error("unclean")) });
    const run = (target: ReturnType<typeof engine>, isFaulty = true) => untilStopped(target, isFaulty, async () => "done");
    try {
      expect(await run(engine(join(home, "gone"), "sleep was killed"))).toBe("done");
      await expect(run(engine(join(home, "gone"), "sleep was killed"), false)).rejects.toThrow("unclean");
      await expect(run(engine(join(home, "gone")))).rejects.toThrow("unclean");
      await expect(run(engine(home, "sleep was killed"))).rejects.toThrow("unclean");
      await expect(untilStopped(engine(home), true, () => Promise.reject(new Error("body")))).rejects.toThrow(/body[^]*unclean/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the command line names its faults", () => {
    expect(parseLiveArgs([])).toEqual({ faults: ALL_LIVE_FAULTS, outJson: null, allowOpenEgress: false });
    expect(parseLiveArgs(["--faults", "pull-request", "--allow-open-egress", "--out-json", "x"])).toEqual({ faults: PULL_REQUEST_FAULTS, outJson: "x", allowOpenEgress: true });
    expect(parseLiveArgs(["--faults", "drop-byte,drop-byte"]).faults).toEqual(["drop-byte"]);
    expect(parseLiveArgs(["--faults", "pull-request", "--faults", "all"]).faults).toEqual(ALL_LIVE_FAULTS);
    for (const argv of [["--faults"], ["--faults", "nothing"], ["--faults", "toString"], ["--other", "x"], ["--out-json", "--faults"]]) expect(() => parseLiveArgs(argv)).toThrow("Usage");
  });
});

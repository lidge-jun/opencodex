import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareTraces, validateScenarioInvariants } from "./comparator";
import { fetchManagementSnapshot, REPO_ROOT, sendResponsesRequest } from "./engine-runner";
import { runNegativeControls } from "./negative-controls";
import { computeEngineColumns, computeFixtureHash, parseCliArgs, resolveUpstreamSource } from "./run-m1";
import { createSseSpecParser, parseSseBytes, parseSseText } from "./sse-spec-parser";
import { M1_SCENARIOS, type RunsJsonlRow, type ScenarioTrace } from "./types";

function assertSseSpecParser(): void {
  // 1. Mixed CR, LF, CRLF, split CRLF, UTF-8 multibyte + non-BMP split across 1-2 byte chunks,
  //    leading BOM, colonless fields, max-1 leading space removal, spaceless data:{...}, comments.
  const rawWire =
    "\uFEFF" +
    ": comment line ignored\r\n" +
    "event: custom_ev\r" +
    "data:  two-leading-spaces\r\n" +
    "\r\n" +
    "data\n" +
    "\n" +
    'data:{"type":"response.output_text.delta","delta":"한글테스트𐐀🚀"}\r\n\r\n' +
    'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}}\r\r' +
    'data:{"type":"response.output_text.delta","delta":"trun';

  const encoded = new TextEncoder().encode(rawWire);
  const parser = createSseSpecParser();
  for (let i = 0; i < encoded.length; i += 2) {
    parser.push(encoded.subarray(i, Math.min(i + 2, encoded.length)));
  }
  const parsed = parser.finish();

  assert.equal(parsed.hadReplacementChar, false, "UTF-8 split chunks must not produce U+FFFD");
  assert.equal(parsed.events.length, 4, `expected 4 events, got ${parsed.events.length}`);
  assert.equal(parsed.events[0]!.event, "custom_ev");
  assert.equal(parsed.events[0]!.data, " two-leading-spaces", "must strip at most ONE leading space");
  assert.equal(parsed.events[1]!.event, "message");
  assert.equal(parsed.events[1]!.data, "", "colonless `data` must dispatch empty string");
  assert.equal(parsed.events[2]!.effectiveType, "response.output_text.delta");
  assert.equal(parsed.textConcat, "한글테스트𐐀🚀");
  assert.equal(parsed.terminalCount, 1);
  assert.deepEqual(parsed.terminalTuple, {
    type: "response.completed",
    responseStatus: "completed",
    errorCode: null,
    incompleteReason: null,
  });
  assert.deepEqual(parsed.usage, { input_tokens: 3, output_tokens: 4, total_tokens: 7 });
  assert.equal(parsed.hasTrailingTruncatedFrame, true, "unterminated trailing frame must be detected");

  // 2. Split CRLF specifically on exact boundary (`\r` at end of chunk 1, `\n` at start of chunk 2).
  const splitParser = createSseSpecParser();
  const enc = new TextEncoder();
  splitParser.push(enc.encode('data:{"type":"response.output_text.delta","delta":"A"}\r'));
  splitParser.push(enc.encode("\n\r"));
  splitParser.push(enc.encode('\ndata:{"type":"response.completed","response":{"status":"completed"}}\r'));
  splitParser.push(enc.encode("\n\r\n"));
  const splitRes = splitParser.finish();
  assert.equal(splitRes.events.length, 2);
  assert.equal(splitRes.textConcat, "A");
  assert.equal(splitRes.terminalCount, 1);

  // 3. Double terminal event must read through EOF and report terminalCount === 2.
  const dbl = parseSseBytes(
    enc.encode(
      'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n' +
        'data:{"type":"response.completed","response":{"status":"completed"}}\n\n',
    ),
  );
  assert.equal(dbl.terminalCount, 2, "parser MUST read through EOF and collect all terminal events");

  // 4. Both-HTTP-500 must NEVER pass comparison even if identical.
  const make500 = (engine: "ts" | "rust"): ScenarioTrace => ({
    engine,
    scenario: "R01",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 500,
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        sse: null,
        jsonBody: { error: { message: "boom" } },
        rawBodyText: '{"error":{"message":"boom"}}',
        firstDeltaBeforeRelease: false,
        abortedByClient: false,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R01",
      dispatches: [],
      dispatchesByTarget: { p1: 0, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: { activeTurnCount: 0, isDraining: false, logsTotal: 0, logs: [], usageTotals: null },
  });
  const cmp500 = compareTraces(make500("ts"), make500("rust"));
  assert.equal(cmp500.ok, false, "identical HTTP 500 traces must NEVER pass");

  // 5. Exact tuple mismatch must fail (no substring matching).
  const t1 = parseSseText(
    'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded_extra"}}}\n\n',
  );
  assert.notEqual(t1.terminalTuple?.errorCode, "server_is_overloaded");

  // 6. Double leading BOM fed 1 byte at a time must strip ONLY the first BOM.
  const doubleBomBytes = enc.encode('\uFEFF\uFEFFdata: {"type":"response.output_text.delta","delta":"x"}\n\n');
  const bomParser = createSseSpecParser();
  for (let i = 0; i < doubleBomBytes.length; i++) {
    bomParser.push(doubleBomBytes.subarray(i, i + 1));
  }
  const bomRes = bomParser.finish();
  assert.equal(bomRes.events.length, 0, "second consecutive BOM must remain part of field name, not dispatch");

  // 7. Streamed tool deltaArguments kept separate from finalArguments and checked in R02.
  const corruptDeltaSse = parseSseText(
    [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"한글테스트𐐀🚀"}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_r02_1","type":"function_call","call_id":"call_r02_1","name":"utf8_tool","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_r02_1","delta":"{\\"text\\":\\"한글x\\"}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_r02_1","type":"function_call","call_id":"call_r02_1","name":"utf8_tool","arguments":"{\\"text\\":\\"한글𐐀\\"}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r02","status":"completed","output":[],"usage":{"input_tokens":12,"output_tokens":8,"total_tokens":20}}}\n\n',
    ].join(""),
  );
  assert.equal(corruptDeltaSse.functionCalls[0]!.arguments, '{"text":"한글𐐀"}');
  assert.equal(corruptDeltaSse.functionCalls[0]!.deltaArguments, '{"text":"한글x"}');
  const corruptR02Trace: ScenarioTrace = {
    engine: "rust",
    scenario: "R02",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        sse: corruptDeltaSse,
        jsonBody: null,
        rawBodyText: "",
        firstDeltaBeforeRelease: null,
        abortedByClient: false,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R02",
      dispatches: [],
      dispatchesByTarget: { p1: 1, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ status: 200, closeReason: "terminal", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 12, outputTokens: 8, totalTokens: 20, attemptCount: 1 }],
      usageTotals: null,
    },
  };
  assert.ok(
    validateScenarioInvariants(corruptR02Trace).some((e) => e.includes("deltaArguments")),
    "R02 must reject corrupted function_call_arguments.delta even when final arguments match",
  );

  // 8. SSE event name mismatch must fail comparison even with identical JSON effectiveType.
  const makeR01WithEvent = (engine: "ts" | "rust", eventName: string, logsCount = 1): ScenarioTrace => {
    const raw = [
      `event: ${eventName}\ndata: {"type":"response.output_text.delta","delta":"first"}\n\n`,
      `event: ${eventName}\ndata: {"type":"response.output_text.delta","delta":" second"}\n\n`,
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}\n\n',
    ].join("");
    return {
      engine,
      scenario: "R01",
      turns: [
        {
          turnIndex: 0,
          model: "p1/m1",
          status: 200,
          contentType: "text/event-stream; charset=utf-8",
          headers: { "content-type": "text/event-stream; charset=utf-8" },
          sse: parseSseText(raw),
          jsonBody: null,
          rawBodyText: raw,
          firstDeltaBeforeRelease: true,
          abortedByClient: false,
          networkError: null,
          elapsedMs: 1,
        },
      ],
      upstream: {
        scenario: "R01",
        dispatches: [],
        dispatchesByTarget: { p1: 1, p2: 0 },
        gates: { r01_completion: { waiting: false, released: true } },
      },
      management: {
        activeTurnCount: 0,
        isDraining: false,
        logsTotal: logsCount,
        logs: Array.from({ length: logsCount }, () => ({
          status: 200,
          closeReason: "terminal",
          provider: "p1",
          model: "m1",
          requestedModel: "p1/m1",
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          attemptCount: 1,
        })),
        usageTotals: null,
      },
    };
  };
  const evNameDiff = compareTraces(
    makeR01WithEvent("ts", "response.output_text.delta"),
    makeR01WithEvent("rust", "message"),
  );
  assert.equal(evNameDiff.ok, false, "SSE event name mismatch must fail compareTraces");

  // 9. Matching empty /api/logs must fail R01 invariant.
  const emptyLogsCmp = compareTraces(
    makeR01WithEvent("ts", "response.output_text.delta", 0),
    makeR01WithEvent("rust", "response.output_text.delta", 0),
  );
  assert.equal(emptyLogsCmp.ok, false, "empty /api/logs readback must fail R01 even when both engines match");

  // 10. Multi-value rejected combo header ("0, 100" / "99, 10") must fail R05 invariant, while "100" passes.
  const makeR05Trace = (headers: Record<string, string>): ScenarioTrace => ({
    engine: "ts",
    scenario: "R05",
    turns: [
      {
        turnIndex: 0,
        model: "combo/ov",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers,
        sse: parseSseText(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"from-p2"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_p2","status":"completed","output":[],"usage":{"input_tokens":20,"output_tokens":10,"total_tokens":30}}}\n\n',
        ),
        jsonBody: null,
        rawBodyText: "",
        firstDeltaBeforeRelease: null,
        abortedByClient: false,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R05",
      dispatches: [],
      dispatchesByTarget: { p1: 1, p2: 1 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ status: 200, closeReason: "terminal", provider: "p2", model: "m2", requestedModel: "combo/ov", inputTokens: 20, outputTokens: 10, totalTokens: 30, attemptCount: 2 }],
      usageTotals: null,
    },
  });
  assert.equal(validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "100" })).length, 0);
  assert.ok(validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "0, 100" })).length > 0);
  assert.ok(validateScenarioInvariants(makeR05Trace({ "x-codex-primary-used-percent": "99, 10" })).length > 0);

  // 11. R08 turn[0] / turn[2] must require response.completed, rejecting response.failed.
  const failedSse = parseSseText(
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"boom"}}}\n\n',
  );
  const okSse = parseSseText(
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
  );
  const r08BadTrace: ScenarioTrace = {
    engine: "ts",
    scenario: "R08",
    turns: [
      { turnIndex: 0, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: {}, sse: failedSse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, networkError: null, elapsedMs: 1 },
      { turnIndex: 1, model: "p1/m-fail", status: 400, contentType: "application/json", headers: {}, sse: null, jsonBody: { error: { code: "invalid_request" } }, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, networkError: null, elapsedMs: 1 },
      { turnIndex: 2, model: "combo/ov", status: 200, contentType: "text/event-stream", headers: {}, sse: okSse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, networkError: null, elapsedMs: 1 },
    ],
    upstream: {
      scenario: "R08",
      dispatches: [],
      dispatchesByTarget: { p1: 3, p2: 1 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 3,
      logs: [
        { status: 200, closeReason: "terminal", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 100, outputTokens: 40, totalTokens: 140, attemptCount: 1 },
        { status: 400, closeReason: "error", provider: "p1", model: "m-fail", requestedModel: "p1/m-fail", inputTokens: 0, outputTokens: 0, totalTokens: 0, attemptCount: 1 },
        { status: 200, closeReason: "terminal", provider: "p2", model: "m2", requestedModel: "combo/ov", inputTokens: 200, outputTokens: 50, totalTokens: 250, attemptCount: 2 },
      ],
      usageTotals: { requests: 3, sends: 4, settledSends: 4, unresolvedSends: 0, inputTokens: 300, outputTokens: 90, totalTokens: 390 },
    },
  };
  assert.ok(
    validateScenarioInvariants(r08BadTrace).some((e) => e.includes("R08 turn[0]: terminal tuple mismatch")),
    "R08 turn[0] must reject response.failed",
  );

  // 12. R03 turn 2 forwarded tool output tampering must fail invariant.
  const r03Turn1Sse = parseSseText(
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_r03_1","type":"function_call","call_id":"call_r03_1","name":"probe","arguments":""}}\n\n' +
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_r03_1","delta":"{\\"q\\":\\"ok\\"}"}\n\n' +
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_r03_1","type":"function_call","call_id":"call_r03_1","name":"probe","arguments":"{\\"q\\":\\"ok\\"}"}}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":15,"output_tokens":7,"total_tokens":22}}}\n\n',
  );
  const r03Turn2Sse = parseSseText(
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"tool-resumed-ok"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":25,"output_tokens":6,"total_tokens":31}}}\n\n',
  );
  const r03TamperedOutput: ScenarioTrace = {
    engine: "rust",
    scenario: "R03",
    turns: [
      { turnIndex: 0, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: {}, sse: r03Turn1Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, networkError: null, elapsedMs: 1 },
      { turnIndex: 1, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: {}, sse: r03Turn2Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, networkError: null, elapsedMs: 1 },
    ],
    upstream: {
      scenario: "R03",
      dispatchesByTarget: { p1: 2, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
      dispatches: [
        { seq: 1, target: "p1", scenario: "R03", method: "POST", path: "/p1/v1/responses", headers: {}, body: { model: "m1", input: [{ role: "user", content: "r03-turn-1" }] }, startedAtMs: 1, aborted: false, abortedAtMs: null, completed: true, statusSent: 200 },
        {
          seq: 2,
          target: "p1",
          scenario: "R03",
          method: "POST",
          path: "/p1/v1/responses",
          headers: {},
          body: {
            model: "m1",
            input: [
              { role: "user", content: "r03-turn-1" },
              { type: "function_call", call_id: "call_r03_1", name: "probe", arguments: '{"q":"ok"}' },
              { type: "function_call_output", call_id: "call_r03_1", output: "{}" },
            ],
          },
          startedAtMs: 2,
          aborted: false,
          abortedAtMs: null,
          completed: true,
          statusSent: 200,
        },
      ],
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 2,
      logs: [
        { status: 200, closeReason: "terminal", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 15, outputTokens: 7, totalTokens: 22, attemptCount: 1 },
        { status: 200, closeReason: "terminal", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 25, outputTokens: 6, totalTokens: 31, attemptCount: 1 },
      ],
      usageTotals: null,
    },
  };
  assert.ok(
    validateScenarioInvariants(r03TamperedOutput).some((e) => e.includes("output mismatch")),
    "R03 must reject tampered function_call_output.output",
  );

  console.log("[PASS] WHATWG SSE spec parser & strict invariant checks (BOM, deltaArgs, event name, logs, R03 output, R05 headers, R08 tuples)");
}

async function assertCliAndRunnerGuards(): Promise<void> {
  // Missing operands & recognized flags in operand position must throw.
  assert.throws(() => parseCliArgs(["--cases"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--out-jsonl"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--rust-bin"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--run-id", "--out-jsonl"]), /got flag/);
  // Non-flag hyphen values still allowed.
  const dashRunId = parseCliArgs(["--run-id", "-custom-run"]);
  assert.equal(dashRunId.runId, "-custom-run");
  // Shell quoting preserves arguments with spaces.
  const spaced = parseCliArgs(["--out-jsonl", "my results.jsonl", "--upstream-cmd", "bun server.ts --port 0"]);
  assert.ok(spaced.rawCommand.includes("'my results.jsonl'"), `expected quoted out-jsonl in ${spaced.rawCommand}`);
  assert.ok(spaced.rawCommand.includes("'bun server.ts --port 0'"), `expected quoted upstream-cmd in ${spaced.rawCommand}`);
  // Conflicting upstream flags rejected.
  assert.throws(
    () => parseCliArgs(["--upstream-script", "native/ocx-e2e/upstream/server.ts", "--upstream-url", "http://127.0.0.1:9999"]),
    /Conflicting upstream options/,
  );
  // Non-loopback and non-HTTP upstream URLs rejected before health request.
  assert.throws(() => parseCliArgs(["--upstream-url", "http://example.com"]), /loopback/);
  assert.throws(() => parseCliArgs(["--upstream-url", "https://127.0.0.1:9999"]), /http:\/\//);
  // Rust-vs-rust must report ts="NOT_RUN".
  assert.deepEqual(computeEngineColumns("rust", "rust", "PASS", "PASS"), { tsState: "NOT_RUN", rustState: "PASS" });
  // Default fixture hash includes scenarios.ts (differs from server.ts alone) and matches explicit default script.
  const serverOnlyHash = createHash("sha256")
    .update(readFileSync(resolve(REPO_ROOT, "native/ocx-e2e/upstream/server.ts")))
    .digest("hex")
    .slice(0, 16);
  const defaultHash = computeFixtureHash(resolveUpstreamSource({}));
  const explicitDefaultHash = computeFixtureHash(
    resolveUpstreamSource({ upstreamScript: "native/ocx-e2e/upstream/server.ts" }),
  );
  assert.ok(defaultHash && defaultHash !== serverOnlyHash, "default fixture hash must include scenarios.ts");
  assert.equal(defaultHash, explicitDefaultHash);

  // Live loopback check: exact SSE media-type check + wall-clock deadline + Management API 500 rejection.
  const srv = http.createServer((req, res) => {
    if (req.url === "/v1/responses") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { mode?: string };
        if (body.mode === "fake-media-type") {
          res.writeHead(200, { "content-type": 'application/json; profile="text/event-stream"' });
          res.end('data: {"type":"response.completed"}\n\n');
          return;
        }
        if (body.mode === "trickle") {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const iv = setInterval(() => {
            if (res.destroyed || res.writableEnded) {
              clearInterval(iv);
              return;
            }
            res.write(": keepalive\n\n");
          }, 20);
          res.once("close", () => clearInterval(iv));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      return;
    }
    if (req.url === "/api/logs") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "db_down" }));
      return;
    }
    if (req.url === "/api/system/memory") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ activeTurnCount: 0, isDraining: false }));
      return;
    }
    if (req.url?.startsWith("/api/usage")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ summary: { requests: 0, sends: 0, settledSends: 0, unresolvedSends: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", () => resolveListen()));
  const port = (srv.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const fakeMediaTrace = await sendResponsesRequest({
      engineBaseUrl: baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: { mode: "fake-media-type" },
      timeoutMs: 2_000,
    });
    assert.equal(fakeMediaTrace.sse, null, "profile=\"text/event-stream\" must not activate SSE parser");

    const started = Date.now();
    const trickleTrace = await sendResponsesRequest({
      engineBaseUrl: baseUrl,
      turnIndex: 0,
      model: "p1/m1",
      body: { mode: "trickle" },
      timeoutMs: 120,
    });
    const elapsed = Date.now() - started;
    assert.ok(trickleTrace.networkError?.includes("deadline"), `expected wall-clock deadline error, got ${trickleTrace.networkError}`);
    assert.ok(elapsed < 1_000, `wall-clock deadline should bound trickling stream quickly, took ${elapsed}ms`);

    await assert.rejects(
      () =>
        fetchManagementSnapshot(
          { kind: "ts", port, baseUrl, adminToken: "t", homeDir: "", stop: async () => undefined },
          { pollTimeoutMs: 150 },
        ),
      /\/api\/logs/,
    );
  } finally {
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }

  console.log("[PASS] CLI validation, quoting, fixture hash, loopback, exact SSE media type, wall-clock deadline & mgmt 500 rejection");
}

function assertNegativeControls(): void {
  const results = runNegativeControls();
  assert.equal(results.length, 4, "expected 4 negative controls NC01~NC04");
  for (const r of results) {
    assert.equal(
      r.rejectedAsExpected,
      true,
      `${r.id} (${r.description}) FAILED to reject mutated trace! reasons=${JSON.stringify(r.reasons)}`,
    );
    console.log(`[PASS] ${r.id} rejected as expected: ${r.description} -> ${r.reasons[0]}`);
  }
}

async function assertRustMissingBinaryBlocked(tmpDir: string): Promise<void> {
  const outJsonl = join(tmpDir, "rust-blocked.jsonl");
  const proc = Bun.spawn(
    [
      process.execPath,
      "native/ocx-e2e/verifier/run-m1.ts",
      "--engine-a",
      "ts",
      "--engine-b",
      "rust",
      "--cases",
      "R01",
      "--out-jsonl",
      outJsonl,
      "--run-id",
      "self-check-rust-blocked",
    ],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const exitCode = await proc.exited;
  assert.notEqual(exitCode, 0, "rust run without binary MUST exit nonzero (BLOCKED, never SKIP)");
  const lines = readFileSync(outJsonl, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]!) as RunsJsonlRow;
  assert.equal(row.scope, "M1-v1");
  assert.equal(row.id, "R01");
  assert.equal(row.rust, "BLOCKED");
  assert.equal(row.diff, "BLOCKED");
  assert.equal(row.verdict, "BLOCKED");
  console.log(`[PASS] Rust missing-binary gate exited ${exitCode} with verdict=BLOCKED (never SKIP)`);
}

async function assertTsVsTsDeterminism(tmpDir: string): Promise<void> {
  const outJsonl = join(tmpDir, "ts-vs-ts.jsonl");
  const proc = Bun.spawn(
    [
      process.execPath,
      "native/ocx-e2e/verifier/run-m1.ts",
      "--engine-a",
      "ts",
      "--engine-b",
      "ts",
      "--upstream-script",
      "native/ocx-e2e/verifier/test-stub-upstream.ts",
      "--out-jsonl",
      outJsonl,
      "--run-id",
      "self-check-ts-vs-ts",
    ],
    {
      cwd: REPO_ROOT,
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const exitCode = await proc.exited;
  assert.equal(exitCode, 0, `TS-vs-TS M1 run exited with ${exitCode}`);

  const lines = readFileSync(outJsonl, "utf8").trim().split("\n");
  assert.equal(lines.length, M1_SCENARIOS.length, `expected ${M1_SCENARIOS.length} JSONL rows`);
  const rows = lines.map((l) => JSON.parse(l) as RunsJsonlRow);
  for (const expectedId of M1_SCENARIOS) {
    const row = rows.find((r) => r.id === expectedId);
    assert.ok(row, `missing JSONL row for ${expectedId}`);
    assert.equal(row.scope, "M1-v1");
    assert.equal(row.ts, "PASS", `${expectedId} ts=${row.ts} evidence=${row.evidence}`);
    assert.equal(row.diff, "PASS", `${expectedId} diff=${row.diff} evidence=${row.evidence}`);
    assert.equal(row.verdict, "PASS", `${expectedId} verdict=${row.verdict} evidence=${row.evidence}`);
  }
  console.log(`[PASS] TS-vs-TS black-box determinism passed across all ${M1_SCENARIOS.length} M1-v1 scenarios`);
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "ocx-e2e-self-check-"));
  try {
    assertSseSpecParser();
    assertNegativeControls();
    await assertCliAndRunnerGuards();
    await assertRustMissingBinaryBlocked(tmpDir);
    await assertTsVsTsDeterminism(tmpDir);
    console.log("\nALL SELF-CHECKS PASSED (SSE spec + NC01~NC04 + Rust BLOCKED + TS-vs-TS R01~R08)");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareTraces, MAX_R04_ABORT_PROPAGATION_MS, validateScenarioInvariants } from "./comparator";
import {
  createDeltaSentinelWatch,
  createEngineAdminToken,
  createSentinelGateRelease,
  fetchManagementSnapshot,
  formatEngineStartupLogs,
  type GateRelease,
  R07C_RST_SENTINEL,
  REPO_ROOT,
  sendResponsesRequest,
  startUpstream,
} from "./engine-runner";
import { runNegativeControls } from "./negative-controls";
import { requireNamespace } from "../drive/network";
import {
  computeEngineColumns,
  computeFixtureHash,
  computeHarnessHash,
  evaluateRustProvenance,
  parseCliArgs,
  resolveUpstreamSource,
} from "./run-m1";
import { createSseSpecParser, parseSseBytes, parseSseText } from "./sse-spec-parser";
import { M1_SCENARIOS, type RunsJsonlRow, type ScenarioTrace } from "./types";
import { assertWave2Checks } from "./wave2-self-check";

/** For systems without network namespaces. Passed on to the runs below. */
const allowOpenEgress = process.argv.includes("--allow-open-egress");
const OPEN_EGRESS = allowOpenEgress ? ["--allow-open-egress"] : [];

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
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R01",
      activeResponses: 0,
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
        headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": "ocx-r02-1" },
        sse: corruptDeltaSse,
        jsonBody: null,
        rawBodyText: "",
        firstDeltaBeforeRelease: null,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R02",
      activeResponses: 0,
      dispatches: [],
      dispatchesByTarget: { p1: 1, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ requestId: "ocx-r02-1", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 12, outputTokens: 8, totalTokens: 20, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
      usageTotals: null,
    },
  };
  assert.ok(
    validateScenarioInvariants(corruptR02Trace).some((e) => e.includes("deltaArguments")),
    "R02 must reject corrupted function_call_arguments.delta even when final arguments match",
  );

  // 8. SSE event name mismatch must fail comparison even with identical JSON effectiveType.
  const makeR01WithEvent = (
    engine: "ts" | "rust",
    eventName: string | null,
    logsCount = 1,
    opts?: { respId?: string; logReqId?: string; injectMalformed?: boolean },
  ): ScenarioTrace => {
    const evLine = eventName !== null ? `event: ${eventName}\n` : "";
    const respId = opts?.respId ?? "resp_r01";
    const reqId = `ocx-${engine}-r01`;
    const raw = [
      `${evLine}data: {"type":"response.output_text.delta","delta":"first"}\n\n`,
      `${evLine}data: {"type":"response.output_text.delta","delta":" second"}\n\n`,
      ...(opts?.injectMalformed ? ["data: {malformed-json\n\n"] : []),
      `event: response.completed\ndata: {"type":"response.completed","response":{"id":"${respId}","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}\n\n`,
      "data: [DONE]\n\n",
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
          headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": reqId },
          sse: parseSseText(raw),
          jsonBody: null,
          rawBodyText: raw,
          firstDeltaBeforeRelease: true,
          abortedByClient: false,
          clientAbortedAtMs: null,
          abortPropagationMs: null,
          networkError: null,
          elapsedMs: 1,
        },
      ],
      upstream: {
        scenario: "R01",
        activeResponses: 0,
        dispatches: [],
        dispatchesByTarget: { p1: 1, p2: 0 },
        gates: { r01_completion: { waiting: false, released: true } },
      },
      management: {
        activeTurnCount: 0,
        isDraining: false,
        logsTotal: logsCount,
        logs: Array.from({ length: logsCount }, () => ({
          requestId: opts?.logReqId ?? reqId,
          status: 200,
          closeReason: "terminal",
          terminalSource: "upstream",
          provider: "p1",
          model: "m1",
          requestedModel: "p1/m1",
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          attemptCount: 1,
          spendSends: 1,
          spendSettled: 1,
          spendUnresolved: 0,
        })),
        usageTotals: null,
      },
    };
  };
  assert.equal(
    compareTraces(
      makeR01WithEvent("ts", "response.output_text.delta"),
      makeR01WithEvent("rust", "response.output_text.delta"),
    ).ok,
    true,
    "matching R01 traces with distinct random requestIds must pass after structural requestId masking",
  );
  const evNameDiff = compareTraces(
    makeR01WithEvent("ts", "response.output_text.delta"),
    makeR01WithEvent("rust", "message"),
  );
  assert.equal(evNameDiff.ok, false, "SSE event name mismatch must fail compareTraces");
  // P0-E2E-2: explicit `event: message` vs omitted `event:` must fail diff on explicitEvent.
  const explicitEventDiff = compareTraces(
    makeR01WithEvent("ts", "message"),
    makeR01WithEvent("rust", null),
  );
  assert.equal(explicitEventDiff.ok, false, "explicitEvent mismatch must fail compareTraces");
  // P0-E2E-2: malformed JSON frame on normal turn must fail invariant.
  assert.ok(
    validateScenarioInvariants(makeR01WithEvent("ts", "response.output_text.delta", 1, { injectMalformed: true })).some(
      (e) => e.includes("malformed JSON"),
    ),
    "normal turn must reject malformed JSON frames",
  );
  // P0-E2E-2: upstream response ID mangling must fail invariant & diff.
  assert.ok(
    validateScenarioInvariants(makeR01WithEvent("ts", "response.output_text.delta", 1, { respId: "resp_wrong" })).some(
      (e) => e.includes("resp_r01"),
    ),
    "R01 must reject missing/mangled upstream response id",
  );
  // P0-E2E-5: x-opencodex-request-id <-> /api/logs[].requestId mismatch must fail invariant.
  assert.ok(
    validateScenarioInvariants(makeR01WithEvent("ts", "response.output_text.delta", 1, { logReqId: "ocx-wrong-id" })).some(
      (e) => e.includes("requestId"),
    ),
    "requestId mismatch between response header and /api/logs must fail",
  );

  // 9. Matching empty /api/logs must fail R01 invariant.
  const emptyLogsCmp = compareTraces(
    makeR01WithEvent("ts", "response.output_text.delta", 0),
    makeR01WithEvent("rust", "response.output_text.delta", 0),
  );
  assert.equal(emptyLogsCmp.ok, false, "empty /api/logs readback must fail R01 even when both engines match");

  // 10. Multi-value rejected combo header ("0, 100" / "99, 10") & R05 log fields (provider=combo, attemptCount=2, spendSends=2).
  const makeR05Trace = (
    headers: Record<string, string>,
    logOverride?: Partial<ScenarioTrace["management"]["logs"][number]>,
  ): ScenarioTrace => ({
    engine: "ts",
    scenario: "R05",
    turns: [
      {
        turnIndex: 0,
        model: "combo/ov",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "x-opencodex-request-id": "ocx-r05-1", ...headers },
        sse: parseSseText(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"from-p2"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_p2","status":"completed","output":[],"usage":{"input_tokens":20,"output_tokens":10,"total_tokens":30}}}\n\n' +
            "data: [DONE]\n\n",
        ),
        jsonBody: null,
        rawBodyText: "",
        firstDeltaBeforeRelease: null,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R05",
      activeResponses: 0,
      dispatches: [],
      dispatchesByTarget: { p1: 1, p2: 1 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [
        {
          requestId: "ocx-r05-1",
          status: 200,
          closeReason: "terminal",
          terminalSource: "upstream",
          provider: "combo",
          model: "m2",
          requestedModel: "combo/ov",
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          attemptCount: 2,
          spendSends: 2,
          spendSettled: 2,
          spendUnresolved: 0,
          ...logOverride,
        },
      ],
      usageTotals: null,
    },
  });
  assert.equal(validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "100" })).length, 0);
  assert.ok(validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "0, 100" })).length > 0);
  assert.ok(validateScenarioInvariants(makeR05Trace({ "x-codex-primary-used-percent": "99, 10" })).length > 0);
  assert.ok(
    validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "100" }, { spendSends: 1 })).length > 0,
    "R05 must reject spend.sends !== 2",
  );
  assert.ok(
    validateScenarioInvariants(makeR05Trace({ "x-ratelimit-remaining-requests": "100" }, { provider: "p2" })).length > 0,
    "R05 must reject provider !== combo",
  );

  // 11. R08 turn[0] / turn[2] must require response.completed, rejecting response.failed; also reject duplicate requestIds.
  const failedSse = parseSseText(
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"boom"}}}\n\n',
  );
  const okSse = parseSseText(
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r08_p2_4","status":"completed","output":[]}}\n\n',
  );
  const r08BadTrace: ScenarioTrace = {
    engine: "ts",
    scenario: "R08",
    turns: [
      { turnIndex: 0, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r08-1" }, sse: failedSse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
      { turnIndex: 1, model: "p1/m-fail", status: 400, contentType: "application/json", headers: { "x-opencodex-request-id": "ocx-r08-2" }, sse: null, jsonBody: { error: { code: "invalid_request" } }, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
      { turnIndex: 2, model: "combo/ov", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r08-3" }, sse: okSse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
    ],
    upstream: {
      scenario: "R08",
      activeResponses: 0,
      dispatches: [],
      dispatchesByTarget: { p1: 3, p2: 1 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 3,
      logs: [
        { requestId: "ocx-r08-1", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 100, outputTokens: 40, totalTokens: 140, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
        { requestId: "ocx-r08-2", status: 400, closeReason: "non_stream", terminalSource: null, provider: "p1", model: "m-fail", requestedModel: "p1/m-fail", inputTokens: 0, outputTokens: 0, totalTokens: 0, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
        { requestId: "ocx-r08-3", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "combo", model: "m2", requestedModel: "combo/ov", inputTokens: 200, outputTokens: 50, totalTokens: 250, attemptCount: 2, spendSends: 2, spendSettled: 2, spendUnresolved: 0 },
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
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r03_1","status":"completed","output":[],"usage":{"input_tokens":15,"output_tokens":7,"total_tokens":22}}}\n\n' +
      "data: [DONE]\n\n",
  );
  const r03Turn2Sse = parseSseText(
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"tool-resumed-ok"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r03_2","status":"completed","output":[],"usage":{"input_tokens":25,"output_tokens":6,"total_tokens":31}}}\n\n' +
      "data: [DONE]\n\n",
  );
  const r03TamperedOutput: ScenarioTrace = {
    engine: "rust",
    scenario: "R03",
    turns: [
      { turnIndex: 0, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r03-1" }, sse: r03Turn1Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
      { turnIndex: 1, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r03-2" }, sse: r03Turn2Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
    ],
    upstream: {
      scenario: "R03",
      activeResponses: 0,
      dispatchesByTarget: { p1: 2, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
      dispatches: [
        { seq: 1, target: "p1", scenario: "R03", method: "POST", path: "/p1/v1/responses", headers: {}, body: { model: "m1", stream: true, input: [{ role: "user", content: "r03-turn-1" }], tools: [{ type: "function", name: "probe" }] }, startedAtMs: 1, aborted: false, abortedAtMs: null, completed: true, statusSent: 200 },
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
        { requestId: "ocx-r03-1", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 15, outputTokens: 7, totalTokens: 22, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
        { requestId: "ocx-r03-2", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 25, outputTokens: 6, totalTokens: 31, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
      ],
      usageTotals: null,
    },
  };
  assert.ok(
    validateScenarioInvariants(r03TamperedOutput).some((e) => e.includes("output mismatch")),
    "R03 must reject tampered function_call_output.output",
  );

  // 13. P0-E2E-1: extractTerminalTuple must read strictly from payload.response (never flat or top-level error/status/incomplete_details).
  const flatFailed = parseSseText(
    'event: response.failed\ndata: {"type":"response.failed","status":"failed","error":{"code":"server_is_overloaded"}}\n\n',
  );
  assert.deepEqual(flatFailed.terminalTuple, {
    type: "response.failed",
    responseStatus: null,
    errorCode: null,
    incompleteReason: null,
  });
  const topOverridesResp = parseSseText(
    'event: response.failed\ndata: {"type":"response.failed","error":{"code":"server_is_overloaded"},"response":{"status":"failed","error":{"code":"wrong_nested_code"}}}\n\n',
  );
  assert.equal(
    topOverridesResp.terminalTuple?.errorCode,
    "wrong_nested_code",
    "top-level error.code must never shadow payload.response.error.code",
  );
  const flatIncomplete = parseSseText(
    'event: response.incomplete\ndata: {"type":"response.incomplete","status":"incomplete","incomplete_details":{"reason":"adapter_eof"}}\n\n',
  );
  assert.deepEqual(flatIncomplete.terminalTuple, {
    type: "response.incomplete",
    responseStatus: null,
    errorCode: null,
    incompleteReason: null,
  });

  // 14. P0-E2E-8 & P0-E2E-5: R07A/R07B require HTTP 200, text/event-stream, [DONE] immediately after synthetic terminal,
  //     hasTrailingTruncatedFrame===false, terminalSource==="synthetic", and R07B allows at most 1 malformed frame.
  const makeR07ATrace = (rawSse: string, terminalSource = "synthetic", firstDeltaBeforeRelease: boolean | null = true): ScenarioTrace => ({
    engine: "ts",
    scenario: "R07A",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": "ocx-r07a-1" },
        sse: parseSseText(rawSse),
        jsonBody: null,
        rawBodyText: rawSse,
        firstDeltaBeforeRelease,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: { scenario: "R07A", activeResponses: 0, dispatches: [], dispatchesByTarget: { p1: 1, p2: 0 }, gates: { r01_completion: { waiting: false, released: false } } },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ requestId: "ocx-r07a-1", status: 502, closeReason: "terminal", terminalSource, provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
      usageTotals: null,
    },
  });
  const r07aGoodSse =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07a","status":"in_progress"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"before-reset"}\n\n' +
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"upstream_reset"}}}\n\n' +
    "data: [DONE]\n\n";
  const r07aMissingDoneSse = r07aGoodSse.replace("data: [DONE]\n\n", "");
  assert.equal(validateScenarioInvariants(makeR07ATrace(r07aGoodSse)).length, 0);
  assert.ok(
    validateScenarioInvariants(makeR07ATrace(r07aMissingDoneSse)).some((e) => e.includes("[DONE]")),
    "R07A missing [DONE] must fail",
  );
  assert.ok(
    validateScenarioInvariants(makeR07ATrace(r07aGoodSse, "upstream")).some((e) => e.includes("synthetic")),
    "R07A with terminalSource !== synthetic must fail",
  );
  for (const notGated of [false, null]) {
    assert.ok(
      validateScenarioInvariants(makeR07ATrace(r07aGoodSse, "synthetic", notGated)).some((e) => e.includes("firstDeltaBeforeRelease")),
      "R07A whose close was not gated on the client receiving before-reset must fail",
    );
  }

  const makeR07BTrace = (rawSse: string): ScenarioTrace => ({
    engine: "ts",
    scenario: "R07B",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": "ocx-r07b-1" },
        sse: parseSseText(rawSse),
        jsonBody: null,
        rawBodyText: rawSse,
        firstDeltaBeforeRelease: null,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: { scenario: "R07B", activeResponses: 0, dispatches: [], dispatchesByTarget: { p1: 1, p2: 0 }, gates: { r01_completion: { waiting: false, released: false } } },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ requestId: "ocx-r07b-1", status: 502, closeReason: "terminal", terminalSource: "synthetic", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
      usageTotals: null,
    },
  });
  const r07bGoodSse =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07b","status":"in_progress"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"before-eof"}\n\n' +
    'data: {"type":"response.output_text.delta","delta":"trun\n\n' +
    'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"adapter_eof"}}}\n\n' +
    "data: [DONE]\n\n";
  assert.equal(validateScenarioInvariants(makeR07BTrace(r07bGoodSse)).length, 0);
  assert.ok(
    validateScenarioInvariants(makeR07BTrace(`${r07bGoodSse}data: unterminated`)).some((e) => e.includes("trailing truncated")),
    "R07B with trailing truncated frame after [DONE] must fail",
  );
  assert.ok(
    validateScenarioInvariants(makeR07BTrace(r07bGoodSse.replace("data: [DONE]\n\n", ""))).some((e) => e.includes("[DONE]")),
    "R07B missing [DONE] must fail",
  );

  // 15. E2 & E4 checks: external activeResponses leak, R04 abortPropagationMs ceiling, full SSE JSON & upstream header/body diff, R07C invariants.
  const leakedActive = makeR01WithEvent("ts", "response.output_text.delta");
  leakedActive.upstream.activeResponses = 1;
  assert.ok(
    validateScenarioInvariants(leakedActive).some((e) => e.includes("upstream.activeResponses")),
    "external upstream.activeResponses > 0 must fail even when engine claims activeTurnCount===0",
  );

  const r01JsonA = makeR01WithEvent("ts", "response.output_text.delta");
  const r01JsonB = makeR01WithEvent("rust", "response.output_text.delta");
  const r01MutatedRaw = r01JsonB.turns[0]!.rawBodyText.replace('"status":"completed"', '"status":"completed","model":"wrong-model"');
  r01JsonB.turns[0]!.rawBodyText = r01MutatedRaw;
  r01JsonB.turns[0]!.sse = parseSseText(r01MutatedRaw);
  assert.equal(compareTraces(r01JsonA, r01JsonB).ok, false, "full SSE JSON payload diff must catch model divergence");

  const r01ReqA = makeR01WithEvent("ts", "response.output_text.delta");
  const r01ReqB = makeR01WithEvent("rust", "response.output_text.delta");
  r01ReqA.upstream.dispatches = [
    { seq: 1, target: "p1", scenario: "R01", method: "POST", path: "/p1/v1/responses", headers: { authorization: "Bearer synth-key" }, body: { model: "m1", stream: true }, startedAtMs: 1, aborted: false, abortedAtMs: null, completed: true, statusSent: 200 },
  ];
  r01ReqB.upstream.dispatches = [
    { seq: 1, target: "p1", scenario: "R01", method: "POST", path: "/p1/v1/responses", headers: { authorization: "Bearer wrong-key" }, body: { model: "m1", stream: true }, startedAtMs: 1, aborted: false, abortedAtMs: null, completed: true, statusSent: 200 },
  ];
  assert.equal(compareTraces(r01ReqA, r01ReqB).ok, false, "upstream request header diff must catch authorization mismatch");

  const slowAbortR04: ScenarioTrace = {
    engine: "rust",
    scenario: "R04",
    turns: [
      {
        turnIndex: 0,
        model: "combo/ov",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": "ocx-r04-slow" },
        sse: parseSseText(
          'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r04","status":"in_progress"}}\n\n' +
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"abort-me"}\n\n',
        ),
        jsonBody: null,
        rawBodyText: "",
        firstDeltaBeforeRelease: null,
        abortedByClient: true,
        clientAbortedAtMs: 1000,
        abortPropagationMs: MAX_R04_ABORT_PROPAGATION_MS + 500,
        networkError: null,
        elapsedMs: 10,
      },
    ],
    upstream: {
      scenario: "R04",
      activeResponses: 0,
      dispatchesByTarget: { p1: 1, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
      dispatches: [
        { seq: 1, target: "p1", scenario: "R04", method: "POST", path: "/p1/v1/responses", headers: {}, body: {}, startedAtMs: 990, aborted: true, abortedAtMs: 1000 + MAX_R04_ABORT_PROPAGATION_MS + 500, completed: false, statusSent: 200 },
      ],
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ requestId: "ocx-r04-slow", status: 499, closeReason: "client_cancel", terminalSource: null, provider: "combo", model: "m-combo-fail", requestedModel: "combo/ov", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
      usageTotals: null,
    },
  };
  assert.ok(
    validateScenarioInvariants(slowAbortR04).some((e) => e.includes("abortPropagationMs")),
    "R04 delayed abort (2.5s) must fail abortPropagationMs ceiling",
  );

  const r07cGoodSse =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07c","status":"in_progress"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"before-rst"}\n\n' +
    'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"upstream_reset"}}}\n\n' +
    "data: [DONE]\n\n";
  const makeR07CTrace = (rawSse: string, rstInjected = true, firstDeltaBeforeRelease: boolean | null = true): ScenarioTrace => ({
    engine: "ts",
    scenario: "R07C",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": "ocx-r07c-1" },
        sse: parseSseText(rawSse),
        jsonBody: null,
        rawBodyText: rawSse,
        firstDeltaBeforeRelease,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R07C",
      activeResponses: 0,
      dispatches: [
        { seq: 1, target: "p1", scenario: "R07C", method: "POST", path: "/p1/v1/responses", headers: {}, body: { model: "m1" }, startedAtMs: 1, aborted: false, abortedAtMs: null, completed: false, statusSent: 200, rstInjected },
      ],
      dispatchesByTarget: { p1: 1, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [{ requestId: "ocx-r07c-1", status: 502, closeReason: "terminal", terminalSource: "synthetic", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
      usageTotals: null,
    },
  });
  assert.equal(validateScenarioInvariants(makeR07CTrace(r07cGoodSse)).length, 0);
  assert.ok(
    validateScenarioInvariants(makeR07CTrace(r07cGoodSse, false)).some((e) => e.includes("rstInjected")),
    "P1-E3: R07C with rstInjected!==true must fail",
  );
  for (const notGated of [false, null]) {
    assert.ok(
      validateScenarioInvariants(makeR07CTrace(r07cGoodSse, true, notGated)).some((e) => e.includes("firstDeltaBeforeRelease")),
      "R07C whose RST was not gated on the client receiving before-rst must fail",
    );
  }
  assert.ok(
    validateScenarioInvariants(makeR07CTrace(r07cGoodSse.replace("data: [DONE]\n\n", ""))).some((e) => e.includes("[DONE]")),
    "R07C missing [DONE] must fail",
  );
  // The R07C RST gate opens only once the accumulated deltas complete "before-rst": an empty or
  // partial delta first must not release it, and a split sentinel releases on its last piece.
  const releaseIndex = (deltas: string[]): number | null => {
    const watch = createDeltaSentinelWatch(R07C_RST_SENTINEL);
    const raw =
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07c"}}\n\n' +
      deltas
        .map((d) => 'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: "response.output_text.delta", delta: d }) + "\n\n")
        .join("");
    const fired = parseSseText(raw).events.flatMap((ev, i) => (watch(ev) ? [i] : []));
    assert.ok(fired.length <= 1, "the sentinel watch fires at most once");
    return fired[0] ?? null;
  };
  assert.equal(releaseIndex(["before-rst"]), 1);
  assert.equal(releaseIndex(["", "before-rst"]), 2, "an empty delta must not release r07c_rst");
  assert.equal(releaseIndex(["", "bef", "ore-", "rst"]), 4, "a split sentinel releases on its completing piece");
  assert.equal(releaseIndex(["", "before"]), null, "an incomplete sentinel never releases");
  assert.equal(releaseIndex(["before-rst", "again"]), 1);

  // The R07C wiring executeScenario uses: it must release the gate (and record
  // firstDeltaBeforeRelease) only on the completing event, and the fallback must release
  // without that record. A first-delta condition fails these checks.
  const driveR07cRelease = (deltas: string[], runFallback: boolean) => {
    const releasedAt: number[] = [];
    let current = -1;
    const gate: GateRelease = {
      state: { attempted: false, acked: false, error: null },
      trigger: (_abort) => {
        gate.state.attempted = true;
        gate.state.acked = true;
        releasedAt.push(current);
        return Promise.resolve();
      },
      isIdle: () => !gate.state.acked,
    };
    const wiring = createSentinelGateRelease(gate, R07C_RST_SENTINEL);
    const raw = deltas
      .map((d) => 'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: "response.output_text.delta", delta: d }) + "\n\n")
      .join("");
    parseSseText(raw).events.forEach((ev, i) => {
      current = i;
      wiring.onEvent(ev, { abortClient: () => undefined });
    });
    if (runFallback) {
      current = -2;
      // The fake trigger runs synchronously, before onTimeout reaches its first await.
      void wiring.fallbackReleaseAfterMs.onTimeout({ abortClient: () => undefined });
    }
    return { releasedAt, firstDeltaBeforeRelease: wiring.firstDeltaBeforeRelease() };
  };
  assert.deepEqual(driveR07cRelease(["", "bef", "ore-rst"], true), { releasedAt: [2], firstDeltaBeforeRelease: true });
  assert.deepEqual(driveR07cRelease(["", "before-rst"], false), { releasedAt: [1], firstDeltaBeforeRelease: true });
  assert.deepEqual(
    driveR07cRelease(["", "before"], true),
    { releasedAt: [-2], firstDeltaBeforeRelease: false },
    "an incomplete sentinel is released only by the fallback, without firstDeltaBeforeRelease",
  );
  assert.deepEqual(driveR07cRelease([], true), { releasedAt: [-2], firstDeltaBeforeRelease: false });

  // 16. Explicit runtime I/O detail normalization on response.failed (code==="upstream_reset" ONLY).
  const makeR07CWithErrorMsg = (engine: "ts" | "rust", code: string, message: string): ScenarioTrace => {
    const rawSse =
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07c","status":"in_progress"}}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"before-rst"}\n\n' +
      `event: response.failed\ndata: ${JSON.stringify({
        type: "response.failed",
        response: {
          status: "failed",
          error: { type: "upstream_error", code, message },
          last_error: { type: "upstream_error", code, message },
        },
      })}\n\n` +
      "data: [DONE]\n\n";
    return {
      ...makeR07CTrace(rawSse),
      engine,
    };
  };
  const bunResetMsg =
    "Upstream stream terminated unexpectedly: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
  const rustResetMsg =
    "Upstream stream terminated unexpectedly: connection reset by peer (os error 54)";
  assert.equal(
    compareTraces(
      makeR07CWithErrorMsg("ts", "upstream_reset", bunResetMsg),
      makeR07CWithErrorMsg("rust", "upstream_reset", rustResetMsg),
    ).ok,
    true,
    "valid upstream_reset with distinct Bun vs Rust runtime I/O details must normalize and pass",
  );
  // Negative control 1: wrong prefix must NOT be normalized.
  assert.equal(
    compareTraces(
      makeR07CWithErrorMsg("ts", "upstream_reset", bunResetMsg),
      makeR07CWithErrorMsg("rust", "upstream_reset", "Socket reset: connection reset by peer"),
    ).ok,
    false,
    "upstream_reset message without exact required prefix must NOT be normalized",
  );
  // Negative control 2: empty detail after prefix (or bare prefix without colon/space) must NOT be normalized.
  assert.equal(
    compareTraces(
      makeR07CWithErrorMsg("ts", "upstream_reset", bunResetMsg),
      makeR07CWithErrorMsg("rust", "upstream_reset", "Upstream stream terminated unexpectedly: "),
    ).ok,
    false,
    "upstream_reset message with empty detail after prefix must NOT be normalized",
  );
  assert.equal(
    compareTraces(
      makeR07CWithErrorMsg("ts", "upstream_reset", bunResetMsg),
      makeR07CWithErrorMsg("rust", "upstream_reset", "Upstream stream terminated unexpectedly"),
    ).ok,
    false,
    "upstream_reset message without trailing detail must NOT be normalized",
  );
  // Negative control 3: non-upstream_reset code must NOT be normalized (even with matching prefix).
  const makeR06WithErrorMsg = (engine: "ts" | "rust", message: string): ScenarioTrace => {
    const rawSse =
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r06","status":"in_progress"}}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n' +
      `event: response.failed\ndata: ${JSON.stringify({
        type: "response.failed",
        response: {
          status: "failed",
          error: { type: "server_error", code: "server_is_overloaded", message },
          last_error: { type: "server_error", code: "server_is_overloaded", message },
        },
      })}\n\n` +
      "data: [DONE]\n\n";
    return {
      engine,
      scenario: "R06",
      turns: [
        {
          turnIndex: 0,
          model: "combo/ov",
          status: 200,
          contentType: "text/event-stream; charset=utf-8",
          headers: { "content-type": "text/event-stream; charset=utf-8", "x-opencodex-request-id": `ocx-r06-${engine}` },
          sse: parseSseText(rawSse),
          jsonBody: null,
          rawBodyText: rawSse,
          firstDeltaBeforeRelease: null,
          abortedByClient: false,
          clientAbortedAtMs: null,
          abortPropagationMs: null,
          networkError: null,
          elapsedMs: 1,
        },
      ],
      upstream: { scenario: "R06", activeResponses: 0, dispatches: [], dispatchesByTarget: { p1: 1, p2: 0 }, gates: { r01_completion: { waiting: false, released: false } } },
      management: {
        activeTurnCount: 0,
        isDraining: false,
        logsTotal: 1,
        logs: [{ requestId: `ocx-r06-${engine}`, status: 503, closeReason: "terminal", terminalSource: "synthetic", provider: "combo", model: "m-combo-fail", requestedModel: "combo/ov", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 }],
        usageTotals: null,
      },
    };
  };
  assert.equal(
    compareTraces(
      makeR06WithErrorMsg("ts", bunResetMsg),
      makeR06WithErrorMsg("rust", rustResetMsg),
    ).ok,
    false,
    "non-upstream_reset error code must NOT normalize message detail",
  );

  // P1-E1 negative controls: secrets, panic/TODO, HTTP 401/403 (no I/O token), control chars, >256 chars, error!=last_error.
  const forbiddenResetMsgs = [
    "Upstream stream terminated unexpectedly: socket closed Bearer secret-tok",
    "Upstream stream terminated unexpectedly: connection reset sk-live1234",
    "Upstream stream terminated unexpectedly: stream panic at src/main.rs:10",
    "Upstream stream terminated unexpectedly: TODO socket reset",
    "Upstream stream terminated unexpectedly: connection closed token=abc",
    "Upstream stream terminated unexpectedly: HTTP 401 Unauthorized",
    "Upstream stream terminated unexpectedly: 403 Forbidden",
    "Upstream stream terminated unexpectedly: socket closed\ninjected",
    `Upstream stream terminated unexpectedly: socket ${"x".repeat(260)}`,
  ];
  for (const badMsg of forbiddenResetMsgs) {
    assert.equal(
      compareTraces(
        makeR07CWithErrorMsg("ts", "upstream_reset", bunResetMsg),
        makeR07CWithErrorMsg("rust", "upstream_reset", badMsg),
      ).ok,
      false,
      `P1-E1: forbidden/non-IO detail must NOT normalize: ${JSON.stringify(badMsg.slice(0, 80))}`,
    );
  }
  // error.message !== last_error.message must NOT normalize and must fail invariant.
  const mismatchedErrorLastErrorSse =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r07c","status":"in_progress"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"before-rst"}\n\n' +
    `event: response.failed\ndata: ${JSON.stringify({
      type: "response.failed",
      response: {
        status: "failed",
        error: { type: "upstream_error", code: "upstream_reset", message: bunResetMsg },
        last_error: { type: "upstream_error", code: "upstream_reset", message: rustResetMsg },
      },
    })}\n\n` +
    "data: [DONE]\n\n";
  assert.ok(
    validateScenarioInvariants(makeR07CTrace(mismatchedErrorLastErrorSse)).some((e) => e.includes("last_error.message")),
    "P1-E1: error.message !== last_error.message must fail invariant",
  );

  // P1-E5 negative controls: R08 standalone textConcat, per-turn usage, and turn 1 invalid_request error code.
  const makeGoodR08 = (opts?: {
    t0Text?: string;
    t0OutTokens?: number;
    t1ErrCode?: string;
    t2Text?: string;
    t2InTokens?: number;
  }): ScenarioTrace => {
    const t0Text = opts?.t0Text ?? "r08-p1-ok";
    const t0Out = opts?.t0OutTokens ?? 40;
    const t2Text = opts?.t2Text ?? "r08-p2-ok";
    const t2In = opts?.t2InTokens ?? 200;
    const t0Sse = parseSseText(
      `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":${JSON.stringify(t0Text)}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r08_p1_1","status":"completed","output":[],"usage":{"input_tokens":100,"output_tokens":${t0Out},"total_tokens":${100 + t0Out}}}}\n\n` +
        "data: [DONE]\n\n",
    );
    const t2Sse = parseSseText(
      `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":${JSON.stringify(t2Text)}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r08_p2_4","status":"completed","output":[],"usage":{"input_tokens":${t2In},"output_tokens":50,"total_tokens":${t2In + 50}}}}\n\n` +
        "data: [DONE]\n\n",
    );
    return {
      engine: "ts",
      scenario: "R08",
      turns: [
        { turnIndex: 0, model: "p1/m1", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r08-1" }, sse: t0Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
        { turnIndex: 1, model: "p1/m-fail", status: 400, contentType: "application/json", headers: { "x-opencodex-request-id": "ocx-r08-2" }, sse: null, jsonBody: { error: { type: "invalid_request_error", code: opts?.t1ErrCode ?? "invalid_request", message: "synthetic 400" } }, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
        { turnIndex: 2, model: "combo/ov", status: 200, contentType: "text/event-stream", headers: { "x-opencodex-request-id": "ocx-r08-3" }, sse: t2Sse, jsonBody: null, rawBodyText: "", firstDeltaBeforeRelease: null, abortedByClient: false, clientAbortedAtMs: null, abortPropagationMs: null, networkError: null, elapsedMs: 1 },
      ],
      upstream: { scenario: "R08", activeResponses: 0, dispatches: [], dispatchesByTarget: { p1: 3, p2: 1 }, gates: { r01_completion: { waiting: false, released: false } } },
      management: {
        activeTurnCount: 0,
        isDraining: false,
        logsTotal: 3,
        logs: [
          { requestId: "ocx-r08-1", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "p1", model: "m1", requestedModel: "p1/m1", inputTokens: 100, outputTokens: t0Out, totalTokens: 100 + t0Out, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
          { requestId: "ocx-r08-2", status: 400, closeReason: "non_stream", terminalSource: null, provider: "p1", model: "m-fail", requestedModel: "p1/m-fail", inputTokens: null, outputTokens: null, totalTokens: null, attemptCount: 1, spendSends: 1, spendSettled: 1, spendUnresolved: 0 },
          { requestId: "ocx-r08-3", status: 200, closeReason: "terminal", terminalSource: "upstream", provider: "combo", model: "m2", requestedModel: "combo/ov", inputTokens: t2In, outputTokens: 50, totalTokens: t2In + 50, attemptCount: 2, spendSends: 2, spendSettled: 2, spendUnresolved: 0 },
        ],
        usageTotals: { requests: 3, sends: 4, settledSends: 4, unresolvedSends: 0, inputTokens: 300, outputTokens: 90, totalTokens: 390 },
      },
    };
  };
  assert.equal(validateScenarioInvariants(makeGoodR08()).length, 0);
  assert.ok(validateScenarioInvariants(makeGoodR08({ t0Text: "wrong" })).some((e) => e.includes("r08-p1-ok")));
  assert.ok(validateScenarioInvariants(makeGoodR08({ t0OutTokens: 1 })).some((e) => e.includes("R08 turn[0]: unexpected SSE usage")));
  assert.ok(validateScenarioInvariants(makeGoodR08({ t1ErrCode: "bad_code" })).some((e) => e.includes("invalid_request")));
  assert.ok(validateScenarioInvariants(makeGoodR08({ t2Text: "wrong" })).some((e) => e.includes("r08-p2-ok")));
  assert.ok(validateScenarioInvariants(makeGoodR08({ t2InTokens: 1 })).some((e) => e.includes("R08 turn[2]: unexpected SSE usage")));

  // CodeRabbit R2 #5: invalid/null timestamp must NOT be masked to "<ts>", while two valid timestamps match.
  const tsValidA = makeR01WithEvent("ts", "response.output_text.delta");
  const tsValidB = makeR01WithEvent("rust", "response.output_text.delta");
  const tsNullB = makeR01WithEvent("rust", "response.output_text.delta");
  tsValidA.turns[0]!.sse = parseSseText(tsValidA.turns[0]!.rawBodyText.replace('"status":"completed"', '"status":"completed","created_at":1700000001'));
  tsValidB.turns[0]!.sse = parseSseText(tsValidB.turns[0]!.rawBodyText.replace('"status":"completed"', '"status":"completed","created_at":1700000999'));
  tsNullB.turns[0]!.sse = parseSseText(tsNullB.turns[0]!.rawBodyText.replace('"status":"completed"', '"status":"completed","created_at":null'));
  assert.equal(compareTraces(tsValidA, tsValidB).ok, true, "two valid numeric timestamps must compare equal");
  assert.equal(compareTraces(tsValidA, tsNullB).ok, false, "R2 #5: null created_at must NOT be masked to <ts>");

  // CodeRabbit R2 #6: data: {"type":"[DONE]"} must NOT satisfy [DONE] sentinel check.
  const fakeDoneJson = r07cGoodSse.replace("data: [DONE]\n\n", 'data: {"type":"[DONE]"}\n\n');
  assert.ok(
    validateScenarioInvariants(makeR07CTrace(fakeDoneJson)).some((e) => e.includes("[DONE] sentinel")),
    "R2 #6: JSON type=[DONE] must NOT pass [DONE] sentinel check",
  );

  // CodeRabbit R2 #7: SSE id: and retry: differences must fail compareTraces.
  const sseIdA = makeR01WithEvent("ts", "response.output_text.delta");
  const sseIdB = makeR01WithEvent("rust", "response.output_text.delta");
  sseIdA.turns[0]!.sse = parseSseText(`id: cursor-a\nretry: 1000\n${sseIdA.turns[0]!.rawBodyText}`);
  sseIdB.turns[0]!.sse = parseSseText(`id: cursor-b\nretry: 1000\n${sseIdB.turns[0]!.rawBodyText}`);
  assert.equal(compareTraces(sseIdA, sseIdB).ok, false, "R2 #7: SSE id: mismatch must fail compareTraces");
  const sseRetryB = makeR01WithEvent("rust", "response.output_text.delta");
  sseRetryB.turns[0]!.sse = parseSseText(`id: cursor-a\nretry: 2500\n${sseRetryB.turns[0]!.rawBodyText}`);
  assert.equal(compareTraces(sseIdA, sseRetryB).ok, false, "R2 #7: SSE retry: mismatch must fail compareTraces");

  // CodeRabbit R2 #8: non-SSE response with failed JSON parse must compare rawBodyText.
  const rawBodyA = makeGoodR08();
  const rawBodyB = makeGoodR08();
  rawBodyA.turns[1]!.jsonBody = null;
  rawBodyA.turns[1]!.rawBodyText = "";
  rawBodyB.turns[1]!.jsonBody = null;
  rawBodyB.turns[1]!.rawBodyText = "bad request";
  assert.ok(
    compareTraces(rawBodyA, rawBodyB).mismatches.some((m) => m.includes("nonSseRawBody")),
    "R2 #8: differing non-SSE rawBodyText when jsonBody===null must produce diff mismatch",
  );

  // CodeRabbit R2 #9: non-null networkError (e.g. client deadline after [DONE]) must fail per-turn invariant.
  const deadlineHit = makeR01WithEvent("ts", "response.output_text.delta");
  deadlineHit.turns[0]!.networkError = "request deadline exceeded after 20000ms";
  assert.ok(
    validateScenarioInvariants(deadlineHit).some((e) => e.includes("client transport error")),
    "R2 #9: non-null networkError must fail per-turn invariant",
  );

  // CodeRabbit R2 #12: sseParser.push with onEvent returning false stops immediately inside same chunk.
  const abortChunkParser = createSseSpecParser();
  const combinedChunk = enc.encode(
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"abort-me"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r04","status":"completed"}}\n\n',
  );
  abortChunkParser.push(combinedChunk, (ev) => {
    if (ev.effectiveType === "response.output_text.delta") return false;
  });
  const abortChunkRes = abortChunkParser.finish();
  assert.equal(abortChunkRes.events.length, 1, "R2 #12: parser must stop at cancelling event within same chunk");
  assert.equal(abortChunkRes.terminalCount, 0, "R2 #12: later terminal frame in same chunk must not be recorded");

  // CodeRabbit R2 #14: function_call_arguments.delta/.done without IDs resolves by output_index before last-call fallback.
  const multiFnSse = parseSseText(
    [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_0","type":"function_call","call_id":"call_0","name":"fn0","arguments":""}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"fn1","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"k\\":0}"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","output_index":0,"arguments":"{\\"k\\":0}"}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"k\\":1}"}\n\n',
    ].join(""),
  );
  assert.equal(multiFnSse.functionCalls[0]!.deltaArguments, '{"k":0}', "R2 #14: output_index=0 delta must attach to fc_0");
  assert.equal(multiFnSse.functionCalls[0]!.finalArguments, '{"k":0}', "R2 #14: output_index=0 done must attach to fc_0");
  assert.equal(multiFnSse.functionCalls[1]!.deltaArguments, '{"k":1}', "R2 #14: output_index=1 delta must attach to fc_1");

  console.log("[PASS] WHATWG SSE spec parser & strict CodeRabbit R2/Audit-2/D002/Audit-1 invariant checks");
}

async function assertCliAndRunnerGuards(): Promise<void> {
  const first = createEngineAdminToken();
  const second = createEngineAdminToken();
  assert.ok([first, second].every((token) => /^[0-9a-f]{64}$/.test(token)), "expected 32-byte engine credentials");
  assert.ok(first !== second, "each engine needs an independent management credential");
  const diagnostic = formatEngineStartupLogs({
    stdout: ["ready ", first.slice(0, 12), first.slice(12)],
    stderr: [first.slice(0, 57), first.slice(57), " failed ", first],
  }, first);
  assert.ok(diagnostic === "[stdout] ready [redacted]\n[stderr] [redacted] failed [redacted]",
    "redact credentials across reads on both pipes without losing diagnostics");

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
  assert.equal(computeHarnessHash().length, 16);

  // E1 / P1-E4 fail-closed provenance unit checks (40-hex candidateSha required, buildDirty !== false is STALE).
  const sha40A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const sha40B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  assert.equal(evaluateRustProvenance({ buildSha: null, buildDirty: false, candidateSha: sha40A, allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40B, buildDirty: false, candidateSha: sha40A, allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40A, buildDirty: true, candidateSha: sha40A, allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40A, buildDirty: null, candidateSha: sha40A, allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40A, buildDirty: false, candidateSha: null, allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40A, buildDirty: false, candidateSha: "not-a-40-hex-sha", allowStale: false }).stale, true);
  assert.equal(evaluateRustProvenance({ buildSha: sha40A, buildDirty: false, candidateSha: sha40A, allowStale: false }).stale, false);
  assert.equal(evaluateRustProvenance({ buildSha: sha40B, buildDirty: null, candidateSha: null, allowStale: true }).stale, false);
  assert.equal(parseCliArgs(["--allow-stale-rust-bin"]).allowStaleRustBin, true);
  assert.equal(parseCliArgs([]).allowStaleRustBin, false);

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
          { kind: "ts", port, baseUrl, adminToken: "t", homeDir: "", buildSha: null, buildDirty: null, stop: async () => undefined },
          { pollTimeoutMs: 150 },
        ),
      /\/api\/logs/,
    );
  } finally {
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }

  // P1-E2 live check: /api/usage alias `totals` (without canonical `summary`) must be rejected, and snake_case log usage must NOT fall back.
  let usageMode: "totals-alias" | "canonical" = "totals-alias";
  const aliasSrv = http.createServer((req, res) => {
    if (req.url === "/api/system/memory") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ activeTurnCount: 0, isDraining: false }));
      return;
    }
    if (req.url === "/api/logs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          logs: [
            {
              requestId: "ocx-snake-1",
              status: 200,
              closeReason: "terminal",
              provider: "p1",
              model: "m1",
              requestedModel: "p1/m1",
              usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
              attempts: [{}],
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/usage")) {
      res.writeHead(200, { "content-type": "application/json" });
      const payload = { requests: 1, sends: 1, settledSends: 1, unresolvedSends: 0, inputTokens: 100, outputTokens: 40, totalTokens: 140 };
      res.end(JSON.stringify(usageMode === "totals-alias" ? { totals: payload } : { summary: payload }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => aliasSrv.listen(0, "127.0.0.1", () => resolveListen()));
  const aliasPort = (aliasSrv.address() as AddressInfo).port;
  const aliasBase = `http://127.0.0.1:${aliasPort}`;
  try {
    await assert.rejects(
      () =>
        fetchManagementSnapshot(
          { kind: "ts", port: aliasPort, baseUrl: aliasBase, adminToken: "t", homeDir: "", buildSha: null, buildDirty: null, stop: async () => undefined },
          { pollTimeoutMs: 120 },
        ),
      /\/api\/usage/,
    );
    usageMode = "canonical";
    const snap = await fetchManagementSnapshot(
      { kind: "ts", port: aliasPort, baseUrl: aliasBase, adminToken: "t", homeDir: "", buildSha: null, buildDirty: null, stop: async () => undefined },
      { pollTimeoutMs: 200 },
    );
    assert.equal(snap.logs[0]!.inputTokens, null, "P1-E2: snake_case input_tokens must NOT be accepted silently");
    assert.equal(snap.logs[0]!.outputTokens, null, "P1-E2: snake_case output_tokens must NOT be accepted silently");
    assert.equal(snap.logs[0]!.totalTokens, null, "P1-E2: snake_case total_tokens must NOT be accepted silently");
  } finally {
    await new Promise<void>((resolveClose) => aliasSrv.close(() => resolveClose()));
  }

  // CodeRabbit R2 #11: spawned READY payload with spoofed userinfo loopback prefix must be rejected.
  await assert.rejects(
    () =>
      startUpstream({
        allowOpenEgress,
        upstreamCmd: `printf 'READY {"port":80,"baseUrl":"http://127.0.0.1:80@example.com"}\\n'`,
      }),
    /must not embed credentials|loopback/i,
  );

  // CodeRabbit R2 #15: test-stub-upstream control validation must return 400 on null reset / unknown release gate.
  const stubHandle = await startUpstream({ upstreamScript: "native/ocx-e2e/verifier/test-stub-upstream.ts", allowOpenEgress });
  try {
    const nullReset = await fetch(`${stubHandle.baseUrl}/control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    assert.equal(nullReset.status, 400, "R2 #15: stub /control/reset null body must return 400");
    const badGate = await fetch(`${stubHandle.baseUrl}/control/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gate: "unknown" }),
    });
    assert.equal(badGate.status, 400, "R2 #15: stub /control/release unknown gate must return 400");
    const nullGate = await fetch(`${stubHandle.baseUrl}/control/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gate: null }),
    });
    assert.equal(nullGate.status, 400, "R2 #15: stub /control/release null gate must return 400");
  } finally {
    await stubHandle.stop();
  }

  console.log("[PASS] CLI validation, quoting, fixture hash, loopback, exact SSE media type, wall-clock deadline, P1-E2 strict keys, R2 #11/#15 & mgmt 500 rejection");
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
      ...OPEN_EGRESS,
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
  assert.equal(row.partialRun, true, "--cases R01 must mark partialRun=true");
  console.log(`[PASS] Rust missing-binary gate exited ${exitCode} with verdict=BLOCKED & partialRun=true (never SKIP)`);
}

async function assertRustStaleBinaryRejected(tmpDir: string): Promise<void> {
  const fakeBin = join(tmpDir, "fake-stale-rust-bin");
  const outJsonl = join(tmpDir, "rust-stale.jsonl");
  const fakeScript = [
    `#!${process.execPath}`,
    'import http from "node:http";',
    'const idx = process.argv.indexOf("--port");',
    'const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0;',
    'const srv = http.createServer((req, res) => {',
    '  if (req.url === "/healthz") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", buildSha: "0000000000000000000000000000000000000000", buildDirty: false }));',
    '    return;',
    '  }',
    '  if (req.url === "/readyz") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ ready: true }));',
    '    return;',
    '  }',
    '  res.writeHead(404); res.end();',
    '});',
    'srv.listen(port, "127.0.0.1");',
    'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
  ].join("\n");
  writeFileSync(fakeBin, fakeScript, "utf8");
  chmodSync(fakeBin, 0o755);

  const proc = Bun.spawn(
    [
      process.execPath,
      "native/ocx-e2e/verifier/run-m1.ts",
      "--engine-a",
      "ts",
      "--engine-b",
      "rust",
      "--rust-bin",
      fakeBin,
      "--upstream-script",
      "native/ocx-e2e/verifier/test-stub-upstream.ts",
      "--cases",
      "R01",
      "--out-jsonl",
      outJsonl,
      "--run-id",
      "self-check-rust-stale",
      ...OPEN_EGRESS,
    ],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const exitCode = await proc.exited;
  assert.equal(exitCode, 3, `stale rust binary MUST exit 3, got ${exitCode}`);
  const lines = readFileSync(outJsonl, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]!) as RunsJsonlRow;
  assert.equal(row.verdict, "STALE");
  assert.equal(row.rust, "STALE");
  assert.equal(row.diff, "STALE");
  assert.equal(row.partialRun, true);
  assert.equal(row.allowStaleRustBin, false, "P1-E4: allowStaleRustBin must be recorded on JSONL rows");
  assert.equal(row.buildSha, "0000000000000000000000000000000000000000");
  assert.equal(row.buildDirty, false);
  assert.ok(typeof row.rustBinSha256 === "string" && row.rustBinSha256.length === 64, "rustBinSha256 must be recorded");
  console.log(`[PASS] E1 STALE negative control exited ${exitCode} with verdict=STALE, buildSha=${row.buildSha?.slice(0, 8)}, rustBinSha256=${row.rustBinSha256.slice(0, 12)}...`);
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
      ...OPEN_EGRESS,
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
    assert.equal(row.partialRun, false, "full M1 run must mark partialRun=false");
    assert.equal(row.allowStaleRustBin, false, "allowStaleRustBin must be recorded as false by default");
    assert.equal(row.ts, "PASS", `${expectedId} ts=${row.ts} evidence=${row.evidence}`);
    assert.equal(row.diff, "PASS", `${expectedId} diff=${row.diff} evidence=${row.evidence}`);
    assert.equal(row.verdict, "PASS", `${expectedId} verdict=${row.verdict} evidence=${row.evidence}`);
  }
  console.log(`[PASS] TS-vs-TS black-box determinism passed across all ${M1_SCENARIOS.length} M1-v1 scenarios (incl. R07A/R07B/R07C)`);
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "ocx-e2e-self-check-"));
  try {
    assertSseSpecParser();
    assertNegativeControls();
    assertWave2Checks();
    await assertCliAndRunnerGuards();
    await assertRustMissingBinaryBlocked(tmpDir);
    await assertRustStaleBinaryRejected(tmpDir);
    await assertTsVsTsDeterminism(tmpDir);
    console.log("\nALL SELF-CHECKS PASSED (SSE spec + NC01~NC04 + R09/R10 checks + E1 STALE + Rust BLOCKED + TS-vs-TS R01~R10 incl. R07C)");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (!allowOpenEgress) await requireNamespace(import.meta.path, process.argv.slice(2));
await main();

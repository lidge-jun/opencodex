import { compareTraces } from "./comparator";
import { parseSseText } from "./sse-spec-parser";
import type { ScenarioTrace } from "./types";

export interface NegativeControlResult {
  id: "NC01" | "NC02" | "NC03" | "NC04";
  description: string;
  rejectedAsExpected: boolean;
  reasons: string[];
}

/** A request as the upstream records it, parsed and raw. */
export function recordedRequest(body: unknown, headers: Record<string, string> = {}) {
  const rawHeaders = Object.entries(headers);
  return { connection: 1, headers, rawHeaders, body, bodyBase64: Buffer.from(JSON.stringify(body)).toString("base64") };
}

export function buildBaselineR01Trace(engine: "ts" | "rust"): ScenarioTrace {
  const rawSse = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r01","status":"in_progress","output":[]}}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_r01","type":"message","role":"assistant","content":[]}}\n\n',
    'event: response.content_part.added\ndata: {"type":"response.content_part.added","item_id":"msg_r01","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":"first"}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":" second"}\n\n',
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_r01","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"first second"}]}}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r01","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}\n\n',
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
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "x-opencodex-request-id": `ocx-${engine}-req-1`,
        },
        sse: parseSseText(rawSse),
        jsonBody: null,
        rawBodyText: rawSse,
        firstDeltaBeforeRelease: true,
        abortedByClient: false,
        clientAbortedAtMs: null,
        abortPropagationMs: null,
        networkError: null,
        elapsedMs: 12,
      },
    ],
    upstream: {
      scenario: "R01",
      activeResponses: 0,
      receivedRequests: 1, otherRequests: [],
      dispatchesByTarget: { p1: 1, p2: 0 },
      dispatches: [
        {
          seq: 1,
          target: "p1",
          scenario: "R01",
          method: "POST",
          path: "/p1/v1/responses",
          ...recordedRequest({ model: "m1", stream: true, input: [{ role: "user", content: "r01" }] }),
          startedAtMs: 1000,
          aborted: false,
          abortedAtMs: null,
          completed: true,
          statusSent: 200,
        },
      ],
      gates: { r01_completion: { waiting: false, released: true } },
    },
    management: {
      activeTurnCount: 0,
      isDraining: false,
      logsTotal: 1,
      logs: [
        {
          requestId: `ocx-${engine}-req-1`,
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
        },
      ],
      usageTotals: null,
    },
  };
}

/**
 * Executes all 4 mandatory negative controls (NC01~NC04) and proves that the
 * spec parser + comparator deterministically FAIL every mutated trace.
 */
export function runNegativeControls(): NegativeControlResult[] {
  const results: NegativeControlResult[] = [];

  // Sanity check: unmodified baseline A vs B must PASS.
  const sanity = compareTraces(buildBaselineR01Trace("ts"), buildBaselineR01Trace("rust"));
  if (!sanity.ok) {
    throw new Error(`Baseline negative-control fixture failed unexpectedly: ${sanity.mismatches.join("; ")}`);
  }

  // NC01: Intentionally drop 1 text delta -> MUST FAIL.
  {
    const ref = buildBaselineR01Trace("ts");
    const mutated = buildBaselineR01Trace("rust");
    const droppedRaw = mutated.turns[0]!.rawBodyText.replace(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":" second"}\n\n',
      "",
    );
    mutated.turns[0]!.rawBodyText = droppedRaw;
    mutated.turns[0]!.sse = parseSseText(droppedRaw);
    const cmp = compareTraces(ref, mutated);
    results.push({
      id: "NC01",
      description: "Deliberately drop 1 output_text.delta frame",
      rejectedAsExpected: !cmp.ok && cmp.mismatches.length > 0,
      reasons: cmp.mismatches,
    });
  }

  // NC02: Duplicate upstream dispatch (p1: 2) -> MUST FAIL.
  {
    const ref = buildBaselineR01Trace("ts");
    const mutated = buildBaselineR01Trace("rust");
    mutated.upstream.dispatchesByTarget.p1 = 2;
    mutated.upstream.dispatches.push({
      ...mutated.upstream.dispatches[0]!,
      seq: 2,
    });
    const cmp = compareTraces(ref, mutated);
    results.push({
      id: "NC02",
      description: "Duplicate upstream POST dispatch (p1: 2)",
      rejectedAsExpected: !cmp.ok && cmp.mismatches.length > 0,
      reasons: cmp.mismatches,
    });
  }

  // NC03: Swap order of two SSE events -> MUST FAIL.
  {
    const ref = buildBaselineR01Trace("ts");
    const mutated = buildBaselineR01Trace("rust");
    const swappedRaw = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r01","status":"in_progress","output":[]}}\n\n',
      'event: response.content_part.added\ndata: {"type":"response.content_part.added","item_id":"msg_r01","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_r01","type":"message","role":"assistant","content":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":"first"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":" second"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_r01","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"first second"}]}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r01","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    mutated.turns[0]!.rawBodyText = swappedRaw;
    mutated.turns[0]!.sse = parseSseText(swappedRaw);
    const cmp = compareTraces(ref, mutated);
    results.push({
      id: "NC03",
      description: "Swap order of two SSE events",
      rejectedAsExpected: !cmp.ok && cmp.mismatches.length > 0,
      reasons: cmp.mismatches,
    });
  }

  // NC04: Double terminal event (`data: {"type":"response.failed",...}` followed by
  // spaceless `data:{"type":"response.completed",...}`) -> spec parser MUST read to EOF,
  // detect terminalCount === 2, and comparator MUST FAIL.
  {
    const ref = buildBaselineR01Trace("ts");
    const mutated = buildBaselineR01Trace("rust");
    const doubleTerminalRaw = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_r01","status":"in_progress","output":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":"first"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":" second"}\n\n',
      'data: {"type":"response.failed","response":{"id":"resp_r01","status":"failed","error":{"code":"server_is_overloaded"}}}\n\n',
      'data:{"type":"response.completed","response":{"id":"resp_r01","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}\n\n',
    ].join("");
    const parsed = parseSseText(doubleTerminalRaw);
    mutated.turns[0]!.rawBodyText = doubleTerminalRaw;
    mutated.turns[0]!.sse = parsed;
    const cmp = compareTraces(ref, mutated);
    const detectedTwoTerminals = parsed.terminalCount === 2;
    results.push({
      id: "NC04",
      description: "Double terminal event (response.failed followed by spaceless data:{\"type\":\"response.completed\"})",
      rejectedAsExpected: detectedTwoTerminals && !cmp.ok && cmp.mismatches.length > 0,
      reasons: [
        `parsed.terminalCount=${parsed.terminalCount}`,
        ...cmp.mismatches,
      ],
    });
  }

  return results;
}

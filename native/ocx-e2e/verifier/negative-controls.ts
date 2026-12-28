import { createTraceMutations, runMutation } from "../mutate/trace";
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

const DESCRIPTIONS = {
  NC01: "Deliberately drop 1 output_text.delta frame",
  NC02: "Duplicate upstream POST dispatch (p1: 2)",
  NC03: "Swap order of two SSE events",
  NC04: 'Double terminal event (response.failed followed by spaceless data:{"type":"response.completed"})',
} as const;

/** The four controls are the named ones among the mutations that mutate/trace.ts derives from the baseline. */
export function runNegativeControls(): NegativeControlResult[] {
  const [first, second] = [0, 1].map((run): ScenarioTrace => ({
    ...buildBaselineR01Trace("ts"),
    assigned: { enginePort: 4100 + run, upstreamPort: 4200 + run, adminToken: "synthetic-admin", packageVersion: null },
  })) as [ScenarioTrace, ScenarioTrace];
  const unchanged = compareTraces(first, second);
  if (!unchanged.ok) throw new Error("The baseline of the negative controls differs from itself: " + unchanged.mismatches.join("; "));
  const mutations = createTraceMutations(second);
  return (Object.keys(DESCRIPTIONS) as (keyof typeof DESCRIPTIONS)[]).map((id) => {
    const found = mutations.filter(({ control }) => control === id);
    if (found.length !== 1) throw new Error("Expected one mutation for " + id + ", found " + found.length);
    const { problems, mismatches } = runMutation(first, second, found[0]!).result;
    return { id, description: DESCRIPTIONS[id], rejectedAsExpected: problems.length === 0, reasons: [...problems, ...mismatches] };
  });
}

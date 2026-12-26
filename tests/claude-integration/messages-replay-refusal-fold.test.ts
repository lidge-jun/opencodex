import { AGY_FORCED_TOOL_CHOICE_MESSAGE } from "../../src/adapters/agy-acp/messages";
import { expect, test } from "bun:test";
import { CLAUDE_CONTEXT_OVERFLOW_MESSAGE, CLIENT_ERROR_CONTRACTS } from "../../src/lib/client-error-body";
import { isAutomaticReplayBlocked, isNonReplayableResponse, isReplayRefusalResponse, replayRefusalEvent, replayRefusedStatus, setReplayRefusalRetryable } from "../../src/lib/upstream-retry";
import { responsesSseToAnthropicSse } from "../../src/claude/outbound";
import type { MessagesFailureVerdictSink } from "../../src/claude/failure-verdict";
import { collectAnthropicMessageResponse, encodeAnthropicMessageSse, foldAnthropicMessage } from "../../src/protocols/encoders/messages";
import type { AdapterEvent } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const codes = ["upstream_reset_replay_refused", "upstream_response_refused"] as const;
const diagnostic = "prompt is too long private-adapter-diagnostic";
function events(code: string, status: number, retryable?: boolean): AsyncIterable<AdapterEvent> {
  return (async function* () {
    yield { type: "error", code, status, retryable, errorType: "invalid_request_error", message: diagnostic } as const;
  })();
}
function payload(code: string) {
  return { type: "error", error: { type: "rate_limit_error", code, message: CLIENT_ERROR_CONTRACTS.replay_refused } };
}

for (const code of codes) for (const status of [400, 503]) for (const retryable of [undefined, false, true]) {
  test(`direct fold retains ${code} from ${status}, retryable=${retryable}`, async () => {
    const response = await foldAnthropicMessage(events(code, status, retryable), {
      model: "fixture", translatorBudget: createTestTranslatorBudget(),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(isAutomaticReplayBlocked(response)).toBe(true);
    // A wire code chooses the client contract; it does not invent transport provenance.
    expect(isReplayRefusalResponse(response)).toBe(false);
    expect(isNonReplayableResponse(response)).toBe(false);
    const text = await response.text();
    expect(text).not.toContain(diagnostic);
    expect(text).not.toContain("prompt is too long");
    expect(JSON.parse(text)).toEqual(payload(code));
  });
}

for (const code of codes) for (const retryable of [undefined, false, true]) {
  test(`direct stream retains fixed ${code}, retryable=${retryable}`, async () => {
    const text = await new Response(encodeAnthropicMessageSse(events(code, 503, retryable), {
      model: "fixture", translatorBudget: createTestTranslatorBudget(),
    })).text();
    const frames = text.trimEnd().split("\n\n");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toStartWith("event: error\ndata: ");
    expect(JSON.parse(frames[0]!.slice("event: error\ndata: ".length))).toEqual({
      ...payload(code), ...(retryable === false && { retryable: false }),
    });
  });
}

test("a configured retryable reset stays eligible unless the terminal carries a veto", async () => {
  const code = "upstream_reset_replay_refused";
  const previous = replayRefusedStatus(code) === 502;
  setReplayRefusalRetryable(true);
  try {
    for (const veto of [false, true]) {
      const stream = encodeAnthropicMessageSse((async function* () { yield replayRefusalEvent(code, veto); })(), {
        model: "fixture", translatorBudget: createTestTranslatorBudget(),
      });
      const text = await new Response(stream).text();
      expect(JSON.parse(text.split("data: ")[1]!).retryable).toBe(veto ? false : undefined);
    }
  } finally {
    setReplayRefusalRetryable(previous);
  }
});

test("uncoded Messages veto keeps its status and suppresses the upstream diagnostic", async () => {
  const response = await foldAnthropicMessage(events("server_error", 503, false), {
    model: "fixture", translatorBudget: createTestTranslatorBudget(),
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("x-should-retry")).toBe("false");
  const text = await response.text();
  expect(text).not.toContain(diagnostic);
  expect(JSON.parse(text)).toMatchObject({ retryable: false, error: { message: "Provider error 503: upstream diagnostic withheld for a non-replayable failure" } });
});

for (const direct of [false, true]) {
  test.each([
    { code: "context_length_exceeded", type: "invalid_request_error", status: 400 },
    { code: "authentication_error", type: "authentication_error", status: 401 },
    { code: "permission_error", type: "permission_error", status: 403 },
    { code: "cyber_policy", type: "invalid_request_error", status: 400 },
  ])(`Messages ${direct ? "direct" : "translated"} keeps classified $code with its veto`, async ({ code, type, status }) => {
    async function fold(blocked: boolean) {
      const error = { type, code, message: "private provider diagnostic" };
      const budget = createTestTranslatorBudget();
      const sink: MessagesFailureVerdictSink = {};
      const stream = direct ? encodeAnthropicMessageSse((async function* () {
        yield { type: "error", code, errorType: type, message: error.message, ...(blocked ? { retryable: false } : {}) } as const;
      })(), { model: "fixture", translatorBudget: budget, failureVerdictSink: sink })
        : responsesSseToAnthropicSse(new Response(`data: ${JSON.stringify({ type: "response.failed",
          response: { status: "failed", error, ...(blocked ? { retryable: false } : {}) } })}\n\n`).body!, "fixture",
          { translatorBudget: budget, failureVerdictSink: sink });
      return collectAnthropicMessageResponse(stream, "fixture", budget, sink);
    }
    const baseline = await (await fold(false)).json();
    const response = await fold(true);
    const body = await response.json();
    expect(response.status).toBe(status);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(body).toEqual({ ...baseline, retryable: false });
    expect(body.error.type).toBe(type);
    expect(body.error.message).not.toContain("private provider diagnostic");
    if (code === "context_length_exceeded") expect(body.error).toEqual({ type, code, message: CLAUDE_CONTEXT_OVERFLOW_MESSAGE });
    if (code === "cyber_policy") expect(body.error.message).toBe("The provider rejected the request.");
  });
}

const contextConflicts = [diagnostic, "The model's context window is full."];
for (const direct of [false, true]) for (const retryable of [undefined, true, false]) {
  test.each(contextConflicts)(`policy rejection stops Messages recovery (direct=${direct}, wire retryable=${retryable}, diagnostic=%s)`, async message => {
    const budget = createTestTranslatorBudget();
    const sink: MessagesFailureVerdictSink = {};
    const options = { model: "fixture", translatorBudget: budget, failureVerdictSink: sink };
    const retry = retryable === undefined ? {} : { retryable };
    const error = { code: "cyber_policy", type: "invalid_request_error", message, status: 400 };
    const stream = direct ? encodeAnthropicMessageSse((async function* () {
      yield { ...error, type: "error", errorType: error.type, ...retry } as const;
    })(), options) : responsesSseToAnthropicSse(new Response(`data: ${JSON.stringify({
      type: "response.failed", response: { status: "failed", error, ...retry },
    })}\n\n`).body!, "fixture", options);
    const response = await collectAnthropicMessageResponse(stream, "fixture", budget, sink);
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(isAutomaticReplayBlocked(response)).toBe(true);
    expect(await response.json()).toEqual({ type: "error", retryable: false,
      error: { type: "invalid_request_error", message: CLIENT_ERROR_CONTRACTS.cyber_policy } });
  });
}

test("an unrelated adapter error keeps the ordinary folded 502 policy", async () => {
  const response = await foldAnthropicMessage((async function* () {
    yield { type: "error", code: "unrecognized_adapter_failure", status: 503, message: "private-adapter-diagnostic" } as const;
  })(), { model: "fixture", translatorBudget: createTestTranslatorBudget() });
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBeNull();
  expect(isAutomaticReplayBlocked(response)).toBe(false);
  expect(await response.json()).toEqual({ type: "error", error: {
    type: "overloaded_error", message: "The provider is temporarily unavailable; retry later.",
  } });
});

test("a collector mismatch cannot borrow the previous delivered refusal verdict", async () => {
  const sink: MessagesFailureVerdictSink = {};
  const code = codes[0];
  await new Response(encodeAnthropicMessageSse(events(code, 400, false), {
    model: "fixture", translatorBudget: createTestTranslatorBudget(), failureVerdictSink: sink,
  })).text();
  expect(sink.delivered).toHaveLength(1);
  expect(sink.delivered![0]!.replayRefusalCode).toBe(code);
  const changed = { ...payload(code), error: { ...payload(code).error, message: "different wire record" } };
  const response = await collectAnthropicMessageResponse(
    new Response(`event: error\ndata: ${JSON.stringify(changed)}\n\n`).body!,
    "fixture", createTestTranslatorBudget(), sink,
  );
  expect(sink.collectedProjection).toBe(false);
  expect(sink.collectedReplayRefusalCode).toBeUndefined();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBeNull();
  await response.body?.cancel();
});

// #10028: the direct fold answers a declared client refusal like the translated path does.
test("the agy-acp forced tool choice refusal keeps its 400 and its text on the direct fold", async () => {
  const response = await foldAnthropicMessage((async function* () {
    yield { type: "error", status: 400, errorType: "invalid_request_error", code: "agy_acp_tool_catalog", message: AGY_FORCED_TOOL_CHOICE_MESSAGE } as const;
  })(), { model: "fixture", translatorBudget: createTestTranslatorBudget(), proxyErrorContext: {} });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ type: "error", error: { type: "invalid_request_error", message: AGY_FORCED_TOOL_CHOICE_MESSAGE } });
});

test.each([
  ["invalid_request_error", 400, 400], ["authentication_error", 401, 401], ["permission_error", 403, 403],
  ["not_found_error", 404, 404], ["rate_limit_error", 429, 502], ["api_error", 500, 502], ["overloaded_error", 529, 502],
] as const)("the direct fold answers %s (%d) with %d", async (errorType, status, expected) => {
  const response = await foldAnthropicMessage((async function* () {
    yield { type: "error", status, errorType, message: "fixture failure" } as const;
  })(), { model: "fixture", translatorBudget: createTestTranslatorBudget() });
  expect(response.status).toBe(expected);
});

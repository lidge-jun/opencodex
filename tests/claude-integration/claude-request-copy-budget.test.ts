import { expect, test } from "bun:test";
import { anthropicToResponsesTranslation } from "../../src/claude/inbound";
import { transferNativeReplayToBody } from "../../src/claude/native-replay-budget";
import { jsonUtf8Bytes, jsonUtf8BytesWithoutStringValues } from "../../src/lib/json-byte-size";
import { createTranslatorBudget, TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError } from "../../src/lib/translator-budget";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import { createTranslatedMessagesRequest } from "../../src/server/claude-internal-request";
import { takeParsedRequestBody } from "../../src/server/request-decompress";

/**
 * Handing a translated Messages body to the Responses handler used to serialize it, reserving three
 * times its size on top of the body's own charge. It now shares string values, so it must never be
 * charged more than that. These tests compute charges and do not measure memory.
 */
const MODEL = "fixture/model";
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = Record<string, unknown>;

const formerPeak = (body: Body) => 4 * jsonUtf8Bytes(body, Number.MAX_SAFE_INTEGER);
const formerRetained = (body: Body) => 2 * jsonUtf8Bytes(body, Number.MAX_SAFE_INTEGER);

/** The charges of one handoff, in a budget too large to refuse it. */
function handoff(body: Body): { peak: number; retained: number } {
  const budget = createTranslatorBudget({ maxTurnBytes: 1024 * 1024 * 1024 });
  try {
    budget.chargeRetained(jsonUtf8Bytes(body), { kind: "request_copies" });
    const request = createTranslatedMessagesRequest(new Headers(), body, budget);
    expect(takeParsedRequestBody(request)!.body).toEqual(body);
    return { peak: budget.snapshot().highWaterBytes, retained: budget.snapshot().currentBytes };
  } finally {
    budget.dispose();
  }
}

/** Translate and hand off a client body in the real budget, as the Messages handler does. */
function admits(raw: Body): boolean {
  const budget = createTranslatorBudget();
  try {
    const translation = anthropicToResponsesTranslation(raw, undefined, budget);
    transferNativeReplayToBody(budget, jsonUtf8Bytes(translation.body), translation.nativeReplayChargedBytes);
    createTranslatedMessagesRequest(new Headers(), translation.body as Body, budget);
    return true;
  } catch (error) {
    if (error instanceof TranslatorBudgetExceededError) return false;
    throw error;
  } finally {
    budget.dispose();
  }
}

const text = (description: string) => ({ type: "string", description });
const request = (extra: Body): Body => JSON.parse(JSON.stringify({
  model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "hello" }], ...extra,
})) as Body;
const tools = (count: number, properties: Body): Body => request({
  tools: Array.from({ length: count }, (_, index) => ({ name: `tool_${index}`, input_schema: { type: "object", properties } })),
});
const statusCodes = () => tools(200, Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`service_${index}`, {
  type: "object", description: "HTTP responses for the requested endpoint",
  properties: { responses: { type: "object", properties: { 200: text("OK"), 404: text("Not found"), 500: text("Server error") } } },
}])));
const largeCatalog = () => tools(200, Object.fromEntries(
  Array.from({ length: 500 }, (_, index) => [`parameter_${index}`, text("A parameter used by this tool.")])));
const history = (blocks: number, characters: number) => request({ messages: [
  { role: "assistant", content: Array.from({ length: blocks }, (_, index) => ({ type: "thinking", thinking: "",
    signature: encodeReasoningEnvelope({ nat: { enc: String(index).padStart(Math.floor(characters / blocks), "e"), model: MODEL,
      tag: "fixture-tag", id: `rs_${index}` } }) })) },
  { role: "user", content: "continue" },
] });
const emptyArrays = (count: number) => request({ tools: [{ name: "tool",
  input_schema: { type: "object", examples: Array.from({ length: count }, () => []) } }] });

test.each([
  { name: "schemas with HTTP status codes as keys", make: statusCodes, formerly: true, now: true },
  { name: "200 tools with 500 properties each", make: largeCatalog, formerly: true, now: true },
  { name: "2,132 reasoning blocks", make: () => history(2132, 8_260_040), formerly: false, now: true },
  { name: "4,388 reasoning blocks", make: () => history(4388, 17_000_312), formerly: false, now: true },
  { name: "empty arrays below the limit", make: () => emptyArrays(1_000_000), formerly: true, now: true },
  { name: "empty arrays above the limit", make: () => emptyArrays(3_000_000), formerly: false, now: false },
])("$name are charged no more than before", ({ make, formerly, now }) => {
  const raw = make();
  const body = anthropicToResponsesTranslation(raw).body as Body;
  const { peak, retained } = handoff(body);
  expect(peak).toBeLessThanOrEqual(formerPeak(body));
  expect(retained).toBeLessThanOrEqual(formerRetained(body));
  expect(formerPeak(body) <= TRANSLATOR_MAX_TURN_BYTES).toBe(formerly);
  expect(admits(raw)).toBe(now);
}, 60_000);

test("generated bodies are charged by the documented formula and never more than before", () => {
  let seed = 20261222;
  const random = (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
  const words = ["", "a", "plain text", "quote \" and \\ slash", "line\nbreak\u0001", "é", "漢字", "😀", "\ud800", "x".repeat(300)];
  const generate = (depth: number): Json => {
    const kind = random(depth > 4 ? 5 : 8);
    if (kind === 0) return null;
    if (kind === 1) return random(2) === 0;
    if (kind === 2) return [0, -1.5, 9007199254740991, 1e21, 0.1][random(5)]!;
    if (kind < 5) return words[random(words.length)]!;
    if (kind === 5) return Array.from({ length: random(6) }, () => generate(depth + 1));
    return Object.fromEntries(Array.from({ length: random(7) }, () =>
      [random(3) === 0 ? String(random(1000)) : words[random(words.length)]! + random(50), generate(depth + 1)]));
  };
  const withoutText = (value: Json): Json => typeof value === "string" ? ""
    : Array.isArray(value) ? value.map(withoutText)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutText(item)]))
        : value;
  let containersOnly = 0;
  for (let round = 0; round < 1_500; round++) {
    const body = { model: MODEL, input: [generate(0), generate(0), generate(0)] };
    const whole = Buffer.byteLength(JSON.stringify(body));
    const copied = Buffer.byteLength(JSON.stringify(withoutText(body)));
    expect(jsonUtf8Bytes(body)).toBe(whole);
    expect(jsonUtf8BytesWithoutStringValues(body)).toBe(copied);
    const { peak, retained } = handoff(body);
    expect({ peak, retained }).toEqual({ peak: whole + 3 * copied, retained: whole + copied });
    expect(peak).toBeLessThanOrEqual(formerPeak(body));
    // Without any text to share, nothing is charged less than before either.
    const bare = withoutText(body) as Body;
    if (handoff(bare).peak === formerPeak(bare)) containersOnly++;
  }
  expect(containersOnly).toBe(1_500);
});

test("changing the copy leaves the translated body as it was", () => {
  const body = { model: MODEL, input: [{ type: "message", content: [{ type: "input_text", text: "shared" }] }], tools: [{ parameters: { a: {} } }] };
  const budget = createTranslatorBudget();
  try {
    const copy = takeParsedRequestBody(createTranslatedMessagesRequest(new Headers(), body, budget))!.body as typeof body;
    copy.input[0]!.content[0]!.text = "changed";
    copy.tools[0]!.parameters.a = { b: 1 };
    expect(body.input[0]!.content[0]!.text).toBe("shared");
    expect(body.tools[0]!.parameters.a).toEqual({});
  } finally {
    budget.dispose();
  }
});

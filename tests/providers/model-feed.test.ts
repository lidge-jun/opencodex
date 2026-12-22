import { describe, expect, test } from "bun:test";
import {
  MODEL_FEED_MAX_BYTES,
  MODEL_FEED_MAX_ROWS,
  MODEL_FEED_MAX_TOKEN_LIMIT,
  MODEL_FEED_SCHEMA,
  parseModelFeedPayload,
  type ModelFeedIgnoredReason,
  type ModelFeedParseResult,
} from "../../src/model-feed";

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const base = () => ({ schema: MODEL_FEED_SCHEMA, revision: 42, issuedAt: "2027-02-10T09:00:00Z" });

const model = (overrides: Record<string, unknown> = {}) => ({
  vendor: "anthropic",
  id: "claude-opus-5-9",
  source: "vendor-docs",
  verifiedAt: "2027-02-10",
  ...overrides,
});

const price = (overrides: Record<string, unknown> = {}) => ({
  vendor: "anthropic",
  id: "claude-opus-5-9",
  usdPerMillion: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  effectiveFrom: "2027-02-10",
  source: "vendor-docs",
  verifiedAt: "2027-02-10",
  ...overrides,
});

function parsed(payload: unknown): Extract<ModelFeedParseResult, { ok: true }> {
  const result = parseModelFeedPayload(encode(payload));
  if (!result.ok) throw new Error(`expected valid feed, got ${result.error}`);
  return result;
}

function ignored(result: Extract<ModelFeedParseResult, { ok: true }>, reason: ModelFeedIgnoredReason): number {
  return result.ignored.get(reason) ?? 0;
}

describe("model feed payload parser", () => {
  test("accepts both worked examples and keeps maxInputTokens above contextWindow", () => {
    const result = parsed({
      ...base(),
      models: [
        model({
          aliases: ["claude-opus-5-9-20270210"],
          successorOf: "claude-opus-5-6",
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
          inputModalities: ["text", "image"],
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          defaultReasoningEffort: "high",
          requestRules: {
            thinking: "adaptive-only",
            thinkingOff: "unsupported",
            forcedToolChoice: "refused",
            sampling: "refused",
          },
        }),
        model({ vendor: "openai", id: "gpt-6.4", successorOf: "gpt-6.3-astra", contextWindow: 500_000,
          maxInputTokens: 872_000, inputModalities: ["text", "image"], reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          defaultReasoningEffort: "medium", source: "vendor-api" }),
      ],
      prices: [price()],
    });
    expect(result.feed.models).toHaveLength(2);
    expect(result.feed.models[1]?.maxInputTokens).toBe(872_000);
    expect(result.feed.prices).toHaveLength(1);
    expect(result.feed.modelsByKey.get("openai:gpt-6.4")?.id).toBe("gpt-6.4");
    expect(result.feed.pricesByKey.get("anthropic:claude-opus-5-9:2027-02-10")?.usdPerMillion.output).toBe(20);
  });

  test("refuses every whole-file failure", () => {
    const invalid = [
      [new Uint8Array([0xc3, 0x28]), "invalid-utf8"],
      [new TextEncoder().encode("{"), "invalid-json"],
      [encode([]), "root-not-object"],
      [encode({ ...base(), schema: "ocx.model-feed/2" }), "schema-unsupported"],
      [encode({ ...base(), revision: 0 }), "invalid-revision"],
      [encode({ ...base(), revision: 1.5 }), "invalid-revision"],
      [encode({ ...base(), issuedAt: "2027-02-30T09:00:00Z" }), "invalid-issued-at"],
      [encode({ ...base(), models: {} }), "known-list-not-array"],
      [encode({ ...base(), prices: {} }), "known-list-not-array"],
      [encode({ ...base(), models: Array.from({ length: MODEL_FEED_MAX_ROWS + 1 }, () => model()) }), "known-list-too-large"],
      [encode({ ...base(), prices: Array.from({ length: MODEL_FEED_MAX_ROWS + 1 }, () => price()) }), "known-list-too-large"],
      [null, "invalid-input"],
    ] as const;
    for (const [bytes, error] of invalid) {
      const result = parseModelFeedPayload(bytes as Uint8Array);
      expect(result).toEqual({ ok: false, error });
    }
  });

  test("accepts exactly one MiB and refuses one byte over before decoding", () => {
    const empty = JSON.stringify({ ...base(), padding: "" });
    const exact = { ...base(), padding: "x".repeat(MODEL_FEED_MAX_BYTES - new TextEncoder().encode(empty).length) };
    expect(encode(exact).byteLength).toBe(MODEL_FEED_MAX_BYTES);
    expect(parseModelFeedPayload(encode(exact)).ok).toBe(true);
    expect(parseModelFeedPayload(encode({ ...exact, padding: `${exact.padding}x` }))).toEqual({ ok: false, error: "payload-too-large" });
  });

  test("ignores offers and unknown top-level fields as counted unknown lists and fields", () => {
    const result = parsed({ ...base(), models: [model()], prices: [price()], offers: [model({ id: "future-model" })], future: true });
    expect(result.feed.models).toHaveLength(1);
    expect(result.feed.prices).toHaveLength(1);
    expect(ignored(result, "unknown-top-level-list")).toBe(1);
    expect(ignored(result, "unknown-top-level-field")).toBe(1);
    expect("offers" in (result.feed as object)).toBe(false);
  });

  test("counts each row validation reason without retaining row content", () => {
    const result = parsed({
      ...base(),
      models: [
        model({ extra: true }),
        model({ requestRules: { unknownRule: "accepted" } }),
        model({ requestRules: { thinking: "unknown" } }),
        model({ id: 7 }),
        model({ contextWindow: MODEL_FEED_MAX_TOKEN_LIMIT + 1 }),
        model({ inputModalities: ["text", "telepathy"] }),
        model({ reasoningEfforts: ["low", "low"] }),
        model({ defaultReasoningEffort: "high" }),
        model({ verifiedAt: "2027-02-29" }),
      ],
      prices: [
        price({ extra: true }),
        price({ usdPerMillion: 7 }),
        price({ usdPerMillion: { input: MODEL_FEED_MAX_TOKEN_LIMIT, output: 0, cacheRead: 0, cacheWrite: 0 } }),
        price({ usdPerMillion: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
        price({ vendor: "unknown-vendor" }),
        price({ effectiveFrom: "2027-02-30" }),
        price(),
      ],
    });
    expect(result.feed.models).toHaveLength(0);
    expect(result.feed.prices).toHaveLength(1);
    expect(ignored(result, "model-unknown-field")).toBe(1);
    expect(ignored(result, "model-unknown-rule-name")).toBe(1);
    expect(ignored(result, "model-unknown-rule-value")).toBe(1);
    expect(ignored(result, "model-invalid-type")).toBe(1);
    expect(ignored(result, "model-invalid-number")).toBe(1);
    expect(ignored(result, "model-invalid-value")).toBe(4);
    expect(ignored(result, "price-unknown-field")).toBe(1);
    expect(ignored(result, "price-invalid-type")).toBe(1);
    expect(ignored(result, "price-invalid-number")).toBe(2);
    expect(ignored(result, "price-invalid-value")).toBe(2);
    for (const key of result.ignored.keys()) expect(key).not.toContain("claude");
  });

  test("validates model and price lists independently", () => {
    const result = parsed({ ...base(), models: [model({ id: "bad id" })], prices: [price()] });
    expect(result.feed.models).toEqual([]);
    expect(result.feed.prices).toHaveLength(1);
    expect(ignored(result, "model-invalid-value")).toBe(1);
  });

  test("enforces ID, alias, and reasoning constraints", () => {
    const result = parsed({
      ...base(),
      models: [
        model({ id: "x".repeat(129) }),
        model({ aliases: Array.from({ length: 17 }, (_value, index) => `alias-${index}`) }),
        model({ reasoningEfforts: ["ultra-unknown"] }),
      ],
    });
    expect(result.feed.models).toEqual([]);
    expect(ignored(result, "model-invalid-value")).toBe(3);
  });

  test("drops every model row in id and alias conflicts, and only same-key prices", () => {
    const result = parsed({
      ...base(),
      models: [
        model({ id: "direct" }), model({ id: "direct" }),
        model({ id: "first", aliases: ["shared"] }), model({ id: "second", aliases: ["shared"] }),
        model({ id: "dated" }),
      ],
      prices: [price({ effectiveFrom: "2027-01-01" }), price({ effectiveFrom: "2027-01-01" }), price({ effectiveFrom: "2027-02-10" })],
    });
    expect(result.feed.models.map(row => row.id)).toEqual(["dated"]);
    expect(result.feed.prices.map(row => row.effectiveFrom)).toEqual(["2027-02-10"]);
    expect(ignored(result, "model-conflict")).toBe(4);
    expect(ignored(result, "price-conflict")).toBe(2);
  });

  test("returns frozen copies and handles prototype keys without object indexing", () => {
    const result = parseModelFeedPayload(new TextEncoder().encode(
      `{"schema":"${MODEL_FEED_SCHEMA}","revision":1,"issuedAt":"2027-02-10T09:00:00Z","__proto__":{},"constructor":{},"prototype":{},"models":[{"vendor":"anthropic","id":"safe","source":"vendor-docs","verifiedAt":"2027-02-10","constructor":true}],"prices":[${JSON.stringify(price())}]}`,
    ));
    if (!result.ok) throw new Error(result.error);
    expect(result.feed.models).toEqual([]);
    expect(result.feed.prices).toHaveLength(1);
    expect(ignored(result, "unknown-top-level-field")).toBe(3);
    expect(ignored(result, "model-unknown-field")).toBe(1);
    expect(Object.isFrozen(result.feed)).toBe(true);
    expect(Object.isFrozen(result.feed.models)).toBe(true);
    expect(Object.isFrozen(result.feed.prices[0])).toBe(true);
    expect(Object.isFrozen(result.feed.prices[0]?.usdPerMillion)).toBe(true);
    expect(Object.isFrozen(result.ignored)).toBe(true);
    expect(() => result.feed.modelsByKey.set("anthropic:mutated", result.feed.prices[0] as never)).toThrow();
    expect(result.feed.modelsByKey.get("__proto__")).toBeUndefined();
  });
});

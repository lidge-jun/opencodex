import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { repoRoot } from "../helpers/repo-root";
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
  return result.ignored[reason] ?? 0;
}

describe("model feed payload parser", () => {
  test("ignores unknown data without exposing it, and refuses unknown or malformed requirements", () => {
    const secret = "sensitive-unknown-value";
    const result = parsed({ ...base(), models: [model({ baseUrl: secret, headers: { nested: secret }, apiKey: secret, instructions: secret }), model({ id: "required", requires: ["newFeature"] }), model({ id: "malformed", requires: [42] })], prices: [price({ instructions: { nested: secret }, usdPerMillion: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, nested: { instructions: secret } } })] });
    expect(result.feed.models).toHaveLength(1);
    expect(result.feed.prices).toHaveLength(1);
    expect(result.ignored["model-unknown-field"]).toBe(4);
    expect(result.ignored["price-unknown-field"]).toBe(2);
    expect(JSON.stringify([result, result.feed.findModel("anthropic", "claude-opus-5-9"), result.feed.pricesFor("anthropic", "claude-opus-5-9")])).not.toContain(secret);
  });

  test("does not accept URLs as model ids or aliases", () => {
    const url = "https://example.invalid/secret";
    const result = parsed({ ...base(), models: [model({ id: url }), model({ id: "safe", aliases: [url] }), model({ id: "safe2", successorOf: url })], prices: [price({ id: url })] });
    expect(result.feed.models).toHaveLength(0);
    expect(result.feed.prices).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(url);
  });

  test("bounds requirements and permits only known fields", () => {
    for (const requires of [["id"], []]) {
      expect(parsed({ ...base(), models: [model({ requires })], prices: [price({ requires })] }).feed.models).toHaveLength(1);
      expect(parsed({ ...base(), models: [model({ requires })], prices: [price({ requires })] }).feed.prices).toHaveLength(1);
    }
    for (const requires of [["newField"], ["x".repeat(65)], Array(33).fill("id"), "id", [null]]) {
      const result = parsed({ ...base(), models: [model({ requires })], prices: [price({ requires })] });
      expect(result.feed.models).toHaveLength(0);
      expect(result.feed.prices).toHaveLength(0);
    }
  });

  test("accepts new vendor lookup keys but rejects malformed vendors", () => {
    const result = parsed({ ...base(), models: [model({ vendor: "new-vendor2" })], prices: [price({ vendor: "new-vendor2" })] });
    expect(result.feed.findModel("new-vendor2", "claude-opus-5-9")).toBeDefined();
    expect(result.feed.pricesFor("new-vendor2", "claude-opus-5-9")).toHaveLength(1);
    for (const vendor of ["Upper", "2bad", "bad_name", "a".repeat(65), ""]) {
      const invalid = parsed({ ...base(), models: [model({ vendor })], prices: [price({ vendor })] });
      expect(invalid.feed.models).toHaveLength(0);
      expect(invalid.feed.prices).toHaveLength(0);
    }
  });

  test("accepts new well-formed reasoning levels and rejects switches and malformed names", () => {
    const good = parsed({ ...base(), models: [model({ reasoningEfforts: ["low", "super-high_2"], defaultReasoningEffort: "super-high_2" })] });
    expect(good.feed.models[0]?.defaultReasoningEffort).toBe("super-high_2");
    for (const effort of ["enabled", "disabled", "on", "off", "true", "false", "auto", "default", "persistent", "Bad", "a".repeat(33)]) {
      expect(parsed({ ...base(), models: [model({ reasoningEfforts: [effort] })] }).feed.models).toHaveLength(0);
    }
  });

  test("a word that is new to this client costs that value and not the row", () => {
    const result = parsed({ ...base(),
      models: [model({ inputModalities: ["text", "hologram"], source: "vendor-forum" }), model({ id: "only-new", inputModalities: ["hologram"] }),
        model({ id: "low-end", reasoningEfforts: ["none", "minimal", "low"], defaultReasoningEffort: "minimal" })],
      prices: [price({ source: "vendor-forum" })] });
    expect(result.feed.models.map(row => [row.inputModalities, row.source])).toEqual([
      [["text"], "other"], [undefined, "vendor-docs"], [undefined, "vendor-docs"]]);
    expect(result.feed.models[2]!.reasoningEfforts).toEqual(["none", "minimal", "low"]);
    expect(result.feed.prices[0]!.source).toBe("other");
    expect(result.ignored).toEqual({ "model-unknown-modality": 2, "model-unknown-source": 1, "price-unknown-source": 1 });
    expect(JSON.stringify([result.feed, result.ignored])).not.toMatch(/hologram|vendor-forum/);
    const malformed = parsed({ ...base(), models: [model({ inputModalities: ["Not a word"] }), model({ source: "https://x.test" })], prices: [price({ source: "Not a word" })] });
    expect([malformed.feed.models, malformed.feed.prices]).toEqual([[], []]);
  });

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
    expect(result.feed.findModel("openai", "gpt-6.4")?.id).toBe("gpt-6.4");
    expect(result.feed.pricesFor("anthropic", "claude-opus-5-9")[0]?.usdPerMillion.output).toBe(20);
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
        model({ id: "with-extra", extra: true }),
        model({ requestRules: { unknownRule: "accepted" } }),
        model({ requestRules: { thinking: "unknown" } }),
        model({ id: 7 }),
        model({ contextWindow: MODEL_FEED_MAX_TOKEN_LIMIT + 1 }),
        model({ inputModalities: ["text", "Not a word"] }),
        model({ reasoningEfforts: ["low", "low"] }),
        model({ defaultReasoningEffort: "Bad" }),
        model({ verifiedAt: "2027-02-29" }),
      ],
      prices: [
        price({ id: "with-extra", extra: true }),
        price({ usdPerMillion: 7 }),
        price({ usdPerMillion: { input: MODEL_FEED_MAX_TOKEN_LIMIT, output: 0, cacheRead: 0, cacheWrite: 0 } }),
        price({ usdPerMillion: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
        price({ vendor: "Invalid-vendor" }),
        price({ effectiveFrom: "2027-02-30" }),
        price(),
      ],
    });
    expect(result.feed.models).toHaveLength(1);
    expect(result.feed.prices).toHaveLength(2);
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
    for (const key of Object.keys(result.ignored)) expect(key).not.toContain("claude");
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
        model({ reasoningEfforts: ["invalid level"] }),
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
    expect(result.feed.models.map(row => row.id)).toEqual(["safe"]);
    expect(result.feed.prices).toHaveLength(1);
    expect(ignored(result, "unknown-top-level-field")).toBe(3);
    expect(ignored(result, "model-unknown-field")).toBe(1);
    expect(Object.isFrozen(result.feed)).toBe(true);
    expect(Object.isFrozen(result.feed.models)).toBe(true);
    expect(Object.isFrozen(result.feed.prices[0])).toBe(true);
    expect(Object.isFrozen(result.feed.prices[0]?.usdPerMillion)).toBe(true);
    expect(Object.isFrozen(result.ignored)).toBe(true);
    expect(result.feed.findModel("anthropic", "__proto__")).toBeUndefined();
    expect(Object.isFrozen(result.feed.pricesFor("anthropic", "claude-opus-5-9"))).toBe(true);
  });
});

describe("model feed review regressions", () => {
  test("folds only case and dots for conflicts and lookups", () => {
    const result = parsed({ ...base(), models: [
      model({ id: "GPT-6.4" }), model({ id: "gpt-6-4" }),
      model({ id: "one", aliases: ["SHARED.1"] }), model({ id: "two", aliases: ["shared-1"] }),
      model({ id: "Self.1", aliases: ["SELF-1"] }), model({ id: "vendor/name" }),
    ], prices: [price({ id: "GPT-6.4" }), price({ id: "gpt-6-4" }),
      price({ id: "history.1", effectiveFrom: "2027-02-10" }), price({ id: "HISTORY-1", effectiveFrom: "2027-01-01" })] });
    expect(result.feed.models.map(row => row.id)).toEqual(["Self.1", "vendor/name"]);
    expect(result.feed.findModel("anthropic", "self-1")?.id).toBe("Self.1");
    expect(result.feed.findModel("anthropic", "name")).toBeUndefined();
    expect(result.feed.pricesFor("anthropic", "history.1").map(row => row.effectiveFrom)).toEqual(["2027-01-01", "2027-02-10"]);
    expect(result.feed.pricesFor("anthropic", "gpt-6.4")).toEqual([]);
    expect("modelsByKey" in result.feed).toBe(false);
    expect("pricesByKey" in result.feed).toBe(false);
    expect(Object.getPrototypeOf(result.ignored)).toBeNull();
    expect(Object.isFrozen(result.ignored)).toBe(true);
  });

  test("refuses noncanonical JSON and literal negative zero", () => {
    const canonical = JSON.stringify({ ...base(), models: [model({ contextWindow: 1, requestRules: { thinking: "both" } })], prices: [price()] });
    const texts = [
      canonical.replace('"revision":42', '"revision":42,"revision":42'),
      canonical.replace('"contextWindow":1', '"contextWindow":1,"contextWindow":1'),
      canonical.replace('"thinking":"both"', '"thinking":"both","thinking":"both"'),
      `\ufeff${canonical}`, ` ${canonical}`, canonical.replace('"contextWindow":1', '"contextWindow":-0'),
      canonical.replace('"input":4', '"input":-0'),
    ];
    for (const text of texts) expect(parseModelFeedPayload(new TextEncoder().encode(text))).toEqual({ ok: false, error: "noncanonical-json" });
  });

  test("allows a known default without a list, but checks it against a present list", () => {
    const result = parsed({ ...base(), models: [model({ id: "a", defaultReasoningEffort: "high" }), model({ id: "b", defaultReasoningEffort: "Bad" }), model({ id: "c", reasoningEfforts: ["low"], defaultReasoningEffort: "high" })] });
    expect(result.feed.models.map(row => row.id)).toEqual(["a"]);
    expect(ignored(result, "model-invalid-value")).toBe(2);
  });

  test("ignores incomplete and zero prices and large unknown lists", () => {
    const result = parsed({ ...base(), offers: Array(2001).fill(0), prices: [price({ usdPerMillion: { input: 0, output: 0, cacheRead: 1, cacheWrite: 1 } }), ...["input", "output", "cacheRead", "cacheWrite"].map(key => { const rates: Record<string, number> = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }; delete rates[key]; return price({ usdPerMillion: rates }); })] });
    expect(result.feed.prices).toEqual([]);
    expect(ignored(result, "price-invalid-number")).toBe(1);
    expect(ignored(result, "price-invalid-type")).toBe(4);
    expect(ignored(result, "unknown-top-level-list")).toBe(1);
  });
});

test("model feed runtime imports cannot reach the registry or generated data", () => {
  const root = repoRoot();
  const queue = [resolve(root, "src/model-feed/index.ts")];
  const seen = new Set<string>();
  const imports = /^\s*import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']|^\s*export\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const relative = current.slice(root.length + 1).replaceAll("\\", "/");
    expect(relative === "src/providers/registry.ts" || relative.startsWith("src/generated/")).toBe(false);
    const source = readFileSync(current, "utf8");
    for (const match of source.matchAll(imports)) {
      const spec = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (!spec?.startsWith(".")) continue;
      const basePath = resolve(dirname(current), spec);
      const next = [`${basePath}.ts`, join(basePath, "index.ts"), `${basePath}.mts`, `${basePath}.mjs`].find(existsSync);
      if (next) queue.push(next);
    }
  }
});

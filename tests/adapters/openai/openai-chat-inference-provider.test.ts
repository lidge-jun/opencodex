import { describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../../src/adapters/openai-chat";
import { createAdapterTierMetadata } from "../../../src/providers/fastwire";
import { createInferenceProviderObserver } from "../../../src/usage/inference-provider";
import type { OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

/** The same live observer an adapter receives from `buildRequest`, with no Fast tier in play. */
function observer() {
  const metadata = createAdapterTierMetadata(
    { capability: undefined, eligibility: "unclassified", fastWire: null, demandDecision: "inherit" },
    { kind: "drop" },
    null,
    null,
  );
  if (!metadata) throw new Error("tier metadata missing");
  const seen: string[] = [];
  metadata.bindInferenceProviderSink?.(value => seen.push(value));
  return { metadata, seen };
}

function adapter() {
  const provider: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "test-key",
  };
  return createOpenAIChatAdapter(provider);
}

function sse(...chunks: unknown[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) { /* consume the whole stream */ }
}

const delta = (content: string, extra: Record<string, unknown> = {}) => ({
  id: "gen-1",
  model: "deepseek/deepseek-v4.1-flash-1214",
  choices: [{ index: 0, delta: { content } }],
  ...extra,
});

describe("OpenAI Chat adapter reports the gateway's inference provider", () => {
  test("a streamed completion names the provider once, however many chunks repeat it", async () => {
    const { metadata, seen } = observer();
    await drain(adapter().parseStream(
      sse(
        delta("a", { provider: "ModelRun" }),
        delta("b", { provider: "ModelRun" }),
        { ...delta("", { provider: "ModelRun" }), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { id: "gen-1", provider: "ModelRun", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      ),
      createTestTranslatorBudget(),
      metadata,
    ));
    expect(seen).toEqual(["ModelRun"]);
  });

  test("a buffered JSON completion names the provider", async () => {
    const { metadata, seen } = observer();
    const events = await adapter().parseResponse!(
      Response.json({
        id: "gen-2",
        provider: "Sail Research",
        model: "deepseek/deepseek-v4.1-flash-1017",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
      createTestTranslatorBudget(),
      metadata,
    );
    expect(events.at(-1)?.type).toBe("done");
    expect(seen).toEqual(["Sail Research"]);
  });

  test("an upstream that does not name a provider leaves the observer silent", async () => {
    const { metadata, seen } = observer();
    await drain(adapter().parseStream(sse(delta("a"), delta("b")), createTestTranslatorBudget(), metadata));
    expect(seen).toEqual([]);
  });

  test("a provider that is not a string is not an observation", async () => {
    const { metadata, seen } = observer();
    await drain(adapter().parseStream(
      sse(delta("a", { provider: { name: "ModelRun" } }), delta("b", { provider: 7 }), delta("c", { provider: "  " })),
      createTestTranslatorBudget(),
      metadata,
    ));
    expect(seen).toEqual([]);
  });

  test("the tier echo keeps working beside the provider", async () => {
    const { metadata, seen } = observer();
    await drain(adapter().parseStream(
      sse(delta("a", { provider: "ModelRun", service_tier: "default" })),
      createTestTranslatorBudget(),
      metadata,
    ));
    expect(seen).toEqual(["ModelRun"]);
    expect(metadata.outcome.responseServiceTier).toBe("default");
  });

  const wrappedCompletion = (inner: Record<string, unknown>, outer: Record<string, unknown> = {}) => Response.json({
    ...outer,
    data: {
      id: "gen-3",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      ...inner,
    },
  });

  test("a buffered completion wrapped in a data envelope names the provider it carries", async () => {
    const { metadata, seen } = observer();
    const events = await adapter().parseResponse!(
      wrappedCompletion({ provider: "ModelRun" }),
      createTestTranslatorBudget(),
      metadata,
    );
    expect(events.at(-1)?.type).toBe("done");
    expect(seen).toEqual(["ModelRun"]);
  });

  test("an envelope that names the provider is the fallback, and the wrapped completion wins when both do", async () => {
    const fallback = observer();
    await adapter().parseResponse!(wrappedCompletion({}, { provider: "Outer" }), createTestTranslatorBudget(), fallback.metadata);
    expect(fallback.seen).toEqual(["Outer"]);

    const both = observer();
    await adapter().parseResponse!(wrappedCompletion({ provider: "Inner" }, { provider: "Outer" }), createTestTranslatorBudget(), both.metadata);
    expect(both.seen.at(-1)).toBe("Inner");
  });

  test("the tier echo of a wrapped completion is still read from the envelope only", async () => {
    const { metadata } = observer();
    await adapter().parseResponse!(
      wrappedCompletion({ provider: "ModelRun", service_tier: "inner-tier" }, { service_tier: "default" }),
      createTestTranslatorBudget(),
      metadata,
    );
    expect(metadata.outcome.responseServiceTier).toBe("default");
  });
});

describe("inference provider observer", () => {
  test("a value seen before the sink is bound is replayed to it", () => {
    const observed = createInferenceProviderObserver();
    observed.observeInferenceProvider("DeepInfra");
    const seen: string[] = [];
    observed.bindInferenceProviderSink(value => seen.push(value));
    expect(seen).toEqual(["DeepInfra"]);
  });

  test("a changed provider is reported again and an unchanged one is not", () => {
    const observed = createInferenceProviderObserver();
    const seen: string[] = [];
    observed.bindInferenceProviderSink(value => seen.push(value));
    for (const value of ["A", "A", "B", "B", "A"]) observed.observeInferenceProvider(value);
    expect(seen).toEqual(["A", "B", "A"]);
  });

  test("a later binding starts a fresh send and never replays the previous response", () => {
    const observed = createInferenceProviderObserver();
    const first: string[] = [];
    observed.bindInferenceProviderSink(value => first.push(value));
    observed.observeInferenceProvider("A");

    // The same serialized request is sent again, as an empty-completion retry does.
    const retry: string[] = [];
    observed.bindInferenceProviderSink(value => retry.push(value));
    expect(retry).toEqual([]);
    // A retry that names the same provider again is a new observation, not a duplicate.
    observed.observeInferenceProvider("A");
    expect(retry).toEqual(["A"]);
  });

  test("control characters and credentials never reach the sink and the length is bounded", () => {
    const observed = createInferenceProviderObserver();
    const seen: string[] = [];
    observed.bindInferenceProviderSink(value => seen.push(value));
    observed.observeInferenceProvider("Model\nRun\u2028\u0007");
    observed.observeInferenceProvider(`Run ${"x".repeat(200)}`);
    // Assembled at run time so the source holds no literal credential for the privacy scan.
    const secret = ["abcdefghij", "klmnopqrst", "uvwxyz0123", "456789"].join("");
    observed.observeInferenceProvider(`Authorization: Bearer ${secret}`);
    expect(seen[0]).toBe("ModelRun");
    expect(seen[1]?.length).toBe(64);
    expect(seen[2]).not.toContain(secret);
  });
});

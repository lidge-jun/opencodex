import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chatMaxImages, MISTRAL_DEFAULT_MAX_IMAGES, prepareChatImages } from "../../../src/adapters/openai-chat/image-limit";
import { buildOpenAIChatPassthroughRequest } from "../../../src/adapters/openai-chat/passthrough";
import { handleResponses } from "../../../src/server/responses/core";
import { providerConfigSeed } from "../../../src/providers/derive";
import { getProviderRegistryEntry } from "../../../src/providers/registry";
import { resetProviderRequestPacingForTest } from "../../../src/providers/request-pacing";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import * as destinationPolicy from "../../../src/lib/destination-policy";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { repoPath } from "../../helpers/repo-root";

const mistral = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig =>
  ({ ...providerConfigSeed(getProviderRegistryEntry("mistral")!), apiKey: "test-mistral-images", ...overrides });
const image = (n: number) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(`image-${n}`).toString("base64")}` } });
/** A self-hosted OpenAI-compatible Chat server, such as vLLM behind its own hostname. */
const gateway = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig =>
  ({ adapter: "openai-chat", baseUrl: "https://vllm.example/v1", apiKey: "test-gateway-images", ...overrides });
const capped = { modelCapabilities: { "vision-model": { maxImagesPerRequest: 16 } } };
/** The `detail` of every image part left in Chat messages, oldest first. */
function details(messages: unknown): unknown[] {
  return (messages as Array<{ content: unknown }>).flatMap(message => Array.isArray(message.content)
    ? message.content.filter(part => part.type === "image_url").map(part => part.image_url.detail) : []);
}
/** Image numbers left in Chat messages, oldest first. */
function kept(messages: unknown): number[] {
  return (messages as Array<{ content: unknown }>).flatMap(message => Array.isArray(message.content)
    ? message.content.filter(part => part.type === "image_url")
      .map(part => Number(Buffer.from(part.image_url.url.split(",")[1], "base64").toString().slice(6)))
    : []);
}
/** Chat messages whose images are numbered 0..count-1 from oldest to newest, split across turns. */
function messages(count: number): unknown[] {
  const out: unknown[] = [{ role: "system", content: "be brief" }];
  for (let n = 0; n < count; n += 2) {
    out.push({ role: "user", content: [{ type: "text", text: `turn ${n}` }, image(n), ...(n + 1 < count ? [image(n + 1)] : [])] });
    out.push({ role: "assistant", content: `seen ${n}` });
  }
  return out;
}

describe("Chat image count limit and detail", () => {
  test("messages at or under the cap, other destinations and malformed shapes are returned as they are", () => {
    const atCap = messages(8);
    expect(prepareChatImages(atCap, mistral(), "mistral-medium-latest")).toBe(atCap);
    const many = messages(21);
    expect(prepareChatImages(many, mistral({ baseUrl: "https://gateway.example/v1" }), "mistral-medium-latest")).toBe(many);
    expect(prepareChatImages("not messages", mistral(), "mistral-medium-latest")).toBe("not messages");
    const malformed = [null, "text", { role: "user", content: "plain" }, { role: "user", content: [null, { type: "image_url" }] }];
    expect((prepareChatImages(malformed, mistral(), "mistral-medium-latest") as typeof malformed).slice(0, 3)).toEqual(malformed.slice(0, 3));

    const manyMalformed = [{ role: "user", content: Array.from({ length: 10_000 }, () => ({ type: "image_url" })) }];
    const sanitized = prepareChatImages(manyMalformed, mistral(), "mistral-medium-latest") as typeof manyMalformed;
    expect(sanitized[0].content.every(part => part.type === "text")).toBe(true);
    expect(manyMalformed[0].content.every(part => part.type === "image_url")).toBe(true);
  });

  test("counts only usable image URLs and accepts the OpenAI string form", () => {
    const content = [
      ...Array.from({ length: 20 }, () => ({ type: "image_url" })),
      ...Array.from({ length: 9 }, (_, n) => ({ type: "image_url", image_url: `https://example.test/${n}.png` })),
    ];
    const history = [{ role: "user", content }];
    const out = prepareChatImages(history, mistral(), "mistral-medium-latest") as typeof history;
    expect(out[0].content.slice(0, 20).every(part => part.type === "text")).toBe(true);
    expect(out[0].content[20]).toEqual({
      type: "text", text: "[image omitted: Mistral accepts at most 8 images per request for this model; older images were dropped]",
    });
    expect(out[0].content.slice(21)).toEqual(content.slice(21));
  });

  test("does not reintroduce the historical per-image coordinate collection", () => {
    const source = readFileSync(repoPath("src/adapters/openai-chat/image-limit.ts"), "utf8");
    const start = source.indexOf("export function prepareChatImages(");
    expect(start).toBeGreaterThanOrEqual(0);
    // Narrow source oracle for the old images.push({ message, part }) index, not
    // a heap bound: required copy-on-write message/content arrays remain allowed.
    const coordinatePush = /\.push\s*\(\s*\{\s*(?:message\s*:\s*\w+\s*,\s*part\s*:\s*\w+|part\s*:\s*\w+\s*,\s*message\s*:\s*\w+)\s*\}\s*\)/;
    expect("images.push({ message: index, part: partIndex })").toMatch(coordinatePush);
    expect(source.slice(start)).not.toMatch(coordinatePush);
  });

  test("prunes a large valid history without mutating input or copying untouched turns", () => {
    const first = Array.from({ length: 5_000 }, (_, n) => image(n));
    const boundary = Array.from({ length: 4_996 }, (_, n) => image(5_000 + n));
    const newest = Array.from({ length: 4 }, (_, n) => image(9_996 + n));
    const history = [
      { role: "system", content: "keep this context" },
      { role: "user", content: first },
      { role: "assistant", content: "preserve turn order" },
      { role: "user", content: boundary },
      { role: "user", content: newest },
    ];
    for (const content of [first, boundary, newest]) {
      for (const part of content) { Object.freeze(part.image_url); Object.freeze(part); }
      Object.freeze(content);
    }
    for (const message of history) Object.freeze(message);
    Object.freeze(history);
    const before = JSON.stringify(history);

    const out = prepareChatImages(history, mistral(), "mistral-medium-latest") as typeof history;
    expect(kept(out)).toEqual([9_992, 9_993, 9_994, 9_995, 9_996, 9_997, 9_998, 9_999]);
    expect(out).not.toBe(history);
    expect(out).toHaveLength(history.length);
    expect(out[0]).toBe(history[0]);
    expect(out[2]).toBe(history[2]);
    expect(out[4]).toBe(history[4]);
    expect(out[1]).not.toBe(history[1]);
    expect(out[3]).not.toBe(history[3]);
    const firstOut = out[1].content as unknown[];
    const boundaryOut = out[3].content as unknown[];
    const note = { type: "text", text: "[image omitted: Mistral accepts at most 8 images per request for this model; older images were dropped]" };
    expect(firstOut).toHaveLength(first.length);
    expect(boundaryOut).toHaveLength(boundary.length);
    expect(firstOut.every(part => part === firstOut[0])).toBe(true);
    expect(firstOut[0]).toEqual(note);
    expect(boundaryOut.slice(0, -4).every(part => part === firstOut[0])).toBe(true);
    expect(boundaryOut.slice(-4)).toEqual(boundary.slice(-4));
    expect(boundaryOut.at(-1)).toBe(boundary.at(-1));
    expect(JSON.stringify(history)).toBe(before);
    expect(kept(history)).toHaveLength(10_000);
  });

  test("keeps the newest images across turns, names the cap and leaves the history untouched", () => {
    const history = messages(21);
    const before = structuredClone(history);
    const out = prepareChatImages(history, mistral(), "mistral-medium-latest") as Array<{ content: unknown }>;
    expect(kept(out)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    expect((out[1].content as unknown[])[0]).toEqual({ type: "text", text: "turn 0" });
    expect((out[1].content as unknown[])[1]).toEqual({
      type: "text", text: "[image omitted: Mistral accepts at most 8 images per request for this model; older images were dropped]",
    });
    expect(history).toEqual(before);
    expect(out[out.length - 1]).toBe(history[history.length - 1]);
  });

  test("counts images promoted from tool results like any other message", () => {
    const history = messages(8);
    history.push({ role: "tool", tool_call_id: "c1", content: "see below" });
    history.push({ role: "user", content: [{ type: "text", text: "[ocx] image output from the preceding tool result(s):" }, image(8)] });
    expect(kept(prepareChatImages(history, mistral(), "mistral-medium-latest"))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("declared caps outrank the registry's measured ones, which outrank the documented default", () => {
    expect(chatMaxImages(mistral(), "deepseek-v4-1-flash-1017")).toBe(20);
    expect(chatMaxImages(mistral(), "mistral-large-4")).toBe(100);
    expect(chatMaxImages(mistral(), "mistral-medium-2604")).toBe(MISTRAL_DEFAULT_MAX_IMAGES);
    expect(chatMaxImages(mistral({ modelCapabilities: { "deepseek-v4-1-flash-1017": { mistralMaxImages: 4 } } }), "deepseek-v4-1-flash-1017")).toBe(4);
    expect(chatMaxImages(mistral(), "constructor")).toBe(MISTRAL_DEFAULT_MAX_IMAGES);
    expect(chatMaxImages(mistral({ modelCapabilities: { "mistral-large-4": { maxImagesPerRequest: 50 } } }), "mistral-large-4")).toBe(50);
    expect(chatMaxImages(mistral({ modelCapabilities: { "deepseek-v4-1-flash-1017": { mistralMaxImages: 4, maxImagesPerRequest: 6 } } }),
      "deepseek-v4-1-flash-1017")).toBe(6);
    expect(chatMaxImages(gateway(capped), "vision-model")).toBe(16);
    expect(chatMaxImages(gateway(), "vision-model")).toBeUndefined();
    expect(chatMaxImages(gateway(capped), "other-model")).toBeUndefined();
    expect(chatMaxImages(gateway({ modelCapabilities: { "vision-model": { mistralMaxImages: 4 } } }), "vision-model")).toBeUndefined();
  });

  test("native Chat replaces missing image references without consuming the valid cap", () => {
    const bad = [{ type: "image_url" }, { type: "image_url", image_url: "" }, { type: "image_url", image_url: { url: 42 } }];
    const content = [...bad, ...Array.from({ length: 8 }, (_, n) => image(n)), ...bad];
    const history = [{ role: "user", content }];
    const before = JSON.stringify(history);
    const request = buildOpenAIChatPassthroughRequest(mistral(), { messages: history }, "mistral-medium-latest", false);
    const sent = JSON.parse(request.body).messages;
    expect(sent[0].content.filter((part: { type: string }) => part.type === "image_url")).toHaveLength(8);
    expect(kept(sent)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(JSON.stringify(history)).toBe(before);
    const other = prepareChatImages(history, mistral({ baseUrl: "https://gateway.example/v1" }), "mistral-medium-latest");
    expect(other).toBe(history);
  });

  test("native Chat Completions bodies are capped the same way", () => {
    const history = messages(21);
    const request = buildOpenAIChatPassthroughRequest(mistral(), { messages: history }, "deepseek-v4-1-flash-1017", false);
    expect(kept(JSON.parse(request.body).messages)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
    const elsewhere = buildOpenAIChatPassthroughRequest(mistral({ baseUrl: "https://gateway.example/v1" }), { messages: history },
      "deepseek-v4-1-flash-1017", false);
    expect(kept(JSON.parse(elsewhere.body).messages)).toHaveLength(21);
  });

  test("native Chat Completions to another destination honors a declared cap and omitImageDetail", () => {
    const history = (messages(21) as Array<{ role: string; content: unknown }>).map(message => Array.isArray(message.content)
      ? { ...message, content: message.content.map(part => part.type === "image_url"
        ? { ...part, image_url: { ...part.image_url, detail: "original" } } : part) }
      : message);
    const before = JSON.stringify(history);
    const sent = (provider: OcxProviderConfig) =>
      JSON.parse(buildOpenAIChatPassthroughRequest(provider, { messages: history }, "vision-model", false).body).messages;

    const both = sent(gateway({ ...capped, omitImageDetail: true }));
    expect(kept(both)).toEqual(Array.from({ length: 16 }, (_, n) => n + 5));
    expect(both[1].content[1]).toEqual({
      type: "text", text: "[image omitted: the provider accepts at most 16 images per request for this model; older images were dropped]",
    });
    expect(details(both)).toEqual(Array(16).fill(undefined));
    expect(details(sent(gateway(capped)))).toEqual(Array(16).fill("original"));
    const omitOnly = sent(gateway({ omitImageDetail: true }));
    expect(kept(omitOnly)).toHaveLength(21);
    expect(details(omitOnly)).toEqual(Array(21).fill(undefined));
    expect(details(sent(gateway()))).toEqual(Array(21).fill("original"));
    expect(JSON.stringify(history)).toBe(before);
  });

  test("translated turns to another destination honor a declared cap and omitImageDetail", async () => {
    const restoreFetch = globalThis.fetch;
    const releaseSpend = acquireOwnedSpendHome();
    const resolved = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    const sent: string[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url) === "https://vllm.example/v1/chat/completions") sent.push(String(init?.body));
      return Response.json({ object: "error", message: "stop here" }, { status: 400 });
    }) as typeof fetch;
    const send = async (provider: OcxProviderConfig) => {
      const content = Array.from({ length: 21 }, (_, n) => ({ type: "input_image", image_url: image(n).image_url.url, detail: "original" }));
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "vllm/vision-model", input: [{ type: "message", role: "user", content }] }) }),
        { providers: { vllm: provider } } as OcxConfig, { model: "", provider: "" });
      await response.text();
      return JSON.parse(sent.at(-1)!).messages;
    };
    try {
      const both = await send(gateway({ ...capped, omitImageDetail: true }));
      expect(kept(both)).toEqual(Array.from({ length: 16 }, (_, n) => n + 5));
      expect(details(both)).toEqual(Array(16).fill(undefined));
      const neither = await send(gateway());
      expect(kept(neither)).toHaveLength(21);
      expect(details(neither)).toEqual(Array(21).fill("high"));
    } finally { globalThis.fetch = restoreFetch; resolved.mockRestore(); resetProviderRequestPacingForTest(); releaseSpend(); }
  });

  test("the outbound request honors measured, declared and default caps, also under a custom provider name", async () => {
    const restoreFetch = globalThis.fetch;
    const releaseSpend = acquireOwnedSpendHome();
    const sent: string[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url) === "https://api.mistral.ai/v1/chat/completions") sent.push(String(init?.body));
      return Response.json({ object: "error", message: "stop here" }, { status: 400 });
    }) as typeof fetch;
    const send = async (name: string, provider: OcxProviderConfig, model: string) => {
      const content = Array.from({ length: 21 }, (_, n) => ({ type: "input_image", image_url: image(n).image_url.url }));
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `${name}/${model}`, input: [{ type: "message", role: "user", content }] }) }),
        { providers: { [name]: provider } } as OcxConfig, { model: "", provider: "" });
      await response.text();
      return kept(JSON.parse(sent.at(-1)!).messages);
    };
    const declared = mistral({ modelCapabilities: { "mistral-small-2603": { mistralMaxImages: 3 } } });
    const custom: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://api.mistral.ai/v1", apiKey: "test-mistral-images" };
    try {
      expect(await send("mistral", mistral(), "deepseek-v4-1-flash-1017")).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
      expect(await send("mistral", mistral(), "mistral-medium-latest")).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
      expect(await send("mistral", declared, "mistral-small-2603")).toEqual([18, 19, 20]);
      expect(await send("my-mistral", custom, "deepseek-v4-1-flash-1017")).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
    } finally { globalThis.fetch = restoreFetch; resetProviderRequestPacingForTest(); releaseSpend(); }
  });
});

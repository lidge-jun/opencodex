import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegisteredAdapter } from "../../src/adapters/registry";
import { withEmbeddingModelGuard } from "../../src/adapters/embedding-model-guard";
import { comboConfigIssues } from "../../src/combos/types";
import { clearModelCache } from "../../src/codex/model-cache";
import { fetchProviderModels } from "../../src/codex/catalog/provider-models";
import { loadConfig, saveConfig } from "../../src/config";
import { configSchema } from "../../src/config/schema/config-schema";
import { providerConfigSchema } from "../../src/config/schema/leaf-validators";
import { getDefaultConfig } from "../../src/config";
import * as destinationPolicy from "../../src/lib/destination-policy";
import { carryProviderCompatFields, PROVIDER_COMPAT_CARRY_FIELDS } from "../../src/server/management/provider-overwrite-carry";
import { providerManagementConfigError } from "../../src/server/auth-cors";
import { handleEmbeddingsRoute, openaiEmbeddingsUrl } from "../../src/server/embeddings";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { abortAndReleaseAllTurns, getActiveTurnCount, sessionLaneMetrics, trackStreamLifetime } from "../../src/server/lifecycle";
import { resetWorkflowBudgetsForTest, workflowBudgetSnapshot } from "../../src/lib/workflow-budget";
import { observeRequestLogsForTests } from "../../src/server/request-log";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const KEY = "ocx_data_embedkey0001";
const UPSTREAM_KEY = "sk-embed-upstream";
const CALLER_SECRET = "caller-secret-not-for-upstream";
const EMBED_URL = "https://embed.example.test/v1/embeddings";
const PAYLOAD = '{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.25,0.5]}],"model":"bge-m3","usage":{"prompt_tokens":4,"total_tokens":4}}';

const previousHome = process.env.OPENCODEX_HOME;
const previousDataToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const originalFetch = globalThis.fetch;
let home = "";
let server: ReturnType<typeof startServer> | undefined;
let calls: Array<{ url: string; headers: Headers; body: string }> = [];

function provider(extra: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://embed.example.test/v1/chat/completions",
    authMode: "key",
    apiKey: UPSTREAM_KEY,
    models: ["chat-model", "bge-m3"],
    embeddingModels: ["bge-m3"],
    headers: { "X-Provider-Trace": "keep" },
    ...extra,
  };
}

function baseConfig(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "embed",
    providers: { embed: provider() },
    apiKeys: [{ id: "embed-key", name: "embed", key: KEY, createdAt: "2026-12-17T00:00:00.000Z" }],
    ...extra,
  } as OcxConfig;
}

function installFetch(reply: (url: string, signal?: AbortSignal | null) => Response | Promise<Response>): void {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.includes("embed.example.test") && !url.includes("192.168.9.9")) return originalFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, headers, body });
    return reply(url, init?.signal);
  }) as typeof fetch;
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL(path, server!.url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencodex-api-key": KEY, ...headers },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-embeddings-"));
  process.env.OPENCODEX_HOME = home;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  installFetch(() => new Response(PAYLOAD, { status: 200, headers: { "content-type": "application/json" } }));
});

afterEach(async () => {
  if (server) await server.stop(true);
  server = undefined;
  globalThis.fetch = originalFetch;
  clearModelCache("embed-static-test");
  clearModelCache("embed-live-test");
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousDataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousDataToken;
  if (home) removeTreeWithRetry(home);
  home = "";
});

describe("embeddingModels configuration", () => {
  test("accepts exact ids and rejects a blank entry", () => {
    const ok = providerConfigSchema.safeParse(provider());
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.embeddingModels).toEqual(["bge-m3"]);
    expect(providerManagementConfigError("embed", { ...provider(), embeddingModels: ["  "] })).toContain("embeddingModels");
    const loaded = configSchema.safeParse({
      ...getDefaultConfig(),
      defaultProvider: "embed",
      providers: { embed: { ...provider(), embeddingModels: [" bge-m3 "] } },
    });
    expect(loaded.success).toBe(true);
    if (loaded.success) expect(loaded.data.providers.embed?.embeddingModels).toEqual(["bge-m3"]);
    const blank = configSchema.safeParse({
      ...getDefaultConfig(),
      defaultProvider: "embed",
      providers: { embed: { ...provider(), embeddingModels: [" "] } },
    });
    expect(blank.success).toBe(false);
  });

  test("carries embeddingModels on the same destination and drops them when the destination moves", () => {
    expect(PROVIDER_COMPAT_CARRY_FIELDS).toContain("embeddingModels");
    const live = provider();
    const kept = provider({ embeddingModels: undefined });
    delete kept.embeddingModels;
    carryProviderCompatFields(kept, live, { submitted: new Set(), namesAuthMode: true });
    expect(kept.embeddingModels).toEqual(["bge-m3"]);
    const moved = provider({ baseUrl: "https://other.example.test/v1", embeddingModels: undefined });
    delete moved.embeddingModels;
    carryProviderCompatFields(moved, live, { submitted: new Set(), namesAuthMode: true });
    expect(moved.embeddingModels).toBeUndefined();
  });

  test("rejects an embedding id as a combo target", () => {
    const providers = { embed: provider() };
    const issues = comboConfigIssues("mix", { targets: [{ provider: "embed", model: "bge-m3" }] }, providers);
    expect(issues.some(issue => issue.message.includes("embedding model"))).toBe(true);
    const chat = comboConfigIssues("mix", { targets: [{ provider: "embed", model: "chat-model" }] }, providers);
    expect(chat.some(issue => issue.message.includes("embedding model"))).toBe(false);
  });

  test("builds an embeddings URL without userinfo, query, hash, or a chat suffix", () => {
    expect(openaiEmbeddingsUrl("https://user:pass@embed.example.test/v1/chat/completions/?q=1#frag"))
      .toBe(EMBED_URL);
    expect(openaiEmbeddingsUrl("https://embed.example.test/v1/")).toBe(EMBED_URL);
  });
});

describe("chat exclusion", () => {
  test("static and live catalogs omit embedding ids and keep chat ids", async () => {
    const staticRows = await fetchProviderModels("embed-static-test", {
      ...provider(), baseUrl: "https://embed.example.test/v1", liveModels: false,
    }, 0);
    expect(staticRows.map(row => row.id)).toEqual(["chat-model"]);

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({ object: "list", data: [
          { id: "bge-m3", object: "model" },
          { id: "chat-model", object: "model" },
        ] });
      },
    });
    try {
      const liveRows = await fetchProviderModels("embed-live-test", {
        ...provider({ baseUrl: upstream.url + "v1", allowPrivateNetwork: true, liveModels: true }),
      }, 0);
      expect(liveRows.map(row => row.id)).toContain("chat-model");
      expect(liveRows.map(row => row.id)).not.toContain("bge-m3");
    } finally {
      upstream.stop(true);
    }
  });

  test("the registered adapter refuses an embedding model before build or runTurn", async () => {
    const registered = createRegisteredAdapter(provider());
    expect(() => registered.buildRequest({ modelId: "bge-m3" } as never)).toThrow(/embeddings/);
    const events: Array<{ type?: string; status?: number; retryable?: boolean }> = [];
    const guarded = withEmbeddingModelGuard({
      buildRequest() { throw new Error("built"); },
      async runTurn() { throw new Error("ran"); },
    } as never, provider());
    await guarded.runTurn!({ modelId: "bge-m3" } as never, undefined, event => events.push(event));
    expect(events[0]).toMatchObject({ type: "error", status: 400, retryable: false });
  });
});

describe("POST /v1/embeddings", () => {
  beforeEach(() => {
    saveConfig(baseConfig());
    server = startServer(0);
  });

  test("requires a bearer or dedicated key and rejects x-api-key", async () => {
    const missing = await fetch(new URL("/v1/embeddings", server!.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "embed/bge-m3", input: "hi" }),
    });
    expect(missing.status).toBe(401);
    const apiKeyOnly = await fetch(new URL("/v1/embeddings", server!.url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY },
      body: JSON.stringify({ model: "embed/bge-m3", input: "hi" }),
    });
    expect(apiKeyOnly.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("forwards a whitelisted body to the native model and records usage for the key", async () => {
    const logs: Array<{ model?: string; provider?: string; apiKeyId?: string; admissionKind?: string; usage?: { inputTokens: number; totalTokens: number; outputTokens: number } }> = [];
    const stop = observeRequestLogsForTests(entry => logs.push(entry));
    try {
      const response = await post("/v1/embeddings", {
        model: "embed/bge-m3",
        input: "hello",
        dimensions: 8,
        encoding_format: "float",
        user: "tenant-a",
      }, { authorization: "Bearer " + KEY, "x-api-key": CALLER_SECRET, "x-opencodex-api-key": KEY });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(PAYLOAD);
    } finally {
      stop();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(EMBED_URL);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer " + UPSTREAM_KEY);
    expect(calls[0]!.headers.get("x-api-key")).toBeNull();
    expect(calls[0]!.body).not.toContain(KEY);
    expect(calls[0]!.body).not.toContain(CALLER_SECRET);
    expect(calls[0]!.headers.get("x-provider-trace")).toBe("keep");
    expect(JSON.parse(calls[0]!.body)).toEqual({
      model: "bge-m3", input: "hello", dimensions: 8, encoding_format: "float", user: "tenant-a",
    });
    expect(logs.at(-1)).toMatchObject({
      provider: "embed",
      model: "bge-m3",
      apiKeyId: "embed-key",
      admissionKind: "configured",
      usage: { inputTokens: 4, totalTokens: 4, outputTokens: 0 },
    });
  });

  test("refuses bare, combo, unknown, and undeclared models without a send", async () => {
    for (const model of ["bge-m3", "combo/mix", "missing/bge-m3", "embed/chat-model"]) {
      calls = [];
      const response = await post("/v1/embeddings", { model, input: "hello" });
      expect(response.status, model).toBe(404);
      const body = await response.json() as { error?: { code?: string } };
      expect(body.error?.code, model).toBe("model_not_found");
      expect(calls, model).toHaveLength(0);
    }
  });

  test("rejects a body field outside the embeddings whitelist", async () => {
    const response = await post("/v1/embeddings", { model: "embed/bge-m3", input: "hello", messages: [] });
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
    const badFormat = await post("/v1/embeddings", { model: "embed/bge-m3", input: "hello", encoding_format: "hex" });
    expect(badFormat.status).toBe(400);
    const badDimensions = await post("/v1/embeddings", { model: "embed/bge-m3", input: [1, 2], dimensions: 0 });
    expect(badDimensions.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("maps upstream errors and redirects to a fixed error without echoing the body", async () => {
    installFetch(() => new Response(JSON.stringify({ error: "upstream-secret-detail" }), {
      status: 418, headers: { "content-type": "application/json", location: "https://evil.example/steal" },
    }));
    const failed = await post("/v1/embeddings", { model: "embed/bge-m3", input: ["hello", "world"] });
    const failedText = await failed.text();
    expect(failed.status).toBe(502);
    expect(failedText).not.toContain("upstream-secret-detail");
    expect(failedText).not.toContain("418");
    expect(failed.headers.get("location")).toBeNull();
    installFetch(() => new Response("redirect-secret", { status: 302, headers: { location: "https://evil.example/steal" } }));
    const redirected = await post("/v1/embeddings", { model: "embed/bge-m3", input: [[1, 2], [3]] });
    const redirectedText = await redirected.text();
    expect(redirected.status).toBe(502);
    expect(redirectedText).not.toContain("redirect-secret");
    expect(redirectedText).not.toContain("evil.example");
    expect(redirected.headers.get("location")).toBeNull();
  });

  test("refuses an embedding model on chat and responses, and still serves another model", async () => {
    installFetch(url => new Response(url.includes("/embeddings") ? PAYLOAD : JSON.stringify({
      id: "chatcmpl-1", object: "chat.completion", created: 1, model: "chat-model",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const chat = await post("/v1/chat/completions", {
      model: "embed/bge-m3", messages: [{ role: "user", content: "hi" }],
    });
    expect(chat.status).toBeGreaterThanOrEqual(400);
    expect(calls.filter(call => call.url.includes("embed.example.test"))).toHaveLength(0);
    const responses = await post("/v1/responses", { model: "embed/bge-m3", input: "hi" });
    expect(responses.status).toBeGreaterThanOrEqual(400);
    expect(calls.filter(call => call.url.includes("embed.example.test"))).toHaveLength(0);
    const allowed = await post("/v1/chat/completions", {
      model: "embed/chat-model", messages: [{ role: "user", content: "hi" }], stream: false,
    });
    expect(allowed.status).toBe(200);
    expect(calls.some(call => call.url.includes("/chat/completions"))).toBe(true);
    expect(calls.some(call => call.url.includes("/embeddings"))).toBe(false);
  });
});

describe("direct embeddings route", () => {
  async function direct(config: OcxConfig, model = "embed/bge-m3", signal?: AbortSignal, root?: string): Promise<Response> {
    return handleEmbeddingsRoute({
      req: new Request("http://127.0.0.1/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json", ...(root && { "x-codex-parent-thread-id": root }) },
        signal,
        body: JSON.stringify({ model, input: "hello" }),
      }),
      config,
      policy: config,
      requestServer: undefined,
      drainingResponse: () => new Response("draining", { status: 503 }),
      runAdmittedHttpTurn: createAdmittedHttpTurn(() => undefined, () => new Response(null, { status: 503 })),
      requestMetricsLogContext: {},
    });
  }

  test("only the buffer stays reserved during delivery, including until disconnect or forced shutdown", async () => {
    const config = baseConfig({ hostname: "127.0.0.1" });
    const before = getActiveTurnCount();
    const client = new AbortController();
    const held: Response[] = [];
    try {
      held.push(await direct(config, undefined, client.signal));
      for (let i = 1; i < 4; i++) held.push(await direct(config));
      expect(held.map(r => r.status)).toEqual([200, 200, 200, 200]);
      expect(getActiveTurnCount()).toBe(before);
      const refused = await direct(config);
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(calls).toHaveLength(4);
      expect(await held[1]!.text()).toBe(PAYLOAD);
      held.push(await direct(config));
      expect(held[4]!.status).toBe(200);
      await held[2]!.body!.cancel();
      client.abort();
      await expect(held[0]!.text()).rejects.toThrow();
      held.push(await direct(config), await direct(config));
      expect(held.slice(5).map(r => r.status)).toEqual([200, 200]);
      expect((await direct(config)).status).toBe(503);
      abortAndReleaseAllTurns(new Error("forced drain"));
      for (const response of held.slice(3)) await expect(response.text()).rejects.toThrow("forced drain");
      for (let i = 0; i < 4; i++) held.push(await direct(config));
      expect(held.slice(-4).map(r => r.status)).toEqual([200, 200, 200, 200]);
    } finally {
      for (const response of held) if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
    }
    expect(getActiveTurnCount()).toBe(before);
  });

  test("silent local headers and bodies cannot hold all four reservations indefinitely", async () => {
    const config = baseConfig({ hostname: "127.0.0.1", providers: {
      local: provider({ baseUrl: "http://192.168.9.9/v1", allowPrivateNetwork: true }),
      embed: provider(),
    } });
    const before = getActiveTurnCount();
    const client = new AbortController();
    const stalled = Promise.withResolvers<void>();
    let waiting = 0;
    let cancelled = 0;
    const entered = () => { if (++waiting === 4) stalled.resolve(); };
    installFetch((url, signal) => {
      if (url === EMBED_URL) return new Response(PAYLOAD);
      if (calls.length <= 2) return new Promise<Response>((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        entered();
      });
      return new Response(new ReadableStream<Uint8Array>({
        pull: entered,
        cancel() { cancelled++; },
      }, { highWaterMark: 0 }));
    });
    // Fire just the reservation clocks once two sends and two reads are blocked.
    const expire: Array<() => void> = [];
    const original = globalThis.setTimeout;
    const clock = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 600_000) expire.push(callback);
      return original(callback, ms, ...args);
    }) as typeof setTimeout);
    const pending = Array.from({ length: 4 }, () => direct(config, "local/bge-m3", client.signal));
    const held: Response[] = [];
    try {
      await Promise.race([stalled.promise, ...pending]);
      expect(waiting).toBe(4);
      expect((await direct(config)).status).toBe(503);
      expect(calls).toHaveLength(4);
      expect(expire).toHaveLength(4);
      for (const fire of expire) fire();
      expect((await Promise.all(pending)).map(r => r.status)).toEqual([502, 502, 502, 502]);
      expect(cancelled).toBe(2);
      expect(getActiveTurnCount()).toBe(before);
      for (let i = 0; i < 4; i++) held.push(await direct(config));
      expect(held.map(r => r.status)).toEqual([200, 200, 200, 200]);
    } finally {
      clock.mockRestore();
      client.abort();
      await Promise.allSettled(pending);
      for (const response of held) await response.body?.cancel();
    }
    expect(getActiveTurnCount()).toBe(before);
  });

  test("buffered embeddings return turn, lane and workflow capacity without releasing a later stream's slots", async () => {
    const root = "embeddings-handoff";
    const config = baseConfig({ hostname: "127.0.0.1" });
    const before = getActiveTurnCount();
    const active = () => workflowBudgetSnapshot(root)?.active;
    const lanes = sessionLaneMetrics().active;
    const duringDispatch: Array<Array<number | undefined>> = [];
    installFetch(() => {
      duringDispatch.push([getActiveTurnCount(), sessionLaneMetrics().active, active()]);
      return new Response(PAYLOAD);
    });
    const held: Response[] = [];
    try {
      for (let i = 0; i < 2; i++) held.push(await direct(config, undefined, undefined, root));
      expect(held.map(r => r.status)).toEqual([200, 200]);
      expect(duringDispatch).toEqual([[before + 1, lanes + 1, 1], [before + 1, lanes + 1, 1]]);
      expect(getActiveTurnCount()).toBe(before);
      expect(sessionLaneMetrics().active).toBe(lanes);
      expect(active()).toBe(0);

      const run = createAdmittedHttpTurn(() => undefined, () => new Response(null, { status: 503 }));
      const req = new Request("http://127.0.0.1/v1/responses", {
        method: "POST", headers: { "x-codex-parent-thread-id": root }, body: "{}",
      });
      const streamed = await run(req, config, async lease =>
        new Response(trackStreamLifetime(new Response("ok").body!, new AbortController(), undefined, lease)));
      held.push(streamed);
      expect(active()).toBe(1);
      await held[0]!.body!.cancel();
      expect(await held[1]!.text()).toBe(PAYLOAD);
      expect(getActiveTurnCount()).toBe(before + 1);
      expect(sessionLaneMetrics().active).toBe(lanes + 1);
      expect(active()).toBe(1);
      expect(await streamed.text()).toBe("ok");
      expect(active()).toBe(0);
    } finally {
      for (const response of held) if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
      resetWorkflowBudgetsForTest();
    }
    expect(getActiveTurnCount()).toBe(before);
    expect(sessionLaneMetrics().active).toBe(lanes);
  });

  test("invalid UTF-8 inside a JSON string is rejected without replacing bytes", async () => {
    const before = getActiveTurnCount();
    installFetch(() => new Response(new Uint8Array([0x22, 0xff, 0x22])));
    const response = await direct(baseConfig({ hostname: "127.0.0.1" }));
    expect(response.status).toBe(502);
    expect(getActiveTurnCount()).toBe(before);
  });

  test("failed upstream reads and invalid JSON return response capacity", async () => {
    const config = baseConfig({ hostname: "127.0.0.1" });
    const before = getActiveTurnCount();
    installFetch(() => calls.length % 2
      ? new Response(new ReadableStream({ start(controller) { controller.error(new Error("read failed")); } }))
      : new Response("{"));
    for (let i = 0; i < 6; i++) expect((await direct(config)).status).toBe(502);
    expect(calls).toHaveLength(6);
    expect(getActiveTurnCount()).toBe(before);
  });

  test("refuses oauth and forward providers without a send", async () => {
    for (const authMode of ["oauth", "forward"] as const) {
      calls = [];
      const response = await direct({
        ...baseConfig(), hostname: "127.0.0.1",
        providers: { embed: provider({ authMode, apiKey: undefined }) },
      });
      expect(response.status, authMode).toBe(400);
      expect(calls, authMode).toHaveLength(0);
    }
  });

  test("refuses a private destination that is not allowed to use the private network", async () => {
    calls = [];
    const response = await direct({
      ...baseConfig(), hostname: "127.0.0.1",
      providers: { embed: provider({ baseUrl: "http://192.168.9.9/v1" }) },
    });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain("192.168.9.9");
    expect(calls).toHaveLength(0);
    expect(destinationPolicy.providerDestinationResolvedError).toBeTypeOf("function");
  });

  test("a hostname the destination policy refuses (for example one resolving to a private address) gets no send", async () => {
    calls = [];
    const refused = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue("resolves to a private address");
    try {
      const response = await direct({ ...baseConfig(), hostname: "127.0.0.1" });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("private address");
      expect(calls).toHaveLength(0);
      expect(refused).toHaveBeenCalled();
    } finally { refused.mockRestore(); }
  });

  test("a scoped key cannot call an embedding model outside its list", async () => {
    saveConfig(baseConfig({
      apiKeys: [{ id: "embed-key", name: "embed", key: KEY, createdAt: "2026-12-17T00:00:00.000Z", allowedModels: ["chat-model"] }],
    }));
    server = startServer(0);
    const response = await post("/v1/embeddings", { model: "embed/bge-m3", input: "hello" });
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
    const saved = loadConfig();
    expect(saved.apiKeys?.[0]?.allowedModels).toEqual(["chat-model"]);
  });
});

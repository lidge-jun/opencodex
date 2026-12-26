import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { registerUpstreamRewriter, resetUpstreamRewritersForTests } from "../../src/plugins/upstream-hooks";
import { readAttemptWire } from "../../src/server/responses/attempt-wire-marks";
import { providerFetch, sendWithConnectionPolicy } from "../../src/server/responses/fetch-helpers";
import {
  bindUpstreamRequestCompressionConfig,
  compressUpstreamRequestBody,
  MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES,
  MAX_COMPRESSIBLE_BODY_BYTES,
  prepareUpstreamRequestBody,
  setUpstreamRequestCompressionForTests,
} from "../../src/server/responses/request-compression";
import { selfContainedResponsesBody } from "../../src/server/responses/reset-replay";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const { handleOwnedResponses: handleResponses } = await import("../helpers/response-replay-owner");

const releaseSpendHome = acquireOwnedSpendHome();
afterAll(() => releaseSpendHome());

const CODEX_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

let warnings: string[] = [];
let warnSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  warnings = [];
  warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  warnSpy?.mockRestore();
  bindUpstreamRequestCompressionConfig(null);
  setUpstreamRequestCompressionForTests({
    compressor: null,
    backgroundGzip: null,
    backgroundZstd: null,
    maxBodyBytes: null,
    maxBackgroundBodyBytes: null,
    gzipTimeoutMs: null,
  });
  resetUpstreamRewritersForTests();
});

const resetError = () =>
  Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });

const compactionResponse = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  output: [{ id: `cmp_${id}`, type: "compaction", encrypted_content: "enc_compacted_payload" }],
  usage: { input_tokens: 100, output_tokens: 20 },
});

const compactionSse = (id: string) =>
  new Response(
    [
      { type: "response.created", response: { id, status: "in_progress" } },
      { type: "response.completed", response: compactionResponse(id) },
    ]
      .map(event => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const committedThenResetSse = (id: string) => {
  const encoder = new TextEncoder();
  let step = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          step = 1;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } })}\n\n`
              + `data: ${JSON.stringify({
                type: "response.output_item.done",
                output_index: 0,
                item: { id: `cmp_${id}`, type: "compaction", encrypted_content: "enc_committed" },
              })}\n\n`,
            ),
          );
          return;
        }
        controller.error(resetError());
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

const compactRequest = (overrides: Record<string, unknown> = {}) =>
  new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "fixture/model",
      stream: true,
      store: false,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "long history" }] },
        { type: "compaction_trigger" },
      ],
      tools: [{ type: "function", name: "read_file" }],
      ...overrides,
    }),
  });

function compactFixture(
  prefix: string,
  extra: Partial<OcxProviderConfig>,
  plan: ("reset" | "answer" | "committed-reset")[],
) {
  const sends: Record<string, unknown>[] = [];
  const provider: OcxProviderConfig & { fetch?: typeof globalThis.fetch } = {
    adapter: "openai-responses",
    baseUrl: "https://gateway.example.test/v1",
    apiKey: "fixture-key",
    models: ["model"],
    supportsNativeCompactionTrigger: true,
    ...extra,
    fetch: async (_input, init) => {
      sends.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const action = plan.shift() ?? "answer";
      if (action === "reset") throw resetError();
      if (action === "committed-reset") return committedThenResetSse(`${prefix}_${sends.length}`);
      return compactionSse(`${prefix}_${sends.length}`);
    },
  };
  const cfg = { port: 0, defaultProvider: "fixture", providers: { fixture: provider } } satisfies OcxConfig;
  return { cfg, sends };
}

describe("compaction_trigger reset replay (#10183)", () => {
  const baseCompactBody = {
    store: false,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
      { type: "compaction_trigger" },
    ],
    tools: [{ type: "function", name: "read_file" }],
  };

  test("selfContainedResponsesBody accepts stateless compaction_trigger with client-only tools", () => {
    expect(selfContainedResponsesBody(baseCompactBody)).toBe(true);
    expect(
      selfContainedResponsesBody({
        store: false,
        input: [{ type: "compaction_trigger" }],
      }),
    ).toBe(true);
  });

  test("selfContainedResponsesBody still refuses compaction_trigger when unsafe", () => {
    for (const unsafe of [
      { store: true },
      { store: undefined },
      { background: true },
      { previous_response_id: "resp_unexpanded" },
      { conversation: "conv_1" },
      { stream_id: "stream_1" },
      { tools: [{ type: "web_search" }] },
      { tools: [{ type: "function", name: "read" }, { type: "mcp", server_label: "s" }] },
      { tools: [{ type: "code_interpreter" }] },
      { tools: [{ type: "shell" }] },
      { tools: [{ type: "tool_search", execution: "server" }] },
      { input: [...baseCompactBody.input, { type: "additional_tools", tools: [{ type: "web_search" }] }] },
      { input: [...baseCompactBody.input, { type: "image_generation_call", id: "ig_1" }] },
    ]) {
      expect(selfContainedResponsesBody({ ...baseCompactBody, ...unsafe })).toBe(false);
    }
  });

  test("pre-header reset on /compact is replaced when retryOnReset is opted in", async () => {
    const f = compactFixture("cmp_ok", { retryOnReset: { enabled: true, replacements: 2 } }, ["reset", "answer"]);
    const res = await handleResponses(compactRequest(), f.cfg, { model: "", provider: "" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"compaction"');
    expect(text).toContain('"type":"response.completed"');
    expect(f.sends).toHaveLength(2);
  });

  test("pre-header reset on /compact stays refused when store is not false", async () => {
    const f = compactFixture("cmp_store", { retryOnReset: { enabled: true, replacements: 2 } }, ["reset", "answer"]);
    const res = await handleResponses(compactRequest({ store: true }), f.cfg, { model: "", provider: "" });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("upstream_reset_replay_refused");
    expect(f.sends).toHaveLength(1);
    expect(warnings.some(line => line.includes("ambiguous-request-not-replayable"))).toBe(true);
  });

  test("pre-header reset on /compact stays refused when hosted tools are declared", async () => {
    const f = compactFixture("cmp_hosted", { retryOnReset: { enabled: true, replacements: 2 } }, ["reset", "answer"]);
    const res = await handleResponses(
      compactRequest({ tools: [{ type: "function", name: "read_file" }, { type: "web_search" }] }),
      f.cfg,
      { model: "", provider: "" },
    );
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("upstream_reset_replay_refused");
    expect(f.sends).toHaveLength(1);
    expect(warnings.some(line => line.includes("ambiguous-request-not-replayable"))).toBe(true);
  });

  test("pre-header reset on /compact stays refused when retryOnReset is disabled", async () => {
    const f = compactFixture("cmp_nopolicy", {}, ["reset", "answer"]);
    const res = await handleResponses(compactRequest(), f.cfg, { model: "", provider: "" });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("upstream_reset_replay_refused");
    expect(f.sends).toHaveLength(1);
    expect(warnings.some(line => line.includes("ambiguous-no-policy"))).toBe(true);
  });

  test("reset after response headers and committed compaction output is never replayed", async () => {
    const f = compactFixture("cmp_post", { retryOnReset: { enabled: true, replacements: 2 } }, [
      "committed-reset",
      "answer",
    ]);
    const res = await handleResponses(compactRequest(), f.cfg, { model: "", provider: "" });
    expect(res.status).toBe(200);
    // Drain the stream; the committed output must prevent any second physical send.
    try {
      await res.text();
    } catch {
      /* stream errored after committed output */
    }
    expect(f.sends).toHaveLength(1);
  });

  test("exhausting replacement allowance on /compact stops and logs ambiguous-allowance-spent", async () => {
    const f = compactFixture(
      "cmp_budget",
      { retryOnReset: { enabled: true, replacements: 1 } },
      ["reset", "reset", "answer"],
    );
    const res = await handleResponses(compactRequest(), f.cfg, { model: "", provider: "" });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("upstream_reset_replay_refused");
    expect(f.sends).toHaveLength(2);
    expect(warnings.some(line => line.includes("ambiguous-allowance-spent"))).toBe(true);
  });
});

describe("canonical Codex >16 MiB off-event-loop compression (#10183)", () => {
  function captureFetch() {
    const calls: { input: Parameters<typeof fetch>[0]; init?: RequestInit }[] = [];
    const execute = (async (input, init) => {
      calls.push({ input, init });
      return new Response("ok");
    }) as typeof fetch;
    return { calls, execute };
  }

  test("real >16 MiB canonical Codex body compresses with zstd off the event loop when unset", async () => {
    bindUpstreamRequestCompressionConfig({});
    const capture = captureFetch();
    const hugeBody = JSON.stringify({ input: "a".repeat(MAX_COMPRESSIBLE_BODY_BYTES + 4096) });
    const send = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    );

    const res = await send(CODEX_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(hugeBody.length) },
      body: hugeBody,
    });

    expect(capture.calls).toHaveLength(1);
    const headers = new Headers(capture.calls[0]!.init?.headers);
    expect(headers.get("content-encoding")).toBe("zstd");
    expect(headers.has("content-length")).toBe(false);
    const sent = capture.calls[0]!.init?.body as Buffer;
    expect(Buffer.isBuffer(sent)).toBe(true);
    expect(sent.byteLength).toBeLessThan(hugeBody.length);
    expect(zstdDecompressSync(sent).toString("utf8")).toBe(hugeBody);
    expect(readAttemptWire(res)).toMatchObject({
      transport: "https",
      bodyEncoding: "zstd",
      requestBytes: sent.byteLength,
    });
  });

  test("real >16 MiB canonical Codex body respects opt-in gzip off the event loop", async () => {
    bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "gzip" });
    const capture = captureFetch();
    const hugeBody = JSON.stringify({ input: "b".repeat(MAX_COMPRESSIBLE_BODY_BYTES + 4096) });
    const send = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    );

    await send(`${CODEX_ENDPOINT}/compact`, { method: "POST", body: hugeBody });

    expect(capture.calls).toHaveLength(1);
    const headers = new Headers(capture.calls[0]!.init?.headers);
    expect(headers.get("content-encoding")).toBe("gzip");
    const sent = capture.calls[0]!.init?.body as Buffer;
    expect(gunzipSync(sent).toString("utf8")).toBe(hugeBody);
  });

  test("explicit upstreamRequestCompression='off' keeps >16 MiB canonical bodies uncompressed", async () => {
    bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "off" });
    const capture = captureFetch();
    const hugeBody = JSON.stringify({ input: "c".repeat(MAX_COMPRESSIBLE_BODY_BYTES + 4096) });
    const send = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    );

    await send(CODEX_ENDPOINT, { method: "POST", body: hugeBody });

    expect(capture.calls).toHaveLength(1);
    const headers = new Headers(capture.calls[0]!.init?.headers);
    expect(headers.has("content-encoding")).toBe(false);
    const sent = capture.calls[0]!.init?.body as Buffer;
    expect(Buffer.isBuffer(sent)).toBe(true);
    expect(sent.equals(Buffer.from(hugeBody, "utf8"))).toBe(true);
  });

  test("plugin rewrite away from chatgpt.com discards prepared >16 MiB compression", async () => {
    bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "zstd" });
    registerUpstreamRewriter("relay", target => {
      target.url = target.url.replace("https://chatgpt.com", "https://relay.example.net");
    });
    const capture = captureFetch();
    const hugeBody = JSON.stringify({ input: "d".repeat(MAX_COMPRESSIBLE_BODY_BYTES + 4096) });
    const send = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    );

    await send(CODEX_ENDPOINT, { method: "POST", body: hugeBody });

    expect(capture.calls).toHaveLength(1);
    const headers = new Headers(capture.calls[0]!.init?.headers);
    expect(headers.has("content-encoding")).toBe(false);
    expect(capture.calls[0]!.init?.body).toBe(hugeBody);
  });

  test("direct sendWithConnectionPolicy never synchronously compresses >16 MiB bodies", async () => {
    bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "zstd" });
    const capture = captureFetch();
    setUpstreamRequestCompressionForTests({ maxBodyBytes: 2048 });
    const body = JSON.stringify({ input: "e".repeat(4096) });
    await sendWithConnectionPolicy(capture.execute, CODEX_ENDPOINT, { method: "POST", body });
    expect(capture.calls).toHaveLength(1);
    expect(new Headers(capture.calls[0]!.init?.headers).has("content-encoding")).toBe(false);
    expect(capture.calls[0]!.init?.body).toBe(body);
  });

  test("size ceiling bounds background compression: <=sync skips async, >background sends identity", async () => {
    expect(MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES).toBe(128 * 1024 * 1024);
    bindUpstreamRequestCompressionConfig({});
    setUpstreamRequestCompressionForTests({ maxBodyBytes: 2048, maxBackgroundBodyBytes: 8192 });

    const atSyncCap = "a".repeat(2048);
    const inBackgroundWindow = "a".repeat(4096);
    const aboveBackgroundCap = "a".repeat(8193);

    expect(prepareUpstreamRequestBody(CODEX_ENDPOINT, atSyncCap, new Headers())).toBeUndefined();
    expect(prepareUpstreamRequestBody(CODEX_ENDPOINT, aboveBackgroundCap, new Headers())).toBeUndefined();

    const prepared = await prepareUpstreamRequestBody(CODEX_ENDPOINT, inBackgroundWindow, new Headers())!;
    const coded = compressUpstreamRequestBody(CODEX_ENDPOINT, inBackgroundWindow, new Headers(), undefined, prepared);
    expect(coded?.encoding).toBe("zstd");
    expect(zstdDecompressSync(coded!.body).toString("utf8")).toBe(inBackgroundWindow);
    // Above the background ceiling, even with a prepared handle, compression is declined.
    expect(compressUpstreamRequestBody(CODEX_ENDPOINT, aboveBackgroundCap, new Headers(), undefined, prepared)).toBeNull();
  });

  test("background compression finishes before beforeDispatch with no await between check and send", async () => {
    bindUpstreamRequestCompressionConfig({});
    setUpstreamRequestCompressionForTests({
      maxBodyBytes: 2048,
      maxBackgroundBodyBytes: 16_384,
      backgroundZstd: async body => {
        events.push("zstd");
        return zstdCompressSync(Buffer.from(body, "utf8"));
      },
    });
    const events: string[] = [];
    const executor = (async () => {
      events.push("send");
      return new Response("ok");
    }) as typeof fetch;

    await providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: executor },
      undefined,
      {
        httpOnly: true,
        beforeDispatch: () => {
          events.push("check");
          queueMicrotask(() => events.push("next microtask"));
        },
      },
    )(CODEX_ENDPOINT, { method: "POST", body: "a".repeat(4096) });

    expect(events).toEqual(["zstd", "check", "send", "next microtask"]);
  });

  test("background codec failure, timeout, non-shrinking output, and replaced body all fall back cleanly to identity without sync compression", async () => {
    bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "zstd" });
    let syncCalls = 0;
    const body = "a".repeat(4096);
    const other = "b".repeat(4096);

    // 1. Codec failure
    setUpstreamRequestCompressionForTests({
      maxBodyBytes: 2048,
      maxBackgroundBodyBytes: 16_384,
      compressor: () => {
        syncCalls++;
        throw new Error("sync compressor must not run above maxBodyBytes");
      },
      backgroundZstd: async () => {
        throw new Error("worker failed");
      },
    });
    const cap1 = captureFetch();
    await providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: cap1.execute },
      undefined,
      { httpOnly: true },
    )(CODEX_ENDPOINT, { method: "POST", body });
    expect(new Headers(cap1.calls[0]!.init?.headers).has("content-encoding")).toBe(false);
    expect(syncCalls).toBe(0);

    // 2. Non-shrinking output (output >= input size)
    setUpstreamRequestCompressionForTests({
      backgroundZstd: async raw => Buffer.alloc(Buffer.byteLength(raw, "utf8") + 64, 1),
    });
    const cap2 = captureFetch();
    await providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: cap2.execute },
      undefined,
      { httpOnly: true },
    )(CODEX_ENDPOINT, { method: "POST", body });
    expect(new Headers(cap2.calls[0]!.init?.headers).has("content-encoding")).toBe(false);
    expect(syncCalls).toBe(0);

    // 3. Body replaced by dispatchOverride
    setUpstreamRequestCompressionForTests({
      backgroundZstd: async raw => zstdCompressSync(Buffer.from(raw, "utf8")),
    });
    const cap3 = captureFetch();
    await providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: cap3.execute },
      undefined,
      {
        httpOnly: true,
        dispatchOverride: (input, init, execute) => sendWithConnectionPolicy(execute, input, { ...init, body: other }),
      },
    )(CODEX_ENDPOINT, { method: "POST", body });
    expect(new Headers(cap3.calls[0]!.init?.headers).has("content-encoding")).toBe(false);
    expect(cap3.calls[0]!.init?.body).toBe(other);
    expect(syncCalls).toBe(0);

    // 4. Timeout
    const gate = Promise.withResolvers<Uint8Array>();
    setUpstreamRequestCompressionForTests({
      gzipTimeoutMs: 30,
      backgroundZstd: () => gate.promise,
    });
    const cap4 = captureFetch();
    await providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: cap4.execute },
      undefined,
      { httpOnly: true },
    )(CODEX_ENDPOINT, { method: "POST", body });
    expect(new Headers(cap4.calls[0]!.init?.headers).has("content-encoding")).toBe(false);
    expect(syncCalls).toBe(0);
    // Release overdue job so its background slot is returned cleanly.
    gate.resolve(zstdCompressSync(Buffer.from(body, "utf8")));
    await Bun.sleep(5);
  });

  test("live config switch during background compression discards mismatched bytes and respects 'off'", async () => {
    const config: { upstreamRequestCompression?: "off" | "gzip" | "zstd" } = { upstreamRequestCompression: "zstd" };
    bindUpstreamRequestCompressionConfig(config);
    const gate = Promise.withResolvers<Uint8Array>();
    setUpstreamRequestCompressionForTests({
      maxBodyBytes: 2048,
      maxBackgroundBodyBytes: 16_384,
      backgroundZstd: () => gate.promise,
    });
    const capture = captureFetch();
    const body = "a".repeat(4096);
    const pending = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    )(CODEX_ENDPOINT, { method: "POST", body });

    await Bun.sleep(5);
    // Switch config to "off" while zstd is in flight.
    config.upstreamRequestCompression = "off";
    gate.resolve(zstdCompressSync(Buffer.from(body, "utf8")));
    await pending;

    expect(capture.calls).toHaveLength(1);
    expect(new Headers(capture.calls[0]!.init?.headers).has("content-encoding")).toBe(false);

    // Switch config from "gzip" to "zstd" while gzip is in flight -> mismatched codec is discarded.
    const gate2 = Promise.withResolvers<Uint8Array>();
    config.upstreamRequestCompression = "gzip";
    setUpstreamRequestCompressionForTests({ backgroundGzip: () => gate2.promise });
    const pending2 = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      { httpOnly: true },
    )(CODEX_ENDPOINT, { method: "POST", body });

    await Bun.sleep(5);
    config.upstreamRequestCompression = "zstd";
    gate2.resolve(gzipSync(Buffer.from(body, "utf8")));
    await pending2;

    expect(capture.calls).toHaveLength(2);
    expect(new Headers(capture.calls[1]!.init?.headers).has("content-encoding")).toBe(false);
  });

  test("client abort during background compression rejects immediately without invoking beforeDispatch or fetch", async () => {
    bindUpstreamRequestCompressionConfig({});
    const gate = Promise.withResolvers<Uint8Array>();
    setUpstreamRequestCompressionForTests({
      maxBodyBytes: 2048,
      maxBackgroundBodyBytes: 16_384,
      backgroundZstd: () => gate.promise,
    });
    const controller = new AbortController();
    const capture = captureFetch();
    let checked = false;

    const pending = providerFetch(
      { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute },
      undefined,
      {
        httpOnly: true,
        beforeDispatch: () => {
          checked = true;
        },
      },
    )(CODEX_ENDPOINT, { method: "POST", body: "a".repeat(4096), signal: controller.signal });

    await Bun.sleep(5);
    const reason = new Error("client aborted during background zstd");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(checked).toBe(false);
    expect(capture.calls).toHaveLength(0);

    gate.resolve(zstdCompressSync(Buffer.from("a".repeat(4096), "utf8")));
    await Bun.sleep(5);
  });
});

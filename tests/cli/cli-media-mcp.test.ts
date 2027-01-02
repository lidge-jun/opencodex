import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseMediaModels } from "../../src/cli/media-mcp";
import {
  STRICT_IMAGE_MODEL_HEADER,
  STRICT_IMAGE_MODEL_RESPONSE_HEADER,
} from "../../src/images/plan";
import {
  createLocalAttestationProof,
  createLocalAttestationSecret,
  LOCAL_ATTESTATION_CHALLENGE_HEADER,
  LOCAL_ATTESTATION_PROOF_HEADER,
} from "../../src/lib/local-management-attestation";
import { saveCredential } from "../../src/oauth/store";
import { CCA_IMAGE_MODEL } from "../../src/server/images";
import { startServer } from "../../src/server/index";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const originalFetch = globalThis.fetch;

function writeRuntimeRecord(home: string, port: number, attestationSecret: string): void {
  writeFileSync(join(home, "ocx.pid"), `${process.pid}\n`);
  writeFileSync(join(home, "runtime-port.json"), JSON.stringify({
    pid: process.pid,
    port,
    hostname: "127.0.0.1",
    attestationSecret,
  }));
}

function writeOriginGuard(home: string, port: number): string {
  const guard = join(home, "guard.js");
  writeFileSync(guard, `
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== "http://127.0.0.1:${port}") throw new Error("Unexpected test origin: " + url.origin);
      return original(input, init);
    }, original);
  `);
  return guard;
}

async function connectStdioClient(home: string, port: number, models: string[], env: Record<string, string> = {}): Promise<Client> {
  const guard = writeOriginGuard(home, port);
  const client = new Client({ name: "test-media", version: "1" });
  const modelArgs = models.flatMap(model => ["--model", model]);
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--preload", guard, repoPath("src/cli.ts"), "media", "mcp", ...modelArgs],
    env: { HOME: home, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex"), ...env },
    stderr: "inherit",
  }));
  return client;
}

test("media requires explicit model IDs, never a target URL or credential flag", () => {
  for (const args of [[], ["mcp"], ["mcp", "--model"], ["mcp", "--model", "https://example.org"],
    ["mcp", "--key", "secret"], ["mcp", "--model", "one", "--json"]]) {
    expect(parseMediaModels(args)).toBeUndefined();
  }
  expect(parseMediaModels(["mcp", "--model", "one", "--model", "one"])).toEqual(["one"]);
});

test("stdio media tools reject an unattested local impostor on the configured port", async () => {
  for (const mode of ["null-pid", "unattested-pid"] as const) {
    const home = mkdtempSync(join(tmpdir(), "ocx-media-impostor-"));
    let generationPosts = 0;
    const impostor = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/healthz") {
          return Response.json({
            service: "opencodex",
            status: "ok",
            ...(mode === "unattested-pid" ? { pid: process.pid } : {}),
          });
        }
        if (path === "/v1/images/generations") generationPosts++;
        return Response.json({ data: [{ b64_json: TINY_PNG }] });
      },
    });
    let client: Client | undefined;
    try {
      const config = {
        port: impostor.port,
        defaultProvider: "demo",
        providers: {
          demo: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", authMode: "key" },
        },
      };
      writeFileSync(join(home, "config.json"), JSON.stringify(config));
      // For unattested-pid, even a runtime record with a different secret must fail proof verification.
      if (mode === "unattested-pid") {
        writeRuntimeRecord(home, impostor.port, createLocalAttestationSecret());
      }
      client = await connectStdioClient(home, impostor.port, ["demo"]);
      const result = await client.callTool({ name: "generate_image", arguments: { model: "demo", prompt: "secret prompt" } });
      expect(result.isError).toBe(true);
      expect(generationPosts).toBe(0);
    } finally {
      await client?.close();
      await impostor.stop(true);
      removeTreeWithRetry(home);
    }
  }
}, 15000);

test("stdio media tools use one attested local relay POST, validate images, and never retry or follow redirects", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-media-"));
  const attestationSecret = createLocalAttestationSecret();
  const posts: unknown[] = [];
  const strictHeaders: Array<string | null> = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let unexpected = 0;
  let proxyPort = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        const headers: Record<string, string> = {};
        const challenge = req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
        if (challenge) {
          const proof = createLocalAttestationProof(attestationSecret, challenge, process.pid, proxyPort);
          if (proof) headers[LOCAL_ATTESTATION_PROOF_HEADER] = proof;
        }
        return Response.json({ service: "opencodex", status: "ok", pid: process.pid }, { headers });
      }
      if (path !== "/v1/images/generations" || req.method !== "POST" || req.headers.has("authorization") || req.headers.has("x-opencodex-api-key")) {
        unexpected++;
        return new Response(null, { status: 403 });
      }
      strictHeaders.push(req.headers.get(STRICT_IMAGE_MODEL_HEADER));
      const payload = await req.json() as { model?: string };
      posts.push(payload);
      if (posts.length === 2) return Response.redirect(new URL("/other", req.url), 307);
      if (posts.length === 3) {
        return Response.json({ data: [{ url: new URL("/other", req.url).href }] }, {
          headers: { [STRICT_IMAGE_MODEL_RESPONSE_HEADER]: payload.model ?? "" },
        });
      }
      if (posts.length === 4) return new Response("private upstream error", { status: 429 });
      if (posts.length === 5) {
        // Missing strict model confirmation header must be rejected.
        return Response.json({ data: [{ b64_json: TINY_PNG }] });
      }
      if (posts.length === 6) {
        started.resolve();
        await release.promise;
      }
      return Response.json({ data: [{ b64_json: TINY_PNG }],
        usage: { input_tokens: 100, input_tokens_details: { text_tokens: 100 }, output_tokens: 1000 } }, {
        headers: { [STRICT_IMAGE_MODEL_RESPONSE_HEADER]: payload.model ?? "" },
      });
    },
  });
  proxyPort = proxy.port;
  let client: Client | undefined;
  try {
    const configPath = join(home, "config.json");
    const config = { port: proxy.port, defaultProvider: "demo", providers: {
      demo: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", authMode: "key" },
    } };
    writeFileSync(configPath, JSON.stringify(config));
    writeRuntimeRecord(home, proxy.port, attestationSecret);
    // A prompt for the local relay must not take the environment's HTTP proxy; nothing answers on this one.
    client = await connectStdioClient(home, proxy.port, ["demo", "gpt-image-2.6-flare"], { HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9" });
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["generate_image", "list_media_models"]);
    expect((await client.callTool({ name: "list_media_models" })).content).toEqual([{ type: "text", text: '["demo","gpt-image-2.6-flare"]' }]);
    const call = (extra = {}) => client!.callTool({ name: "generate_image", arguments: { model: "demo", prompt: "circle", ...extra } });
    for (const args of [{ model: "other" }, { prompt: " " }, { n: 2 }, { provider: "override" }]) {
      expect((await call(args)).isError).toBe(true);
    }
    expect(posts).toHaveLength(0);
    writeFileSync(configPath, JSON.stringify({ ...config, defaultProvider: "missing" }));
    expect((await call()).content).toEqual([{ type: "text", text: "Valid local proxy configuration required." }]);
    expect(posts).toHaveLength(0);
    writeFileSync(configPath, JSON.stringify(config));
    expect((await call()).content).toEqual([{ type: "image", data: TINY_PNG, mimeType: "image/png" }]);
    expect(posts).toEqual([{ model: "demo", prompt: "circle", n: 1 }]);
    expect(strictHeaders).toEqual(["1"]);
    for (let i = 0; i < 4; i++) {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private upstream error");
    }
    expect(posts).toHaveLength(5);
    const pending = call();
    await started.promise;
    expect((await call()).isError).toBe(true);
    release.resolve();
    expect((await pending).isError).toBeFalsy();
    expect(posts).toHaveLength(6);
    const priced = await call({ model: "gpt-image-2.6-flare" });
    expect(priced._meta?.["opencodex/mediaCost"]).toMatchObject({ estimatedUsd: 0.0305 });
    expect(priced.content).toEqual([{ type: "image", data: TINY_PNG, mimeType: "image/png" }]);
    expect(posts).toHaveLength(7);
    expect(unexpected).toBe(0);
  } finally {
    release.resolve();
    await client?.close();
    await proxy.stop(true);
    removeTreeWithRetry(home);
  }
}, 15000);

test("transcribe_audio needs no model from the caller and sends only files that start like audio, with a configured key", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-media-audio-"));
  const attestationSecret = createLocalAttestationSecret();
  const posts: Array<{ key: string | null; authorization: string | null; fields: Record<string, unknown> }> = [];
  let proxyPort = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/healthz") {
        const challenge = req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
        const proof = challenge && createLocalAttestationProof(attestationSecret, challenge, process.pid, proxyPort);
        return Response.json({ service: "opencodex", status: "ok", pid: process.pid }, { headers: proof ? { [LOCAL_ATTESTATION_PROOF_HEADER]: proof } : {} });
      }
      const form = await req.formData();
      posts.push({
        key: req.headers.get("x-opencodex-api-key"), authorization: req.headers.get("authorization"),
        fields: Object.fromEntries([...form].map(([name, value]) => [name, value instanceof File ? value.size : value])),
      });
      return posts.length === 2
        ? Response.json({ error: { message: "requires an enabled Google Gemini API-key provider" } }, { status: 400 })
        : Response.json({ text: "hello from the recording" });
    },
  });
  proxyPort = proxy.port;
  let leaks = 0;
  const environmentProxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { leaks++; return new Response(null, { status: 502 }); } });
  let client: Client | undefined;
  try {
    const save = (apiKeys: unknown[]) => writeFileSync(join(home, "config.json"), JSON.stringify({
      port: proxy.port, defaultProvider: "demo", apiKeys,
      providers: { demo: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", authMode: "key" } },
    }));
    save([]);
    writeRuntimeRecord(home, proxy.port, attestationSecret);
    const audio = join(home, "meeting.wav");
    const notes = join(home, "notes.wav");
    writeFileSync(audio, Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1"));
    writeFileSync(notes, "private notes, not audio");
    const memo = join(home, "memo.m4a");
    const photo = join(home, "photo.m4a");
    writeFileSync(memo, "\0\0\0\x20ftypM4A ");
    writeFileSync(photo, "\0\0\0\x18ftypheic");
    const env = {
      OPENCODEX_API_AUTH_TOKEN: "token-the-proxy-does-not-know",
      HTTP_PROXY: environmentProxy.url.origin, http_proxy: environmentProxy.url.origin, NO_PROXY: "", no_proxy: "",
    };
    client = await connectStdioClient(home, proxy.port, ["gemini-transcribe-1", "gpt-4o-transcribe", "whisper-1"], env);
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(["list_media_models", "transcribe_audio"]);
    expect(client.getInstructions()).toContain("transcribe_audio");
    const call = async (args: Record<string, unknown>) => JSON.stringify(await client!.callTool({ name: "transcribe_audio", arguments: args }));

    expect(await call({ path: audio })).toContain("ocx access key create");
    save([{ id: "media", name: "media", key: "ocx_data_media_test_client", createdAt: "2026-12-31T00:00:00Z" }]);
    expect(await call({ path: "meeting.wav" })).toContain("absolute path");
    const unsupported = "not a supported audio format. Nothing was sent";
    for (const path of [notes, photo]) expect(await call({ path })).toContain(unsupported);
    expect(await call({ path: join(home, "missing.wav") })).toContain("Nothing was sent");
    expect(await call({ path: audio, model: "gpt-4o-transcribe", keywords: ["AC-42"] })).toContain("does not take keywords");
    const aac = Buffer.from("fff15040017ffc01182007", "hex");
    const id3 = Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1");
    const aiff = Buffer.from("Rk9STQAAADBBSUZGQ09NTQAAABIAAQAAAAEAEEAOrEQAAAAAAABTU05EAAAACgAAAAAAAAAAAAA=", "base64");
    const geminiOnly = [aac, Buffer.concat([id3, aac]), aiff];
    const clip = join(home, "clip.wav");
    const refusals = [];
    for (const bytes of geminiOnly) {
      writeFileSync(clip, bytes);
      refusals.push(await call({ path: clip, model: "whisper-1" }));
    }
    expect(posts.length).toBe(0);
    for (const result of refusals) expect(result).toContain(unsupported);

    expect(await call({ path: audio, language: "ko", keywords: ["AC-42"] })).toContain("hello from the recording");
    expect(posts).toEqual([{
      key: "ocx_data_media_test_client", authorization: null,
      fields: { file: 16, model: "gemini-transcribe-1", "languages[]": "ko", "keywords[]": "AC-42" },
    }]);
    const refused = await call({ path: memo, model: "gpt-4o-transcribe", language: "ko" });
    expect(refused).toContain("HTTP 400. requires an enabled Google Gemini");
    expect(posts[1]!.fields).toEqual({ file: 12, model: "gpt-4o-transcribe", language: "ko" });
    await client.close();
    client = await connectStdioClient(home, proxy.port, ["whisper-1", "gemini-transcribe-1", "gpt-transcribe"], env);
    for (const bytes of geminiOnly) {
      writeFileSync(clip, bytes);
      const sent = posts.length;
      expect(await call({ path: clip })).toContain(unsupported);
      expect(await call({ path: clip, model: "gpt-transcribe" })).toContain(unsupported);
      expect(posts).toHaveLength(sent);
      expect(await call({ path: clip, model: "gemini-transcribe-1" })).toContain("hello from the recording");
    }
    const mp3 = Buffer.concat([id3, Buffer.from([0xff, 0xfb, 0x10, 0xc4]), Buffer.alloc(100)]);
    writeFileSync(clip, mp3);
    expect(await call({ path: clip })).toContain("hello from the recording");
    expect(posts.slice(2).map(post => post.fields)).toEqual([
      ...geminiOnly.map(bytes => ({ file: bytes.length, model: "gemini-transcribe-1" })),
      { file: mp3.length, model: "whisper-1" },
    ]);
    expect(leaks).toBe(0);
  } finally {
    await client?.close();
    await proxy.stop(true);
    await environmentProxy.stop(true);
    removeTreeWithRetry(home);
  }
}, 15000);

test("real proxy route selection enforces model allowlist across custom keyed, xAI bridge, and CCA fallback routes", async () => {
  const previousHome = process.env.OPENCODEX_HOME;
  const previousApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;
  const home = mkdtempSync(join(tmpdir(), "ocx-media-routes-"));
  const upstreamCalls: Array<{ route: string; model?: unknown }> = [];
  const customUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json() as { model?: unknown };
      upstreamCalls.push({ route: "custom", model: body.model });
      return Response.json({ created: 1, data: [{ b64_json: TINY_PNG }] });
    },
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    if (url.hostname === "api.x.ai") {
      const body = init?.body ? JSON.parse(String(init.body)) as { model?: unknown } : {};
      upstreamCalls.push({ route: "xai", model: body.model });
      return Response.json({ data: [{ b64_json: TINY_PNG }] });
    }
    if (url.hostname === "daily-cloudcode-pa.googleapis.com") {
      const body = init?.body ? JSON.parse(String(init.body)) as { model?: unknown } : {};
      upstreamCalls.push({ route: "cca", model: body.model });
      return Response.json({
        response: {
          candidates: [{
            content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG } }] },
          }],
        },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const runScenario = async (
    config: Omit<OcxConfig, "port">,
    allowedModels: string[],
    fn: (ctx: { client: Client; serverUrl: string }) => Promise<void>,
  ) => {
    const attestationSecret = createLocalAttestationSecret();
    const configPath = join(home, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...config, port: 0 }));
    const server = startServer(0, { localAttestationSecret: attestationSecret });
    let client: Client | undefined;
    try {
      const boundPort = server.port;
      writeFileSync(configPath, JSON.stringify({ ...config, port: boundPort }));
      writeRuntimeRecord(home, boundPort, attestationSecret);
      client = await connectStdioClient(home, boundPort, allowedModels);
      await fn({ client, serverUrl: server.url.origin });
    } finally {
      await client?.close();
      await server.stop(true);
    }
  };

  try {
    process.env.OPENCODEX_HOME = home;
    delete process.env.OPENCODEX_API_AUTH_TOKEN;

    // 1. Custom keyed provider: matching model calls provider once; unallowed model makes zero calls.
    upstreamCalls.length = 0;
    await runScenario({
      defaultProvider: "custom-img",
      images: { provider: "custom-img" },
      providers: {
        "custom-img": {
          adapter: "openai-responses",
          baseUrl: `${customUpstream.url.origin}/v1`,
          allowPrivateNetwork: true,
          authMode: "key",
          apiKey: "test-custom-key",
        },
      },
    } as Omit<OcxConfig, "port">, ["demo-img"], async ({ client }) => {
      const denied = await client.callTool({ name: "generate_image", arguments: { model: "other", prompt: "circle" } });
      expect(denied.isError).toBe(true);
      expect(upstreamCalls).toHaveLength(0);

      const ok = await client.callTool({ name: "generate_image", arguments: { model: "demo-img", prompt: "circle" } });
      expect(ok.isError).toBeFalsy();
      expect(ok.content).toEqual([{ type: "image", data: TINY_PNG, mimeType: "image/png" }]);
      expect(upstreamCalls).toEqual([{ route: "custom", model: "demo-img" }]);
    });

    // 2. xAI bridge: requested A != bridgeModel B -> refused with 0 provider calls;
    //    requested B === bridgeModel B -> 1 provider call; non-strict client still bridges.
    const xaiConfig = {
      defaultProvider: "xai",
      images: { bridgeEnabled: true, bridgeModel: "grok-imagine-image-2.0" },
      providers: {
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", apiKey: "xai-test-key" },
      },
    } as Omit<OcxConfig, "port">;

    upstreamCalls.length = 0;
    await runScenario(xaiConfig, ["gpt-image-1"], async ({ client, serverUrl }) => {
      const refused = await client.callTool({ name: "generate_image", arguments: { model: "gpt-image-1", prompt: "circle" } });
      expect(refused.isError).toBe(true);
      expect(upstreamCalls).toHaveLength(0);

      // Direct proxy enforcement (even without client pre-check) refuses substitution with 0 upstream calls.
      const strictDirect = await originalFetch(`${serverUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json", [STRICT_IMAGE_MODEL_HEADER]: "1" },
        body: JSON.stringify({ model: "gpt-image-1", prompt: "circle", n: 1 }),
      });
      expect(strictDirect.status).toBe(400);
      expect(upstreamCalls).toHaveLength(0);

      // Non-strict client preserves existing bridge routing and emits no strict response header.
      const nonStrict = await originalFetch(`${serverUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-1", prompt: "circle", n: 1 }),
      });
      expect(nonStrict.status).toBe(200);
      expect(nonStrict.headers.get(STRICT_IMAGE_MODEL_RESPONSE_HEADER)).toBeNull();
      expect(upstreamCalls).toEqual([{ route: "xai", model: "grok-imagine-image-2.0" }]);
    });

    upstreamCalls.length = 0;
    await runScenario(xaiConfig, ["grok-imagine-image-2.0"], async ({ client }) => {
      const ok = await client.callTool({ name: "generate_image", arguments: { model: "grok-imagine-image-2.0", prompt: "circle" } });
      expect(ok.isError).toBeFalsy();
      expect(ok.content).toEqual([{ type: "image", data: TINY_PNG, mimeType: "image/png" }]);
      expect(upstreamCalls).toEqual([{ route: "xai", model: "grok-imagine-image-2.0" }]);
    });

    // 3. CCA fallback: requested A != CCA_IMAGE_MODEL -> refused with 0 provider calls;
    //    requested CCA_IMAGE_MODEL -> 1 provider call; non-strict client still falls back.
    await saveCredential("google-antigravity", {
      access: "cca-access-token",
      refresh: "cca-refresh-token",
      expires: Date.now() + 3_600_000,
      projectId: "cca-project-123",
    });
    const ccaConfig = {
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
          googleMode: "cloud-code-assist",
        },
      },
    } as Omit<OcxConfig, "port">;

    upstreamCalls.length = 0;
    await runScenario(ccaConfig, ["gpt-image-1"], async ({ client, serverUrl }) => {
      const refused = await client.callTool({ name: "generate_image", arguments: { model: "gpt-image-1", prompt: "circle" } });
      expect(refused.isError).toBe(true);
      expect(upstreamCalls).toHaveLength(0);

      // Missing model or invalid strict header under strict contract is also rejected before dispatch.
      const missingModel = await originalFetch(`${serverUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json", [STRICT_IMAGE_MODEL_HEADER]: "1" },
        body: JSON.stringify({ prompt: "circle", n: 1 }),
      });
      expect(missingModel.status).toBe(400);
      const invalidHeader = await originalFetch(`${serverUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json", [STRICT_IMAGE_MODEL_HEADER]: "yes" },
        body: JSON.stringify({ model: CCA_IMAGE_MODEL, prompt: "circle", n: 1 }),
      });
      expect(invalidHeader.status).toBe(400);
      expect(upstreamCalls).toHaveLength(0);

      // Non-strict client still uses CCA fallback unchanged.
      const nonStrict = await originalFetch(`${serverUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-1", prompt: "circle", n: 1 }),
      });
      expect(nonStrict.status).toBe(200);
      expect(nonStrict.headers.get(STRICT_IMAGE_MODEL_RESPONSE_HEADER)).toBeNull();
      expect(upstreamCalls).toEqual([{ route: "cca", model: CCA_IMAGE_MODEL }]);
    });

    upstreamCalls.length = 0;
    await runScenario(ccaConfig, [CCA_IMAGE_MODEL], async ({ client }) => {
      const ok = await client.callTool({ name: "generate_image", arguments: { model: CCA_IMAGE_MODEL, prompt: "circle" } });
      expect(ok.isError).toBeFalsy();
      expect(ok.content).toEqual([{ type: "image", data: TINY_PNG, mimeType: "image/png" }]);
      expect(upstreamCalls).toEqual([{ route: "cca", model: CCA_IMAGE_MODEL }]);
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousApiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
    else process.env.OPENCODEX_API_AUTH_TOKEN = previousApiToken;
    await customUpstream.stop(true);
    removeTreeWithRetry(home);
  }
}, 20000);

/**
 * Codex image relay headers: the ChatGPT image backend reports an image request id that Codex reads from the
 * response, and a Direct caller's account routing override reaches the backend with the caller's own Bearer.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SERVER_BUDGET_MS);

const previousApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const previousOpencodexHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const TEST_DIR = join(import.meta.dir, ".tmp-server-images-codex-headers-test");
let isolatedCodexHome: IsolatedCodexHome | null = null;
const DIRECT_CHATGPT_TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-123" });

beforeEach(() => {
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.OPENCODEX_HOME = TEST_DIR;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  isolatedCodexHome = installIsolatedCodexHome("ocx-server-images-codex-headers-");
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousApiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousApiToken;
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

interface CapturedRequest {
  path: string;
  headers: Headers;
}

function fakeImagesUpstream(captured: CapturedRequest[], responseHeaders: HeadersInit) {
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({ path: new URL(req.url).pathname, headers: req.headers });
      await req.arrayBuffer();
      return Response.json({ created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] }, { headers: responseHeaders });
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      return originalFetch(new URL(url.pathname.slice("/backend-api/codex".length) + url.search, upstream.url), init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return upstream;
}

function forwardConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
      },
    },
  } as OcxConfig;
}

async function postGeneration(server: { url: URL }, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL("/v1/images/generations", server.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + DIRECT_CHATGPT_TOKEN,
      "chatgpt-account-id": "acct-123",
      ...extraHeaders,
    },
    body: JSON.stringify({ prompt: "a halftone gothic hero", model: "gpt-image-2" }),
  });
}

test("Direct image relay returns the image request id and forwards the caller's routing override", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured, { "x-codex-imagegen-request-id": "img_req-123" });
  saveConfig(forwardConfig());
  const server = startServer(0);
  try {
    const response = await postGeneration(server, { "x-openai-account-routing-override": "workspace" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-codex-imagegen-request-id")).toBe("img_req-123");
    await response.arrayBuffer();
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/images/generations");
    expect(captured[0].headers.get("authorization")).toBe("Bearer " + DIRECT_CHATGPT_TOKEN);
    expect(captured[0].headers.get("x-openai-account-routing-override")).toBe("workspace");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

for (const value of ["invalid value", "x".repeat(257)]) {
  test("image relay drops an invalid image request id (" + value.length + " bytes)", async () => {
    const captured: CapturedRequest[] = [];
    const upstream = fakeImagesUpstream(captured, { "x-codex-imagegen-request-id": value });
    saveConfig(forwardConfig());
    const server = startServer(0);
    try {
      const response = await postGeneration(server);
      expect(response.status).toBe(200);
      expect(response.headers.has("x-codex-imagegen-request-id")).toBe(false);
      await response.arrayBuffer();
      expect(captured).toHaveLength(1);
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  });
}


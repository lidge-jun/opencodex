import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota } from "../../src/codex/auth-api";
import { clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { waitForNativeMainStartupGate } from "../../src/codex/native-profile-startup";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import * as routing from "../../src/codex/routing";
import * as authContext from "../../src/codex/auth-context";
import * as nativeMainRefresh from "../../src/codex/native-main-refresh-mode";
import { startServer } from "../../src/server";
import { handleAudioTranscriptions, AUDIO_BODY_MAX_BYTES, AUDIO_FILE_MAX_BYTES } from "../../src/server/audio-transcriptions";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { acquireNativeMainProfileDrain, abortAndReleaseAllTurns, getActiveTurnCount, tryAdmitTurn } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";

const KEY = "ocx_data_audio_test_client";
const originalFetch = globalThis.fetch;
const previousHome = process.env.OPENCODEX_HOME;
const previousToken = process.env.OPENCODEX_API_AUTH_TOKEN;
let home = "";
let codex: IsolatedCodexHome;
let captured: Request[];
let routes: unknown[];
let respond: (req: Request) => Response | Promise<Response>;
let server: ReturnType<typeof startServer> | undefined;

function config(): OcxConfig {
  return {
    port: 0, hostname: "127.0.0.1", defaultProvider: "openai-apikey", openaiProviderTierVersion: 2,
    providers: { "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-upstream-key", authMode: "key" } },
    apiKeys: [{ id: "audio-client", name: "audio", key: KEY, createdAt: "2026-09-12T00:00:00Z" }],
  } as OcxConfig;
}

function form(fields: Record<string, string> = {}): FormData {
  const data = new FormData();
  data.append("file", new File([new Uint8Array([82, 73, 70, 70, 0, 0])], "sample.wav", { type: "audio/wav" }));
  data.append("model", "gpt-4o-transcribe");
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

function savePoolConfig(): OcxConfig {
  const cfg = config();
  cfg.defaultProvider = "openai";
  cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } };
  cfg.codexAccounts = [{ id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" }];
  cfg.activeCodexAccountId = "pool-a";
  saveCodexAccountCredential("pool-a", { accessToken: fakeChatGptJwt({ chatgpt_account_id: "acct-pool-a" }), refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-pool-a" });
  saveConfig(cfg);
  return cfg;
}

async function request(body: BodyInit = form(), headers: Record<string, string> = {}): Promise<Response> {
  server ??= startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("audio fixture") });
  await waitForNativeMainStartupGate();
  return originalFetch(new URL("/v1/audio/transcriptions", server.url), {
    method: "POST", body, headers: { authorization: `Bearer ${KEY}`, ...headers },
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-audio-"));
  process.env.OPENCODEX_HOME = home;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  codex = installIsolatedCodexHome("ocx-audio-codex-");
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  captured = [];
  routes = [];
  respond = () => Response.json({ text: "synthetic transcript" });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (["api.openai.com", "chatgpt.com"].includes(new URL(req.url).hostname)) {
      if (!req.url.endsWith("/transcribe") && !req.url.endsWith("/audio/transcriptions")) return Response.json({});
      captured.push(req);
      return respond(req);
    }
    if (new URL(req.url).hostname === "generativelanguage.googleapis.com") {
      captured.push(req);
      routes.push((init as { proxy?: unknown } | undefined)?.proxy);
      return respond(req);
    }
    throw new Error("Unexpected non-fixture outbound request");
  }) as typeof fetch;
  saveConfig(config());
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  globalThis.fetch = originalFetch;
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  codex.restore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousToken;
  removeTreeWithRetry(home);
});

describe("standalone transcription API", () => {
  test("forwards multipart bytes with upstream credentials and returns only transcript", async () => {
    respond = () => Response.json({ text: "synthetic transcript", internal: "must not escape" });
    const response = await request(form({ prompt: "technical terms", language: "ko" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "synthetic transcript" });
    expect(captured).toHaveLength(1);
    const upstream = captured[0]!;
    expect(upstream.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(upstream.headers.get("authorization")).toBe("Bearer fixture-upstream-key");
    expect(upstream.headers.get("x-opencodex-api-key")).toBeNull();
    const data = await upstream.formData();
    expect(data.get("model")).toBe("gpt-4o-transcribe");
    expect(data.get("prompt")).toBe("technical terms");
    expect(data.get("language")).toBe("ko");
    expect(Array.from(new Uint8Array(await (data.get("file") as File).arrayBuffer()))).toEqual([82, 73, 70, 70, 0, 0]);
  });

  test("text format is a text response while upstream uses JSON", async () => {
    const response = await request(form({ response_format: "text" }));
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe("synthetic transcript");
  });

  test("explicit bad dedicated key cannot fall through to a valid bearer on loopback", async () => {
    expect((await request(form(), { "x-opencodex-api-key": "wrong" })).status).toBe(401);
    expect((await request(form(), { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await request(form(), { authorization: "" })).status).toBe(401);
    expect(captured).toHaveLength(0);
  });

  test("hostile origin is rejected even with a valid key", async () => {
    expect((await request(form(), { origin: "https://untrusted.example" })).status).toBe(403);
    expect(captured).toHaveLength(0);
  });

  test("duplicate, missing and unsupported fields fail before upstream", async () => {
    const duplicate = form(); duplicate.append("model", "whisper-1");
    const missing = form(); missing.delete("file");
    for (const body of [duplicate, missing, form({ model: "chat-model" }), form({ stream: "true" }), form({ response_format: "srt" })]) {
      expect((await request(body)).status).toBe(400);
    }
    expect(captured).toHaveLength(0);
  });

  test("malformed and compressed multipart are rejected", async () => {
    expect((await request("broken", { "content-type": "multipart/form-data; boundary=test" })).status).toBe(400);
    expect((await request(form(), { "content-encoding": "gzip" })).status).toBe(400);
    expect(captured).toHaveLength(0);
  });

  test("file and text limits are enforced", async () => {
    const oversized = form(); oversized.set("file", new File([new Uint8Array(AUDIO_FILE_MAX_BYTES + 1)], "large.wav"));
    expect((await request(oversized)).status).toBe(413);
    expect((await request(form({ prompt: "x".repeat(16 * 1024 + 1) }))).status).toBe(413);
    expect(captured).toHaveLength(0);
  });

  test("chunked body limit cancels the reader before account resolution", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(AUDIO_BODY_MAX_BYTES + 1)); },
      cancel() { canceled = true; },
    });
    const req = new Request("http://localhost/v1/audio/transcriptions", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body });
    const result = await handleAudioTranscriptions(req, config(), { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" });
    expect(result.status).toBe(413);
    expect(canceled).toBe(true);
    expect(captured).toHaveLength(0);
  });

  test("declared body limit rejects without pulling audio", async () => {
    let canceled = false;
    const req = new Request("http://localhost/v1/audio/transcriptions", {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(AUDIO_BODY_MAX_BYTES + 1) },
      body: new ReadableStream({ cancel() { canceled = true; } }),
    });
    const response = await handleAudioTranscriptions(req, config(), { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" });
    expect(response.status).toBe(413);
    expect(canceled).toBe(true);
    expect(captured).toHaveLength(0);
  });

  test("client cancellation aborts the upstream request", async () => {
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    let aborted = false;
    respond = req => new Promise<Response>((_resolve, reject) => {
      req.signal.addEventListener("abort", () => { aborted = true; reject(req.signal.reason); }, { once: true });
      ready.resolve();
    });
    const pending = handleAudioTranscriptions(new Request("http://localhost/v1/audio/transcriptions", {
      method: "POST", body: form(), signal: controller.signal,
    }), config(), { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" });
    await ready.promise;
    controller.abort();
    expect((await pending).status).toBe(499);
    expect(aborted).toBe(true);
  });

  test("upload deadline cancels a stalled reader and releases its turn", async () => {
    const schedule = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay === 30_000) expire = () => callback(...args);
      return schedule(callback, delay, ...args);
    }) as typeof setTimeout);
    let canceled = false;
    const lease = tryAdmitTurn()!;
    try {
      const pending = handleAudioTranscriptions(new Request("http://localhost/v1/audio/transcriptions", {
        method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" },
        body: new ReadableStream({ cancel() { canceled = true; } }),
      }), config(), { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" }, lease);
      expect(expire).toBeDefined();
      expire!();
      expect((await pending).status).toBe(408);
      expect(canceled).toBe(true);
      expect(getActiveTurnCount()).toBe(0);
      expect(captured).toHaveLength(0);
    } finally { timers.mockRestore(); lease.release(); }
  });

  test("shutdown aborts upstream through the registered turn controller", async () => {
    const ready = Promise.withResolvers<void>();
    let aborted = false;
    respond = req => new Promise<Response>((_resolve, reject) => {
      req.signal.addEventListener("abort", () => { aborted = true; reject(req.signal.reason); }, { once: true });
      ready.resolve();
    });
    const lease = tryAdmitTurn()!;
    const pending = handleAudioTranscriptions(new Request("http://localhost/v1/audio/transcriptions", {
      method: "POST", body: form(),
    }), config(), { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" }, lease);
    await ready.promise;
    abortAndReleaseAllTurns();
    expect((await pending).status).toBe(503);
    expect(aborted).toBe(true);
    expect(getActiveTurnCount()).toBe(0);
  });

  test("malformed responses, upstream errors and redirects remain content-free errors", async () => {
    for (const reply of [new Response("not-json"), Response.json({ missing: true }), new Response("private detail", { status: 429 }), new Response("", { status: 302, headers: { location: "https://untrusted.example" } })]) {
      respond = () => reply;
      const response = await request();
      expect(response.status).toBe(reply.status === 429 ? 429 : 502);
      expect(await response.text()).not.toContain("private detail");
    }
  });

  test("oversized upstream result is rejected and canceled", async () => {
    let canceled = false;
    respond = () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); },
      cancel() { canceled = true; },
    }));
    expect((await request()).status).toBe(502);
    expect(canceled).toBe(true);
  });

  test("stored Direct credentials replace the proxy key", async () => {
    writeFileSync(join(codex.path, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-main-access", account_id: "fixture-main-account" } }));
    clearMainAccountInfoCache();
    const cfg = config();
    cfg.defaultProvider = "openai";
    cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } };
    saveConfig(cfg);
    expect((await request()).status).toBe(200);
    expect(captured[0]!.url).toBe("https://chatgpt.com/backend-api/transcribe");
    expect(captured[0]!.headers.get("authorization")).toBe("Bearer fixture-main-access");
    expect(captured[0]!.headers.get("user-agent")).toBe("codex_cli_rs");
    expect(captured[0]!.headers.get("originator")).toBe("codex_cli_rs");
    expect((await captured[0]!.formData()).get("model")).toBeNull();
  });

  test("stored Direct transcription discovers a keyring-only login", async () => {
    const token = fakeChatGptJwt({ chatgpt_account_id: "fixture-keyring-account" });
    nativeMainRefresh.setNativeMainRefreshResolutionForTests({
      mode: "codex", configured: "auto", reason: "codex-compatible", command: "/fake/codex", version: "0.162.1",
    });
    const authStatus = spyOn(nativeMainRefresh, "requestCodexAuthStatus").mockResolvedValue({
      authMethod: "chatgpt", authToken: token, requiresOpenaiAuth: true,
    });
    try {
      const cfg = config();
      cfg.defaultProvider = "openai";
      cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } };
      saveConfig(cfg);
      expect((await request()).status).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(captured[0]!.headers.get("chatgpt-account-id")).toBe("fixture-keyring-account");
    } finally {
      nativeMainRefresh.setNativeMainRefreshResolutionForTests(null);
      authStatus.mockRestore();
    }
  });

  test("a temporary keyring lookup failure is retryable without sending audio", async () => {
    nativeMainRefresh.setNativeMainRefreshResolutionForTests({
      mode: "codex", configured: "auto", reason: "codex-compatible", command: "/fake/codex", version: "0.162.1",
    });
    const authStatus = spyOn(nativeMainRefresh, "requestCodexAuthStatus").mockRejectedValue(
      new nativeMainRefresh.CodexAuthStatusError("fixture private lookup detail"),
    );
    try {
      const cfg = config();
      cfg.defaultProvider = "openai";
      cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } };
      saveConfig(cfg);
      const response = await request();
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.text()).not.toContain("fixture private lookup detail");
      expect(captured).toHaveLength(0);
    } finally {
      nativeMainRefresh.setNativeMainRefreshResolutionForTests(null);
      authStatus.mockRestore();
    }
  });

  test("stored Direct credentials never inherit a caller account ID", async () => {
    writeFileSync(join(codex.path, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-main-access" } }));
    clearMainAccountInfoCache();
    const cfg = config();
    cfg.defaultProvider = "openai";
    cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } };
    saveConfig(cfg);

    for (const headers of [
      { authorization: "", "x-opencodex-api-key": KEY, "chatgpt-account-id": "caller-workspace" },
      { authorization: "", "x-api-key": KEY, "chatgpt-account-id": "caller-workspace" },
    ]) {
      expect((await request(form(), headers)).status).toBe(200);
    }
    expect(captured).toHaveLength(2);
    for (const upstream of captured) {
      expect(upstream.headers.get("authorization")).toBe("Bearer fixture-main-access");
      expect(upstream.headers.get("chatgpt-account-id")).toBeNull();
    }
  });

  test("a missing stored Direct credential fails without paid-provider fallback", async () => {
    const cfg = config();
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" };
    saveConfig(cfg);
    expect((await request()).status).toBe(401);
    expect(captured).toHaveLength(0);
  });

  test("a validated explicit Direct caller remains distinct from stored main", async () => {
    const cfg = config();
    cfg.defaultProvider = "openai";
    cfg.providers = { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } };
    saveConfig(cfg);
    const token = fakeChatGptJwt({ chatgpt_account_id: "explicit-native" });
    expect((await request(form(), { "x-opencodex-api-key": KEY, authorization: `Bearer ${token}`, "chatgpt-account-id": "explicit-native" })).status).toBe(200);
    expect(captured[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(captured[0]!.headers.get("chatgpt-account-id")).toBe("explicit-native");
  });

  test("draining stored Direct profile does not dispatch transcription", async () => {
    writeFileSync(join(codex.path, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-main-access", account_id: "fixture-main-account" } }));
    clearMainAccountInfoCache();
    const cfg = config();
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" };
    saveConfig(cfg);
    server = startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("audio fixture") });
    await waitForNativeMainStartupGate();
    const drain = acquireNativeMainProfileDrain("audio-test");
    expect(drain).not.toBeNull();
    try {
      expect((await request()).status).toBe(503);
      expect(captured).toHaveLength(0);
    } finally { drain?.release(); }
  });

  test("Pool substitutes the selected stored account and strips compatibility model", async () => {
    savePoolConfig();
    expect((await request()).status).toBe(200);
    expect(captured[0]!.headers.get("chatgpt-account-id")).toBe("acct-pool-a");
    expect(captured[0]!.headers.get("authorization")).not.toContain(KEY);
    expect((await captured[0]!.formData()).get("model")).toBeNull();
  });

  test("malformed Pool response records upstream status before body validation (#4502)", async () => {
    savePoolConfig();
    respond = () => Response.json({ missing: "text" });
    const outcomes = spyOn(routing, "recordCodexUpstreamOutcome");
    try {
      expect((await request()).status).toBe(502);
      expect(outcomes.mock.calls.filter(call => call[1] === "pool-a").map(call => call[2])).toEqual([200]);
    } finally { outcomes.mockRestore(); }
  });

  test("upstream HTTP error records real failure status for Pool account", async () => {
    savePoolConfig();
    respond = () => new Response("upstream failure", { status: 502 });
    const outcomes = spyOn(routing, "recordCodexUpstreamOutcome");
    try {
      expect((await request()).status).toBe(502);
      expect(outcomes.mock.calls.filter(call => call[1] === "pool-a").map(call => call[2])).toEqual([502]);
    } finally { outcomes.mockRestore(); }
  });

  test("overall timeout records one Pool timeout after dispatch", async () => {
    const cfg = savePoolConfig();
    const schedule = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay === 120_000 && !expire) expire = () => callback(...args);
      return schedule(callback, delay, ...args);
    }) as typeof setTimeout);
    const ready = Promise.withResolvers<void>();
    respond = req => new Promise<Response>((_resolve, reject) => {
      req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
      ready.resolve();
    });
    const outcomes = spyOn(routing, "recordCodexUpstreamOutcome");
    const lease = tryAdmitTurn()!;
    try {
      const pending = handleAudioTranscriptions(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: form() }), cfg,
        { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" }, lease);
      await ready.promise;
      expect(expire).toBeDefined();
      expire!();
      expect((await pending).status).toBe(504);
      expect(outcomes.mock.calls.filter(call => call[1] === "pool-a").map(call => call[2])).toEqual(["timeout"]);
    } finally { outcomes.mockRestore(); timers.mockRestore(); lease.release(); }
  });

  test("Pool redirect is recorded once without penalizing the account", async () => {
    savePoolConfig();
    respond = () => new Response("", { status: 302, headers: { location: "https://untrusted.example" } });
    const before = routing.getCodexUpstreamHealth("pool-a");
    const outcomes = spyOn(routing, "recordCodexUpstreamOutcome");
    try {
      expect((await request()).status).toBe(502);
      expect(outcomes.mock.calls.filter(call => call[1] === "pool-a").map(call => call[2])).toEqual([302]);
      expect(routing.getCodexUpstreamHealth("pool-a")).toEqual(before);
    } finally { outcomes.mockRestore(); }
  });

  test.each(["materialization", "usability"] as const)("Pool %s failure releases the acquired context before returning", async failure => {
    savePoolConfig();
    const release = spyOn(authContext, "releaseCodexAuthContextProbeLease");
    const fault = failure === "materialization"
      ? spyOn(authContext, "headersForCodexAuthContext").mockImplementation(() => { throw new Error("fixture materialization failure"); })
      : spyOn(authContext, "isCodexAuthContextUsable").mockReturnValue(false);
    try {
      expect((await request()).status).toBe(401);
      expect(release.mock.calls.some(([ctx]) => ctx?.accountId === "pool-a")).toBe(true);
      expect(captured).toHaveLength(0);
    } finally { fault.mockRestore(); release.mockRestore(); }
  });
});

describe("gpt-transcribe fields and upload naming", () => {
  function transcribeForm(model: string, extra: Array<[string, string]> = []): FormData {
    const data = new FormData();
    data.append("file", new File([new Uint8Array([82, 73, 70, 70, 0, 0])], "sample.wav", { type: "audio/wav" }));
    data.append("model", model);
    for (const [name, value] of extra) data.append(name, value);
    return data;
  }

  test("keyed relay forwards gpt-transcribe with repeated keywords and languages and returns detected languages", async () => {
    respond = () => Response.json({ text: "bonjour", languages: [{ code: "fr", extra: 1 }, { code: 7 }, "en"], usage: { seconds: 1 } });
    const response = await request(transcribeForm("gpt-transcribe", [
      ["keywords[]", "AC-42"], ["keywords[]", "premium plan"], ["languages[]", "fr"], ["languages[]", "en"], ["prompt", "support call"],
    ]));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "bonjour", languages: [{ code: "fr" }] });
    const data = await captured[0]!.formData();
    expect(data.get("model")).toBe("gpt-transcribe");
    expect(data.getAll("keywords[]")).toEqual(["AC-42", "premium plan"]);
    expect(data.getAll("languages[]")).toEqual(["fr", "en"]);
    expect(data.get("language")).toBeNull();
    expect(data.get("prompt")).toBe("support call");
  });

  test("a response without a languages array keeps the text-only result", async () => {
    respond = () => Response.json({ text: "plain", languages: "fr" });
    const response = await request(transcribeForm("gpt-transcribe"));
    expect(await response.json()).toEqual({ text: "plain" });
    respond = () => Response.json({ text: "plain", languages: [] });
    expect(await (await request(transcribeForm("gpt-transcribe"))).json()).toEqual({ text: "plain", languages: [] });
    const text = await request(transcribeForm("gpt-transcribe", [["response_format", "text"]]));
    expect(await text.text()).toBe("plain");
  });

  test("list fields are refused where the model or destination cannot take them", async () => {
    const cases: FormData[] = [
      transcribeForm("gpt-transcribe", [["language", "fr"]]),
      transcribeForm("gpt-transcribe", [["language", "fr"], ["languages[]", "fr"]]),
      transcribeForm("gpt-4o-transcribe", [["keywords[]", "AC-42"]]),
      transcribeForm("gpt-4o-transcribe", [["languages[]", "fr"]]),
      transcribeForm("gpt-transcribe", [["keywords[]", "bad<term"]]),
      transcribeForm("gpt-transcribe", [["keywords[]", "line\nbreak"]]),
      transcribeForm("gpt-transcribe", [["languages[]", "not a code"]]),
      transcribeForm("gpt-transcribe", Array.from({ length: 101 }, (_, i) => ["keywords[]", "k" + i] as [string, string])),
      transcribeForm("gpt-transcribe", [["keywords", "AC-42"]]),
    ];
    for (const body of cases) expect((await request(body)).status).toBe(400);
    expect(captured).toHaveLength(0);
  });

  test("ChatGPT subscription refuses gpt-transcribe and its list fields", async () => {
    savePoolConfig();
    for (const body of [transcribeForm("gpt-transcribe"), transcribeForm("gpt-4o-transcribe", [["languages[]", "fr"]])]) {
      expect((await request(body)).status).toBe(400);
    }
    expect(captured).toHaveLength(0);
  });

  test("subscription uploads without an extension are named and typed from their content", async () => {
    savePoolConfig();
    const bytes = (...parts: Array<string | number[]>) => new Uint8Array(parts.flatMap(part => typeof part === "string" ? [...part].map(char => char.charCodeAt(0)) : part));
    const cases: Array<[string, Uint8Array, string, string | null]> = [
      ["blob", bytes("RIFF", [0, 0, 0, 0], "WAVE"), "audio.wav", "audio/wav"],
      ["clip", bytes("ID3", [3, 0, 0]), "audio.mp3", "audio/mpeg"],
      ["clip", bytes([0xff, 0xfb, 0x90, 0x00]), "audio.mp3", "audio/mpeg"],
      ["clip", bytes([0, 0, 0, 0x20], "ftypM4A "), "audio.m4a", "audio/mp4"],
      ["clip", bytes("OggS", [0, 2]), "audio.ogg", "audio/ogg"],
      ["clip", bytes([0x1a, 0x45, 0xdf, 0xa3, 1]), "audio.webm", "audio/webm"],
      ["clip", bytes("fLaC", [0]), "audio.flac", "audio/flac"],
      ["clip", bytes([0xff, 0xf1, 0x50, 0x80]), "audio.webm", null],
      ["voice.flac", bytes("RIFF", [0, 0, 0, 0], "WAVE"), "audio.flac", "audio/wav"],
    ];
    for (const [name, content, expected, type] of cases) {
      captured = [];
      const data = new FormData();
      data.append("file", new File([content], name));
      data.append("model", "gpt-4o-transcribe");
      expect((await request(data)).status).toBe(200);
      const raw = await captured[0]!.text();
      expect(raw).toContain(`filename="${expected}"`);
      if (type) expect(raw).toContain(`Content-Type: ${type}`);
    }
    captured = [];
    for (const brand of ["heic", "avif", "crx "]) {
      const data = new FormData();
      data.append("file", new File([bytes([0, 0, 0, 0x18], "ftyp", brand)], "voice.m4a"));
      data.append("model", "gpt-4o-transcribe");
      const refused = await request(data);
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("a photo, not audio");
    }
    expect(captured).toHaveLength(0);
  });
});

describe("gemini-transcribe-1", () => {
  const WAV = new Uint8Array(Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1"));
  const upload = (extra: Array<[string, string]> = [], content = WAV) => {
    const data = new FormData();
    data.append("file", new File([content], "sample"));
    data.append("model", "gemini-transcribe-1");
    for (const [name, value] of extra) data.append(name, value);
    return data;
  };
  const ask = (...input: Parameters<typeof upload>) => request(upload(...input));
  /** The route without a server restart, for cases that differ only in their configuration. */
  const askWith = (cfg: OcxConfig) => handleAudioTranscriptions(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: upload() }),
    cfg, { model: "unknown", provider: "unknown" }, { kind: "configured", keyId: "audio-client", source: "bearer" });
  const answer = (parts: unknown[], finishReason = "STOP") =>
    Response.json({ candidates: [{ content: { role: "model", parts }, finishReason }], usageMetadata: { totalTokenCount: 9 } });
  function geminiConfig(extra: Partial<OcxConfig["providers"][string]> = {}, key: Partial<NonNullable<OcxConfig["apiKeys"]>[number]> = {}): OcxConfig {
    const cfg = config();
    cfg.providers.google = { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "fixture-gemini-key", authMode: "key", ...extra };
    Object.assign(cfg.apiKeys![0]!, key);
    return cfg;
  }

  test("sends inline audio with its options to the Gemini API key and returns the joined transcript", async () => {
    saveConfig(geminiConfig());
    respond = () => answer([
      { audioTranscription: { text: "annyeong", languageCode: "ko" } }, { audioTranscription: { text: " hello ", languageCode: "en" } },
      { audioTranscription: { text: "again", languageCode: "en" } },
    ]);
    const response = await ask([["languages[]", "ko"], ["languages[]", "en"], ["keywords[]", "AC-42"]]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "annyeong hello again", languages: [{ code: "ko" }, { code: "en" }] });
    const upstream = captured[0]!;
    expect(upstream.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent");
    expect(upstream.headers.get("x-goog-api-key")).toBe("fixture-gemini-key");
    for (const name of ["authorization", "x-opencodex-api-key"]) expect(upstream.headers.get(name)).toBeNull();
    expect(await upstream.json()).toEqual({
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from(WAV).toString("base64") } }] }],
      generationConfig: { audioTranscriptionConfig: { languageCodes: ["ko", "en"], customVocabulary: ["AC-42"] } },
    });

    respond = () => answer([{ text: "plain " }, { text: "text" }]);
    const tagged = (...frame: number[]) => new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 1, 2, ...new Array(130).fill(0), ...frame]);
    for (const [content, mimeType] of [
      [new Uint8Array([0xff, 0xf1, 0x50, 0x80]), "audio/aac"], [tagged(0xff, 0xf1, 0x50, 0x80), "audio/aac"],
      [tagged(0xff, 0xfb, 0x90, 0x00), "audio/mpeg"], [tagged(0, 0), "audio/mpeg"],
    ] as const) {
      const text = await ask([["language", "ko"], ["response_format", "text"]], content);
      expect(await text.text()).toBe("plain text");
      const body = await captured.at(-1)!.json() as { contents: Array<{ parts: Array<{ inlineData: { mimeType: string } }> }>; generationConfig: unknown };
      expect(body.contents[0]!.parts[0]!.inlineData.mimeType).toBe(mimeType);
      expect(body.generationConfig).toEqual({ audioTranscriptionConfig: { languageCodes: ["ko"] } });
    }
  });

  test("reaches Google over the provider's own proxy settings", async () => {
    respond = () => answer([{ text: "routed" }]);
    for (const [extra, route] of [
      [{}, undefined], [{ proxy: "http://127.0.0.1:9" }, "http://127.0.0.1:9/"], [{ proxy: "direct" }, false],
      [{ proxy: "http://127.0.0.1:9", noProxy: "googleapis.com" }, false],
    ] as const) {
      expect(await (await askWith(geminiConfig(extra))).json()).toEqual({ text: "routed" });
      expect(routes.at(-1)).toBe(route);
    }
  });

  test("refuses before sending without a usable Gemini key, key scope, field or format", async () => {
    const refused = async (status: number, message: string, response: Response) => {
      expect(response.status).toBe(status);
      expect(await response.text()).toContain(message);
    };
    await refused(400, "requires an enabled Google Gemini API-key provider", await askWith(config()));
    for (const extra of [{ disabled: true }, { googleMode: "vertex" as const }, { baseUrl: "https://gemini.example.invalid" }]) {
      await refused(400, "requires an enabled Google Gemini API-key provider", await askWith(geminiConfig(extra)));
    }
    await refused(400, "Check its proxy and noProxy settings", await askWith(geminiConfig({ proxy: "ftp://127.0.0.1:9" })));
    expect((await askWith(geminiConfig({}, { allowedProviders: ["openai-apikey"] }))).status).toBe(403);
    saveConfig(geminiConfig());
    await refused(400, "takes keywords[] instead of prompt", await ask([["prompt", "terms"]]));
    await refused(400, "not both", await ask([["language", "ko"], ["languages[]", "en"]]));
    const tag = "ID3\x04\0\0\0\0\0";
    for (const content of ["not audio at all", "\0\0\0\x18ftypheic", "\0\0\0\x1cftypavif",
      "ID3", "ID3 notes are private", `${tag}\x02\0\0`, `${tag}\x7fshort`, "ID3\x04\0\0\0\0\x80\0private"]) {
      await refused(400, "takes WAV", await ask([], Buffer.from(content, "latin1")));
    }
    expect(captured).toHaveLength(0);
  });

  test("a transcript Gemini cut short or blocked is an error, not a result", async () => {
    saveConfig(geminiConfig());
    for (const [reply, reason] of [
      [() => answer([{ text: "first half" }], "MAX_TOKENS"), "(MAX_TOKENS)"],
      [() => Response.json({ promptFeedback: { blockReason: "SAFETY" } }), "(SAFETY)"],
      [() => Response.json({ candidates: [], promptFeedback: { blockReason: "SAFETY" } }), "(SAFETY)"],
      [() => Response.json({}), "missing text"],
      [() => Response.json({ candidates: [] }), "missing text"],
      [() => Response.json({ candidates: [{ content: { parts: [{ text: "first half" }] } }] }), "did not confirm"],
    ] as const) {
      respond = reply;
      const response = await ask();
      expect(response.status).toBe(502);
      const body = await response.text();
      expect(body).toContain(reason);
      expect(body).not.toContain("first half");
    }
    respond = () => answer([]);
    expect(await (await ask()).json()).toEqual({ text: "" });
  });
});

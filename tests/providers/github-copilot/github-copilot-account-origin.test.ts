import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential as persistCredential, setActiveAccount as selectAccount } from "../../../src/oauth/store";
import { handleResponses as dispatchResponses } from "../../../src/server/responses";
import { saveConfig } from "../../../src/config";
import { setActiveProviderApiKey } from "../../../src/providers/api-keys";
import { clearCopilotAutoModelsForTests } from "../../../src/providers/github-copilot-auto";
import { resolveCopilotCredentialApiBaseUrl } from "../../../src/oauth/github-copilot";
import type { OcxConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { stubbedProviderFetch } from "../../helpers/catalog-provider-fetch";

const ACCOUNT_A_ORIGIN = "https://a.githubcopilot.com";
const ACCOUNT_B_ORIGIN = "https://b.githubcopilot.com";
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const GITHUB_USER_URL = "https://api.github.com/user";

const originalFetch = globalThis.fetch;
const originalHome = process.env.OPENCODEX_HOME;
let home = "";
let beforeBuildReturns: (() => Promise<void>) | undefined;
let beforePacingReturns: (() => Promise<void>) | undefined;
let currentCase: ReturnType<typeof createCaseLifetime>;
function createCaseLifetime(cleanup: () => void) {
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const responses = new Set<Response>();
  let closed = false, closing: Promise<void> | undefined;
  function track<T>(promise: Promise<T>): Promise<T> {
    const observed = promise.finally(() => pending.delete(observed));
    pending.add(observed);
    // A timed-out test no longer awaits its work, but teardown still owns its rejection.
    void observed.catch(() => {});
    return observed;
  }
  return { controller, track, responses, get closed() { return closed; },
    assertClosed() { if (!closed) throw new Error("previous case teardown did not settle"); },
    close(): Promise<void> {
      return closing ??= (async () => {
        controller.abort();
        while (pending.size) await Promise.allSettled([...pending]);
        const failures: unknown[] = [];
        for (const response of responses) {
          try {
            if (!response.bodyUsed) await response.body?.cancel();
            responses.delete(response);
          } catch (error) { failures.push(error); }
        }
        // A failed cancellation may still own a reader/producer. Keep its home and fence;
        // nevertheless attempt the other bodies so one failure does not strand all of them.
        if (failures.length) throw failures[0];
        cleanup();
        closed = true;
      })();
    },
  };
}
function restoreCaseState(release: () => void, restore: Array<() => void>, removeHome: () => void): void {
  const failures: unknown[] = [];
  for (const step of [release, ...restore]) {
    try { step(); } catch (error) { failures.push(error); }
  }
  // Restore independent globals after release failure, but never remove an uncertain live home.
  if (failures.length) throw failures[0];
  removeHome();
}
function handleResponses(...args: Parameters<typeof dispatchResponses>): Promise<Response> {
  const owner = currentCase;
  if (owner.controller.signal.aborted) return Promise.reject(owner.controller.signal.reason);
  return owner.track(dispatchResponses(...args).then(response => {
    owner.responses.add(response); owner.controller.signal.throwIfAborted(); return response;
  }));
}
function responseText(response: Response): Promise<string> {
  const owner = currentCase;
  return owner.track(response.text().then(text => { owner.controller.signal.throwIfAborted(); return text; }));
}
function saveCredential(...args: Parameters<typeof persistCredential>) {
  const owner = currentCase;
  if (owner.controller.signal.aborted) return Promise.reject(owner.controller.signal.reason);
  return owner.track(persistCredential(...args).then(value => { owner.controller.signal.throwIfAborted(); return value; }));
}
function setActiveAccount(...args: Parameters<typeof selectAccount>) {
  const owner = currentCase;
  if (owner.controller.signal.aborted) return Promise.reject(owner.controller.signal.reason);
  return owner.track(selectAccount(...args).then(value => { owner.controller.signal.throwIfAborted(); return value; }));
}
const actualPacing = await import("../../../src/providers/request-pacing");
const originalWaitForSlot = actualPacing.waitForProviderRequestSlot;
mock.module("../../../src/providers/request-pacing", () => ({
  ...actualPacing,
  waitForProviderRequestSlot: async (...args: Parameters<typeof originalWaitForSlot>) => {
    const owner = currentCase;
    const result = await originalWaitForSlot(...args);
    if (args[3]?.aborted || owner.controller.signal.aborted) return result;
    const gate = beforePacingReturns;
    beforePacingReturns = undefined;
    if (gate) await owner.track(gate());
    return result;
  },
}));
const actualAdapterResolver = await import("../../../src/server/adapter-resolve");
const originalResolveAdapter = actualAdapterResolver.resolveAdapter;
mock.module("../../../src/server/adapter-resolve", () => ({
  ...actualAdapterResolver,
  resolveAdapter: (...args: Parameters<typeof originalResolveAdapter>) => {
    const owner = currentCase;
    const adapter = originalResolveAdapter(...args);
    const build = adapter.buildRequest.bind(adapter);
    adapter.buildRequest = async (...buildArgs) => {
      const built = await build(...buildArgs);
      if (buildArgs[1]?.abortSignal?.aborted || owner.controller.signal.aborted) return built;
      const gate = beforeBuildReturns;
      beforeBuildReturns = undefined;
      if (gate) await owner.track(gate());
      return built;
    };
    return adapter;
  },
}));

type Wire = "chat" | "responses";

function bearer(accessToken: string): string {
  return ["Bearer", accessToken].join(" ");
}

function config(wire: Wire): OcxConfig {
  const model = wire === "chat" ? "gpt-4o" : "gpt-5.4";
  return {
    port: 0,
    defaultProvider: "github-copilot",
    providers: {
      "github-copilot": {
        adapter: "openai-chat",
        authMode: "oauth",
        baseUrl: "https://api.githubcopilot.com",
        // Copilot Auto negotiates /models on the pinned outbound transport. Give it the
        // fixture executor so the negotiation never resolves a real peer address.
        fetch: stubbedProviderFetch,
        models: [model],
        ...(wire === "responses" ? { modelAdapters: { [model]: "openai-responses" } } : {}),
      },
    },
  } as OcxConfig;
}

function request(wire: Wire, extra: Record<string, unknown> = {}): Request {
  const model = wire === "chat" ? "gpt-4o" : "gpt-5.4";
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: currentCase.controller.signal,
    body: JSON.stringify({ model: `github-copilot/${model}`, input: "hello", stream: false, ...extra }),
  });
}

function successResponse(wire: Wire): Response {
  if (wire === "responses") {
    return Response.json({
      id: "resp-copilot-origin",
      object: "response",
      status: "completed",
      model: "gpt-5.4",
      output: [{
        id: "msg-copilot-origin",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  }
  return Response.json({
    id: "chatcmpl-copilot-origin",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function seedAccounts(aExpires = Date.now() + 3_600_000): Promise<{ a: string; b: string }> {
  await saveCredential("github-copilot", {
    access: "copilot-access-a",
    refresh: "gho-account-a",
    expires: aExpires,
    accountId: "101",
    apiBaseUrl: ACCOUNT_A_ORIGIN,
    source: "oauth",
  });
  await saveCredential("github-copilot", {
    access: "copilot-access-b",
    refresh: "gho-account-b",
    expires: Date.now() + 3_600_000,
    accountId: "202",
    apiBaseUrl: ACCOUNT_B_ORIGIN,
    source: "oauth",
  });
  const set = getAccountSet("github-copilot");
  const a = set?.accounts.find(account => account.credential.accountId === "101")?.id;
  const b = set?.accounts.find(account => account.credential.accountId === "202")?.id;
  if (!a || !b) throw new Error("failed to seed Copilot account fixtures");
  await setActiveAccount("github-copilot", a);
  return { a, b };
}

function installFetch(options: {
  wire: Wire;
  statuses: number[];
  switchToAccountId?: string;
  switchOn: "refresh" | "first-dispatch" | "never";
  emptyFirst?: boolean;
}): { dispatches: { origin: string; authorization: string }[]; modelsRequests: { origin: string }[] } {
  const dispatches: { origin: string; authorization: string }[] = [];
  const modelsRequests: { origin: string }[] = [];
  let refreshSwitched = false;
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === COPILOT_TOKEN_URL) {
      if (options.switchOn === "refresh" && options.switchToAccountId && !refreshSwitched) {
        refreshSwitched = true;
        await setActiveAccount("github-copilot", options.switchToAccountId);
      }
      return Response.json({
        token: "copilot-access-a-refreshed",
        refresh_in: 1500,
        endpoints: { api: ACCOUNT_A_ORIGIN },
      });
    }
    if (url === GITHUB_USER_URL) return Response.json({ id: 101 });

    const parsed = new URL(url);
    if (parsed.pathname === "/models") {
      modelsRequests.push({ origin: parsed.origin });
      return Response.json({ data: [
        { id: "gpt-4o", model_picker_enabled: true },
        { id: "gpt-5.4", model_picker_enabled: true },
      ] });
    }
    if (parsed.hostname.endsWith(".githubcopilot.com") || parsed.hostname === "api.githubcopilot.com") {
      dispatches.push({
        origin: parsed.origin,
        authorization: new Headers(init?.headers).get("authorization") ?? "",
      });
      if (options.switchOn === "first-dispatch" && options.switchToAccountId && dispatches.length === 1) {
        await setActiveAccount("github-copilot", options.switchToAccountId);
      }
      const status = options.statuses.shift() ?? 200;
      if (status !== 200) {
        return Response.json({ error: { message: status === 401 ? "rejected" : "limited" } }, {
          status,
          headers: status === 429 ? { "retry-after": "1" } : undefined,
        });
      }
      if (options.emptyFirst && dispatches.length === 1) {
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] });
      }
      if (JSON.parse(String(init?.body ?? "{}")).stream === true && options.wire === "chat") {
        return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return successResponse(options.wire);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return { dispatches, modelsRequests };
}

beforeEach(() => {
  // A hook timeout must not install a new fetch/home while an old teardown is still draining.
  currentCase?.assertClosed();
  beforeBuildReturns = undefined;
  beforePacingReturns = undefined;
  home = mkdtempSync(join(tmpdir(), "ocx-copilot-origin-"));
  const ownedHome = home;
  let releaseSpendHome: (() => void) | undefined;
  currentCase = createCaseLifetime(() => restoreCaseState(
    () => { releaseSpendHome?.(); },
    [() => { globalThis.fetch = originalFetch; }, clearGenericFailoverHealth,
      () => { if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = originalHome; }],
    () => removeTreeWithRetry(ownedHome),
  ));
  process.env.OPENCODEX_HOME = home;
  clearGenericFailoverHealth();
  clearCopilotAutoModelsForTests();
  // Dispatches without starting a server, so it takes the spend-journal lease itself. Taken
  // last because the lease binds the home in effect at the moment it is taken.
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(async () => { await currentCase?.close(); });

describe("GitHub Copilot enterprise host association", () => {
  const TENANT = "octocorp.ghe.com";
  const TENANT_API = `https://copilot-api.${TENANT}`;

  test("stored credential host survives normalization and drops an off-tenant origin", async () => {
    await saveCredential("github-copilot", {
      access: "copilot-enterprise-token",
      refresh: "gho-enterprise",
      expires: Date.now() + 3_600_000,
      accountId: `${TENANT}:501`,
      apiBaseUrl: "https://api.githubcopilot.com",
      githubCopilotHost: TENANT,
      source: "oauth",
    });
    const credential = getAccountSet("github-copilot")?.accounts.find(row => row.credential.accountId === `${TENANT}:501`)?.credential;
    expect(credential?.githubCopilotHost).toBe(TENANT);
    expect(credential?.apiBaseUrl).toBeUndefined();
    expect(resolveCopilotCredentialApiBaseUrl(credential)).toBe(TENANT_API);
  });

  test("inference and discovery use the tenant origin and never the public Copilot host", async () => {
    await saveCredential("github-copilot", {
      access: "copilot-enterprise-token",
      refresh: "gho-enterprise",
      expires: Date.now() + 3_600_000,
      accountId: `${TENANT}:501`,
      apiBaseUrl: TENANT_API,
      githubCopilotHost: TENANT,
      source: "oauth",
    });
    const seen: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const parsed = new URL(url);
      if (parsed.pathname === "/models") {
        seen.push(url);
        return Response.json({ data: [{ id: "gpt-4o", model_picker_enabled: true }] });
      }
      if (parsed.origin === TENANT_API) {
        seen.push(url);
        expect(new Headers(init?.headers).get("authorization")).toBe(bearer("copilot-enterprise-token"));
        return successResponse("chat");
      }
      throw new Error(`unexpected upstream ${parsed.origin}`);
    }) as typeof fetch;
    const providerConfig = config("chat") as OcxConfig;
    providerConfig.providers["github-copilot"]!.githubCopilotHost = TENANT;
    const response = await handleResponses(request("chat"), providerConfig, { model: "", provider: "" });
    await responseText(response);
    expect(response.status).toBe(200);
    expect(seen).toContain(`${TENANT_API}/models`);
    expect(seen.some(url => url.includes("githubcopilot.com"))).toBe(false);
  });
});

describe("GitHub Copilot bearer/origin snapshot atomicity", () => {
  test.each(["locked", "reject"] as const)("teardown attempts all bodies and retains the fence after %s cancellation", async mode => {
    const firstError = new Error("fixture cancel failed");
    let cleanupCalls = 0, otherCancels = 0;
    const owner = createCaseLifetime(() => { cleanupCalls++; });
    const first = new Response(new ReadableStream({ cancel() { if (mode === "reject") throw firstError; } }));
    const reader = mode === "locked" ? first.body!.getReader() : undefined;
    const second = new Response(new ReadableStream({ cancel() { otherCancels++; } }));
    owner.responses.add(first); owner.responses.add(second);
    try {
      const closing = owner.close();
      const failure = await closing.then(() => undefined, error => error);
      if (mode === "reject") expect(failure).toBe(firstError);
      else expect(failure).toBeInstanceOf(TypeError);
      expect(owner.close()).toBe(closing);
      expect(otherCancels).toBe(1);
      expect(owner.responses.has(first)).toBe(true);
      expect(owner.responses.has(second)).toBe(false);
      expect(cleanupCalls).toBe(0);
      expect(owner.closed).toBe(false);
      expect(() => owner.assertClosed()).toThrow("did not settle");
    } finally { if (reader) { await reader.cancel(); reader.releaseLock(); } }
  });

  test("release failure restores every independent global but preserves the home and first error", async () => {
    const firstError = new Error("fixture release failed"), calls: string[] = [];
    const owner = createCaseLifetime(() => restoreCaseState(
      () => { calls.push("release"); throw firstError; },
      [() => { calls.push("fetch"); }, () => { calls.push("health"); throw new Error("later failure"); },
        () => { calls.push("home-env"); }],
      () => { calls.push("remove-home"); },
    ));
    const closing = owner.close();
    expect(await closing.then(() => undefined, error => error)).toBe(firstError);
    expect(calls).toEqual(["release", "fetch", "health", "home-env"]);
    expect(owner.close()).toBe(closing);
    expect(owner.closed).toBe(false);
    expect(() => owner.assertClosed()).toThrow("did not settle");
  });

  test.each(["pacing", "build"] as const)("teardown joins a held %s gate before replacing the case fetch", async phase => {
    await seedAccounts();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = async () => { entered.resolve(); await release.promise; };
    if (phase === "pacing") beforePacingReturns = held;
    else beforeBuildReturns = held;
    installFetch({ wire: "chat", statuses: [200], switchOn: "never" });
    const ownedFetch = globalThis.fetch, ownedHome = home, owner = currentCase;
    const pending = handleResponses(request("chat"), config("chat"), { model: "", provider: "" });
    const settled = pending.then(() => {}, () => {});
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("request ended before fixture gate"); })]);
      let finished = false;
      const closing = owner.close();
      void closing.then(() => { finished = true; });
      expect(owner.close()).toBe(closing);
      expect(owner.controller.signal.aborted).toBe(true);
      expect(() => owner.assertClosed()).toThrow("previous case teardown did not settle");
      await Promise.resolve();
      expect(finished).toBe(false);
      expect(globalThis.fetch).toBe(ownedFetch); expect(process.env.OPENCODEX_HOME).toBe(ownedHome);
      release.resolve(); await closing; await settled;
      expect(() => owner.assertClosed()).not.toThrow();
      const next = installFetch({ wire: "chat", statuses: [200], switchOn: "never" });
      await Promise.resolve();
      expect(next.dispatches).toEqual([]);
    } finally { release.resolve(); await owner.close(); await settled; globalThis.fetch = originalFetch; }
  });

  test.each(["chat", "responses", "image", "web-search"] as const)("%s API-key dispatch uses a selection committed during pacing", async path => {
    const cfg = config("chat");
    cfg.defaultProvider = "fixture";
    cfg.providers = { fixture: {
      adapter: path === "responses" ? "openai-responses" : "openai-chat", authMode: "key",
      baseUrl: "https://fixture.invalid/v1", apiKey: "synthetic-a", models: ["model"],
      apiKeyPool: [{ id: "a", key: "synthetic-a" }, { id: "b", key: "synthetic-b" }],
    } };
    if (path === "image") {
      cfg.images = { bridgeEnabled: true };
      cfg.providers.xai = { adapter: "openai-chat", authMode: "key", apiKey: "synthetic-image-key", baseUrl: "https://api.x.ai/v1" };
    } else if (path === "web-search") cfg.webSearchSidecar = { enabled: true, backend: "exa", exaApiKey: "synthetic-search-key" };
    saveConfig(cfg);
    beforePacingReturns = async () => { expect(setActiveProviderApiKey(cfg, "fixture", "b")).toBe(true); };
    const sent: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      sent.push(new Headers(init?.headers).get("authorization") ?? "");
      if (path === "image" || path === "web-search") return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      return successResponse(path);
    }) as typeof fetch;
    const response = await handleResponses(request("chat", {
      model: "fixture/model", stream: path === "image" || path === "web-search",
      ...(path === "image" || path === "web-search" ? { tools: [{ type: path === "image" ? "image_generation" : "web_search" }] } : {}),
    }), cfg, { model: "", provider: "" });
    expect(await responseText(response)).toContain("ok");
    expect(sent).toEqual(["Bearer synthetic-b"]);
  });

  test("a pacing switch to B keeps B when Anthropic rebuilds an image after 413", async () => {
    for (const id of ["a", "b"]) await saveCredential("anthropic", {
      access: `synthetic-anthropic-${id}`, refresh: `synthetic-refresh-${id}`,
      expires: Date.now() + 3_600_000, accountId: id,
    });
    const rows = getAccountSet("anthropic")!.accounts;
    await setActiveAccount("anthropic", rows[0]!.id);
    beforePacingReturns = async () => { await setActiveAccount("anthropic", rows[1]!.id); };
    const sent: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      sent.push(new Headers(init?.headers).get("authorization") ?? "");
      if (sent.length === 1) return Response.json({ error: { type: "request_too_large", message: "too large" } }, { status: 413 });
      return Response.json({ id: "message-selection", type: "message", role: "assistant",
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    }) as typeof fetch;
    const cfg = config("chat");
    cfg.providers = { anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: ["claude-fable-5"] } };
    cfg.defaultProvider = "anthropic";
    const response = await handleResponses(request("chat", {
      model: "anthropic/claude-fable-5",
      input: [{ role: "user", content: [
        { type: "input_text", text: "look" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" },
      ] }],
    }), cfg, { model: "", provider: "" });
    expect(await responseText(response)).toContain("ok");
    expect(sent).toEqual(["Bearer synthetic-anthropic-b", "Bearer synthetic-anthropic-b"]);
  });

  test("a pacing switch to B keeps B for an empty-completion continuation", async () => {
    const accounts = await seedAccounts();
    beforePacingReturns = async () => { await setActiveAccount("github-copilot", accounts.b); };
    const observed = installFetch({ wire: "chat", statuses: [200, 200], switchOn: "never", emptyFirst: true });
    const cfg = config("chat");
    cfg.emptyCompletionRetry = true;
    const response = await handleResponses(request("chat"), cfg, { model: "", provider: "" });
    expect(await responseText(response)).toContain("ok");
    expect(observed.dispatches).toEqual([
      { origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") },
      { origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") },
    ]);
  });

  test.each(["image", "web-search"] as const)("%s main-model dispatch follows a manual choice made during pacing", async path => {
    const accounts = await seedAccounts();
    beforePacingReturns = async () => { await setActiveAccount("github-copilot", accounts.b); };
    const observed = installFetch({ wire: "chat", statuses: [200], switchOn: "never" });
    const cfg = config("chat");
    if (path === "image") {
      cfg.images = { bridgeEnabled: true };
      cfg.providers.xai = { adapter: "openai-chat", authMode: "key", apiKey: "synthetic-image-key", baseUrl: "https://api.x.ai/v1" };
    } else {
      cfg.webSearchSidecar = { enabled: true, backend: "exa", exaApiKey: "synthetic-search-key" };
    }
    const response = await handleResponses(request("chat", {
      stream: true, tools: [{ type: path === "image" ? "image_generation" : "web_search" }],
    }), cfg, { model: "", provider: "" });
    expect(await responseText(response)).toContain("ok");
    expect(observed.dispatches).toEqual([{ origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") }]);
  });

  test("a cached search-loop adapter cannot bless A wire with B's current snapshot", async () => {
    const accounts = await seedAccounts();
    beforePacingReturns = async () => { await setActiveAccount("github-copilot", accounts.b); };
    const sent: string[] = [];
    const bodies: Array<{ messages: Array<{ role: string }> }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "api.exa.ai") return Response.json({ results: [] });
      if (!url.hostname.endsWith(".githubcopilot.com")) throw new Error("Unexpected fixture request");
      if (url.pathname === "/models") {
        return Response.json({ data: [
          { id: "gpt-4o", model_picker_enabled: true },
          { id: "gpt-5.4", model_picker_enabled: true },
        ] });
      }
      sent.push(new Headers(init?.headers).get("authorization") ?? "");
      bodies.push(JSON.parse(String(init?.body)));
      const delta = sent.length === 1
        ? { tool_calls: [{ index: 0, id: "search-1", type: "function", function: { name: "web_search", arguments: '{"query":"fixture"}' } }] }
        : { content: "ok after search" };
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: sent.length === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const cfg = config("chat");
    cfg.webSearchSidecar = { enabled: true, backend: "exa", exaApiKey: "synthetic-search-key" };
    const response = await handleResponses(request("chat", { stream: true, tools: [{ type: "web_search" }] }), cfg, { model: "", provider: "" });
    expect(await responseText(response)).toContain("ok after search");
    expect(sent).toEqual(["Bearer copilot-access-b", "Bearer copilot-access-b"]);
    expect(bodies[1]!.messages.some(message => message.role === "tool")).toBe(true);
  });

  test("a key removed during pacing is never dispatched", async () => {
    const cfg = config("chat");
    cfg.defaultProvider = "fixture";
    cfg.providers = { fixture: { adapter: "openai-chat", authMode: "key", baseUrl: "https://fixture.invalid/v1", apiKey: "synthetic-a" } };
    beforePacingReturns = async () => { delete cfg.providers.fixture; };
    let sends = 0;
    globalThis.fetch = (async () => { sends++; return successResponse("chat"); }) as typeof fetch;
    const response = await handleResponses(request("chat", { model: "fixture/model" }), cfg, { model: "", provider: "" });
    await responseText(response);
    expect(response.status).not.toBe(200);
    expect(sends).toBe(0);
  });

  test("Copilot Auto model negotiation is served by the fixture fetch, never real DNS", async () => {
    await seedAccounts();
    const observed = installFetch({ wire: "chat", statuses: [200], switchOn: "never" });
    const response = await handleResponses(request("chat"), config("chat"), { model: "", provider: "" });
    await responseText(response);
    expect(response.status).toBe(200);
    // The negotiation runs on providerOutboundGet, which resolves and pins a real peer
    // address unless the provider hands it an executor. This fixture must see the request.
    expect(observed.modelsRequests).toEqual([{ origin: ACCOUNT_A_ORIGIN }]);
    expect(observed.dispatches).toEqual([{ origin: ACCOUNT_A_ORIGIN, authorization: bearer("copilot-access-a") }]);
  });

  for (const wire of ["chat", "responses"] as const) {
    test(`${wire} revalidates selection after pacing and before physical dispatch`, async () => {
      const accounts = await seedAccounts();
      beforePacingReturns = async () => { await setActiveAccount("github-copilot", accounts.b); };
      const observed = installFetch({ wire, statuses: [200], switchOn: "never" });
      const response = await handleResponses(request(wire), config(wire), { model: "", provider: "" });
      await responseText(response);
      expect(response.status).toBe(200);
      expect(observed.dispatches).toEqual([{ origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") }]);
    });
    test(`${wire} rebuilds after a manual selection during asynchronous request building`, async () => {
      const accounts = await seedAccounts();
      beforeBuildReturns = async () => { await setActiveAccount("github-copilot", accounts.b); };
      const observed = installFetch({ wire, statuses: [200], switchOn: "never" });
      const response = await handleResponses(request(wire), config(wire), { model: "", provider: "" });
      await responseText(response);
      expect(response.status).toBe(200);
      expect(observed.dispatches).toEqual([{ origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") }]);
    });
    test(`${wire} initial admission follows a newer manual selection with its matching origin`, async () => {
      const accounts = await seedAccounts(0);
      const observed = installFetch({
        wire,
        statuses: [200],
        switchToAccountId: accounts.b,
        switchOn: "refresh",
      });

      const response = await handleResponses(request(wire), config(wire), { model: "", provider: "" });
      await responseText(response);

      expect(response.status).toBe(200);
      expect(observed.dispatches).toEqual([{
        origin: ACCOUNT_B_ORIGIN,
        authorization: bearer("copilot-access-b"),
      }]);
    });

    test(`${wire} 401 replay follows a newer manual selection with its matching origin`, async () => {
      const accounts = await seedAccounts();
      const observed = installFetch({
        wire,
        statuses: [401, 200],
        switchToAccountId: accounts.b,
        switchOn: "first-dispatch",
      });

      const response = await handleResponses(request(wire), config(wire), { model: "", provider: "" });
      await responseText(response);

      expect(response.status).toBe(200);
      expect(observed.dispatches).toEqual([
        { origin: ACCOUNT_A_ORIGIN, authorization: bearer("copilot-access-a") },
        { origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") },
      ]);
    });
  }

  test("chat 429 failover moves bearer and origin together to account B", async () => {
    await seedAccounts();
    const observed = installFetch({ wire: "chat", statuses: [429, 200], switchOn: "never" });

    const response = await handleResponses(request("chat"), config("chat"), { model: "", provider: "" });
    await responseText(response);

    expect(response.status).toBe(200);
    expect(observed.dispatches).toEqual([
      { origin: ACCOUNT_A_ORIGIN, authorization: bearer("copilot-access-a") },
      { origin: ACCOUNT_B_ORIGIN, authorization: bearer("copilot-access-b") },
    ]);
  });
});

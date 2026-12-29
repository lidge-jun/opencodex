import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { OAUTH_ACCOUNT_LOG_LABEL_RE } from "../../src/codex/account-label";
import * as configModule from "../../src/config";
import * as proxyEnv from "../../src/lib/proxy-env";
import { forceRefreshOAuthAccessSnapshot, getValidAccessTokenSnapshot } from "../../src/oauth";
import { credentialGeneration, getAccountSet, getAuthStorePath, saveAccountCredential, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import { startServer } from "../../src/server";
import { handleResponses } from "../../src/server/responses";
import { isAntigravityFaultRotatable } from "../../src/server/responses/antigravity-fault-rotation";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import type { ConsumedComboFailure } from "../../src/server/responses/core-options";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import * as requestPacing from "../../src/providers/request-pacing";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { ANTIGRAVITY_VALIDATION_REQUIRED_PREFIX } from "../../src/adapters/google-errors";
import { readUsageEntries } from "../../src/usage/log";
import { classifyModelFamilyForQuota } from "../../src/oauth/account-quota-rank";
import { clearGenericFailoverHealth, eligibleFailoverAccounts, genericFailoverRetryAfterSeconds, rotateAntigravityAccountOnAuthRefusal, rotateAntigravityAccountOnUpstreamFault } from "../../src/oauth/generic-account-failover";
import {
  durableReplayCredentialIdentity,
  durableReplayDestinationIdentity,
} from "../../src/responses/reasoning-replay-cache";
import {
  rememberThoughtSignatureForReplay,
  resetThoughtSignatureReplayForTests,
  thoughtSignatureReplaySalt,
} from "../../src/responses/thought-signature-replay";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { registerLabPassiveRouteLinker } from "../../src/lib/lab-passive-linker-registration";
import { readInstallationSalt } from "../../src/lab/subject/installation-salt";
import { resetCompatibilityVersionCacheForTests, setCompatibilityVersionOverrideForTests } from "../../src/routing/compatibility/version";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const PROD_API_BASE = "https://cloudcode-pa.googleapis.com";
const DAILY_API_BASE = "https://daily-cloudcode-pa.googleapis.com";
const PUBLIC_OAUTH_AUTHENTICATION_ERROR = "OAuth authentication failed. Check the OpenCodex account status and retry.";
const WINDOWS_PATH_CANARY = "C:\\Users\\Alice\\.opencodex\\auth.json.ocx-tmp";
const UNC_PATH_CANARY = "\\\\server\\share\\opencodex\\auth.json.ocx-tmp";
const POSIX_PATH_CANARY = "/home/alice/.opencodex/auth.json.ocx-tmp";

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
let originalFetch: typeof fetch;
let restoreOAuthBootstrapFetch: (() => void) | undefined;

beforeEach(() => {
  clearGenericFailoverHealth();
  originalFetch = globalThis.fetch;
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-google-401-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-google-401-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  clearGenericFailoverHealth();
  restoreOAuthBootstrapFetch?.();
  restoreOAuthBootstrapFetch = undefined;
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

async function seedOAuth(expires = Date.now() + 3_600_000, projectId?: string | null): Promise<void> {
  await saveCredential("google-antigravity", {
    access: "rejected-access",
    refresh: "initial-refresh",
    expires,
    accountId: "antigravity-test-account",
    ...(projectId !== undefined ? (projectId ? { projectId } : {}) : { projectId: "initial-project-id" }),
    source: "oauth",
  });
}

async function seedSibling(): Promise<string> {
  const initial = getAccountSet("google-antigravity")!.activeAccountId;
  await saveCredential("google-antigravity", {
    access: "access-b", refresh: "refresh-b", expires: Date.now() + 3_600_000,
    accountId: "account-b", projectId: "project-b", source: "oauth",
  }, { addAccount: true });
  await setActiveAccount("google-antigravity", initial);
  return getAccountSet("google-antigravity")!.accounts.find(row => row.credential.access === "access-b")!.id;
}

async function seedThirdSibling(): Promise<void> {
  const initial = getAccountSet("google-antigravity")!.activeAccountId;
  await saveCredential("google-antigravity", {
    access: "access-c", refresh: "refresh-c", expires: Date.now() + 3_600_000,
    accountId: "account-c", projectId: "project-c", source: "oauth",
  }, { addAccount: true });
  await setActiveAccount("google-antigravity", initial);
}

function antigravityConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "google-antigravity",
    providers: {
      "google-antigravity": {
        adapter: "google",
        baseUrl: DAILY_API_BASE,
        proxy: "direct",
        authMode: "oauth",
        googleMode: "cloud-code-assist",
        project: "initial-project-id",
        models: ["gemini-3.8-flash"],
      },
    },
  } as OcxConfig;
}

test.each([false, true])("replay veto: Antigravity verification quarantines only the sending generation (stale %s)", async stale => {
  await seedOAuth();
  const sender = getAccountSet("google-antigravity")!.activeAccountId;
  const alternate = await seedSibling();
  const config = antigravityConfig();
  // This case injects its physical executor; a provider proxy override is not valid with it.
  delete config.providers["google-antigravity"]!.proxy;
  let sends = 0;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect([PROD_API_BASE, DAILY_API_BASE]).toContain(new URL(input instanceof Request ? input.url : String(input)).origin);
    expect(init?.method).toBe("POST");
    sends++;
    if (stale) await saveAccountCredential("google-antigravity", sender, {
      ...getAccountSet("google-antigravity")!.accounts.find(account => account.id === sender)!.credential,
      access: "fixture-new-generation",
    });
    return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message: "Please verify your account to continue." } },
      { status: 403, headers: { "x-should-retry": "false" } });
  }) as typeof fetch;
  globalThis.fetch = transport;
  Object.assign(config.providers["google-antigravity"]!, { fetch: transport });
  const outbound = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation((input, init) => transport(input, init));
  saveConfig(config);
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google-antigravity/gemini-3.8-flash", input: "fixture", stream: false }),
    }), config, { provider: "", model: "" });
    const text = await response.text();
    expect({ sends, status: response.status, text }).toMatchObject({ sends: 1, status: 403 });
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const rows = getAccountSet("google-antigravity")!.accounts;
    expect(rows.find(account => account.id === sender)!.needsReauth === true).toBe(!stale);
    expect(rows.find(account => account.id === alternate)!.needsReauth).toBeFalsy();
    if (!stale) expect(rows.find(account => account.id === sender)!.needsReauthReason).toBe("verify_account");
  } finally { outbound.mockRestore(); release(); }
});

function antigravityPassthroughConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "google-antigravity",
    providers: {
      "google-antigravity": {
        // Canonical routing restores the Google adapter. The supported model-level
        // override is applied afterwards and again when the OAuth replay is rebuilt.
        // Synthetic native-branch coverage, not a claim about Google's supported API.
        adapter: "google",
        modelAdapters: { "gemini-3.8-flash": "openai-responses" },
        baseUrl: DAILY_API_BASE,
        proxy: "direct",
        authMode: "oauth",
        googleMode: "cloud-code-assist",
        project: "initial-project-id",
        models: ["gemini-3.8-flash"],
      },
    },
  } as OcxConfig;
}

function jsonSuccessBody(text: string): Record<string, unknown> {
  return {
    response: {
      candidates: [{
        content: {
          role: "model",
          parts: [{ text }],
        },
        finishReason: "STOP",
      }],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 3,
        totalTokenCount: 8,
      },
    },
  };
}

function sseSuccessBody(text: string): string {
  return `data: ${JSON.stringify(jsonSuccessBody(text))}\n\n`;
}

async function postResponses(server: ReturnType<typeof startServer>, stream = false, providerName = "google-antigravity"): Promise<Response> {
  return originalFetch(new URL("/v1/responses", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: `${providerName}/gemini-3.8-flash`,
      input: "hello",
      stream,
    }),
  });
}

async function postChat(server: ReturnType<typeof startServer>): Promise<Response> {
  return originalFetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "google-antigravity/gemini-3.8-flash",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  });
}

function preserveOAuthBootstrapFetch(fixtureFetch: typeof fetch): void {
  // Token/project discovery has no provider proxy decision. Preserve its memory fixture
  // even when server startup installs an inherited SOCKS wrapper around global fetch.
  const outbound = proxyEnv.configuredOutboundFetch;
  const bootstrap = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation((input, init, fallback) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === GOOGLE_TOKEN_ENDPOINT || url === `${PROD_API_BASE}/v1internal:loadCodeAssist`
      || url === `${DAILY_API_BASE}/v1internal:onboardUser`) return fixtureFetch(input, init);
    return outbound(input, init, fallback);
  });
  restoreOAuthBootstrapFetch = () => bootstrap.mockRestore();
}

function installOAuthFetch(
  apiStatuses: Array<number | { status: number; reason?: string; typedReason?: string; oversized?: boolean; message?: string; rawBody?: string }>,
  options: {
    tokenErrorDescription?: string;
    tokenHttpStatus?: number;
    tokenThrow?: string;
    refreshedProjectId?: string | null;
    beforeFirstUnauthorized?: () => Promise<void>;
    beforeFirstForbidden?: () => Promise<void>;
    inferenceOrigin?: string;
  } = {},
): { chatAuth: string[]; chatProjects: string[]; requestPaths: string[]; chatBodies: string[]; counts: { refresh: number } } {
  const chatAuth: string[] = [];
  const chatProjects: string[] = [];
  const requestPaths: string[] = [];
  const chatBodies: string[] = [];
  const counts = { refresh: 0 };
  let unauthorizedObserved = false;
  let forbiddenObserved = false;
  const fixtureFetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    const parsedUrl = new URL(url);

    // Google OAuth refresh token endpoint
    if (url === GOOGLE_TOKEN_ENDPOINT) {
      counts.refresh += 1;
      if (options.tokenThrow) throw new Error(options.tokenThrow);
      if (options.tokenHttpStatus !== undefined) {
        return Response.json({ error: "temporarily_unavailable" }, { status: options.tokenHttpStatus });
      }
      if (options.tokenErrorDescription !== undefined) {
        return new Response(JSON.stringify({
          error: "invalid_grant",
          error_description: options.tokenErrorDescription,
        }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        access_token: "fresh-access",
        refresh_token: "fresh-refresh",
        expires_in: 3600,
      }), { headers: { "content-type": "application/json" } });
    }

    // Google Cloud Code Assist project discovery
    if (url === `${PROD_API_BASE}/v1internal:loadCodeAssist`) {
      if (options.refreshedProjectId === null) {
        return new Response(JSON.stringify({}), { status: 404, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        cloudaicompanionProject: options.refreshedProjectId ?? "refreshed-project-id",
      }), { headers: { "content-type": "application/json" } });
    }

    if (url === `${DAILY_API_BASE}/v1internal:onboardUser`) {
      if (options.refreshedProjectId === null) {
        return new Response(JSON.stringify({}), { status: 404, headers: { "content-type": "application/json" } });
      }
    }

    // Responses passthrough endpoint
    if (url === `${DAILY_API_BASE}/v1/responses`) {
      requestPaths.push(parsedUrl.pathname);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      chatAuth.push(auth);
      const status = apiStatuses.shift() ?? 200;
      const statusCode = typeof status === "number" ? status : status.status;
      if (statusCode === 401 && !unauthorizedObserved) {
        unauthorizedObserved = true;
        await options.beforeFirstUnauthorized?.();
      }
      if (statusCode === 403 && !forbiddenObserved) {
        forbiddenObserved = true;
        await options.beforeFirstForbidden?.();
      }
      if (statusCode >= 400) {
        return new Response(JSON.stringify({
          error: {
            code: statusCode,
            message: "Request had invalid authentication credentials.",
            status: statusCode === 401 ? "UNAUTHENTICATED" : "PERMISSION_DENIED",
          },
        }), {
          status: statusCode,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        id: "resp-passthrough",
        output: [{
          id: "msg-passthrough",
          type: "message",
          content: [{ type: "output_text", text: "ok after passthrough" }],
        }],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    // Google Antigravity Generate Content endpoint
    if (parsedUrl.origin === (options.inferenceOrigin ?? DAILY_API_BASE)
      && ["/v1internal:streamGenerateContent", "/v1internal:generateContent"].includes(parsedUrl.pathname)) {
      requestPaths.push(parsedUrl.pathname);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      chatAuth.push(auth);
      if (typeof init?.body === "string") {
        chatBodies.push(init.body);
        try {
          const parsedBody = JSON.parse(init.body) as { project?: string };
          if (parsedBody.project) chatProjects.push(parsedBody.project);
        } catch { /* ignore */ }
      }
      const status = apiStatuses.shift() ?? 200;
      const statusCode = typeof status === "number" ? status : status.status;
      if (statusCode === 401 && !unauthorizedObserved) {
        unauthorizedObserved = true;
        await options.beforeFirstUnauthorized?.();
      }
      if (statusCode === 403 && !forbiddenObserved) {
        forbiddenObserved = true;
        await options.beforeFirstForbidden?.();
      }
      if (typeof status !== "number" && status.rawBody !== undefined) {
        return new Response(status.rawBody, { status: statusCode });
      }
      if (statusCode >= 400) {
        return new Response(JSON.stringify({
          error: {
            code: statusCode,
            message: typeof status !== "number" && status.message
              ? status.message : "Request had invalid authentication credentials.",
            status: statusCode === 401 ? "UNAUTHENTICATED" : "PERMISSION_DENIED",
            ...(typeof status !== "number" ? {
              ...(status.oversized ? { filler: "x".repeat(4200) } : {}),
              ...(status.reason ? { details: [{ reason: status.reason }] } : {}),
              ...(status.typedReason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: status.typedReason,
                metadata: { appeal_url: "https://support.google.com/appeal-canary", appeal_url_link_text: "Open the private appeal form" } }] } : {}),
            } : {}),
          },
        }), {
          status: statusCode,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("alt=sse")) {
        return new Response(sseSuccessBody("ok after google refresh"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(JSON.stringify(jsonSuccessBody("ok after google refresh")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost") return originalFetch(input, init);
    throw new Error("Unexpected external request in Antigravity replay fixture");
  }) as typeof fetch;
  globalThis.fetch = fixtureFetch;
  preserveOAuthBootstrapFetch(fixtureFetch);
  return { chatAuth, chatProjects, requestPaths, counts, chatBodies };
}

describe("Google Antigravity OAuth upstream 401 replay", () => {
  test.each([502, 503, 504])("a header-only no-retry %i cannot authorize an Antigravity fault hop", status => {
    const state = { activeAdapter: { name: "google" }, genericFailovers: 0, genericFailoverLimit: 2 };
    const refused = new Response(null, { status, headers: { "x-should-retry": "false" } });
    expect(isNonReplayableResponse(refused)).toBe(false);
    expect(isAntigravityFaultRotatable("google-antigravity", refused, state, true, false)).toBe(false);
    expect(isAntigravityFaultRotatable("google-antigravity", new Response(null, { status }), state, true, false)).toBe(true);
  });
  for (const comboAttempt of [false, true]) {
    test.each(["build", "admission"])(`preserved verify 403 uses common delivery after %s failure (combo=${comboAttempt})`, async failurePoint => {
      await seedOAuth();
      const failedId = getAccountSet("google-antigravity")!.activeAccountId;
      const siblingId = await seedSibling();
      const config = antigravityConfig();
      config.providers["google-antigravity"]!.reasoningEfforts = ["low", "high"];
      saveConfig(config);
      const secret = ["sk", "antigravity", "refusal", "secret", "canary"].join("-");
      const observed = installOAuthFetch([
        { status: 403, message: `Please verify your account to continue. Unsupported reasoning effort high. ${secret}` },
        200,
      ]);
      const budget = createRequestExecutionBudget();
      const consumed: ConsumedComboFailure[] = [];
      let injectedFailures = 0;
      const create = ADAPTER_REGISTRY.google.create;
      const withSlot = requestPacing.withProviderRequestSlot;
      ADAPTER_REGISTRY.google.create = (provider, context) => {
        const adapter = create(provider, context);
        if (failurePoint === "build" && provider.apiKey === "access-b") {
          adapter.buildRequest = async () => {
            injectedFailures += 1;
            throw new Error("replacement-build-canary");
          };
        }
        return adapter;
      };
      const rejectSiblingSlot: typeof requestPacing.withProviderRequestSlot = async (name, provider, model, signal, send) => {
        if (failurePoint === "admission" && provider.apiKey === "access-b") {
          injectedFailures += 1;
          throw new Error("replacement-admission-canary");
        }
        return withSlot(name, provider, model, signal, send);
      };
      const slotSpy = spyOn(requestPacing, "withProviderRequestSlot").mockImplementation(rejectSiblingSlot);
      try {
        const request = new Request("http://127.0.0.1/v1/responses", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "google-antigravity/gemini-3.8-flash", input: "hello", reasoning: { effort: "high" } }),
        });
        const response = await handleResponses(request, config, { provider: "google-antigravity", model: "gemini-3.8-flash" }, {
          comboAttempt, sendBudget: budget, onConsumedComboFailure: failure => consumed.push(failure),
        });
        const body = await response.text();
        expect(injectedFailures).toBe(1);
        expect(response.status).toBe(403);
        expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
        expect(observed.counts.refresh).toBe(0);
        expect(budget.used).toBe(1);
        expect(body).toContain("verify your account");
        expect(body).not.toContain(secret);
        expect(body).not.toContain("replacement-build-canary");
        expect(body).not.toContain("replacement-admission-canary");
        expect(consumed).toHaveLength(comboAttempt ? 1 : 0);
        expect(JSON.parse(body).error).toMatchObject({ type: "permission_error", code: "permission_denied" });
        if (comboAttempt) {
          expect(consumed[0]!.response.status).toBe(403);
          expect(consumed[0]!.response.headers.get("content-type")).toBe("application/json");
          expect(consumed[0]!.classificationText).toContain("verify your account");
          expect(consumed[0]!.classificationText).not.toContain(secret);
        }
        const rows = getAccountSet("google-antigravity")!.accounts;
        expect(rows.find(row => row.id === failedId)).toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
        expect(rows.find(row => row.id === siblingId)?.needsReauth).toBeUndefined();
      } finally {
        slotSpy.mockRestore();
        ADAPTER_REGISTRY.google.create = create;
      }
    });
  }

  test.each([1, 2])("verify 403 survives when quarantine persistence fails in a %i-account pool", async count => {
    await seedOAuth();
    if (count === 2) await seedSibling();
    const config = antigravityConfig();
    config.providers["google-antigravity"]!.reasoningEfforts = ["low", "high"];
    saveConfig(config);
    const observed = installOAuthFetch([
      { status: 403, message: "Please verify your account to continue. Unsupported reasoning effort high." },
      200,
    ]);
    const server = startServer(0);
    const authPath = getAuthStorePath();
    const atomicWrite = configModule.atomicWriteFile;
    let failedWrites = 0;
    const writeSpy = spyOn(configModule, "atomicWriteFile").mockImplementation((...args) => {
      if (args[0] === authPath && args[1].includes('"verify_account"')) {
        failedWrites += 1;
        throw new Error(`EACCES ${POSIX_PATH_CANARY} persist-secret-canary`);
      }
      return atomicWrite(...args);
    });
    try {
      const response = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "google-antigravity/gemini-3.8-flash", input: "hello", reasoning: { effort: "high" } }),
      });
      const body = await response.text();
      expect(failedWrites).toBe(1);
      expect(response.status).toBe(403);
      expect(body).toContain("verify your account");
      expect(body).not.toContain(POSIX_PATH_CANARY);
      expect(body).not.toContain("persist-secret-canary");
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      expect(observed.counts.refresh).toBe(0);
      expect(getAccountSet("google-antigravity")!.accounts.every(row => !row.needsReauth)).toBe(true);
    } finally {
      writeSpy.mockRestore();
      await server.stop(true);
    }
  });

  test.each([1, 2])("verify 403 quarantines every refused credential in a %i-account pool", async count => {
    await seedOAuth();
    if (count === 2) await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch(Array.from({ length: count }, () => ({
      status: 403, message: "Please verify your account to continue",
    })));
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toHaveLength(count);
      for (const row of getAccountSet("google-antigravity")!.accounts) {
        expect(row).toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
      }
      expect(eligibleFailoverAccounts("google-antigravity")).toEqual([]);
    } finally { await server.stop(true); }
  });
  test("a typed TOS_VIOLATION 403 quarantines the account as tos_violation and rotates to its sibling", async () => {
    await seedOAuth();
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, typedReason: "TOS_VIOLATION", message: "This service has been disabled for violation of Terms of Service." }, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).not.toContain("appeal-canary");
      expect(observed.chatAuth).toHaveLength(2);
      const rows = getAccountSet("google-antigravity")!.accounts;
      expect(rows.filter(row => row.needsReauth)).toHaveLength(1);
      expect(rows.find(row => row.needsReauth)).toMatchObject({ needsReauthReason: "verify_account", needsReauthCause: "tos_violation" });
    } finally { await server.stop(true); }
  });

  test("a permanent TOS 403 with one account redacts upstream appeal and credential details", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const account = getAccountSet("google-antigravity")!.accounts[0]!;
    const canaries = [
      "https://support.google.com/appeal-canary", "Open the private appeal form",
      account.credential.access, account.credential.refresh, account.credential.accountId!, account.id,
    ];
    const observed = installOAuthFetch([{
      status: 403, typedReason: "TOS_VIOLATION", message: `Service disabled. ${canaries.join(" ")}`,
    }]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      expect(response.headers.get("retry-after")).toBeNull();
      const body = await response.text();
      expect(body).toContain("Antigravity account suspended");
      for (const canary of canaries) expect(body).not.toContain(canary);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      expect(observed.counts.refresh).toBe(0);
      expect(getAccountSet("google-antigravity")!.accounts).toMatchObject([
        { id: account.id, needsReauth: true, needsReauthCause: "tos_violation" },
      ]);
    } finally { await server.stop(true); }
  });

  test("a custom Antigravity upstream does not quarantine a Google OAuth account", async () => {
    await seedOAuth();
    const config = antigravityConfig();
    const inferenceOrigin = "https://cca-relay.example";
    config.providers["google-antigravity"]!.baseUrl = inferenceOrigin;
    saveConfig(config);
    const observed = installOAuthFetch([{ status: 403, typedReason: "TOS_VIOLATION", message: "disabled" }], { inferenceOrigin });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.requestPaths).toEqual(["/v1internal:generateContent"]);
      expect(getAccountSet("google-antigravity")!.accounts.every(row => !row.needsReauth && !row.paused)).toBe(true);
    } finally { await server.stop(true); }
  });

  test("an untyped TOS_VIOLATION reason quarantines nothing", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    installOAuthFetch([{ status: 403, reason: "TOS_VIOLATION", message: "disabled" }]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(getAccountSet("google-antigravity")!.accounts.every(row => !row.needsReauth)).toBe(true);
    } finally { await server.stop(true); }
  });

  test("structured validation 403 rotates once with the sibling's own project and recovery kind", async () => {
    await seedOAuth();
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, reason: "VALIDATION_REQUIRED" }, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.requestPaths).toEqual(["/v1internal:generateContent", "/v1internal:generateContent"]);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
      expect(observed.counts.refresh).toBe(0);
      expect(readUsageEntries().at(-1)?.attempts?.some(attempt => attempt.recoveryKinds.includes("oauth-account-403"))).toBe(true);
    } finally { await server.stop(true); }
  });
  test("delayed verify 403 after re-login marks nothing and replays without a rate cooldown", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch(
      [{ status: 403, message: "Please verify your account to continue" }, 200],
      { beforeFirstForbidden: async () => {
        // The 403 was already in flight when the human re-verified and re-logged in:
        // the stored credential is now a different generation than the refused send.
        await saveCredential("google-antigravity", {
          access: "relogin-access", refresh: "relogin-refresh", expires: Date.now() + 3_600_000,
          accountId: "antigravity-test-account", projectId: "initial-project-id", source: "oauth",
        });
      } },
    );
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok after google refresh");
      // The rotation targets the sibling, but committing it loses to the newer manual
      // selection (the re-login bumped the selection revision), so the replay serves
      // through the fresh grant — the optimal outcome, not a failure.
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer relogin-access"]);
      const row = getAccountSet("google-antigravity")!.accounts.find(a => a.id === failedId)!;
      expect(row.needsReauth).toBeFalsy();
      expect(row.needsReauthReason).toBeUndefined();
      expect(genericFailoverRetryAfterSeconds("google-antigravity")).toBeNull();
    } finally { await server.stop(true); }
  });
  test("fresh verify 403 quarantines with verify reason and fences the cooldown", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch(
      [{ status: 403, message: "Please verify your account to continue" }, 200],
    );
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok after google refresh");
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(getAccountSet("google-antigravity")!.accounts.find(a => a.id === failedId))
        .toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
      expect(genericFailoverRetryAfterSeconds("google-antigravity")).not.toBeNull();
      // An explicit re-login retires both the durable mark and the generation-bound
      // auth cooldown: the account is eligible again without waiting out the deadline.
      await saveCredential("google-antigravity", {
        access: "relogin-access", refresh: "relogin-refresh", expires: Date.now() + 3_600_000,
        accountId: "antigravity-test-account", projectId: "initial-project-id", source: "oauth",
      });
      const row = getAccountSet("google-antigravity")!.accounts.find(a => a.id === failedId)!;
      expect(row.needsReauth).toBeFalsy();
      expect(row.needsReauthReason).toBeUndefined();
      expect(eligibleFailoverAccounts("google-antigravity")).toContain(failedId);
    } finally { await server.stop(true); }
  });

  test("verify 403 replay sends account B without account A's durable thought signature", async () => {
    resetThoughtSignatureReplayForTests();
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const signature = "CiQAx-verify-rebind-signature-0123456789abcdef";
    const threadId = "thread-verify-ab";
    const callId = "call_verify_ab";
    const stored = rememberThoughtSignatureForReplay(callId, signature, {
      clientThreadId: threadId,
      current: {
        providerName: "google-antigravity",
        providerDestinationIdentity: "seed-only",
        providerDestinationDurableIdentity: durableReplayDestinationIdentity(DAILY_API_BASE),
        adapterName: "google",
        modelId: "gemini-3.8-flash",
        credentialIdentity: "seed-only",
        credentialDurableIdentity: durableReplayCredentialIdentity("oauth", failedId, undefined, thoughtSignatureReplaySalt()),
      },
    });
    expect(stored.result).toBe("stored");
    const observed = installOAuthFetch([
      { status: 403, message: "Please verify your account to continue" },
      200,
    ]);
    const server = startServer(0);
    try {
      const response = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": threadId },
        body: JSON.stringify({
          model: "google-antigravity/gemini-3.8-flash",
          input: [
            { type: "message", role: "user", content: "hello" },
            { type: "function_call", call_id: callId, name: "lookup", arguments: "{}" },
          ],
        }),
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatBodies).toHaveLength(2);
      expect(observed.chatBodies[0]).toContain(signature);
      expect(observed.chatBodies[1]).not.toContain(signature);
    } finally {
      await server.stop(true);
      resetThoughtSignatureReplayForTests();
    }
  });

  test("verify 403 with no viable replacement delivers the original bounded 403", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    // A sibling without a project cannot be admitted for Cloud Code Assist, so the
    // rotation is refused after the refusal body was read: the client must still
    // receive the original 403 with its body intact, not a cancelled stream.
    await saveCredential("google-antigravity", {
      access: "access-noproject", refresh: "refresh-noproject", expires: Date.now() + 3_600_000,
      accountId: "account-noproject", source: "oauth",
    }, { addAccount: true });
    await setActiveAccount("google-antigravity", failedId);
    saveConfig(antigravityConfig());
    installOAuthFetch([{ status: 403, message: "Please verify your account to continue" }]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("verify your account");
      expect(getAccountSet("google-antigravity")!.accounts.find(a => a.id === failedId))
        .toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
    } finally { await server.stop(true); }
  });

  test.each([{ status: 403, reason: "VALIDATION_REQUIRED", oversized: true },
    { status: 403, message: ANTIGRAVITY_VALIDATION_REQUIRED_PREFIX }])(
    "unclassified 403 %p retains the refusal without a sibling send", async refusal => {
      await seedOAuth();
      await seedSibling();
      saveConfig(antigravityConfig());
      const observed = installOAuthFetch([refusal, 200]);
      const server = startServer(0);
      try {
        const response = await postResponses(server);
        const body = await response.text();
        expect(response.status).toBe(403);
        expect(body).toContain("Antigravity");
        expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      } finally { await server.stop(true); }
    });

  test.each([
    ["empty body", ""],
    ["proxy HTML page", "<html><body>403 Forbidden</body></html>"],
    ["envelope without a status enum", JSON.stringify({ error: { code: 403, message: "Forbidden by upstream policy" } })],
    // "expired" wording normalizes to "authentication failed"; without Google's enum it still says nothing about this account.
    ["envelope without a status enum saying the token expired", JSON.stringify({ error: { code: 403, message: "Token expired" } })],
    ["proxy HTML page saying the session expired", "<html><body>Session expired. Please sign in again.</body></html>"],
  ])("a 403 that Google did not mark PERMISSION_DENIED (%s) is not rotated and cools nothing", async (_name, rawBody) => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, rawBody }, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      expect(eligibleFailoverAccounts("google-antigravity", Date.now(),
        classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash"))).toContain(failedId);
      for (const row of getAccountSet("google-antigravity")!.accounts) expect(row.needsReauth).not.toBe(true);
    } finally { await server.stop(true); }
  });

  test.each([403, { status: 403, message: "Token expired" }])(
    "access-denied 403 %p cools the refused account and replays on the sibling without a stored verdict", async refusal => {
      await seedOAuth();
      const failedId = getAccountSet("google-antigravity")!.activeAccountId;
      await seedSibling();
      saveConfig(antigravityConfig());
      const observed = installOAuthFetch([refusal, 200]);
      const server = startServer(0);
      try {
        const response = await postResponses(server);
        expect(response.status).toBe(200);
        await response.text();
        expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
        expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
        expect(observed.counts.refresh).toBe(0);
        // Cooldowns are kept per quota family; postResponses asks for a Gemini model.
        expect(eligibleFailoverAccounts("google-antigravity", Date.now(),
          classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash"))).not.toContain(failedId);
        for (const row of getAccountSet("google-antigravity")!.accounts) expect(row.needsReauth).not.toBe(true);
        expect(readUsageEntries().at(-1)?.attempts?.some(attempt => attempt.recoveryKinds.includes("oauth-account-403"))).toBe(true);
      } finally { await server.stop(true); }
    });

  test("access-denied 403 keeps walking the pool until an account answers", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([403, 403, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b", "Bearer access-c"]);
    } finally { await server.stop(true); }
  });

  test("access-denied 403 on every account ends in the refusal after one send per account", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([403, 403, 403, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b", "Bearer access-c"]);
      for (const row of getAccountSet("google-antigravity")!.accounts) expect(row.needsReauth).not.toBe(true);
    } finally { await server.stop(true); }
  });

  test.each([502, 503, 504])("a %i that outlives the same-account retries replays once on a sibling and cools the failed account briefly", async status => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    // Three physical sends on the first account (the transient ladder), then the sibling answers.
    const observed = installOAuthFetch([status, status, status, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer rejected-access", "Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects.at(-1)).toBe("project-b");
      expect(eligibleFailoverAccounts("google-antigravity", Date.now(),
        classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash"))).not.toContain(failedId);
      for (const row of getAccountSet("google-antigravity")!.accounts) expect(row.needsReauth).not.toBe(true);
      expect(readUsageEntries().at(-1)?.attempts?.some(attempt => attempt.recoveryKinds.includes("transient-5xx"))).toBe(true);
    } finally { await server.stop(true); }
  });

  test("the upstream-fault cooldown is short: the failed account is eligible again after it lapses", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    const siblingId = await seedSibling();
    saveConfig(antigravityConfig());
    const now = Date.now();
    const generation = credentialGeneration(getAccountSet("google-antigravity")!.accounts.find(row => row.id === failedId)!.credential);
    expect(rotateAntigravityAccountOnUpstreamFault(true, failedId, generation, "gemini-3.8-flash", now)).toBe(siblingId);
    const family = classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash");
    expect(eligibleFailoverAccounts("google-antigravity", now + 1_000, family)).not.toContain(failedId);
    expect(eligibleFailoverAccounts("google-antigravity", now + 16_000, family)).toContain(failedId);
    expect(rotateAntigravityAccountOnUpstreamFault(false, failedId, generation, "gemini-3.8-flash", now)).toBeNull();
  });

  test("both rotations share one cooldown: a 5xx fault never shortens a 403 refusal, and a stale generation cools nothing", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    const siblingId = await seedSibling();
    saveConfig(antigravityConfig());
    const now = Date.now();
    const model = "gemini-3.8-flash";
    const family = classifyModelFamilyForQuota("google-antigravity", model);
    const generation = credentialGeneration(getAccountSet("google-antigravity")!.accounts.find(row => row.id === failedId)!.credential);
    expect(rotateAntigravityAccountOnUpstreamFault(true, failedId, "stale-generation", model, now)).toBe(siblingId);
    expect(eligibleFailoverAccounts("google-antigravity", now + 1_000, family)).toContain(failedId);
    expect(rotateAntigravityAccountOnAuthRefusal(true, failedId, generation, model, now)).toBe(siblingId);
    expect(rotateAntigravityAccountOnUpstreamFault(true, failedId, generation, model, now + 1_000)).toBe(siblingId);
    expect(eligibleFailoverAccounts("google-antigravity", now + 30_000, family)).not.toContain(failedId);
    expect(eligibleFailoverAccounts("google-antigravity", now + 61_000, family)).toContain(failedId);
  });

  test("a 403 hop then a sibling 5xx takes the one fault hop to a third account", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([403, 503, 503, 503, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b", "Bearer access-b", "Bearer access-b", "Bearer access-c"]);
      const kinds = readUsageEntries().at(-1)?.attempts?.flatMap(attempt => attempt.recoveryKinds) ?? [];
      expect(kinds).toContain("oauth-account-403");
      expect(kinds).toContain("transient-5xx");
    } finally { await server.stop(true); }
  });

  test("a 429 hop whose sibling then answers 5xx takes the one fault hop to a third account", async () => {
    await seedOAuth();
    const firstId = getAccountSet("google-antigravity")!.activeAccountId;
    const siblingId = await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const rateLimited = { status: 429, rawBody: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded." } }) };
    const observed = installOAuthFetch([rateLimited, rateLimited, rateLimited, 503, 503, 503, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer rejected-access", "Bearer rejected-access",
        "Bearer access-b", "Bearer access-b", "Bearer access-b", "Bearer access-c"]);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatProjects.at(-1)).toBe("project-c");
      // A keeps its rate-limit cooldown and B gets the short fault cooldown; neither is marked.
      const eligible = eligibleFailoverAccounts("google-antigravity", Date.now(), classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash"));
      expect(eligible).not.toContain(firstId);
      expect(eligible).not.toContain(siblingId);
      for (const row of getAccountSet("google-antigravity")!.accounts) expect(row.needsReauth).not.toBe(true);
      const kinds = readUsageEntries().at(-1)?.attempts?.flatMap(attempt => attempt.recoveryKinds) ?? [];
      expect(kinds).toContain("oauth-account-429");
      expect(kinds).toContain("transient-5xx");
    } finally { await server.stop(true); }
  });

  test("a verify 403 hop whose sibling then answers 5xx takes the one fault hop to a third account", async () => {
    await seedOAuth();
    const firstId = getAccountSet("google-antigravity")!.activeAccountId;
    const siblingId = await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, message: "Please verify your account to continue" }, 503, 503, 503, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b", "Bearer access-b", "Bearer access-b", "Bearer access-c"]);
      expect(response.status).toBe(200);
      await response.text();
      expect(observed.chatProjects.at(-1)).toBe("project-c");
      // A stays quarantined for verification; B gets the short fault cooldown and is not marked.
      const rows = getAccountSet("google-antigravity")!.accounts;
      expect(rows.find(row => row.id === firstId)).toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
      expect(rows.find(row => row.id === siblingId)?.needsReauth).not.toBe(true);
      const eligible = eligibleFailoverAccounts("google-antigravity", Date.now(), classifyModelFamilyForQuota("google-antigravity", "gemini-3.8-flash"));
      expect(eligible).not.toContain(siblingId);
      const kinds = readUsageEntries().at(-1)?.attempts?.flatMap(attempt => attempt.recoveryKinds) ?? [];
      expect(kinds).toContain("oauth-account-403");
      expect(kinds).toContain("transient-5xx");
    } finally { await server.stop(true); }
  });

  test("a 503 on every account stops after one sibling hop and returns the 503", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch(Array.from({ length: 12 }, () => 503));
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(503);
      await response.text();
      expect(observed.chatAuth).toHaveLength(6);
      expect(new Set(observed.chatAuth)).toEqual(new Set(["Bearer rejected-access", "Bearer access-b"]));
      expect(readUsageEntries().at(-1)?.attempts?.map(attempt => attempt.status)).toEqual([503, 503]);
    } finally { await server.stop(true); }
  });

  test("access-denied 403 on a lone account retains the refusal", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([403, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("Antigravity");
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
    } finally { await server.stop(true); }
  });

  test.each([false, true])("paused sibling %p keeps the validated 403", async pausedSibling => {
      await seedOAuth();
      if (pausedSibling) await setAccountPaused("google-antigravity", await seedSibling(), true);
      saveConfig(antigravityConfig());
      const observed = installOAuthFetch([{ status: 403, reason: "VALIDATION_REQUIRED" }, 200]);
      const server = startServer(0);
      try {
        const response = await postResponses(server);
        expect(response.status).toBe(403);
        expect((await response.text())).toContain("Antigravity account validation required");
        expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      } finally { await server.stop(true); }
  });

  test("a cooling sibling keeps the validated 403", async () => {
    await seedOAuth();
    const siblingId = await seedSibling();
    const sibling = getAccountSet("google-antigravity")!.accounts.find(row => row.id === siblingId)!;
    rotateAntigravityAccountOnAuthRefusal(true, siblingId,
      credentialGeneration(sibling.credential), "gemini-3.8-flash");
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, reason: "VALIDATION_REQUIRED" }, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
    } finally { await server.stop(true); }
  });

  test("three validation refusals stop after one sibling", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([
      { status: 403, reason: "VALIDATION_REQUIRED" },
      { status: 403, reason: "VALIDATION_REQUIRED" }, 200,
    ]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
    } finally { await server.stop(true); }
  });

  test("401 sibling rotation followed by validation 403 does not reach a third account", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 401, { status: 403, reason: "VALIDATION_REQUIRED" }, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "refreshed-project-id", "project-b"]);
    } finally { await server.stop(true); }
  });
  test("validation 403 followed by a sibling terminal refresh failure does not reach a third account", async () => {
    await seedOAuth();
    await seedSibling();
    await seedThirdSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([{ status: 403, reason: "VALIDATION_REQUIRED" }, 401, 200], {
      tokenThrow: "invalid_grant",
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(401);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
      expect(observed.counts.refresh).toBe(1);
    } finally { await server.stop(true); }
  });
  test("same-account refresh succeeds without pool rotation", async () => {
    await seedOAuth();
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "refreshed-project-id"]);
      expect(observed.counts.refresh).toBe(1);
      const attempts = readUsageEntries().at(-1)?.attempts;
      expect(attempts?.map(attempt => ({ status: attempt.status, sendCount: attempt.sendCount })))
        .toEqual([{ status: 401, sendCount: 1 }, { status: 200, sendCount: 1 }]);
      expect(attempts?.[0]?.accountLogLabel ?? "").toMatch(OAUTH_ACCOUNT_LOG_LABEL_RE);
      expect(attempts?.[1]?.accountLogLabel).toBe(attempts?.[0]?.accountLogLabel);
      expect(attempts?.[1].recoveryKinds).toContain("oauth-401");
    } finally { await server.stop(true); }
  });

  test("same-account refresh links the new project on an unchanged wire and URL", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    installOAuthFetch([401, 200]);
    readInstallationSalt(testDir);
    const server = startServer(0);
    setCompatibilityVersionOverrideForTests("b".repeat(64));
    const detach = registerLabPassiveRouteLinker(testDir);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      await response.text();
      const ids = readUsageEntries().at(-1)?.attempts?.map(attempt => attempt.labRouteSubjectId);
      expect(ids).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), expect.stringMatching(/^[a-f0-9]{64}$/)]);
      expect(ids?.[0]).not.toBe(ids?.[1]);
    } finally {
      detach();
      resetCompatibilityVersionCacheForTests();
      await server.stop(true);
    }
  });

  test("adapter-owned OAuth replay rejected by pacing leaves one physical 401", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200]);
    const server = startServer(0);
    const withSlot = requestPacing.withProviderRequestSlot;
    const pacing = spyOn(requestPacing, "withProviderRequestSlot").mockImplementation(async (name, provider, ...rest) => {
      if (name === "google-antigravity" && provider.apiKey === "fresh-access") {
        throw new requestPacing.RequestPacingQueueOverloadError(name, "queue_full", 1);
      }
      return withSlot(name, provider, ...rest);
    });
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(429);
      await response.text();
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      const entry = readUsageEntries().at(-1);
      expect(entry?.status).toBe(429);
      expect(entry?.attempts?.map(attempt => [attempt.status, attempt.sendCount])).toEqual([[401, 1]]);
    } finally {
      pacing.mockRestore();
      await server.stop(true);
    }
  });

  test("replayed 401 sends once on the sibling with its paired project", async () => {
    await seedOAuth();
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 401, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "refreshed-project-id", "project-b"]);
      expect(observed.counts.refresh).toBe(1);
    } finally { await server.stop(true); }
  });

  test("terminal refresh failure uses the sibling while the failed row needs reauth", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { tokenErrorDescription: "revoked" });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
      expect(getAccountSet("google-antigravity")!.accounts.find(row => row.id === failedId)?.needsReauth).toBe(true);
      expect(observed.counts.refresh).toBe(1);
    } finally { await server.stop(true); }
  });

  test("a transient refresh failure does not send on a sibling", async () => {
    await seedOAuth();
    const failedId = getAccountSet("google-antigravity")!.activeAccountId;
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { tokenHttpStatus: 503 });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const body = await response.text();
      expect(response.status).toBe(401);
      expect(body).toContain(PUBLIC_OAUTH_AUTHENTICATION_ERROR);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id"]);
      expect(observed.counts.refresh).toBe(1);
      expect(getAccountSet("google-antigravity")!.accounts.find(row => row.id === failedId)?.needsReauth).not.toBe(true);
    } finally { await server.stop(true); }
  });

  test("a sibling's 401 does not trigger another account hop", async () => {
    await seedOAuth();
    await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 401, 401, 200]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(401);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "refreshed-project-id", "project-b"]);
      expect(observed.counts.refresh).toBe(1);
    } finally { await server.stop(true); }
  });

  test("a sibling paused after the first send is never used", async () => {
    await seedOAuth();
    const sibling = await seedSibling();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 401], {
      beforeFirstUnauthorized: async () => { await setAccountPaused("google-antigravity", sibling, true); },
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(401);
      expect(observed.chatAuth).toHaveLength(2);
      expect(observed.chatAuth).not.toContain("Bearer access-b");
    } finally { await server.stop(true); }
  });
  test("paused OAuth account returns a non-retryable permission error for CCA image generation", async () => {
    await seedOAuth();
    const accountId = getAccountSet("google-antigravity")!.accounts[0]!.id;
    await setAccountPaused("google-antigravity", accountId, true);
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([]);
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/images/generations", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
      });
      const body = await response.text();

      expect(response.status).toBe(403);
      expect(JSON.parse(body)).toMatchObject({ error: {
        type: "permission_error",
        message: "OAuth account is paused. Resume it in account settings and retry.",
      } });
      expect(body).toContain("OAuth account is paused");
      expect(body).not.toContain("login required");
      expect(observed.counts.refresh).toBe(0);
      expect(observed.requestPaths).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("paused OAuth account returns a non-retryable permission error without refresh or upstream dispatch", async () => {
    await seedOAuth();
    const accountId = getAccountSet("google-antigravity")!.accounts[0]!.id;
    await setAccountPaused("google-antigravity", accountId, true);
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const body = await response.text();

      expect(response.status).toBe(403);
      expect(JSON.parse(body)).toMatchObject({ error: {
        type: "permission_error",
        message: "OAuth account is paused. Resume it in account settings and retry.",
      } });
      expect(body).toContain("OAuth account is paused");
      expect(body).not.toContain("login google-antigravity");
      expect(observed.counts.refresh).toBe(0);
      expect(observed.requestPaths).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("an account paused before OAuth 401 replay returns a non-retryable permission error and does not refresh", async () => {
    await seedOAuth();
    const accountId = getAccountSet("google-antigravity")!.accounts[0]!.id;
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401], {
      beforeFirstUnauthorized: async () => {
        await setAccountPaused("google-antigravity", accountId, true);
      },
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const body = await response.text();

      expect(response.status).toBe(403);
      expect(JSON.parse(body)).toMatchObject({ error: {
        type: "permission_error",
        message: "OAuth account is paused. Resume it in account settings and retry.",
      } });
      expect(body).toContain("OAuth account is paused");
      expect(observed.counts.refresh).toBe(0);
      expect(observed.requestPaths).toEqual(["/v1internal:generateContent"]);
    } finally {
      await server.stop(true);
    }
  });

  test.each([200, 401])("native passthrough replays once and returns the second HTTP %i", async secondStatus => {
    await seedOAuth();
    saveConfig(antigravityPassthroughConfig());
    const observed = installOAuthFetch([401, secondStatus]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.requestPaths).toEqual(["/v1/responses", "/v1/responses"]);
      expect(response.status).toBe(secondStatus);
      const text = await response.text();
      if (secondStatus === 200) expect(text).toContain("ok after passthrough");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
    } finally {
      await server.stop(true);
    }
  });

  test.each([false, true])("HTTP 403 never triggers OAuth refresh (native=%s)", async native => {
    await seedOAuth();
    saveConfig(native ? antigravityPassthroughConfig() : antigravityConfig());
    const observed = installOAuthFetch([403]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.requestPaths).toEqual([native ? "/v1/responses" : "/v1internal:generateContent"]);
      expect(response.status).toBe(403);
      await response.text();
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
    } finally {
      await server.stop(true);
    }
  });

  test.each([false, true])("a custom key route does not consume Antigravity OAuth credentials (native=%s)", async native => {
    await seedOAuth();
    const config = native ? antigravityPassthroughConfig() : antigravityConfig();
    // The canonical Antigravity name is normalized to OAuth by the router. A separately
    // named key route is the supported non-OAuth boundary, not a fake canonical key mode.
    const name = "antigravity-key-test";
    const provider = config.providers["google-antigravity"]!;
    config.providers = { [name]: { ...provider, authMode: "key", apiKey: "static-key-sentinel" } };
    config.defaultProvider = name;
    saveConfig(config);
    const observed = installOAuthFetch([401]);
    const server = startServer(0);
    try {
      const response = await postResponses(server, false, name);
      expect(observed.requestPaths).toEqual([native ? "/v1/responses" : "/v1internal:generateContent"]);
      expect(response.status).toBe(401);
      await response.text();
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual(["Bearer static-key-sentinel"]);
    } finally {
      await server.stop(true);
    }
  });

  test("retains the same account's stored project when refresh discovery has no project", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { refreshedProjectId: null });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok after google refresh");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "initial-project-id"]);
      const snapshot = await getValidAccessTokenSnapshot("google-antigravity");
      expect(snapshot.projectId).toBe("initial-project-id");
      expect(snapshot.accessToken).toBe("fresh-access");
    } finally {
      await server.stop(true);
    }
  });

  test.each([false, true])("401 recovery follows the newly selected account and its project (newer A generation=%s)", async newerGeneration => {
    await seedOAuth();
    const accountA = getAccountSet("google-antigravity")!.activeAccountId;
    const config = antigravityConfig();
    config.oauthAccountFailover = { enabled: false };
    config.providers["google-antigravity"]!.oauthAccountFailover = { enabled: false };
    saveConfig(config);
    const observed = installOAuthFetch([401, 200], {
      refreshedProjectId: "refreshed-project-a",
      beforeFirstUnauthorized: async () => {
        // Deterministic race point: the original A request was built and observed, but
        // its HTTP 401 has not reached the recovery loop. No timing sleeps are needed.
        if (newerGeneration) {
          await saveCredential("google-antigravity", {
            access: "newer-access-a", refresh: "newer-refresh-a", expires: Date.now() + 3_600_000,
            accountId: "antigravity-test-account", projectId: "newer-project-a", source: "oauth",
          });
        }
        await saveCredential("google-antigravity", {
          access: "access-b", refresh: "refresh-b", expires: Date.now() + 3_600_000,
          accountId: "account-b", projectId: "project-b", source: "oauth",
        });
      },
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok after google refresh");
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer access-b"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "project-b"]);
      const accounts = getAccountSet("google-antigravity")!;
      expect(accounts.activeAccountId).not.toBe(accountA);
      expect(accounts.accounts.find(account => account.id === accounts.activeAccountId)?.credential).toMatchObject({
        access: "access-b", projectId: "project-b",
      });
      expect(accounts.accounts.find(account => account.id === accountA)?.credential).toMatchObject({
        access: newerGeneration ? "newer-access-a" : "rejected-access",
        projectId: newerGeneration ? "newer-project-a" : "initial-project-id",
      });
    } finally {
      await server.stop(true);
    }
  });

  test("forceRefreshOAuthAccessSnapshot supports google-antigravity", async () => {
    await seedOAuth();
    installOAuthFetch([], { refreshedProjectId: "rediscovered-project-xyz" });

    const snapshot = await getValidAccessTokenSnapshot("google-antigravity");
    expect(snapshot.provider).toBe("google-antigravity");
    expect(snapshot.accessToken).toBe("rejected-access");

    const refreshed = await forceRefreshOAuthAccessSnapshot(snapshot);
    expect(refreshed.provider).toBe("google-antigravity");
    expect(refreshed.accessToken).toBe("fresh-access");
    expect(refreshed.projectId).toBe("rediscovered-project-xyz");
  });

  test("initial OAuth refresh projects raw provider failures before responding", async () => {
    await seedOAuth(0);
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([], {
      tokenErrorDescription: `EACCES writing ${WINDOWS_PATH_CANARY}, ${UNC_PATH_CANARY}, or ${POSIX_PATH_CANARY}`,
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const json = await response.json() as { error?: { code?: string; message?: string; type?: string } };
      const message = json.error?.message ?? "";
      expect(response.status).toBe(401);
      expect(json.error?.type).toBe("authentication_error");
      expect(message).toBe("Not logged in to google-antigravity. Run: ocx login google-antigravity");
      expect(message).not.toContain(WINDOWS_PATH_CANARY);
      expect(message).not.toContain(UNC_PATH_CANARY);
      expect(message).not.toContain(POSIX_PATH_CANARY);
      expect(message).not.toContain("auth.json");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("OAuth 401 replay projects raw refresh failures before responding", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401], {
      tokenErrorDescription: `EACCES writing ${WINDOWS_PATH_CANARY}, ${UNC_PATH_CANARY}, or ${POSIX_PATH_CANARY}`,
    });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      const json = await response.json() as { error?: { code?: string; message?: string; type?: string } };
      const message = json.error?.message ?? "";
      expect(response.status).toBe(401);
      expect(json.error?.type).toBe("authentication_error");
      expect(message).toBe("Not logged in to google-antigravity. Run: ocx login google-antigravity");
      expect(message).not.toContain(WINDOWS_PATH_CANARY);
      expect(message).not.toContain(UNC_PATH_CANARY);
      expect(message).not.toContain(POSIX_PATH_CANARY);
      expect(message).not.toContain("auth.json");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access"]);
    } finally {
      await server.stop(true);
    }
  });

  test("401 then 200 on /v1/responses performs one refresh and one replay with refreshed token and project", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { refreshedProjectId: "new-project-456" });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(200);
      const json = await response.json() as { output?: { type: string; content?: { text?: string }[] }[] };
      expect(json.output?.find(item => item.type === "message")?.content?.[0]?.text).toBe("ok after google refresh");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "new-project-456"]);
    } finally {
      await server.stop(true);
    }
  });

  test("401 then 200 on /v1/chat/completions performs one refresh and one replay seamlessly", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { refreshedProjectId: "chat-project-789" });
    const server = startServer(0);
    try {
      const response = await postChat(server);
      expect(response.status).toBe(200);
      const json = await response.json() as { choices?: { message?: { content?: string } }[] };
      expect(json.choices?.[0]?.message?.content).toBe("ok after google refresh");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "chat-project-789"]);
    } finally {
      await server.stop(true);
    }
  });

  test("401 then 401 replays once and propagates the second error cleanly", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 401]);
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(response.status).toBe(401);
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
    } finally {
      await server.stop(true);
    }
  });

  test("concurrent 401 responses join one IdP refresh", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    let refreshCalls = 0;
    let signalRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>(resolve => { signalRefreshStarted = resolve; });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    let releaseRejectedRequests!: () => void;
    const rejectedRequestsReady = new Promise<void>(resolve => { releaseRejectedRequests = resolve; });
    const attemptsByBearer = new Map<string, number>();

    globalThis.fetch = (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const parsedUrl = new URL(url);
      if (url === GOOGLE_TOKEN_ENDPOINT) {
        refreshCalls += 1;
        signalRefreshStarted();
        await refreshGate;
        return new Response(JSON.stringify({
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
          expires_in: 3600,
        }), { headers: { "content-type": "application/json" } });
      }
      if (url === `${PROD_API_BASE}/v1internal:loadCodeAssist`) {
        return new Response(JSON.stringify({
          cloudaicompanionProject: "concurrent-project-id",
        }), { headers: { "content-type": "application/json" } });
      }
      if (parsedUrl.origin === DAILY_API_BASE
        && ["/v1internal:streamGenerateContent", "/v1internal:generateContent"].includes(parsedUrl.pathname)) {
        const bearer = new Headers(init?.headers).get("authorization") ?? "";
        attemptsByBearer.set(bearer, (attemptsByBearer.get(bearer) ?? 0) + 1);
        if (bearer === "Bearer rejected-access") {
          if (attemptsByBearer.get(bearer) === 2) releaseRejectedRequests();
          await rejectedRequestsReady;
          return new Response(JSON.stringify({
            error: {
              code: 401,
              message: "Request had invalid authentication credentials.",
              status: "UNAUTHENTICATED",
            },
          }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("alt=sse")) {
          return new Response(sseSuccessBody("concurrent ok"), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(JSON.stringify(jsonSuccessBody("concurrent ok")), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const hostname = parsedUrl.hostname;
      if (hostname === "127.0.0.1" || hostname === "localhost") return originalFetch(input, init);
      throw new Error("Unexpected external request in concurrent Antigravity replay fixture");
    }) as typeof fetch;
    preserveOAuthBootstrapFetch(globalThis.fetch);

    const server = startServer(0);
    try {
      const first = postResponses(server);
      const second = postResponses(server);
      await refreshStarted;
      releaseRefresh();
      const [a, b] = await Promise.all([first, second]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(refreshCalls).toBe(1);
      expect(attemptsByBearer.get("Bearer rejected-access")).toBe(2);
      expect(attemptsByBearer.get("Bearer fresh-access")).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  test("project-less account is refused before dispatch in native Responses passthrough", async () => {
    await seedOAuth(undefined, null);
    saveConfig(antigravityPassthroughConfig());
    const observed = installOAuthFetch([401], { refreshedProjectId: null });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.requestPaths).toEqual([]);
      const json = await response.json() as { error?: { code?: string; message?: string; type?: string } };
      expect(response.status).toBe(401);
      expect(json.error?.type).toBe("authentication_error");
      expect(json.error?.message).toBe(PUBLIC_OAUTH_AUTHENTICATION_ERROR);
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("project-less account is refused before dispatch in generic adapter", async () => {
    await seedOAuth(undefined, null);
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401], { refreshedProjectId: null });
    const server = startServer(0);
    try {
      const response = await postResponses(server);
      expect(observed.requestPaths).toEqual([]);
      const json = await response.json() as { error?: { code?: string; message?: string; type?: string } };
      expect(response.status).toBe(401);
      expect(json.error?.type).toBe("authentication_error");
      expect(json.error?.message).toBe(PUBLIC_OAUTH_AUTHENTICATION_ERROR);
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("project-less account is refused before dispatch in chat completions", async () => {
    await seedOAuth(undefined, null);
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401], { refreshedProjectId: null });
    const server = startServer(0);
    try {
      const response = await postChat(server);
      const json = await response.json() as { error?: { message?: string; type?: string } };
      expect(response.status).toBe(401);
      expect(json.error?.type).toBe("authentication_error");
      expect(json.error?.message).toBe(PUBLIC_OAUTH_AUTHENTICATION_ERROR);
      expect(observed.counts.refresh).toBe(0);
      expect(observed.chatAuth).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("401 then 200 on /v1/responses with stream: true performs one refresh and one replay with refreshed token and project", async () => {
    await seedOAuth();
    saveConfig(antigravityConfig());
    const observed = installOAuthFetch([401, 200], { refreshedProjectId: "stream-project-999" });
    const server = startServer(0);
    try {
      const response = await postResponses(server, true);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let streamText = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        streamText += decoder.decode(chunk.value, { stream: true });
      }
      expect(streamText).toContain("ok after google refresh");
      expect(observed.counts.refresh).toBe(1);
      expect(observed.chatAuth).toEqual(["Bearer rejected-access", "Bearer fresh-access"]);
      expect(observed.chatProjects).toEqual(["initial-project-id", "stream-project-999"]);
    } finally {
      await server.stop(true);
    }
  });
});

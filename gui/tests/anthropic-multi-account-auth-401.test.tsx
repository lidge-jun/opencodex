/** @jsxImportSource react */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import {
  configureApiTargets,
  hasApiSession,
  installApiAuthFetch,
  installApiSessionFromHtml,
  resetApiAuthFetchForTests,
  SESSION_UNAVAILABLE_EVENT,
  usageSessionSnapshot,
} from "../src/api";
import { LanguageProvider } from "../src/i18n/provider";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import type { OAuthAccountRow, ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const GLOBALS = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof GLOBALS)[number], PropertyDescriptor | undefined>;
let win: Window;
let root: Root | undefined;
let host: HTMLElement;

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previousGlobals;
  win = new Window({ url: "https://ocx.example.test/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    fetch: { configurable: true, value: win.fetch.bind(win) },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true, writable: true },
  });
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
  resetApiAuthFetchForTests();
});

afterEach(async () => {
  try {
    if (root) await act(async () => { root!.unmount(); });
  } finally {
    root = undefined;
    resetApiAuthFetchForTests();
    win.close();
    for (const key of GLOBALS) {
      const descriptor = previousGlobals[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

function declareManagementAuthRequired(): void {
  const meta = win.document.createElement("meta");
  meta.setAttribute("name", "opencodex-management-auth-required");
  meta.setAttribute("content", "1");
  win.document.head.appendChild(meta);
}

function installMockAuthFetch(handler: typeof fetch): void {
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: handler });
  Object.defineProperty(win, "fetch", { configurable: true, value: handler });
  installApiAuthFetch();
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: win.fetch });
}

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => win.setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

function grantSnapshot(accountId: string, resets = 1) {
  return {
    provider: "anthropic",
    accountId,
    eligible: true,
    ineligibleReason: null,
    atLimit: false,
    grants: [{
      id: "fixture-grant",
      label: "Launch reset",
      resetsTotal: resets,
      resetsLeft: resets,
      startsAt: "2026-09-22T16:00:00+00:00",
      endsAt: "2099-10-22T16:00:00+00:00",
      clears: ["five_hour", "seven_day"],
      paused: false,
      usableNow: true,
      useRequiresLimit: false,
      percentUsed: { five_hour: 3, seven_day: 14 },
    }],
    nextGrantId: "fixture-grant",
    pendingOperation: null,
    journalAvailable: true,
  };
}

const ANTHROPIC_ITEM = {
  name: "anthropic",
  adapter: "anthropic",
  baseUrl: "https://api.anthropic.com",
  authMode: "oauth",
} as unknown as WorkspaceItem;

const XAI_ITEM = {
  name: "xai",
  adapter: "openai-chat",
  baseUrl: "https://api.x.ai/v1",
  authMode: "oauth",
} as unknown as WorkspaceItem;

test("multi-account Anthropic reset-grant 401 auth_failed does not wipe dashboard auth or re-prompt login when selecting an account (#9533)", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  let sessionUnavailableCount = 0;
  win.addEventListener(SESSION_UNAVAILABLE_EVENT, () => { sessionUnavailableCount += 1; });

  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    const verdict = await verify("valid-admin-token");
    expect(verdict).toBe("accepted");
    return "valid-admin-token";
  });

  const seenGrantReads: string[] = [];
  const activeSwitchCalls: Array<{ accountId: string; hadToken: boolean }> = [];
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (token !== "valid-admin-token") {
      return Response.json({ error: "opencodex admin token required" }, { status: 401 });
    }
    if (url.pathname === "/api/combos") return Response.json({ combos: [] });
    if (url.pathname === "/api/config") return Response.json({ providers: {} });
    if (url.pathname === "/api/pool/settings") {
      return Response.json({ provider: "anthropic", kind: "anthropic", enabled: true, autoSwitchThreshold: 80, nativeMessages: true });
    }
    if (url.pathname === "/api/anthropic/reset-grants") {
      const accountId = url.searchParams.get("accountId") ?? "";
      seenGrantReads.push(accountId);
      if (accountId === "acct-3") {
        return Response.json(
          { error: { code: "auth_failed", message: "Sign in to this Anthropic account again.", provider: "anthropic" } },
          { status: 401 },
        );
      }
      return Response.json(grantSnapshot(accountId, 1));
    }
    if (url.pathname === "/api/oauth/accounts/active" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { accountId: string };
      activeSwitchCalls.push({ accountId: body.accountId, hadToken: token === "valid-admin-token" });
      return Response.json({ ok: true, provider: "anthropic", activeAccountId: body.accountId });
    }
    throw new Error(`unexpected request ${init?.method ?? "GET"} ${url.pathname}`);
  }) as typeof fetch);

  // Initial dashboard login once (e.g., on remote/k3s deployment).
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);

  const accounts: OAuthAccountRow[] = [
    { id: "acct-1", email: "one@example.test", accountLabel: "one@example.test", active: true, paused: false },
    { id: "acct-2", email: "two@example.test", accountLabel: "two@example.test", active: false, paused: false },
    { id: "acct-3", email: "three@example.test", accountLabel: "three@example.test", active: false, paused: false },
  ];
  const loginCalls: unknown[][] = [];
  const switchedIds: string[] = [];
  const handlers: ProviderAuthHandlers = {
    onLogin: (...args) => { loginCalls.push(["login", ...args]); },
    onLogout: () => {},
    onReauth: (...args) => { loginCalls.push(["reauth", ...args]); },
    onSwitchAccount: async (provider, account) => {
      switchedIds.push(account.id);
      const res = await fetch("/api/oauth/accounts/active", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, accountId: account.id }),
      });
      expect(res.status).toBe(200);
    },
    onPauseAccount: () => {},
    onRemoveAccount: () => {},
    onEditAlias: () => {},
    onAddApiKey: async () => true,
    onSwitchApiKey: () => {},
    onRemoveApiKey: () => {},
  };

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel
          item={ANTHROPIC_ITEM}
          apiBase=""
          oauth={{ loggedIn: true }}
          accounts={accounts}
          authHandlers={handlers}
        />
      </LanguageProvider>,
    );
  });
  await tick();
  await tick();

  // Clicking the second registered Anthropic account must switch cleanly without prompting for login again.
  const accountButtons = [...host.querySelectorAll<HTMLButtonElement>(".aqt-account-main")];
  expect(accountButtons).toHaveLength(3);
  await act(async () => { accountButtons[1]!.click(); });
  await tick();
  await tick();

  expect(switchedIds).toEqual(["acct-2"]);
  expect(activeSwitchCalls).toEqual([{ accountId: "acct-2", hadToken: true }]);
  expect(loginCalls).toEqual([]);
  // Still only the initial dashboard sign-in; acct-3's upstream 401 never wiped the session or re-prompted.
  expect(promptCount).toBe(1);
  expect(sessionUnavailableCount).toBe(0);
  expect(usageSessionSnapshot().blocked).toBe(false);
  // Each account's reset-grants read happened once (no retry loop on acct-3).
  expect(seenGrantReads.toSorted()).toEqual(["acct-1", "acct-2", "acct-3"]);
  // acct-1 & acct-2 render grant counts; acct-3 renders its error badge without breaking the others.
  const badges = [...host.querySelectorAll("[data-anthropic-grant-badge]")].map(el => el.getAttribute("data-anthropic-grant-badge"));
  expect(badges).toEqual(["1", "1", "error"]);
  // Subsequent management requests still carry the preserved admin token without re-prompting.
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
});

test("ProviderAuthPanel skips reset-grant and coupon reads and badges for paused Anthropic and xAI accounts", async () => {
  const requestedUrls: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://ocx.example.test/");
      requestedUrls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/pool/settings") {
        return Response.json({ provider: "anthropic", kind: "anthropic", enabled: true, autoSwitchThreshold: 80, nativeMessages: true });
      }
      if (url.pathname === "/api/anthropic/reset-grants") {
        return Response.json(grantSnapshot(url.searchParams.get("accountId") ?? "", 1));
      }
      if (url.pathname === "/api/grok/reset-coupons") {
        return Response.json({ accountId: url.searchParams.get("accountId") ?? "", tokens: [], remaining: 0 });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch,
  });

  const noopHandlers: ProviderAuthHandlers = {
    onLogin: () => {},
    onLogout: () => {},
    onReauth: () => {},
    onSwitchAccount: () => {},
    onPauseAccount: () => {},
    onRemoveAccount: () => {},
    onEditAlias: () => {},
    onAddApiKey: async () => true,
    onSwitchApiKey: () => {},
    onRemoveApiKey: () => {},
  };

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel
          item={ANTHROPIC_ITEM}
          apiBase=""
          oauth={{ loggedIn: true }}
          accounts={[
            { id: "acct-healthy", accountLabel: "healthy@example.test", active: true, paused: false },
            { id: "acct-paused", accountLabel: "paused@example.test", active: false, paused: true },
          ]}
          authHandlers={noopHandlers}
        />
      </LanguageProvider>,
    );
  });
  await tick();
  await tick();

  const anthropicReads = requestedUrls.filter(url => url.startsWith("/api/anthropic/reset-grants"));
  expect(anthropicReads).toEqual(["/api/anthropic/reset-grants?accountId=acct-healthy"]);
  expect(host.querySelectorAll("[data-anthropic-grant-badge]")).toHaveLength(1);

  requestedUrls.length = 0;
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <ProviderAuthPanel
          item={XAI_ITEM}
          apiBase=""
          oauth={{ loggedIn: true }}
          accounts={[
            { id: "xai-healthy", accountLabel: "x1@example.test", active: true, paused: false },
            { id: "xai-paused", accountLabel: "x2@example.test", active: false, paused: true },
          ]}
          authHandlers={noopHandlers}
        />
      </LanguageProvider>,
    );
  });
  await tick();
  await tick();

  const grokReads = requestedUrls.filter(url => url.startsWith("/api/grok/reset-coupons"));
  expect(grokReads).toEqual(["/api/grok/reset-coupons?accountId=xai-healthy"]);
  expect(host.querySelectorAll("[data-grok-coupon-badge]")).toHaveLength(1);
});

test("provider-account auth_failed 401 preserves management auth across reads, consumes, and post-recovery retries, while real management 401s still prompt", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  let sessionUnavailableCount = 0;
  win.addEventListener(SESSION_UNAVAILABLE_EVENT, () => { sessionUnavailableCount += 1; });
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("admin-token")).toBe("accepted");
    return "admin-token";
  });

  const hits: Record<string, number> = {};
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    hits[url.pathname] = (hits[url.pathname] ?? 0) + 1;
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (token !== "admin-token") {
      return Response.json({ error: "opencodex admin token required" }, { status: 401 });
    }
    if (url.pathname === "/api/combos" || url.pathname === "/api/config") return Response.json({ ok: true });
    if (
      url.pathname === "/api/anthropic/reset-grants"
      || url.pathname === "/api/anthropic/reset-grants/consume"
      || url.pathname === "/api/grok/reset-coupons"
      || url.pathname === "/api/grok/reset-coupons/consume"
    ) {
      return Response.json({ error: { code: "auth_failed", message: "provider account auth failed" } }, { status: 401 });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  // 1. Real management 401 on /api/anthropic/reset-grants MUST prompt for admin token,
  //    then retry, and when the retry returns provider-account 401 auth_failed,
  //    the newly entered admin token MUST NOT be cleared!
  const firstGrant = await fetch("/api/anthropic/reset-grants?accountId=acct-1");
  expect(firstGrant.status).toBe(401);
  expect(await firstGrant.json()).toEqual({ error: { code: "auth_failed", message: "provider account auth failed" } });
  expect(promptCount).toBe(1);
  expect(hits["/api/anthropic/reset-grants"]).toBe(2);
  expect(sessionUnavailableCount).toBe(0);
  expect(usageSessionSnapshot().blocked).toBe(false);

  // 2. Subsequent provider-account 401 auth_failed responses on all 4 paths do not prompt or retry.
  for (const [path, method] of [
    ["/api/anthropic/reset-grants?accountId=acct-2", "GET"],
    ["/api/anthropic/reset-grants/consume", "POST"],
    ["/api/grok/reset-coupons?accountId=xai-1", "GET"],
    ["/api/grok/reset-coupons/consume", "POST"],
  ] as const) {
    const pathname = path.split("?")[0]!;
    const before = hits[pathname] ?? 0;
    const response = await fetch(path, method === "POST" ? { method: "POST", body: "{}" } : undefined);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "auth_failed", message: "provider account auth failed" } });
    expect(hits[pathname]).toBe(before + 1);
  }
  expect(promptCount).toBe(1);
  expect(sessionUnavailableCount).toBe(0);

  // 3. The management token is still intact for ordinary management calls.
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
});

test("fail-closed allowlist and concurrent-refresh retry guard on provider-account 401s", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("fresh-admin-token")).toBe("accepted");
    return "fresh-admin-token";
  });

  let releaseStaleGrant: (() => void) | undefined;
  let grantCalls = 0;
  let config401Once = true;
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/combos" && token === "fresh-admin-token") return Response.json({ ok: true });
    if (url.pathname === "/api/anthropic/reset-grants") {
      grantCalls += 1;
      if (grantCalls === 1) {
        // Simulates a request started before a sibling refreshed the management token.
        await new Promise<void>(resolve => { releaseStaleGrant = resolve; });
        return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      }
      if (token !== "fresh-admin-token") {
        return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      }
      return Response.json(
        { error: { code: "auth_failed", message: "Sign in to this Anthropic account again.", provider: "anthropic2" } },
        { status: 401 },
      );
    }
    if (url.pathname === "/api/config") {
      if (config401Once) {
        config401Once = false;
        // Unrelated path returning the same JSON shape must STILL trigger management 401 recovery.
        return Response.json({ error: { code: "auth_failed" } }, { status: 401 });
      }
      if (token !== "fresh-admin-token") {
        return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      }
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  // Start the reset-grants read with no token, then let /api/config trigger the prompt & refresh the token.
  const grantPromise = fetch("/api/anthropic/reset-grants?provider=anthropic2&accountId=acct-1");
  for (let i = 0; i < 10 && !releaseStaleGrant; i += 1) await Promise.resolve();
  expect(releaseStaleGrant).toBeDefined();

  // Unrelated /api/config returning 401 { error: { code: "auth_failed" } } MUST still prompt and recover.
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);

  // Now release the stale reset-grants 401: api.ts retries with the refreshed token, gets
  // provider-account 401 auth_failed, and MUST NOT clear the freshly-refreshed token.
  releaseStaleGrant!();
  const grantRes = await grantPromise;
  expect(grantRes.status).toBe(401);
  expect(grantCalls).toBe(2);
  expect(promptCount).toBe(1);

  // Verify the refreshed token survived untouched.
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
});

function stalled401Response(onClone?: () => void): Response {
  const response = new Response(null, { status: 401 });
  Object.defineProperty(response, "clone", {
    configurable: true,
    value: () => {
      onClone?.();
      return {
        status: 401,
        body: { cancel: () => Promise.resolve() },
        json: () => new Promise<never>(() => {}),
      } as unknown as Response;
    },
  });
  return response;
}

function deferred401Response(onClone?: () => void): { response: Response; resolveJson: (value: unknown) => void } {
  let resolveJson!: (value: unknown) => void;
  const jsonPromise = new Promise<unknown>(resolve => { resolveJson = resolve; });
  const response = new Response(null, { status: 401 });
  Object.defineProperty(response, "clone", {
    configurable: true,
    value: () => {
      onClone?.();
      return {
        status: 401,
        body: { cancel: () => Promise.resolve() },
        json: () => jsonPromise,
      } as unknown as Response;
    },
  });
  return { response, resolveJson };
}

test("callerSignal abort during provider-account 401 body inspection never wipes session, hangs, or blocks Usage", async () => {
  // 1. Initial 401 with stalled body aborted mid-read preserves live session and Usage.
  declareManagementAuthRequired();
  let promptCount = 0;
  let sessionUnavailableCount = 0;
  win.addEventListener(SESSION_UNAVAILABLE_EVENT, () => { sessionUnavailableCount += 1; });
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("admin-token")).toBe("accepted");
    return "admin-token";
  });

  let initialCloneStarted = false;
  let lastConfigToken: string | null = null;
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (token !== "admin-token") return Response.json({ error: "opencodex admin token required" }, { status: 401 });
    if (url.pathname === "/api/combos") return Response.json({ ok: true });
    if (url.pathname === "/api/config") {
      lastConfigToken = token;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/anthropic/reset-grants") {
      return stalled401Response(() => { initialCloneStarted = true; });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
  expect(lastConfigToken).toBe("admin-token");

  const initialController = new AbortController();
  const initialPromise = fetch("/api/anthropic/reset-grants?accountId=acct-1", { signal: initialController.signal });
  for (let i = 0; i < 10 && !initialCloneStarted; i += 1) await Promise.resolve();
  expect(initialCloneStarted).toBe(true);
  initialController.abort();
  const initialRes = await initialPromise;
  expect(initialRes.status).toBe(401);
  expect(usageSessionSnapshot().blocked).toBe(false);
  expect(sessionUnavailableCount).toBe(0);
  lastConfigToken = null;
  expect((await fetch("/api/config")).status).toBe(200);
  expect(lastConfigToken).toBe("admin-token");
  expect(promptCount).toBe(1);

  // 2. Concurrent-refresh retry with stalled 401 body aborted mid-read preserves refreshed session.
  let concurrentPrompts = 0;
  resetApiAuthFetchForTests(async (verify) => {
    concurrentPrompts += 1;
    expect(await verify("refreshed-token")).toBe("accepted");
    return "refreshed-token";
  });
  let releaseStale: (() => void) | undefined;
  let retryCloneStarted = false;
  let grantCalls = 0;
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/combos" && token === "refreshed-token") return Response.json({ ok: true });
    if (url.pathname === "/api/config") {
      if (token !== "refreshed-token") return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/anthropic/reset-grants") {
      grantCalls += 1;
      if (grantCalls === 1) {
        await new Promise<void>(resolve => { releaseStale = resolve; });
        return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      }
      return stalled401Response(() => { retryCloneStarted = true; });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  const concurrentController = new AbortController();
  const stalePromise = fetch("/api/anthropic/reset-grants?accountId=acct-1", { signal: concurrentController.signal });
  for (let i = 0; i < 10 && !releaseStale; i += 1) await Promise.resolve();
  expect((await fetch("/api/config")).status).toBe(200);
  expect(concurrentPrompts).toBe(1);

  releaseStale!();
  for (let i = 0; i < 20 && !retryCloneStarted; i += 1) await Promise.resolve();
  expect(retryCloneStarted).toBe(true);
  concurrentController.abort();
  const staleRes = await stalePromise;
  expect(staleRes.status).toBe(401);
  expect((await fetch("/api/config")).status).toBe(200);
  expect(concurrentPrompts).toBe(1);

  // 3. Post-recovery retry with stalled 401 body aborted mid-read preserves recovered session and emits no unavailable event.
  let recoveryPrompts = 0;
  let recoveryUnavailable = 0;
  const onUnavailable = () => { recoveryUnavailable += 1; };
  win.addEventListener(SESSION_UNAVAILABLE_EVENT, onUnavailable);
  try {
    resetApiAuthFetchForTests(async (verify) => {
      recoveryPrompts += 1;
      expect(await verify("recovered-token")).toBe("accepted");
      return "recovered-token";
    });
    let postRecoveryCloneStarted = false;
    let postRecoveryCalls = 0;
    installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
      const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
      if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
      if (url.pathname === "/api/combos" && token === "recovered-token") return Response.json({ ok: true });
      if (url.pathname === "/api/config") {
        if (token !== "recovered-token") return Response.json({ error: "opencodex admin token required" }, { status: 401 });
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/anthropic/reset-grants") {
        postRecoveryCalls += 1;
        if (postRecoveryCalls === 1) return Response.json({ error: "opencodex admin token required" }, { status: 401 });
        return stalled401Response(() => { postRecoveryCloneStarted = true; });
      }
      throw new Error(`unexpected ${url.pathname}`);
    }) as typeof fetch);

    const postController = new AbortController();
    const postPromise = fetch("/api/anthropic/reset-grants?accountId=acct-1", { signal: postController.signal });
    for (let i = 0; i < 30 && !postRecoveryCloneStarted; i += 1) await Promise.resolve();
    expect(postRecoveryCloneStarted).toBe(true);
    postController.abort();
    const postRes = await postPromise;
    expect(postRes.status).toBe(401);
    expect(recoveryPrompts).toBe(1);
    expect(recoveryUnavailable).toBe(0);
    expect((await fetch("/api/config")).status).toBe(200);
    expect(recoveryPrompts).toBe(1);
  } finally {
    win.removeEventListener(SESSION_UNAVAILABLE_EVENT, onUnavailable);
  }
});

test("revision drift during concurrent-refresh 401 body inspection never clears a newer session or retries again", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("first-token")).toBe("accepted");
    return "first-token";
  });

  let releaseStale: (() => void) | undefined;
  let retryCloneStarted = false;
  const deferredRetry = deferred401Response(() => { retryCloneStarted = true; });
  let grantCalls = 0;
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/combos" && token === "first-token") return Response.json({ ok: true });
    if (url.pathname === "/api/config") {
      if (token === "first-token" || token === "ocx_session_newer") return Response.json({ ok: true });
      return Response.json({ error: "opencodex admin token required" }, { status: 401 });
    }
    if (url.pathname === "/api/anthropic/reset-grants/consume") {
      grantCalls += 1;
      if (grantCalls === 1) {
        await new Promise<void>(resolve => { releaseStale = resolve; });
        return Response.json({ error: "opencodex admin token required" }, { status: 401 });
      }
      if (grantCalls === 2) return deferredRetry.response;
      throw new Error("stale concurrent-refresh retry must not dispatch a third request after revision drift");
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  const stalePromise = fetch("/api/anthropic/reset-grants/consume", { method: "POST", body: "{}" });
  for (let i = 0; i < 10 && !releaseStale; i += 1) await Promise.resolve();
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);

  releaseStale!();
  for (let i = 0; i < 20 && !retryCloneStarted; i += 1) await Promise.resolve();
  expect(retryCloneStarted).toBe(true);

  // Install a newer session while the stale concurrent-refresh 401 body is still being read.
  const installed = installApiSessionFromHtml(
    "shared",
    `<meta name="opencodex-session-token" content="ocx_session_newer">
     <meta name="opencodex-session-csrf" content="csrf_newer">
     <meta name="opencodex-session-origin" content="https://ocx.example.test">
     <meta name="opencodex-session-server-origin" content="https://ocx.example.test">`,
  );
  expect(installed).toBe(true);

  // Now finish the stale 401 body as a real management 401. Because revision drifted,
  // it must neither clear the newer session nor dispatch a third POST .../consume.
  deferredRetry.resolveJson({ error: "opencodex admin token required" });
  const staleRes = await stalePromise;
  expect(staleRes.status).toBe(401);
  expect(grantCalls).toBe(2);
  expect(promptCount).toBe(1);
  expect(hasApiSession("shared")).toBe(true);
  expect((await fetch("/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
});

test("non-JSON 401 and throwing response.clone() fail closed into management auth recovery", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("admin-token")).toBe("accepted");
    return "admin-token";
  });

  // 1. Plain-text/HTML gateway 401 fails closed and triggers management recovery.
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/combos" && token === "admin-token") return Response.json({ ok: true });
    if (url.pathname === "/api/anthropic/reset-grants") {
      if (token !== "admin-token") return new Response("<html>401 Unauthorized</html>", { status: 401, headers: { "Content-Type": "text/html" } });
      return Response.json({ ok: true, grants: [] });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  const htmlRes = await fetch("/api/anthropic/reset-grants?accountId=acct-1");
  expect(htmlRes.status).toBe(200);
  expect(promptCount).toBe(1);

  // 2. Synchronous throw from response.clone() fails closed without rejecting fetch.
  let cloneThrowPrompts = 0;
  resetApiAuthFetchForTests(async (verify) => {
    cloneThrowPrompts += 1;
    expect(await verify("admin-token-2")).toBe("accepted");
    return "admin-token-2";
  });
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/" || url.pathname === "/opencodex-session") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/combos" && token === "admin-token-2") return Response.json({ ok: true });
    if (url.pathname === "/api/anthropic/reset-grants") {
      if (token !== "admin-token-2") {
        const broken = new Response("locked", { status: 401 });
        Object.defineProperty(broken, "clone", {
          configurable: true,
          value: () => { throw new TypeError("Response body is disturbed or locked"); },
        });
        return broken;
      }
      return Response.json({ ok: true, grants: [] });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  const recovered = await fetch("/api/anthropic/reset-grants?accountId=acct-2");
  expect(recovered.status).toBe(200);
  expect(cloneThrowPrompts).toBe(1);
});

test("relay target resolves /api/machine/hub-relay/api/anthropic/reset-grants and separates relay string 401 from hub auth_failed 401", async () => {
  declareManagementAuthRequired();
  let promptCount = 0;
  resetApiAuthFetchForTests(async (verify) => {
    promptCount += 1;
    expect(await verify("hub-admin-token")).toBe("accepted");
    return "hub-admin-token";
  });

  configureApiTargets({
    connected: true,
    usageTopology: "hub",
    machine: {
      id: "machine",
      baseUrl: "",
      serverOrigin: "https://ocx.example.test",
      bootstrapPath: "/",
      transport: "same-origin",
    },
    shared: {
      id: "shared",
      baseUrl: "/api/machine/hub-relay",
      serverOrigin: "https://hub.example.test",
      bootstrapPath: "/api/machine/hub-relay/",
      transport: "relay",
    },
  });

  let relayGrantCalls = 0;
  installMockAuthFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://ocx.example.test/");
    const token = new Headers(init?.headers).get("X-OpenCodex-API-Key");
    if (url.pathname === "/api/machine/hub-relay/") return new Response("forbidden", { status: 403 });
    if (url.pathname === "/api/machine/hub-relay/api/combos" && token === "hub-admin-token") return Response.json({ ok: true });
    if (url.pathname === "/api/machine/hub-relay/api/config") {
      if (token !== "hub-admin-token") return Response.json({ error: "hub admin token required" }, { status: 401 });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/machine/hub-relay/api/anthropic/reset-grants") {
      relayGrantCalls += 1;
      if (token !== "hub-admin-token") {
        return Response.json({ error: "hub admin token required" }, { status: 401 });
      }
      return Response.json(
        { error: { code: "auth_failed", message: "Sign in to this Anthropic account again." } },
        { status: 401 },
      );
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch);

  // First call has no hub token -> relay string 401 triggers admin-token prompt, then retries
  // and receives hub provider-account 401 auth_failed -> preserves hub token.
  const first = await fetch("/api/machine/hub-relay/api/anthropic/reset-grants?accountId=acct-1");
  expect(first.status).toBe(401);
  expect(await first.json()).toEqual({ error: { code: "auth_failed", message: "Sign in to this Anthropic account again." } });
  expect(promptCount).toBe(1);
  expect(relayGrantCalls).toBe(2);

  // Second call on relay path with provider-account 401 auth_failed does not re-prompt or retry.
  const second = await fetch("/api/machine/hub-relay/api/anthropic/reset-grants?accountId=acct-2");
  expect(second.status).toBe(401);
  expect(relayGrantCalls).toBe(3);
  expect(promptCount).toBe(1);
  expect((await fetch("/api/machine/hub-relay/api/config")).status).toBe(200);
  expect(promptCount).toBe(1);
});

/**
 * Real page-level behavioral guard for the OAuth ToS warning gate in `Providers.tsx`.
 *
 * Mounts `<Providers />` directly and drives every OAuth entry point (plain login,
 * add account, reauthentication, and an unflagged provider) against the real modal
 * and fetch transport — proving with zero source-text reads that high-risk paths
 * never POST `/api/oauth/login` before acknowledgement, cancellation never logs in,
 * and reauthentication carries `accountId` through the modal continuation.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import { oauthTosRisk } from "../src/oauth-tos-risk";
import Providers from "../src/pages/Providers";

type LoginPost = Record<string, unknown>;

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
const originalFetch = globalThis.fetch;
let serial = 0;

beforeEach(() => {
  clearClientResourceStoresForTests();
  dom = installDom({
    url: "http://localhost/#providers/anthropic/accounts",
    navigatorLanguage: "en-US",
    lang: "en",
    windowGlobals: ["sessionStorage", "HTMLElement", "ResizeObserver"],
    saveGlobals: ["fetch"],
    createHost: true,
  });
  win = dom.window;
  host = dom.host;
  const dialogProto = (win as unknown as { HTMLDialogElement: { prototype: Record<string, unknown> } }).HTMLDialogElement.prototype;
  dialogProto.showModal = function showModal() { (this as { open?: boolean }).open = true; };
  root = null;
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    root = null;
    try {
      globalThis.fetch = originalFetch;
      clearClientResourceStoresForTests();
    } finally {
      await dom.teardown();
    }
  }
});

interface MountFixtureOptions {
  provider: "anthropic" | "kimi";
  loggedIn: boolean;
  accounts?: Array<{ id: string; email?: string; active: boolean; needsReauth?: boolean }>;
}

async function mountProviders(opts: MountFixtureOptions): Promise<{ loginPosts: LoginPost[] }> {
  const apiBase = `http://tos-gate-${++serial}.invalid`;
  configureApiTargets(standaloneApiTargets(apiBase));
  win.location.hash = `#providers?provider=${opts.provider}&tab=accounts`;
  const loginPosts: LoginPost[] = [];
  const accounts = opts.accounts ?? [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "POST" && path === "/api/oauth/login") {
      loginPosts.push(JSON.parse(String(init?.body ?? "{}")) as LoginPost);
      return Response.json({ started: true, provider: opts.provider, authUrl: "https://example.test/auth" });
    }
    if (method === "POST" && path === "/api/oauth/login/cancel") {
      return Response.json({ ok: true });
    }
    if (path === "/api/config") {
      return Response.json({
        port: 10100,
        defaultProvider: opts.provider,
        providers: {
          [opts.provider]: {
            adapter: opts.provider === "anthropic" ? "anthropic-messages" : "openai-chat",
            authMode: "oauth",
          },
        },
      });
    }
    if (path === "/api/oauth/providers") {
      return Response.json({ providers: ["anthropic", "kimi", "meta-muse"] });
    }
    if (path === "/api/oauth/status") {
      const providerParam = url.searchParams.get("provider");
      if (providerParam === opts.provider) {
        return Response.json({
          loggedIn: opts.loggedIn,
          needsReauth: accounts.some(a => a.active && a.needsReauth),
        });
      }
      return Response.json({ loggedIn: false });
    }
    if (path === "/api/oauth/accounts") {
      const providerParam = url.searchParams.get("provider");
      if (providerParam === opts.provider) {
        const active = accounts.find(a => a.active);
        return Response.json({ activeAccountId: active?.id ?? null, accounts });
      }
      return Response.json({ activeAccountId: null, accounts: [] });
    }
    if (path === "/api/provider-quotas") return Response.json({ reports: [] });
    if (path === "/api/models") return Response.json([]);
    if (path === "/api/usage") return Response.json({ providers: [] });
    if (path === "/api/provider-presets") return Response.json({ providers: [] });
    if (path === "/api/settings") return Response.json({});
    if (path.startsWith("/api/codex-accounts")) return Response.json({ accounts: [], activeAccountId: null });
    return Response.json({});
  }) as typeof fetch;

  dom.setFetch(mockFetch);
  Object.defineProperty(win, "fetch", { configurable: true, value: mockFetch });

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Providers apiBase={apiBase} /></LanguageProvider>);
  });
  await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 40)); });
  const accountsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"], button')].find(
    button => button.textContent?.trim() === en["pws.tabAccounts"],
  );
  if (accountsTab) {
    await act(async () => { accountsTab.click(); });
    await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 20)); });
  }
  return { loginPosts };
}

function findButton(label: string): HTMLButtonElement {
  const match = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    button => button.textContent?.trim() === label,
  );
  expect(match, `button "${label}"`).toBeTruthy();
  return match!;
}

function modalDialog(): HTMLDialogElement | null {
  return win.document.querySelector<HTMLDialogElement>("dialog[open]");
}

async function cancelTosModal(): Promise<void> {
  const dialog = modalDialog();
  expect(dialog).not.toBeNull();
  const cancel = [...dialog!.querySelectorAll<HTMLButtonElement>(".modal-actions button")]
    .find(button => !button.className.includes("btn-primary"))!;
  expect(cancel).toBeTruthy();
  await act(async () => { cancel.click(); });
  expect(modalDialog()).toBeNull();
}

async function confirmTosModal(): Promise<void> {
  const dialog = modalDialog();
  expect(dialog).not.toBeNull();
  const checkbox = dialog!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const primary = dialog!.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!;
  expect(checkbox.checked).toBe(false);
  expect(primary.disabled).toBe(true);
  await act(async () => { checkbox.click(); });
  expect(primary.disabled).toBe(false);
  await act(async () => { primary.click(); });
  await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 20)); });
}

describe("high-risk OAuth ToS risk classification", () => {
  test("flags vendor-restricted subscription logins and leaves key/unflagged providers ungated", () => {
    expect(oauthTosRisk("meta-muse")).toBe("high");
    expect(oauthTosRisk("META-MUSE")).toBe("high");
    expect(oauthTosRisk("anthropic")).toBe("high");
    expect(oauthTosRisk("meta-model")).toBeNull();
    expect(oauthTosRisk("kimi")).toBeNull();
  });
});

describe("Providers page gates every high-risk OAuth login path behind ToS acknowledgement", () => {
  test("plain login blocks before acknowledgement, cancels cleanly, and dispatches once after confirmation", async () => {
    const { loginPosts } = await mountProviders({ provider: "anthropic", loggedIn: false });

    await act(async () => { findButton(en["prov.login"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await cancelTosModal();
    expect(loginPosts).toHaveLength(0);

    await act(async () => { findButton(en["prov.login"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await confirmTosModal();

    expect(loginPosts).toHaveLength(1);
    expect(loginPosts[0]).toMatchObject({ provider: "anthropic" });
    expect(loginPosts[0]?.addAccount).toBeUndefined();
    expect(loginPosts[0]?.accountId).toBeUndefined();
  });

  test("add account blocks before acknowledgement, cancels cleanly, and sends addAccount: true after confirmation", async () => {
    const { loginPosts } = await mountProviders({
      provider: "anthropic",
      loggedIn: true,
      accounts: [{ id: "acct-1", email: "one@example.test", active: true }],
    });

    await act(async () => { findButton(en["pws.addAccount"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await cancelTosModal();
    expect(loginPosts).toHaveLength(0);

    await act(async () => { findButton(en["pws.addAccount"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await confirmTosModal();

    expect(loginPosts).toHaveLength(1);
    expect(loginPosts[0]).toMatchObject({ provider: "anthropic", addAccount: true });
    expect(loginPosts[0]?.accountId).toBeUndefined();
  });

  test("reauthentication gates through the ToS modal and preserves accountId on continuation", async () => {
    const { loginPosts } = await mountProviders({
      provider: "anthropic",
      loggedIn: true,
      accounts: [{ id: "acct-42", email: "reauth@example.test", active: true, needsReauth: true }],
    });

    await act(async () => { findButton(en["pws.reauthenticate"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await cancelTosModal();
    expect(loginPosts).toHaveLength(0);

    await act(async () => { findButton(en["pws.reauthenticate"]).click(); });
    expect(loginPosts).toHaveLength(0);
    await confirmTosModal();

    expect(loginPosts).toHaveLength(1);
    expect(loginPosts[0]).toMatchObject({
      provider: "anthropic",
      addAccount: true,
      accountId: "acct-42",
      reauth: true,
    });
  });

  test("unflagged OAuth provider dispatches login directly without opening the ToS modal", async () => {
    const { loginPosts } = await mountProviders({ provider: "kimi", loggedIn: false });

    await act(async () => { findButton(en["prov.login"]).click(); });
    await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 20)); });

    expect(modalDialog()).toBeNull();
    expect(loginPosts).toHaveLength(1);
    expect(loginPosts[0]).toMatchObject({ provider: "kimi" });
  });
});

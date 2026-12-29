import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import AddProviderModal from "../src/components/AddProviderModal";
import type { AccountLoginStatus } from "../src/components/provider-catalog/ProviderCatalog";

/**
 * Kimi (Responses) signs in through the Kimi login (#8087). With Kimi already signed in the
 * picker adds the row without a second login; otherwise it logs in through Kimi and asks the
 * server to publish only the Kimi (Responses) row, never the user's Kimi Chat row.
 */

const KIMI_BASE = "https://api.kimi.com/coding/v1";
const PRESETS = [
  { id: "kimi", label: "Kimi", adapter: "openai-chat", baseUrl: KIMI_BASE, auth: "oauth", oauthProvider: "kimi", defaultModel: "kimi-for-coding" },
  { id: "kimi-responses", label: "Kimi (Responses)", adapter: "openai-responses", baseUrl: KIMI_BASE, auth: "oauth", oauthProvider: "kimi", defaultModel: "kimi-for-coding" },
];

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let posts: Array<{ path: string; body: Record<string, unknown> }> = [];

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  win = dom.window;
  host = dom.host;
  posts = [];
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if ((init?.method ?? "GET") === "POST") {
          posts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
          if (url.pathname === "/api/oauth/login") return Response.json({ url: "https://auth.kimi.test/device", deviceCode: "ABCD-EFGH" });
          return Response.json({ success: true });
        }
        if (url.pathname === "/api/oauth/providers") return Response.json({ providers: ["kimi"] });
        if (url.pathname === "/api/provider-presets") return Response.json({ providers: PRESETS });
        if (url.pathname === "/api/oauth/status") return Response.json({ loggedIn: false });
        return Response.json({});
      }) as typeof fetch);
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

async function mountModal(accountStatus: Record<string, AccountLoginStatus>, onAdded: (name: string) => void) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderModal apiBase="" existingNames={["kimi"]} initialTier="accounts" accountStatus={accountStatus}
          onClose={() => {}} onAdded={onAdded} />
      </LanguageProvider>,
    );
  });
  await settle();
}

function click(fragment: string) {
  const el = Array.from(host.querySelectorAll("button, [role='button']")).find((node) =>
    (node.textContent ?? "").includes(fragment));
  expect(el).toBeTruthy();
  (el as HTMLElement).dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
}

test("with Kimi signed in, the sibling row is added without another login", async () => {
  const added: string[] = [];
  await mountModal({ kimi: { loggedIn: true } }, (name) => added.push(name));
  click("Kimi (Responses)");
  await settle();
  expect(host.textContent).toContain("Kimi (Responses) signs in with your Kimi (Moonshot) login.");
  click("Add Kimi (Responses) with your Kimi (Moonshot) login");
  await settle();
  expect(posts.map((post) => post.path)).toEqual(["/api/providers"]);
  expect(posts[0]!.body).toMatchObject({
    name: "kimi-responses",
    provider: { adapter: "openai-responses", baseUrl: KIMI_BASE, authMode: "oauth" },
  });
  expect(added).toEqual(["kimi-responses"]);
});

test("without a Kimi login, the sibling logs in through Kimi and publishes only its own row", async () => {
  await mountModal({ kimi: { loggedIn: false } }, () => {});
  click("Kimi (Responses)");
  await settle();
  click("Log in with Kimi (Moonshot)");
  await settle();
  const login = posts.find((post) => post.path === "/api/oauth/login");
  expect(login?.body).toMatchObject({ provider: "kimi", row: "kimi-responses" });
  expect(posts.some((post) => post.path === "/api/providers")).toBe(false);
});

test("a stored Kimi credential does not finish a pending sibling login early", async () => {
  // The poll waits 2 s between reads; hold those timers and release them one at a time.
  const polls: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms === 2_000) { polls.push(callback); return 0; }
    return realSetTimeout(callback, ms);
  }) as unknown as typeof setTimeout;
  let flow: "pending" | "complete" = "pending";
  const fetchStub = globalThis.fetch;
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), "http://localhost").pathname === "/api/oauth/status") {
      return Response.json({ loggedIn: true, status: flow, done: flow === "complete",
        ...(flow === "pending" ? { hint: { url: "https://auth.kimi.test/device", deviceCode: "ABCD-EFGH" } } : {}) });
    }
    return fetchStub(input, init);
  } });
  try {
    const added: string[] = [];
    await mountModal({ kimi: { loggedIn: false } }, (name) => added.push(name));
    click("Kimi (Responses)");
    await settle();
    click("Log in with Kimi (Moonshot)");
    await settle();
    await act(async () => { polls.shift()!(); });
    await settle();
    expect(added).toEqual([]);
    expect(host.textContent).toContain("ABCD-EFGH");
    flow = "complete";
    await act(async () => { polls.shift()!(); });
    await settle();
    expect(added).toEqual(["kimi-responses"]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

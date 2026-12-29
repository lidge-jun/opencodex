import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import AddProviderModal from "../src/components/AddProviderModal";
import { parseCatalogAccountLabel } from "../src/components/provider-catalog/account-row-types";

/**
 * Unified search replaces browse mode instead of filtering inside one tab, and the tab
 * strip becomes jump chips rather than moving the selection. These pin the three things
 * that make that safe rather than merely different: the selected tab survives a search
 * that matches nothing in it, a strip click does not throw the query away, and a login
 * already in flight is never unmounted by a query that does not happen to match it.
 */

const PRESETS = [
  { id: "cerebras", label: "Cerebras", adapter: "openai-completions", baseUrl: "https://api.cerebras.ai/v1", auth: "key" },
  { id: "nvidia", label: "NVIDIA NIM", adapter: "openai-chat", baseUrl: "https://integrate.api.nvidia.com/v1", auth: "key", freeTier: true },
  { id: "cursor", label: "Cursor (experimental)", adapter: "cursor", baseUrl: "https://api2.cursor.sh", auth: "oauth", oauthProvider: "cursor" },
];

const ACCOUNT_ROWS = [
  { id: "cursor", label: "Cursor", kind: "oauth" as const },
  { id: "anthropic", label: "Anthropic (Claude)", kind: "oauth" as const },
];

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  win = dom.window;
  host = dom.host;
  dom.setFetch((async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/provider-presets") return Response.json({ providers: PRESETS });
        if (url.pathname === "/api/oauth/providers") return Response.json({ providers: [] });
        if (url.pathname === "/api/usage") return Response.json({ providers: [] });
        return Response.json({});
      }) as typeof fetch);
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

type ModalExtras = Partial<Parameters<typeof AddProviderModal>[0]>;

async function mount(extras: ModalExtras = {}) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderModal apiBase="" existingNames={[]} initialTier="paid" onClose={() => {}} onAdded={() => {}} {...extras} />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise(r => setTimeout(r, 60)); });
}

function search(): HTMLInputElement {
  return win.document.querySelector(".provider-catalog-search") as unknown as HTMLInputElement;
}

async function type(value: string) {
  const input = search();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
  });
}

function chips(): HTMLButtonElement[] {
  return [...win.document.querySelectorAll<HTMLButtonElement>(".provider-catalog-chip")] as unknown as HTMLButtonElement[];
}

function selectedTabs(): string[] {
  return [...win.document.querySelectorAll('[role="tab"][aria-selected="true"]')].map(el => el.textContent ?? "");
}

test("a query that matches nothing on the selected tab does not move the tab", async () => {
  await mount();
  expect(selectedTabs()).toEqual(["Paid API"]);

  // NVIDIA is a Free API row; Paid API has no hit at all.
  await type("nvidia");

  // Search mode: the strip is chips, so nothing is announced as a selected tab, and the
  // Free API group is on screen without the Paid API tab having been stolen.
  expect(selectedTabs()).toEqual([]);
  expect(chips().length).toBe(5);
  expect(win.document.querySelector(".provider-catalog-rows")?.textContent).toContain("NVIDIA NIM");

  // Clearing restores the tab the user actually chose.
  await type("");
  expect(selectedTabs()).toEqual(["Paid API"]);
});

test("a stale add-provider form cannot POST its values to a new target", async () => {
  let posts = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes("/api/providers") && init?.method === "POST") posts += 1;
    return Response.json({ success: true, providers: [] });
  }) as typeof fetch;
  await mount({ initialCustom: true, targetKey: "hub-a" });
  const name = win.document.querySelector<HTMLInputElement>('input[placeholder="e.g. openrouter"]')!;
  const baseUrl = win.document.querySelector<HTMLInputElement>('input[placeholder="https://..."]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(name, "custom-a");
    name.dispatchEvent(new win.Event("input", { bubbles: true }));
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(baseUrl, "https://a.example/v1");
    baseUrl.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <AddProviderModal apiBase="" targetKey="hub-b" existingNames={[]} initialTier="paid" initialCustom onClose={() => {}} onAdded={() => {}} />
      </LanguageProvider>,
    );
  });
  const add = [...win.document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Add provider")!;
  await act(async () => { add.click(); await Promise.resolve(); });
  expect(posts).toBe(0);
  expect(win.document.body.textContent).toContain("The dashboard target changed");
});

test("clicking the strip during a search does not throw the query away", async () => {
  await mount();
  await type("nvidia");
  const free = chips().find(chip => (chip.textContent ?? "").startsWith("Free"));
  expect(free?.disabled).toBe(false);
  await act(async () => { free?.click(); });
  expect(search().value).toBe("nvidia");
});

test("a login in flight survives a query that does not match its row", async () => {
  await mount({
    accountRows: ACCOUNT_ROWS,
    accountBusy: "cursor",
    accountLoginHint: { provider: "cursor", url: "https://example.com/authorize" },
  });
  await type("nvidia");
  const rows = win.document.querySelector(".provider-catalog-rows")?.textContent ?? "";
  // Cursor does not match "nvidia". It stays because it owns the authorization URL and
  // the paste field, and unmounting it mid-login throws away the login in progress.
  expect(rows).toContain("Cursor");
  expect(rows).not.toContain("Anthropic");
});

test("ArrowDown skips a disabled account action before an enabled preset result", async () => {
  await mount({
    accountRows: [{ id: "openai", label: "OpenAI", kind: "codex" }],
    accountBusy: "openai",
    onAccountLogin: () => {},
  });
  await type("nvidia");
  const firstButton = win.document.querySelector<HTMLButtonElement>(".provider-catalog-rows button");
  expect(firstButton?.disabled).toBe(true);
  const target = win.document.querySelector(".provider-catalog-row-wrap > button");
  expect(target?.textContent).toContain("NVIDIA NIM");
  const input = search();
  input.focus();
  const event = new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event as never); });
  expect(win.document.activeElement).toBe(target);
  expect(event.defaultPrevented).toBe(true);
});

test("ArrowDown leaves search focused when the only result action is disabled", async () => {
  await mount({
    accountRows: [{ id: "openai", label: "OpenAI", kind: "codex" }],
    accountBusy: "openai",
    onAccountLogin: () => {},
  });
  await type("no-provider-matches");
  const buttons = win.document.querySelectorAll<HTMLButtonElement>(".provider-catalog-rows button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.disabled).toBe(true);
  expect(win.document.querySelector(".provider-catalog-rows a[href]")).toBeNull();
  const input = search();
  input.focus();
  const event = new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event as never); });
  expect(win.document.activeElement).toBe(input);
  expect(event.defaultPrevented).toBe(false);
});

test("ArrowDown leaves search focused when there are no results", async () => {
  await mount();
  await type("no-provider-matches");
  expect(win.document.querySelector(".provider-catalog-rows button, .provider-catalog-rows a[href]")).toBeNull();
  const input = search();
  input.focus();
  const event = new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event as never); });
  expect(win.document.activeElement).toBe(input);
  expect(event.defaultPrevented).toBe(false);
});

test("ArrowDown moves directly to the first preset result", async () => {
  await mount();
  await type("nvidia");
  const target = win.document.querySelector(".provider-catalog-row-wrap > button");
  expect(target?.textContent).toContain("NVIDIA NIM");
  const input = search();
  input.focus();
  const event = new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event as never); });
  expect(win.document.activeElement).toBe(target);
  expect(event.defaultPrevented).toBe(true);
});

test("searching a preset alias like experimental matches the account login row and never duplicates it as a raw preset", async () => {
  await mount({ accountRows: ACCOUNT_ROWS });
  await type("experimental");
  const accountRows = win.document.querySelectorAll(".provider-catalog-account-row");
  const presetRows = win.document.querySelectorAll(".provider-catalog-row-wrap");
  expect(accountRows).toHaveLength(1);
  expect(accountRows[0]?.textContent).toContain("Cursor");
  expect(presetRows).toHaveLength(0);
});

test("account rows normalize heterogeneous separators and keep flush-right single-row actions", async () => {
  expect(parseCatalogAccountLabel("OpenAI (Codex login)")).toEqual({ primary: "OpenAI", qualifier: "Codex login" });
  expect(parseCatalogAccountLabel("Anthropic (Claude)")).toEqual({ primary: "Anthropic", qualifier: "Claude" });
  expect(parseCatalogAccountLabel("Anthropic · Pool 2")).toEqual({ primary: "Anthropic", qualifier: "Pool 2" });
  expect(parseCatalogAccountLabel("Command Code - Auth")).toEqual({ primary: "Command Code", qualifier: "Auth" });
  expect(parseCatalogAccountLabel("Cursor")).toEqual({ primary: "Cursor", qualifier: null });
  expect(parseCatalogAccountLabel("Cursor (   )")).toEqual({ primary: "Cursor (   )", qualifier: null });

  const logouts: string[] = [];
  await mount({
    initialTier: "accounts",
    accountRows: [
      { id: "openai", label: "OpenAI (Codex login)", kind: "codex" },
      { id: "anthropic", label: "Anthropic (Claude)", kind: "oauth" },
      { id: "anthropic2", label: "Anthropic · Pool 2", kind: "oauth" },
      { id: "command-code", label: "Command Code - Auth", kind: "oauth" },
    ],
    accountStatus: {
      openai: { loggedIn: true, email: "s***1@example.test" },
      anthropic: { loggedIn: true },
      anthropic2: { loggedIn: false },
      "command-code": { loggedIn: true, email: "j***n@example.test" },
    },
    onAccountLogin: () => {},
    onAccountManage: () => {},
    onAccountLogout: id => logouts.push(id),
  });

  const rows = [...win.document.querySelectorAll<HTMLElement>(".provider-catalog-account-row")];
  expect(rows).toHaveLength(4);
  expect(rows.map(r => r.querySelector(".title")?.textContent)).toEqual([
    "OpenAI · Codex login",
    "Anthropic · Claude",
    "Anthropic · Pool 2",
    "Command Code · Auth",
  ]);
  for (const row of rows) {
    expect(row.querySelector(".provider-catalog-row-identity")).not.toBeNull();
    const actions = row.querySelector(".provider-catalog-account-actions");
    expect(actions).not.toBeNull();
    expect(row.querySelector(".provider-catalog-badges")).toBeNull();
    for (const control of actions!.querySelectorAll(".btn")) {
      expect(control.classList.contains("btn-sm")).toBe(true);
    }
  }
  const cmdLogout = rows[3]!.querySelector<HTMLButtonElement>(".provider-catalog-logout-btn");
  expect(cmdLogout?.textContent).toBe("Log out");
  await act(async () => { cmdLogout!.click(); });
  expect(logouts).toEqual(["command-code"]);

  const rowsContainer = win.document.querySelector(".provider-catalog-rows");
  expect(rowsContainer).not.toBeNull();
  expect(rows.map(r => r.dataset.accountState)).toEqual(["connected", "connected", "disconnected", "connected"]);
  for (const row of rows) {
    expect(row.parentElement).toBe(rowsContainer);
    expect(row.classList.contains("list-row")).toBe(true);
    const head = row.querySelector(".provider-catalog-account-row-head");
    expect(head).not.toBeNull();
    const slots = [...head!.children];
    expect(slots).toHaveLength(3);
    expect(slots[0]!.classList.contains("provider-icon")).toBe(true);
    expect(slots[1]!.classList.contains("provider-catalog-row-identity")).toBe(true);
    expect(slots[2]!.classList.contains("provider-catalog-account-actions")).toBe(true);
  }
  expect(rows[0]!.querySelector(".provider-catalog-account-status.is-connected .provider-catalog-status-dot")).not.toBeNull();
  expect(rows[2]!.querySelector(".provider-catalog-account-status .provider-catalog-status-dot")).toBeNull();
  expect([...rows[2]!.querySelectorAll(".provider-catalog-account-actions .btn")].map(b => b.textContent)).toEqual(["Log in"]);
  expect([...rows[3]!.querySelectorAll(".provider-catalog-account-actions .btn")].map(b => b.textContent)).toEqual(["Manage", "Add account", "Log out"]);
});

/**
 * The Claude account rows carry the same selection-order control the Codex cards use.
 * It appears only where the server reports an order and there is a second account to order
 * against, and a pick reaches the page handler once with the chosen number.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const domGlobals = ["document", "window", "navigator", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousDomGlobals: Record<(typeof domGlobals)[number], unknown>;
let testWindow: Window;
let mountedRoots: Root[];

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
  await Promise.resolve();
}

const ANTHROPIC: WorkspaceItem = { name: "anthropic", adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" };
const account = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, label: `${id}@example.com`, email: `${id}@example.com`, active: id === "a", paused: false, ...extra });

type Call = { provider: string; accountId: string; priority: number };

async function mountPanel(accounts: unknown[], calls?: Call[], item = ANTHROPIC): Promise<HTMLElement> {
  const host = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(host as never);
  const { createRoot } = await import("react-dom/client");
  const noop = async () => {};
  const handlers = {
    onLogin: noop, onLogout: noop, onReauth: noop, onSwitchAccount: noop, onSwitchApiKey: noop, onRemoveAccount: noop,
    onRemoveApiKey: noop, onAddApiKey: noop, onEditAlias: noop, onPauseAccount: noop,
    ...(calls ? { onAccountPriority: async (provider: string, row: { id: string }, priority: number) => {
      calls.push({ provider, accountId: row.id, priority }); return true;
    } } : {}),
  } as unknown as Parameters<typeof ProviderAuthPanel>[0]["authHandlers"];
  await act(async () => {
    const root = createRoot(host);
    mountedRoots.push(root);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel item={item} apiBase="http://proxy" oauth={{ loggedIn: true, email: "a@example.com" }}
          accounts={accounts as never} authHandlers={handlers} />
      </LanguageProvider>,
    );
  });
  await act(async () => { await flush(); });
  return host as unknown as HTMLElement;
}

const trigger = (host: ParentNode, id: string) => host.querySelector<HTMLButtonElement>(`#anthropic-priority-${id}`);

beforeEach(() => {
  previousDomGlobals = Object.fromEntries(
    domGlobals.map((key) => [key, Reflect.get(globalThis, key)]),
  ) as typeof previousDomGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
  });
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mountedRoots = [];
});

afterEach(async () => {
  for (const root of mountedRoots) {
    await act(async () => { root.unmount(); });
  }
  mountedRoots = [];
  for (const key of domGlobals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousDomGlobals[key] });
  }
  await testWindow.happyDOM?.close?.();
});

test("each Claude account row shows its stored selection order", async () => {
  const host = await mountPanel([account("a", { priority: 0 }), account("b", { priority: 2 })], []);
  expect(trigger(host, "a")?.textContent).toContain("Normal (0)");
  expect(trigger(host, "b")?.textContent).toContain("First (+2)");
});

test("choosing an order reports it once, and re-choosing the stored one reports nothing", async () => {
  const calls: Call[] = [];
  const host = await mountPanel([account("a", { priority: 0 }), account("b", { priority: 0 })], calls);
  const choose = async (label: string) => {
    await act(async () => { trigger(host, "b")!.click(); await flush(); });
    const option = [...testWindow.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find(candidate => candidate.textContent === label);
    if (!option) throw new Error(`option ${label} missing`);
    await act(async () => { option.click(); await flush(); });
  };
  await choose("Last (-2)");
  expect(calls).toEqual([{ provider: "anthropic", accountId: "b", priority: -2 }]);
  await choose("Normal (0)");
  expect(calls).toHaveLength(1);
});

test("the control is absent without a reported order, a handler, a second account, or an Anthropic pool", async () => {
  expect(trigger(await mountPanel([account("a"), account("b")], []), "a")).toBeNull();
  expect(trigger(await mountPanel([account("a", { priority: 0 }), account("b", { priority: 0 })]), "a")).toBeNull();
  expect(trigger(await mountPanel([account("a", { priority: 0 })], []), "a")).toBeNull();
  const other: WorkspaceItem = { name: "kiro", adapter: "kiro", baseUrl: "https://example.invalid", authMode: "oauth" };
  expect(trigger(await mountPanel([account("a", { priority: 0 }), account("b", { priority: 0 })], [], other), "a")).toBeNull();
});

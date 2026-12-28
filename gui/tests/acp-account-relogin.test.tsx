/** One-click re-login on the shared CLI account card and in the Antigravity accounts tab. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { UnifiedAccountQuota } from "../../src/providers/quota-unified/types";
import AcpAccountCard, { type AcpAccountCardProps } from "../src/components/provider-workspace/AcpAccountCard";
import AgyAccounts from "../src/components/provider-workspace/AgyAccounts";
import type { AgyAccount, AgyAccountList } from "../src/components/provider-workspace/agy-account-view";
import { LanguageProvider } from "../src/i18n/provider";

const quota = (accountId: string, status: UnifiedAccountQuota["status"] = "ok"): UnifiedAccountQuota => ({
  provider: "antigravity-acp", accountId, source: "agy-cli", status, updatedAt: status === "ok" ? 1 : null, checkedAt: 1, stale: false,
  groups: status === "ok" ? [{ id: "gemini", name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remainingFraction: 0.6 }] }] : [],
});
const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "fetch"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let list: AgyAccountList;
let posts: unknown[] = [];
let refusal: { status: number; error: string } | "offline" | null = null;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previous;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  posts = []; refusal = null;
  list = { names: ["default", "home", "work"], selected: "work", canOpenTerminal: true, strategy: "sticky-cache", current: ["work"],
    accounts: [{ name: "default", quota: quota("default") }, { name: "home", quota: quota("home") }, { name: "work", quota: quota("work", "needs_login") }] };
  const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as { action: string; name: string } : undefined;
    if (body) {
      posts.push(body);
      if (refusal === "offline") throw new TypeError("offline");
      if (refusal) return Response.json({ error: refusal.error }, { status: refusal.status });
      set(body.name, body.action === "relogin" ? { relogin: "running" } : { relogin: undefined });
      return Response.json(structuredClone(list), { status: body.action === "relogin" ? 202 : 200 });
    }
    return Response.json(structuredClone(list));
  };
  for (const [key, value] of Object.entries({ document: win.document, window: win, navigator: win.navigator, localStorage: win.localStorage, IS_REACT_ACT_ENVIRONMENT: true, fetch })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
  win.close();
});

const set = (name: string, patch: Partial<AgyAccount>) => { list.accounts = list.accounts.map(account => account.name === name ? { ...account, ...patch } : account); };
const settle = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
async function render(node: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root ??= createRoot(host); root.render(<LanguageProvider>{node}</LanguageProvider>); });
  await settle();
}
let panelId = 0;
const panel = () => render(<AgyAccounts apiBase={`http://localhost/relogin-${++panelId}`} provider="antigravity-acp" />);
const card = (name: string) => Array.from(host.querySelectorAll<HTMLElement>(".agy-card")).find(node => node.querySelector(".agy-card-name")?.textContent === name)!;
const button = (text: string, scope: ParentNode = host) => Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(node => node.textContent === text);
const press = async (node: HTMLElement | undefined) => { await act(async () => { node!.focus(); node!.click(); }); await settle(); };
const refresh = () => press(button("Refresh"));

test("every account offers Re-login, and it leads where the account is signed out", async () => {
  await panel();
  const actions = ["Default CLI account", "home", "work"].map(name => button("Re-login", card(name))!);
  expect(actions.map(node => [node.getAttribute("aria-label"), node.classList.contains("btn-primary")])).toEqual([
    ["Re-login to Default CLI account", false], ["Re-login to home", false], ["Re-login to work", true]]);
  expect(card("work").textContent).toContain("Signed out. Choose Re-login to sign in again.");
});

test("one click signs in to the same label, shows the progress and ends with the renewed account", async () => {
  await panel();
  await press(button("Re-login", card("work")));
  expect(posts).toEqual([{ action: "relogin", name: "work" }]);
  const busy = button("Signing in…", card("work"))!;
  expect([busy.getAttribute("aria-busy"), busy.getAttribute("aria-disabled"), win.document.activeElement === busy as never]).toEqual(["true", "true", true]);
  expect(card("work").querySelector("[role=status]")?.textContent).toContain("Complete the sign-in in Terminal.");
  await press(busy);
  expect(posts).toHaveLength(1);
  // The other accounts stay usable meanwhile.
  await press(button("Re-login", card("home")));
  expect(posts.at(-1)).toEqual({ action: "relogin", name: "home" });
  expect(card("work").querySelector<HTMLButtonElement>('button[aria-label="Remove work"]')!.disabled).toBe(false);
  set("work", { relogin: undefined, quota: quota("work") });
  await refresh();
  expect(card("work").querySelector("[data-health]")?.textContent).toBe("Active");
  expect(button("Re-login", card("work"))?.getAttribute("aria-busy")).toBeNull();
  expect(card("work").querySelector("[role=alert]")).toBeNull();
  expect(host.querySelectorAll(".agy-card")).toHaveLength(3);
});

test("a sign-in that ends while Cancel has focus hands the focus back", async () => {
  await panel();
  await press(button("Re-login", card("work")));
  await act(async () => { card("work").querySelector<HTMLElement>('button[aria-label="Cancel sign-in to work"]')!.focus(); });
  set("work", { relogin: undefined, quota: quota("work") });
  // The page follows the sign-in by itself, well before the idle interval of a minute.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 2_700)); });
  await settle();
  expect(card("work").querySelector("[data-health]")?.textContent).toBe("Active");
  expect(win.document.activeElement).toBe(button("Re-login", card("work")) as never);
});

test("two open sign-ins are told apart by name", async () => {
  await panel();
  await press(button("Re-login", card("home")));
  await press(button("Re-login", card("work")));
  expect(["home", "work"].map(name => button("Signing in…", card(name))!.getAttribute("aria-label"))).toEqual(["home: Signing in…", "work: Signing in…"]);
});

test("a cancel that fails says so and leaves the sign-in running", async () => {
  await panel();
  await press(button("Re-login", card("work")));
  refusal = { status: 500, error: "internal" };
  await press(button("Cancel", card("work")));
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  expect(button("Signing in…", card("work"))).toBeDefined();
});

test("a slow Refresh does not undo a sign-in that started meanwhile", async () => {
  await panel();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const answer = globalThis.fetch, old = structuredClone(list);
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("&refresh=1")) return answer(input, init);
    await gate;
    return Response.json(old);
  } });
  await refresh();
  await press(button("Re-login", card("work")));
  await act(async () => { release(); });
  await settle();
  expect(button("Signing in…", card("work"))).toBeDefined();
});

test("cancelling returns focus to Re-login and reports no error", async () => {
  await panel();
  await press(button("Re-login", card("work")));
  await press(card("work").querySelector<HTMLElement>('button[aria-label="Cancel sign-in to work"]')!);
  expect(posts.at(-1)).toEqual({ action: "cancel_relogin", name: "work" });
  expect(win.document.activeElement).toBe(button("Re-login", card("work")) as never);
  expect(button("Cancel", card("work"))).toBeUndefined();
  expect(card("work").querySelector("[role=alert]")).toBeNull();
});

test("a sign-in that did not finish shows an error on its own card until the next one", async () => {
  await panel();
  await press(button("Re-login", card("work")));
  set("work", { relogin: "failed" });
  await refresh();
  expect(Array.from(host.querySelectorAll("[role=alert]"), node => node.closest(".agy-card") === card("work"))).toEqual([true]);
  expect(card("work").querySelector("[role=alert]")?.textContent).toContain("The sign-in was not completed");
  await press(button("Re-login", card("work")));
  expect(card("work").querySelector("[role=alert]")).toBeNull();
});

test("a request that fails shows the error and lets the person try again", async () => {
  await panel();
  refusal = "offline";
  await press(button("Re-login", card("home")));
  expect(card("home").querySelector("[role=alert]")).not.toBeNull();
  refusal = null;
  await press(button("Re-login", card("home")));
  expect(card("home").querySelector("[role=alert]")).toBeNull();
  // A finished sign-in does not bring the old message back.
  set("home", { relogin: undefined });
  await refresh();
  expect(card("home").querySelector("[role=alert]")).toBeNull();
});

test("a sign-in another tab already opened is shown as running, not as an error", async () => {
  await panel();
  refusal = { status: 409, error: "relogin_running" };
  set("work", { relogin: "running" });
  await press(button("Re-login", card("work")));
  expect(button("Signing in…", card("work"))).toBeDefined();
  expect(host.querySelector("[role=alert]")).toBeNull();
});

test("where no Terminal can open, the card shows the command for that label", async () => {
  await panel();
  refusal = { status: 503, error: "terminal_unavailable" };
  await press(button("Re-login", card("home")));
  expect(card("home").querySelector("code")?.textContent).toBe("ocx account agy login home");
  expect(host.querySelector("[role=alert]")).toBeNull();
  // Once that command runs, the card follows it.
  set("home", { relogin: "running" });
  await refresh();
  expect(card("home").querySelector("code")).toBeNull();
  list.canOpenTerminal = false;
  await refresh();
  posts = [];
  await press(button("Re-login", card("Default CLI account")));
  expect(card("Default CLI account").querySelector("code")?.textContent).toBe("ocx account agy login default");
  expect(posts).toEqual([]);
});

test("another provider's card gets the same behavior from the callbacks alone", async () => {
  const calls: string[] = [];
  let settleLogin!: { resolve: () => void; reject: (error: Error) => void };
  const props: AcpAccountCardProps = {
    account: { name: "team", quota: quota("team") }, defaultNickname: "Default", noteFor: () => null, current: false, now: 0,
    onRelogin: label => { calls.push(label); return new Promise<void>((resolve, reject) => { settleLogin = { resolve, reject }; }); },
  };
  await render(<AcpAccountCard {...props} onRelogin={undefined} />);
  expect(host.querySelector("button")).toBeNull();
  await render(<AcpAccountCard {...props} />);
  await press(button("Re-login"));
  await press(button("Signing in…"));
  expect(calls).toEqual(["team"]);
  // Without onCancelRelogin there is nothing to cancel.
  expect(button("Cancel")).toBeUndefined();
  await act(async () => { settleLogin.reject(new Error("refused")); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("The sign-in was not completed");
  await press(button("Re-login"));
  await act(async () => { settleLogin.resolve(); });
  expect([button("Re-login") !== undefined, host.querySelector("[role=alert]")]).toEqual([true, null]);
  await render(<AcpAccountCard {...props} reloginDisabled />);
  await press(button("Re-login"));
  expect(calls).toEqual(["team", "team"]);
});

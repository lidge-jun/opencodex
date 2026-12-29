import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { UnifiedAccountQuota } from "../../src/providers/quota-unified/types";
import { remainingPercentFromUsed, usedPercentFromFraction } from "../src/quota/unified-model";
import AgyAccounts from "../src/components/provider-workspace/AgyAccounts";
import AgyProviderSettings from "../src/components/provider-workspace/AgyProviderSettings";
import {
  agyAccountHealth, agyAccountNote, canUseAccount, type AgyAccount, type AgyAccountList,
} from "../src/components/provider-workspace/agy-account-view";
import type { ProviderUpdatePatch, ProviderUpdateResult } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const HOUR = 3_600_000;
const quota = (accountId: string, patch: Partial<UnifiedAccountQuota> = {}): UnifiedAccountQuota => ({
  provider: "antigravity-acp", accountId, source: "agy-cli", status: "ok", updatedAt: 1, checkedAt: 1, stale: false,
  groups: [
    { id: "gemini", name: "Gemini Models", buckets: [
      { id: "gemini-5h", window: "5h", remainingFraction: 0.62, resetAt: Date.now() + 2 * HOUR },
      { id: "gemini-weekly", window: "weekly", remainingFraction: 0.81 }] },
    { id: "3p", name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remainingFraction: 0.12 }] },
  ],
  ...patch,
});
const unread = (name: string, patch: Partial<UnifiedAccountQuota>): AgyAccount => ({ name, quota: quota(name, { groups: [], updatedAt: null, ...patch }) });

describe("account card state", () => {
  const now = 1_000;
  test("a signed-out or refused account wins over a cooldown, and a cooldown over a reading", () => {
    expect(agyAccountHealth({ name: "a", quota: quota("a") }, now)).toBe("active");
    expect(agyAccountHealth({ name: "a", quota: quota("a"), cooldownUntil: now + 1 }, now)).toBe("cooldown");
    expect(agyAccountHealth({ name: "a", quota: quota("a"), cooldownUntil: now }, now)).toBe("active");
    expect(agyAccountHealth({ ...unread("a", { status: "needs_login" }), cooldownUntil: now + 1 }, now)).toBe("needs_login");
    expect(agyAccountHealth({ ...unread("a", { status: "not_eligible" }), cooldownUntil: now + 1 }, now)).toBe("not_eligible");
  });
  test("an old reading is stale, and an account without one is not called healthy", () => {
    expect(agyAccountHealth({ name: "a", quota: quota("a", { stale: true }) }, now)).toBe("stale");
    expect(agyAccountHealth(unread("a", { status: "unavailable", detail: "checking" }), now)).toBe("checking");
    expect(agyAccountHealth(unread("a", { status: "error", detail: "probe_failed" }), now)).toBe("unread");
  });
  test("a renewal in progress keeps the last good reading, a failed read does not", () => {
    const aged = quota("a", { stale: true, updatedAt: 1, checkedAt: 1 });
    expect(agyAccountHealth({ name: "a", quota: aged, checking: true }, now)).toBe("active");
    expect(agyAccountHealth({ name: "a", quota: { ...aged, checkedAt: 2 }, checking: true }, now)).toBe("stale");
  });
  test("an account with nothing left in any model group is not active", () => {
    const spent = (id: string, resetAt?: number) => ({ id, name: id, buckets: [
      { id: id + "-5h", window: "5h" as const, remainingFraction: 0, resetAt }, { id: id + "-weekly", window: "weekly" as const, remainingFraction: 0.5 }] });
    const left = { id: "3p", name: "3p", buckets: [{ id: "3p-5h", window: "5h" as const, remainingFraction: 0.5 }] };
    const health = (groups: UnifiedAccountQuota["groups"]) => agyAccountHealth({ name: "a", quota: quota("a", { groups }) }, now);
    expect(health([spent("gemini"), spent("3p", now + 1)])).toBe("exhausted");
    expect(health([spent("gemini"), left])).toBe("active");
    expect(health([spent("gemini", now)])).toBe("active");
  });
  test("each unusual state explains itself", () => {
    expect(agyAccountNote(unread("work", {}), "needs_login")).toBe("agyAccounts.noteNeedsLogin");
    expect(agyAccountNote(unread("default", {}), "needs_login")).toBe("agyAccounts.noteNeedsLogin");
    expect(agyAccountNote(unread("a", { status: "unavailable", detail: "cli_missing" }), "unread")).toBe("agyAccounts.noteCliMissing");
    expect(agyAccountNote(unread("a", { status: "unavailable", detail: "cli_outdated" }), "unread")).toBe("agyAccounts.noteCliOutdated");
    expect(agyAccountNote(unread("a", { status: "unavailable", detail: "polling_off" }), "unread")).toBe("agyAccounts.notePollingOff");
    expect(agyAccountNote(unread("a", { status: "error", detail: "probe_failed" }), "unread")).toBe("agyAccounts.noteFailed");
    expect(agyAccountNote({ name: "a", quota: quota("a") }, "active")).toBeNull();
  });
  test("ACP fractions follow the same exhaustion boundary and whole-percent rounding", () => {
    expect([0, 0.001, 0.005, 0.0051, 0.5, 0.999, 1, 1.4, -1].map(usedPercentFromFraction).map(remainingPercentFromUsed))
      .toEqual([0, 0, 0, 1, 50, 100, 100, 100, 0]);
  });
  test("an account can be chosen when that changes the next turn", () => {
    const list = (patch: Partial<AgyAccountList>): AgyAccountList => ({
      names: ["default", "work"], selected: "default", canOpenTerminal: true, strategy: "sticky-cache",
      current: ["default"], accounts: [], ...patch });
    const at = (name: string): AgyAccount => ({ name, quota: quota(name) });
    expect(canUseAccount(list({}), at("default"))).toBe(false);
    expect(canUseAccount(list({}), at("work"))).toBe(true);
    // The pool moved on: choosing the saved account again goes back to it.
    expect(canUseAccount(list({ current: ["work"] }), at("default"))).toBe(true);
    expect(canUseAccount(list({ current: undefined, strategy: "round-robin" }), at("work"))).toBe(false);
    expect(canUseAccount(list({}), unread("work", { status: "needs_login" }))).toBe(false);
    expect(canUseAccount(list({}), unread("work", { status: "not_eligible" }))).toBe(false);
  });
});

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let sent: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
let list: AgyAccountList;
let failPatch = false;

function account(name: string, patch: Partial<AgyAccount> = {}) {
  list.names.push(name);
  list.accounts.push({ name, quota: quota(name), ...patch });
}

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  win = dom.window;
  host = dom.host;
  sent = [];
  failPatch = false;
  list = { names: [], selected: "default", canOpenTerminal: true, strategy: "sticky-cache", current: ["default"], accounts: [] };
  account("default");
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      sent.push({ method, url, ...(body ? { body } : {}) });
      if (method === "PATCH") {
        if (failPatch) return Response.json({ error: "no" }, { status: 400 });
        list = { ...list, strategy: body!.accountPoolStrategy as AgyAccountList["strategy"], current: undefined };
        return Response.json({ success: true });
      }
      if (body?.action === "add") return Response.json({ pending: body.name || "account-2" }, { status: 202 });
      if (body?.action === "use") list = { ...list, selected: String(body.name), current: [String(body.name)] };
      if (body?.action === "remove") {
        list = { ...list, names: list.names.filter(name => name !== body.name), accounts: list.accounts.filter(({ name }) => name !== body.name),
          ...(list.selected === body.name ? { selected: "default", current: ["default"] } : {}) };
      }
      return Response.json(structuredClone(list));
    }) as typeof fetch);
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
async function render(node: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root ??= createRoot(host); root.render(<LanguageProvider>{node}</LanguageProvider>); });
  await settle();
}
let panelId = 0;
/** Each panel gets its own target, so no test reads another one's cached list. */
const panel = (props: { addFocusToken?: number; onAddFocused?: () => void } = {}) =>
  render(<AgyAccounts apiBase={`http://localhost/${++panelId}`} provider="google/agy two" {...props} />);
const buttons = (scope: ParentNode = host) => Array.from(scope.querySelectorAll<HTMLButtonElement>("button"));
const button = (label: string, scope: ParentNode = host) => buttons(scope).find(node => node.textContent === label);
const card = (name: string) => Array.from(host.querySelectorAll<HTMLElement>(".agy-card")).find(node => node.querySelector(".agy-card-name")?.textContent === name)!;
const press = async (node: HTMLElement | undefined) => { await act(async () => { node!.click(); }); await settle(); };
async function typeLabel(value: string) {
  await act(async () => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

test("ACP keeps a fractional reading on the correct side of each cutoff", async () => {
  const buckets = [0.300000001, 0.100000001, 0.005000001, 0.005].map((remainingFraction, index) => ({
    id: String(index), window: "5h" as const, remainingFraction,
  }));
  account("boundaries", { quota: quota("boundaries", { groups: [{ id: "gemini", name: "Gemini", buckets }] }) });
  await panel();
  const rows = [...card("boundaries").querySelectorAll(".agy-quota")];
  expect(rows.map(row => [
    row.querySelector(".agy-quota-left")?.textContent,
    row.querySelector<HTMLElement>(".bar-fill")?.style.getPropertyValue("--bar-scale"),
    row.querySelector(".bar-fill")?.className,
  ])).toEqual([
    ["31% left", "0.31", "bar-fill uq-fill--normal"],
    ["11% left", "0.11", "bar-fill uq-fill--warn"],
    ["1% left", "0.01", "bar-fill uq-fill--critical"],
    ["0% left", "0", "bar-fill uq-fill--exhausted"],
  ]);
});

test("a card shows the health, both model groups and what is left in each window", async () => {
  account("work", { cooldownUntil: Date.now() + 2 * HOUR });
  account("old", { quota: quota("old", { groups: [], updatedAt: null, status: "needs_login" }) });
  account("mail", { quota: quota("mail", { accountLabel: "user@example.com", planLabel: "Google AI Pro" }) });
  await panel();
  const own = card("Default CLI account");
  expect(own.querySelector("[data-health]")?.textContent).toBe("Active");
  expect(own.textContent).toContain("Current account");
  expect(Array.from(own.querySelectorAll("h4"), node => node.textContent)).toEqual(["Gemini", "Claude & GPT"]);
  const rows = Array.from(own.querySelectorAll(".agy-quota"));
  expect(rows.map(row => [row.closest("section")!.getAttribute("aria-label"), row.querySelector(".agy-quota-window")!.textContent, row.querySelector(".agy-quota-left")!.textContent])).toEqual([
    ["Gemini", "5-hour limit", "62% left"], ["Gemini", "Weekly limit", "81% left"], ["Claude & GPT", "5-hour limit", "12% left"]]);
  expect(rows.map(row => row.querySelector(".uq-fill--warn") !== null)).toEqual([false, false, true]);
  expect(host.querySelector("form label")?.getAttribute("for")).toBe(host.querySelector("form input")!.id);
  expect(card("work").querySelector("[data-health]")?.textContent).toBe("Cooldown");
  expect(card("work").querySelector(".agy-card-note")?.textContent).toContain("Used again in");
  expect(card("old").querySelector("[data-health]")?.textContent).toBe("Needs login");
  expect(button("Use this account", card("old"))).toBeUndefined();
  expect(button("Delete", card("old"))).toBeDefined();
  // The account's own email leads with its plan tier badge and profile nickname under it.
  expect(card("user@example.com").querySelector(".agy-card-plan")?.textContent).toBe("Google AI Pro");
  expect(card("user@example.com").querySelector(".agy-card-label")?.textContent).toBe("mail");
  expect(card("user@example.com").querySelector('button[aria-label="Remove mail"]')).not.toBeNull();
  expect(own.querySelector(".agy-card-plan")).toBeNull();
});

test("Refresh asks the server to read every quota again", async () => {
  await panel();
  list.accounts[0]!.quota = quota("default", { stale: true });
  await press(button("Refresh"));
  expect(sent.at(-1)?.url).toEndWith("/api/antigravity-acp/accounts?provider=google%2Fagy%20two&refresh=1");
  expect(card("Default CLI account").querySelector("[data-health]")?.textContent).toBe("Stale");
});

test("a slow Refresh cannot bring back an account deleted meanwhile", async () => {
  account("work");
  await panel();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const answer = globalThis.fetch;
  const old = structuredClone(list);
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("&refresh=1")) return answer(input, init);
    await gate;
    return Response.json(old);
  } });
  await press(button("Refresh"));
  await press(host.querySelector<HTMLElement>('button[aria-label="Remove work"]')!);
  await press(button("Delete", host.querySelector('[role="group"]')!));
  expect(host.querySelectorAll(".agy-card")).toHaveLength(1);
  await act(async () => { release(); });
  await settle();
  expect(host.querySelectorAll(".agy-card")).toHaveLength(1);
});

test("the strategy is saved on the provider row, and an account is not offered while each conversation picks its own", async () => {
  account("work");
  await panel();
  expect(button("Use this account", card("work"))).toBeDefined();
  const choose = async (label: string) => {
    await press(host.querySelector<HTMLElement>(".agy-strategy button")!);
    await press(Array.from(win.document.querySelectorAll("[role=option]")).find(node => node.textContent?.includes(label)) as unknown as HTMLElement);
  };
  await choose("Round-robin");
  expect(sent.find(request => request.method === "PATCH")).toMatchObject({ body: { accountPoolStrategy: "round-robin" } });
  expect(sent.find(request => request.method === "PATCH")?.url).toEndWith("/api/providers?name=google%2Fagy%20two");
  expect(host.querySelector(".agy-strategy-hint")?.textContent).toBe("Each new conversation goes to the next account.");
  expect(button("Use this account")).toBeUndefined();
  failPatch = true;
  await choose("Pinned");
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  expect(host.querySelector(".agy-strategy")?.textContent).toContain("Round-robin");
});

test("the panel waits for a completed login, then switches and removes accounts only when asked", async () => {
  await panel();
  await typeLabel("work");
  expect(host.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(false);
  await act(async () => { host.querySelector("form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  const posts = () => sent.filter(request => request.method === "POST").map(request => request.body);
  expect(posts()).toEqual([{ action: "add", name: "work" }]);
  expect(host.querySelectorAll(".agy-card")).toHaveLength(1);
  account("work");
  await press(button("Refresh"));
  expect(host.querySelectorAll(".agy-card")).toHaveLength(2);
  expect(list.selected).toBe("default");
  await press(button("Use this account"));
  expect(host.querySelector(".agy-card.pwi-auth-row--active")?.textContent).toContain("work");
  expect(posts()).toEqual([{ action: "add", name: "work" }, { action: "use", name: "work" }]);
  expect(host.querySelector('button[aria-label="Remove default"]')).toBeNull();
  await press(host.querySelector<HTMLElement>('button[aria-label="Remove work"]')!);
  expect(posts()).toHaveLength(2);
  await press(button("Cancel"));
  expect(host.querySelector('[role="group"]')).toBeNull();
  await press(host.querySelector<HTMLElement>('button[aria-label="Remove work"]')!);
  const group = host.querySelector('[role="group"]')!;
  expect(group.textContent).toContain("local login and CLI data for work");
  await press(button("Delete", group));
  expect(posts().at(-1)).toEqual({ action: "remove", name: "work" });
  expect(host.querySelectorAll(".agy-card")).toHaveLength(1);
  expect(host.querySelector(".agy-card.pwi-auth-row--active")?.textContent).toContain("Default CLI account");
});

test("a nickname is optional: a blank one starts the sign-in at once and the panel follows the generated name", async () => {
  await panel();
  const submit = () => host.querySelector<HTMLButtonElement>("button[type=submit]")!;
  expect(host.querySelector("form label")?.textContent).toContain("Optional nickname");
  expect(submit().disabled).toBe(false);
  await typeLabel("Not valid");
  expect(submit().disabled).toBe(true);
  await typeLabel("");
  expect(submit().disabled).toBe(false);
  await act(async () => { host.querySelector("form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  expect(sent.filter(request => request.method === "POST").map(request => request.body)).toEqual([{ action: "add", name: "" }]);
  expect(host.textContent).toContain("Complete Google sign-in in Terminal");
  expect(submit().disabled).toBe(true);
  account("account-2");
  await press(button("Refresh"));
  expect(card("account-2")).toBeDefined();
  expect(host.textContent).not.toContain("Complete Google sign-in in Terminal");
  expect(submit().disabled).toBe(false);
});

test("without a terminal the command to run needs no name either", async () => {
  list.canOpenTerminal = false;
  await panel();
  expect(host.querySelector("code")?.textContent).toBe("ocx account agy add");
  await typeLabel("home");
  expect(host.querySelector("code")?.textContent).toBe("ocx account agy add home");
});

test("an add request moves focus to the label field once", async () => {
  let handled = 0;
  await panel({ addFocusToken: 3, onAddFocused: () => { handled++; } });
  expect(win.document.activeElement).toBe(host.querySelector("input") as never);
  expect(handled).toBe(1);
  await act(async () => { root!.unmount(); });
  root = null;
  await panel();
  expect(win.document.activeElement).not.toBe(host.querySelector("input") as never);
});

test("the Settings switches show the defaults and save one field each", async () => {
  const patches: ProviderUpdatePatch[] = [];
  let result: ProviderUpdateResult = { ok: true };
  const show = (item: Partial<WorkspaceItem>) => render(<AgyProviderSettings apiBase="" onUpdateProvider={async (_name, patch) => { patches.push(patch); return result; }}
    item={{ name: "antigravity-acp", adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", ...item }} />);
  const switches = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[role=switch]"));
  await show({});
  expect(switches().map(node => [node.getAttribute("aria-label"), node.getAttribute("aria-checked")])).toEqual([
    ["Allow only local, interactive requests", "false"], ["Check account quota automatically", "true"]]);
  const described = switches().map(node => win.document.getElementById(node.getAttribute("aria-describedby")!)?.textContent);
  expect(described[0]).toContain("refuses subagents, combos, automatic compaction");
  expect(described[1]).toContain("at most once a minute");
  await press(switches()[0]);
  await press(switches()[1]);
  expect(patches).toEqual([{ restrictToLocalInteractive: true }, { quotaPolling: false }]);
  await show({ restrictToLocalInteractive: true, quotaPolling: false });
  expect(switches().map(node => node.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  result = { ok: false, error: "combos.fast: remove it first" };
  await press(switches()[0]);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("combos.fast: remove it first");
});

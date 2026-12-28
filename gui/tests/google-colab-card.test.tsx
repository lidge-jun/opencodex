import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import Providers from "../src/pages/Providers";
import { acceptActionDialog, actionDialogText, dismissActionDialog } from "./helpers/action-dialog";

/**
 * The Google Colab card on the real Providers page, against a stand-in for the proxy's routes that
 * keeps state like the proxy does. No request leaves this process.
 */

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
const API_BASE = "/google-colab-card";
const CLIENT_FILE = JSON.stringify({ installed: { client_id: "fake.apps.googleusercontent.com", client_secret: "fake-secret-do-not-render" } });

interface Account { id: string; email: string; active: boolean; needsReauth?: boolean; plan?: string }
interface Sent { method: string; path: string; body?: Record<string, unknown>; text: string }

let previousGlobals: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null;
let sent: Sent[];
let proxy: {
  knowsColab: boolean;
  statusFailure?: number;
  holdAccounts?: Promise<void>;
  holdPaste?: Promise<void>;
  stopFailure?: boolean;
  cleanupIncomplete?: true;
  localCleanupOnly?: true;
  client: "none" | "imported";
  accounts: Account[];
  flow: { status: string; error?: string; errorCode?: string };
  agentAccess: boolean;
  limits: Record<string, number>;
  runtimes: Record<string, unknown>[];
  savedAccountRuntimes: Record<string, unknown>[] | undefined;
  retiredRuntimes?: Record<string, unknown>[];
  providers: Record<string, unknown>;
  jobs: Record<string, unknown>[];
  problem: Record<string, unknown> | null;
  clients: { id: string; label: string; detected: boolean; shared?: boolean; state: string }[];
  /** Holds back every answer that needs Google. */
  google: Promise<void> | undefined;
};

function runtime(id: string, change: Record<string, unknown> = {}) {
  return { id, variant: "GPU", accelerator: "T4", highMemory: false, state: "ready", idleReleaseAt: null, runningJobs: 0, ...change };
}

const active = () => proxy.accounts.find(account => account.active);

function answer(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>): Response {
  const forColab = (query.get("provider") ?? body.provider) === "google-colab";
  if (path === "/api/config") return Response.json({ port: 10100, defaultProvider: "kiro", providers: proxy.providers });
  if (path === "/api/oauth/providers") return Response.json({ providers: ["kiro"] });
  if (path === "/api/provider-presets") return Response.json({ providers: [] });
  if (path === "/api/provider-quotas") return Response.json({ reports: [] });
  if (path === "/api/usage") return Response.json({ providers: [], models: [] });
  if (path === "/api/selected-models") return Response.json({ models: {} });
  if (path === "/api/oauth/status") {
    if (!forColab) return Response.json({ loggedIn: false });
    if (!proxy.knowsColab) return Response.json({ error: "unknown oauth provider" }, { status: 400 });
    if (proxy.statusFailure) return Response.json({ error: "temporary failure" }, { status: proxy.statusFailure });
    const signedIn = active() !== undefined && !active()!.needsReauth;
    return Response.json({ loggedIn: signedIn, email: active()?.email, ...proxy.flow, ...(proxy.accounts.length > 0 ? { accounts: proxy.accounts } : {}) });
  }
  if (path === "/api/oauth/accounts/active") {
    proxy.accounts = proxy.accounts.map(account => ({ ...account, active: account.id === body.accountId }));
    return Response.json({ ok: true, ...(active()?.needsReauth ? { needsReauth: true } : {}) });
  }
  if (path === "/api/oauth/accounts" && method === "DELETE") {
    proxy.accounts = proxy.accounts.filter(account => account.id !== query.get("id"));
    if (!active() && proxy.accounts[0]) proxy.accounts[0].active = true;
    return Response.json({ ok: true });
  }
  if (path === "/api/oauth/accounts") return Response.json({ activeAccountId: active()?.id ?? null, accounts: forColab ? proxy.accounts.map(account => ({ ...account, accountLabel: account.email, maskedLabel: account.email })) : [] });
  if (path === "/api/oauth/login/cancel") {
    proxy.flow = { status: "error", error: "Cancelled" };
    return Response.json({ ok: true });
  }
  if (path === "/api/oauth/login") {
    proxy.flow = { status: "pending" };
    return Response.json({ url: "https://accounts.example.test/sign-in", browserLaunch: "skipped" });
  }
  if (path === "/api/colab") {
    return Response.json({
      client: { source: proxy.client, projectNumber: null }, signIn: { state: active() ? "signed_in" : "signed_out", email: active()?.email ?? null },
      agentAccess: proxy.agentAccess, limits: proxy.limits, plan: active() && !proxy.problem ? "pro" : null,
      runtimeSpecs: active() && !proxy.problem ? [
        { variant: "CPU", accelerator: null, highMemory: false, eligible: true }, { variant: "GPU", accelerator: "T4", highMemory: true, eligible: true },
        { variant: "GPU", accelerator: "H100", highMemory: true, eligible: false }, { variant: "TPU", accelerator: "V6E1", highMemory: false, eligible: true },
      ] : null,
      runtimes: proxy.runtimes, savedAccountRuntimes: proxy.savedAccountRuntimes, jobs: proxy.jobs, otherRuntimes: 0, problem: proxy.problem,
      cleanupIncomplete: proxy.cleanupIncomplete, localCleanupOnly: proxy.localCleanupOnly, retiredRuntimes: proxy.retiredRuntimes,
    });
  }
  if (path === "/api/colab/client") {
    if (!String(body.clientFile).includes('"installed"')) return Response.json({ error: "not a client file", code: "client_file_not_desktop" }, { status: 400 });
    proxy.client = "imported";
    return Response.json({ ok: true, changed: true });
  }
  if (path === "/api/colab/settings") {
    if (typeof body.agentAccess === "boolean") proxy.agentAccess = body.agentAccess;
    for (const [name, value] of Object.entries((body.limits ?? {}) as Record<string, number | null>)) {
      if (value === null) delete proxy.limits[name]; else proxy.limits[name] = value;
    }
    return Response.json({ ok: true, agentAccess: proxy.agentAccess, limits: { ...proxy.limits } });
  }
  if (path.startsWith("/api/colab/runtimes/")) {
    if (proxy.stopFailure) return Response.json({ code: "runtime_not_found" }, { status: 404 });
    proxy.runtimes = proxy.runtimes.filter(row => row.id !== path.split("/").at(-1));
    return Response.json({ ok: true, stopped: true, cleanupIncomplete: proxy.localCleanupOnly });
  }
  if (path === "/api/colab/clients") return Response.json({ clients: proxy.clients });
  if (path.startsWith("/api/colab/clients/")) {
    const row = proxy.clients.find(client => client.id === path.split("/").at(-1))!;
    row.state = method === "PUT" ? "connected" : "not_connected";
    if (row.id.startsWith("workbuddy")) {
      for (const owner of proxy.clients) {
        owner.shared = proxy.clients.some(other => other !== owner && other.state === "connected");
      }
    }
    return Response.json({ ok: true, changed: true, client: { ...row } });
  }
  return Response.json({});
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  clearClientResourceStoresForTests();
  win = new Window({ url: "http://localhost/#providers" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  sent = [];
  proxy = {
    knowsColab: true, client: "imported", accounts: [], flow: { status: "idle" }, agentAccess: true, limits: {}, runtimes: [], savedAccountRuntimes: undefined, retiredRuntimes: undefined, providers: {}, jobs: [], problem: null, google: undefined,
    clients: [
      { id: "codex", label: "Codex", detected: true, state: "not_connected" },
      { id: "opencode", label: "OpenCode", detected: true, state: "foreign_entry" },
      { id: "qoder", label: "Qoder", detected: false, state: "not_connected" },
    ],
  };
  const values: Record<string, unknown> = {
    document: win.document, window: win, navigator: win.navigator, localStorage: win.localStorage, sessionStorage: win.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const path = url.pathname.slice(API_BASE.length);
      const text = String(init?.body ?? "");
      const body = text ? JSON.parse(text) as Record<string, unknown> : {};
      sent.push({ method, path: path + url.search, ...(text ? { body } : {}), text });
      if (path === "/api/colab" || path.startsWith("/api/colab/runtimes/")) await proxy.google;
      const response = answer(method, path, url.searchParams, body);
      if (path === "/api/oauth/accounts" && method === "GET" && url.searchParams.get("provider") === "google-colab") await proxy.holdAccounts;
      if (path === "/api/oauth/login/code") await proxy.holdPaste;
      return response;
    },
  };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
  root = null;
});

afterEach(async () => {
  const current = root;
  if (current) await act(async () => { current.unmount(); });
  clearClientResourceStoresForTests();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previousGlobals[key] });
  await win.happyDOM?.close?.();
});

const page = () => win.document.body.textContent ?? "";
const doc = () => win.document as unknown as Document;
const changes = () => sent.filter(request => request.method !== "GET" && (request.path.includes("colab") || request.path.startsWith("/api/oauth")));

async function until(what: string, check: () => unknown): Promise<void> {
  for (const end = Date.now() + 5_000; Date.now() < end;) {
    if (check()) return;
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  throw new Error(`never happened: ${what}\n${page()}`);
}
const shows = (text: string) => until(text, () => page().includes(text));

function button(name: string, scope: ParentNode = doc()): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].filter(candidate => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === name);
  if (found.length !== 1) throw new Error(`${found.length} buttons named "${name}"\n${page()}`);
  return found[0]!;
}
async function click(name: string, scope?: ParentNode): Promise<void> {
  await act(async () => { button(name, scope).click(); });
}

async function openPage(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Providers apiBase={API_BASE} /></LanguageProvider>);
  });
  await until("the sign-in state is read", () => sent.some(request => request.path === "/api/oauth/status?provider=google-colab"));
  await shows("Add Provider");
}

async function accountRows(): Promise<Element[]> {
  await click("Add Provider");
  await until("the catalog", () => doc().querySelector("[role=tab]"));
  await act(async () => { ([...doc().querySelectorAll("[role=tab]")].find(tab => tab.textContent === "Accounts") as HTMLElement).click(); });
  await until("the account rows", () => doc().querySelector(".provider-catalog-account-row"));
  return [...doc().querySelectorAll(".provider-catalog-account-row")];
}

/** Open the card from its row in the provider list, which is there once an account is saved. */
async function openSavedCard(): Promise<void> {
  await openPage();
  // The row is there for a user without any provider too.
  await shows("Agent tools");
  expect(page()).toContain("Connect your first provider");
  await act(async () => { ([...host.querySelectorAll(".pws-rail button")].find(row => row.textContent?.includes("Google Colab")) as HTMLElement).click(); });
  await shows("Google accounts");
}

const FIRST: Account = { id: "a1", email: "f***@example.test", active: true, plan: "pro" };
const SECOND: Account = { id: "b2", email: "s***@example.test", active: false };

test("a proxy without Google Colab offers nothing", async () => {
  proxy.knowsColab = false;
  await openPage();
  expect((await accountRows()).some(row => row.textContent?.includes("Colab"))).toBe(false);
  expect(page()).not.toContain("Google Colab");
  expect(sent.some(request => request.path.startsWith("/api/colab"))).toBe(false);
});

test("a failed status read offers retry without treating the proxy as unsupported", async () => {
  proxy.statusFailure = 503;
  proxy.accounts = [{ ...FIRST }];
  await openPage();
  const row = (await accountRows()).find(candidate => candidate.textContent?.includes("Google Colab"))!;
  expect(row.textContent).toContain("The Google Colab status could not be read.");
  await click("Log in", row);
  expect(sent.some(request => request.path === "/api/colab")).toBe(false);
  delete proxy.statusFailure;
  await click("Retry", host.querySelector(".pws-detail")!);
  await shows("Google accounts");
  await shows(FIRST.email);
  expect(changes()).toEqual([]);
});

test("the sign-in is found under Add provider, and its card starts with the client file", async () => {
  proxy.client = "none";
  await openPage();
  // Nothing of the feature is asked for a user who never opens it.
  expect(host.querySelector(".pws-rail")?.textContent ?? "").not.toContain("Google Colab");
  const row = (await accountRows()).find(candidate => candidate.textContent?.includes("Google Colab"))!;
  expect(sent.some(request => request.path.startsWith("/api/colab"))).toBe(false);
  await click("Log in", row);
  await shows("One-time setup");
  expect(page()).not.toContain("Sign in with Google");
  expect([...doc().querySelectorAll(".colab-steps a")].map(link => link.getAttribute("href"))).toEqual([
    "https://console.cloud.google.com/auth/overview/personal", "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
  ]);

  const pick = async (text: string, unreadable = false) => {
    const input = doc().querySelector("input[type=file]") as HTMLInputElement;
    const file = new win.File([text], "client.json");
    if (unreadable) file.text = async () => { throw new Error("fake-secret"); };
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event); });
    return input;
  };
  const picker = await pick(CLIENT_FILE, true);
  await shows("Could not read the client file.");
  expect(picker.disabled).toBe(false);
  expect(changes()).toEqual([]);
  await pick('{"web":{}}');
  await shows("This is not a Google client file");
  await pick(CLIENT_FILE);
  await shows("Sign in with Google");
  expect(changes()).toMatchObject([{ body: { clientFile: '{"web":{}}' } }, { method: "PUT", path: "/api/colab/client", body: { clientFile: CLIENT_FILE } }]);
  // The file's text goes to that one route and nowhere else.
  expect(sent.filter(request => request.text.includes("fake-secret"))).toHaveLength(1);
  expect(win.document.documentElement.outerHTML).not.toContain("fake-secret");
  expect(JSON.stringify({ ...win.localStorage, ...win.sessionStorage })).not.toContain("fake-secret");
});

test("signing in with another account saves it and leaves the one in use", async () => {
  proxy.accounts = [{ ...FIRST }];
  await openSavedCard();
  await click("Add account");
  await until("the wait for the browser", () => doc().querySelector(".pwi-auth-wait"));
  expect(changes()).toMatchObject([{ method: "POST", path: "/api/oauth/login", body: { provider: "google-colab", addAccount: true } }]);
  expect(page()).toContain("lets in only the account that made it");
  proxy.accounts.push({ ...SECOND });
  proxy.flow = { status: "complete" };
  await shows("s***@example.test is saved. The account in use did not change.");
  expect(doc().querySelector("[aria-current=true]")?.textContent).toContain("f***@example.test");
  expect(changes()).toHaveLength(1);

  // One click, and nothing asks back. The plan of the other account goes at once, before Google answers.
  await shows("Plan and hardware");
  const google = Promise.withResolvers<void>();
  proxy.google = google.promise;
  await click("Use this account — s***@example.test");
  await shows("Now using s***@example.test.");
  expect(page()).not.toContain("Plan and hardware");
  google.resolve();
  await shows("Plan and hardware");
  expect(changes().at(-1)).toMatchObject({ method: "PUT", path: "/api/oauth/accounts/active", body: { provider: "google-colab", accountId: "b2" } });
  expect(doc().querySelector("[aria-current=true]")?.textContent).toContain("s***@example.test");
});

test("a late manual refresh cannot undo the account switch", async () => {
  proxy.accounts = [{ ...FIRST }, { ...SECOND }];
  await openSavedCard();
  const held = Promise.withResolvers<void>();
  proxy.holdAccounts = held.promise;
  await click("Refresh", host.querySelector(".colab-card")!);
  delete proxy.holdAccounts;
  await click("Use this account — s***@example.test");
  await shows("Now using s***@example.test.");
  await act(async () => { held.resolve(); });
  expect(doc().querySelector("[aria-current=true]")?.textContent).toContain(SECOND.email);
});

test("a paste response belongs only to the sign-in that submitted it", async () => {
  proxy.accounts = [{ ...FIRST }];
  await openSavedCard();
  const draft = async (value: string) => {
    await click("Add account");
    const field = doc().querySelector<HTMLInputElement>(".login-hint-paste-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    return field;
  };
  const held = Promise.withResolvers<void>();
  proxy.holdPaste = held.promise;
  await draft("first");
  await click("Submit");
  await click("Cancel", host.querySelector(".pwi-auth-wait")!);
  const current = await draft("second");
  await act(async () => { held.resolve(); });
  expect(current.value).toBe("second");
  expect(page()).not.toContain("Code submitted");
  await click("Submit");
  await shows("Code submitted");
  expect(current.value).toBe("");
});

test("switching to an account whose sign-in has ended says so and renews that one", async () => {
  proxy.accounts = [{ ...FIRST }, { ...SECOND }];
  await openSavedCard();
  proxy.accounts[1]!.needsReauth = true;
  await click("Use this account — s***@example.test");
  await shows("Now using s***@example.test. Google no longer accepts the saved sign-in.");
  await click("Sign in again — s***@example.test");
  expect(changes().at(-1)).toMatchObject({ path: "/api/oauth/login", body: { provider: "google-colab", accountId: "b2", reauth: true } });
  proxy.flow = { status: "error", error: "The time ran out. Start again with: ocx login google-colab", errorCode: "no_pending_login" };
  await shows("Google Colab login timed out");
  expect(doc().querySelector(".pwi-auth-wait")).toBeNull();
});

test("removing the account in use asks once and names the next one", async () => {
  proxy.accounts = [{ ...FIRST }, { ...SECOND }];
  await openSavedCard();
  await click("Remove — f***@example.test");
  await until("the question", () => doc().querySelector("dialog.modal-overlay"));
  expect(actionDialogText(doc())).toContain("Remove f***@example.test?");
  expect(actionDialogText(doc())).toContain("requests a stop for the runtimes it tracks on this account");
  await act(async () => { dismissActionDialog(doc()); });
  expect(changes()).toEqual([]);
  await click("Remove — f***@example.test");
  await until("the question", () => doc().querySelector("dialog.modal-overlay"));
  await act(async () => { acceptActionDialog(doc()); });
  await shows("f***@example.test is removed. Now using s***@example.test.");
  expect(changes()).toMatchObject([{ method: "DELETE", path: "/api/oauth/accounts?provider=google-colab&id=a1" }]);
});

test("the plan, the runtimes and the jobs are shown, and one click stops a runtime", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.runtimes = [runtime("ocx-111111111111", { runningJobs: 1 }), runtime("ocx-222222222222", { variant: "CPU", accelerator: null, highMemory: true })];
  proxy.jobs = [
    { jobId: "1", status: "in_progress", phase: "reattaching", elapsedMs: 61_000, runtime: proxy.runtimes[0] },
    { jobId: "2", status: "in_progress", phase: "a_phase_of_a_newer_proxy", elapsedMs: 1_000, runtime: null },
    { jobId: "3", status: "done", elapsedMs: 5_000, runtime: null },
  ];
  await openSavedCard();
  await shows("Colab Pro");
  expect([...doc().querySelectorAll(".colab-chips .badge")].map(badge => badge.textContent)).toEqual(["Colab Pro", "CPU", "T4", "TPU V6E1"]);
  expect(page()).toContain("Not available to this account: H100");
  expect(page()).toContain("CPU · high memory");
  expect(page()).toContain("Reconnecting to the code");
  expect(doc().querySelectorAll(".pwi-spin-inline")).toHaveLength(2);
  await click("Stop — ocx-222222222222");
  await shows("The runtime is stopped.");
  expect(changes()).toMatchObject([{ method: "DELETE", path: "/api/colab/runtimes/ocx-222222222222" }]);
  expect(page()).not.toContain("ocx-222222222222");
});

test("a confirmed stop reports pending local cleanup without a billing warning", async () => {
  proxy.accounts = [{ ...FIRST }];
  const id = "ocx-999999999999";
  proxy.runtimes = [runtime(id)];
  await openSavedCard();
  proxy.cleanupIncomplete = proxy.localCleanupOnly = true;
  await click(`Stop — ${id}`);
  await shows("retry removing the local record");
  await until("updated alert", () => page().includes("Google confirmed the stop") && !page().includes(id));
  expect(page()).not.toContain("may still use");
  delete proxy.localCleanupOnly;
  await click("Refresh", host.querySelector(".colab-card")!);
  await shows("may still use");
});

test("an unresolved stop survives a switch without naming the removed account", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.cleanupIncomplete = true;
  await openSavedCard();
  await shows("Manage sessions");
  expect(page()).toContain("may still use");
  expect(changes()).toEqual([]);
  delete proxy.cleanupIncomplete;
  await click("Refresh", host.querySelector(".colab-card")!);
  await until("cleanup acknowledged", () => !page().includes("Manage sessions"));
});

test("a signed-out runtime stays visible when the proxy cannot confirm its stop", async () => {
  proxy.cleanupIncomplete = true;
  proxy.runtimes = [runtime("ocx-111111111111")];
  proxy.stopFailure = true;
  await openPage();
  const row = (await accountRows()).find(candidate => candidate.textContent?.includes("Google Colab"))!;
  await click("Log in", row);
  await shows("ocx-111111111111");
  expect(page()).toContain("Manage sessions");
  await click("Stop — ocx-111111111111");
  await shows("Could not confirm that the runtime stopped.");
  expect(page()).not.toContain("The runtime is stopped.");
  expect(button("Stop — ocx-111111111111").disabled).toBe(false);
});

test("a failed stop can be retried after status reports stopping", async () => {
  proxy.accounts = [{ ...FIRST }];
  const id = "ocx-333333333333";
  proxy.runtimes = [runtime(id)];
  proxy.stopFailure = true;
  await openSavedCard();
  proxy.runtimes = [runtime(id, { state: "stopping" })];
  await click(`Stop — ${id}`);
  await shows("Could not confirm that the runtime stopped.");
  await shows("Stopping");
  expect(button(`Stop — ${id}`).disabled).toBe(false);
  proxy.stopFailure = false;
  await click(`Stop — ${id}`);
  await shows("The runtime is stopped.");
  expect(page()).not.toContain(id);
  expect(changes().filter(row => row.method === "DELETE")).toHaveLength(2);
});

test("an unconfirmed stop has an operator action until the stop is acknowledged", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.cleanupIncomplete = true;
  const id = "ocx-444444444444";
  proxy.retiredRuntimes = [{ ...runtime(id, { state: "unknown" }), account: "lab" }];
  proxy.stopFailure = true;
  await openSavedCard();
  await shows("Unconfirmed stops");
  expect(button(`Stop — ${id}`).closest("li")?.textContent).toContain(`lab · ${id}`);
  expect(page()).not.toContain("OpenCodex is running nothing on Colab.");
  await click(`Stop — ${id}`);
  await shows("Could not confirm that the runtime stopped.");
  expect(button(`Stop — ${id}`).disabled).toBe(false);
  proxy.stopFailure = false;
  await click(`Stop — ${id}`);
  await shows("The runtime is stopped.");
  expect(page()).not.toContain(id);
  delete proxy.cleanupIncomplete;
});

test("a runtime of a saved account that is not in use is shown with its account and can be stopped", async () => {
  proxy.accounts = [{ ...FIRST }, { ...SECOND }];
  proxy.savedAccountRuntimes = [{ ...runtime("ocx-333333333333", { runningJobs: 1 }), account: "s***@example.test" }];
  await openSavedCard();
  await shows("In other saved accounts");
  expect(page()).not.toContain("OpenCodex is running nothing on Colab.");
  expect(button("Stop — ocx-333333333333").closest("li")?.textContent).toContain("s***@example.test · ocx-333333333333 · Running jobs: 1");
  await click("Stop — ocx-333333333333");
  await shows("The runtime is stopped.");
  expect(changes()).toMatchObject([{ method: "DELETE", path: "/api/colab/runtimes/ocx-333333333333" }]);
  expect(page()).not.toContain("ocx-333333333333");
  await shows("OpenCodex is running nothing on Colab.");
});

test("a provider that a user named google-colab keeps its own page", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.providers = { "google-colab": { adapter: "openai-chat", baseUrl: "https://notebook.example.test/v1", authMode: "key", hasApiKey: true } };
  await openPage();
  await until("the provider's row", () => host.querySelector(".pws-rail [role=option]"));
  expect(host.querySelectorAll(".pws-rail [role=option]")).toHaveLength(1);
  await act(async () => { (host.querySelector(".pws-rail [role=option]") as HTMLElement).click(); });
  await shows("https://notebook.example.test/v1");
  expect(host.querySelector(".colab-card")).toBeNull();
  expect(sent.some(request => request.path === "/api/colab")).toBe(false);
});

test("disconnecting one client shows that its shared Colab entry remains", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.clients = [
    { id: "workbuddy", label: "WorkBuddy", detected: true, state: "connected", shared: true },
    { id: "workbuddy-ai", label: "WorkBuddy AI", detected: true, state: "connected", shared: true },
  ];
  await openSavedCard();
  await click("Disconnect — WorkBuddy");
  await shows("A shared file still connects WorkBuddy to Colab");
  expect(page()).not.toContain("WorkBuddy is disconnected.");
  expect(proxy.clients[1]!.state).toBe("connected");
  await until("the remaining registration has its own row", () => !proxy.clients[1]!.shared && sent.filter(r => r.path === "/api/colab/clients").length >= 2);
  await click("Disconnect — WorkBuddy AI");
  await shows("WorkBuddy AI is disconnected.");
  await until("the shared entry is gone from both rows", () => !page().includes("A shared file still connects WorkBuddy"));
  expect(page()).not.toContain("A shared file still connects WorkBuddy to Colab");
});

test("the switch for agents, the clients and the limits save what the user chose", async () => {
  proxy.accounts = [{ ...FIRST }];
  await openSavedCard();
  await shows("Not found on this computer: Qoder");
  const access = doc().querySelector("[role=switch]") as HTMLElement;
  expect(access.getAttribute("aria-checked")).toBe("true");
  await act(async () => { access.click(); });
  await until("the switch is off", () => doc().querySelector("[role=switch]")?.getAttribute("aria-checked") === "false");

  await click("Connect — Codex");
  await shows("Codex is connected. Restart it or open a new session");
  await click("Disconnect — Codex");
  await shows("Codex is disconnected.");
  // An entry that OpenCodex did not write stays as it is.
  expect(page()).toContain("Has another opencodex-colab entry");
  expect([...doc().querySelectorAll("button")].filter(candidate => candidate.getAttribute("aria-label")?.endsWith("OpenCode"))).toEqual([]);

  expect(doc().querySelector(".colab-limits")?.textContent).toContain("Concurrent runtimes per account");
  const [runtimes, minutes] = [...doc().querySelectorAll(".colab-limits input")] as HTMLInputElement[];
  expect([runtimes!.value, minutes!.value]).toEqual(["", ""]);
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(runtimes, value);
      runtimes!.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  await type("0");
  expect(button("Save").disabled).toBe(true);
  await type("2");
  await act(async () => { button("Save").form!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await shows("The limits are saved.");
  expect(changes().map(({ method, path, body }) => [method, path, body])).toEqual([
    ["PUT", "/api/colab/settings", { agentAccess: false }],
    ["PUT", "/api/colab/clients/codex", undefined],
    ["DELETE", "/api/colab/clients/codex", undefined],
    ["PUT", "/api/colab/settings", { limits: { maxRuntimes: 2, maxRuntimeMinutes: null } }],
  ]);
});

test("a switched-off Colab API shows the page that turns it on", async () => {
  proxy.accounts = [{ ...FIRST }];
  proxy.problem = { code: "api_not_enabled", message: "off", enableUrl: "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com?project=1" };
  await openSavedCard();
  await shows("The Colab API is still off in your Google project.");
  expect(doc().querySelector(".colab-problem a")?.getAttribute("href")).toBe(String(proxy.problem.enableUrl));
});

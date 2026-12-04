import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import Providers from "../src/pages/Providers";

/**
 * Kiro has no browser OAuth. Add Provider → Accounts → kiro → Log in used to run the generic login,
 * which only imports a local kiro-cli token or asks for a pasted one, so a remote dashboard had no
 * way to sign in. It must open the same sign-in chooser as the provider workspace, and only the
 * chooser's Kiro CLI choice may fall back to the generic login.
 */

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
const API_BASE = "/providers-kiro-account-login";

let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let host: HTMLElement;
let root: Root | null;
let posts: Array<{ path: string; body: Record<string, unknown> }>;

async function flush(): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  clearClientResourceStoresForTests();
  jest.useFakeTimers({ now: 1_700_000_000_000 });
  testWindow = new Window({ url: "http://localhost/#providers" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  posts = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if ((init?.method ?? "GET") === "POST") {
        posts.push({ path: url.pathname.slice(API_BASE.length), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ url: "", instructions: "No kiro-cli token found." });
      }
      if (url.pathname === `${API_BASE}/api/config`) return Response.json({ port: 10100, defaultProvider: "kiro", providers: {} });
      if (url.pathname === `${API_BASE}/api/oauth/providers`) return Response.json({ providers: ["kiro"] });
      if (url.pathname === `${API_BASE}/api/oauth/status`) return Response.json({ loggedIn: false });
      if (url.pathname === `${API_BASE}/api/provider-presets`) return Response.json({ providers: [] });
      if (url.pathname === `${API_BASE}/api/provider-quotas`) return Response.json({ reports: [] });
      if (url.pathname === `${API_BASE}/api/usage`) return Response.json({ providers: [], models: [] });
      if (url.pathname === `${API_BASE}/api/selected-models`) return Response.json({ models: {} });
      return Response.json({});
    },
  });
  host = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(host as never);
  root = null;
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  jest.useRealTimers();
  clearClientResourceStoresForTests();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  await testWindow.happyDOM?.close?.();
});

function buttonWithText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(scope.querySelectorAll("button")).find(candidate => candidate.textContent?.trim() === text);
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

async function openKiroFromAccountsTab(): Promise<HTMLDialogElement> {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Providers apiBase={API_BASE} /></LanguageProvider>);
  });
  await flush();
  await flush();
  await act(async () => { buttonWithText(host, "Add Provider").click(); });
  await flush();
  await act(async () => { buttonWithText(testWindow.document, "Accounts").click(); });
  await flush();
  const kiroRow = Array.from(testWindow.document.querySelectorAll(".provider-catalog-account-row"))
    .find(row => row.textContent?.toLowerCase().includes("kiro"));
  expect(kiroRow).toBeTruthy();
  await act(async () => { buttonWithText(kiroRow!, "Log in").click(); });
  await flush();
  const dialog = testWindow.document.querySelector("dialog.kiro-device-dialog") as unknown as HTMLDialogElement | null;
  expect(dialog).toBeTruthy();
  return dialog!;
}

test("Accounts-tab Kiro login opens the sign-in chooser instead of the token-paste login", async () => {
  const dialog = await openKiroFromAccountsTab();
  for (const method of ["Kiro CLI", "Google", "GitHub"]) buttonWithText(dialog, method);
  expect(posts.filter(post => post.path === "/api/oauth/login")).toEqual([]);
});

test("the chooser's Kiro CLI choice closes it and runs the generic Kiro login", async () => {
  const dialog = await openKiroFromAccountsTab();
  await act(async () => { buttonWithText(dialog, "Kiro CLI").click(); });
  await flush();
  await flush();
  expect(testWindow.document.querySelector("dialog.kiro-device-dialog")).toBeNull();
  expect(posts.filter(post => post.path === "/api/oauth/login").map(post => post.body.provider)).toEqual(["kiro"]);
});

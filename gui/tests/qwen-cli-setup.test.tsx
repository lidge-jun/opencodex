import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import QwenCliSetup from "../src/components/provider-workspace/QwenCliSetup";
import { LanguageProvider } from "../src/i18n/provider";
import { usesQwenCli } from "../src/provider-workspace/qwen-cli";
import { QWEN_CLOUD_PAYG_BASE_URL, QWEN_CLOUD_TOKEN_PLAN_BASE_URL } from "../../src/providers/base-url-choices";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
let mounts = 0;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previous;
  testWindow = new Window({ url: "http://localhost/#providers" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  for (const [key, value] of Object.entries({
    document: testWindow.document, window: testWindow, navigator: testWindow.navigator,
    localStorage: testWindow.localStorage, sessionStorage: testWindow.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true,
  })) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  testWindow.close();
  for (const key of globals) {
    const descriptor = previous[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

type Status = Record<string, unknown>;

/** Renders the panel against a server that moves to `after[action]` when an action is posted. */
async function mount(initial: Status, after: Record<string, Status> = {}, options: {
  readOnly?: boolean;
  onRefreshQuota?: () => Promise<boolean>;
  /** GET bodies after the first. A rejected POST leaves the previous body in place. */
  poll?: Status[];
  failPost?: boolean;
} = {}) {
  const posted: string[] = [];
  const polls = [...(options.poll ?? [])];
  let status = initial;
  let served = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const { action } = JSON.parse(String(init.body)) as { action: string };
      posted.push(action);
      if (options.failPost) return new Response("no", { status: 500 });
      status = after[action] ?? status;
    } else if (served && polls.length > 0) status = polls.shift()!;
    served = true;
    return new Response(JSON.stringify(status), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const { createRoot } = await import("react-dom/client");
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  mounts += 1;
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><QwenCliSetup apiBase={`http://proxy-${mounts}.test`} readOnly={options.readOnly === true}
      {...(options.onRefreshQuota ? { onRefreshQuota: options.onRefreshQuota } : {})} /></LanguageProvider>);
  });
  await act(async () => { await Bun.sleep(10); });
  return posted;
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
  if (!found) throw new Error(`no button: ${label}`);
  return found as HTMLButtonElement;
}

async function click(label: string): Promise<void> {
  await act(async () => { button(label).click(); await Bun.sleep(10); });
}

const absent = { installed: false, installing: false, starting: false, signedIn: null, version: "1.9.0" };
const signedOut = { installed: true, installing: false, starting: false, signedIn: false, version: "1.9.0" };
const url = "https://account.qwencloud.com/sso/approve";

test("offers the install, then the sign-in link, without a terminal", async () => {
  const posted = await mount(absent, {
    install: signedOut,
    login: { ...signedOut, pending: { url, expiresAt: Date.now() + 300_000 } },
    cancel: signedOut,
  });
  await click("Install CLI");
  await click("Sign in to Qwen Cloud");
  expect(container.querySelector(`a[href="${url}"]`)).not.toBeNull();
  await click("Cancel");
  expect(button("Sign in to Qwen Cloud")).toBeDefined();
  expect(posted).toEqual(["install", "login", "cancel"]);
});

test("a signed-in CLI offers sign-out and failures are shown", async () => {
  const posted = await mount(
    { ...signedOut, signedIn: true },
    { logout: { ...signedOut, error: "logout_failed" } },
  );
  await click("Sign out");
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Sign-out failed.");
  expect(posted).toEqual(["logout"]);
});

test("polls from installing to signed out without another click", async () => {
  await mount(absent, { install: { ...absent, installing: true } }, { poll: [{ ...absent, installing: true }, signedOut] });
  await click("Install CLI");
  expect(container.textContent).toContain("Installing");
  const deadline = Date.now() + 4_000;
  while (!container.textContent?.includes("Sign in to Qwen Cloud")) {
    if (Date.now() > deadline) throw new Error("install poll did not finish");
    await act(async () => { await Bun.sleep(50); });
  }
  expect(button("Sign in to Qwen Cloud")).toBeDefined();
});

test("a lost login response is cleared once refresh reads the link", async () => {
  await mount(signedOut, {}, { failPost: true, poll: [{ ...signedOut, pending: { url, expiresAt: Date.now() + 300_000 } }] });
  await click("Sign in to Qwen Cloud");
  expect(container.textContent).toContain("Network error");
  await click("Refresh");
  await act(async () => { await Bun.sleep(10); });
  expect(container.textContent).not.toContain("Network error");
  expect(container.querySelector(`a[href="${url}"]`)).not.toBeNull();
});

test("refreshes quota when a remount is already signed in and when sign-in completes", async () => {
  let refreshes = 0;
  const onRefreshQuota = async () => { refreshes += 1; return true; };
  await mount({ ...signedOut, signedIn: true }, {}, { onRefreshQuota });
  expect(refreshes).toBe(1);
  await mount(signedOut, { login: { ...signedOut, signedIn: true } }, { onRefreshQuota });
  expect(refreshes).toBe(1);
  await click("Sign in to Qwen Cloud");
  expect(refreshes).toBe(2);
});

test("a Remote Link child explains that setup belongs on the Home", async () => {
  await mount(absent, {}, { readOnly: true });
  expect(container.textContent).toContain("Remote Link child");
  expect(container.querySelector("button")).toBeNull();
});

test("appears only for the Token Plan destination of a key provider", () => {
  expect(usesQwenCli({ baseUrl: `${QWEN_CLOUD_TOKEN_PLAN_BASE_URL}/`, authMode: "key" })).toBe(true);
  expect(usesQwenCli({ baseUrl: QWEN_CLOUD_PAYG_BASE_URL })).toBe(false);
  expect(usesQwenCli({ baseUrl: QWEN_CLOUD_TOKEN_PLAN_BASE_URL, authMode: "oauth" })).toBe(false);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useEffect, useRef } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import KiroDeviceLoginDialog from "../src/components/KiroDeviceLoginDialog";
import { kiroVerificationLink } from "../src/kiro-device-login-helpers";
import { useKiroDeviceLogin } from "../src/components/use-kiro-device-login";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import type { ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import { en } from "../src/i18n/en";
import { chooseOption, selectTrigger } from "./helpers/custom-select";
import { interpolate, type TFn } from "../src/i18n/shared";
import { oauthLabel } from "../src/pages/providers-shared";
import { useProvidersOAuth } from "../src/pages/use-providers-oauth";
import {
  finalizeKiroDeviceFlow, readKiroDeviceStatus, subscribeKiroDeviceFinal,
} from "../src/kiro-device-login-finalizer";
import { captureApiTarget, configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null;
let requests: { url: string; init?: RequestInit }[];
let responder: (url: string, init?: RequestInit) => Promise<Response>;
let ticks: (() => void)[];
let settled: string[];
let closed: number;
let flowCounter = 0;
let flowId = "";
const view = (state: string, extra: Record<string, unknown> = {}) => ({ flowId, method: "builder-id", state, expiresAt: Date.now() + 60_000, userCode: "ABCD-1234", verificationUri: "https://kiro.dev/verify", ...extra });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const pollDelay = () => new Promise<void>(resolve => { ticks.push(resolve); });
const flush = async () => { await act(async () => { await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); }); };

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previous;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document }, window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator }, localStorage: { configurable: true, value: win.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  Object.defineProperty(win.HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.setAttribute("open", ""); } });
  Object.defineProperty(win.HTMLDialogElement.prototype, "close", { configurable: true, value() { this.removeAttribute("open"); } });
  requests = []; ticks = []; settled = []; closed = 0; root = null; flowId = `flow-${++flowCounter}`;
  responder = async (url, init) => {
    if (url.endsWith("/api/oauth/login") && init?.method === "POST") return json(view("pending"));
    if (url.includes("/api/oauth/status?")) return json(view("done"));
    if (url.endsWith("/api/oauth/login/cancel")) return json(view("cancelled"));
    return json({});
  };
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (url: string, init?: RequestInit) => {
    requests.push({ url, init }); return responder(url, init);
  } });
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); root = null; });
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  await win.happyDOM.close();
});

async function mountDialog(delay: (ms: number, signal: AbortSignal) => Promise<void> = pollDelay) {
  const { createRoot } = await import("react-dom/client");
  const triggerRef = createRef<HTMLButtonElement>();
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><button ref={triggerRef}>Trigger</button><KiroDeviceLoginDialog
      apiBase="" triggerRef={triggerRef} addAccount={false} busy={false} onCli={() => {}}
      onClose={() => { closed++; }} onSettled={(_, outcome) => { settled.push(outcome); }} pollDelay={delay} /></LanguageProvider>);
  });
}
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
  expect(button).toBeTruthy();
  await act(async () => { button!.dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
  await flush();
}
async function start() { await click("Builder ID"); expect(requests.find(r => r.url.endsWith("/api/oauth/login"))?.init?.body).toBe(JSON.stringify({ provider: "kiro", method: "builder-id" })); }
async function tick() { expect(ticks.length).toBeGreaterThan(0); await act(async () => { ticks.shift()!(); }); await flush(); }
async function iamInput(portal = "https://example.awsapps.com/start", region = "eu-west-1") {
  const inputs = host.querySelectorAll(".kiro-iam-form input");
  await act(async () => {
    for (const [index, value] of [portal, region].entries()) {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(inputs[index], value);
      inputs[index]!.dispatchEvent(new win.Event("input", { bubbles: true }));
    }
  });
}
async function submitIamForm() {
  await act(async () => { host.querySelector(".kiro-iam-form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
}
function expectCancelBeforeStatus() {
  const cancelIndex = requests.findIndex(r => r.url.endsWith("/api/oauth/login/cancel")
    && JSON.parse(String(r.init?.body)).flowId === flowId);
  const statusIndex = requests.findIndex(r => r.url.includes(`/api/oauth/status?provider=kiro&flowId=${flowId}`));
  expect(cancelIndex).toBeGreaterThanOrEqual(0);
  expect(statusIndex).toBeGreaterThan(cancelIndex);
}

test("chooser starts native login, shows code and safe link, then confirms done", async () => {
  await mountDialog(); await start();
  expect(host.textContent).toContain("ABCD-1234");
  expect(host.querySelector('a[href="https://kiro.dev/verify"]')?.getAttribute("target")).toBe("_blank");
  await tick();
  expect(settled).toEqual(["added"]);
  expect(host.textContent).toContain("Kiro account added");
  // Finished flows offer Close; there is nothing left to cancel.
  const labels = [...host.querySelectorAll("button")].map(item => item.textContent?.trim());
  expect(labels).toContain("Close");
  expect(labels).not.toContain("Cancel");
});

test("a success carrying a warning stays open and offers Close, not Cancel", async () => {
  responder = async url => url.endsWith("/api/oauth/login") ? json(view("pending")) : json(view("done", { warning: "duplicate_profile_arn" }));
  await mountDialog(); await start(); await tick();
  expect(closed).toBe(0);
  expect(host.textContent).toContain("already in the account list");
  const labels = [...host.querySelectorAll("button")].map(item => item.textContent?.trim());
  expect(labels).toContain("Close");
  expect(labels).not.toContain("Cancel");
});

test("IAM region starts empty and suggests AWS regions without limiting the field to them", async () => {
  await mountDialog(); await click("AWS IAM Identity Center");
  const region = host.querySelector<HTMLInputElement>('input[id$="-region"]')!;
  expect(region.value).toBe("");
  const options = [...host.querySelectorAll(`datalist[id="${region.getAttribute("list")}"] option`)];
  expect(options.some(option => option.getAttribute("value") === "eu-central-1")).toBe(true);
  await iamInput("https://example.awsapps.com/start", "eu-west-9"); await submitIamForm();
  expect(JSON.parse(String(requests[0]!.init?.body)).region).toBe("eu-west-9");
});

test("an Identity Center access portal is a link only on an IAM flow", async () => {
  const portal = "https://d-1234567890.awsapps.com/start/#/device?user_code=ABCD-1234";
  responder = async url => url.endsWith("/api/oauth/login") ? json(view("pending", { method: "iam-identity-center", verificationUriComplete: portal })) : json(view("cancelled"));
  await mountDialog(); await click("AWS IAM Identity Center"); await iamInput(); await submitIamForm();
  expect(host.querySelector(`a[href="${portal}"]`)).not.toBeNull();
  expect(host.textContent).not.toContain("Unexpected verification host");
  expect(kiroVerificationLink(portal)).toBeNull();
  expect(kiroVerificationLink("https://d-1234567890.awsapps.com/other", "iam-identity-center")).toBeNull();
});

test("IAM collects portal and region before starting and accepts regional AWS verification links", async () => {
  responder = async url => url.endsWith("/api/oauth/login") ? json(view("pending", {
    method: "iam-identity-center", verificationUri: "https://device.sso.eu-west-1.amazonaws.com/",
  })) : json(view("done", { method: "iam-identity-center" }));
  await mountDialog(); await click("AWS IAM Identity Center");
  expect(requests).toHaveLength(0);
  expect(host.querySelector('label[for$="-portal"]')?.textContent).toBe("AWS access portal URL");
  await iamInput(); await submitIamForm();
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
    provider: "kiro", method: "iam-identity-center", startUrl: "https://example.awsapps.com/start", region: "eu-west-1",
  });
  expect(host.querySelector('a[href="https://device.sso.eu-west-1.amazonaws.com/"]')).not.toBeNull();
  await tick();
  expect(settled).toEqual(["added"]);
});

test("invalid IAM portal or region is explained without sending a login request", async () => {
  await mountDialog(); await click("AWS IAM Identity Center");
  await iamInput("https://evil.test/start", "eu-west-1.evil.test"); await submitIamForm();
  expect(requests).toHaveLength(0);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("valid AWS region");
  await click("Back");
  expect(host.textContent).toContain("Builder ID");
});

test.each(["portal", "region"])("editing the IAM %s clears stale validation feedback", async field => {
  await mountDialog(); await click("AWS IAM Identity Center");
  await iamInput("https://evil.test/start", "invalid-region"); await submitIamForm();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  const input = host.querySelector<HTMLInputElement>(`input[id$="-${field}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input,
      field === "portal" ? "https://example.awsapps.com/start" : "eu-west-1");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[aria-invalid="true"]')).toBeNull();
  expect(host.querySelector("input[aria-describedby]")).toBeNull();
  await submitIamForm();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(requests).toHaveLength(0);
});

test("IAM profile selection sends the server-offered ARN and completes only once", async () => {
  const profiles = [
    { arn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/team", name: "Team profile", region: "us-east-1" },
    { arn: "arn:aws:codewhisperer:eu-central-1:123456789012:profile/europe", name: "European profile", region: "eu-central-1" },
  ];
  const choosing = view("select-profile", { method: "iam-identity-center", profiles });
  responder = async (url, init) => {
    if (url.endsWith("/api/oauth/login")) {
      const body = JSON.parse(String(init?.body));
      return json(body.profileArn ? view("done", { method: "iam-identity-center" }) : view("pending", { method: "iam-identity-center" }));
    }
    return json(choosing);
  };
  await mountDialog(); await click("AWS IAM Identity Center"); await iamInput(); await submitIamForm(); await tick();
  expect(host.textContent).toContain("Choose a Kiro profile");
  expect(settled).toEqual([]);
  await chooseOption(selectTrigger(host, "[role=combobox]"), profiles[1]!.arn);
  await submitIamForm();
  const posts = requests.filter(request => request.url.endsWith("/api/oauth/login"));
  expect(JSON.parse(String(posts[1]!.init?.body))).toEqual({ provider: "kiro", flowId, profileArn: profiles[1]!.arn });
  expect(host.textContent).toContain("Kiro account added");
  expect(settled).toEqual(["added"]);
});

test("unknown verification host is copyable text, not a link; warning is visible", async () => {
  responder = async url => url.endsWith("/api/oauth/login") ? json(view("pending", { verificationUri: "https://x.awsapps.com/", warning: "duplicate_profile_arn" })) : json(view("cancelled"));
  await mountDialog(); await start();
  expect(host.querySelector('a[href*="awsapps"]')).toBeNull();
  expect(host.textContent).toContain("https://x.awsapps.com/");
  expect(host.textContent).toContain("already in the account list");
});

test("lost terminal reply becomes neutral and refreshes roster", async () => {
  responder = async url => url.includes("/api/oauth/status?") ? json({ error: "unknown login flow" }, 404) : json(view("pending"));
  await mountDialog(); await start(); await tick();
  expect(settled).toEqual(["ended"]);
  expect(host.textContent).toContain("Check the account list");
});

test("cancel posts flowId and provisional done is finalized by status", async () => {
  responder = async url => url.endsWith("/api/oauth/login/cancel") ? json(view("done")) : url.includes("/api/oauth/status?") ? json(view("done")) : json(view("pending"));
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start(); await click("Cancel");
  expect(JSON.parse(String(requests.find(r => r.url.endsWith("/api/oauth/login/cancel"))?.init?.body))).toEqual({ provider: "kiro", flowId });
  await flush();
  expect(received).toEqual(["added"]);
  unsubscribe();
});

test("provisional cancel done followed by failed status reports failure", async () => {
  responder = async url => url.endsWith("/api/oauth/login/cancel") ? json(view("done")) : url.includes("/api/oauth/status?") ? json(view("failed")) : json(view("pending"));
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start(); await click("Cancel"); await flush();
  expect(received).toEqual(["failed"]);
  unsubscribe();
});

test("close during unresolved start cancels returned flow", async () => {
  const pending = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login") ? pending.promise : json(view("cancelled"));
  await mountDialog(); await click("Builder ID"); await click("Cancel");
  await act(async () => { pending.resolve(json(view("pending"))); }); await flush();
  expect(requests.some(r => r.url.endsWith("/api/oauth/login/cancel"))).toBe(true);
});

test("rapid starts create one request; Escape cancels", async () => {
  const pending = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login") ? pending.promise : json(view("cancelled"));
  await mountDialog(); await click("Builder ID");
  const dialog = host.querySelector("dialog")!;
  await act(async () => { dialog.dispatchEvent(new win.Event("cancel", { cancelable: true, bubbles: true })); });
  await act(async () => { pending.resolve(json(view("pending"))); }); await flush();
  expect(closed).toBe(1);
  expect(requests.filter(r => r.url.endsWith("/api/oauth/login"))).toHaveLength(1);
});

test("panel Kiro Login offers CLI method, while other providers keep old login", async () => {
  const { createRoot } = await import("react-dom/client");
  const calls: string[] = [];
  const handlers: ProviderAuthHandlers = {
    onLogin: (provider, add) => { calls.push(`${provider}:${Boolean(add)}`); }, onLogout: () => {}, onReauth: () => {},
    onSwitchAccount: () => {}, onRemoveAccount: () => {}, onAddApiKey: async () => true,
    onSwitchApiKey: () => {}, onRemoveApiKey: () => {}, onEditAlias: () => {},
  };
  const item = (name: string): WorkspaceItem => ({ name, adapter: name, baseUrl: "https://example.com", authMode: "oauth" });
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><ProviderAuthPanel item={item("kiro")} apiBase="" authHandlers={handlers} /></LanguageProvider>); });
  await click("Login"); expect(host.textContent).toContain("Builder ID"); await click("Kiro CLI");
  expect(calls).toEqual(["kiro:false"]);
  await act(async () => { root!.render(<LanguageProvider><ProviderAuthPanel item={item("claude")} apiBase="" authHandlers={handlers} /></LanguageProvider>); });
  await click("Login"); expect(calls).toEqual(["kiro:false", "claude:false"]);
});

test("unmount during an unresolved start cancels the returned flow", async () => {
  const pending = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login") ? pending.promise : json(view("cancelled"));
  await mountDialog(); await click("Builder ID");
  await act(async () => { root!.unmount(); root = null; });
  await act(async () => { pending.resolve(json(view("pending"))); }); await flush();
  expect(requests.some(r => r.url.endsWith("/api/oauth/login/cancel") && String(r.init?.body).includes(flowId))).toBe(true);
});

test("a pending status reply arriving after cancel cannot reopen the dialog", async () => {
  const pending = deferred<Response>();
  responder = async url => url.includes("/api/oauth/status?") ? pending.promise : url.endsWith("/api/oauth/login/cancel") ? json(view("cancelled")) : json(view("pending"));
  await mountDialog(); await start();
  await act(async () => { ticks.shift()!(); });
  await click("Cancel");
  await act(async () => { pending.resolve(json(view("pending"))); }); await flush();
  expect(host.textContent).not.toContain("Enter this code on the verification page");
  expect(settled).toEqual([]);
});

test("closing chooser returns focus to the trigger", async () => {
  const { createRoot } = await import("react-dom/client");
  const handlers: ProviderAuthHandlers = {
    onLogin: () => {}, onLogout: () => {}, onReauth: () => {}, onSwitchAccount: () => {}, onRemoveAccount: () => {},
    onAddApiKey: async () => true, onSwitchApiKey: () => {}, onRemoveApiKey: () => {}, onEditAlias: () => {},
  };
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><ProviderAuthPanel
    item={{ name: "kiro", adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth" }}
    apiBase="" authHandlers={handlers} /></LanguageProvider>); });
  await click("Login"); await click("Cancel");
  expect((win.document.activeElement as HTMLElement).textContent?.trim()).toBe("Login");
});

test("finalizer failed subscriber reloads accounts and shows failure without success reveal", async () => {
  const { createRoot } = await import("react-dom/client");
  const notices: { text: string; ok: boolean }[] = [];
  let reloads = 0;
  let reveals = 0;
  let handler: ((provider: string, outcome: "added" | "ended" | "failed") => Promise<void>) | undefined;
  const t: TFn = (key, vars) => interpolate(en[key], vars);
  function Harness() {
    const aliveRef = useRef(true);
    const oauth = useProvidersOAuth({
      apiBase: "", t, aliveRef, accountSets: {}, setAccountSets: () => {}, setBusy: () => {}, setStatus: () => {},
      setLoginInfo: () => {}, setOauthStatus: () => {}, notify: (text, ok) => { notices.push({ text, ok }); },
      fetchConfig: async () => {}, fetchOauth: async () => {}, fetchAccountSets: async () => { reloads++; },
      fetchProviderQuotas: async () => {}, bumpModelsRefresh: () => {}, onLoginSettled: () => { reveals++; },
    });
    useEffect(() => { handler = oauth.onNativeLoginSettled; });
    return null;
  }
  await act(async () => { root = createRoot(host); root.render(<Harness />); });
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => { void handler?.("kiro", outcome); });
  responder = async url => url.includes("/api/oauth/status?") ? json(view("failed")) : json({});
  await act(async () => { await finalizeKiroDeviceFlow("", flowId, Date.now() + 10_000); });
  await flush();
  expect(reloads).toBe(1);
  expect(reveals).toBe(0);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.ok).toBe(false);
  expect(notices[0]?.text).toContain("login error");
  unsubscribe();
});

test("Kiro row chips render only exclusions not already shown by health", async () => {
  const { createRoot } = await import("react-dom/client");
  const handlers: ProviderAuthHandlers = {
    onLogin: () => {}, onLogout: () => {}, onReauth: () => {}, onSwitchAccount: () => {}, onRemoveAccount: () => {},
    onAddApiKey: async () => true, onSwitchApiKey: () => {}, onRemoveApiKey: () => {}, onEditAlias: () => {},
  };
  const accounts = [
    { id: "suspended", active: true, autoSelectable: false, skipReason: "suspended" as const },
    { id: "quota", active: false, autoSelectable: false, skipReason: "quota_exhausted" as const },
    { id: "reauth", active: false, autoSelectable: false, skipReason: "needs_reauth" as const, needsReauth: true },
    { id: "cooldown", active: false, autoSelectable: false, skipReason: "cooldown" as const, health: { status: "cooldown" as const } },
  ];
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><ProviderAuthPanel
    item={{ name: "kiro", adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", authMode: "oauth" }}
    apiBase="" authHandlers={handlers} accounts={accounts} /></LanguageProvider>); });
  expect(host.textContent).toContain("Not auto-selected: suspended");
  expect(host.textContent).toContain("Not auto-selected: quota exhausted");
  expect(host.textContent).not.toContain("Not auto-selected: cooling down");
  expect(host.querySelectorAll(".badge-amber").length).toBeGreaterThan(0);
});

test("start errors stay visible without exposing server error data", async () => {
  responder = async url => url.endsWith("/api/oauth/login") ? json({ error: "internal detail" }, 409) : json(view("cancelled"));
  await mountDialog(); await click("Builder ID");
  expect(host.textContent).toContain("Could not start Kiro sign-in");
  expect(host.textContent).not.toContain("internal detail");
});

test("manual review warning is shown without retaining unknown response fields", async () => {
  responder = async url => url.endsWith("/api/oauth/login") ? json(view("pending", { warning: "manual_review_required", token: "private" })) : json(view("cancelled"));
  await mountDialog(); await start();
  expect(host.textContent).toContain("Manual review may be needed");
  expect(host.textContent).not.toContain("private");
});

test("cancel 404 produces neutral ended outcome", async () => {
  responder = async url => url.endsWith("/api/oauth/login/cancel") || url.includes("/api/oauth/status?")
    ? json({ error: "unknown login flow" }, 404) : json(view("pending"));
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start(); await click("Cancel"); await flush();
  expect(received).toEqual(["ended"]);
  unsubscribe();
});

test("a terminal status already in flight wins after cancel", async () => {
  const pending = deferred<Response>();
  responder = async url => url.includes("/api/oauth/status?") ? pending.promise
    : url.endsWith("/api/oauth/login/cancel") ? json(view("done")) : json(view("pending"));
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start();
  await act(async () => { ticks.shift()!(); });
  await click("Cancel");
  await act(async () => { pending.resolve(json(view("done"))); }); await flush();
  expect(received).toEqual(["added"]);
  unsubscribe();
});

test("two rapid native starts dispatch only one POST", async () => {
  const { createRoot } = await import("react-dom/client");
  const pending = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login") ? pending.promise : json(view("cancelled"));
  let startLogin: ((method: "builder-id" | "google" | "github") => Promise<void>) | undefined;
  function Harness() {
    const login = useKiroDeviceLogin("", undefined, pollDelay);
    useEffect(() => { startLogin = login.start; });
    return null;
  }
  await act(async () => { root = createRoot(host); root.render(<Harness />); });
  await act(async () => { void startLogin?.("builder-id"); void startLogin?.("github"); });
  expect(requests.filter(r => r.url.endsWith("/api/oauth/login"))).toHaveLength(1);
  await act(async () => { root!.unmount(); root = null; pending.resolve(json(view("pending"))); });
  await flush();
});

test("a hung cancel cannot block detached status reconciliation", async () => {
  const never = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login/cancel") ? never.promise
    : url.includes("/api/oauth/status?") ? json(view("done")) : json(view("pending"));
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start(); await click("Cancel"); await flush();
  expectCancelBeforeStatus();
  expect(received).toEqual(["added"]);
  unsubscribe();
});

test("close during start dispatches cancel before detached status", async () => {
  const pendingStart = deferred<Response>();
  const neverCancel = deferred<Response>();
  responder = async url => url.endsWith("/api/oauth/login") ? pendingStart.promise
    : url.endsWith("/api/oauth/login/cancel") ? neverCancel.promise
      : url.includes("/api/oauth/status?") ? json(view("done")) : json({});
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await click("Builder ID"); await click("Cancel");
  await act(async () => { pendingStart.resolve(json(view("pending"))); }); await flush();
  expectCancelBeforeStatus();
  expect(received).toEqual(["added"]);
  unsubscribe();
});

test("close during a delayed status body transfers its sole reader to the finalizer", async () => {
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  let readingBody = false;
  responder = async url => {
    if (url.includes("/api/oauth/status?")) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
          readingBody = true;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(view("done"))));
          // The terminal JSON is not complete until EOF; close it only after the component unmounts.
        },
      }), { headers: { "Content-Type": "application/json" } });
    }
    return url.endsWith("/api/oauth/login/cancel") ? json(view("cancelled")) : json(view("pending"));
  };
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal("", outcome => received.push(outcome));
  await mountDialog(); await start();
  await act(async () => { ticks.shift()!(); }); await flush();
  expect(readingBody).toBe(true);
  await act(async () => { root!.unmount(); root = null; });
  await flush();
  expect(received).toEqual([]);
  await act(async () => { bodyController.close(); }); await flush();
  expect(settled).toEqual([]);
  expect(received).toEqual(["added"]);
  expect(requests.filter(r => r.url.includes("/api/oauth/status?"))).toHaveLength(1);
  unsubscribe();
});

test("status read deadline covers a body that never reaches EOF", async () => {
  let bodyCancelled = 0;
  responder = async url => url.includes("/api/oauth/status?")
    ? new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(view("done"))));
      },
      cancel() { bodyCancelled++; },
    }), { headers: { "Content-Type": "application/json" } })
    : json({});
  const read = readKiroDeviceStatus("", flowId, 20);
  expect(await read.result).toEqual({ kind: "retry" });
  expect(bodyCancelled).toBe(1);
});

test("status read deadline settles when fetch ignores abort and discards its late body", async () => {
  const pending = deferred<Response>();
  let lateBodyCancelled = 0;
  responder = async url => url.includes("/api/oauth/status?") ? pending.promise : json({});
  const read = readKiroDeviceStatus("", flowId, 20);
  expect(await read.result).toEqual({ kind: "retry" });
  pending.resolve(new Response(new ReadableStream<Uint8Array>({
    cancel() { lateBodyCancelled++; },
  })));
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(lateBodyCancelled).toBe(1);
});

test("the overall finalizer deadline cancels a longer inherited body read", async () => {
  let bodyCancelled = 0;
  responder = async url => url.includes("/api/oauth/status?")
    ? new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(view("done"))));
      },
      cancel() { bodyCancelled++; },
    }), { headers: { "Content-Type": "application/json" } })
    : json({});
  const inherited = readKiroDeviceStatus("", flowId, 45_000);
  const first = finalizeKiroDeviceFlow("", flowId, Date.now() - 59_980, inherited);
  expect(await first).toBe("ended");
  expect(bodyCancelled).toBe(1);
  const afterCleanup = finalizeKiroDeviceFlow("", flowId, Date.now() + 60_000);
  expect(afterCleanup).not.toBe(first);
  expect(await afterCleanup).toBe("ended");
});

test("an already-expired finalizer cancels its inherited read without polling", async () => {
  let bodyCancelled = 0;
  responder = async url => url.includes("/api/oauth/status?")
    ? new Response(new ReadableStream<Uint8Array>({
      cancel() { bodyCancelled++; },
    }))
    : json({});
  const inherited = readKiroDeviceStatus("", flowId, 45_000);
  expect(await finalizeKiroDeviceFlow("", flowId, Date.now() - 60_001, inherited)).toBe("ended");
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(bodyCancelled).toBe(1);
  expect(requests.filter(r => r.url.includes("/api/oauth/status?"))).toHaveLength(1);
});

test("a stale Kiro capture ends the poll without requesting the new target", async () => {
  const relay = (origin: string) => {
    const base = standaloneApiTargets("");
    return {
      ...base,
      connected: true,
      shared: { ...base.shared, baseUrl: "/api/machine/hub-relay", serverOrigin: origin, transport: "relay" as const },
      apiKeyId: "fixture-key",
      relayTargetCheck: "expected-target-v1" as const,
    };
  };
  configureApiTargets(relay("hub-a"));
  const capture = captureApiTarget("shared");
  configureApiTargets(relay("hub-b"));
  try {
    const outcome = await finalizeKiroDeviceFlow("/api/machine/hub-relay", flowId, Date.now() + 10_000, undefined, capture);
    expect(outcome).toBe("ended");
    // The old flow is not forwarded to the new hub.
    expect(requests).toEqual([]);
  } finally {
    configureApiTargets(standaloneApiTargets(""));
  }
});

test("closing aborts the pending timer and never dispatches a hook status fetch", async () => {
  let waitSignal: AbortSignal | undefined;
  const cancellableDelay = (_ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    waitSignal = signal;
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  responder = async url => url.includes("/api/oauth/status?") ? json(view("done"))
    : url.endsWith("/api/oauth/login/cancel") ? json(view("cancelled")) : json(view("pending"));
  await mountDialog(cancellableDelay); await start();
  expect(waitSignal?.aborted).toBe(false);
  await click("Cancel"); await flush();
  expect(waitSignal?.aborted).toBe(true);
  // The one status GET belongs to the detached finalizer. The cancelled hook
  // delay cannot send a second GET after close.
  expect(requests.filter(r => r.url.includes("/api/oauth/status?"))).toHaveLength(1);
});

test("native outcomes remain visible when roster reload rejects", async () => {
  const { createRoot } = await import("react-dom/client");
  const notices: { text: string; ok: boolean }[] = [];
  let reloads = 0;
  let reveals = 0;
  let configReads = 0;
  let quotaReads = 0;
  let modelRefreshes = 0;
  let handler: ((provider: string, outcome: "added" | "ended" | "failed") => Promise<void>) | undefined;
  const t: TFn = (key, vars) => interpolate(en[key], vars);
  function Harness() {
    const aliveRef = useRef(true);
    const oauth = useProvidersOAuth({
      apiBase: "", t, aliveRef, accountSets: {}, setAccountSets: () => {}, setBusy: () => {}, setStatus: () => {},
      setLoginInfo: () => {}, setOauthStatus: () => {}, notify: (text, ok) => { notices.push({ text, ok }); },
      fetchConfig: async () => { configReads++; }, fetchOauth: async () => {},
      fetchAccountSets: async () => { reloads++; throw new Error("roster unavailable"); },
      fetchProviderQuotas: async () => { quotaReads++; }, bumpModelsRefresh: () => { modelRefreshes++; },
      onLoginSettled: () => { reveals++; },
    });
    useEffect(() => { handler = oauth.onNativeLoginSettled; });
    return null;
  }
  await act(async () => { root = createRoot(host); root.render(<Harness />); });
  await act(async () => { await handler?.("kiro", "added"); });
  await flush();
  expect(notices.at(-1)).toMatchObject({ ok: true });
  expect(notices.at(-1)?.text).toContain(`Logged in to ${oauthLabel("kiro")}`);
  expect(reveals).toBe(1);
  await act(async () => { await handler?.("kiro", "failed"); });
  await flush();
  expect(notices.at(-1)).toMatchObject({ ok: false });
  expect(notices.at(-1)?.text).toContain("login error");
  expect(reveals).toBe(1);
  expect(reloads).toBe(2);
  expect(configReads).toBe(2);
  expect(quotaReads).toBe(2);
  expect(modelRefreshes).toBe(2);
});

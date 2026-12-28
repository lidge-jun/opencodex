import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import CodexDesktopCompatibility from "../src/pages/codex-desktop-compatibility";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { type CompatibilityApiError, runCompatibilitySetup, syncRoutedRuntime } from "../src/desktop-compatibility-api";
import { configureApiTargets, installApiAuthFetch, installApiSessionFromHtml, resetApiAuthFetchForTests, SESSION_CHANGED_EVENT, setManagementWriteGuard } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";

const keys = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<string, unknown>, page: Window, root: Root | undefined;
const originalFetch = globalThis.fetch;
beforeEach(() => {
  clearClientResourceStoresForTests(); resetApiAuthFetchForTests();
  previous = Object.fromEntries(keys.map(key => [key, Reflect.get(globalThis, key)]));
  page = new Window({ url: "http://localhost/#codex-set/desktop" });
  page.localStorage.setItem("ocx-lang", "en");
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(page, key) });
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount()); root = undefined;
  resetApiAuthFetchForTests();
  globalThis.fetch = originalFetch; page.close();
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
});
const requests: { url: string; method: string; body?: unknown }[] = [];
function server(uncertain = false, certificateState?: string, usagePhase?: string, observation?: Record<string, unknown>, buildAssessment?: unknown, mutationAuthorized = true) {
  requests.length = 0; let trusted = false, startup = false;
  globalThis.fetch = (async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/authorization")) return Response.json({ ok: true, supported: true, authorized: mutationAuthorized });
    if (url.endsWith("/settings")) {
      if (method === "POST") { startup = JSON.parse(String(init!.body)).startOnProxyStart; if (uncertain) throw new TypeError("uncertain response"); }
      return Response.json({ ok: true, settings: { startOnProxyStart: startup, revision: (startup ? "b" : "a").repeat(64) } });
    }
    if (method === "POST") { trusted = true; if (uncertain) throw new TypeError("uncertain response"); return Response.json({ ok: true }); }
    return Response.json(url.endsWith("/certificate") ? { ok: true, certificate: { supported: true, mutationAuthorized, state: trusted ? "trusted" : certificateState ?? "prepared", busy: null,
      fingerprint: (url.startsWith("/second") ? "B" : "A").repeat(64) } } : { ok: true, runtime: { supported: true, phase: usagePhase ? "running" : "off", running: !!usagePhase,
        ...(buildAssessment !== undefined ? { buildAssessment } : {}),
        ...(usagePhase ? { usage: { mode: "observe", phase: usagePhase, outputs: 0, appCacheConfirmed: false, ...(observation ? { observation } : {}) } } : {}) } });
  }) as typeof fetch;
}
async function mount(apiBase = "") {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await render(apiBase); return container;
}
async function render(apiBase: string, connected = false) {
  await act(async () => { root!.render(<StrictMode><LanguageProvider><CodexDesktopCompatibility apiBase={apiBase} active connected={connected} /></LanguageProvider></StrictMode>); });
}
function button(container: HTMLElement, text: string): HTMLButtonElement {
  const value = [...container.querySelectorAll("button")].find(node => node.textContent === text);
  if (!value) throw new Error("Missing button: " + text); return value;
}
async function chooseAndConfirm(container: HTMLElement) {
  await act(async () => button(container, "Register trust").click());
  expect(requests.filter(req => req.method === "POST" && !req.url.endsWith("/opencodex-session"))).toHaveLength(0);
  expect(button(container, "Confirm action").disabled).toBe(true);
  await act(async () => (container.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(container, "Confirm action").click());
}
test("StrictMode status reads are inert and a fingerprint-bound action needs explicit consent", async () => {
  server(); const container = await mount();
  expect(button(container, "Register trust").disabled).toBe(false);
  expect(requests.every(req => req.method === "GET")).toBe(true);
  await chooseAndConfirm(container);
  const posts = requests.filter(req => req.method === "POST"); expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toEqual({ action: "trust", confirmed: true, fingerprint: "A".repeat(64) });
  expect(button(container, "Start observation").disabled).toBe(false);
  await act(async () => button(container, "Start observation").click());
  expect(requests.filter(req => req.method === "POST").at(-1)?.body).toEqual({ action: "start", confirmed: true });
  expect(container.querySelector("fieldset")).toBeNull();
});

test("an ordinary loopback session offers explicit Desktop authorization and disables every mutation", async () => {
  server(false, undefined, undefined, undefined, undefined, false); const container = await mount();
  expect(button(container, "Register trust").disabled).toBe(true);
  expect(button(container, "Resume observation when OpenCodex starts").disabled).toBe(true);
  expect(container.textContent).toContain("ocx gui pair --desktop --origin");
  expect(container.querySelector('input[type="password"]')).not.toBeNull();
  await act(async () => { button(container, "Register trust").click(); button(container, "Resume observation when OpenCodex starts").click(); });
  expect(container.querySelector("fieldset")).toBeNull();
  expect(requests.every(request => request.method === "GET")).toBe(true);
});

test("a remembered session offers private-window recovery instead of an unusable grant form", async () => {
  server(false, undefined, undefined, undefined, undefined, false);
  const fetchServer = globalThis.fetch;
  globalThis.fetch = (async (input, init) => String(input).endsWith("/authorization")
    ? Response.json({ ok: true, supported: true, authorized: false, rememberedSession: true })
    : fetchServer(input, init)) as typeof fetch;
  const container = await mount();
  expect(container.textContent).toContain("private browser window");
  expect(container.textContent).not.toContain("ocx gui pair --desktop --origin");
});

test("a host the server does not support offers no Desktop command a user could not run", async () => {
  // #8427: a configured `localhost` bind is canonicalized to 127.0.0.1 before listening, so the
  // page's own origin cannot be the served origin and the CLI refuses it. The server says so in
  // `supported`, and the dashboard must not print a command that would fail.
  server(); globalThis.fetch = (async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url.endsWith("/authorization")) return Response.json({ ok: true, supported: false, authorized: false });
    if (url.endsWith("/settings")) return Response.json({ ok: true, settings: { startOnProxyStart: false, revision: "a".repeat(64) } });
    return Response.json(url.endsWith("/certificate") ? { ok: true, certificate: { supported: true, state: "prepared", busy: null, fingerprint: "A".repeat(64) } }
      : { ok: true, runtime: { supported: true, running: false, phase: "off" } });
  }) as typeof fetch;
  const container = await mount();
  expect(container.textContent).toContain("hostname as the literal loopback address");
  expect(container.textContent).toContain("non-loopback address such as 0.0.0.0");
  expect(container.textContent).toContain("Forwarding, a different role or port, and the current session");
  expect(container.textContent).toContain("Restart the proxy");
  expect(container.textContent).not.toContain("ocx gui pair --desktop --origin");
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(button(container, "Register trust").disabled).toBe(true);
  expect(requests.every(request => request.method === "GET")).toBe(true);
});

test.each([false, true])("a one-use Desktop grant enables actions only after authorization (authorized: %s)", async allowed => {
  const calls: { path: string; method: string }[] = []; let authorized = false;
  globalThis.fetch = (async (input, init) => {
    const path = String(input), method = init?.method ?? "GET"; calls.push({ path, method });
    if (path.endsWith("/authorization")) {
      if (method === "POST") {
        if (!allowed) return Response.json({ error: "desktop_authorization_required" }, { status: 403 });
        authorized = true;
        return Response.json({ ok: true, authorized: true });
      }
      return Response.json({ ok: true, supported: true, authorized });
    }
    if (method === "POST") return Response.json({ ok: true });
    if (path.endsWith("/settings")) return Response.json({ ok: true, settings: { startOnProxyStart: false, revision: "a".repeat(64) } });
    if (path.endsWith("/certificate")) return Response.json({ ok: true, certificate: { supported: true, state: "prepared", busy: null, fingerprint: "A".repeat(64) } });
    return Response.json({ ok: true, runtime: { supported: true, running: false, phase: "off" } });
  }) as typeof fetch;
  const container = await mount();
  expect(button(container, "Register trust").disabled).toBe(true);
  const code = container.querySelector('input[type="password"]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, "value")!.set!.call(code, "ocx_pair_" + "A".repeat(43));
    code.dispatchEvent(new page.Event("input", { bubbles: true }));
  });
  await act(async () => code.closest("form")!.dispatchEvent(new page.Event("submit", { bubbles: true, cancelable: true })));
  expect(calls.filter(call => call.method === "POST").map(call => call.path)).toEqual(["/api/codex/desktop-compatibility/authorization"]);
  expect(button(container, "Register trust").disabled).toBe(!allowed);
  if (allowed) {
    expect(container.querySelector('input[type="password"]')).toBeNull();
    await chooseAndConfirm(container);
    expect(calls.filter(call => call.method === "POST")).toHaveLength(2);
  } else {
    expect(code.disabled).toBe(false); expect(container.querySelector('[role="alert"]')).not.toBeNull();
  }
});

test("machine session replacement drops consent and authorization while unrelated shared changes preserve them", async () => {
  server(); const container = await mount();
  await act(async () => button(container, "Register trust").click());
  await act(async () => (container.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => page.dispatchEvent(new page.CustomEvent(SESSION_CHANGED_EVENT, { detail: { plane: "shared" } })));
  expect(button(container, "Confirm action").disabled).toBe(false);
  await act(async () => page.dispatchEvent(new page.CustomEvent(SESSION_CHANGED_EVENT, { detail: { plane: "machine" } })));
  expect(container.querySelector("fieldset")).toBeNull();
  expect(button(container, "Register trust").disabled).toBe(true);
  expect(button(container, "Resume observation when OpenCodex starts").disabled).toBe(true);
  expect(container.querySelector('input[type="password"]')).not.toBeNull();
  expect(requests.every(request => request.method === "GET")).toBe(true);
});
test("reauthorization refreshes fingerprint and revision without replaying old trust or consent", async () => {
  const calls: { path: string; method: string }[] = []; let authorized = false, fingerprint = "A", exchanged = false;
  globalThis.fetch = (async (input, init) => {
    const path = String(input), method = init?.method ?? "GET"; calls.push({ path, method });
    if (path.endsWith("/authorization")) {
      if (method === "POST") { authorized = true; fingerprint = "B"; exchanged = true; }
      return Response.json({ ok: true, supported: true, authorized });
    }
    if (path.endsWith("/settings")) return Response.json({ ok: true, settings: { startOnProxyStart: false, revision: (exchanged ? "b" : "a").repeat(64) } });
    if (path.endsWith("/certificate")) return Response.json({ ok: true, certificate: { supported: true, state: "prepared", busy: null, fingerprint: fingerprint.repeat(64) } });
    return Response.json({ ok: true, runtime: { supported: true, running: false, phase: "off" } });
  }) as typeof fetch;
  const container = await mount();
  expect(button(container, "Register trust").disabled).toBe(true);
  const code = container.querySelector('input[type="password"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, "value")!.set!;
    setter.call(code, "ocx_pair_" + "A".repeat(43));
    code.dispatchEvent(new page.Event("input", { bubbles: true }));
    code.dispatchEvent(new page.Event("change", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.dispatchEvent(new page.Event("submit", { bubbles: true, cancelable: true })));
  expect(calls.filter(call => call.method === "POST")).toEqual([{ path: "/api/codex/desktop-compatibility/authorization", method: "POST" }]);
  expect(container.textContent).toContain("B".repeat(64)); expect(container.querySelector("fieldset")).toBeNull();
  expect(button(container, "Register trust").disabled).toBe(false);
});

test.each(["expired-awaiting-original-response", "observing-awaiting-original-response"])("%s does not claim the native cache has reverted", async phase => {
  server(false, "trusted", phase); const container = await mount();
  expect(container.textContent).toContain("Stopping correction does not immediately reset the Codex display.");
  expect(container.textContent).toContain("this panel cannot confirm that refresh.");
  expect(requests.every(req => req.method === "GET")).toBe(true);
});

test("observed response counts are displayed without claiming a native process or recovered composer", async () => {
  server(false, "trusted", "observing", { jsonSnapshots: 2, streamSnapshots: 3, validatedActiveStreams: 1, lastSnapshotAt: 1000,
    sourceProcessVerified: false, composerRecoveryVerified: false });
  const container = await mount();
  expect(container.textContent).toContain("JSON 2, SSE 3; active bound streams: 1");
  expect(container.textContent).toContain("Counts do not identify the sending process or prove composer recovery.");
  expect(requests.every(req => req.method === "GET")).toBe(true);
});

test("trial confirmation explains delayed native refresh before any correction request", async () => {
  server(false, "trusted", "observing"); const container = await mount();
  expect(container.textContent).not.toContain("Stopping correction does not immediately reset the Codex display.");
  await act(async () => button(container, "Run 3-minute trial").click());
  expect(container.querySelector("fieldset")?.textContent).toContain("Codex must receive fresh usage data");
  expect(button(container, "Confirm action").disabled).toBe(true);
  expect(requests.every(req => req.method === "GET")).toBe(true);
});

test.each([
  ["prepared", false, true], ["trusted", true, true], ["expired", true, true], ["renewal-required", true, true], ["unknown", true, false], ["invalid", false, false],
] as const)("certificate state %s exposes only supported cleanup and renewal actions", async (state, remove, renew) => {
  server(false, state); const container = await mount();
  const labels = [...container.querySelectorAll("button")].map(value => value.textContent);
  expect(labels.includes("Remove trust")).toBe(remove); expect(labels.includes("Renew certificate")).toBe(renew);
  if (state === "renewal-required") expect(labels.includes("Start observation")).toBe(false);
  expect(requests.filter(value => value.method === "POST")).toHaveLength(0);
});
test("a lost write response disables replay until a fresh read proves the actual state", async () => {
  server(true); const container = await mount(); await chooseAndConfirm(container);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(button(container, "Register trust").disabled).toBe(true);
  expect(requests.filter(req => req.method === "POST")).toHaveLength(1);
  await act(async () => button(container, "Refresh status").click());
  expect(button(container, "Start observation").disabled).toBe(false);
  expect(requests.filter(req => req.method === "POST")).toHaveLength(1);
});
test("changing target drops an outstanding certificate confirmation", async () => {
  server(); const container = await mount();
  await act(async () => button(container, "Register trust").click());
  await act(async () => (container.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await render("/second");
  expect(container.querySelector("fieldset")).toBeNull(); expect(container.textContent).toContain("B".repeat(64));
  expect(requests.filter(req => req.method === "POST")).toHaveLength(0);
});
test("managed client mode never falls back to mutating the shared hub", async () => {
  server(); const container = await mount(); requests.length = 0;
  await render("/machine", true);
  expect(container.textContent).toContain("unavailable in OpenCodex managed client mode");
  expect(requests).toHaveLength(0); expect(container.querySelector("button")).toBeNull();
});
test("a newer verified build displays its observed version alongside the assessed baseline", async () => {
  server(false, "trusted", undefined, undefined,
    { assessedVersion: "26.924.2738.0", observedVersion: "26.1007.9446.0", verified: true, completedAt: 1770000000000, privatePath: "fixture-secret" });
  const container = await mount();
  expect(container.textContent).toContain("Assessed baseline version");
  expect(container.textContent).toContain("Last observed package version");
  expect(container.textContent).not.toContain("Installed package version");
  expect(container.textContent).toContain("26.924.2738.0");
  expect(container.textContent).toContain("26.1007.9446.0");
  expect(container.textContent).toContain(new Date(1770000000000).toLocaleString("en"));
  expect(container.textContent).not.toContain("fixture-secret");
  expect(container.textContent).not.toContain("Not detected");
});
test("a build assessment without an observed version reports detection, not verification", async () => {
  server(false, "trusted", undefined, undefined,
    { assessedVersion: "26.924.2738.0", observedVersion: null, verified: false, completedAt: 1770000000000 });
  const container = await mount();
  expect(container.textContent).toContain("Last observed package version");
  expect(container.textContent).toContain("Not detected");
  expect(container.textContent).toContain(new Date(1770000000000).toLocaleString("en"));
});
test("no probe result hides the build version rows", async () => {
  server(false, "trusted");
  const container = await mount();
  expect(container.textContent).not.toContain("Last observed package version");
  expect(container.textContent).not.toContain("Observed at");
});
test("a stopped runtime still presents a stale verified check as a past observation, not current proof", async () => {
  server(false, "trusted", undefined, undefined,
    { assessedVersion: "26.924.2738.0", observedVersion: "26.924.2738.0", verified: true, completedAt: 1770000000000 });
  const container = await mount();
  expect(container.textContent).toContain("Last observed package version");
  expect(container.textContent).toContain(new Date(1770000000000).toLocaleString("en"));
  expect(container.textContent).not.toContain("Installed package version");
  expect(container.textContent).not.toContain("currently installed");
});
test("auto-start toggle writes once with the displayed revision and rechecks the saved state", async () => {
  server(); const container = await mount();
  const toggle = button(container, "Resume observation when OpenCodex starts");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const posts = requests.filter(req => req.method === "POST"); expect(posts).toHaveLength(1);
  expect(posts[0]!.url).toEndWith("/settings"); expect(posts[0]!.body).toEqual({ confirmed: true, startOnProxyStart: true, revision: "a".repeat(64) });
  expect(requests.some(req => req.method === "POST" && req.url.endsWith("/runtime"))).toBe(false);
});
test("an uncertain auto-start write is not replayed and refresh recovers its committed state", async () => {
  server(true); const container = await mount();
  const toggle = button(container, "Resume observation when OpenCodex starts");
  await act(async () => toggle.click()); expect(toggle.disabled).toBe(true);
  const setting = toggle.closest(".panel")!;
  await act(async () => button(setting as HTMLElement, "Refresh status").click());
  expect(toggle.disabled).toBe(false); expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(requests.filter(req => req.method === "POST")).toHaveLength(1);
});
test("the routed toggle asks for consent, saves both startup preferences and moves the running service at once", async () => {
  server(false, "trusted", "observing"); const container = await mount();
  const toggle = button(container, "Keep Send open while another provider is available");
  const writes = () => requests.filter(req => req.method === "POST" && (req.url.endsWith("/settings") || req.url.endsWith("/runtime")));
  await act(async () => toggle.click());
  expect(writes()).toHaveLength(0);
  const fieldset = toggle.closest(".panel")!.querySelector("fieldset") as HTMLElement;
  expect(button(fieldset, "Confirm action").disabled).toBe(true);
  await act(async () => (fieldset.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(fieldset, "Confirm action").click());
  expect(writes().map(req => req.body)).toEqual([{ confirmed: true, startOnProxyStart: true, routedProviderUnlock: true, revision: "a".repeat(64) },
    { action: "apply", confirmed: true, accountWideConsent: true, scope: "routed-provider-capacity" }]);
});
test("a machine session change discards a pending routed consent", async () => {
  server(false, "trusted", "observing"); const container = await mount();
  const toggle = button(container, "Keep Send open while another provider is available");
  await act(async () => toggle.click());
  const fieldset = toggle.closest(".panel")!.querySelector("fieldset") as HTMLElement;
  await act(async () => (fieldset.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => page.dispatchEvent(new page.CustomEvent(SESSION_CHANGED_EVENT, { detail: { plane: "machine" } })));
  expect(toggle.closest(".panel")!.querySelector("fieldset")).toBeNull();
});
test("a saved routed withdrawal whose runtime step failed offers a runtime-only retry after refresh", async () => {
  requests.length = 0; let routed = true, failRuntime = true, mode = "routed";
  globalThis.fetch = (async (input, init) => {
    const url = String(input), method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url.endsWith("/authorization")) return Response.json({ ok: true, supported: true, authorized: true });
    if (url.endsWith("/settings")) {
      if (method === "POST") routed = body.routedProviderUnlock;
      return Response.json({ ok: true, settings: { startOnProxyStart: true, routedProviderUnlock: routed, revision: (routed ? "b" : "a").repeat(64) } });
    }
    if (url.endsWith("/runtime") && method === "POST") {
      if (failRuntime) throw new TypeError("connection lost");
      mode = body.action === "observe" ? "observe" : "routed"; return Response.json({ ok: true });
    }
    if (url.endsWith("/certificate")) return Response.json({ ok: true, certificate: { supported: true, mutationAuthorized: true, state: "trusted", busy: null, fingerprint: "A".repeat(64) } });
    return Response.json({ ok: true, runtime: { supported: true, phase: "running", running: true, usage: { mode, phase: "observing", outputs: 0, appCacheConfirmed: false } } });
  }) as typeof fetch;
  const container = await mount();
  const toggle = button(container, "Keep Send open while another provider is available");
  await act(async () => toggle.click());
  const setting = toggle.closest(".panel") as HTMLElement;
  await act(async () => button(setting, "Refresh status").click());
  expect(container.textContent).toContain("runtime_mode_pending");
  failRuntime = false;
  const before = requests.filter(req => req.method === "POST" && req.url.endsWith("/settings")).length;
  await act(async () => button(setting, "Return to observation").click());
  expect(requests.filter(req => req.method === "POST" && req.url.endsWith("/settings"))).toHaveLength(before);
  expect(requests.filter(req => req.method === "POST" && req.url.endsWith("/runtime")).at(-1)?.body).toEqual({ action: "observe", confirmed: true });
  expect(mode).toBe("observe");
});
function routedServer(state: { routed: boolean; startup: boolean; mode: string; failApply: boolean; rejectApply?: boolean; settingsBroken?: boolean; stopped?: boolean; contextFailure?: string; cert?: string }) {
  requests.length = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input), method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url.endsWith("/authorization")) return Response.json({ ok: true, supported: true, authorized: true });
    if (url.endsWith("/settings")) {
      if (state.settingsBroken) return Response.json({ ok: false, error: "settings_invalid" }, { status: 409 });
      if (method === "POST") { state.startup = body.startOnProxyStart; if (body.routedProviderUnlock !== undefined) state.routed = body.routedProviderUnlock; }
      return Response.json({ ok: true, settings: { startOnProxyStart: state.startup, routedProviderUnlock: state.routed, revision: (state.startup ? "b" : "a").repeat(64) } });
    }
    if (url.endsWith("/certificate") && method === "POST") { if (body.action === "trust") state.cert = "trusted"; return Response.json({ ok: true }); }
    if (url.endsWith("/runtime") && method === "POST") {
      if (body.action === "start") { state.stopped = false; state.mode = "observe"; return Response.json({ ok: true }); }
      if (body.action === "apply" && state.failApply) throw new TypeError("connection lost");
      if (body.action === "apply" && state.rejectApply) return Response.json({ ok: false, activation: { accepted: false, reason: "native-context-changed" } }, { status: 409 });
      if (body.action === "apply" && state.mode !== "observe") return Response.json({ ok: false, activation: { accepted: false, reason: "activation-already-pending" } }, { status: 409 });
      state.mode = body.action === "observe" ? "observe" : "routed"; return Response.json({ ok: true });
    }
    if (url.endsWith("/certificate")) return Response.json({ ok: true, certificate: { supported: true, mutationAuthorized: true, state: state.cert ?? "trusted", busy: null, fingerprint: "A".repeat(64) } });
    if (state.stopped) return Response.json({ ok: true, runtime: { supported: true, phase: "off", running: false } });
    return Response.json({ ok: true, runtime: { supported: true, phase: "running", running: true, contextFailure: state.contextFailure, usage: { mode: state.mode, phase: "observing", outputs: 0, appCacheConfirmed: false } } });
  }) as typeof fetch;
}
test("a trusted certificate with invalidated routing offers service restart instead of managed launch", async () => {
  const state = { routed: true, startup: true, mode: "observe", failApply: false, contextFailure: undefined as string | undefined };
  routedServer(state); const container = await mount();
  await act(async () => button(container, "Set up everything").click());
  expect(container.querySelector("fieldset")).not.toBeNull();
  state.contextFailure = "native_routing_unverified";
  const refresh = container.querySelector<HTMLButtonElement>(".acc-desktop__refresh")!;
  await act(async () => refresh.click());
  expect(container.querySelector("fieldset")).toBeNull();
  expect(container.textContent).toContain("before running setup again");
  expect(container.textContent).not.toContain("Open Codex");
  expect(container.textContent).not.toContain("Set up everything");
  expect(button(container, "Stop service").disabled).toBe(false);
});
test("a pending routed activation retry needs a fresh acknowledgment and is dropped on a machine session change", async () => {
  routedServer({ routed: false, startup: true, mode: "observe", failApply: true }); const container = await mount();
  const toggle = button(container, "Keep Send open while another provider is available");
  const setting = toggle.closest(".panel") as HTMLElement;
  await act(async () => toggle.click());
  await act(async () => (setting.querySelector("fieldset input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(setting.querySelector("fieldset") as HTMLElement, "Confirm action").click());
  await act(async () => button(setting, "Refresh status").click());
  expect(container.textContent).toContain("runtime_mode_pending");
  const posts = () => requests.filter(req => req.method === "POST" && (req.url.endsWith("/settings") || req.url.endsWith("/runtime"))).length;
  const before = posts();
  await act(async () => button(setting, "Keep Send open (routed)").click());
  expect(posts()).toBe(before);
  expect(button(setting.querySelector("fieldset") as HTMLElement, "Confirm action").disabled).toBe(true);
  await act(async () => page.dispatchEvent(new page.CustomEvent(SESSION_CHANGED_EVENT, { detail: { plane: "machine" } })));
  expect(setting.querySelector("fieldset")).toBeNull();
  expect(container.textContent).not.toContain("runtime_mode_pending");
  expect(posts()).toBe(before);
});
test.each(["rejected", "ambiguous"] as const)("a setup whose routed activation is %s after the save shows the saved preferences apart from the current service", async outcome => {
  const state = { routed: false, startup: false, mode: "observe", failApply: outcome === "ambiguous", rejectApply: outcome === "rejected", stopped: true, cert: "prepared" };
  routedServer(state); const container = await mount();
  await act(async () => button(container, "Set up everything").click());
  const confirm = container.querySelector("fieldset") as HTMLElement;
  await act(async () => (confirm.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(confirm, "Confirm action").click());
  const writes = () => requests.filter(req => req.method === "POST" && /\/(certificate|runtime|settings)$/.test(req.url))
    .map(req => req.url.endsWith("/settings") ? "settings" : String((req.body as { action: string }).action));
  const settingsReads = () => requests.filter(req => req.method === "GET" && req.url.endsWith("/settings")).length;
  const separateOutcomes = () => {
    expect(container.textContent).toContain("Saved: OpenCodex is set to resume observation and routed mode the next time it starts.");
    expect(container.textContent).toContain("Current service: running · observe.");
    expect(container.querySelector(".acc-desktop__status")!.textContent).toContain("trusted");
    expect(button(container, "Resume observation when OpenCodex starts").getAttribute("aria-checked")).toBe("true");
    expect(button(container, "Keep Send open while another provider is available").getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("Setup complete.");
    expect(container.querySelector("fieldset")).toBeNull();
  };
  expect(state).toMatchObject({ startup: true, routed: true, cert: "trusted", mode: "observe" });
  expect(writes()).toEqual(["trust", "start", "settings", "apply"]);
  separateOutcomes();
  expect(container.textContent).toContain(outcome === "rejected" ? "native-context-changed" : "connection_unconfirmed");
  // The subsequent status read re-reads both sides, keeps them apart and repeats no trust or consent POST.
  const reads = settingsReads();
  const panelRefresh = [...container.querySelectorAll("button")].find(node => node.textContent === "Refresh status" && node.classList.contains("acc-desktop__refresh"))!;
  await act(async () => panelRefresh.click());
  expect(settingsReads()).toBeGreaterThan(reads);
  separateOutcomes();
  expect(writes()).toEqual(["trust", "start", "settings", "apply"]);
  expect(button(container, "Set up everything").disabled).toBe(false);
});
test("the routed action ends a running trial before activating the routed policy", async () => {
  const state = { routed: true, startup: true, mode: "apply", failApply: false };
  routedServer(state); const container = await mount();
  await act(async () => button(container, "Keep Send open (routed)").click());
  const confirm = container.querySelector("fieldset") as HTMLElement;
  await act(async () => (confirm.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(confirm, "Confirm action").click());
  expect(requests.filter(req => req.method === "POST" && req.url.endsWith("/runtime")).map(req => req.body)).toEqual([
    { action: "observe", confirmed: true }, { action: "apply", confirmed: true, accountWideConsent: true, scope: "routed-provider-capacity" }]);
  expect(state.mode).toBe("routed");
});
test("startup settings that become unreadable disable the switches without blocking status refresh", async () => {
  const state = { routed: false, startup: false, mode: "observe", failApply: false, settingsBroken: false };
  routedServer(state); const container = await mount();
  const autoStart = button(container, "Resume observation when OpenCodex starts");
  expect(autoStart.disabled).toBe(false);
  state.settingsBroken = true;
  const panelRefresh = [...container.querySelectorAll("button")].find(node => node.textContent === "Refresh status" && node.classList.contains("acc-desktop__refresh"))!;
  await act(async () => panelRefresh.click());
  expect(button(container, "Stop service").disabled).toBe(false);
  expect(autoStart.disabled).toBe(true);
  expect(button(container, "Keep Send open while another provider is available").disabled).toBe(true);
  expect(autoStart.closest(".panel")!.textContent).toContain("settings_invalid");
});
test("a routed confirmation for a service that stopped reports an error, not success", async () => {
  const state = { routed: true, startup: true, mode: "observe", failApply: false, stopped: false };
  routedServer(state); const container = await mount();
  await act(async () => button(container, "Keep Send open (routed)").click());
  const confirm = container.querySelector("fieldset") as HTMLElement;
  await act(async () => (confirm.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  state.stopped = true;
  await act(async () => button(confirm, "Confirm action").click());
  expect(requests.some(req => req.method === "POST" && req.url.endsWith("/runtime"))).toBe(false);
  expect(container.textContent).toContain("routed_not_active");
  expect(container.textContent).not.toContain("Action confirmed");
  expect(container.querySelector("fieldset")).toBeNull();
});
test("the setup message stops promising a startup resume once that preference is turned off", async () => {
  routedServer({ routed: false, startup: false, mode: "observe", failApply: false }); const container = await mount();
  await act(async () => button(container, "Set up everything").click());
  const confirm = container.querySelector("fieldset") as HTMLElement;
  await act(async () => (confirm.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(confirm, "Confirm action").click());
  expect(container.textContent).toContain("Setup complete.");
  await act(async () => button(container, "Resume observation when OpenCodex starts").click());
  expect(container.textContent).not.toContain("set to resume this when it starts");
});

async function heldStartupSetting() {
  server();
  const read = globalThis.fetch, origin = page.location.origin;
  const sent: { method: string; token: string | null }[] = [];
  let release!: (response: Response) => void, postSignal: AbortSignal | undefined, saved = false;
  const settings = () => Response.json({ ok: true, settings: { startOnProxyStart: saved, revision: (saved ? "b" : "a").repeat(64) } });
  const html = (token: string) => `<meta name="opencodex-session-token" content="${token}"><meta name="opencodex-session-csrf" content="${token}-csrf"><meta name="opencodex-session-origin" content="${origin}"><meta name="opencodex-session-server-origin" content="${origin}">`;
  const raw = (async (input, init) => {
    init?.signal?.throwIfAborted();
    if (!String(input).endsWith("/settings")) return read(input, init);
    const method = init?.method ?? "GET", token = new Headers(init?.headers).get("x-opencodex-api-key"); sent.push({ method, token });
    if (method === "POST") {
      if (token === "ocx_session_old") {
        postSignal = init?.signal ?? undefined;
        // Deliberately return late even after abort, to exercise completion ownership as well.
        return await new Promise<Response>(resolve => { release = resolve; });
      }
      saved = true;
    }
    return settings();
  }) as typeof fetch;
  Object.defineProperty(page, "fetch", { configurable: true, writable: true, value: raw });
  configureApiTargets(standaloneApiTargets("")); installApiAuthFetch();
  expect(installApiSessionFromHtml("machine", html("ocx_session_old"))).toBe(true);
  globalThis.fetch = page.fetch as unknown as typeof fetch;
  const container = await mount(), toggle = button(container, "Resume observation when OpenCodex starts");
  const setting = toggle.closest(".panel") as HTMLElement;
  await act(async () => toggle.click());
  expect(typeof release).toBe("function");
  return { container, toggle, setting, sent, signal: () => postSignal, saved: () => saved,
    install: (plane: "machine" | "shared") => installApiSessionFromHtml(plane, html("ocx_session_new")),
    release: (response: Response) => release(response), settings,
    save: () => { saved = true; },
    refreshAuthority: () => (container.querySelector("section.panel > button") as HTMLButtonElement).click() };
}

test("machine session replacement aborts a held settings POST before a 401 can replay its consent", async () => {
  const io = await heldStartupSetting();
  let abortedSynchronously = false;
  await act(async () => { io.install("machine"); abortedSynchronously = io.signal()?.aborted === true; });
  await act(async () => io.release(new Response(null, { status: 401 })));
  expect(io.sent.filter(request => request.method === "POST").map(request => request.token)).toEqual(["ocx_session_old"]);
  expect(io.saved()).toBe(false); expect(abortedSynchronously).toBe(true);
  expect(io.toggle.disabled).toBe(true);
  await act(async () => io.refreshAuthority());
  expect(io.toggle.disabled).toBe(true); // Authority metadata cannot settle the uncertain preference.
  await act(async () => button(io.setting, "Refresh status").click());
  expect(io.toggle.disabled).toBe(false); expect(io.toggle.getAttribute("aria-checked")).toBe("false");
});

test("a late old-session settings response cannot replace a fresh read or restore uncertainty", async () => {
  const io = await heldStartupSetting();
  await act(async () => io.install("machine"));
  await act(async () => io.refreshAuthority());
  await act(async () => button(io.setting, "Refresh status").click());
  expect(io.toggle.disabled).toBe(false);
  const reads = io.sent.filter(request => request.method === "GET").length;
  await act(async () => io.release(Response.json({ ok: true, settings: { startOnProxyStart: true, revision: "b".repeat(64) } })));
  expect(io.sent.filter(request => request.method === "GET")).toHaveLength(reads);
  expect(io.toggle.disabled).toBe(false); expect(io.toggle.getAttribute("aria-checked")).toBe("false");
});

test("a shared-session change does not cancel an authorized machine settings operation", async () => {
  const io = await heldStartupSetting();
  await act(async () => io.install("shared"));
  expect(io.signal()?.aborted).toBe(false);
  io.save(); await act(async () => io.release(io.settings()));
  expect(io.sent.filter(request => request.method === "POST").map(request => request.token)).toEqual(["ocx_session_old"]);
  expect(io.toggle.disabled).toBe(false); expect(io.toggle.getAttribute("aria-checked")).toBe("true");
});

/** Puts the real request wrapper in front of the fake server, with a version guard that refuses later writes. */
function refuseWritesAfter(allowed: number) {
  const read = globalThis.fetch, origin = page.location.origin;
  Object.defineProperty(page, "fetch", { configurable: true, writable: true, value: read });
  configureApiTargets(standaloneApiTargets("")); installApiAuthFetch();
  installApiSessionFromHtml("machine", [["token", "ocx_session_one"], ["csrf", "csrf"], ["origin", origin], ["server-origin", origin]]
    .map(([name, content]) => '<meta name="opencodex-session-' + name + '" content="' + content + '">').join(""));
  globalThis.fetch = page.fetch as unknown as typeof fetch;
  const refuse = () => Response.json({ error: "Not saved. Refresh this page.", code: "dashboard_refresh_required" }, { status: 426 });
  let checks = 0;
  setManagementWriteGuard({ check: async () => ++checks > allowed ? { refused: refuse() } : { build: null }, unverified: refuse, cannotNameBuild: refuse });
}
const posts = () => requests.filter(req => req.method === "POST" && !req.url.endsWith("/opencodex-session"));
async function mountWithRefusedWrites(authorized = true) {
  server(false, undefined, undefined, undefined, undefined, authorized);
  refuseWritesAfter(0);
  return { container: await mount() };
}

test("a preference the dashboard itself refused to send stays editable and needs no readback", async () => {
  const { container } = await mountWithRefusedWrites();
  const toggle = button(container, "Resume observation when OpenCodex starts"), setting = toggle.closest(".panel")!;
  await act(async () => toggle.click());
  expect(posts()).toEqual([]);
  expect(setting.querySelector('[role="alert"]')!.textContent).toBe("Your last change was not sent. dashboard_refresh_required");
  expect(toggle.disabled).toBe(false);
  expect([...setting.querySelectorAll("button")].map(node => node.textContent)).not.toContain("Refresh status");
});

test("an action the dashboard itself refused to send leaves the shown status current", async () => {
  const { container } = await mountWithRefusedWrites();
  await act(async () => button(container, "Register trust").click());
  await act(async () => (container.querySelector("input[type=checkbox]") as HTMLInputElement).click());
  await act(async () => button(container, "Confirm action").click());
  expect(posts()).toEqual([]);
  expect(container.textContent).toContain("Your last change was not sent.");
  expect(container.textContent).not.toContain("operation_unconfirmed");
  expect(button(container, "Register trust").disabled).toBe(false);
});

test("a one-use code that was never sent stays in the field", async () => {
  const { container } = await mountWithRefusedWrites(false);
  const field = container.querySelector<HTMLInputElement>("input[type=password]")!, code = "ocx_pair_" + "a".repeat(43);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, code);
    field.dispatchEvent(new (page as unknown as { Event: typeof Event }).Event("input", { bubbles: true }));
  });
  await act(async () => button(container, "Authorize Desktop").click());
  expect(posts()).toEqual([]);
  expect(field.value).toBe(code);
  expect(field.closest(".panel")!.querySelector('[role="alert"]')!.textContent).toBe("Your last change was not sent. dashboard_refresh_required");
});

test("an action of several steps counts as not sent only while none of them was sent", async () => {
  const failure = (work: Promise<unknown>) => work.then(() => null, (cause: CompatibilityApiError) => ({ name: cause.constructor.name, unsent: cause.unsent }));
  const setup = () => failure(runCompatibilitySetup("", new AbortController().signal, "A".repeat(64)));
  const routed = () => failure(syncRoutedRuntime("", true, new AbortController().signal));
  server(); refuseWritesAfter(0);
  expect(await setup()).toEqual({ name: "CompatibilityApiError", unsent: true });
  expect(posts()).toHaveLength(0);
  server(); resetApiAuthFetchForTests(); refuseWritesAfter(1);
  expect(await setup()).toEqual({ name: "CompatibilityApiError", unsent: false });
  expect(posts().map(req => (req.body as { action: string }).action)).toEqual(["trust"]);

  // A running trial is ended first, so the routed policy takes two steps.
  for (const allowed of [0, 1]) {
    server(false, "trusted", "applying");
    const read = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const response = await read(input, init);
      return !init?.method && String(input).endsWith("/runtime") ? Response.json(JSON.parse((await response.text()).replace('"observe"', '"apply"'))) : response;
    }) as typeof fetch;
    resetApiAuthFetchForTests(); refuseWritesAfter(allowed);
    expect(await routed()).toEqual({ name: "CompatibilityApiError", unsent: allowed === 0 });
    expect(posts()).toHaveLength(allowed);
  }
});

test("a setup that needs only the routed policy and is refused reports that nothing was sent", async () => {
  server(false, "trusted", "observing");
  const read = globalThis.fetch;
  globalThis.fetch = (async (input, init) => String(input).endsWith("/settings")
    ? Response.json({ ok: true, settings: { startOnProxyStart: true, routedProviderUnlock: true, revision: "a".repeat(64) } }) : read(input, init)) as typeof fetch;
  refuseWritesAfter(0);
  await expect(runCompatibilitySetup("", new AbortController().signal)).rejects.toMatchObject({ code: "dashboard_refresh_required", unsent: true });
  expect(posts()).toHaveLength(0);
});

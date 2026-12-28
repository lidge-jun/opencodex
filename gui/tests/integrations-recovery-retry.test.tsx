import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";

/**
 * Retry on an integration whose last change was interrupted.
 *
 * The first request has to settle that change. A preview can be refused while it is unfinished, and a toggle would
 * decide something the user was not asked about.
 */

const globals = [
  "document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT",
] as const;
const PREFIX = "/api/client-integrations";
let apiBase = "";
let mounts = 0;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
type Sent = { path: string; method: string; body: Record<string, unknown> | undefined };
let sent: Sent[];
let signals: (AbortSignal | null | undefined)[];
let state: Record<string, unknown>;
let recovery: () => Response | Promise<Response>;
let list: () => Record<string, unknown>;
let preview: (() => Promise<Response>) | null;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const writes = () => sent.filter(request => request.method !== "GET").map(({ path, method, body }) => ({ path, method, body }));

function plan(operation: string, clientId: string, profileId?: number) {
  return {
    version: 1, clientId, operation, state: "current", foreignEdit: "none",
    changes: [{ kind: "replace", path: "providers.opencodex" }, { kind: "snapshot", path: "$snapshot" },
      { kind: "ownership", path: "$ownership" }, { kind: "journal", path: "$journal" }],
    fingerprint: `p1:${"1".repeat(32)}`, canApply: true, willChange: true, ...(profileId === undefined ? {} : { profileId }),
  };
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousGlobals;
  clearClientResourceStoresForTests();
  testWindow = new Window({ url: "http://localhost/#integrations" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  apiBase = `http://ocx-recovery-${mounts += 1}.invalid`;
  sent = [];
  signals = [];
  preview = null;
  state = {
    clientId: "pi", state: "current", unifiedState: "recovering", installed: true, configPath: "/tmp/home/.pi/agent/models.json",
    snapshotCount: 1, retentionDegraded: false,
  };
  recovery = () => json({ ok: true, clientId: state.clientId, changed: true, message: "settled" });
  list = () => ({ profiles: [], total: 0, enabledCount: 0, appliedCount: 0, allEnabled: false });
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    const path = url.pathname + url.search;
    sent.push({ path, method, body });
    if (url.pathname.endsWith("/recover")) {
      signals.push(init?.signal);
      return recovery();
    }
    if (url.pathname.endsWith("/restore/preview")) return json(plan("restore", String(state.clientId)));
    if (preview && url.pathname.endsWith("/preview")) return preview();
    if (url.pathname.endsWith("/preview")) return json(plan(String(body?.operation), String(state.clientId)));
    if (method !== "GET") return json({ ok: true, clientId: state.clientId, changed: true, state: "current", message: "changed" });
    if (url.pathname.endsWith("/journal")) return json({ operations: [] });
    if (url.pathname === `${PREFIX}/aside/profiles`) return json(list());
    if (url.pathname.startsWith(`${PREFIX}/`)) return json(state);
    return json({}, 404);
  }) as typeof fetch;
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    fetch: { configurable: true, value: mockFetch },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
  Object.defineProperty(testWindow, "fetch", { configurable: true, value: mockFetch });
  container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
});

afterEach(async () => {
  const mounted = root;
  if (mounted) await act(async () => { mounted.unmount(); });
  root = null;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) {
    const descriptor = previousGlobals[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const settle = () => act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 40)); });

async function mount(page: ReactElement): Promise<void> {
  const [{ createRoot }, { LanguageProvider }] = await Promise.all([import("react-dom/client"), import("../src/i18n/provider")]);
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider>{page}</LanguageProvider>);
  });
  await settle();
}
async function mountClient(client: "pi" | "cline" | "hermes" | "aside", props: { profileId?: number; hermesProfile?: string } = {}): Promise<void> {
  state = { ...state, clientId: client };
  const { default: FileIntegrationPage } = await import("../src/pages/integrations/FileIntegrationPage");
  await mount(<FileIntegrationPage apiBase={apiBase} client={client} active {...props} />);
}
function retry(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Retry") as HTMLButtonElement | undefined;
}
async function pressRetry(): Promise<void> {
  const button = retry();
  expect(button).toBeDefined();
  await act(async () => { button!.click(); });
  await settle();
}

test("an interrupted undo is settled first, then offered under the operation it was undoing", async () => {
  state = { ...state, pendingOperation: { kind: "restore", opId: "op-of-the-undo", restores: "op-original" } };
  recovery = () => json({ ok: true, clientId: "pi", changed: true, message: "settled", resume: { operation: "restore", opId: "op-original" } });
  await mountClient("pi");
  await pressRetry();
  expect(writes()).toEqual([
    { path: `${PREFIX}/recover`, method: "POST", body: { clientId: "pi" } },
    { path: `${PREFIX}/restore/preview`, method: "POST", body: { opId: "op-original", confirmDrift: false } },
  ]);
  expect(container.querySelector("dialog.modal-overlay h3")?.textContent).toBe("Restore this snapshot?");
});

test("an interrupted Cline pair is settled before anything is previewed", async () => {
  state = { ...state, state: "unsafe", pendingOperation: { kind: "apply", opId: "op-apply" } };
  recovery = () => {
    state = { ...state, state: "absent", unifiedState: "off", pendingOperation: undefined };
    return json({ ok: true, clientId: "cline", changed: true, message: "settled", resume: { operation: "apply" } });
  };
  await mountClient("cline");
  await pressRetry();
  expect(writes()).toEqual([
    { path: `${PREFIX}/recover`, method: "POST", body: { clientId: "cline" } },
    { path: `${PREFIX}/preview`, method: "POST", body: { clientId: "cline", operation: "apply" } },
  ]);
});

test("a change that turned out to be finished asks for nothing more", async () => {
  recovery = () => {
    state = { ...state, unifiedState: "on" };
    return json({ ok: true, clientId: "pi", changed: true, message: "settled" });
  };
  await mountClient("pi");
  await pressRetry();
  expect(writes()).toEqual([{ path: `${PREFIX}/recover`, method: "POST", body: { clientId: "pi" } }]);
  expect(container.querySelector("dialog")).toBeNull();
  expect(retry()).toBeUndefined();
});

test("a change that cannot be settled keeps Retry and says where its record is", async () => {
  recovery = () => json({
    error: "integration config is unsafe", code: "integration_unsafe", clientId: "pi", state: "unsafe", reason: "unsafe", residual: true,
    message: "Its record is /tmp/store/pending-pi-0.json.",
  }, 409);
  await mountClient("pi");
  await pressRetry();
  expect(container.textContent).toContain("/tmp/store/pending-pi-0.json");
  expect(container.querySelector("dialog")).toBeNull();
  expect(retry()?.disabled).toBe(false);
});

test("a named Hermes profile is settled in its own scope", async () => {
  state = { ...state, hermesProfile: "work" };
  await mountClient("hermes", { hermesProfile: "work" });
  await pressRetry();
  expect(writes()).toEqual([{ path: `${PREFIX}/recover?client=hermes&profile=work`, method: "POST", body: { clientId: "hermes" } }]);
});

test("Retry on one Aside profile's page settles it and leaves its switch alone", async () => {
  recovery = () => json({ ok: true, clientId: "aside", profileId: 2, changed: true, message: "settled" });
  state = { ...state, clientId: "aside", profileId: 2, current: false, enabled: false, pendingOperation: { kind: "apply", opId: "op-apply" } };
  await mountClient("aside", { profileId: 2 });
  await pressRetry();
  expect(writes()).toEqual([{ path: `${PREFIX}/aside/profiles/2/recover`, method: "POST", body: {} }]);
});

test.each([
  ["apply", false], ["refresh", false], ["overwrite", false], ["restore", false], ["disable", true],
] as const)("the Aside list settles an interrupted %s without deciding against the saved choice (enabled=%p)", async (kind, enabled) => {
  const row = (unifiedState: string) => ({
    clientId: "aside", profileId: 2, name: "Personal", current: false, enabled, state: "current", unifiedState, installed: true,
    configPath: "/tmp/aside/u/2/models.json", snapshotCount: 1, retentionDegraded: false,
    ...(unifiedState === "recovering" ? { pendingOperation: { kind, opId: "op-interrupted" } } : {}),
  });
  let unifiedState = "recovering";
  list = () => ({ profiles: [row(unifiedState)], total: 1, enabledCount: enabled ? 1 : 0, appliedCount: 1, allEnabled: enabled, unifiedState });
  recovery = () => {
    unifiedState = "on";
    return json({ ok: true, clientId: "aside", profileId: 2, changed: true, message: "settled" });
  };
  const { default: AsideProfilesPage } = await import("../src/pages/integrations/AsideProfilesPage");
  await mount(<AsideProfilesPage apiBase={apiBase} />);
  await pressRetry();
  expect(writes()).toEqual([{ path: `${PREFIX}/aside/profiles/2/recover`, method: "POST", body: {} }]);
  expect(container.querySelector("dialog")).toBeNull();
  expect(container.querySelector("[data-integration-state]")?.getAttribute("data-integration-state")).toBe("on");
});

test("an Aside profile that cannot be settled shows the reason on its own row", async () => {
  const row = {
    clientId: "aside", profileId: 2, name: "Personal", current: false, enabled: true, state: "current", unifiedState: "recovering",
    installed: true, configPath: "/tmp/aside/u/2/models.json", snapshotCount: 1, retentionDegraded: false,
  };
  list = () => ({ profiles: [row], total: 1, enabledCount: 1, appliedCount: 1, allEnabled: true, unifiedState: "recovering" });
  recovery = () => json({
    error: "integration config is unsafe", code: "integration_unsafe", clientId: "aside", state: "unsafe", reason: "unsafe", message: "its record cannot be read",
  }, 409);
  const { default: AsideProfilesPage } = await import("../src/pages/integrations/AsideProfilesPage");
  await mount(<AsideProfilesPage apiBase={apiBase} />);
  await pressRetry();
  expect(container.querySelector(".aside-profile-row .aside-profile-failure")?.textContent).toContain("its record cannot be read");
  expect(retry()?.disabled).toBe(false);
});

test.each([["of a profile Aside no longer lists", "on", false], ["of a listed profile", "recovering", true]] as const)(
  "an interrupted change %s locks the controls for all profiles only while a row can settle it",
  async (_label, unifiedState, locked) => {
    list = () => ({
      profiles: [{
        clientId: "aside", profileId: 2, name: "Personal", current: false, enabled: true, state: "current", unifiedState, installed: true,
        configPath: "/tmp/aside/u/2/models.json", snapshotCount: 1, retentionDegraded: false,
      }], total: 1, enabledCount: 1, appliedCount: 1, allEnabled: true, unifiedState: "recovering",
    });
    const { default: AsideProfilesPage } = await import("../src/pages/integrations/AsideProfilesPage");
    await mount(<AsideProfilesPage apiBase={apiBase} />);
    const toolbar = [...container.querySelectorAll(".aside-profile-toolbar button")] as unknown as HTMLButtonElement[];
    expect(toolbar.map(button => button.disabled)).toEqual([locked, locked]);
    expect(retry() !== undefined).toBe(locked);
  },
);

test.each([
  ["apply", { operation: "apply" }], ["restore", { operation: "restore", opId: "op-original" }],
] as const)("an interrupted %s that settles after the tab was left opens nothing, also when the user is back by then", async (_kind, resume) => {
  let answer: (response: Response) => void = () => {};
  recovery = () => new Promise<Response>(resolve => { answer = resolve; });
  await mountClient("pi");
  await pressRetry();
  const { default: FileIntegrationPage } = await import("../src/pages/integrations/FileIntegrationPage");
  const { LanguageProvider } = await import("../src/i18n/provider");
  const show = (active: boolean) => act(async () => {
    root!.render(<LanguageProvider><FileIntegrationPage apiBase={apiBase} client="pi" active={active} /></LanguageProvider>);
  });
  await show(false);
  await show(true);
  await act(async () => { answer(json({ ok: true, clientId: "pi", changed: true, message: "settled", resume })); });
  await settle();
  expect(writes().map(request => request.path)).toEqual([`${PREFIX}/recover`]);
  expect(container.querySelector("dialog")).toBeNull();
  expect(retry()?.disabled).toBe(false);
});

test("a preview that is still loading when the tab is left does not open there afterwards", async () => {
  recovery = () => json({ ok: true, clientId: "pi", changed: true, message: "settled", resume: { operation: "apply" } });
  let answer: (response: Response) => void = () => {};
  preview = () => new Promise<Response>(resolve => { answer = resolve; });
  await mountClient("pi");
  await pressRetry();
  const { default: FileIntegrationPage } = await import("../src/pages/integrations/FileIntegrationPage");
  const { LanguageProvider } = await import("../src/i18n/provider");
  const show = (active: boolean) => act(async () => {
    root!.render(<LanguageProvider><FileIntegrationPage apiBase={apiBase} client="pi" active={active} /></LanguageProvider>);
  });
  await show(false);
  await act(async () => { answer(json(plan("apply", "pi"))); });
  await show(true);
  await settle();
  expect(container.querySelector("dialog")).toBeNull();
});

test("a recovery that never answers does not keep the page locked after the tab was left", async () => {
  recovery = () => new Promise<Response>(() => {});
  await mountClient("pi");
  await pressRetry();
  expect(retry()?.disabled).toBe(true);
  const { default: FileIntegrationPage } = await import("../src/pages/integrations/FileIntegrationPage");
  const { LanguageProvider } = await import("../src/i18n/provider");
  for (const active of [false, true]) {
    await act(async () => {
      root!.render(<LanguageProvider><FileIntegrationPage apiBase={apiBase} client="pi" active={active} /></LanguageProvider>);
    });
  }
  await settle();
  expect(signals.at(-1)?.aborted).toBe(true);
  expect(retry()?.disabled).toBe(false);
  recovery = () => json({ ok: true, clientId: "pi", changed: true, message: "settled" });
  await pressRetry();
  expect(writes()).toHaveLength(2);
  expect(retry()?.disabled).toBe(false);
});

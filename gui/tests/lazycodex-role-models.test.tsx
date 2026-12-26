import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { validateAgentRoleEffort } from "../../src/codex/agent-role-models";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "crypto", "IS_REACT_ACT_ENVIRONMENT"] as const;

let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
let mountCount = 0;
let apiBase = "";
let puts: Array<{ url: string; body: unknown }> = [];
let omoWriteStatus = "written";
let putFailure: { status: number; body: unknown } | null = null;
let rolesFailure: { status: number; body: unknown } | null = null;
let rolesBody: unknown;
let effortsFailure = false;
let rolesHold: Promise<void> | null = null;
let fetched: string[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#integrations/omo" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mountCount += 1;
  apiBase = `http://ocx-lazycodex-roles-${mountCount}.invalid`;
  puts = [];
  fetched = [];
  omoWriteStatus = "written";
  putFailure = null;
  rolesFailure = null;
  effortsFailure = false;
  rolesHold = null;
  rolesBody = {
    lazycodex: { detected: true, pluginEnabled: true, pluginInstalled: true },
    omoJsonc: { state: "present" },
    roles: [
      { role: "explorer", model: "gpt-5.5", omoJsoncModel: null },
      { role: "librarian", model: null, omoJsoncModel: null },
    ],
  };
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push({ url, body });
      if (putFailure) return json(putFailure.body, putFailure.status);
      if (body.model === undefined && body.effort === undefined) return json({ error: "empty", code: "empty_update" }, 400);
      if (body.effort !== undefined && body.effort !== null) {
        try {
          validateAgentRoleEffort(body.effort);
        } catch {
          return json({ error: "invalid effort", code: "invalid_effort" }, 400);
        }
      }
      const role = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
      const current = rolesBody as { roles: Array<{ role: string; model: string | null; effort?: string | null; omoJsoncModel?: string | null }> };
      // Like the server, an omitted model leaves both the role pin and the omo.jsonc model alone.
      const model = body.model === undefined ? undefined : body.model as string;
      rolesBody = {
        ...current,
        roles: current.roles.map(row => row.role === role ? {
          ...row,
          model: model ?? row.model,
          effort: body.effort === undefined ? row.effort ?? null : body.effort,
          omoJsoncModel: omoWriteStatus === "written" && model !== undefined ? model : row.omoJsoncModel ?? null,
        } : row),
      };
      // Like the server, a write without a batch starts one and the response names it.
      return json({ ok: true, toml: { status: "written" }, omoJsonc: { status: omoWriteStatus }, batch: body.batch ?? `server-${puts.length}` });
    }
    if (url.endsWith("/api/subagent-models")) return json({ available: ["gpt-5.5", "xai/grok-4.5"] });
    if (url.endsWith("/api/injection-model")) {
      return effortsFailure ? json({ error: "unavailable" }, 503) : json({ efforts: ["low", "medium", "high"] });
    }
    if (rolesFailure) return json(rolesFailure.body, rolesFailure.status);
    const snapshot = rolesBody;
    if (rolesHold) await rolesHold;
    return json(snapshot);
  }) as typeof fetch;
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: mockFetch });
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
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function settle(): Promise<void> {
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
}

async function mount(): Promise<void> {
  const [{ createRoot }, { LanguageProvider }, { default: LazyCodexRoleModels }] = await Promise.all([
    import("react-dom/client"),
    import("../src/i18n/provider"),
    import("../src/pages/integrations/LazyCodexRoleModels"),
  ]);
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><LazyCodexRoleModels apiBase={apiBase} active /></LanguageProvider>);
  });
  await settle();
}

function saveButton(role: string): HTMLButtonElement {
  const row = [...container.querySelectorAll("tbody tr")].find(tr => tr.textContent?.includes(role));
  return row!.querySelector("button.btn-primary") as HTMLButtonElement;
}

async function pick(role: string, model: string, label = `Model for ${role}`): Promise<void> {
  const trigger = testWindow.document.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  const option = [...testWindow.document.querySelectorAll('[role="option"]')].find(node => node.textContent === model) as unknown as HTMLElement;
  await act(async () => { option.click(); });
}

test("lists roles with their pins and saves a picked model for one row", async () => {
  await mount();
  expect(container.querySelector("#lazycodex-role-models-title")?.textContent).toBe("omo (LazyCodex)");
  expect(container.querySelectorAll("#lazycodex-role-models .page-sub")).toHaveLength(1);
  expect(container.querySelector(".lazycodex-auto-assign-bar")?.textContent).toContain("before applying");
  expect(container.textContent).toContain("explorer");
  expect(container.textContent).toContain("gpt-5.5");
  expect(container.textContent).toContain("No model pin");
  expect(saveButton("explorer").disabled).toBe(true);
  await pick("explorer", "xai/grok-4.5");
  expect(saveButton("explorer").disabled).toBe(false);
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts).toEqual([{ url: `${apiBase}/api/codex-agent-roles/explorer`, body: { model: "xai/grok-4.5" } }]);
  expect(container.textContent).toContain("explorer now runs on xai/grok-4.5.");
});

test("picking only a reasoning effort enables Save and sends the effort with the current model", async () => {
  await mount();
  expect(saveButton("explorer").disabled).toBe(true);
  await pick("explorer", "high", "Reasoning effort (explorer)");
  expect(saveButton("explorer").disabled).toBe(false);
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts).toEqual([{ url: `${apiBase}/api/codex-agent-roles/explorer`, body: { model: "gpt-5.5", effort: "high" } }]);
  expect(container.textContent).toContain("explorer now runs on gpt-5.5 · high.");
  expect(container.textContent).toContain("gpt-5.5 · high");
  expect(saveButton("explorer").disabled).toBe(true);
});

test("a failed effort list still loads the table and saves a model", async () => {
  effortsFailure = true;
  rolesBody = {
    ...(rolesBody as object),
    roles: [{ role: "explorer", model: "gpt-5.5", effort: "medium", omoJsoncModel: null }],
  };
  await mount();
  expect(container.textContent).not.toContain("Could not load Codex agent roles.");
  expect(container.textContent).toContain("gpt-5.5 · medium");
  await pick("explorer", "xai/grok-4.5");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts).toEqual([{ url: `${apiBase}/api/codex-agent-roles/explorer`, body: { model: "xai/grok-4.5" } }]);
});

test("renders nothing and loads no model list when LazyCodex is not detected", async () => {
  rolesBody = { lazycodex: { detected: false, pluginEnabled: false, pluginInstalled: false }, omoJsonc: null, roles: [] };
  await mount();
  expect(container.innerHTML).toBe("");
  expect(fetched).toEqual([`${apiBase}/api/codex-agent-roles`]);
});

test("a failed role load shows the localized error with a retry that recovers the table", async () => {
  rolesFailure = { status: 500, body: { error: "EACCES: permission denied, open '/secret/path'" } };
  await mount();
  expect(container.textContent).toContain("Could not load Codex agent roles.");
  expect(container.textContent).not.toContain("EACCES");
  expect(container.querySelector("table")).toBeNull();
  const retry = [...container.querySelectorAll("button")].find(button => button.textContent === "Retry") as HTMLButtonElement;
  expect(retry).toBeDefined();
  rolesFailure = null;
  await act(async () => { retry.click(); });
  await settle();
  expect(container.textContent).not.toContain("Could not load Codex agent roles.");
  expect(container.textContent).toContain("explorer");
});

test("says when omo.jsonc was skipped because of its comments", async () => {
  rolesBody = { ...(rolesBody as object), omoJsonc: { state: "comments" } };
  omoWriteStatus = "skipped_comments";
  await mount();
  expect(container.textContent).toContain("omo.jsonc has comments");
  await pick("librarian", "gpt-5.5");
  await act(async () => { saveButton("librarian").click(); });
  await settle();
  expect(container.textContent).toContain("comments a save would remove");
});

test("a failed omo.jsonc mirror can be retried with the same model", async () => {
  omoWriteStatus = "write_failed";
  await mount();
  await pick("explorer", "xai/grok-4.5");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(container.textContent).toContain("omo.jsonc could not be written");
  expect(container.textContent).toContain("xai/grok-4.5");
  expect(saveButton("explorer").disabled).toBe(false);
  expect(saveButton("explorer").textContent).toBe("Retry omo.jsonc");
  omoWriteStatus = "written";
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "xai/grok-4.5" }, { model: "xai/grok-4.5" }]);
  expect(container.textContent).toContain("explorer now runs on xai/grok-4.5.");
  expect(saveButton("explorer").disabled).toBe(true);
  expect(saveButton("explorer").textContent).toBe("Save");
});

function pinExplorerEffort(effort: string): void {
  rolesBody = {
    ...(rolesBody as object),
    roles: [{ role: "explorer", model: "gpt-5.5", effort, omoJsoncModel: null }],
  };
}

async function saveEffortWithFailedMirror(): Promise<void> {
  omoWriteStatus = "write_failed";
  await pick("explorer", "high", "Reasoning effort (explorer)");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
}

test("retrying a failed mirror while the reload is still pending resends the saved effort", async () => {
  pinExplorerEffort("low");
  await mount();
  let release = () => {};
  rolesHold = new Promise<void>(resolve => { release = resolve; });
  await saveEffortWithFailedMirror();
  expect(saveButton("explorer").disabled).toBe(false);
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: "high" }, { model: "gpt-5.5", effort: "high" }]);
  await act(async () => { release(); });
  await settle();
});

test("retrying a failed mirror after a failed reload resends the saved effort", async () => {
  pinExplorerEffort("low");
  await mount();
  rolesFailure = { status: 500, body: { error: "unavailable" } };
  await saveEffortWithFailedMirror();
  expect(current("explorer")).toBe("gpt-5.5 · high");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: "high" }, { model: "gpt-5.5", effort: "high" }]);
});

test("a model-only save keeps an unchanged effort out of the PUT, even one the server would refuse", async () => {
  pinExplorerEffort("future-provider-effort");
  await mount();
  expect(container.textContent).toContain("gpt-5.5 · future-provider-effort");
  await pick("explorer", "xai/grok-4.5");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "xai/grok-4.5" }]);
  expect(container.textContent).toContain("xai/grok-4.5 · future-provider-effort");
  expect(container.textContent).not.toContain("Could not save");
});

test("none, minimal and ultra are efforts the role write accepts", () => {
  for (const effort of ["none", "minimal", "ultra"]) expect(validateAgentRoleEffort(effort)).toBe(effort);
  expect(() => validateAgentRoleEffort("future-provider-effort")).toThrow();
});

for (const reload of ["pending", "failed"] as const) {
  test(`a model-only mirror retry still omits the effort after a ${reload} reload`, async () => {
    pinExplorerEffort("future-provider-effort");
    await mount();
    omoWriteStatus = "write_failed";
    let release = () => {};
    if (reload === "pending") rolesHold = new Promise<void>(resolve => { release = resolve; });
    else rolesFailure = { status: 500, body: { error: "unavailable" } };
    await pick("explorer", "xai/grok-4.5");
    await act(async () => { saveButton("explorer").click(); });
    await settle();
    expect(saveButton("explorer").textContent).toBe("Retry omo.jsonc");
    await act(async () => { saveButton("explorer").click(); });
    await settle();
    expect(puts.map(entry => entry.body)).toEqual([{ model: "xai/grok-4.5" }, { model: "xai/grok-4.5" }]);
    await act(async () => { release(); });
    await settle();
  });
}

test("a failed save shows the localized message rather than the server text", async () => {
  putFailure = { status: 500, body: { error: "EACCES: permission denied, open '/secret/path'", code: "write_failed" } };
  await mount();
  await pick("explorer", "xai/grok-4.5");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(container.textContent).toContain("Could not save the model for explorer.");
  expect(container.textContent).not.toContain("EACCES");
});

function roleRow(role: string): HTMLElement {
  return [...container.querySelectorAll("tbody tr")].find(tr => tr.querySelector("td")?.textContent === role) as HTMLElement;
}

test("the model picker carries the full model id as its title, since a narrow cell truncates the visible one", async () => {
  await mount();
  expect(container.querySelector('[aria-label="Model for explorer"]')!.getAttribute("title")).toBe("gpt-5.5");
  expect(container.querySelector('[aria-label="Model for librarian"]')!.hasAttribute("title")).toBe(false);
  await pick("librarian", "xai/grok-4.5");
  expect(container.querySelector('[aria-label="Model for librarian"]')!.getAttribute("title")).toBe("xai/grok-4.5");
});

function current(role: string): string | null {
  return roleRow(role).querySelectorAll("td")[1]!.textContent;
}

async function effortOptions(role: string): Promise<Array<string | null>> {
  const trigger = container.querySelector(`[aria-label="Reasoning effort (${role})"]`) as HTMLButtonElement;
  await act(async () => { trigger.click(); });
  const options = [...testWindow.document.querySelectorAll('[role="option"]')].map(node => node.textContent);
  await act(async () => { trigger.click(); });
  return options;
}

for (const reloadFails of [false, true]) {
  test(`Inherit clears a pinned effort and preserves a null mirror retry (reload fails: ${reloadFails})`, async () => {
    pinExplorerEffort("high");
    await mount();
    expect(await effortOptions("explorer")).toEqual(["Inherit effort", "high", "low", "medium"]);
    expect(saveButton("explorer").disabled).toBe(true);
    await pick("explorer", "Inherit effort", "Reasoning effort (explorer)");
    expect(saveButton("explorer").disabled).toBe(false);
    omoWriteStatus = "write_failed";
    if (reloadFails) rolesFailure = { status: 503, body: { error: "unavailable" } };
    await act(async () => { saveButton("explorer").click(); });
    await settle();
    expect(current("explorer")).toBe("gpt-5.5");
    expect(await effortOptions("explorer")).toEqual(["Inherit effort", "low", "medium", "high"]);
    expect(saveButton("explorer").disabled).toBe(false);
    omoWriteStatus = "written";
    await act(async () => { saveButton("explorer").click(); });
    await settle();
    expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: null }, { model: "gpt-5.5", effort: null }]);
    expect(current("explorer")).toBe("gpt-5.5");
    expect(saveButton("explorer").disabled).toBe(true);
  });
}

for (const reloadFails of [false, true]) {
  test(`model changes retain an outstanding effort mirror write (reload fails: ${reloadFails})`, async () => {
    pinExplorerEffort("low");
    await mount();
    if (reloadFails) rolesFailure = { status: 503, body: { error: "unavailable" } };
    await saveEffortWithFailedMirror();
    expect(current("explorer")).toBe("gpt-5.5 · high");
    expect(await effortOptions("explorer")).toEqual(["Inherit effort", "high", "low", "medium"]);
    expect(saveButton("explorer").disabled).toBe(false);
    await pick("explorer", "xai/grok-4.5");
    omoWriteStatus = "written";
    await act(async () => { saveButton("explorer").click(); });
    await settle();
    expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: "high" }, { model: "xai/grok-4.5", effort: "high" }]);
    expect(current("explorer")).toBe("xai/grok-4.5 · high");
    expect(saveButton("explorer").disabled).toBe(true);
  });
}

test("a new effort choice outranks an outstanding mirror effort", async () => {
  pinExplorerEffort("low");
  await mount();
  await saveEffortWithFailedMirror();
  await pick("explorer", "xai/grok-4.5");
  await pick("explorer", "Inherit effort", "Reasoning effort (explorer)");
  expect(saveButton("explorer").disabled).toBe(false);
  omoWriteStatus = "written";
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: "high" }, { model: "xai/grok-4.5", effort: null }]);
  expect(current("explorer")).toBe("xai/grok-4.5");
  expect(saveButton("explorer").disabled).toBe(true);
});

test("a successful mirror with a failed reload publishes its confirmed model and effort", async () => {
  pinExplorerEffort("low");
  await mount();
  rolesFailure = { status: 503, body: { error: "unavailable" } };
  await pick("explorer", "xai/grok-4.5");
  await pick("explorer", "high", "Reasoning effort (explorer)");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "xai/grok-4.5", effort: "high" }]);
  expect(current("explorer")).toBe("xai/grok-4.5 · high");
  expect(await effortOptions("explorer")).toEqual(["Inherit effort", "high", "low", "medium"]);
  expect(saveButton("explorer").disabled).toBe(true);
  await pick("explorer", "Inherit effort", "Reasoning effort (explorer)");
  expect(saveButton("explorer").disabled).toBe(false);
});

test("a pre-save GET resolving late cannot overwrite a confirmed save", async () => {
  pinExplorerEffort("low");
  await mount();
  let release = () => {};
  rolesHold = new Promise<void>(resolve => { release = resolve; });
  const { invalidateClientResource } = await import("../src/client-resource");
  await act(async () => { invalidateClientResource(`lazycodex-role-models:${apiBase}`); });
  await settle();
  rolesFailure = { status: 503, body: { error: "unavailable" } };
  await pick("explorer", "high", "Reasoning effort (explorer)");
  await act(async () => { saveButton("explorer").click(); });
  await settle();
  await act(async () => { release(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ model: "gpt-5.5", effort: "high" }]);
  expect(current("explorer")).toBe("gpt-5.5 · high");
  expect(await effortOptions("explorer")).toEqual(["Inherit effort", "high", "low", "medium"]);
  expect(saveButton("explorer").disabled).toBe(true);
});

function inheritLibrarian(effort: string | null): void {
  rolesBody = {
    ...(rolesBody as object),
    roles: [
      { role: "explorer", model: "gpt-5.5", effort: null, omoJsoncModel: null },
      { role: "librarian", model: null, effort, omoJsoncModel: "omo/pick" },
    ],
  };
}

function librarianRow(): { model: string | null; effort: string | null; omoJsoncModel: string | null } {
  const { model, effort, omoJsoncModel } = (rolesBody as { roles: Array<{ role: string; model: string | null; effort: string | null; omoJsoncModel: string | null }> })
    .roles.find(row => row.role === "librarian")!;
  return { model, effort, omoJsoncModel };
}

for (const reloadFails of [false, true]) {
  test(`a role that inherits its model saves a new effort without a model (reload fails: ${reloadFails})`, async () => {
    inheritLibrarian("high");
    await mount();
    expect(current("librarian")).toBe("No model pin · high");
    expect(saveButton("librarian").disabled).toBe(true);
    await pick("librarian", "low", "Reasoning effort (librarian)");
    expect(saveButton("librarian").disabled).toBe(false);
    if (reloadFails) rolesFailure = { status: 503, body: { error: "unavailable" } };
    await act(async () => { saveButton("librarian").click(); });
    await settle();
    expect(puts).toEqual([{ url: `${apiBase}/api/codex-agent-roles/librarian`, body: { effort: "low" } }]);
    expect(librarianRow()).toEqual({ model: null, effort: "low", omoJsoncModel: "omo/pick" });
    expect(container.textContent).toContain("librarian now runs on No model pin · low.");
    expect(current("librarian")).toBe("No model pin · low");
    expect(saveButton("librarian").disabled).toBe(true);
    expect(saveButton("librarian").textContent).toBe("Save");
  });
}

test("Inherit effort clears a model-inheriting role's effort without a model", async () => {
  inheritLibrarian("high");
  await mount();
  await pick("librarian", "Inherit effort", "Reasoning effort (librarian)");
  expect(saveButton("librarian").disabled).toBe(false);
  await act(async () => { saveButton("librarian").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ effort: null }]);
  expect(current("librarian")).toBe("No model pin");
  expect(container.textContent).toContain("librarian now runs on No model pin.");
  expect(saveButton("librarian").disabled).toBe(true);
});

test("a role with neither a model nor an effort pin saves once an effort is picked", async () => {
  await mount();
  expect(current("librarian")).toBe("No model pin");
  expect(saveButton("librarian").disabled).toBe(true);
  expect(saveButton("librarian").textContent).toBe("Save");
  await pick("librarian", "high", "Reasoning effort (librarian)");
  await act(async () => { saveButton("librarian").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ effort: "high" }]);
  expect(current("librarian")).toBe("No model pin · high");
  expect(saveButton("librarian").disabled).toBe(true);
});

for (const [choice, sent] of [["low", "low"], ["Inherit effort", null]] as const) {
  for (const reload of ["pending", "failed"] as const) {
    test(`an effort-only mirror retry resends ${String(sent)} without a model after a ${reload} reload`, async () => {
      inheritLibrarian("high");
      await mount();
      omoWriteStatus = "write_failed";
      let release = () => {};
      if (reload === "pending") rolesHold = new Promise<void>(resolve => { release = resolve; });
      else rolesFailure = { status: 503, body: { error: "unavailable" } };
      await pick("librarian", choice, "Reasoning effort (librarian)");
      await act(async () => { saveButton("librarian").click(); });
      await settle();
      expect(container.textContent).toContain("omo.jsonc could not be written");
      expect(current("librarian")).toBe(sent ? `No model pin · ${sent}` : "No model pin");
      expect(saveButton("librarian").disabled).toBe(false);
      expect(saveButton("librarian").textContent).toBe("Retry omo.jsonc");
      omoWriteStatus = "written";
      await act(async () => { saveButton("librarian").click(); });
      await settle();
      expect(puts.map(entry => entry.body)).toEqual([{ effort: sent }, { effort: sent }]);
      expect(saveButton("librarian").disabled).toBe(true);
      expect(saveButton("librarian").textContent).toBe("Save");
      await act(async () => { release(); });
      await settle();
    });
  }
}

test("picking a model after a failed effort-only mirror sends both, and only then pins a model", async () => {
  inheritLibrarian("high");
  await mount();
  omoWriteStatus = "write_failed";
  await pick("librarian", "low", "Reasoning effort (librarian)");
  await act(async () => { saveButton("librarian").click(); });
  await settle();
  await pick("librarian", "xai/grok-4.5");
  expect(saveButton("librarian").textContent).toBe("Save");
  omoWriteStatus = "written";
  await act(async () => { saveButton("librarian").click(); });
  await settle();
  expect(puts.map(entry => entry.body)).toEqual([{ effort: "low" }, { model: "xai/grok-4.5", effort: "low" }]);
  expect(current("librarian")).toBe("xai/grok-4.5 · low");
});

async function mountHistory(options: { unavailable?: boolean; stale?: boolean; partial?: boolean; combined?: boolean; gap?: boolean; routeDrift?: boolean } = {}) {
  const [{ createRoot }, { LanguageProvider }, { default: OmoHistory }] = await Promise.all([
    import("react-dom/client"), import("../src/i18n/provider"), import("../src/pages/integrations/OmoHistory"),
  ]);
  const current = { model: "gpt-5.5", effort: "high" };
  const target = { model: null, effort: "low" };
  const changes = ["plan", "explorer", "plan"].map(role => ({ role, path: `agents/${role}.toml`, before: target, after: current }));
  let points = [
    { at: "2026-10-22T03:00:00Z", batch: "new", changes, mirrorChanged: true, deletable: false },
    { at: "2026-10-22T01:00:00Z", batch: "old", changes: changes.slice(0, 1), incomplete: true, deletable: true },
  ];
  const plan = {
    batch: "new", fingerprint: "initial", canApply: true, drift: false,
    roles: [{ role: "plan", path: "plan.toml", current, target, status: "change",
      omo: { current: { model: "mirror-old", reasoning: "high" }, target: { model: "mirror-new", reasoning: "low" } } }],
    omoJsonc: { path: "omo.jsonc", status: "change" },
  };
  const requests: string[] = [];
  const writes: unknown[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/client-integrations/restore/preview")) return json({
      version: 1, operation: "restore", clientId: "omo", state: "current", foreignEdit: "none",
      changes: [{ kind: "replace", path: "providers.opencodex" }, { kind: "snapshot", path: "$snapshot" }],
      fingerprint: `p1:${(options.routeDrift && writes.length ? "5" : "4").repeat(32)}`, canApply: true, willChange: true,
    });
    if (url.endsWith("/client-integrations/restore")) {
      writes.push(JSON.parse(String(init?.body)));
      if (options.routeDrift && writes.length === 1) return json({
        code: "integration_preview_stale", error: "changed", plan: {
          version: 1, operation: "restore", clientId: "omo", state: "current", foreignEdit: "drift",
          changes: [], canApply: false, willChange: false, refusalReason: "drift_requires_confirm", fingerprint: `p1:${"6".repeat(32)}`,
        },
      }, 409);
      return json({ ok: true, opId: "undo-route" });
    }
    if (init?.method === "DELETE") {
      points = points.filter(p => p.batch !== "old");
      return json({ ok: true, batch: "old" });
    }
    if (url.endsWith("/history/restore/preview")) return json(plan);
    if (url.endsWith("/history/restore")) {
      writes.push(JSON.parse(String(init?.body)));
      if (options.stale && writes.length === 1) return json({ code: "role_restore_stale", plan: { ...plan, fingerprint: "fresh" } }, 409);
      if (options.partial) return json({ code: "write_failed", rolledBack: false }, 500);
      return json({ ok: true, restores: "new" });
    }
    return json({ points, retiredAt: options.gap ? ["2026-10-22T02:30:00Z"] : [], historyUnavailable: options.unavailable });
  }) as typeof fetch;
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: mockFetch });
  function renderHistory() {
    root!.render(<LanguageProvider><OmoHistory apiBase={apiBase} active loading={false} failed={false}
      rows={[{ opId: "route", clientId: "omo", at: options.gap ? "2026-10-22T02:00:00Z" : options.combined ? "2026-10-22T04:00:00Z" : "2026-10-22T00:00:00Z", configPath: "models.json",
        kind: "apply", snapshot: "stored", undoable: true, deletable: false,
        omoChanges: { fields: ["models"], beforeCount: 1, afterCount: 3 } },
        ...(writes.length && options.combined ? [{ opId: "undo-route", clientId: "omo" as const, at: "2026-10-22T05:00:00Z",
          configPath: "models.json", kind: "restore" as const, snapshot: "stored" as const, undoable: true, deletable: false }] : [])]}
      onDelete={() => {}} refresh={renderHistory} /></LanguageProvider>);
  }
  await act(async () => {
    root = createRoot(container);
    renderHistory();
  });
  await settle();
  return { requests, writes };
}

async function press(selector: string) {
  await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
  await settle();
}

test("one rollback list interleaves role batches and route snapshots, keeping the newest point protected", async () => {
  const { requests } = await mountHistory();
  const rows = [...container.querySelectorAll(".integration-history-row")];
  expect(rows).toHaveLength(3);
  expect(container.querySelectorAll(".integration-history > ul > li")).toHaveLength(2);
  expect(container.querySelectorAll(".integration-history-older li")).toHaveLength(1);
  expect(rows[0]!.closest("details")).toBeNull();
  expect(rows[1]!.closest("details")).toBeNull();
  const summaries = rows.map(row => row.querySelector("summary")!.textContent);
  expect(summaries[0]).toContain("Role settings changed (2)");
  expect(summaries[0]).toContain("agents/*.toml, omo.jsonc");
  expect(summaries[0]).not.toContain("plan");
  expect(summaries[1]).toContain("models.json");
  expect(summaries[2]).toContain("plan.toml");
  for (const row of rows) {
    expect(row.querySelectorAll("button")).toHaveLength(2);
    const details = row.querySelector("details")!;
    expect(details.open).toBe(false);
    details.querySelector("summary")!.click();
    expect(details.open).toBe(true);
  }
  expect(rows[0]!.textContent).toContain("agents/explorer.toml");
  expect(rows[1]!.textContent).toContain("providers.opencodex.models (1 → 3)");
  expect(rows[2]!.querySelector("button")!.disabled).toBe(true);
  expect(rows[2]!.closest("details")?.open).toBe(false);
  expect(container.querySelectorAll("button[aria-label^='Delete']:disabled")).toHaveLength(2);
  await press("button[aria-label^='Delete']:not(:disabled)");
  expect(requests.some(path => path.includes("?batch="))).toBe(false);
  await press("dialog .btn-primary");
  expect(requests).toContain(apiBase + "/api/codex-agent-roles/history?batch=old");
  expect(container.querySelectorAll(".integration-history-row")).toHaveLength(2);
});

test("preview shows inheritance and requires another confirmation after drift", async () => {
  const { writes } = await mountHistory({ stale: true });
  await press(".integration-history-row button");
  expect(container.querySelector("dialog")!.textContent).toContain("No model pin");
  expect(writes).toHaveLength(0);
  await press("dialog .btn-primary");
  expect(container.textContent).toContain("Review the updated plan");
  await press("dialog .btn-primary");
  expect(writes).toEqual([{ batch: "new", planFingerprint: "initial" }, { batch: "new", planFingerprint: "fresh" }]);
  expect(container.querySelector("dialog")).toBeNull();
});

test("a role point previews both files, binds both writes and reports a partial restore", async () => {
  const { writes } = await mountHistory({ combined: true, partial: true });
  await press(".integration-history > ul > li:nth-child(2) button");
  expect(container.querySelector("dialog")!.textContent).toContain("plan.toml");
  expect(container.querySelector("dialog")!.textContent).toContain("mirror-old (high) → mirror-new (low)");
  expect(container.querySelector("dialog")!.textContent).toContain("History for models.json starts later");
  expect(writes).toHaveLength(0);
  await press("dialog .btn-primary");
  expect(writes).toEqual([
    { opId: "route", operation: "restore", planFingerprint: `p1:${"4".repeat(32)}`, confirmDrift: false },
    { batch: "new", planFingerprint: "initial" },
  ]);
  expect(container.textContent).toContain("models.json was restored");
  expect(container.textContent).toContain("Undo models.json");
  expect(container.textContent).toContain("Some role files could not be rolled back");
});

test("a route cannot skip a deleted role boundary and substitute a newer role", async () => {
  await mountHistory({ gap: true });
  const buttons = container.querySelectorAll<HTMLButtonElement>(".integration-history > ul > li .omo-actions button:first-child");
  expect(buttons[0]!.disabled).toBe(false);
  expect(buttons[1]!.disabled).toBe(true);
});

test("drift discovered on submit needs a fresh preview and confirmation before either write", async () => {
  const { writes } = await mountHistory({ combined: true, routeDrift: true });
  await press(".integration-history > ul > li:nth-child(2) button");
  await press("dialog .btn-primary");
  expect(writes).toHaveLength(1);
  expect(container.textContent).toContain("Review the updated plan");
  await press("dialog .btn-primary");
  expect(writes[1]).toMatchObject({ confirmDrift: true, planFingerprint: `p1:${"5".repeat(32)}` });
  expect(writes[2]).toMatchObject({ batch: "new" });
});

test("failed restores never report success", async () => {
  await mountHistory({ partial: true });
  await press(".integration-history-row button");
  await press("dialog .btn-primary");
  expect(container.textContent).toContain("Some role files could not be rolled back");
});

test("a broken role journal leaves route history visible with a retry", async () => {
  await mountHistory({ unavailable: true });
  expect(container.textContent).toContain("The change history could not be read");
  expect(container.textContent).toContain("models.json");
  expect(container.querySelectorAll(".integration-history > ul > li")).toHaveLength(1);
  expect(container.querySelector(".integration-history-older")).toBeNull();
});

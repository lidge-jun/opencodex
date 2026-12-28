import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import Combos from "../src/pages/Combos";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests, invalidateClientResource } from "../src/client-resource";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../src/session-list-cache";
import { parseComboList } from "../src/combo-workspace-data";
import { chooseOption, selectOptionValues, selectTrigger, selectValue } from "./helpers/custom-select";

const API_BASE = "http://localhost";
const CACHE_KEY = `ocx.combos.workspace.v4:${API_BASE}`;
const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let root: Root | undefined;
let container: HTMLElement;
const originalFetch = globalThis.fetch;

type CatalogRow = {
  provider: string;
  id: string;
  disabled?: boolean;
  inputModalities?: string[];
  reasoningEfforts?: string[];
};
type Target = { provider: string; model: string };
const hiddenImage: CatalogRow = {
  provider: "vision", id: "hidden", disabled: true,
  inputModalities: ["text", "image"], reasoningEfforts: ["low", "high"],
};
const textModel: CatalogRow = {
  provider: "text", id: "plain", inputModalities: ["text"], reasoningEfforts: ["high", "xhigh"],
};
const audioModel: CatalogRow = {
  provider: "audio", id: "listen", inputModalities: ["audio"], reasoningEfforts: ["high"],
};
const target = (row: CatalogRow): Target => ({ provider: row.provider, model: row.id });
const combo = (targets: Target[], extra: Record<string, unknown> = {}) => ({
  id: "hidden-test", revision: "fixture-revision", model: "combo/hidden-test", strategy: "failover", stickyLimit: 1,
  imageInput: "auto", targets, ...extra,
});

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: `${API_BASE}/#models/combos` });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow.window },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  container.remove();
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

function mockCatalog(rows: CatalogRow[], targets: Target[], extra: Record<string, unknown> = {}, defaults: Record<string, string> = {}) {
  const providers = Object.fromEntries([...new Set([...rows.map(row => row.provider), ...targets.map(row => row.provider), ...Object.keys(defaults)])]
    .map(name => [name, { adapter: "openai-chat", baseUrl: "https://provider.example/v1", defaultModel: defaults[name] }]));
  let modelRequests = 0;
  let gate: Promise<void> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/models") {
      modelRequests += 1;
      await gate;
      return Response.json([...rows, { provider: "combo", id: "hidden-test" }]);
    }
    if (path === "/api/combos") return Response.json({ combos: [combo(targets, extra)] });
    if (path === "/api/config") return Response.json({ providers });
    if (path === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return {
    requests: () => modelRequests,
    defer: () => {
      let release!: () => void;
      gate = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
  };
}

async function mount(active = true) {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase={API_BASE} active={active} /></LanguageProvider>); });
}

async function openDetail() {
  const rail = container.querySelector<HTMLButtonElement>(".combos-workspace-rail-row");
  expect(rail).not.toBeNull();
  await act(async () => { rail!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
}

function imageSwitch(scope: ParentNode = container) {
  const control = scope.querySelector<HTMLButtonElement>('button[aria-label="Image / multimodal"]');
  expect(control).not.toBeNull();
  return control!;
}
function expectImages(supported: boolean, scope: ParentNode = container) {
  expect(imageSwitch(scope).disabled).toBe(!supported);
  expect(imageSwitch(scope).getAttribute("aria-checked")).toBe(String(supported));
}
/** The effort picker's option values (the app's Select, opened and closed to read them). */
async function effortValues(selector = "#cwi-effort") {
  return selectOptionValues(selectTrigger(container, selector));
}
const MODEL = '[role="combobox"][aria-label="Model"]';
async function chooseProvider(provider: string, scope: ParentNode = container) {
  await chooseOption(selectTrigger(scope, '[role="combobox"][aria-label="Provider"]'), provider);
}

test("a disabled image-capable target enables the Image switch and stays visible in its selected row", async () => {
  mockCatalog([hiddenImage], [target(hiddenImage)]);
  await mount();
  await openDetail();
  expectImages(true);
  expect(selectValue(selectTrigger(container, MODEL))).toBe("hidden");
  expect(await effortValues()).toEqual(["", "low", "high"]);
});

// Text-capable members are covered by the Vision Sidecar, so they keep images on.
for (const [name, targets] of [
  ["text-only", [target(textModel)]],
  ["mixed image/text", [target(hiddenImage), target(textModel)]],
] as const) {
  test(`${name} targets keep the Image switch on through the Vision Sidecar`, async () => {
    mockCatalog([hiddenImage, textModel], [...targets]);
    await mount();
    await openDetail();
    expectImages(true);
  });
}

// Members the sidecar cannot cover still force the switch off.
for (const [name, targets] of [
  ["unknown", [{ provider: "vision", model: "missing" }]],
  ["audio-only", [target(audioModel)]],
  ["mixed text/audio-only", [target(textModel), target(audioModel)]],
] as const) {
  test(`${name} targets keep the Image switch off`, async () => {
    mockCatalog([hiddenImage, textModel, audioModel], [...targets]);
    await mount();
    await openDetail();
    expectImages(false);
  });
}

for (const provider of ["vision", "text"]) {
  test(`same id under two providers uses ${provider}'s capabilities`, async () => {
    mockCatalog([
      { ...textModel, id: "shared" },
      { ...hiddenImage, id: "shared" },
    ], [{ provider, model: "shared" }]);
    await mount();
    await openDetail();
    // The text row is sidecar-eligible, so both resolve to an enabled Image switch;
    // the provider still decides which reasoning ladder applies.
    expectImages(true);
    expect(await effortValues()).toEqual(provider === "vision" ? ["", "low", "high"] : ["", "high", "xhigh"]);
  });
}

test("disabled targets contribute their differing reasoning ladders to the intersection", async () => {
  mockCatalog([hiddenImage, { ...textModel, disabled: true }], [target(hiddenImage), target(textModel)]);
  await mount();
  await openDetail();
  expect(await effortValues()).toEqual(["", "high"]);
});

for (const mode of ["strict", "adaptive"] as const) {
  test(`${mode} mode respects a disabled target's empty reasoning ladder`, async () => {
    mockCatalog([hiddenImage, { ...textModel, disabled: true, reasoningEfforts: [] }],
      [target(hiddenImage), target(textModel)], { reasoningEffortMode: mode });
    await mount();
    await openDetail();
    expect(await effortValues()).toEqual(mode === "strict" ? [""] : ["", "low", "high"]);
    const adaptive = container.querySelector<HTMLButtonElement>('button[aria-label="Adaptive reasoning ladder"]')!;
    await act(async () => { adaptive.click(); });
    expect(await effortValues()).toEqual(mode === "strict" ? ["", "low", "high"] : [""]);
  });
}

test("JEV selected-target effort controls use the disabled row's advertised ladder", async () => {
  mockCatalog([hiddenImage], [target(hiddenImage)], { strategy: "jev" });
  await mount();
  await openDetail();
  expect([...container.querySelectorAll<HTMLInputElement>("[data-jev-effort]")].map(input => input.value)).toEqual(["low", "high"]);
  expect(container.textContent).not.toContain("Reasoning efforts unknown");
});

test("hidden models including the provider default appear once in new and existing member pickers", async () => {
  mockCatalog([hiddenImage, { ...hiddenImage, id: "visible", disabled: false }], [target(hiddenImage)], {}, { vision: "hidden" });
  await mount();
  await openDetail();
  expect(selectValue(selectTrigger(container, MODEL))).toBe("hidden");
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Add combo"]')!.click(); });
  const dialog = container.querySelector("dialog")!;
  await chooseProvider("vision", dialog);
  const options = await selectOptionValues(selectTrigger(dialog, MODEL));
  expect(options).toEqual(["", "hidden", "visible"]);
  const model = selectTrigger(dialog, MODEL);
  await chooseOption(model, "hidden");
  expect(selectValue(model)).toBe("hidden");
  expectImages(true, dialog);
});

test("all-hidden catalogs remain selectable and old filtered caches are ignored", async () => {
  writeSessionListCacheEntry(`ocx.combos.workspace.v1:${API_BASE}`, {
    combos: parseComboList({ combos: [combo([target(hiddenImage)])] }),
    providers: [{ name: "vision" }], models: [], cataloguedComboIds: ["hidden-test"],
  });
  const api = mockCatalog([hiddenImage, { ...hiddenImage, id: "other" }], [target(hiddenImage)]);
  await mount();
  expect(api.requests()).toBe(1);
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Add combo"]')!.click(); });
  const dialog = container.querySelector("dialog")!;
  await chooseProvider("vision", dialog);
  expect(await selectOptionValues(selectTrigger(dialog, MODEL)))
    .toEqual(["", "hidden", "other"]);
});

test("editing can select and save a hidden model without changing its visibility", async () => {
  const visible = { ...hiddenImage, id: "visible", disabled: false };
  mockCatalog([hiddenImage, visible], [target(visible)]);
  const fetchCatalog = globalThis.fetch;
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      writes.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init.body)) });
      return Response.json({ success: true });
    }
    return fetchCatalog(input, init);
  }) as typeof fetch;
  await mount();
  await openDetail();
  const model = selectTrigger(container, MODEL);
  expect(await selectOptionValues(model)).toEqual(["", "hidden", "visible"]);
  await chooseOption(model, "hidden");
  const save = container.querySelector<HTMLButtonElement>("#cwi-edit-save")!;
  expect(save.disabled).toBe(false);
  await act(async () => { save.click(); });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ path: "/api/combos", body: { combo: { targets: [target(hiddenImage)] } } });
  expect(hiddenImage.disabled).toBe(true);
});

test("revision conflict reloads and keeps the dashboard draft", async () => {
  const visible = { ...hiddenImage, id: "visible", disabled: false };
  mockCatalog([hiddenImage, visible], [target(visible)], { revision: "old" });
  const fetchCatalog = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      writes++;
      expect(JSON.parse(String(init.body)).ifRevision).toBe("old");
      return Response.json({ code: "combo_revision_conflict" }, { status: 409 });
    }
    if (writes && new URL(String(input)).pathname === "/api/combos") return Response.json({ combos: [combo([target(visible)], { revision: "new" })] });
    return fetchCatalog(input, init);
  }) as typeof fetch;
  await mount();
  await openDetail();
  await chooseOption(selectTrigger(container, MODEL), "hidden");
  await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  expect(writes).toBe(1);
  expect(selectValue(selectTrigger(container, MODEL))).toBe("hidden");
  expect(container.textContent).toContain("The saved settings changed on this server while you were editing");
});

test("a combo removed on the server keeps the draft and Recreate creates it only if the id is free", async () => {
  const visible = { ...hiddenImage, id: "visible", disabled: false };
  mockCatalog([hiddenImage, visible], [target(visible)], { revision: "old" });
  const fetchCatalog = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) return Response.json({ code: "combo_revision_conflict" }, { status: 409 });
      return Response.json({ success: true, id: body.id, model: "combo/" + String(body.id), combo: { ...(body.combo as object), revision: "recreated" } });
    }
    if (bodies.length === 1 && new URL(String(input)).pathname === "/api/combos") return Response.json({ combos: [] });
    return fetchCatalog(input, init);
  }) as typeof fetch;
  await mount();
  await openDetail();
  await chooseOption(selectTrigger(container, MODEL), "hidden");
  await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  expect(bodies[0]!.ifRevision).toBe("old");
  expect(selectValue(selectTrigger(container, MODEL))).toBe("hidden");
  expect(container.textContent).toContain("This combo was removed on this server while you were editing");
  expect(container.querySelector("#cwi-edit-save")?.textContent).toBe("Recreate");
  await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).not.toHaveProperty("ifRevision");
  expect(bodies[1]).not.toHaveProperty("renameFrom");
  expect(bodies[1]!.ifAbsent).toBe(true);
  expect((bodies[1]!.combo as { targets: Array<{ model: string }> }).targets.map(t => t.model)).toEqual(["hidden"]);
});

test("Recreate keeps the description and the cooldown and effort settings, and reports no conflict", async () => {
  const visible = { ...hiddenImage, id: "visible", disabled: false };
  const retained = { description: "Night shift", cooldownMs: 45_000, waitForCooldownMs: 12_000, defaultEffort: "high", defaultEffortMode: "force" };
  mockCatalog([hiddenImage, visible], [target(visible)], { revision: "old", ...retained });
  const fetchCatalog = globalThis.fetch;
  let rows: unknown[] | undefined;
  let created: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (!body.ifAbsent) {
        rows = [];
        return Response.json({ code: "combo_revision_conflict" }, { status: 409 });
      }
      created = { ...(body.combo as object), revision: "recreated" };
      rows = [{ ...created, id: body.id, model: "combo/" + String(body.id) }];
      return Response.json({ success: true, id: body.id, model: "combo/" + String(body.id), combo: created });
    }
    if (rows && new URL(String(input)).pathname === "/api/combos") return Response.json({ combos: rows });
    return fetchCatalog(input, init);
  }) as typeof fetch;
  await mount();
  await openDetail();
  await chooseOption(selectTrigger(container, MODEL), "hidden");
  const save = async () => {
    await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
    await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  };
  await save();
  expect(container.querySelector("#cwi-edit-save")?.textContent).toBe("Recreate");
  await save();
  expect(created).toMatchObject(retained);
  expect(container.textContent).not.toContain("The saved settings changed on this server while you were editing");
  expect(container.querySelector("#cwi-edit-save")?.textContent).toBe("Save");
  expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
});

test("Add creates only if the id is free and keeps the dialog when another client took it", async () => {
  const visible = { ...hiddenImage, id: "visible", disabled: false };
  mockCatalog([hiddenImage, visible], [target(visible)]);
  const fetchCatalog = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ code: "combo_revision_conflict" }, { status: 409 });
    }
    return fetchCatalog(input, init);
  }) as typeof fetch;
  await mount();
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Add combo"]')!.click(); });
  const dialog = container.querySelector("dialog")!;
  const idInput = dialog.querySelector<HTMLInputElement>("#cwi-new-id")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(idInput, "fresh");
    idInput.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
  });
  await chooseProvider("vision", dialog);
  await chooseOption(selectTrigger(dialog, MODEL), "visible");
  const create = [...dialog.querySelectorAll<HTMLButtonElement>(".cwi-modal-actions button")].find(button => button.textContent === "Create combo")!;
  await act(async () => { create.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ id: "fresh", ifAbsent: true });
  expect(bodies[0]).not.toHaveProperty("ifRevision");
  expect(container.querySelector("dialog")).not.toBeNull();
  expect(container.querySelector("dialog")!.textContent).toContain("A combo with this id already exists.");
});

test("JEV decision model suggestions include hidden models but exclude the JEV combo itself", async () => {
  mockCatalog([hiddenImage], [target(hiddenImage)], { strategy: "jev", decisionModel: "vision/hidden" });
  await mount();
  await openDetail();
  const routes = [...container.querySelectorAll<HTMLOptionElement>('datalist[id$="-decision-model-options"] option')]
    .map(option => option.value);
  expect(routes).toContain("vision/hidden");
  expect(routes).not.toContain("combo/hidden-test");
});

test("a default missing from the catalog still gets a picker placeholder", async () => {
  mockCatalog([hiddenImage], [target(hiddenImage)], {}, { lagged: "missing-default" });
  await mount();
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Add combo"]')!.click(); });
  const dialog = container.querySelector("dialog")!;
  await chooseProvider("lagged", dialog);
  expect(await selectOptionValues(selectTrigger(dialog, MODEL))).toEqual(["", "missing-default"]);
  expectImages(false, dialog);
});

test("cache remount and live revalidation preserve hidden-target capabilities", async () => {
  const api = mockCatalog([hiddenImage], [target(hiddenImage)]);
  await mount();
  await openDetail();
  expectImages(true);
  const cached = readSessionListCacheEntry<{ capabilityModels: CatalogRow[]; models: CatalogRow[] }>(CACHE_KEY)!;
  expect(cached.data.capabilityModels).toEqual([{
    provider: "vision", id: "hidden", inputModalities: ["text", "image"], reasoningEfforts: ["low", "high"],
    visionSidecarConsumer: false,
  }]);
  expect(cached.data.models).toEqual(cached.data.capabilityModels);
  await act(async () => { root!.unmount(); });
  root = undefined;
  clearClientResourceStoresForTests();
  const release = api.defer();
  await mount();
  await openDetail();
  expectImages(true);
  expect(api.requests()).toBe(1); // Fresh cache renders without fetching again.
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  expect(api.requests()).toBe(2);
  expect(container.querySelector(".combos-workspace-shell-body")!.getAttribute("aria-busy")).toBe("true");
  expectImages(true);
  await act(async () => { release(); });
  expect(container.querySelector(".combos-workspace-shell-body")!.getAttribute("aria-busy")).toBe("false");
  expectImages(true);
  expect(await effortValues()).toEqual(["", "low", "high"]);
});

test("the open workspace refreshes routing revision on its polling tick", async () => {
  const api = mockCatalog([hiddenImage], [target(hiddenImage)]);
  const originalSetInterval = globalThis.setInterval;
  const ticks: Array<() => void> = [];
  globalThis.setInterval = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 60_000 && typeof callback === "function") ticks.push(() => callback(...args));
    return originalSetInterval(callback, delay, ...args);
  }) as typeof setInterval;
  try {
    await mount();
    await openDetail();
    const before = readSessionListCacheEntry<{ routingRevision: string }>(CACHE_KEY)!.data.routingRevision;
    expect(ticks.length).toBeGreaterThan(0);
    await act(async () => { for (const tick of ticks) tick(); });
    expect(api.requests()).toBe(2);
    const after = readSessionListCacheEntry<{ routingRevision: string }>(CACHE_KEY)!.data.routingRevision;
    expect(Number(after)).toBeGreaterThan(Number(before));
  } finally {
    globalThis.setInterval = originalSetInterval;
  }
});

test("an older cache entry without capabilityModels uses its models metadata", async () => {
  writeSessionListCacheEntry(CACHE_KEY, {
    combos: parseComboList({ combos: [combo([target(hiddenImage)])] }),
    providers: [{ name: "vision" }], models: [hiddenImage], cataloguedComboIds: ["hidden-test"],
  });
  globalThis.fetch = (async () => { throw new Error("inactive cached page must not fetch"); }) as typeof fetch;
  await mount(false);
  await openDetail();
  expectImages(true);
  expect(await effortValues()).toEqual(["", "low", "high"]);
});

test("the add panel retains image and effort metadata after a selected model becomes disabled", async () => {
  const row = { ...hiddenImage, disabled: false };
  mockCatalog([row], [target(hiddenImage)]);
  await mount();
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Add combo"]')!.click(); });
  const dialog = container.querySelector("dialog")!;
  await chooseProvider("vision", dialog);
  expectImages(true, dialog);
  expect(await effortValues("#cwi-new-effort")).toEqual(["", "low", "high"]);
  row.disabled = true;
  row.reasoningEfforts = [];
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  expectImages(true, dialog);
  expect(await effortValues("#cwi-new-effort")).toEqual([""]);
  expect(selectValue(selectTrigger(dialog, MODEL))).toBe("hidden");
  await act(async () => { dialog.querySelector<HTMLButtonElement>('button[aria-label="Adaptive reasoning ladder"]')!.click(); });
  expect(await effortValues("#cwi-new-effort")).toEqual(["", "low", "medium", "high", "xhigh", "max", "ultra"]);
});

test("adaptive union offers the combined ladder and lets one image target enable images", async () => {
  mockCatalog([hiddenImage, { ...audioModel, reasoningEfforts: ["medium", "xhigh"] }],
    [target(hiddenImage), target(audioModel)], { capabilityPolicy: "union", reasoningEffortMode: "adaptive" });
  await mount();
  await openDetail();
  expectImages(true);
  expect(await effortValues()).toEqual(["", "low", "medium", "high", "xhigh"]);
  await chooseOption(selectTrigger(container, "#cwi-edit-capability"), "intersection");
  expectImages(false);
  expect(await effortValues()).toEqual([""]);
});

test("a saved combo with a busy catalog shows a refresh warning and stays saved", async () => {
  const targets = [target(hiddenImage)];
  const settings = { capabilityPolicy: "union", contextWindowPolicy: "min", revision: "before" };
  mockCatalog([hiddenImage], targets, settings);
  const fetchCatalog = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PUT") return fetchCatalog(input, init);
    const { combo: patch } = JSON.parse(String(init.body));
    Object.assign(settings, patch, { revision: "after" });
    return Response.json({ success: true, id: "hidden-test", combo: combo(targets, settings),
      catalogRefresh: { status: "skipped", reason: "busy", retryable: true } });
  }) as typeof fetch;
  await mount();
  await openDetail();
  await chooseOption(selectTrigger(container, "#cwi-edit-window"), "max");
  const save = container.querySelector<HTMLButtonElement>("#cwi-edit-save")!;
  await act(async () => { save.click(); });
  expect(container.querySelector(".combos-workspace-shell-banner .notice-warn")?.textContent).toContain("ocx sync");
  expect(selectValue(selectTrigger(container, "#cwi-edit-window"))).toBe("max");
  expect(save.disabled).toBe(true);
});

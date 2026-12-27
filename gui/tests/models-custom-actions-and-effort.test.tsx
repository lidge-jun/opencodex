import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import Models from "../src/pages/Models";

const globals = [
  "document", "window", "navigator", "localStorage", "sessionStorage",
  "IS_REACT_ACT_ENVIRONMENT", "setInterval", "clearInterval", "fetch",
] as const;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;

const customRow = {
  provider: "anthropic",
  id: "claude-custom-1",
  namespaced: "anthropic/claude-custom-1",
  disabled: false,
  custom: true,
  customId: "custom-1",
  displayName: "Claude Custom 1",
  contextWindow: 200_000,
  inputModalities: ["text", "image"],
  reasoningEfforts: ["low", "medium", "high"],
  defaultReasoningEffort: "high",
};

const discoveredRow = {
  provider: "anthropic",
  id: "claude-sonnet-5",
  namespaced: "anthropic/claude-sonnet-5",
  disabled: false,
  inputModalities: ["text", "image", "audio"],
};

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousGlobals;
  root = null;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    setInterval: { configurable: true, value: () => 1 },
    clearInterval: { configurable: true, value: () => {} },
  });
  // Native dialog.showModal() is absent in happy-dom; stub minimal open state so in-app confirmAction works.
  if (typeof testWindow.HTMLDialogElement !== "undefined") {
    testWindow.HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    testWindow.HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
  }
  testWindow.localStorage.setItem("ocx-models-collapsed:v2", JSON.stringify([]));
  container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container as never);
});

afterEach(async () => {
  clearClientResourceStoresForTests();
  try {
    if (root) {
      const current = root;
      await act(async () => { current.unmount(); });
    }
  } finally {
    root = null;
    testWindow.close();
    for (const key of globals) {
      const descriptor = previousGlobals[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

const flush = () => act(async () => {
  await new Promise(resolve => testWindow.setTimeout(resolve, 0));
  await Promise.resolve();
});

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
  });
}

async function mountModels(
  modelRows: Array<Record<string, unknown>>,
  options: { pickerResponse?: () => Response | Promise<Response> } = {},
) {
  const posts: Array<Record<string, unknown>> = [];
  const puts: Array<Record<string, unknown>> = [];
  const deletes: string[] = [];
  testWindow.sessionStorage.setItem("ocx.models.catalog.v1:http://localhost", JSON.stringify({
    models: modelRows,
    providers: [{ name: "anthropic", liveModels: true, models: modelRows.map(row => row.id) }],
    selectedModels: {},
    disabled: [],
    contextCaps: {},
    contextCapValue: 350_000,
  }));
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/custom-models") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ id: "custom-new", ...JSON.parse(String(init.body)) }, { status: 201 });
    }
    if (url.includes("/api/custom-models/") && init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ id: "custom-1", ...JSON.parse(String(init.body)) });
    }
    if (url.includes("/api/custom-models/") && init?.method === "DELETE") {
      deletes.push(url);
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/models")) return Response.json(modelRows);
    if (url.endsWith("/api/providers")) {
      return Response.json([{ name: "anthropic", liveModels: true, models: modelRows.map(row => row.id) }]);
    }
    if (url.endsWith("/api/selected-models")) return Response.json({ selected: {} });
    if (url.endsWith("/api/provider-context-caps")) return Response.json({ caps: {} });
    if (url.endsWith("/api/aliases")) return Response.json({ providers: {}, models: {}, defaults: { global: false, providers: {} } });
    if (url.endsWith("/api/model-presets")) return Response.json({ providers: {} });
    if (url.endsWith("/api/model-discovery")) return Response.json({ policy: "on", providers: {}, recentArrivals: {} });
    if (url.endsWith("/api/shadow-call-settings")) return Response.json({ enabled: false, model: "" });
    if (url.endsWith("/api/auto-review-settings")) return Response.json({ enabled: false, model: "" });
    if (url.endsWith("/api/v2")) return Response.json({ enabled: false, agentsMaxThreadsConflict: false, multiAgentMode: "default" });
    if (url.endsWith("/api/subagent-models")) {
      if (options.pickerResponse) return await options.pickerResponse();
      return Response.json({
        pickerAvailable: modelRows.map(row => `anthropic/${String(row.id)}`),
        pickerOrder: [],
        pickerOrderMode: null,
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <Models apiBase="http://localhost" reportRestart={() => {}} />
      </LanguageProvider>,
    );
  });
  await flush();
  return { posts, puts, deletes };
}

test("custom model rows surface keyboard-accessible Edit and Delete buttons directly in the row action bar without hovering, with in-app confirmation", async () => {
  const windowConfirmCalled = { count: 0 };
  (testWindow as unknown as { confirm: () => boolean }).confirm = () => {
    windowConfirmCalled.count++;
    return true;
  };
  const { deletes } = await mountModels([customRow, discoveredRow]);

  const rowWraps = [...container.querySelectorAll<HTMLElement>(".model-row-wrap")];
  const customWrap = rowWraps.find(el => el.textContent?.includes("claude-custom-1"))!;
  expect(customWrap).toBeTruthy();

  // Unified badges render directly on the row.
  expect(customWrap.textContent).toContain("Custom");
  expect(customWrap.textContent).toContain("Image input");
  expect(customWrap.textContent).toContain("Default: High");

  // Edit and Delete buttons are immediately visible in .models-model-actions (no hover needed).
  const actions = customWrap.querySelector<HTMLElement>(".models-model-actions")!;
  const editButton = actions.querySelector<HTMLButtonElement>('button[aria-label="Edit custom model anthropic/claude-custom-1"]')!;
  const deleteButton = actions.querySelector<HTMLButtonElement>('button[aria-label="Delete custom model anthropic/claude-custom-1"]')!;
  expect(editButton?.textContent).toBe("Edit");
  expect(deleteButton?.textContent).toBe("Delete");

  // Focusing reveals the informational tooltip without duplicating Edit/Delete buttons inside it.
  await act(async () => {
    customWrap.dispatchEvent(new testWindow.FocusEvent("focusin", { bubbles: true }));
  });
  const tip = customWrap.querySelector<HTMLElement>(".model-tip")!;
  expect(tip).toBeTruthy();
  expect(tip.querySelector(".model-tip-actions")).toBeNull();
  expect(tip.textContent).toContain("Default effort");
  expect(tip.textContent).toContain("High");

  // Clicking Delete opens an in-app confirmation dialog (never window.confirm).
  await act(async () => { deleteButton.click(); });
  await flush();
  expect(windowConfirmCalled.count).toBe(0);
  const confirmDialog = testWindow.document.querySelector<HTMLElement>("dialog.modal-overlay")!;
  expect(confirmDialog).toBeTruthy();
  expect(confirmDialog.textContent).toContain("Claude Custom 1");

  // Cancel sends zero DELETE requests.
  const cancelBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Cancel")!;
  await act(async () => { cancelBtn.click(); });
  await flush();
  expect(deletes).toHaveLength(0);

  // Confirming Delete sends DELETE /api/custom-models/custom-1.
  await act(async () => { deleteButton.click(); });
  await flush();
  const confirmDialog2 = testWindow.document.querySelector<HTMLElement>("dialog.modal-overlay")!;
  const confirmBtn = [...confirmDialog2.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Delete")!;
  await act(async () => { confirmBtn.click(); });
  await flush();
  expect(deletes).toEqual(["http://localhost/api/custom-models/custom-1"]);
  expect(windowConfirmCalled.count).toBe(0);
});

test("CustomModelDialog supports defaultReasoningEffort on Add and Edit and clears it when removed from ladder", async () => {
  const { posts, puts } = await mountModels([customRow]);

  // 1. Add custom model with reasoning override + defaultReasoningEffort = "high".
  const addButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent?.includes("Add custom model"))!;
  await act(async () => { addButton.click(); });
  const addDialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
  await typeInto(addDialog.querySelector<HTMLInputElement>('input[placeholder^="e.g. qwen"]')!, "my-reasoning-model");

  const overrideCheckbox = [...addDialog.querySelectorAll<HTMLLabelElement>("label")]
    .find(label => label.textContent?.includes("Override reasoning effort"))!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => { overrideCheckbox.click(); });

  const defaultSelect = addDialog.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Default level"]')!;
  expect(defaultSelect).toBeTruthy();
  await act(async () => { defaultSelect.click(); });
  const highOption = [...testWindow.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    .find(opt => opt.textContent === "High")!;
  await act(async () => { highOption.click(); });

  const submitAdd = [...addDialog.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Add")!;
  await act(async () => { submitAdd.click(); });
  await flush();

  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    provider: "anthropic",
    modelId: "my-reasoning-model",
    defaultReasoningEffort: "high",
  });

  // 2. Edit customRow: pre-fills defaultReasoningEffort="high"; unchecking "High" clears default to null.
  const editButton = container.querySelector<HTMLButtonElement>('button[aria-label="Edit custom model anthropic/claude-custom-1"]')!;
  await act(async () => { editButton.click(); });
  const editDialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
  const editDefaultTrigger = editDialog.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Default level"]')!;
  expect(editDefaultTrigger.textContent).toContain("High");

  const highCheckbox = [...editDialog.querySelectorAll<HTMLLabelElement>("label")]
    .find(label => label.textContent?.trim() === "High")!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => { highCheckbox.click(); });
  expect(editDefaultTrigger.textContent).toContain("—");

  const submitUpdate = [...editDialog.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Update")!;
  await act(async () => { submitUpdate.click(); });
  await flush();

  expect(puts).toHaveLength(1);
  expect(puts[0]).toMatchObject({
    modelId: "claude-custom-1",
    reasoningEfforts: ["low", "medium"],
    defaultReasoningEffort: null,
  });
});

test("searching with no matching models renders an explicit empty-search state with a Clear search button", async () => {
  // Provider needs > PAGE / 2 (30) rows to render the per-provider search input.
  const manyRows = Array.from({ length: 32 }, (_, idx) => ({
    provider: "anthropic",
    id: `claude-model-${idx}`,
    namespaced: `anthropic/claude-model-${idx}`,
    disabled: false,
  }));
  await mountModels(manyRows);

  const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search models…"]')!;
  expect(searchInput).toBeTruthy();
  await typeInto(searchInput, "nonexistent-xyz");
  expect(container.textContent).toContain('No models match "nonexistent-xyz".');

  const clearBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Clear search")!;
  expect(clearBtn).toBeTruthy();
  await act(async () => { clearBtn.click(); });
  await flush();
  expect(searchInput.value).toBe("");
  expect(testWindow.document.activeElement).toBe(searchInput);
  expect(container.textContent).toContain("claude-model-0");
});

test("leaving the Catalog tab mid-picker-save and returning does not leave picker controls stuck in Applying (P1-1)", async () => {
  await mountModels([customRow]);
  const prevFetch = globalThis.fetch;
  let putAborted = false;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/subagent-models") && init?.method === "PUT") {
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          putAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  // Expand Model settings panel
  const settingsSummary = container.querySelector<HTMLElement>("summary")!;
  await act(async () => { settingsSummary.click(); });
  await flush();

  // Pick "A–Z by model" and click Apply
  const orderTrigger = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  expect(orderTrigger).toBeTruthy();
  await act(async () => { orderTrigger.click(); });
  const alphaOpt = [...testWindow.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    .find(opt => opt.textContent?.includes("A–Z"))!;
  await act(async () => { alphaOpt.click(); });

  const applyBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Apply order")!;
  await act(async () => { applyBtn.click(); });
  expect(applyBtn.textContent).toBe("Applying…");

  // Switch away to Combos tab, then return to Catalog tab
  const combosTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Combos"))!;
  const catalogTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Models"))!;
  await act(async () => { combosTab.click(); });
  await flush();
  expect(putAborted).toBe(true);

  await act(async () => { catalogTab.click(); });
  await flush();

  const restoredTrigger = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  const restoredApply = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Apply order" || btn.textContent === "Applying…")!;
  expect(restoredApply.textContent).toBe("Apply order");
  expect(restoredApply.disabled).toBe(false);
  expect(restoredTrigger.disabled).toBe(false);
  expect(restoredTrigger.textContent).toContain("Default");
});

test("an unsaved picker-order selection resets to the saved mode after a Catalog tab round-trip (P1-2)", async () => {
  await mountModels([customRow]);
  const settingsSummary = container.querySelector<HTMLElement>("summary")!;
  await act(async () => { settingsSummary.click(); });
  await flush();

  const orderTrigger = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  await act(async () => { orderTrigger.click(); });
  const alphaOpt = [...testWindow.document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    .find(opt => opt.textContent?.includes("A–Z"))!;
  await act(async () => { alphaOpt.click(); });
  expect(orderTrigger.textContent).toContain("A–Z");

  // Do NOT apply; switch to Combos and return to Catalog.
  const combosTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Combos"))!;
  const catalogTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Models"))!;
  await act(async () => { combosTab.click(); });
  await flush();
  await act(async () => { catalogTab.click(); });
  await flush();

  const restoredTrigger = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  expect(restoredTrigger.textContent).toContain("Default");
});

test("CustomModelDialog displays translated network error instead of raw browser Failed to fetch", async () => {
  await mountModels([customRow]);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith("/api/custom-models") && init?.method === "POST") {
      throw new TypeError("Failed to fetch");
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  const addButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent?.includes("Add custom model"))!;
  await act(async () => { addButton.click(); });
  const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
  await typeInto(dialog.querySelector<HTMLInputElement>('input[placeholder^="e.g. qwen"]')!, "offline-model");
  const submitAdd = [...dialog.querySelectorAll<HTMLButtonElement>("button")]
    .find(btn => btn.textContent === "Add")!;
  await act(async () => { submitAdd.click(); });
  await flush();

  expect(dialog.textContent).toContain("Network error");
  expect(dialog.textContent).not.toContain("Failed to fetch");
});

test("cached Custom picker order stays pinned across Catalog -> Combos -> Catalog even when late GETs return another mode (P2 #3)", async () => {
  const customPickerPayload = {
    pickerAvailable: ["anthropic/claude-custom-1", "anthropic/claude-sonnet-5"],
    pickerOrder: ["anthropic/claude-sonnet-5", "anthropic/claude-custom-1"],
    pickerOrderMode: null,
    chosen: [],
  };
  testWindow.sessionStorage.setItem(
    "ocx.models.catalog.v1:http://localhost:picker-order",
    JSON.stringify(customPickerPayload),
  );

  let getCount = 0;
  const pendingLateGets: Array<(payload: Record<string, unknown>) => void> = [];
  await mountModels([customRow, discoveredRow], {
    pickerResponse: () => {
      getCount++;
      if (getCount === 1) return Response.json(customPickerPayload);
      return new Promise<Response>(resolve => {
        pendingLateGets.push(payload => resolve(Response.json(payload)));
      });
    },
  });

  const settingsSummary = container.querySelector<HTMLElement>("summary")!;
  await act(async () => { settingsSummary.click(); });
  await flush();

  // Switch Catalog -> Combos -> Catalog while cached settings are Custom.
  const combosTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Combos"))!;
  const catalogTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent?.includes("Models"))!;
  await act(async () => { combosTab.click(); });
  await flush();
  await act(async () => { catalogTab.click(); });
  await flush();

  const triggerBeforeLateGet = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  expect(triggerBeforeLateGet.textContent).toContain("Custom order");
  expect(pendingLateGets.length).toBeGreaterThanOrEqual(1);

  // Resolve EVERY pending late GET with a different mode (changed elsewhere): Custom must stay
  // pinned so the custom order editor does not unmount and lose an unsaved draft.
  await act(async () => {
    const resolvers = pendingLateGets.splice(0);
    for (const resolve of resolvers) {
      resolve({
        pickerAvailable: ["anthropic/claude-custom-1", "anthropic/claude-sonnet-5"],
        pickerOrder: ["anthropic/claude-custom-1", "anthropic/claude-sonnet-5"],
        pickerOrderMode: "alphabetical",
        chosen: [],
      });
    }
    await new Promise(resolve => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });

  const triggerAfterLateGet = container.querySelector<HTMLButtonElement>('button.select-trigger[aria-label="Picker order"]')!;
  expect(triggerAfterLateGet.textContent).toContain("Custom order");
});

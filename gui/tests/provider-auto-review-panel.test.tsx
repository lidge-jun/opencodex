import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import type { ProviderUpdatePatch } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import { chooseOption, selectOptionValues, selectValue } from "./helpers/custom-select";

/**
 * #9489: the provider-wide and per-model auto-review reviewers are set from the provider's
 * Settings tab, and each row shows the reviewer the catalog writer actually resolves and where it
 * comes from. A provider clear sends only autoReviewModel and a model clear sends only that model's
 * entry, so the API's per-key merge keeps every other choice.
 */
const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
const API_BASE = "/provider-auto-review";
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let root: Root | null;
let requested: string[];

const EFFECTIVE = {
  rows: [
    { slug: "gpt-5.6-sol", target: null, source: "none" },
    { slug: "9router/flash", provider: "9router", modelKey: "flash", target: "gpt-5.6-sol", source: "model" },
    { slug: "9router/muse", provider: "9router", modelKey: "muse", target: "9router/muse", source: "provider" },
    { slug: "other/x", provider: "other", modelKey: "x", target: null, source: "none" },
  ],
  selectors: ["gpt-5.6-sol", "9router/flash", "9router/muse", "other/x"],
};

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#providers/workspace" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requested = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      requested.push(path);
      if (path === `${API_BASE}/api/auto-review-settings/effective`) return Response.json(EFFECTIVE);
      return Response.json({});
    },
  });
  root = null;
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
  }
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

function router(fields: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    name: "9router", adapter: "openai-responses", baseUrl: "https://router.example.test/v1", authMode: "key",
    autoReviewModel: "9router/muse",
    autoReviewModelOverrides: { flash: "gpt-5.6-sol", legacy: "9router/muse" },
    ...fields,
  };
}

async function mount(item: WorkspaceItem): Promise<{ container: HTMLElement; patches: ProviderUpdatePatch[] }> {
  const patches: ProviderUpdatePatch[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <ProviderSettings item={item} apiBase={API_BASE} onUpdateProvider={async (_name, patch) => { patches.push(patch); return { ok: true }; }} />
      </LanguageProvider>,
    );
  });
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
  return { container, patches };
}

function panel(container: HTMLElement): HTMLElement {
  const heading = [...container.querySelectorAll("h3")].find(node => node.textContent === "Auto-review model");
  expect(heading).toBeTruthy();
  return heading!.closest("section") as HTMLElement;
}

test("shows this provider's rows with the resolved reviewer and its source", async () => {
  const { container } = await mount(router());
  const section = panel(container);
  const rows = [...section.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  expect(rows.map(row => row.dataset.model)).toEqual(["flash", "muse"]);
  expect(rows[0]!.textContent).toContain("gpt-5.6-sol");
  expect(rows[0]!.textContent).toContain("Model override");
  expect(rows[1]!.textContent).toContain("Provider reviewer");
  expect(selectValue(rows[0]!.querySelector("[role=combobox]")!)).toBe("gpt-5.6-sol");
  expect(selectValue(rows[1]!.querySelector("[role=combobox]")!)).toBe("");
  const providerSelect = section.querySelector<HTMLButtonElement>("label [role=combobox]")!;
  expect(selectValue(providerSelect)).toBe("9router/muse");
  expect(await selectOptionValues(providerSelect)).toEqual(["", ...EFFECTIVE.selectors]);
  // An override whose key matches no catalog row stays visible and clearable.
  expect(section.textContent).toContain("legacy");
  expect(requested).toContain(`${API_BASE}/api/auto-review-settings/effective`);
});

test("inheriting the provider reviewer sends only autoReviewModel: null", async () => {
  const { container, patches } = await mount(router());
  await chooseOption(panel(container).querySelector<HTMLButtonElement>("label [role=combobox]")!, "");
  expect(patches).toEqual([{ autoReviewModel: null }]);
});

test("clearing one model sends only that model's entry", async () => {
  const { container, patches } = await mount(router());
  await chooseOption(panel(container).querySelector<HTMLButtonElement>("tr[data-model=flash] [role=combobox]")!, "");
  expect(patches).toEqual([{ autoReviewModelOverrides: { flash: null } }]);
});

test("choosing a reviewer for a model without one adds only that entry", async () => {
  const { container, patches } = await mount(router());
  await chooseOption(panel(container).querySelector<HTMLButtonElement>("tr[data-model=muse] [role=combobox]")!, "gpt-5.6-sol");
  expect(patches).toEqual([{ autoReviewModelOverrides: { muse: "gpt-5.6-sol" } }]);
});

test("an override keyed by the raw id is replaced under that same key", async () => {
  const { container, patches } = await mount(router({ autoReviewModelOverrides: { "flash ": "gpt-5.6-sol" } }));
  await chooseOption(panel(container).querySelector<HTMLButtonElement>("tr[data-model=flash] [role=combobox]")!, "9router/muse");
  expect(patches).toEqual([{ autoReviewModelOverrides: { "flash ": "9router/muse" } }]);
});

test("an unmatched override is cleared on its own", async () => {
  const { container, patches } = await mount(router());
  const clear = [...panel(container).querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Clear");
  await act(async () => { clear!.click(); });
  expect(patches).toEqual([{ autoReviewModelOverrides: { legacy: null } }]);
});

test("the native OpenAI provider has no auto-review panel", async () => {
  const { container } = await mount({ name: "openai", adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "forward" });
  expect([...container.querySelectorAll("h3")].some(node => node.textContent === "Auto-review model")).toBe(false);
  expect(requested).not.toContain(`${API_BASE}/api/auto-review-settings/effective`);
});

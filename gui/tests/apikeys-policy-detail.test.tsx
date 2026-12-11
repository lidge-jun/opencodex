import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import ApiKeysWorkspace, { type ApiKeysWorkspaceProps } from "../src/components/apikeys-workspace/ApiKeysWorkspace";
import type { ApiKeyEntry, ApiKeyPolicyPatch } from "../src/pages/api-keys-utils";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

const friend: ApiKeyEntry = {
  id: "k1",
  name: "friend",
  prefix: "ocx_data_aaaaaaaa...",
  createdAt: "2026-12-01T00:00:00.000Z",
  usage: { requests7d: 3, totalRequests: 3, lastUsedAt: "2026-12-10T00:00:00.000Z" },
  status: "disabled",
  disabled: true,
  allowedModels: ["test/gpt-test"],
  budgets: [{
    id: "b1", metric: "usd", limit: 20, period: "month", used: 5, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  }],
};

const usageBody = {
  summary: { requests: 3, inputTokens: 1200, outputTokens: 300, totalTokens: 1500, estimatedCostUsd: 5, unpricedRequests: 0 },
  models: [{ provider: "test", model: "gpt-test", requests: 3, totalTokens: 1500, estimatedCostUsd: 5 }],
};

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    fetch: { configurable: true, value: async () => Response.json(usageBody) },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function openDetail(
  onUpdatePolicy: ApiKeysWorkspaceProps["onUpdatePolicy"],
  overrides: Partial<ApiKeysWorkspaceProps> = {},
): Promise<HTMLElement> {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const props: ApiKeysWorkspaceProps = {
    apiBase: "",
    keys: [friend],
    keysLoading: false,
    keysLoadFailed: false,
    endpoints: {
      baseUrl: "http://127.0.0.1:10100/v1",
      responses: "http://127.0.0.1:10100/v1/responses",
      chatCompletions: "http://127.0.0.1:10100/v1/chat/completions",
      messages: "http://127.0.0.1:10100/v1/messages",
      models: "http://127.0.0.1:10100/v1/models",
    },
    claudeCodeEnabled: true,
    newName: "",
    creating: false,
    newKey: null,
    copied: false,
    filteredModels: [],
    planModels: [
      { id: "test/gpt-test", displayName: "gpt-test", provider: "test", custom: true },
      { id: "test/gpt-other", displayName: "gpt-other", provider: "test", custom: true },
    ],
    modelsLoading: false,
    modelsLoadFailed: false,
    modelCount: 2,
    hasModelData: true,
    modelQuery: "",
    copiedModelId: null,
    modelTests: {},
    canTestModels: false,
    attributionSince: "2026-07-01T00:00:00.000Z",
    authMatrix: [],
    onNewNameChange: () => {},
    onCreate: () => {},
    onDismissNewKey: () => {},
    onCopyKey: () => {},
    onDelete: async () => true,
    onRename: async () => true,
    onUpdatePolicy,
    onModelQueryChange: () => {},
    onRetryModels: () => {},
    onCopyModelId: () => {},
    onTestModel: () => {},
    sourceLabel: () => "proxy",
    protocolLabel: protocol => protocol,
    ...overrides,
  };
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><ApiKeysWorkspace {...props} /></LanguageProvider>);
  });
  const name = container.querySelector<HTMLButtonElement>(".awi-keylist-name")!;
  await act(async () => { name.click(); });
  // Let the consumption read resolve.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return container;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim() === label);
  if (!found) throw new Error("no button " + label);
  return found;
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
  });
}

/** Opens the select a visible label names and returns its option labels. */
async function selectOptions(container: HTMLElement, label: string): Promise<string[]> {
  const forId = [...container.querySelectorAll("label")].find(candidate => candidate.textContent === label)!.htmlFor;
  await act(async () => { document.getElementById(forId)!.click(); });
  return [...document.querySelectorAll('[role="option"]')].map(option => option.textContent ?? "");
}

test("the key detail shows status, consumption, budgets and access", async () => {
  const container = await openDetail(async () => true);
  const text = container.textContent ?? "";
  expect(text).toContain("Disabled");
  expect(text).toContain("Consumption");
  expect(text).toContain("gpt-test");
  expect(text).toContain("$5.00 of $20.00");
  expect(text).toContain("Per month");
  expect(button(container, "Selected models").getAttribute("aria-pressed")).toBe("true");
  const progress = container.querySelector('[role="progressbar"]')!;
  expect(progress.getAttribute("aria-valuenow")).toBe("5");
  expect(progress.getAttribute("aria-valuemax")).toBe("20");
});

test("detail edits send one targeted policy patch each", async () => {
  const calls: Array<[string, ApiKeyPolicyPatch]> = [];
  const container = await openDetail(async (id, patch) => { calls.push([id, patch]); return true; });

  await act(async () => { button(container, "Enable").click(); });
  expect(calls.at(-1)).toEqual(["k1", { disabled: false }]);

  await act(async () => { container.querySelector<HTMLButtonElement>(".akp-budget-remove")!.click(); });
  expect(calls.at(-1)).toEqual(["k1", { budgets: null }]);

  // Unchecking the only model would read as unrestricted on the server, so save waits for a choice.
  const checkbox = container.querySelector<HTMLInputElement>(".akp-check input")!;
  await act(async () => { checkbox.click(); });
  expect(button(container, "Save access").disabled).toBe(true);
  await act(async () => { button(container, "All models").click(); });
  await act(async () => { button(container, "Save access").click(); });
  expect(calls.at(-1)).toEqual(["k1", { allowedModels: null, allowedProviders: null, allowMeteredComboTargets: false }]);
});

test("the pickers offer routed destinations, never alias, Fast or effort selector rows", async () => {
  const container = await openDetail(async () => true, {
    keys: [{ ...friend, allowedModels: undefined }],
    planModels: [
      { id: "test/gpt-test", displayName: "test/gpt-test", provider: "test", custom: true },
      { id: "test/gpt-test--fast", displayName: "test/gpt-test--fast", provider: "test", custom: true },
      { id: "test/gpt-test--high", displayName: "test/gpt-test--high", provider: "test", custom: true },
      { id: "SEK-gpt-mini", displayName: "SEK-gpt-mini", provider: "seek", custom: true, nativeId: "seek/gpt-mini" },
    ],
  });
  await act(async () => { button(container, "Selected models").click(); });
  await typeInto(container.querySelector<HTMLInputElement>(".akp-picker-search")!, "gpt");
  const listed = [...container.querySelectorAll(".akp-check code")].map(code => code.textContent);
  expect(listed).toEqual(["seek/gpt-mini", "test/gpt-test"]);

  await act(async () => { button(container, "Add budget").click(); });
  expect(await selectOptions(container, "Applies to")).toEqual([
    "All models", "All seek models", "All test models", "seek/gpt-mini", "test/gpt-test",
  ]);
});


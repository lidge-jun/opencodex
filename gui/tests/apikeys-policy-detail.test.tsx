import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import ApiKeysWorkspace, { type ApiKeysWorkspaceProps } from "../src/components/apikeys-workspace/ApiKeysWorkspace";
import ApiKeyUsageSection from "../src/components/apikeys-workspace/ApiKeyUsageSection";
import {
  MAX_API_KEY_BUDGET_LIMIT,
  MAX_API_KEY_BUDGETS,
  type ApiKeyEntry,
  type ApiKeyPolicyPatch,
  type ApiKeyPolicySaveResult,
} from "../src/pages/api-keys-utils";
import { apiKeyBudgetSchema, MAX_API_KEY_BUDGETS as SERVER_MAX_API_KEY_BUDGETS } from "../../src/config/schema/leaf-validators";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

const SAVED: ApiKeyPolicySaveResult = { ok: true };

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

async function renderWorkspace(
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
    localeTag: "en-US",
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
    onRename: async () => ({ ok: true }),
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
  return container;
}

async function openDetail(
  onUpdatePolicy: ApiKeysWorkspaceProps["onUpdatePolicy"],
  overrides: Partial<ApiKeysWorkspaceProps> = {},
): Promise<HTMLElement> {
  const container = await renderWorkspace(onUpdatePolicy, overrides);
  const name = container.querySelector<HTMLButtonElement>(".awi-keylist-name")!;
  await act(async () => { name.click(); });
  // Let the consumption read resolve.
  await settle();
  return container;
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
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

async function choose(container: HTMLElement, label: string, option: string): Promise<void> {
  await selectOptions(container, label);
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(candidate => candidate.textContent === option);
  if (!found) throw new Error("no option " + option);
  await act(async () => { found.click(); });
}

function limitInput(container: HTMLElement): HTMLInputElement {
  const forId = [...container.querySelectorAll("label")].find(candidate => candidate.textContent === "Limit")!.htmlFor;
  return document.getElementById(forId) as HTMLInputElement;
}

/** happy-dom does not submit a form from its submit button, so dispatch the submit itself. */
async function submitBudget(container: HTMLElement): Promise<void> {
  const form = container.querySelector<HTMLFormElement>(".akp-budget-form")!;
  await act(async () => { form.dispatchEvent(new testWindow.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
}

test("the key detail shows status, consumption, budgets and access", async () => {
  const container = await openDetail(async () => SAVED);
  const text = container.textContent ?? "";
  expect(text).toContain("Disabled");
  expect(text).toContain("Consumption");
  expect(text).toContain("gpt-test");
  expect(text).toContain("$5.00 of $20.00");
  expect(text).toContain("Estimated cost (USD) · Per month");
  expect(button(container, "Selected models").getAttribute("aria-pressed")).toBe("true");
  // Segmented buttons carry their own translated name, as the design system asks.
  expect(button(container, "Selected models").getAttribute("aria-label")).toBe("Selected models");
  expect(button(container, "30 days").getAttribute("aria-label")).toBe("30 days");
  const progress = container.querySelector('[role="progressbar"]')!;
  expect(progress.getAttribute("aria-valuenow")).toBe("5");
  expect(progress.getAttribute("aria-valuemax")).toBe("20");
  const name = progress.getAttribute("aria-labelledby")!.split(" ").map(id => container.querySelector(`#${id}`)?.textContent);
  expect(name).toEqual(["All models", "Estimated cost (USD) · Per month"]);
  expect(container.querySelector(".akp-budget-remove")!.getAttribute("aria-label")).toBe("Remove budget: All models, Estimated cost (USD) · Per month");
});

test("detail edits send one targeted policy patch each", async () => {
  const calls: Array<[string, ApiKeyPolicyPatch]> = [];
  const container = await openDetail(async (id, patch) => { calls.push([id, patch]); return SAVED; });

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

test("a failed Enable or Disable keeps the key's status and says the save failed", async () => {
  const container = await openDetail(async () => ({ ok: false, kind: "failed" }));
  const badge = () => container.querySelector(".akp-title-row .badge")?.textContent;
  expect(badge()).toBe("Disabled");
  await act(async () => { button(container, "Enable").click(); });
  expect(badge()).toBe("Disabled");
  expect(button(container, "Enable").disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not save the change. Try again.");

  const active = await openDetail(async () => ({ ok: false, kind: "failed" }), {
    keys: [{ ...friend, status: "active", disabled: undefined }],
  });
  await act(async () => { button(active, "Disable").click(); });
  expect(active.querySelector(".akp-title-row .badge")?.textContent).toBe("Active");
  expect(button(active, "Disable").disabled).toBe(false);
  expect(active.querySelector('[role="alert"]')?.textContent).toBe("Could not save the change. Try again.");
});

test("choosing providers saves them as the key's allowed providers", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; });
  await act(async () => { button(container, "Selected providers").click(); });
  expect(button(container, "Save access").disabled).toBe(true);
  const chip = [...container.querySelectorAll<HTMLInputElement>(".akp-chip input")]
    .find(input => input.closest("label")!.textContent === "test")!;
  await act(async () => { chip.click(); });
  await act(async () => { button(container, "Save access").click(); });
  expect(calls.at(-1)).toEqual({ allowedModels: ["test/gpt-test"], allowedProviders: ["test"], allowMeteredComboTargets: false });
});

test("access controls stay locked while their save runs, so no edit is lost when it lands", async () => {
  let finish!: (result: Awaited<ReturnType<NonNullable<ApiKeysWorkspaceProps["onUpdatePolicy"]>>>) => void;
  const container = await openDetail(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { button(container, "All models").click(); });
  await act(async () => { button(container, "Save access").click(); });
  const controls = () => [
    ...container.querySelectorAll<HTMLInputElement>(".akp-check input, .akp-chip input"),
    button(container, "All models"), button(container, "Selected models"),
    button(container, "All providers"), button(container, "Selected providers"),
  ];
  expect(controls().every(control => control.disabled)).toBe(true);
  await act(async () => { finish(SAVED); });
  expect(controls().every(control => !control.disabled)).toBe(true);
});

test("budgets say when earlier usage is still being counted, could not be counted, or cannot be read", async () => {
  const notices = (container: HTMLElement) => [...container.querySelectorAll('[aria-labelledby="akp-budgets-title"] .notice')]
    .map(notice => notice.textContent);
  expect(notices(await openDetail(async () => SAVED, { budgetHistory: "complete" }))).toEqual([]);
  expect(notices(await openDetail(async () => SAVED, { budgetHistory: "importing" })))
    .toEqual(["Counting this key's earlier usage. Until it finishes, budget usage is unavailable and the requests budgets cover are refused for now."]);
  expect(notices(await openDetail(async () => SAVED, { budgetHistory: "incomplete" })))
    .toEqual(["Earlier usage could not be counted in full, so budgets may show less than was really spent."]);
  expect(notices(await openDetail(async () => SAVED, {
    keys: [{ ...friend, budgets: [{ ...friend.budgets![0]!, used: 0, unavailable: "storage" }] }],
  }))).toEqual(["Budget storage cannot be read. Requests these budgets cover are refused until it can."]);
});

test("usage lost in a restart says so and offers to accept the gap", async () => {
  const calls: Array<[string, ApiKeyPolicyPatch]> = [];
  const container = await openDetail(async (id, patch) => { calls.push([id, patch]); return SAVED; }, {
    keys: [{ ...friend, budgets: [{ ...friend.budgets![0]!, used: 0, unavailable: "unrecovered" }] }],
  });
  expect([...container.querySelectorAll('[aria-labelledby="akp-budgets-title"] .notice')].map(notice => notice.textContent))
    .toEqual(["Some usage of this key was lost in a restart and cannot be counted. Requests these budgets cover are refused until you accept that it is missing."]);
  await act(async () => { button(container, "Accept missing usage").click(); });
  expect(calls).toEqual([["k1", { acceptMissingBudgetUsage: true }]]);
});

test("a budget whose usage cannot be counted yet says so instead of showing zero, in the detail and in the list", async () => {
  const counting: ApiKeyEntry = { ...friend, budgets: [{ ...friend.budgets![0]!, used: 0, unavailable: "importing" }] };
  const container = await openDetail(async () => SAVED, { keys: [counting], budgetHistory: "importing" });
  const budget = container.querySelector(".akp-budget")!;
  expect(budget.querySelector(".akp-budget-used")?.textContent).toBe("Usage unavailable");
  expect(budget.textContent).not.toContain("$0.00");
  const progress = budget.querySelector('[role="progressbar"]')!;
  expect(progress.getAttribute("aria-valuetext")).toBe("Usage unavailable");
  expect(progress.hasAttribute("aria-valuenow")).toBe(false);
  expect(budget.querySelector(".badge")).toBeNull();
  const list = await renderWorkspace(async () => SAVED, { keys: [counting] });
  expect(list.querySelector(".akp-list-budget")?.textContent).toBe("Budget usage unavailable");
});

test("earlier usage logged under a name that is both a namespace label and a provider is shown apart from each budget's total", async () => {
  // A provider named `openai-desktop`, and a Codex account namespace `desktop` logged under that same name.
  const budgets: ApiKeyEntry["budgets"] = [
    { ...friend.budgets![0]!, id: "namespace", metric: "requests", limit: 100, provider: "openai", used: 12, ambiguous: 7 },
    { ...friend.budgets![0]!, id: "named", metric: "requests", limit: 100, provider: "openai-desktop", used: 3, ambiguous: 7 },
    { ...friend.budgets![0]!, id: "all", metric: "requests", limit: 100, used: 22 },
  ];
  const container = await openDetail(async () => SAVED, { keys: [{ ...friend, budgets }] });
  const rows = [...container.querySelectorAll<HTMLElement>(".akp-budget")];
  expect(rows.map(row => [row.querySelector(".akp-budget-target")?.textContent, row.querySelector(".akp-budget-used")?.textContent]))
    .toEqual([["All openai models", "12 of 100"], ["All openai-desktop models", "3 of 100"], ["All models", "22 of 100"]]);
  const note = "7 from earlier requests is not counted: they were logged under a name that may be a Codex account namespace or a provider with the same name.";
  expect(rows.map(row => row.querySelector(".akp-budget-ambiguous")?.textContent ?? null)).toEqual([note, note, null]);
  // The bar measures only what the budget counts.
  expect(rows[0]!.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("12");
});

test("the pickers offer routed destinations, never alias, Fast or effort selector rows", async () => {
  const container = await openDetail(async () => SAVED, {
    keys: [{ ...friend, allowedModels: undefined }],
    planModels: [
      { id: "test/gpt-test", displayName: "test/gpt-test", provider: "test", custom: true },
      { id: "test/gpt-test--fast", displayName: "test/gpt-test--fast", provider: "test", custom: true },
      { id: "test/gpt-test--high", displayName: "test/gpt-test--high", provider: "test", custom: true },
      { id: "SEK-gpt-mini", displayName: "SEK-gpt-mini", provider: "seek", custom: true, nativeId: "seek/gpt-mini" },
      { id: "github-copilot/auto", displayName: "github-copilot/auto", provider: "github-copilot", custom: true },
    ],
  });
  await act(async () => { button(container, "Selected models").click(); });
  await typeInto(container.querySelector<HTMLInputElement>(".akp-picker-search")!, "/");
  const listed = [...container.querySelectorAll(".akp-check code")].map(code => code.textContent);
  // Copilot Auto stays an access choice; usage is recorded under the model it picks, so no budget can name it.
  expect(listed).toEqual(["github-copilot/auto", "seek/gpt-mini", "test/gpt-test"]);

  await act(async () => { button(container, "Add budget").click(); });
  expect(await selectOptions(container, "Applies to")).toEqual([
    "All models", "All github-copilot models", "All seek models", "All test models", "seek/gpt-mini", "test/gpt-test",
  ]);
});


test("adding a budget sends the saved list with a provider- or model-scoped budget appended", async () => {
  const calls: Array<[string, ApiKeyPolicyPatch]> = [];
  const container = await openDetail(async (id, patch) => { calls.push([id, patch]); return SAVED; });
  const saved = { id: "b1", metric: "usd", limit: 20, period: "month" };

  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "12.5");
  await choose(container, "Applies to", "All test models");
  await submitBudget(container);
  expect(calls.at(-1)).toEqual(["k1", { budgets: [saved, { metric: "usd", limit: 12.5, period: "month", provider: "test" }] }]);
  expect(container.querySelector(".akp-budget-form")).toBeNull();

  await act(async () => { button(container, "Add budget").click(); });
  await choose(container, "Measure", "Tokens");
  await typeInto(limitInput(container), "100000");
  await choose(container, "Period", "Per day");
  await choose(container, "Applies to", "test/gpt-test");
  await submitBudget(container);
  expect(calls.at(-1)).toEqual(["k1", { budgets: [saved, { metric: "tokens", limit: 100000, period: "day", model: "test/gpt-test" }] }]);
});

test("a budget limit must be positive, and whole for tokens and requests", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; });
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "0");
  expect(container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`)?.textContent)
    .toBe("Enter an amount greater than zero.");
  await choose(container, "Measure", "Tokens");

  for (const rejected of ["1.5", "0", "-3"]) {
    await typeInto(limitInput(container), rejected);
    expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
    const reason = container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`);
    expect(reason?.textContent).toBe("Enter a whole number greater than zero.");
    expect(button(container, "Add").disabled).toBe(true);
  }
  await submitBudget(container);
  expect(calls).toEqual([]);

  await typeInto(limitInput(container), "2");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  expect(limitInput(container).hasAttribute("aria-describedby")).toBe(false);
  expect(button(container, "Add").disabled).toBe(false);
});

test("a budget limit is a decimal text field read in the locale's format, with any number of cents", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; });
  await act(async () => { button(container, "Add budget").click(); });
  const input = limitInput(container);
  // No native number field: its step and minimum would refuse 12.345 behind the reason shown here.
  expect(input.type).toBe("text");
  expect(input.inputMode).toBe("decimal");
  expect(input.hasAttribute("step")).toBe(false);
  expect(input.hasAttribute("min")).toBe(false);

  for (const rejected of ["abc", "1e3", "1,5,0", "-2"]) {
    await typeInto(limitInput(container), rejected);
    expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
  }
  await typeInto(limitInput(container), "12.345");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 12.345, period: "month" });
});

test("an English budget limit reads a comma as a thousands separator, never as a decimal point", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; });
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "1,000");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 1000, period: "month" });

  await act(async () => { button(container, "Add budget").click(); });
  await choose(container, "Measure", "Tokens");
  await typeInto(limitInput(container), "250,000");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "tokens", limit: 250000, period: "month" });
});

test("a malformed budget limit names the expected format instead of asking for a positive amount", async () => {
  const container = await openDetail(async () => SAVED);
  await act(async () => { button(container, "Add budget").click(); });
  const reason = () => container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`)?.textContent;
  for (const ungrouped of ["0.5", "012"]) {
    await typeInto(limitInput(container), ungrouped);
    expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  }
  // "0,500" is no grouping anyone writes, so it is not read as five hundred.
  for (const malformed of ["12,5", "1,00", "0,500", "1e3", "abc"]) {
    await typeInto(limitInput(container), malformed);
    expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
    expect(reason()).toBe("Enter a number written like 1,234.50.");
    expect(button(container, "Add").disabled).toBe(true);
  }
  await choose(container, "Measure", "Tokens");
  expect(reason()).toBe("Enter a number written like 100,000.");
});

test("a French budget limit reads a comma or a point as the decimal point and a space as grouping", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; }, { localeTag: "fr-FR" });
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "12,5");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 12.5, period: "month" });

  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "1 000,25");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 1000.25, period: "month" });

  // A phone's decimal keypad may offer a point whatever the dashboard's locale.
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "12.5");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 12.5, period: "month" });

  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "1.000,50");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`)?.textContent)
    .toBe("Enter a number written like 1\u202f234,50.");
});

test("a German budget limit never reads its grouping point as a decimal point", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; }, { localeTag: "de-DE" });
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "12.5");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`)?.textContent)
    .toBe("Enter a number written like 1.234,50.");

  // A quarter typed with the English point would otherwise be read as two hundred and fifty.
  await typeInto(limitInput(container), "0.250");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector(`#${limitInput(container).getAttribute("aria-describedby")}`)?.textContent)
    .toBe("Enter a number written like 1.234,50.");

  await typeInto(limitInput(container), "1.000");
  await submitBudget(container);
  expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 1000, period: "month" });
});

test("a Swiss German budget limit groups with a plain or a typographic apostrophe", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; }, { localeTag: "de-CH" });
  // Engines disagree on which apostrophe de-CH groups with, so each one is typed here.
  for (const typed of ["1'234.50", "1\u2019234.50"]) {
    await act(async () => { button(container, "Add budget").click(); });
    await typeInto(limitInput(container), typed);
    expect(limitInput(container).getAttribute("aria-invalid")).toBe("false");
    await submitBudget(container);
    expect(calls.at(-1)?.budgets?.at(-1)).toEqual({ metric: "usd", limit: 1234.5, period: "month" });
  }
});

test("expiry saves the first instant after the chosen local day, and Never expires clears it", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; }, {
    keys: [{ ...friend, status: "active", disabled: undefined, expiresAt: "2027-01-01T00:00:00.000Z" }],
  });

  await act(async () => { button(container, "Change").click(); });
  await typeInto(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2027-03-15");
  await act(async () => { button(container, "Save date").click(); });
  expect(calls.at(-1)).toEqual({ expiresAt: new Date(2027, 2, 16).toISOString() });

  await act(async () => { button(container, "Change").click(); });
  await act(async () => { button(container, "Never expires").click(); });
  expect(calls.at(-1)).toEqual({ expiresAt: null });
});

test("a failed consumption read offers a retry that loads it again", async () => {
  let usageReads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: string) => {
      if (!String(input).includes("/api/usage")) return Response.json({});
      usageReads += 1;
      return usageReads === 1 ? new Response(null, { status: 500 }) : Response.json(usageBody);
    },
  });
  const container = await openDetail(async () => SAVED);
  expect(container.textContent).toContain("Could not load this key's consumption.");

  await act(async () => { button(container, "Retry").click(); });
  await settle();
  expect(usageReads).toBe(2);
  expect(container.textContent).not.toContain("Could not load this key's consumption.");
  expect(container.querySelector(".akp-stats")!.textContent).toContain("1,200");
});

test("another window's totals never show under the window being read", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (input: string) => String(input).includes("range=7d") ? new Promise<Response>(() => {}) : Promise.resolve(Response.json(usageBody)),
  });
  const container = await openDetail(async () => SAVED);
  const firstValue = () => container.querySelector(".akp-stats .value")?.textContent;
  expect(firstValue()).toBe("3");
  await act(async () => { button(container, "7 days").click(); });
  await settle();
  expect(firstValue()).toBe("—");
});

test("new usage reported for the key reads its consumption again, keeping the current totals meanwhile", async () => {
  let usageReads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => { usageReads += 1; return Response.json(usageBody); },
  });
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (usageStamp: string) => act(async () => {
    root.render(<LanguageProvider><ApiKeyUsageSection apiBase="" keyId="k1" localeTag="en-US" usageStamp={usageStamp} /></LanguageProvider>);
  });
  await render("3");
  await settle();
  expect(usageReads).toBe(1);
  await render("4");
  expect(container.querySelector(".akp-stats .value")?.textContent).toBe("3");
  await settle();
  expect(usageReads).toBe(2);
  await act(async () => root.unmount());
});

test("a consumption read that never answers times out into the failed state with Retry", async () => {
  const timeout = AbortSignal.timeout;
  // The read's deadline, shortened so the test does not wait it out.
  AbortSignal.timeout = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 10);
    return controller.signal;
  };
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (input: string) => String(input).includes("/api/usage") ? new Promise<Response>(() => {}) : Promise.resolve(Response.json({})),
  });
  try {
    const container = await openDetail(async () => SAVED);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(container.textContent).toContain("Could not load this key's consumption.");
    expect(button(container, "Retry")).toBeTruthy();
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("a consumption read answering with the legacy read failure reads as failed", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ ...usageBody, error: "read_failed" }),
  });
  const container = await openDetail(async () => SAVED);
  expect(container.textContent).toContain("Could not load this key's consumption.");
});

test("the key list shows a key's status and its most used budget", async () => {
  const active: ApiKeyEntry = {
    ...friend,
    id: "k2",
    name: "teammate",
    status: "active",
    disabled: undefined,
    budgets: [
      { ...friend.budgets![0]!, id: "b2", limit: 100, used: 10 },
      { ...friend.budgets![0]!, id: "b3", metric: "requests", limit: 50, used: 50, exhausted: true },
    ],
  };
  const container = await renderWorkspace(async () => SAVED, { keys: [friend, active] });
  const rows = [...container.querySelectorAll<HTMLElement>(".awi-keylist-row")];
  expect(rows[0]!.querySelector(".badge")?.textContent).toBe("Disabled");
  expect(rows[0]!.querySelector(".akp-list-budget")?.textContent).toBe("Budget $5.00 / $20.00");
  // An active key shows no badge, and the budget closest to its limit is the one listed.
  expect(rows[1]!.querySelector(".badge")).toBeNull();
  const budget = rows[1]!.querySelector(".akp-list-budget")!;
  expect(budget.textContent).toBe("Budget 50 / 50 requests");
  expect(budget.classList.contains("is-exhausted")).toBe(true);
});

test("without onUpdatePolicy the detail is read-only", async () => {
  const container = await openDetail(undefined, {
    keys: [{ ...friend, allowedProviders: ["test"], expiresAt: "2027-01-01T00:00:00.000Z" }],
  });
  const labels = [...container.querySelectorAll("button")].map(candidate => candidate.textContent?.trim());
  for (const action of ["Add budget", "Enable", "Disable", "Change", "Save access"]) expect(labels).not.toContain(action);
  expect(container.querySelector(".akp-budget-remove")).toBeNull();
  expect(container.textContent).toContain("$5.00 of $20.00");
  expect(button(container, "All models").disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
  const checkboxes = [...container.querySelectorAll<HTMLInputElement>('.akp-check input, .akp-chip input')];
  expect(checkboxes.map(checkbox => checkbox.closest("label")!.textContent)).toEqual(["test/gpt-test", "test"]);
  expect(checkboxes.every(checkbox => checkbox.disabled)).toBe(true);
});

test("consumption says when the ledger had records the window could not read", async () => {
  const notice = "Some usage records could not be included.";
  let incomplete = false;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json(incomplete ? { ...usageBody, usageIncomplete: true, usageIncompleteReason: "oversized_rows" } : usageBody),
  });
  const complete = await openDetail(async () => SAVED);
  expect(complete.textContent).not.toContain(notice);

  incomplete = true;
  const partial = await openDetail(async () => SAVED);
  expect(partial.querySelector('[aria-labelledby="akp-usage-title"]')!.textContent).toContain(notice);
});

test("consumption says its usage is incomplete once, whichever read missed records", async () => {
  const notices = (container: HTMLElement) => [...container.querySelectorAll('[aria-labelledby="akp-usage-title"] .notice')]
    .filter(element => element.textContent?.includes("Some usage records could not be included."));
  const listOnly = await openDetail(async () => SAVED, { usageMetadata: { usageIncomplete: true } });
  expect(notices(listOnly)).toHaveLength(1);

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ ...usageBody, usageIncomplete: true }),
  });
  const both = await openDetail(async () => SAVED, { usageMetadata: { usageIncomplete: true } });
  expect(notices(both)).toHaveLength(1);
});

test("Back stays disabled while a budget, access or expiry save is in flight", async () => {
  const saves: Array<(result: ApiKeyPolicySaveResult) => void> = [];
  const container = await openDetail(() => new Promise<ApiKeyPolicySaveResult>(resolve => { saves.push(resolve); }), {
    keys: [{ ...friend, expiresAt: "2027-01-01T00:00:00.000Z" }],
  });
  const back = container.querySelector<HTMLButtonElement>(".awi-back")!;
  expect(back.disabled).toBe(false);

  await act(async () => { container.querySelector<HTMLButtonElement>(".akp-budget-remove")!.click(); });
  await act(async () => { button(container, "Change").click(); });
  await act(async () => { button(container, "Never expires").click(); });
  expect(back.disabled).toBe(true);
  await act(async () => { saves[0]!(SAVED); });
  expect(back.disabled).toBe(true);
  await act(async () => { saves[1]!({ ok: false, kind: "failed" }); });
  expect(back.disabled).toBe(false);
});

test("the budget cap and limit ceiling are the server's", () => {
  expect(MAX_API_KEY_BUDGETS).toBe(SERVER_MAX_API_KEY_BUDGETS);
  const budget = { id: "b", metric: "usd", period: "month" };
  expect(apiKeyBudgetSchema.safeParse({ ...budget, limit: MAX_API_KEY_BUDGET_LIMIT }).success).toBe(true);
  expect(apiKeyBudgetSchema.safeParse({ ...budget, limit: MAX_API_KEY_BUDGET_LIMIT + 1 }).success).toBe(false);
});

test("a key at the budget cap cannot add another, and says why", async () => {
  const budgets = Array.from({ length: MAX_API_KEY_BUDGETS }, (_, index) => ({ ...friend.budgets![0]!, id: "b" + index }));
  const container = await openDetail(async () => SAVED, { keys: [{ ...friend, budgets }] });
  const add = button(container, "Add budget");
  expect(add.disabled).toBe(true);
  expect(document.getElementById(add.getAttribute("aria-describedby")!)?.textContent)
    .toBe("A key can have at most 32 budgets. Remove one to add another.");
});

test("a budget limit above the server's ceiling is refused with its reason", async () => {
  const calls: ApiKeyPolicyPatch[] = [];
  const container = await openDetail(async (_id, patch) => { calls.push(patch); return SAVED; });
  await act(async () => { button(container, "Add budget").click(); });
  await typeInto(limitInput(container), "1000000000001");
  expect(limitInput(container).getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(limitInput(container).getAttribute("aria-describedby")!)?.textContent)
    .toBe("Enter a value no greater than $1,000,000,000,000.00.");
  expect(button(container, "Add").disabled).toBe(true);
  await submitBudget(container);
  expect(calls).toEqual([]);
});

test("a refused save says the server rejected it and why, a failed one offers a retry", async () => {
  const results: ApiKeyPolicySaveResult[] = [
    { ok: false, kind: "rejected", reason: "budgets: limit too large" },
    { ok: false, kind: "rejected" },
    { ok: false, kind: "failed" },
  ];
  const container = await openDetail(async () => results.shift()!);
  const remove = () => act(async () => { container.querySelector<HTMLButtonElement>(".akp-budget-remove")!.click(); });
  const alert = () => container.querySelector('[aria-labelledby="akp-budgets-title"] [role="alert"]');

  await remove();
  expect(alert()?.textContent).toBe("The server rejected this change. budgets: limit too large");
  expect(alert()?.querySelector("code")?.textContent).toBe("budgets: limit too large");
  await remove();
  expect(alert()?.textContent).toBe("The server rejected this change.");
  await remove();
  expect(alert()?.textContent).toBe("Could not save the change. Try again.");
});

test("with only providers chosen, budget targets list just the models on those providers", async () => {
  const container = await openDetail(async () => SAVED, {
    keys: [{ ...friend, allowedModels: undefined, allowedProviders: ["Test"] }],
    planModels: [
      { id: "test/gpt-test", displayName: "test/gpt-test", provider: "test", custom: true },
      { id: "other/gpt-other", displayName: "other/gpt-other", provider: "other", custom: true },
    ],
  });
  await act(async () => { button(container, "Add budget").click(); });
  expect(await selectOptions(container, "Applies to")).toEqual(["All models", "All Test models", "test/gpt-test"]);
});

test("a single unpriced request reads in the singular", async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ ...usageBody, summary: { ...usageBody.summary, unpricedRequests: 1 } }),
  });
  const container = await openDetail(async () => SAVED, {
    keys: [{ ...friend, budgets: [{ ...friend.budgets![0]!, unpricedRequests: 1 }] }],
  });
  const text = container.textContent ?? "";
  expect(text).toContain("1 request has no known price and is not in the estimated cost.");
  expect(text).toContain("1 request this period had no known price and counts as $0.");
});

test("each cost budget counts its own unpriced requests", async () => {
  const container = await openDetail(async () => SAVED, {
    keys: [{ ...friend, budgets: [
      { ...friend.budgets![0]!, unpricedRequests: 4 },
      { ...friend.budgets![0]!, id: "b2", period: "day", unpricedRequests: 1 },
      { ...friend.budgets![0]!, id: "b3", metric: "tokens", limit: 1000, used: 10, unpricedRequests: 7 },
    ] }],
  });
  const rows = [...container.querySelectorAll(".akp-budget")].map(row => row.querySelector(".akp-budget-meta")!.textContent ?? "");
  expect(rows[0]).toContain("4 requests this period had no known price and count as $0.");
  expect(rows[1]).toContain("1 request this period had no known price and counts as $0.");
  expect(rows[2]).not.toContain("no known price");
  expect(container.querySelectorAll(".akp-budget-unpriced")).toHaveLength(2);
});

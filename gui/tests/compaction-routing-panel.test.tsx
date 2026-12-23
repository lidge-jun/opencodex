/** @jsxImportSource react */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import CompactionRoutingPanel from "../src/components/CompactionRoutingPanel";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<string, PropertyDescriptor | undefined>;
let win: Window;
let root: Root | undefined;
let container: HTMLDivElement;
let setting: { model: string; reasoningEffort?: string; triggers?: string[]; sourceModels?: string[] } | null;
let additionalInstructions: string | null;
let supportsPromptSettings: boolean;
const promptDefaults = { standard: "built-in standard prompt", preservePrefix: "built-in cache-preserving prompt", maxAdditionalInstructionsLength: 8192 };
let failLoad: boolean;
let failSave: boolean;
let combosUnavailable: boolean;
let combosDelay: Promise<void> | null;
let writes: unknown[];
const models = [{ id: "cheap", provider: "gateway", namespaced: "gateway/cheap" }, { id: "compact", provider: "combo", namespaced: "combo/compact" }];
// A combo reached through an alias carries no `combo/` prefix, which is the shape #5216 was
// filed about: the panel has to learn what the selection resolves to, not read its name.
const ALIASED_COMBO = { id: "fast", model: "quickpick", alias: "quickpick", targets: [{ provider: "xai", model: "a" }, { provider: "gateway", model: "b" }] };

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  win = new Window({ url: "http://localhost/" });
  for (const key of ["document", "window", "navigator", "localStorage", "sessionStorage", "HTMLElement"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? win : win[key] });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  win.localStorage.setItem("ocx-lang", "en");
  setting = null; additionalInstructions = null; supportsPromptSettings = false; failLoad = false; failSave = false; combosUnavailable = false; combosDelay = null; writes = [];
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: async (_input: unknown, init?: RequestInit) => {
    if (String(_input).endsWith("/api/combos")) {
      if (combosDelay) await combosDelay;
      if (combosUnavailable) return Response.json({ error: "unavailable" }, { status: 503 });
      return Response.json({ combos: [
        { id: "compact", model: "combo/compact", targets: [{ provider: "gateway", model: "a" }, { provider: "openai-apikey", model: "b" }, { provider: "gateway", model: "c" }] },
        ALIASED_COMBO,
      ] });
    }
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (failSave) return Response.json({ error: "fixture failure" }, { status: 500 });
      if ("compactionRouting" in body) setting = body.compactionRouting;
      if ("compactionAdditionalInstructions" in body) additionalInstructions = body.compactionAdditionalInstructions;
    } else if (failLoad) return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({
      compactionRouting: setting,
      ...(supportsPromptSettings ? {
        compactionAdditionalInstructions: additionalInstructions,
        ...(init?.method !== "PUT" ? { routedCompactionPromptDefaults: promptDefaults } : {}),
      } : {}),
    });
  } });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined; win.close();
  for (const key of globals) {
    if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
async function render(base = "", providers: Array<{ name: string; baseUrl: string }> = [], roster = models) {
  if (!root) {
    container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(container);
    root = (await import("react-dom/client")).createRoot(container);
  }
  await act(async () => { root!.render(<StrictMode><LanguageProvider><CompactionRoutingPanel apiBase={base} models={roster} providers={providers} /></LanguageProvider></StrictMode>); });
  await flush();
}
async function choose(id: string, label: string) {
  await act(async () => { container.querySelector<HTMLButtonElement>(`#compaction-routing-${id}`)!.click(); });
  const option = [...win.document.querySelectorAll('[role="option"]')].find(node => node.textContent === label);
  expect(option).toBeDefined();
  await act(async () => { (option as unknown as HTMLButtonElement).click(); });
}
function saveButton() { return [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === "Save")!; }
async function save() { await act(async () => { saveButton().click(); }); }

test("saves model and optional effort, reloads, removes effort, and clears override", async () => {
  await render();
  expect(saveButton().disabled).toBe(true);
  await choose("model", "gateway/cheap");
  await choose("effort", "Low");
  await save();
  expect(writes).toEqual([{ compactionRouting: { model: "gateway/cheap", reasoningEffort: "low" } }]);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Compaction settings saved.");
  await render("/reloaded");
  expect(container.querySelector('#compaction-routing-effort')?.textContent).toContain("Low");
  await choose("effort", "Keep request effort");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap" } });
  await choose("model", "Use conversation model");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: null });
  expect(container.querySelector<HTMLButtonElement>('#compaction-routing-effort')!.disabled).toBe(true);
});

test("shows server-provided defaults and saves or clears additional instructions without a routing override", async () => {
  supportsPromptSettings = true;
  await render();
  const field = () => container.querySelector<HTMLTextAreaElement>("#compaction-additional-instructions")!;
  const change = (value: string) => act(async () => {
    const target = field();
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  const details = field().parentElement!.querySelector("details")!;
  expect(details.open).toBe(false);
  expect([...details.querySelectorAll("pre")].map(pre => pre.textContent)).toEqual([promptDefaults.standard, promptDefaults.preservePrefix]);
  expect(field().parentElement!.textContent).toContain("Native compaction is unchanged.");
  expect(saveButton().disabled).toBe(true);
  // The server caps code points, not UTF-16 units, so an emoji-heavy paste must reach the same limit.
  await change("🙂".repeat(8193));
  expect([...field().value].length).toBe(8192);
  await change("Keep unresolved tasks and failed checks.");
  await save();
  expect(writes).toEqual([{ compactionAdditionalInstructions: "Keep unresolved tasks and failed checks." }]);
  expect(field().parentElement!.querySelector("details")).not.toBeNull();
  await render("/reloaded");
  expect(field().value).toBe("Keep unresolved tasks and failed checks.");
  await change("   ");
  await save();
  expect(writes.at(-1)).toEqual({ compactionAdditionalInstructions: null });
  expect(field().value).toBe("");
});

test("keeps Save disabled until the combo catalog settles so the first save is never lost", async () => {
  supportsPromptSettings = true;
  let release!: () => void;
  combosDelay = new Promise<void>(resolve => { release = resolve; });
  await render();
  const field = container.querySelector<HTMLTextAreaElement>("#compaction-additional-instructions")!;
  expect(field.disabled).toBe(true);
  expect(saveButton().disabled).toBe(true);
  release();
  await flush();
  expect(field.disabled).toBe(false);
  expect(saveButton().disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(field, "draft");
    field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  expect(saveButton().disabled).toBe(false);
});

test("saves routing and additional instructions together, keeps draft on failure, and tolerates null prompt defaults", async () => {
  supportsPromptSettings = true;
  await render();
  const field = () => container.querySelector<HTMLTextAreaElement>("#compaction-additional-instructions")!;
  const change = (value: string) => act(async () => {
    const target = field();
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  await choose("model", "gateway/cheap");
  await change("Preserve rejected options.");
  failSave = true;
  await save();
  expect(field().value).toBe("Preserve rejected options.");
  failSave = false;
  await save();
  expect(writes.at(-1)).toEqual({
    compactionRouting: { model: "gateway/cheap" },
    compactionAdditionalInstructions: "Preserve rejected options.",
  });

  // Reloading when prompt defaults are omitted or explicitly null hides the prompt controls without breaking routing.
  supportsPromptSettings = false;
  await render("/legacy");
  expect(container.querySelector("#compaction-additional-instructions")).toBeNull();
  expect(container.querySelector('#compaction-routing-model')).not.toBeNull();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/api/settings")) {
      return Response.json({ compactionRouting: setting, compactionAdditionalInstructions: null, routedCompactionPromptDefaults: null });
    }
    return prevFetch(input as RequestInfo, init);
  }) as typeof fetch;
  await render("/null-defaults");
  expect(container.querySelector("#compaction-additional-instructions")).toBeNull();
  expect(container.querySelector('#compaction-routing-model')).not.toBeNull();
});

test("names each control and the source grid so the summarizer and the covered sources are unmistakable", async () => {
  await render();
  // Visible captions, not just aria-labels: an unlabeled row of selects read as if every
  // control picked the summarizer, and the checkbox grid read as candidate models.
  const captions: Array<[string, string]> = [
    ["model", "Compaction model"],
    ["triggers", "Applies to"],
    ["sources", "Sources"],
    ["effort", "Reasoning effort"],
  ];
  for (const [id, text] of captions) {
    const caption = [...container.querySelectorAll("label")].find(item => item.textContent === text);
    expect(caption, "visible caption: " + text).toBeDefined();
    expect(caption!.getAttribute("for")).toBe("compaction-routing-" + id);
  }
  await choose("model", "gateway/cheap");
  await choose("sources", "Selected sources only");
  expect(container.textContent).toContain("Reroute compaction requests whose source model matches:");
});

test("the trigger selection round-trips and discloses automatic compaction", async () => {
  await render();
  await choose("model", "gateway/cheap");
  expect(container.querySelector('#compaction-routing-triggers')?.textContent).toContain("Manual /compact only");
  expect(container.textContent).not.toContain("Automatic compaction runs on its own");
  await choose("triggers", "Manual and automatic");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap", triggers: ["manual", "auto"] } });
  expect(container.textContent).toContain("Automatic compaction runs on its own");
  await render("/reloaded");
  expect(container.querySelector('#compaction-routing-triggers')?.textContent).toContain("Manual and automatic");
  await choose("triggers", "Automatic only");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap", triggers: ["auto"] } });
  // Manual-only is sent as an omitted `triggers`, so the default save keeps the payload the
  // manual-only override already used.
  await choose("triggers", "Manual /compact only");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap" } });
  await choose("model", "Use conversation model");
  expect(container.querySelector<HTMLButtonElement>('#compaction-routing-triggers')!.disabled).toBe(true);
});

test("saving an effort change preserves the configured source-model boundary", async () => {
  setting = { model: "gateway/cheap", sourceModels: ["kimi/*", "google-antigravity/*"] };
  await render();
  await choose("effort", "Low");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: {
    model: "gateway/cheap", reasoningEffort: "low", sourceModels: ["kimi/*", "google-antigravity/*"],
  } });
  expect(container.textContent).toContain("kimi/*");
});

function sourceCheckbox(label: string) {
  const row = [...container.querySelectorAll("label")].find(item => item.textContent === label);
  return row?.querySelector("input");
}

test("the source scope checklist writes sourceModels and round-trips", async () => {
  await render();
  expect(container.querySelector<HTMLButtonElement>("#compaction-routing-sources")!.disabled).toBe(true);
  await choose("model", "gateway/cheap");
  expect(container.querySelector("#compaction-routing-sources")?.textContent).toContain("All conversation models");
  expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  await choose("sources", "Selected sources only");
  // An empty selection would be rejected by the config schema, so saving stays disabled.
  expect(saveButton().disabled).toBe(true);
  expect(container.textContent).toContain("Select at least one source");
  await act(async () => { sourceCheckbox("gateway/*")!.click(); });
  await act(async () => { sourceCheckbox("combo/compact")!.click(); });
  expect(saveButton().disabled).toBe(false);
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap", sourceModels: ["gateway/*", "combo/compact"] } });
  await render("/reloaded");
  expect(container.querySelector("#compaction-routing-sources")?.textContent).toContain("Selected sources only");
  expect(sourceCheckbox("gateway/*")!.checked).toBe(true);
  expect(sourceCheckbox("combo/compact")!.checked).toBe(true);
  expect(sourceCheckbox("gateway/cheap")!.checked).toBe(false);
  await act(async () => { sourceCheckbox("combo/compact")!.click(); });
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap", sourceModels: ["gateway/*"] } });
  await choose("sources", "All conversation models");
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap" } });
});

test("saved selectors outside the catalog stay visible and can be dropped deliberately", async () => {
  setting = { model: "gateway/cheap", sourceModels: ["kimi/*", "gateway/cheap"] };
  await render();
  expect(container.querySelector("#compaction-routing-sources")?.textContent).toContain("Selected sources only");
  expect(sourceCheckbox("kimi/*")!.checked).toBe(true);
  expect(sourceCheckbox("gateway/cheap")!.checked).toBe(true);
  expect(saveButton().disabled).toBe(true);
  await act(async () => { sourceCheckbox("kimi/*")!.click(); });
  expect(saveButton().disabled).toBe(false);
  await save();
  expect(writes.at(-1)).toEqual({ compactionRouting: { model: "gateway/cheap", sourceModels: ["gateway/cheap"] } });
});

test("the disclosure names the selected sources instead of claiming every request", async () => {
  await render();
  await choose("model", "gateway/cheap");
  expect(container.querySelector('[role="note"]')?.textContent).toContain("every covered compaction request");
  await choose("sources", "Selected sources only");
  // Nothing is covered while the selection is empty, so no destination claim is shown.
  expect(container.querySelector('[role="note"]')).toBeNull();
  await act(async () => { sourceCheckbox("gateway/*")!.click(); });
  const note = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(note).toContain("compaction requests whose source model matches gateway/*");
  expect(note).toContain("to gateway for summarization");
  expect(note).not.toContain("every covered compaction request");
  await choose("model", "combo/compact");
  const comboNote = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(comboNote).toContain("compaction requests whose source model matches gateway/*");
  expect(comboNote).toContain("combo combo/compact");
});

test("the disclosure names the provider endpoint host when the provider is known", async () => {
  await render("", [{ name: "gateway", baseUrl: "https://gw.example.com/v1" }, { name: "openai-apikey", baseUrl: "https://api.openai.com/v1" }]);
  await choose("model", "gateway/cheap");
  expect(container.querySelector('[role="note"]')?.textContent).toContain("to gateway (gw.example.com) for summarization");
  // A scoped override keeps the endpoint next to the sources it covers.
  await choose("sources", "Selected sources only");
  await act(async () => { sourceCheckbox("gateway/*")!.click(); });
  expect(container.querySelector('[role="note"]')?.textContent).toContain("source model matches gateway/* send the full conversation contents to gateway (gw.example.com)");
  // Combo targets carry their own endpoints, so "any of them" is checkable against the list.
  await choose("model", "combo/compact");
  const comboNote = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(comboNote).toContain("gateway (gw.example.com)");
  expect(comboNote).toContain("openai-apikey (api.openai.com)");
  // A base URL that fails to parse is shown raw rather than dropped.
  await render("/reloaded", [{ name: "gateway", baseUrl: "not a url" }]);
  await choose("model", "gateway/cheap");
  expect(container.querySelector('[role="note"]')?.textContent).toContain("gateway (not a url)");
});

test("offers a provider-wide selector for a configured provider with no catalog models", async () => {
  // A provider whose catalog is empty or unlisted can still serve provider-qualified ids, so
  // its wildcard must come from the configured provider list, not only from catalog rows.
  await render("", [{ name: "lonely", baseUrl: "https://lonely.example/v1" }]);
  await choose("model", "gateway/cheap");
  await choose("sources", "Selected sources only");
  expect(sourceCheckbox("lonely/*")).toBeDefined();
});

test("the scoped combo disclosure covers retry to multiple targets", async () => {
  await render();
  await choose("model", "gateway/cheap");
  await choose("sources", "Selected sources only");
  await act(async () => { sourceCheckbox("gateway/*")!.click(); });
  await choose("model", "combo/compact");
  const comboNote = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(comboNote).toContain("combo combo/compact");
  // Combos route by their own strategy (failover, round-robin, ...), so the warning must not
  // promise configured order or first-answer selection.
  expect(comboNote).not.toContain("in order");
  expect(comboNote).toContain("routing strategy");
  expect(comboNote).toContain("retryable failure");
  expect(comboNote).toContain("same full-conversation request");
  expect(comboNote).toContain("one or more target providers");
});

test("Japanese scoped disclosure describes retry as a possibility", async () => {
  win.localStorage.setItem("ocx-lang", "ja");
  setting = { model: "combo/compact", sourceModels: ["gateway/*"] };
  await render();
  const note = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(note).toContain("gateway/*");
  expect(note).toContain("別のターゲットで再試行する可能性があるため");
  expect(note).not.toContain("別のターゲットで再試行するため");
});

for (const scoped of [false, true]) {
  test(`Russian ${scoped ? "scoped" : "unscoped"} disclosure identifies targets as conversation recipients`, async () => {
    win.localStorage.setItem("ocx-lang", "ru");
    setting = { model: "combo/compact", ...(scoped ? { sourceModels: ["gateway/*"] } : {}) };
    await render();
    const note = container.querySelector('[role="note"]')?.textContent ?? "";
    expect(note).toContain("combo/compact");
    if (scoped) expect(note).toContain("gateway/*");
    expect(note).toContain("одна или несколько целей могут получить полное содержимое разговора");
    expect(note).not.toContain("разговор может получить");
  });
}

test("failed save retains the draft and allows retry", async () => {
  await render();
  await choose("model", "gateway/cheap");
  failSave = true;
  await save();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save");
  expect(container.querySelector('#compaction-routing-model')?.textContent).toContain("gateway/cheap");
  expect(saveButton().disabled).toBe(false);
  expect(setting).toBeNull();
  failSave = false;
  await save();
  expect(setting).toEqual({ model: "gateway/cheap" });
});

test("failed load disables editing and retry recovers", async () => {
  failLoad = true;
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
  expect(container.querySelector<HTMLButtonElement>('#compaction-routing-model')!.disabled).toBe(true);
  failLoad = false;
  await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === "Retry")!.click(); });
  expect(container.querySelector<HTMLButtonElement>('#compaction-routing-model')!.disabled).toBe(false);
});

test("retains a saved model missing from the current catalog", async () => {
  setting = { model: "gateway/retired", reasoningEffort: "high" };
  await render();
  expect(container.querySelector('#compaction-routing-model')?.textContent).toContain("gateway/retired");
  expect(saveButton().disabled).toBe(true);
});

test("discloses that the selected provider receives the full conversation", async () => {
  await render();
  expect(container.textContent).toContain("sends the entire conversation to the selected model's provider");
  expect(container.querySelector('[role="note"]')).toBeNull();
  await choose("model", "gateway/cheap");
  expect(container.querySelector('[role="note"]')?.textContent).toContain("sends the full conversation contents to gateway for summarization");
  await choose("model", "combo/compact");
  const comboNote = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(comboNote).toContain("combo combo/compact");
  expect(comboNote).toContain("(gateway, openai-apikey)");
  // The combo selects a target by its routing strategy, and after a retryable failure it
  // may retry the same full-conversation request on another target, so the note must disclose
  // that one or more targets can receive the conversation without assuming fixed target order.
  expect(comboNote).not.toContain("in order");
  expect(comboNote).toContain("routing strategy");
  expect(comboNote).toContain("after a retryable failure");
  expect(comboNote).toContain("one or more target providers can receive the conversation");
  expect(comboNote).not.toContain("every target");
  await choose("model", "Use conversation model");
  expect(container.querySelector('[role="note"]')).toBeNull();
});

test("names the targets of a combo reached through an alias", async () => {
  setting = { model: ALIASED_COMBO.model };
  await render();
  const note = container.querySelector('[role="note"]')?.textContent ?? "";
  // Before #5216 this selection had no `combo/` prefix, so the panel called it a provider and
  // named none of its targets.
  expect(note).toContain(`combo ${ALIASED_COMBO.model}`);
  expect(note).toContain("(xai, gateway)");
  expect(note).not.toContain("its configured target providers");
  expect(note).toContain("one or more target providers can receive the conversation");
});

test("still calls a prefixed combo a combo when the combo list is unavailable", async () => {
  // The combo list is the only source of target names, and losing it must not downgrade the
  // disclosure to "the provider named combo receives your conversation".
  combosUnavailable = true;
  setting = { model: "combo/compact" };
  await render();
  const note = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(note).toContain("combo combo/compact");
  expect(note).toContain("its configured target providers");
});

test("an alias that shadows an Object member is not read as a target list", async () => {
  // A combo id is free-form, so `constructor` is a legal alias. Reading it off a plain object
  // would hand the renderer a function to join.
  setting = { model: "constructor" };
  await render();
  const note = container.querySelector('[role="note"]')?.textContent ?? "";
  expect(note).toContain("sends the full conversation contents to constructor for summarization");
});

test("large source catalogs stay bounded and filtering preserves hidden selections", async () => {
  setting = { model: "gateway/cheap", sourceModels: ["gateway/model-399"] };
  const roster = Array.from({ length: 400 }, (_, index) => ({
    id: `model-${index}`, provider: "gateway", namespaced: `gateway/model-${index}`,
  }));
  await render("", [], roster);
  expect(container.textContent).toContain("Showing first 300 of 400 models");
  expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(301);
  expect(sourceCheckbox("gateway/model-399")).toBeUndefined();
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(search, "model-399");
    search.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  expect(sourceCheckbox("gateway/model-399")?.checked).toBe(true);
  expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
  await act(async () => { sourceCheckbox("gateway/*")!.click(); });
  await save();
  expect(setting?.sourceModels).toEqual(["gateway/model-399", "gateway/*"]);
});

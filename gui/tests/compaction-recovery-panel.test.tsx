/** @jsxImportSource react */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";
import CompactionRecoveryPanel from "../src/components/CompactionRecoveryPanel";
import { en } from "../src/i18n/en";
import { LanguageProvider } from "../src/i18n/provider";
import { chooseOption, selectOptions, selectTrigger, selectValue } from "./helpers/custom-select";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "HTMLElement", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
const models = [
  { id: "summary", provider: "gateway", namespaced: "gateway/summary" },
  { id: "disabled", provider: "gateway", namespaced: "gateway/disabled", disabled: true },
  { id: "fast", provider: "combo", namespaced: "fast" },
  { id: "chat", provider: "openai", namespaced: "chat", native: true },
  { id: "chat", provider: "forwarder", namespaced: "forwarder/chat" },
  { id: "api", provider: "openai-apikey", namespaced: "openai-apikey/api" },
  { id: "compact", provider: "dual-native", namespaced: "dual-native/compact" },
];
const providers = [
  { name: "forwarder", adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex/", authMode: "forward", hasApiKey: false },
  { name: "dual-native", adapter: "openai-responses", baseUrl: "https://example.test/v1", nativeOnlyCompaction: true, hasApiKey: false },
];
let previous: Record<string, PropertyDescriptor | undefined>;
let win: Window;
let container: HTMLDivElement;
let root: Root | undefined;
let setting: { enabled: boolean; model: string; allowDevinInvalidArgument?: boolean } | null | undefined;
let revision: number | undefined;
let combos: Array<{ id: string; alias: string; model: string }>;
let failComboLoad: boolean;
let failSave: boolean;
let dropSaveResponse: boolean;
let delayCommit: ((commit: () => void) => void) | undefined;
let beforeSettingsRead: (() => Promise<void>) | undefined;
let writes: unknown[];

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  win = new Window({ url: "http://localhost/" });
  for (const key of ["document", "window", "navigator", "localStorage", "sessionStorage", "HTMLElement"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? win : win[key] });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  win.localStorage.setItem("ocx-lang", "en");
  setting = null;
  revision = undefined;
  combos = [];
  failComboLoad = false;
  failSave = false;
  dropSaveResponse = false;
  delayCommit = undefined;
  beforeSettingsRead = undefined;
  writes = [];
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/combos")) {
      return failComboLoad ? Response.json({ error: "fixture failure" }, { status: 500 }) : Response.json({ combos });
    }
    expect(url).toMatch(/\/api\/settings$/);
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (failSave) return Response.json({ error: "Could not save settings", code: "write_failed" }, { status: 500 });
      const commit = () => {
        if (revision !== undefined && body.expectedCompactionRecoveryRevision !== String(revision)) return false;
        setting = body.compactionRecovery;
        if (revision !== undefined) revision++;
        return true;
      };
      if (delayCommit) {
        delayCommit(commit);
        throw new DOMException("fixture timed out before commit", "TimeoutError");
      }
      if (!commit()) return Response.json({ code: "compaction_recovery_conflict" }, { status: 409 });
      if (dropSaveResponse) throw new Error("fixture response lost after commit");
    } else {
      await beforeSettingsRead?.();
    }
    return Response.json({ compactionRecovery: setting, compactionRecoveryRevision: revision?.toString(), compactionRouting: { model: "other/initial" } });
  } });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  win.close();
  for (const key of globals) {
    if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

async function render(apiBase = "", readOnly = false,
  catalog: Partial<Pick<ComponentProps<typeof CompactionRecoveryPanel>, "models" | "providers">> = {}) {
  if (!root) {
    container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(container);
    root = (await import("react-dom/client")).createRoot(container);
  }
  await act(async () => { root!.render(<StrictMode><LanguageProvider>
    <CompactionRecoveryPanel apiBase={apiBase} models={models} providers={providers} {...catalog} readOnly={readOnly} />
  </LanguageProvider></StrictMode>); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}

function button(label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!;
}
async function click(label: string) {
  await act(async () => { button(label).click(); });
}
const modelPicker = () => selectTrigger(container, "#compaction-recovery-model");

test("enables recovery only after a model is selected and writes the recovery key alone", async () => {
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  expect(button(enabled).getAttribute("aria-checked")).toBe("false");
  await click(enabled);
  expect(button(save).disabled).toBe(true);
  expect((await selectOptions(modelPicker())).map(option => option.value)).toEqual(["", "gateway/summary", "openai-apikey/api"]);
  await chooseOption(modelPicker(), "gateway/summary");
  await click(save);
  expect(writes).toEqual([{ compactionRecovery: { enabled: true, model: "gateway/summary" } }]);
  expect(button(save).disabled).toBe(true);
  await render("/reload");
  expect(button(enabled).getAttribute("aria-checked")).toBe("true");
  expect(selectValue(modelPicker())).toBe("gateway/summary");
});

test("preserves an unavailable saved model and the explicit Devin setting when disabling", async () => {
  setting = { enabled: true, model: "other/saved", allowDevinInvalidArgument: false };
  await render();
  const save = en["common.save"];
  expect(selectValue(modelPicker())).toBe("other/saved");
  expect(container.textContent).toContain(en["compactionRecovery.dataNotice"]);
  expect((await selectOptions(modelPicker())).at(-1)).toMatchObject({ value: "other/saved", disabled: true });
  await click(en["compactionRecovery.enabled"]);
  expect(container.textContent).toContain(en["compactionRecovery.dataNotice"]);
  await click(save);
  expect(writes).toEqual([{ compactionRecovery: { enabled: false, model: "other/saved", allowDevinInvalidArgument: false } }]);
  expect(container.textContent).not.toContain(en["compactionRecovery.dataNotice"]);
  expect(selectValue(modelPicker())).toBe("other/saved");
  await click(en["compactionRecovery.enabled"]);
  expect(button(save).disabled).toBe(true);
  await chooseOption(modelPicker(), "gateway/summary");
  await click(en["compactionRecovery.allowDevinInvalidArgument"]);
  failSave = true;
  await click(save);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  failSave = false;
  expect(button(save).disabled).toBe(false);
  await click(save);
  expect(writes.at(-1)).toEqual({ compactionRecovery: { enabled: true, model: "gateway/summary", allowDevinInvalidArgument: true } });
});

test("a lost save response reconciles the baseline and preserves edits made during readback", async () => {
  setting = { enabled: false, model: "gateway/summary" };
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  await click(enabled);
  dropSaveResponse = true;
  const readback = Promise.withResolvers<void>();
  beforeSettingsRead = () => readback.promise;
  await click(save);
  expect(setting.enabled).toBe(true);
  expect(button(enabled).disabled).toBe(false);
  await click(enabled);
  expect(button(save).disabled).toBe(true);
  await act(async () => { readback.resolve(); });
  expect(button(enabled).getAttribute("aria-checked")).toBe("false");
  expect(button(save).disabled).toBe(false);
  expect(container.querySelector('[role="status"]')).toBeNull();

  dropSaveResponse = false;
  await click(save);
  expect(writes).toEqual([
    { compactionRecovery: { enabled: true, model: "gateway/summary" } },
    { compactionRecovery: { enabled: false, model: "gateway/summary" } },
  ]);
  expect(setting.enabled).toBe(false);
});

test("on a legacy server an early read cannot settle a timed-out enable before its delayed commit", async () => {
  setting = { enabled: false, model: "gateway/summary" };
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  const retry = en["common.retry"];
  let commit!: () => void;
  delayCommit = apply => { commit = apply; };
  await click(enabled);
  await click(save);
  expect(setting.enabled).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(en["compactionRecovery.saveUnconfirmed"]);
  await click(enabled);
  await click(retry);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(en["compactionRecovery.saveUnconfirmed"]);
  expect(button(save).disabled).toBe(true);
  expect(writes).toHaveLength(1);
  commit();
  delayCommit = undefined;
  await click(retry);
  expect(writes).toHaveLength(1);
  expect(button(enabled).getAttribute("aria-checked")).toBe("false");
  expect(button(save).disabled).toBe(false);
  await click(save);
  expect(writes).toHaveLength(2);
  expect(setting.enabled).toBe(false);
});

test("retries readback after a failed read without resending or dropping the draft", async () => {
  setting = { enabled: false, model: "gateway/summary" };
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  await click(enabled);
  dropSaveResponse = true;
  beforeSettingsRead = async () => { throw new Error("fixture readback unavailable"); };
  await click(save);
  await click(enabled);
  expect(button(save).disabled).toBe(true);
  expect(writes).toHaveLength(1);
  beforeSettingsRead = undefined;
  await click(en["common.retry"]);
  expect(writes).toHaveLength(1);
  expect(button(enabled).getAttribute("aria-checked")).toBe("false");
  expect(button(save).disabled).toBe(false);
});

test("an abandoned write can be saved again without remounting or resetting edits", async () => {
  setting = { enabled: false, model: "gateway/summary" };
  revision = 1;
  await render();
  await click(en["compactionRecovery.enabled"]);
  delayCommit = () => {}; // The timed-out PUT never reaches the settings handler.
  await click(en["common.save"]);
  await click(en["compactionRecovery.allowDevinInvalidArgument"]);
  await click(en["common.retry"]);
  expect(writes).toHaveLength(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(en["compactionRecovery.saveRetryable"]);
  expect(button(en["common.save"]).disabled).toBe(false);
  delayCommit = undefined;
  await click(en["common.save"]);
  expect(writes).toHaveLength(2);
  expect(setting).toEqual({ enabled: true, model: "gateway/summary", allowDevinInvalidArgument: true });
  expect(revision).toBe(2);
});

for (const first of ["original", "correction"] as const) {
  test(`a timed-out enable stays disabled after correction when ${first} commits first`, async () => {
    setting = { enabled: false, model: "gateway/summary" };
    revision = 1;
    await render();
    const enabled = en["compactionRecovery.enabled"];
    const save = en["common.save"];
    let finishOriginal!: () => void;
    delayCommit = commit => { finishOriginal = commit; };
    await click(enabled);
    await click(save);
    await click(enabled);
    // Saving the original off value must be allowed to supersede an unconfirmed enable.
    expect(container.textContent).toContain(en["compactionRecovery.dataNotice"]);
    expect(button(save).disabled).toBe(false);
    delayCommit = () => {};
    await click(save);
    expect(container.textContent).toContain(en["compactionRecovery.dataNotice"]);
    delayCommit = undefined;
    if (first === "original") finishOriginal();
    await click(save);
    if (first === "original") {
      expect(setting.enabled).toBe(true);
      expect(button(enabled).getAttribute("aria-checked")).toBe("false");
      expect(button(save).disabled).toBe(false);
      await click(save);
    } else {
      finishOriginal();
    }
    expect(setting.enabled).toBe(false);
    expect(container.textContent).not.toContain(en["compactionRecovery.dataNotice"]);
    expect(button(save).disabled).toBe(true);
    expect(writes).toHaveLength(first === "original" ? 4 : 3);
  });
}

test("a combo alias shadowing a physical model stays unavailable even without a combo catalog row", async () => {
  setting = { enabled: true, model: "gateway/summary" };
  combos = [{ id: "hidden", alias: "gateway/summary", model: "gateway/summary" }];
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  const options = await selectOptions(modelPicker());
  expect(options.find(option => option.value === "gateway/summary")?.disabled).toBe(true);
  expect(options.find(option => option.value === "openai-apikey/api")?.disabled).toBe(false);
  expect(container.textContent).not.toContain(en["compactionRecovery.dataNotice"]);
  await click(en["compactionRecovery.allowDevinInvalidArgument"]);
  expect(button(save).disabled).toBe(true);
  await click(enabled);
  await click(save);
  expect(writes).toHaveLength(1);
  expect(setting.enabled).toBe(false);
  await click(enabled);
  expect(button(save).disabled).toBe(true);
});

test("allows disabling a saved setting while combo eligibility is unavailable", async () => {
  setting = { enabled: true, model: "gateway/summary" };
  failComboLoad = true;
  await render();
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  expect(button(enabled).getAttribute("aria-checked")).toBe("true");
  expect(modelPicker().disabled).toBe(true);
  await click(enabled);
  expect(button(save).disabled).toBe(false);
  await click(save);
  expect(writes).toEqual([{ compactionRecovery: { enabled: false, model: "gateway/summary" } }]);
  await click(enabled);
  expect(button(save).disabled).toBe(true);
  failComboLoad = false;
  await click(en["models.settingsReload"]);
  expect(modelPicker().disabled).toBe(false);
  expect(button(save).disabled).toBe(false);
});

test("the physical combo namespace is selectable with no configured combos", async () => {
  await render("", false, {
    models: [...models, { id: "rescue", provider: "combo", namespaced: "combo/rescue" }],
    providers: [...providers, { name: "combo", adapter: "devin", baseUrl: "https://combo.example", hasApiKey: true }],
  });
  expect((await selectOptions(modelPicker())).map(option => option.value))
    .toEqual(["", "gateway/summary", "openai-apikey/api", "combo/rescue"]);
  await chooseOption(modelPicker(), "combo/rescue");
  await click(en["compactionRecovery.enabled"]);
  expect(container.textContent).toContain(en["compactionRecovery.dataNotice"]);
  await click(en["common.save"]);
  expect(writes).toEqual([{ compactionRecovery: { enabled: true, model: "combo/rescue" } }]);
});

test("a saved cross-provider redirect is unavailable and can still be disabled", async () => {
  setting = { enabled: true, model: "gateway/summary" };
  await render("", false, {
    models: models.map(model => model.namespaced === "gateway/summary"
      ? { ...model, compactionRecoveryRedirected: true } : model),
  });
  const enabled = en["compactionRecovery.enabled"];
  const save = en["common.save"];
  expect((await selectOptions(modelPicker())).find(option => option.value === "gateway/summary")?.disabled).toBe(true);
  expect(container.textContent).not.toContain(en["compactionRecovery.dataNotice"]);
  await click(enabled);
  await click(save);
  expect(writes).toEqual([{ compactionRecovery: { enabled: false, model: "gateway/summary" } }]);
  await click(enabled);
  expect(button(save).disabled).toBe(true);
});

test("hides the setting on older servers and disables edits in read-only views", async () => {
  setting = undefined;
  await render();
  expect(container.querySelector("#compaction-recovery-title")).toBeNull();
  setting = { enabled: true, model: "gateway/summary" };
  await render("/readonly", true);
  expect(selectValue(modelPicker())).toBe("gateway/summary");
  expect(modelPicker().disabled).toBe(true);
  expect(button(en["compactionRecovery.enabled"]).disabled).toBe(true);
  expect(writes).toEqual([]);
});

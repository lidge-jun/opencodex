/** @jsxImportSource react */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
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
let failSave: boolean;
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
  failSave = false;
  writes = [];
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (url: string, init?: RequestInit) => {
    expect(url).toMatch(/\/api\/settings$/);
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (failSave) return Response.json({ error: "fixture failure" }, { status: 500 });
      setting = body.compactionRecovery;
    }
    return Response.json({ compactionRecovery: setting, compactionRouting: { model: "other/initial" } });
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

async function render(apiBase = "", readOnly = false) {
  if (!root) {
    container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(container);
    root = (await import("react-dom/client")).createRoot(container);
  }
  await act(async () => { root!.render(<StrictMode><LanguageProvider>
    <CompactionRecoveryPanel apiBase={apiBase} models={models} providers={providers} readOnly={readOnly} />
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
  expect((await selectOptions(modelPicker())).at(-1)).toMatchObject({ value: "other/saved", disabled: true });
  await click(en["compactionRecovery.enabled"]);
  await click(save);
  expect(writes).toEqual([{ compactionRecovery: { enabled: false, model: "other/saved", allowDevinInvalidArgument: false } }]);
  expect(selectValue(modelPicker())).toBe("other/saved");
  await click(en["compactionRecovery.enabled"]);
  expect(button(save).disabled).toBe(true);
  await chooseOption(modelPicker(), "gateway/summary");
  await click(en["compactionRecovery.allowDevinInvalidArgument"]);
  failSave = true;
  await click(save);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  failSave = false;
  await click(save);
  expect(writes.at(-1)).toEqual({ compactionRecovery: { enabled: true, model: "gateway/summary", allowDevinInvalidArgument: true } });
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

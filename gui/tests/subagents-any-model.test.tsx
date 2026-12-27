import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import Subagents from "../src/pages/Subagents";
import { LanguageProvider } from "../src/i18n/provider";

/**
 * Any model: one switch at the end of the delegation panel. While it is on, a single menu decides
 * what runs when nobody names a model, and its pick is always the saved Codex default.
 */

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let container: HTMLElement;
let root: Root | null = null;
let settings: Record<string, unknown> = {};
let puts: Record<string, unknown>[] = [];
let base = 0;
/** Set to keep a save in flight until the test releases it. */
let heldPut: Promise<void> | null = null;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previous;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(window.navigator, "language", { configurable: true, value: "en-US" });
  puts = [];
  heldPut = null;
  settings = { model: null, effort: null, efforts: ["high"], syncCodexSubagentDefaults: false, subagentAnyModel: false,
    available: [{ provider: "acme", model: "one", namespaced: "acme/one" }] };
  const replies: Record<string, () => unknown> = {
    "/api/subagent-models": () => ({ available: ["acme/one"], chosen: [] }),
    "/api/injection-model": () => settings,
    "/api/v2": () => ({ enabled: false, multiAgentMode: "v1" }),
  };
  for (const [key, value] of Object.entries({
    document: window.document, window, navigator: window.navigator, localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === "PUT" && path === "/api/injection-model") {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(patch);
        await heldPut;
        settings = { ...settings, ...patch };
      }
      const body = replies[path]?.() ?? {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body } as unknown as Response;
    },
  })) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  container = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(container as never);
});

afterEach(async () => {
  if (root) { const current = root; await act(async () => { current.unmount(); }); root = null; }
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
async function mount() {
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><Subagents apiBase={`http://any-model-${++base}.test`} /></LanguageProvider>);
  });
  await settle();
}
const toggle = () => container.querySelector<HTMLButtonElement>('button.switch[aria-label="Any model"]');
const menu = (label: string) => container.querySelector<HTMLButtonElement>(`button[role="combobox"][aria-label="${label}"]`);
async function click(button: HTMLElement) { await act(async () => { button.click(); }); await settle(); }
async function pick(label: string, option: string) {
  await click(menu(label)!);
  await click(Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(node => node.textContent === option)!);
}

test("off by default, as the last row, beside the ordinary first-choice controls", async () => {
  await mount();
  expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
  const rows = Array.from(container.querySelectorAll(".swi-delegation-row"));
  expect(rows.at(-1)!.classList.contains("swi-any-model")).toBe(true);
  expect(menu("Sub-agent delegation")).not.toBeNull();
  expect(menu("When no model is named")).toBeNull();
});

test("turning it on swaps the two first-choice rows for one default menu", async () => {
  await mount();
  await click(toggle()!);
  expect(puts).toEqual([{ subagentAnyModel: true }]);
  expect(toggle()!.getAttribute("aria-pressed")).toBe("true");
  expect(menu("Sub-agent delegation")).toBeNull();
  expect(container.querySelector('button[aria-label="Also save as a Codex default"]')).toBeNull();
  expect(menu("When no model is named")!.textContent).toContain("Same as the parent session");
});

test("the switch keeps focus through a save and sends one write for a double press", async () => {
  let release = () => {};
  heldPut = new Promise<void>(resolve => { release = resolve; });
  await mount();
  toggle()!.focus();
  await act(async () => { toggle()!.click(); });
  expect(toggle()!.getAttribute("aria-busy")).toBe("true");
  expect(toggle()!.disabled).toBe(false);
  await act(async () => { toggle()!.click(); });
  release();
  await settle();
  expect(puts).toHaveLength(1);
  expect(document.activeElement).toBe(toggle() as never);
  expect(toggle()!.getAttribute("aria-busy")).toBe("false");
});

test("a pick is saved as the Codex default, and the parent choice clears it", async () => {
  settings = { ...settings, subagentAnyModel: true };
  await mount();
  await pick("When no model is named", "acme/one");
  expect(puts.at(-1)).toEqual({ model: "acme/one", effort: null, syncCodexSubagentDefaults: true });
  await pick("Reasoning effort", "high");
  expect(puts.at(-1)).toEqual({ model: "acme/one", effort: "high", syncCodexSubagentDefaults: true });
  await pick("When no model is named", "Same as the parent session");
  expect(puts.at(-1)).toMatchObject({ model: null, syncCodexSubagentDefaults: false });
});

test("a model picked before turns into the default when the switch goes on", async () => {
  settings = { ...settings, model: "acme/one" };
  await mount();
  await click(toggle()!);
  expect(puts).toEqual([{ subagentAnyModel: true, syncCodexSubagentDefaults: true }]);
  expect(menu("When no model is named")!.textContent).toContain("acme/one");
});

test("a pick that is not the Codex default reads as the parent's model", async () => {
  settings = { ...settings, subagentAnyModel: true, model: "acme/one", syncCodexSubagentDefaults: false };
  await mount();
  expect(menu("When no model is named")!.textContent).toContain("Same as the parent session");
});

test("a proxy that does not know the setting shows no switch", async () => {
  delete settings.subagentAnyModel;
  await mount();
  expect(toggle()).toBeNull();
  expect(menu("Sub-agent delegation")).not.toBeNull();
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import Subagents from "../src/pages/Subagents";
import { LanguageProvider } from "../src/i18n/provider";

/** The page says which saved picks cannot run, and when the first-choice model has no effect. */

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let container: HTMLElement;
let root: Root | null = null;
let replies: Record<string, unknown> = {};
let base = 0;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previous;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(window.navigator, "language", { configurable: true, value: "en-US" });
  for (const [key, value] of Object.entries({
    document: window.document, window, navigator: window.navigator, localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      const path = new URL(String(url)).pathname;
      const body = replies[path] ?? {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body } as unknown as Response;
    },
  })) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  container = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(container as never);
  replies = {
    "/api/subagent-models": { available: ["live/model", "gone/model"], chosen: ["gone/model", "live/model"], unavailable: ["gone/model"] },
    "/api/injection-model": { model: "live/model", effort: null, efforts: ["high"], syncCodexSubagentDefaults: false,
      available: [{ provider: "live", model: "model", namespaced: "live/model" }] },
    "/api/v2": { enabled: false, multiAgentMode: "v1" },
  };
});

afterEach(async () => {
  if (root) { const current = root; await act(async () => { current.unmount(); }); root = null; }
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
});

async function mount() {
  // A base of its own per test keeps the shared resource cache from answering first.
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><Subagents apiBase={`http://roster-status-${++base}.test`} /></LanguageProvider>);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
}

const v1Note = "On v1 this pick only applies with “Also save as a Codex default” turned on.";

test("only the saved pick the catalog no longer serves carries the note", async () => {
  await mount();
  const rows = Array.from(container.querySelectorAll(".swi-featured-row"));
  expect(rows.map(row => row.querySelector(".swi-featured-name")?.textContent)).toEqual(["gone/model", "live/model"]);
  expect(rows.map(row => row.querySelector(".swi-featured-unavailable") !== null)).toEqual([true, false]);
});

test("a proxy that does not report availability marks nothing", async () => {
  replies["/api/subagent-models"] = { available: ["gone/model"], chosen: ["gone/model"] };
  await mount();
  expect(container.querySelectorAll(".swi-featured-row")).toHaveLength(1);
  expect(container.querySelector(".swi-featured-unavailable")).toBeNull();
});

test.each([
  ["v1 without the Codex default", { multiAgentMode: "v1" }, false, "live/model", true],
  ["v1 with the Codex default", { multiAgentMode: "v1" }, true, "live/model", false],
  ["v2 without the Codex default", { multiAgentMode: "v2", enabled: true }, false, "live/model", false],
  ["v1 without a pick", { multiAgentMode: "v1" }, false, null, false],
] as const)("the first-choice model warns only where it has no effect: %s", async (_name, surface, sync, model, warned) => {
  replies["/api/v2"] = { enabled: false, ...surface };
  replies["/api/injection-model"] = { ...replies["/api/injection-model"] as object, model, syncCodexSubagentDefaults: sync };
  await mount();
  expect(container.textContent!.includes(v1Note)).toBe(warned);
});

test("no first-choice model reads as the parent session's model", async () => {
  replies["/api/injection-model"] = { ...replies["/api/injection-model"] as object, model: null };
  await mount();
  const summary = container.querySelector('section[aria-label="In effect now"]')!;
  expect(summary.textContent).toContain("Same as the parent session");
  expect(summary.textContent).toContain("Used when no model is named");
});

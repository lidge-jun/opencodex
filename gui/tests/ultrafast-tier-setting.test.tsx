import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import UltraFastTierSetting from "../src/components/UltraFastTierSetting";
import type { CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";

let dom: DomHarness;
let win: Window, root: Root, host: HTMLElement;
const flush = async () => { await new Promise<void>(resolve => win.setTimeout(resolve, 0)); };
const controller = { accounts: [], loadState: "ready", refreshFailed: false, load: async () => true } as unknown as CodexAccountPoolController;

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"] });
  win = dom.window;
});
afterEach(async () => { await dom.teardown(root); });

async function mount(fetchMock: typeof fetch) {
  globalThis.fetch = fetchMock;
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><UltraFastTierSetting apiBase="" controller={controller} /></LanguageProvider>); await flush(); });
  await act(flush);
}

async function click(element: HTMLElement) { await act(async () => { element.click(); await flush(); }); }
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const toggle = () => host.querySelector<HTMLButtonElement>("button.toggle")!;

/** happy-dom derives visibilityState from internals, so drive it directly. */
function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => state });
  win.document.dispatchEvent(new win.Event("visibilitychange"));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

test("a settings read that started before a change cannot revert the switch", async () => {
  const staleRead = deferred<Response>();
  let reads = 0;
  await mount((async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT") return response({ ultraFastTier: true });
    reads += 1;
    if (reads === 1) return response({ ultraFastTier: false });
    return staleRead.promise;
  }) as typeof fetch);

  expect(toggle().getAttribute("aria-pressed")).toBe("false");

  // A background poll starts a read and stays in flight.
  setVisibility("hidden");
  setVisibility("visible");
  expect(reads).toBe(2);

  // The user turns the switch on while that read is still out.
  await click(toggle());
  expect(toggle().getAttribute("aria-pressed")).toBe("true");

  // The older read comes back with the value from before the change.
  await act(async () => { staleRead.resolve(response({ ultraFastTier: false })); await flush(); });

  expect(toggle().getAttribute("aria-pressed")).toBe("true");
});

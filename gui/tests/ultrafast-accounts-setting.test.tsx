import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import UltraFastTierSetting from "../src/components/UltraFastTierSetting";
import type { CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<string, unknown>, win: Window, root: Root, host: HTMLElement;
const flush = async () => { await new Promise<void>(resolve => win.setTimeout(resolve, 0)); };
const controller = { accounts: [
  { id: "main-id", isMain: true, email: "m***@example.com", plan: "pro", ultraFast: { allowed: true, models: ["gpt-6.2-sol"] } },
  { id: "two", isMain: false, email: "t***@example.com", ultraFast: { allowed: false } },
], loadState: "ready", refreshFailed: false, load: async () => true } as CodexAccountPoolController;
beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  for (const key of ["document", "window", "navigator", "localStorage"] as const) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? win : win[key] });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
});
afterEach(async () => { await act(async () => { root?.unmount(); }); await win.happyDOM.close(); for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] }); });
async function mount(fetchMock: typeof fetch) {
  globalThis.fetch = fetchMock;
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root = createRoot(host); root.render(<LanguageProvider><UltraFastTierSetting apiBase="" controller={controller} /></LanguageProvider>); await flush(); });
  await act(flush);
}
async function click(element: HTMLElement) { await act(async () => { element.click(); await flush(); }); }
const button = (text: string) => [...host.querySelectorAll("button")].find(el => el.textContent === text)!;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
test("writes selected, account and all modes and shows observed evidence", async () => {
  const writes: unknown[] = []; let ids: string[] | null = null;
  await mount((async (_url, init) => { if (init?.method === "PUT") { const body = JSON.parse(String(init.body)); writes.push(body); ids = body.ultraFastAccountIds; } return response({ ultraFastTier: true, ultraFastAccountIds: ids, ultraFastAccountIdsInvalid: false }); }) as typeof fetch);
  await click(button("Selected accounts"));
  expect(host.textContent).not.toContain("Pool Ultra Fast is off"); expect(host.textContent).toContain("gpt-6.2-sol"); expect(host.textContent).toContain("Not observed yet");
  const boxes = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  await click(boxes()[1]!); await click(boxes()[0]!);
  expect(host.textContent).toContain("Pool Ultra Fast is off");
  await click(button("All eligible accounts"));
  expect(writes).toEqual([{ ultraFastAccountIds: ["__main__", "two"] }, { ultraFastAccountIds: ["__main__"] }, { ultraFastAccountIds: [] }, { ultraFastAccountIds: null }]);
});
test("warns about invalid settings and retries a failed save", async () => {
  let attempts = 0;
  await mount((async (_url, init) => { if (init?.method === "PUT") { attempts++; if (attempts === 1) return response({}, 500); return response({ ultraFastAccountIds: ["__main__", "two"], ultraFastAccountIdsInvalid: false }); } return response({ ultraFastTier: true, ultraFastAccountIds: null, ultraFastAccountIdsInvalid: true }); }) as typeof fetch);
  expect(host.textContent).toContain("saved account selection was invalid"); await click(button("Selected accounts")); expect(host.textContent).toContain("Could not change"); await click(button("Retry")); expect(attempts).toBe(2); expect(host.textContent).toContain("Observed models are evidence"); expect(host.textContent).not.toContain("saved account selection was invalid");
});
test("an explicit edit drops ids of accounts that no longer exist", async () => {
  const writes: unknown[] = [];
  await mount((async (_url, init) => { if (init?.method === "PUT") { const body = JSON.parse(String(init.body)); writes.push(body); return response({ ultraFastAccountIds: body.ultraFastAccountIds, ultraFastAccountIdsInvalid: false }); } return response({ ultraFastTier: true, ultraFastAccountIds: ["__main__", "removed-account"], ultraFastAccountIdsInvalid: false }); }) as typeof fetch);
  await click([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][1]!);
  expect(writes).toEqual([{ ultraFastAccountIds: ["__main__", "two"] }]);
});

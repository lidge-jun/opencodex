import { expect, test } from "bun:test";
import { installDom } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import MainAccountHardLockSetting from "../src/components/MainAccountHardLockSetting";
import { LanguageProvider } from "../src/i18n/provider";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test.each(["outside input", "null target"])("late recovery respects focus departure to %s", async departure => {
  const dom = installDom({ url: "http://localhost/#codex-set", navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  const testWindow = dom.window;
  let root: Root | null = null;
  let poll: (() => void) | undefined;
  let finishRead!: (value: Response) => void;
  const laterRead = new Promise<Response>(resolve => { finishRead = resolve; });
  let reads = 0;
  const known = { codexMainAccountHardLock: true, mainAccountHardLock: { enabled: true, state: "ready" } };
  const flush = async () => {
    await Promise.resolve();
    await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  };
  try {
    const original = testWindow.setInterval.bind(testWindow);
    testWindow.setInterval = ((callback: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (typeof callback === "function") poll = callback as () => void;
      return original(callback, ms, ...args);
    }) as typeof testWindow.setInterval;
    dom.setFetch((async (_input, init) => {
      if (init?.method === "PUT") return response({}, 500);
      reads++;
      if (reads === 1) return response(known);
      if (reads === 2) return response({}, 503);
      return laterRead;
    }) as typeof fetch);
    const host = dom.host;
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(<LanguageProvider>
        <MainAccountHardLockSetting apiBase="http://focus-fixture" onSaved={async () => true} />
        <input aria-label="Different setting" />
      </LanguageProvider>);
    });
    await act(async () => { await flush(); });
    const toggle = host.querySelector<HTMLButtonElement>("button.toggle")!;
    const section = host.querySelector<HTMLElement>("#codex-main-hard-lock-setting")!;
    // The setting now has its own threshold inputs; the departure target is the unrelated field.
    const outside = host.querySelector<HTMLInputElement>('input[aria-label="Different setting"]')!;
    toggle.focus();
    await act(async () => { toggle.click(); await flush(); });
    expect(reads).toBe(2);
    expect(toggle.disabled).toBe(true);
    expect(testWindow.document.activeElement).toBe(section);
    await act(async () => {
      poll?.();
      await flush();
      if (departure === "outside input") outside.focus();
      else section.dispatchEvent(new testWindow.FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    });
    expect(reads).toBe(3);
    expect(toggle.disabled).toBe(true);
    await act(async () => { finishRead(response(known)); await flush(); });
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(testWindow.document.activeElement).toBe(departure === "outside input" ? outside : toggle);
  } finally {
    await dom.teardown(root);
  }
});

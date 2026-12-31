import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import type { SessionSummary } from "../src/components/session-inspector/api";
import Sessions from "../src/pages/Sessions";
import Debug from "../src/pages/Debug";
import type { DebugSettings } from "../src/pages/debug-streams";

let dom: DomHarness;
let win: Window;
let root: Root | null = null;
const originalFetch = globalThis.fetch;

function installResizeObserver(w: Window): void {
  const proto = w.HTMLElement.prototype as unknown as HTMLElement;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return 1200; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get() { return 800; } });
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true,
    value() {
      return { x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1200, width: 1200, height: 800, toJSON() { return this; } };
    },
  });
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
  Object.defineProperty(w, "ResizeObserver", { configurable: true, value: StubResizeObserver });
}

beforeEach(() => {
  clearClientResourceStoresForTests();
  dom = installDom({ navigatorLanguage: "en-US", lang: "en", windowGlobals: ["location", "sessionStorage", "HTMLElement", "Node", "Element"], saveGlobals: ["IntersectionObserver", "ResizeObserver", "confirm"] });
  win = dom.window;
  dom.setGlobal("confirm", () => { throw new Error("window.confirm() must never be called"); });
  Object.defineProperty(win, "confirm", {
    configurable: true,
    value: () => { throw new Error("window.confirm() must never be called"); },
  });
  installResizeObserver(win);
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      root = null;
      globalThis.fetch = originalFetch;
      clearClientResourceStoresForTests();
    } finally {
      await dom.teardown();
    }
  }
});

function makeHost(): HTMLDivElement {
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  return host as unknown as HTMLDivElement;
}

async function mountRoot(host: HTMLDivElement): Promise<Root> {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  return root;
}

describe("Phase 100 UI Wave 1 fixes", () => {
  test("Sessions delete and clear-all require in-app confirmation and cancel safely without requests", async () => {
    const settings = {
      settings: { enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true },
      effectiveEnabled: true, envForced: false, sessionCount: 1, activeSessionCount: 1, storageBytes: 256, hasStoredSnapshots: true,
    };
    const summary: SessionSummary = {
      id: "sess-del-123456", title: "   ", client: "codex", providers: ["openai"], models: ["gpt-5"],
      wireFormats: ["openai-responses"], startedAt: Date.now() - 5000, lastActivityAt: Date.now(), active: true,
      inFlightCount: 0, turnCount: 1, branchCount: 1, cacheBreakCount: 0, totalInputTokens: 100,
      totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    };
    let deletes = 0;
    let clears = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE" && url.includes("/sessions/sess-del-123456")) {
        deletes++;
        return Response.json({ ok: true, settings: { ...settings, sessionCount: 0 } });
      }
      if (url.endsWith("/clear")) {
        clears++;
        return Response.json({ ok: true, cleared: 1, settings: { ...settings, sessionCount: 0, storageBytes: 0, hasStoredSnapshots: false } });
      }
      return Response.json({ generatedAt: Date.now(), sessions: deletes > 0 || clears > 0 ? [] : [summary], settings });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><Sessions apiBase="http://127.0.0.1:10101" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    const deleteBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Delete session"]');
    expect(deleteBtn).not.toBeNull();
    await act(async () => { deleteBtn!.click(); });
    const dialog1 = win.document.querySelector("dialog");
    expect(dialog1).not.toBeNull();
    // Whitespace-only title falls back to session ID prefix instead of empty quotes
    expect(dialog1!.textContent).toContain("sess-del-123");
    expect(dialog1!.textContent).not.toContain('""');
    await act(async () => {
      [...dialog1!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")!.click();
      await Promise.resolve();
    });
    expect(deletes).toBe(0);

    // Confirming delete issues DELETE
    await act(async () => { deleteBtn!.click(); });
    const dialog2 = win.document.querySelector("dialog");
    expect(dialog2).not.toBeNull();
    await act(async () => {
      [...dialog2!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete session")!.click();
      await Promise.resolve();
    });
    expect(deletes).toBe(1);

    // Clear all cancellation issues zero /clear requests
    const settingsBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Settings")!;
    await act(async () => { settingsBtn.click(); });
    const clearBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Clear all")!;
    await act(async () => { clearBtn.click(); });
    const clearDialog = win.document.querySelector("dialog");
    expect(clearDialog).not.toBeNull();
    await act(async () => {
      [...clearDialog!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")!.click();
      await Promise.resolve();
    });
    expect(clears).toBe(0);
  });

  test("Debug switching apiBase mid-PUT leaves controls enabled on the new target and avoids wedged busy state", async () => {
    const baseSettings: DebugSettings = {
      enabled: true, usage: false, injection: false, claude: false,
      runtimeOverride: {}, env: { debug: false, usage: false, injection: false, claude: false },
    };
    let resolvePutA!: () => void;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/debug/logs")) {
        if (url.startsWith("http://target-a")) return Response.json({ error: "target-a log err" }, { status: 500 });
        return Response.json([]);
      }
      if (url.endsWith("/api/debug") && method === "GET") {
        return Response.json(baseSettings);
      }
      if (url.endsWith("/api/debug") && method === "PUT") {
        if (url.startsWith("http://target-a")) {
          await new Promise<void>(resolve => { resolvePutA = resolve; });
        }
        return Response.json({ ...baseSettings, usage: true });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><Debug apiBase="http://target-a" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 40)); });
    expect(host.textContent).toContain("target-a log err");

    // Start a PUT on target-a so debugBusy becomes true there
    const usageSwitch = () => host.querySelector<HTMLButtonElement>('button.switch[aria-label="Usage extraction"]');
    await act(async () => { usageSwitch()!.click(); });
    expect(usageSwitch()!.disabled).toBe(true);

    // Switch to target-b while target-a's PUT is still in flight
    await act(async () => {
      root!.render(<LanguageProvider><Debug apiBase="http://target-b" /></LanguageProvider>);
    });
    // Immediately enabled on target-b and target-a's log error is not flashed
    expect(host.textContent).not.toContain("target-a log err");
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(usageSwitch()!.disabled).toBe(false);

    // Resolving target-a's stale PUT never wedges target-b or target-a
    await act(async () => {
      resolvePutA();
      await Promise.resolve();
    });
    expect(usageSwitch()!.disabled).toBe(false);

    // Even switching back to target-a after stale PUT settled keeps controls enabled
    await act(async () => {
      root!.render(<LanguageProvider><Debug apiBase="http://target-a" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(usageSwitch()!.disabled).toBe(false);
  });

});

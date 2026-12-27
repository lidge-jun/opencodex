import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, LOCALES } from "../src/i18n/shared";
import { uiShellFixesCopy, type UiShellFixesKey } from "../src/i18n/ui-shell-fixes-copy";
import { SessionList } from "../src/components/session-inspector/SessionList";
import type { SessionSummary } from "../src/components/session-inspector/api";
import { ChildRowActions } from "../src/pages/RemoteLinkChildActions";
import type { LinkRowWire } from "../src/remote-link-api";
import { SidebarGithubRow } from "../src/components/sidebar-github-row";
import { SectionTabs } from "../src/components/section-tabs";
import { sectionAnchorId } from "../src/section-anchors";
import Sessions from "../src/pages/Sessions";
import UsageCompanionPanel from "../src/pages/usage-companion-panel";
import Debug from "../src/pages/Debug";
import type { DebugSettings } from "../src/pages/debug-shared";
import AddCodexAccountModal from "../src/components/AddCodexAccountModal";

const globals = [
  "document",
  "window",
  "location",
  "navigator",
  "localStorage",
  "sessionStorage",
  "HTMLElement",
  "Node",
  "Element",
  "IntersectionObserver",
  "ResizeObserver",
  "confirm",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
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
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousGlobals;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    location: { configurable: true, value: win.location },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    HTMLElement: { configurable: true, value: win.HTMLElement },
    Node: { configurable: true, value: win.Node },
    Element: { configurable: true, value: win.Element },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    confirm: {
      configurable: true,
      value: () => { throw new Error("window.confirm() must never be called"); },
    },
  });
  Object.defineProperty(win, "confirm", {
    configurable: true,
    value: () => { throw new Error("window.confirm() must never be called"); },
  });
  win.localStorage.setItem("ocx-lang", "en");
  installResizeObserver(win);
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  await win.happyDOM.close();
  for (const key of globals) {
    const descriptor = previousGlobals[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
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
  test("SessionList uses text-on-accent on active filter and has no animate-pulse or text-accent-fg", async () => {
    const sample: SessionSummary = {
      id: "sess-1",
      title: "Streaming session",
      client: "codex",
      providers: ["openai"],
      models: ["gpt-5"],
      wireFormats: ["openai-responses"],
      startedAt: Date.now() - 10_000,
      lastActivityAt: Date.now(),
      active: true,
      inFlightCount: 1,
      turnCount: 1,
      branchCount: 1,
      cacheBreakCount: 0,
      totalInputTokens: 100,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
    };
    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SessionList
            sessions={[sample]}
            query=""
            activeOnly={true}
            captureEnabled={true}
            onQueryChange={() => {}}
            onActiveOnlyChange={() => {}}
            onSelectSession={() => {}}
            onDeleteSession={() => {}}
            onEnableCapture={() => {}}
          />
        </LanguageProvider>,
      );
    });
    const filterBtn = host.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    expect(filterBtn).not.toBeNull();
    expect(filterBtn!.className).toContain("bg-accent");
    expect(filterBtn!.className).toContain("text-on-accent");
    expect(filterBtn!.className).not.toContain("text-accent-fg");
    expect(host.innerHTML).not.toContain("animate-pulse");

    const sessionListSrc = await Bun.file(new URL("../src/components/session-inspector/SessionList.tsx", import.meta.url)).text();
    expect(sessionListSrc).not.toContain("text-accent-fg");
    expect(sessionListSrc).not.toContain("animate-pulse");
  });

  test("ADR 0006: sessions.css and combo-routing.css are wrapped in @layer legacy and avoid raw single-mode role hexes", async () => {
    const sessionsCss = await Bun.file(new URL("../src/pages/sessions.css", import.meta.url)).text();
    const comboCss = await Bun.file(new URL("../src/components/combo-routing.css", import.meta.url)).text();
    expect(sessionsCss).toMatch(/@layer legacy\s*\{/);
    expect(comboCss).toMatch(/@layer legacy\s*\{/);
    expect(sessionsCss.trimEnd().endsWith("}")).toBe(true);
    expect(comboCss.trimEnd().endsWith("}")).toBe(true);
    for (const raw of ["#6366f1", "#8b5cf6", "#06b6d4", "#14b8a6", "color: #ffffff"]) {
      expect(sessionsCss).not.toContain(raw);
    }
  });

  test("RemoteLinkChildActions focuses Cancel on destructive confirmation and uses unique dialog IDs per row", async () => {
    const makeLink = (id: string, alias: string): LinkRowWire => ({
      id,
      alias,
      direction: "hub-initiated",
      state: "connected",
      since: "now",
      reason: null,
      tunnelPort: 43110,
      childKind: null,
      appliedCodexSettingsDigest: null,
      child: {
        homeVersion: "2.35.0",
        runningVersion: "2.34.0",
        installedVersion: "2.34.0",
        installKind: "npm",
        versionSkew: "behind",
        update: { route: "orchestrated", reason: null, observedAt: "2026-11-12T00:00:00.000Z" },
        catalog: { state: "current", pulledAt: 1, homeChangedAt: 1 },
        codex: null,
        childBuild: null,
        activity: { idle: true, inFlight: 0, lastDataEndAt: null },
        activeJob: null,
        lastOperation: null,
      },
    });

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <div>
            <ChildRowActions apiBase="http://fixture" link={makeLink("lnk_1", "alpha")} disabled={false}
              onJob={() => {}} onError={() => {}} onDialog={() => {}} onRun={() => {}} />
            <ChildRowActions apiBase="http://fixture" link={makeLink("lnk_2", "beta")} disabled={false}
              onJob={() => {}} onError={() => {}} onDialog={() => {}} onRun={() => {}} />
          </div>
        </LanguageProvider>,
      );
    });

    const dialogs = [...host.querySelectorAll("dialog")];
    expect(dialogs).toHaveLength(4);
    const labelledByIds = dialogs.map(dialog => dialog.getAttribute("aria-labelledby"));
    expect(labelledByIds.every(Boolean)).toBe(true);
    expect(new Set(labelledByIds).size).toBe(4);

    // Open row 1 Update confirm dialog and verify focus lands on Cancel, never the danger confirm button.
    const updateButtons = [...host.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Update");
    expect(updateButtons).toHaveLength(2);
    await act(async () => { updateButtons[0]!.click(); });

    const openConfirm = dialogs.find(d => d.textContent?.includes("Update alpha to 2.35.0?"));
    expect(openConfirm).toBeDefined();
    const headingId = openConfirm!.getAttribute("aria-labelledby")!;
    expect(openConfirm!.querySelector("h3")?.id).toBe(headingId);
    expect(win.document.activeElement?.textContent?.trim()).toBe("Cancel");

    // Verify source does not carry autoFocus on danger buttons.
    const src = await Bun.file(new URL("../src/pages/RemoteLinkChildActions.tsx", import.meta.url)).text();
    expect(src).not.toMatch(/variant="danger"[^>]*autoFocus/);
  });

  test("SidebarGithubRow receives updateBadge via props without polling useSidebarUpdateBadge itself", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/api/github/star")) return Response.json({ state: "not-starred" });
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SidebarGithubRow
            apiBase="http://localhost"
            updateBadge={{ updateAvailable: true, latestVersion: "2.99.0" }}
            onOpenUpdate={() => {}}
            onOpenTerminalCommand={() => {}}
          />
        </LanguageProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(requestedUrls.some(url => url.includes("update"))).toBe(false);
    const updateOrb = host.querySelector(".sidebar-orb--update");
    expect(updateOrb).not.toBeNull();
    expect(updateOrb!.getAttribute("aria-label")).toContain("2.99.0");
    expect(host.querySelector(".sidebar-orb-dot")).not.toBeNull();

    const rowSrc = await Bun.file(new URL("../src/components/sidebar-github-row.tsx", import.meta.url)).text();
    expect(rowSrc).not.toContain("useSidebarUpdateBadge(");
  });

  test("SectionTabs supports ArrowRight, ArrowLeft, Home, End roving-tabindex navigation", async () => {
    const host = makeHost();
    const items = [
      { id: "first", label: "First" },
      { id: "second", label: "Second" },
      { id: "third", label: "Third" },
    ];
    await mountRoot(host);
    await act(async () => {
      root!.render(
        <>
          <SectionTabs scope="demo" items={items} ariaLabel="Demo sections" />
          {items.map(item => (
            <div key={item.id} id={sectionAnchorId("demo", item.id)}>{item.label}</div>
          ))}
        </>,
      );
    });

    const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
    const press = async (tab: HTMLButtonElement, key: string, opts: KeyboardEventInit = {}) => {
      await act(async () => {
        tab.focus();
        tab.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }) as unknown as KeyboardEvent);
      });
    };

    expect(tabs().map(t => t.tabIndex)).toEqual([0, -1, -1]);
    expect(tabs().map(t => t.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);

    await press(tabs()[0]!, "ArrowRight");
    expect(win.document.activeElement).toBe(tabs()[1]);
    expect(tabs().map(t => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabs().map(t => t.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);

    await press(tabs()[1]!, "End");
    expect(win.document.activeElement).toBe(tabs()[2]);
    expect(tabs().map(t => t.tabIndex)).toEqual([-1, -1, 0]);

    // Wraps from last back to first on ArrowRight
    await press(tabs()[2]!, "ArrowRight");
    expect(win.document.activeElement).toBe(tabs()[0]);
    expect(tabs().map(t => t.tabIndex)).toEqual([0, -1, -1]);

    // Wraps from first to last on ArrowLeft
    await press(tabs()[0]!, "ArrowLeft");
    expect(win.document.activeElement).toBe(tabs()[2]);
    expect(tabs().map(t => t.tabIndex)).toEqual([-1, -1, 0]);

    await press(tabs()[2]!, "Home");
    expect(win.document.activeElement).toBe(tabs()[0]);
    expect(tabs().map(t => t.tabIndex)).toEqual([0, -1, -1]);

    // Modified chord does not hijack navigation
    await press(tabs()[0]!, "ArrowRight", { ctrlKey: true });
    expect(win.document.activeElement).toBe(tabs()[0]);
    expect(tabs().map(t => t.tabIndex)).toEqual([0, -1, -1]);
  });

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

  test("UsageCompanionPanel confirms reset and surfaces openInBrowser errors honestly", async () => {
    Object.defineProperty(globalThis, "IntersectionObserver", {
      configurable: true,
      value: class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe(target: Element) { this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
        disconnect() {}
        unobserve() {}
        takeRecords() { return []; }
      },
    });
    // Pretend desktop shell so "Open in browser" button renders in CompanionInstall
    Object.defineProperty(win.navigator, "userAgent", { configurable: true, value: "OpenCodexDesktop/2.35.0" });
    const settings = {
      menuBarMetric: "tokens", menuBarTemplate: null, showToday: true, showChart: false,
      showModels: false, showCost: false, showAccounts: false, chartHours: 24,
      bucketMinutes: 60, chartStyle: "line", tokenMetric: "total", aggregation: "sum",
      chartGrouping: "model", models: null, hiddenProviders: [],
    };
    let resetCalls = 0;
    let openBrowserCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/companion/settings") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { reset?: boolean };
        if (body.reset) resetCalls++;
        return Response.json({ settings, defaults: settings, updatedAt: 1 });
      }
      if (url.endsWith("/api/companion/settings")) {
        return Response.json({ settings, defaults: settings, updatedAt: 1 });
      }
      if (url.endsWith("/api/companion/open-in-browser")) {
        openBrowserCalls++;
        return Response.json({ error: "browser launcher unavailable" }, { status: 500 });
      }
      return Response.json({ availableModels: [], series: [] });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><UsageCompanionPanel apiBase="http://localhost" providers={[]} /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });

    // 1. Reset requires confirmation; cancelling sends nothing, confirming sends reset: true
    const resetBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Reset to defaults")!;
    expect(resetBtn).toBeDefined();
    await act(async () => { resetBtn.click(); });
    const dialog1 = win.document.querySelector("dialog");
    expect(dialog1).not.toBeNull();
    await act(async () => {
      [...dialog1!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")!.click();
      await Promise.resolve();
    });
    expect(resetCalls).toBe(0);

    await act(async () => { resetBtn.click(); });
    const dialog2 = win.document.querySelector("dialog");
    expect(dialog2).not.toBeNull();
    await act(async () => {
      [...dialog2!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Reset to defaults")!.click();
      await Promise.resolve();
    });
    expect(resetCalls).toBe(1);

    // 2. openInBrowser failure surfaces an explicit role="alert" banner with error text
    const openBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Open in browser");
    expect(openBtn).toBeDefined();
    await act(async () => { openBtn!.click(); await Promise.resolve(); });
    expect(openBrowserCalls).toBe(1);
    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("browser launcher unavailable");
  });

  test("Debug surfaces log-fetch and mutation failures honestly instead of swallowing them", async () => {
    const baseSettings: DebugSettings = {
      enabled: true, usage: false, injection: false, claude: false,
      runtimeOverride: {}, env: { debug: false, usage: false, injection: false, claude: false },
    };
    let failLogs = true;
    let failPut = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/debug/logs")) {
        if (failLogs) return Response.json({ error: "log ring unavailable" }, { status: 500 });
        return Response.json([]);
      }
      if (url.endsWith("/api/debug") && method === "GET") {
        return Response.json(baseSettings);
      }
      if (url.endsWith("/api/debug") && method === "PUT") {
        if (failPut) return Response.json({ error: "debug write refused" }, { status: 503 });
        return Response.json({ ...baseSettings, usage: true });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><Debug apiBase="http://debug-err-test" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 40)); });

    expect(host.textContent).toContain("log ring unavailable");

    // Failing PUT surfaces mutation error
    const usageSwitch = host.querySelector<HTMLButtonElement>('button.switch[aria-label="Usage extraction"]');
    expect(usageSwitch).not.toBeNull();
    await act(async () => { usageSwitch!.click(); await Promise.resolve(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.textContent).toContain("debug write refused");

    // Recovering clears both errors
    failLogs = false;
    failPut = false;
    const refreshBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
    await act(async () => { refreshBtn!.click(); await Promise.resolve(); });
    await act(async () => { usageSwitch!.click(); await Promise.resolve(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.textContent).not.toContain("log ring unavailable");
    expect(host.textContent).not.toContain("debug write refused");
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

  test("AddCodexAccountModal hides optional slug behind disclosure for 1-click sign-in", async () => {
    const loginBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/codex-auth/login") {
        loginBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ url: "https://auth.openai.test/oauth", flowId: "flow-1" });
      }
      return Response.json({ status: "pending" });
    }) as typeof fetch;

    const host = makeHost();
    await mountRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <AddCodexAccountModal apiBase="" onClose={() => {}} onAdded={() => {}} />
        </LanguageProvider>,
      );
    });

    // Optional slug input is collapsed by default; primary OAuth button gets immediate focus
    expect(host.querySelector("#codex-account-id-input")).toBeNull();
    expect(win.document.activeElement?.textContent).toContain("OAuth Login");

    // Expanding optional disclosure reveals the input with helper hint and classic-safe SVG sizing
    const toggle = [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-expanded") === "false");
    expect(toggle).toBeDefined();
    expect(toggle!.textContent).toContain("Custom account nickname");
    const chevron = toggle!.querySelector("svg");
    expect(chevron?.getAttribute("width")).toBe("14");
    expect(chevron?.getAttribute("height")).toBe("14");
    await act(async () => { toggle!.click(); });
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(chevron?.style.transform).toBe("rotate(90deg)");
    const input = host.querySelector<HTMLInputElement>("#codex-account-id-input");
    expect(input).not.toBeNull();

    // Typing a custom nickname and collapsing shows a visible badge so it is never submitted invisibly
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input!, "work-acct");
      input!.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { toggle!.click(); });
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="codex-custom-nickname-badge"]')?.textContent).toBe("work-acct");

    // Clearing the custom nickname and clicking OAuth omits id so backend auto-generates it
    await act(async () => { toggle!.click(); });
    const reopenedInput = host.querySelector<HTMLInputElement>("#codex-account-id-input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
      setter.call(reopenedInput, "");
      reopenedInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    const oauthBtn = [...host.querySelectorAll("button.list-row")].find(b => b.textContent?.includes("OAuth Login"))!;
    await act(async () => { oauthBtn.click(); await Promise.resolve(); });
    expect(loginBodies[0]?.id).toBeUndefined();
  });

  test("ui-shell-fixes-copy sidecar exports a single-arg locale table wired into all 12 DICTS catalogs", () => {
    const placeholderRe = /\{([a-zA-Z0-9_]+)\}/g;
    const enTable = uiShellFixesCopy("en");
    const keys = Object.keys(enTable) as UiShellFixesKey[];
    expect(keys).toHaveLength(8);
    for (const key of keys) {
      const enVal = enTable[key];
      expect(enVal.trim().length).toBeGreaterThan(0);
      const enPlaceholders = [...enVal.matchAll(placeholderRe)].map(m => m[1]).sort();
      for (const { code } of LOCALES) {
        const localeTable = uiShellFixesCopy(code);
        const val = localeTable[key];
        expect(val.trim().length).toBeGreaterThan(0);
        expect(DICTS[code][key]).toBe(val);
        const placeholders = [...val.matchAll(placeholderRe)].map(m => m[1]).sort();
        expect(placeholders).toEqual(enPlaceholders);
        if (code !== "en") {
          expect(val).not.toBe(enVal);
        }
      }
    }
  });
});

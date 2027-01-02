import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { act, Suspense } from "react";
import type { Root } from "react-dom/client";
import { createBootScreen } from "../src/boot-screen";
import { installChunkRecovery, resetChunkRecoveryForTests } from "../src/lib/chunk-recovery";
import { installUnsavedInputTracking, resetUnsavedInputForTests } from "../src/unsaved-input";
import { answerVersionCheck, N, N_PLUS_1, SHA_A, SHA_B, type FakeBuild } from "./helpers/runtime-server";

const INDEX_HTML = readFileSync(resolve(import.meta.dir, "../index.html"), "utf8");
const MISSING_CHUNK = () => new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/App-old.js");

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

interface FakeClock {
  schedule: (fn: () => void, delay?: number) => number;
  cancel: (id: number) => void;
  advance: (ms: number) => Promise<void>;
}

function createFakeClock(): FakeClock {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  return {
    schedule(fn: () => void, delay = 0): number {
      const id = nextId++;
      timers.set(id, { due: now + Math.max(0, delay), fn });
      return id;
    },
    cancel(id: number): void {
      timers.delete(id);
    },
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      while (true) {
        let next: [number, { due: number; fn: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) {
            next = entry;
          }
        }
        if (!next) break;
        now = next[1].due;
        timers.delete(next[0]);
        next[1].fn();
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    },
  };
}

interface BootTestHarness {
  window: Window;
  clock: FakeClock;
  reloads: () => number;
  navigations: () => string[];
  setBuild: (build: FakeBuild | null) => void;
  setFetch: (impl: typeof fetch) => void;
  markReady: () => void;
  handOffToReact: () => void;
  cleanup: () => void;
}

function extractInlineHeadScripts(html: string): string[] {
  const headMatch = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  if (!headMatch) throw new Error("missing <head> in gui/index.html");
  const scripts: string[] = [];
  const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(headMatch[1]!)) !== null) {
    scripts.push(match[1]!);
  }
  return scripts;
}

function extractBodyHtml(html: string): string {
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (!bodyMatch) throw new Error("missing <body> in gui/index.html");
  return bodyMatch[1]!.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

function mountIndexWatchdog(options: {
  url?: string;
  storage?: Record<string, string>;
  localStorage?: Record<string, string>;
  language?: string;
  build?: FakeBuild | null;
  fetchImpl?: typeof fetch;
  slowMs?: number;
  reloadGraceMs?: number;
  checkTimeoutMs?: number;
  hostHidden?: boolean;
  blockStorage?: "throw" | "noop";
} = {}): BootTestHarness {
  const win = new Window({ url: options.url ?? "http://127.0.0.1:10100/" });
  const clock = createFakeClock();
  if (options.hostHidden) win.document.documentElement.setAttribute("data-host-hidden", "");
  if (options.localStorage) {
    for (const [key, value] of Object.entries(options.localStorage)) {
      win.localStorage.setItem(key, value);
    }
  }
  if (options.language) {
    Object.defineProperty(win.navigator, "language", { configurable: true, value: options.language });
  }
  if (options.storage) {
    for (const [key, value] of Object.entries(options.storage)) {
      win.sessionStorage.setItem(key, value);
    }
  }
  if (options.blockStorage === "throw") {
    Object.defineProperty(win, "sessionStorage", {
      configurable: true,
      value: {
        getItem: () => { throw new Error("storage blocked"); },
        setItem: () => { throw new Error("storage blocked"); },
      },
    });
  } else if (options.blockStorage === "noop") {
    Object.defineProperty(win, "sessionStorage", {
      configurable: true,
      value: { getItem: () => null, setItem: () => {} },
    });
  }

  let currentBuild: FakeBuild | null = options.build === undefined ? { version: N, buildSha: SHA_A } : options.build;
  let reloadCount = 0;
  const navigationCalls: string[] = [];

  const originalAssign = win.location.assign.bind(win.location);
  const originalReplace = win.location.replace.bind(win.location);
  win.location.assign = ((url: string) => { navigationCalls.push("assign:" + url); }) as typeof win.location.assign;
  win.location.replace = ((url: string) => { navigationCalls.push("replace:" + url); }) as typeof win.location.replace;

  let fetchImpl: typeof fetch = options.fetchImpl ?? ((async (input: RequestInfo | URL) => {
    if (!currentBuild) throw new TypeError("Failed to fetch");
    const pathname = new URL(String(input), "http://127.0.0.1:10100").pathname;
    return answerVersionCheck(currentBuild, pathname) ?? Response.json({}, { status: 404 });
  }) as typeof fetch);

  (win as unknown as { fetch: typeof fetch }).fetch = (input, init) => fetchImpl(input, init);
  (win as unknown as { __OCX_BOOT_CONFIG__?: Record<string, unknown> }).__OCX_BOOT_CONFIG__ = {
    slowMs: options.slowMs ?? 8000,
    reloadGraceMs: options.reloadGraceMs ?? 10000,
    checkTimeoutMs: options.checkTimeoutMs ?? 5000,
    reload: () => { reloadCount += 1; },
  };

  win.document.body.innerHTML = extractBodyHtml(INDEX_HTML);
  const scriptEl = win.document.createElement("script");
  scriptEl.type = "module";
  scriptEl.src = "/assets/index-ABCDEF12.js";
  win.document.body.appendChild(scriptEl);

  for (const source of extractInlineHeadScripts(INDEX_HTML)) {
    const fn = new Function(
      "window", "document", "localStorage", "sessionStorage", "navigator", "fetch", "location", "setTimeout", "clearTimeout", "AbortController", "URL",
      source,
    );
    fn(
      win, win.document, win.localStorage, win.sessionStorage, win.navigator,
      (input: RequestInfo | URL, init?: RequestInit) => fetchImpl(input, init),
      win.location, clock.schedule, clock.cancel, AbortController, URL,
    );
  }

  return {
    window: win,
    clock,
    reloads: () => reloadCount,
    navigations: () => [...navigationCalls],
    setBuild: (build) => { currentBuild = build; },
    setFetch: (impl) => { fetchImpl = impl; },
    markReady: () => {
      (win as unknown as { __OCX_BOOT__?: { markReady?: () => void } }).__OCX_BOOT__?.markReady?.();
    },
    handOffToReact: () => {
      (win as unknown as { __OCX_BOOT__?: { handOffToReact?: () => void } }).__OCX_BOOT__?.handOffToReact?.();
    },
    cleanup: () => {
      (win as unknown as { __OCX_BOOT__?: { markReady?: () => void } }).__OCX_BOOT__?.markReady?.();
      win.location.assign = originalAssign;
      win.location.replace = originalReplace;
      win.close();
    },
  };
}

function dispatchResourceError(win: Window, element: Element): void {
  const EventCtor = (win as unknown as { Event: typeof Event }).Event;
  element.dispatchEvent(new EventCtor("error", { bubbles: false }));
}

describe("gui/index.html boot failure handoff (P12-12)", () => {
  const active: BootTestHarness[] = [];
  const track = (harness: BootTestHarness) => {
    active.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of active.splice(0)) harness.cleanup();
  });

  test("mode 1: main bundle 404 reloads at most once per U-23 build marker, then surfaces /recovery", async () => {
    const first = track(mountIndexWatchdog());
    const mainScript = first.window.document.querySelector('script[type="module"]')!;
    dispatchResourceError(first.window, mainScript);
    await flushMicrotasks();
    expect(first.reloads()).toBe(1);
    const expectedKey = `ocx.chunk-refresh:${N}+${SHA_A}`;
    expect(first.window.sessionStorage.getItem(expectedKey)).toBe("1");

    const second = track(mountIndexWatchdog({
      storage: { [expectedKey]: "1" },
    }));
    dispatchResourceError(second.window, second.window.document.querySelector('script[type="module"]')!);
    await flushMicrotasks();
    expect(second.reloads()).toBe(0);
    expect(second.navigations()).toEqual([]);

    const alert = second.window.document.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.querySelector('a[href="/recovery"]')).not.toBeNull();

    const nextBuild = track(mountIndexWatchdog({
      build: { version: N_PLUS_1, buildSha: SHA_B },
      storage: { [expectedKey]: "1" },
    }));
    dispatchResourceError(nextBuild.window, nextBuild.window.document.querySelector('script[type="module"]')!);
    await flushMicrotasks();
    expect(nextBuild.reloads()).toBe(1);
    expect(nextBuild.window.sessionStorage.getItem(`ocx.chunk-refresh:${N_PLUS_1}+${SHA_B}`)).toBe("1");
  });

  test("mode 1 edge: blocked storage or unknown server skips auto-reload and surfaces /recovery directly", async () => {
    for (const opts of [
      { blockStorage: "throw" as const },
      { blockStorage: "noop" as const },
      { build: null },
    ]) {
      const harness = track(mountIndexWatchdog(opts));
      dispatchResourceError(harness.window, harness.window.document.querySelector('script[type="module"]')!);
      await flushMicrotasks();
      expect(harness.reloads()).toBe(0);
      const alert = harness.window.document.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.querySelector('a[href="/recovery"]')).not.toBeNull();
    }
  });

  test("ignores non-bundle and cross-origin resource errors", async () => {
    const harness = track(mountIndexWatchdog());
    const favicon = harness.window.document.createElement("link");
    favicon.rel = "icon";
    favicon.href = "/favicon.png";
    harness.window.document.head.appendChild(favicon);
    dispatchResourceError(harness.window, favicon);
    const img = harness.window.document.createElement("img");
    img.src = "/missing.png";
    harness.window.document.body.appendChild(img);
    dispatchResourceError(harness.window, img);
    const extScript = harness.window.document.createElement("script");
    extScript.type = "module";
    extScript.src = "https://other.example/injected.js";
    harness.window.document.body.appendChild(extScript);
    dispatchResourceError(harness.window, extScript);
    await flushMicrotasks();
    expect(harness.reloads()).toBe(0);
    expect(harness.window.document.querySelector('[role="alert"]')).toBeNull();
  });

  test("mode 2 (vite:preloadError): pre-React preload failure reloads once per build and surfaces /recovery on repeat", async () => {
    const first = track(mountIndexWatchdog());
    const EventCtor = (first.window as unknown as { Event: typeof Event }).Event;
    const ev = new EventCtor("vite:preloadError", { cancelable: true });
    first.window.dispatchEvent(ev);
    await flushMicrotasks();
    expect(ev.defaultPrevented).toBe(true);
    expect(first.reloads()).toBe(1);

    const key = `ocx.chunk-refresh:${N}+${SHA_A}`;
    const second = track(mountIndexWatchdog({ storage: { [key]: "1" } }));
    const EventCtor2 = (second.window as unknown as { Event: typeof Event }).Event;
    second.window.dispatchEvent(new EventCtor2("vite:preloadError", { cancelable: true }));
    await flushMicrotasks();
    expect(second.reloads()).toBe(0);
    expect(second.window.document.querySelector('[role="alert"] a[href="/recovery"]')).not.toBeNull();
  });

  test("mode 1 grace: when reload does not unload the page, fallback surfaces /recovery after grace period", async () => {
    const harness = track(mountIndexWatchdog({ reloadGraceMs: 10000 }));
    dispatchResourceError(harness.window, harness.window.document.querySelector('script[type="module"]')!);
    await flushMicrotasks();
    expect(harness.reloads()).toBe(1);
    expect(harness.window.document.querySelector('[role="alert"]')).toBeNull();

    await harness.clock.advance(10000);
    expect(harness.window.document.querySelector('[role="alert"] a[href="/recovery"]')).not.toBeNull();
  });

  test("mode 3: unhandled boot-time JS error never loops reloads and surfaces /recovery immediately", async () => {
    const harness = track(mountIndexWatchdog());
    const ErrorEventCtor = (harness.window as unknown as { ErrorEvent: typeof ErrorEvent }).ErrorEvent;
    harness.window.dispatchEvent(new ErrorEventCtor("error", {
      message: "ReferenceError: boot exploded",
      error: new ReferenceError("boot exploded"),
    }));
    await flushMicrotasks();
    expect(harness.reloads()).toBe(0);
    expect(harness.navigations()).toEqual([]);
    const alert = harness.window.document.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("boot exploded");
    expect(alert!.querySelector('a[href="/recovery"]')).not.toBeNull();

    const rejectionHarness = track(mountIndexWatchdog());
    const CustomEventCtor = (rejectionHarness.window as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent;
    const rejEvent = new CustomEventCtor("unhandledrejection");
    Object.defineProperty(rejEvent, "reason", { value: new Error("async boot crash") });
    rejectionHarness.window.dispatchEvent(rejEvent);
    await flushMicrotasks();
    expect(rejectionHarness.reloads()).toBe(0);
    const rejAlert = rejectionHarness.window.document.querySelector('[role="alert"]');
    expect(rejAlert).not.toBeNull();
    expect(rejAlert!.textContent).toContain("async boot crash");
    expect(rejAlert!.querySelector('a[href="/recovery"]')).not.toBeNull();
  });

  test("mode 4 (Trap T10): slow network NEVER auto-redirects and shows a non-intrusive /recovery link that clears on boot", async () => {
    const harness = track(mountIndexWatchdog({ slowMs: 8000 }));
    await harness.clock.advance(7999);
    expect(harness.window.document.querySelector('[role="status"]')).toBeNull();

    await harness.clock.advance(1);
    expect(harness.reloads()).toBe(0);
    expect(harness.navigations()).toEqual([]);
    expect(harness.window.location.pathname).toBe("/");

    const status = harness.window.document.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.querySelector('a[href="/recovery"]')).not.toBeNull();
    expect(harness.window.document.querySelector('[role="alert"]')).toBeNull();

    harness.markReady();
    expect(harness.window.document.querySelector('[role="status"]')).toBeNull();
  });

  test("mode 4 (#/tray + hidden host): pauses/resumes via opencodex:tray-visibility and opens /recovery in new tab on #/tray", async () => {
    const harness = track(mountIndexWatchdog({
      url: "http://127.0.0.1:10100/#/tray",
      slowMs: 8000,
      hostHidden: true,
    }));
    (harness.window as unknown as { __OPENCODEX_TRAY_VISIBLE__?: boolean }).__OPENCODEX_TRAY_VISIBLE__ = false;
    await harness.clock.advance(20000);
    expect(harness.window.document.querySelector('[role="status"]')).toBeNull();

    harness.window.document.documentElement.removeAttribute("data-host-hidden");
    const CustomEventCtor = (harness.window as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent;
    harness.window.dispatchEvent(new CustomEventCtor("opencodex:tray-visibility", { detail: true }));
    await harness.clock.advance(4000);

    // Hiding the tray popup mid-wait cancels the timer so nothing mounts while hidden.
    harness.window.document.documentElement.setAttribute("data-host-hidden", "");
    harness.window.dispatchEvent(new CustomEventCtor("opencodex:tray-visibility", { detail: false }));
    await harness.clock.advance(10000);
    expect(harness.window.document.querySelector('[role="status"]')).toBeNull();

    // Showing the tray popup again arms the timer and reveals the new-tab /recovery link.
    harness.window.document.documentElement.removeAttribute("data-host-hidden");
    harness.window.dispatchEvent(new CustomEventCtor("opencodex:tray-visibility", { detail: true }));
    await harness.clock.advance(8000);

    const status = harness.window.document.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    const link = status!.querySelector('a[href="/recovery"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute("target")).toBe("_blank");
    expect(link!.getAttribute("rel")).toContain("noreferrer");
    expect(harness.reloads()).toBe(0);
    expect(harness.navigations()).toEqual([]);

    // Repeated visibility toggles after slow notice is mounted must not replace the DOM node.
    harness.window.dispatchEvent(new CustomEventCtor("opencodex:tray-visibility", { detail: true }));
    await harness.clock.advance(8000);
    expect(harness.window.document.querySelector('[role="status"]')).toBe(status);
  });

  test("localizes pre-React slow notice and boot-failure copy across all 12 supported locales", async () => {
    const locales = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"] as const;
    const key = `ocx.chunk-refresh:${N}+${SHA_A}`;
    const enSlow = track(mountIndexWatchdog({ localStorage: { "ocx-lang": "en" }, slowMs: 8000 }));
    await enSlow.clock.advance(8000);
    const enSlowText = enSlow.window.document.querySelector('[role="status"]')?.textContent ?? "";

    const enFail = track(mountIndexWatchdog({ localStorage: { "ocx-lang": "en" }, storage: { [key]: "1" } }));
    dispatchResourceError(enFail.window, enFail.window.document.querySelector('script[type="module"]')!);
    await flushMicrotasks();
    const enAlertText = enFail.window.document.querySelector('[role="alert"]')?.textContent ?? "";

    for (const locale of locales) {
      if (locale === "en") continue;
      const slowHarness = track(mountIndexWatchdog({ localStorage: { "ocx-lang": locale }, slowMs: 8000 }));
      await slowHarness.clock.advance(8000);
      const status = slowHarness.window.document.querySelector('[role="status"]');
      expect(status).not.toBeNull();
      expect(status!.textContent).not.toBe(enSlowText);
      expect(status!.querySelector('a[href="/recovery"]')?.textContent).not.toBe("Open recovery");

      const failHarness = track(mountIndexWatchdog({ localStorage: { "ocx-lang": locale }, storage: { [key]: "1" } }));
      dispatchResourceError(failHarness.window, failHarness.window.document.querySelector('script[type="module"]')!);
      await flushMicrotasks();
      const alert = failHarness.window.document.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).not.toBe(enAlertText);
      expect(alert!.querySelector("h2")?.textContent).not.toBe("Dashboard failed to start");
      expect(alert!.querySelector("button")?.textContent).not.toBe("Refresh page");
      expect(alert!.querySelector('a[href="/recovery"]')?.textContent).not.toBe("Open recovery");
    }

    const navFallback = track(mountIndexWatchdog({ language: "ja-JP", storage: { [key]: "1" } }));
    dispatchResourceError(navFallback.window, navFallback.window.document.querySelector('script[type="module"]')!);
    await flushMicrotasks();
    expect(navFallback.window.document.querySelector('[role="alert"] a[href="/recovery"]')?.textContent).toBe("リカバリを開く");
  });

  test("preserves confirmed /assets/*.css stylesheet failure across handOffToReact and markReady", async () => {
    let resolveHealth!: (res: Response) => void;
    const delayedFetch = (() => new Promise<Response>(resolve => { resolveHealth = resolve; })) as typeof fetch;

    const first = track(mountIndexWatchdog({ fetchImpl: delayedFetch }));
    const cssLink = first.window.document.createElement("link");
    cssLink.rel = "stylesheet";
    cssLink.href = "/assets/index-STYLE123.css";
    first.window.document.head.appendChild(cssLink);

    // Stylesheet fails before React hands off; JS boots and calls handOffToReact + markReady while /healthz is pending.
    dispatchResourceError(first.window, cssLink);
    first.handOffToReact();
    first.markReady();

    resolveHealth(answerVersionCheck({ version: N, buildSha: SHA_A }, "/healthz")!);
    await flushMicrotasks();
    expect(first.reloads()).toBe(1);
    const key = `ocx.chunk-refresh:${N}+${SHA_A}`;
    expect(first.window.sessionStorage.getItem(key)).toBe("1");

    // On repeat load for the same build, confirmed stylesheet failure surfaces the recovery banner and markReady never hides it.
    let resolveHealth2!: (res: Response) => void;
    const delayedFetch2 = (() => new Promise<Response>(resolve => { resolveHealth2 = resolve; })) as typeof fetch;
    const second = track(mountIndexWatchdog({ storage: { [key]: "1" }, fetchImpl: delayedFetch2 }));
    const cssLink2 = second.window.document.createElement("link");
    cssLink2.rel = "stylesheet";
    cssLink2.href = "/assets/index-STYLE123.css";
    second.window.document.head.appendChild(cssLink2);

    dispatchResourceError(second.window, cssLink2);
    second.handOffToReact();
    second.markReady();
    resolveHealth2(answerVersionCheck({ version: N, buildSha: SHA_A }, "/healthz")!);
    await flushMicrotasks();
    expect(second.reloads()).toBe(0);
    expect(second.window.document.querySelector('[role="alert"] a[href="/recovery"]')).not.toBeNull();
    second.markReady();
    expect(second.window.document.querySelector('[role="alert"] a[href="/recovery"]')).not.toBeNull();

    // Static boot stylesheet present before handOffToReact whose error arrives late after markReady is still caught.
    const lateStatic = track(mountIndexWatchdog({ storage: { [key]: "1" } }));
    const cssLink3 = lateStatic.window.document.createElement("link");
    cssLink3.rel = "stylesheet";
    cssLink3.href = "/assets/index-LATE4567.css";
    lateStatic.window.document.head.appendChild(cssLink3);
    lateStatic.handOffToReact();
    lateStatic.markReady();
    dispatchResourceError(lateStatic.window, cssLink3);
    await flushMicrotasks();
    expect(lateStatic.reloads()).toBe(0);
    expect(lateStatic.window.document.querySelector('[role="alert"] a[href="/recovery"]')).not.toBeNull();

    // Dynamically appended post-boot lazy-route CSS (Vite __vitePreload) is ignored so chunk-recovery.ts owns it + unsaved-input protection.
    const postBootLazy = track(mountIndexWatchdog());
    postBootLazy.handOffToReact();
    postBootLazy.markReady();
    const lazyCss = postBootLazy.window.document.createElement("link");
    lazyCss.rel = "stylesheet";
    lazyCss.href = "/assets/Models-LAZY9999.css";
    postBootLazy.window.document.head.appendChild(lazyCss);
    dispatchResourceError(postBootLazy.window, lazyCss);
    await flushMicrotasks();
    expect(postBootLazy.reloads()).toBe(0);
    expect(postBootLazy.window.document.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("React boot-screen recovery handoff (mode 2 & mode 3)", () => {
  const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
  let saved: Map<string, PropertyDescriptor | undefined>;
  let root: Root | null = null;
  let win: Window | null = null;
  let consoleError: typeof console.error;
  let reloads = 0;

  beforeEach(() => {
    saved = new Map(globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
    consoleError = console.error;
    console.error = () => {};
    reloads = 0;
    win = new Window({ url: "http://127.0.0.1:10100/" });
    for (const name of ["document", "window", "navigator", "localStorage", "sessionStorage"] as const) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? win : win[name] });
    }
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: (async (input: RequestInfo | URL) =>
        answerVersionCheck({ version: N, buildSha: SHA_A }, new URL(String(input), "http://127.0.0.1:10100").pathname)
        ?? Response.json({}, { status: 404 })) as typeof fetch,
    });
    resetChunkRecoveryForTests();
    resetUnsavedInputForTests();
    installUnsavedInputTracking();
    installChunkRecovery({ reload: () => { reloads += 1; }, reloadGraceMs: 0 });
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      await act(async () => current.unmount());
      root = null;
    }
    console.error = consoleError;
    resetChunkRecoveryForTests();
    resetUnsavedInputForTests();
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    win?.close();
    win = null;
  });

  async function renderNode(node: React.ReactNode): Promise<HTMLElement> {
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(node);
      await flushMicrotasks(20);
    });
    return host;
  }

  test("mode 2: dynamic chunk 404 after single U-23 reload surfaces /recovery link in ChunkLoadNotice", async () => {
    sessionStorage.setItem(`ocx.chunk-refresh:${N}+${SHA_A}`, "1");
    const Boot = createBootScreen(() => Promise.reject(MISSING_CHUNK()));
    const host = await renderNode(<Suspense fallback={null}><Boot /></Suspense>);
    expect(reloads).toBe(0);
    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.querySelector('a[href="/recovery"]')).not.toBeNull();
  });

  test("mode 3: boot-time React error surfaces /recovery link in ErrorBoundary and clears slow-boot notice", async () => {
    let failedSignaled = 0;
    (window as unknown as { __OCX_BOOT__?: Record<string, () => void> }).__OCX_BOOT__ = {
      handOffToReact: () => {},
      markReady: () => {},
      markFailed: () => { failedSignaled += 1; },
    };
    const Boot = createBootScreen(async () => {
      throw new Error("corrupt boot state");
    });
    const host = await renderNode(<Suspense fallback={null}><Boot /></Suspense>);
    expect(reloads).toBe(0);
    expect(failedSignaled).toBeGreaterThanOrEqual(1);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("corrupt boot state");
    expect(alert?.querySelector('a[href="/recovery"]')).not.toBeNull();
  });

  test("successful boot calls markReady on __OCX_BOOT__ to disarm slow-network notice", async () => {
    let handedOff = 0;
    let readyCalls = 0;
    (window as unknown as { __OCX_BOOT__?: Record<string, () => void> }).__OCX_BOOT__ = {
      handOffToReact: () => { handedOff += 1; },
      markReady: () => { readyCalls += 1; },
      markFailed: () => {},
    };
    const Boot = createBootScreen(async () => ({
      default: () => <div data-booted>Dashboard</div>,
    }));
    const host = await renderNode(<Suspense fallback={null}><Boot /></Suspense>);
    expect(host.querySelector("[data-booted]")?.textContent).toBe("Dashboard");
    expect(handedOff).toBe(1);
    expect(readyCalls).toBe(1);
  });
});

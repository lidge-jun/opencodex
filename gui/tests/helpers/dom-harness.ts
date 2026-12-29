import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";

const DEFAULT_CORE_GLOBALS = ["window", "document", "navigator", "localStorage"] as const;
const BOUND_WINDOW_METHODS = new Set([
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "matchMedia",
  "fetch",
]);

export type TeardownRoots = Root | null | undefined | readonly (Root | null | undefined)[];

export interface DomHarnessOptions {
  /** Initial window URL (default: `"http://localhost/"`). */
  url?: string;
  /** Extra options forwarded to `new Window(...)` (e.g. `settings`, `width`, `height`). */
  windowOptions?: ConstructorParameters<typeof Window>[0];
  /**
   * Core `window` properties installed onto `globalThis`.
   * Defaults to `["window", "document", "navigator", "localStorage"]`.
   */
  coreGlobals?: readonly string[];
  /** Additional `window` properties copied onto `globalThis` (e.g. `["HTMLElement", "sessionStorage"]`). */
  windowGlobals?: readonly string[];
  /** Core keys to skip installing (e.g. `["localStorage"]` or `["IS_REACT_ACT_ENVIRONMENT"]`). */
  omit?: readonly string[];
  /** Arbitrary values installed onto `globalThis` and restored on teardown (e.g. `ResizeObserver`, `confirm`). */
  globals?: Record<string, unknown>;
  /** Extra `globalThis` keys whose current descriptors are saved now and restored on teardown. */
  saveGlobals?: readonly string[];
  /** Sets `IS_REACT_ACT_ENVIRONMENT = true` on `globalThis` (default: `true`). Pass `false` to omit. */
  reactActEnvironment?: boolean;
  /** Seeds `win.localStorage.setItem("ocx-lang", lang)` when provided. */
  lang?: string;
  /** Defines `win.navigator.language` when provided (e.g. `"en-US"`). */
  navigatorLanguage?: string;
  /** Installs `globalThis.fetch` and restores the original descriptor on teardown. */
  fetch?: typeof globalThis.fetch;
  /** Also mirrors `fetch` onto `window.fetch` when `fetch` or `setFetch` is used. */
  mirrorWindowFetch?: boolean;
  /** Creates and appends a `<div />` host container to `document.body` (default: `false`). */
  createHost?: boolean;
  /** Whether `teardown()` / `restore()` closes the happy-dom window (default: `true`). */
  closeWindow?: boolean;
}

export interface DomHarness {
  readonly window: Window;
  readonly document: Document;
  readonly host: HTMLDivElement | null;
  /** Saves the original descriptor (once) and installs `value` on `globalThis[key]`. */
  setGlobal(key: string, value: unknown): void;
  /** Saves `globalThis.fetch` (once) and installs `fn` (and `window.fetch` when mirrored). */
  setFetch(fn: typeof globalThis.fetch, mirrorWindow?: boolean): void;
  /** Registers an externally-created React root so `teardown()` unmounts it before closing the window. */
  trackRoot(root: Root): Root;
  /** Dynamically imports `react-dom/client`, mounts `node`, and tracks the root for teardown. */
  mount(node: ReactNode, container?: HTMLElement): Promise<{ root: Root; container: HTMLElement }>;
  /** Unmounts tracked (and any passed) React roots inside `act()`. */
  unmount(extraRoots?: TeardownRoots): Promise<void>;
  /** Async cleanup: unmounts roots, closes happy-dom, and restores all saved global descriptors. */
  teardown(extraRoots?: TeardownRoots): Promise<void>;
  /** Sync cleanup: closes the window synchronously and restores all saved global descriptors. */
  restore(): void;
}

export interface DomHarnessWithHost extends DomHarness {
  readonly host: HTMLDivElement;
}

function normalizeRoots(extraRoots?: TeardownRoots): Root[] {
  if (!extraRoots) return [];
  if (Array.isArray(extraRoots)) {
    return extraRoots.filter((item): item is Root => Boolean(item));
  }
  return [extraRoots as Root];
}

/**
 * Installs an isolated happy-dom `Window` onto `globalThis` with exact `PropertyDescriptor`
 * save/restore so tests never leak non-writable properties or stale DOM state across cases.
 */
export function installDom(options: DomHarnessOptions & { createHost: true }): DomHarnessWithHost;
export function installDom(options?: DomHarnessOptions): DomHarness;
export function installDom(options: DomHarnessOptions = {}): DomHarness {
  const {
    url = "http://localhost/",
    windowOptions,
    coreGlobals = DEFAULT_CORE_GLOBALS,
    windowGlobals = [],
    omit = [],
    globals,
    saveGlobals = [],
    reactActEnvironment = true,
    lang,
    navigatorLanguage,
    fetch: initialFetch,
    mirrorWindowFetch = false,
    createHost = false,
    closeWindow = true,
  } = options;

  const omitted = new Set(omit);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const roots: Root[] = [];
  let closed = false;

  const saveOnce = (key: string): void => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
  };

  const setGlobal = (key: string, value: unknown): void => {
    saveOnce(key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  const win = new Window({ url, ...windowOptions });
  const winRecord = win as unknown as Record<string, unknown>;

  if (navigatorLanguage !== undefined) {
    Object.defineProperty(win.navigator, "language", {
      configurable: true,
      writable: true,
      value: navigatorLanguage,
    });
  }
  if (lang !== undefined) {
    win.localStorage.setItem("ocx-lang", lang);
  }

  for (const key of coreGlobals) {
    if (omitted.has(key)) continue;
    setGlobal(key, key === "window" ? win : winRecord[key]);
  }
  for (const key of windowGlobals) {
    if (omitted.has(key)) continue;
    const raw = key === "window" ? win : winRecord[key];
    setGlobal(key, BOUND_WINDOW_METHODS.has(key) && typeof raw === "function" ? raw.bind(win) : raw);
  }
  if (reactActEnvironment && !omitted.has("IS_REACT_ACT_ENVIRONMENT")) {
    setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  }
  for (const key of saveGlobals) {
    saveOnce(key);
  }
  if (globals) {
    for (const [key, value] of Object.entries(globals)) {
      setGlobal(key, value);
    }
  }

  const setFetch = (fn: typeof globalThis.fetch, mirror = mirrorWindowFetch): void => {
    setGlobal("fetch", fn);
    if (mirror) {
      Object.defineProperty(win, "fetch", {
        configurable: true,
        writable: true,
        value: fn,
      });
    }
  };

  if (initialFetch) {
    setFetch(initialFetch, mirrorWindowFetch);
  }

  const doc = win.document as unknown as Document;
  let host: HTMLDivElement | null = null;
  if (createHost) {
    host = doc.createElement("div");
    doc.body.append(host);
  }

  const trackRoot = (root: Root): Root => {
    roots.push(root);
    return root;
  };

  const mount = async (
    node: ReactNode,
    container?: HTMLElement,
  ): Promise<{ root: Root; container: HTMLElement }> => {
    const { createRoot } = await import("react-dom/client");
    const target = container ?? host ?? (() => {
      const el = doc.createElement("div");
      doc.body.append(el);
      return el;
    })();
    const root = trackRoot(createRoot(target));
    await act(async () => {
      root.render(node);
    });
    return { root, container: target };
  };

  const unmount = async (extraRoots?: TeardownRoots): Promise<void> => {
    const toUnmount = [...normalizeRoots(extraRoots), ...roots.splice(0).reverse()];
    const seen = new Set<Root>();
    let firstError: unknown;
    for (const root of toUnmount) {
      if (seen.has(root)) continue;
      seen.add(root);
      try {
        await act(async () => {
          root.unmount();
        });
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  };

  const restoreGlobals = (): void => {
    for (const [key, descriptor] of [...saved.entries()].reverse()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };

  const teardown = async (extraRoots?: TeardownRoots): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await unmount(extraRoots);
    } finally {
      try {
        if (closeWindow) {
          if (win.happyDOM?.close) {
            await win.happyDOM.close();
          } else {
            win.close();
          }
        }
      } finally {
        restoreGlobals();
      }
    }
  };

  const restore = (): void => {
    if (closed) return;
    closed = true;
    try {
      if (closeWindow) {
        win.close();
      }
    } finally {
      restoreGlobals();
    }
  };

  return {
    window: win,
    document: doc,
    host,
    setGlobal,
    setFetch,
    trackRoot,
    mount,
    unmount,
    teardown,
    restore,
  };
}

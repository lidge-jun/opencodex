import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Suspense } from "react";
import type { Root } from "react-dom/client";
import { createBootScreen } from "../src/boot-screen";
import ErrorBoundary from "../src/components/ErrorBoundary";
import { ChunkLoadError, installChunkRecovery, isDashboardPartMissing, loadChunk, resetChunkRecoveryForTests, subscribeDashboardParts } from "../src/lib/chunk-recovery";
import { retryableLazy } from "../src/lib/retryable-lazy";
import { readServerRuntime } from "../src/server-build";
import { hasUnsavedInput, installUnsavedInputTracking, resetUnsavedInputForTests } from "../src/unsaved-input";
import { answerVersionCheck, N, N_PLUS_1, SHA_A, SHA_B, type FakeBuild } from "./helpers/runtime-server";

const names = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
const MISSING = () => new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/Models-old.js");
let previous: Map<string, PropertyDescriptor | undefined>;
let root: Root | null = null;
let consoleError: typeof console.error;
let tabs: Window[] = [];
let server: FakeBuild | null;
let reloads: number;

/** Another tab, or this tab after a reload: a new document that may keep its sessionStorage. */
function openTab(storage: Record<string, string> = {}): Window {
  const win = new Window({ url: "http://localhost/#models" });
  tabs.push(win);
  for (const [key, value] of Object.entries(storage)) win.sessionStorage.setItem(key, value);
  for (const name of ["document", "window", "navigator", "localStorage", "sessionStorage"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? win : win[name] });
  }
  resetChunkRecoveryForTests();
  resetUnsavedInputForTests();
  installUnsavedInputTracking();
  installChunkRecovery({ reload: () => { reloads += 1; }, reloadGraceMs: 1 });
  return win;
}
const storageOf = (win: Window): Record<string, string> => Object.fromEntries(
  Array.from({ length: win.sessionStorage.length }, (_, index) => win.sessionStorage.key(index)!).map(key => [key, win.sessionStorage.getItem(key)!]),
);
const PART = { part: "locale:de" };
async function failure(kind: "page" | { part: string } = "page", error: Error = MISSING()): Promise<unknown> {
  return loadChunk(() => Promise.reject(error), kind).then(() => "loaded", (reason: unknown) => reason);
}
const reason = async () => (await failure() as ChunkLoadError).reason;

beforeEach(() => {
  previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  server = { version: N, buildSha: SHA_A };
  reloads = 0;
  consoleError = console.error;
  console.error = () => {};
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL) => {
    if (!server) throw new TypeError("Failed to fetch");
    return answerVersionCheck(server, new URL(String(input), "http://localhost").pathname) ?? Response.json({}, { status: 404 });
  }) as typeof fetch });
  openTab();
});

afterEach(async () => {
  if (root) { const current = root; await act(async () => current.unmount()); root = null; }
  console.error = consoleError;
  resetChunkRecoveryForTests();
  resetUnsavedInputForTests();
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  for (const tab of tabs) tab.close();
  tabs = [];
});

describe("a missing file reloads the page at most once per server build", () => {
  test("no loop: every later failure on the same build is left to the user", async () => {
    await failure();
    expect(reloads).toBe(1);
    let storage = storageOf(tabs.at(-1)!);
    for (let load = 0; load < 5; load++) {
      const tab = openTab(storage);
      expect(await reason()).toBe("already-refreshed");
      storage = storageOf(tab);
    }
    expect(reloads).toBe(1);
  });

  test("a later build gets its own single reload, and going back to the first gets none", async () => {
    await failure();
    server = { version: N_PLUS_1, buildSha: SHA_B };
    openTab(storageOf(tabs.at(-1)!));
    await failure();
    expect(reloads).toBe(2);
    server = { version: N, buildSha: SHA_A };
    openTab(storageOf(tabs.at(-1)!));
    expect(await reason()).toBe("already-refreshed");
    expect(reloads).toBe(2);
  });

  test("several files missing at once ask the server once and reload once", async () => {
    await Promise.all([failure(), failure(), failure(PART)]);
    expect(reloads).toBe(1);
  });

  test("two open tabs reload once each, and a duplicated tab does not reload again", async () => {
    const first = tabs.at(-1)!;
    await failure();
    openTab();
    await failure();
    expect(reloads).toBe(2);
    openTab(storageOf(first));
    expect(await reason()).toBe("already-refreshed");
    expect(reloads).toBe(2);
  });

  test("without a known build or working storage there is no reload", async () => {
    server = null;
    expect(await reason()).toBe("server-unknown");
    server = { version: N };
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
    expect(await reason()).toBe("no-storage");
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => { throw new Error("denied"); } } });
    expect(await reason()).toBe("no-storage");
    expect(reloads).toBe(0);
  });

  test("an error thrown by the module's own code is not a missing file", async () => {
    const bug = new Error("Cannot read properties of undefined");
    expect(await failure("page", bug)).toBe(bug);
    expect(reloads).toBe(0);
  });

  test("a missing part that is not a page is reported to the shell", async () => {
    expect(isDashboardPartMissing()).toBe(false);
    expect(await failure(PART)).toBeInstanceOf(ChunkLoadError);
    expect(isDashboardPartMissing()).toBe(true);
  });
});

describe("unsaved input", () => {
  function page(html: string): Document {
    document.body.innerHTML = '<aside id="app-sidebar"><nav><button id="nav">Models</button></nav></aside><main class="main"><div class="main-inner">' + html + "</div></main>";
    return document;
  }
  const fire = (selector: string, type: string) => {
    const Ctor = (window as unknown as { Event: typeof Event }).Event;
    document.querySelector(selector)!.dispatchEvent(new Ctor(type, { bubbles: true }));
  };

  test("typing prevents the automatic reload, and the page leaving ends that", async () => {
    page('<section><input id="name" class="input"></section>');
    fire("#name", "input");
    expect(await reason()).toBe("unsaved-input");
    expect(reloads).toBe(0);
    expect(storageOf(tabs.at(-1)!)).toEqual({});
    document.querySelector(".main-inner > section")!.remove();
    await failure();
    expect(reloads).toBe(1);
  });

  test("input that starts while the server is being asked still counts", async () => {
    page('<section><textarea id="prompt"></textarea></section>');
    const pending = reason();
    fire("#prompt", "input");
    expect(await pending).toBe("unsaved-input");
    expect(reloads).toBe(0);
  });

  for (const [name, html, selector, event] of [
    ["a switch", '<section><button id="c" role="switch"></button></section>', "#c", "click"],
    ["a search field", '<section><input id="c" type="search"></section>', "#c", "input"],
    ["an editor", '<section><div id="c" contenteditable="true"></div></section>', "#c", "input"],
    ["a file", '<section><input id="c" type="file"></section>', "#c", "change"],
    ["a row that was dragged", '<section><div id="c" draggable="true"></div></section>', "#c", "drop"],
    ["a button that may add a row to a draft", '<section><button id="c">Add</button></section>', "#c", "click"],
  ] as const) {
    test(name + " counts", () => {
      page(html);
      fire(selector, event);
      expect(hasUnsavedInput()).toBe(true);
    });
  }

  test("a dialog outside the page counts for as long as it is open", () => {
    page("<section></section>");
    document.body.insertAdjacentHTML("beforeend", '<dialog><form><input id="value"></form></dialog>');
    fire("#value", "input");
    document.querySelector(".main-inner > section")!.remove();
    expect(hasUnsavedInput()).toBe(true);
    document.querySelector("dialog")!.remove();
    expect(hasUnsavedInput()).toBe(false);
  });

  test("text typed into the sidebar's menu search counts until the search is closed", () => {
    page("<section></section>");
    document.querySelector("#app-sidebar nav")!.insertAdjacentHTML("beforeend",
      '<div role="dialog"><input id="menu" type="search" role="combobox"><button id="close">x</button></div>');
    fire("#close", "click");
    expect(hasUnsavedInput()).toBe(false);
    fire("#menu", "input");
    document.querySelector(".main-inner > section")!.remove();
    expect(hasUnsavedInput()).toBe(true);
    document.querySelector("#menu")!.remove();
    expect(hasUnsavedInput()).toBe(false);
  });

  test("navigation, tabs and links do not", () => {
    page('<section><a id="link" href="#x">x</a><button id="tab" role="tab">x</button><div data-draft-neutral><button id="update">x</button></div></section>');
    for (const id of ["nav", "link", "tab", "update"]) fire("#" + id, "click");
    expect(hasUnsavedInput()).toBe(false);
  });
});

describe("a missing part stops being reported when it loads", () => {
  test("only the part that loaded is cleared, and the shell is told each time the answer can change", async () => {
    let notices = 0;
    const stop = subscribeDashboardParts(() => { notices += 1; });
    await failure({ part: "locale:de" });
    await failure({ part: "locale:de" });
    await failure({ part: "segment-thumb-features" });
    expect([isDashboardPartMissing(), notices]).toEqual([true, 2]);
    await loadChunk(async () => "ok", { part: "locale:de" });
    expect(isDashboardPartMissing()).toBe(true);
    await loadChunk(async () => "ok", { part: "segment-thumb-features" });
    expect([isDashboardPartMissing(), notices]).toEqual([false, 4]);
    stop();
  });

  test("a failure still waiting for its decision does not bring back a part that loaded meanwhile", async () => {
    const waiting = failure(PART);
    await loadChunk(async () => "ok", PART);
    await waiting;
    expect(isDashboardPartMissing()).toBe(false);
  });
});

describe("what the user sees when the page is not reloaded", () => {
  async function render(node: React.ReactNode): Promise<HTMLElement> {
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(node);
      await Bun.sleep(20);
    });
    return host;
  }
  const boundary = (child: React.ReactNode) => (
    <ErrorBoundary pageName="Models" title="Page failed to load" message="m" detailsLabel="Error" reloadLabel="Reload">
      <Suspense fallback={null}>{child}</Suspense>
    </ErrorBoundary>
  );

  test("a page explains itself, offers the refresh, and can be tried again in place", async () => {
    sessionStorage.setItem("ocx.chunk-refresh:" + N + "+" + SHA_A, "1");
    let attempts = 0;
    const Page = retryableLazy(async () => {
      attempts += 1;
      if (attempts === 1) throw MISSING();
      return { default: () => <p>Models are here</p> };
    });
    const host = await render(boundary(<Page />));
    const notice = host.querySelector('[role="alert"]')!;
    expect(notice.textContent).toContain("Models: files could not be loaded");
    expect(notice.textContent).toContain("already refreshed once for this version");
    expect(notice.querySelector("a")!.getAttribute("href")).toBe("https://opencodex.me/troubleshooting/update-failed/");
    expect([...notice.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Refresh page", "Try again"]);
    expect(reloads).toBe(0);
    await act(async () => { notice.querySelectorAll("button")[1]!.click(); await Bun.sleep(5); });
    expect(host.textContent).toContain("Models are here");
  });

  test("the first screen itself recovers once and then explains", async () => {
    const boot = () => createBootScreen(() => Promise.reject(MISSING()));
    const First = boot();
    await render(<Suspense fallback={null}><First /></Suspense>);
    expect(reloads).toBe(1);
    await act(async () => root!.unmount());
    openTab(storageOf(tabs.at(-1)!));
    const Second = boot();
    const host = await render(<Suspense fallback={null}><Second /></Suspense>);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Restart opencodex");
    expect(reloads).toBe(1);
  });
});

test("another program on the port is not mistaken for opencodex", async () => {
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: (async (input: RequestInfo | URL) =>
    String(input).endsWith("/healthz") ? Response.json({ status: "ok", version: "1.0.0" }) : Response.json({}, { status: 401 })) as typeof fetch });
  expect(await readServerRuntime("", "management", new AbortController().signal))
    .toEqual({ version: null, buildSha: null, contract: "denied", deniedStatus: 401 });
  expect(await readServerRuntime("", "health", new AbortController().signal)).toBeNull();
});

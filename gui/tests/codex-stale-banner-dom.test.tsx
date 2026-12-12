import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { CodexStaleBanner } from "../src/components/codex-stale-banner";
import { useCodexRestart } from "../src/use-codex-restart";
import type { CodexRestartResponse } from "../src/codex-restart";
import type { NoticeTone } from "../src/ui";
import { acceptActionDialog, actionDialogOpen, dismissActionDialog } from "./helpers/action-dialog";

/**
 * Real DOM behavior for the staleness surface.
 *
 * The predecessor of this file asserted implementation strings, and it passed
 * while a restart from the page-head button left the banner on screen — the
 * refresh only ran from the banner's own click handler. Source-text assertions
 * cannot see that, so these render the components and drive them.
 *
 * It also stubbed `confirm()` to true and `alert()` to a no-op, which is how the
 * desktop defect stayed invisible: inside the app neither draws, so both controls
 * were dead there while this file was green. Every platform dialog is now a trap —
 * reaching one fails the test — and consent is answered through the real in-page
 * dialog instead.
 */

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT",
  "confirm", "alert", "prompt"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let originalFetch: typeof globalThis.fetch;
/** Outcome messages the controller published, in order. */
let reports: Array<{ message: string; tone: NoticeTone }>;
/** Platform dialogs reached, which must stay empty. */
let touched: string[];

/** The document the components render into, which is where the dialog is mounted. */
const dialogDocument = () => win.document as unknown as Document;

/** Opens the consent dialog by clicking, then answers it. */
async function clickAndAnswer(button: HTMLButtonElement, answer: "accept" | "dismiss"): Promise<void> {
  await act(async () => { button.click(); });
  expect(actionDialogOpen(dialogDocument())).toBe(true);
  await act(async () => {
    if (answer === "accept") acceptActionDialog(dialogDocument());
    else dismissActionDialog(dialogDocument());
    await Promise.resolve();
  });
}

function restartBody(overrides: Partial<CodexRestartResponse> = {}): CodexRestartResponse {
  return {
    success: true,
    stateBefore: "stale",
    synced: true,
    requested: [4242],
    stopped: [4242],
    surviving: [],
    failed: [],
    code: "stopped",
    ...overrides,
  };
}

beforeEach(() => {
  previous = Object.fromEntries(globals.map(k => [k, Reflect.get(globalThis, k)])) as typeof previous;
  originalFetch = globalThis.fetch;
  reports = [];
  touched = [];
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    HTMLElement: { configurable: true, value: win.HTMLElement },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const name of ["confirm", "alert", "prompt"] as const) {
    const trap = () => { touched.push(name); throw new Error(`${name}() must not be reached`); };
    Object.defineProperty(globalThis, name, { configurable: true, value: trap });
    Object.defineProperty(win, name, { configurable: true, value: trap });
  }

  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: originalFetch });
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  }
  expect(touched).toEqual([]);
});

/** Mirrors how Models.tsx wires the controller, banner, and head action. */
function Harness(props: {
  initialState: "fresh" | "stale" | "not_running" | "unknown" | null;
  onReload: () => void;
}) {
  const controller = useCodexRestart("", {
    onSettled: () => props.onReload(),
    // Models routes this to the shell, which outlives the page; the test just records it.
    report: (message, tone) => { reports.push({ message, tone }); },
  });
  return (
    <div>
      <button type="button" data-testid="head" onClick={() => { void controller.restart(); }}
        disabled={controller.restarting} aria-label="head restart">
        head
      </button>
      <CodexStaleBanner state={props.initialState} controller={controller} />
    </div>
  );
}

function render(node: React.ReactNode) {
  root = createRoot(host);
  act(() => root!.render(<LanguageProvider>{node}</LanguageProvider>));
}

test("the banner renders only for stale", () => {
  for (const state of ["fresh", "not_running", "unknown", null] as const) {
    render(<Harness initialState={state} onReload={() => {}} />);
    expect(host.querySelector(".codex-stale-banner")).toBeNull();
    act(() => root!.unmount());
    root = null;
  }

  render(<Harness initialState="stale" onReload={() => {}} />);
  expect(host.querySelector(".codex-stale-banner")).not.toBeNull();
});

test("a restart from the PAGE-HEAD button refreshes staleness", async () => {
  // The regression this file exists for: the head button called restart() and
  // nothing re-read the state, so the banner stayed on screen after a success.
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify(restartBody()), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });

  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await clickAndAnswer(head, "accept");

  expect(reloads).toBe(1);
});

test.each([
  ["SSH could not be verified", { sshAppServer: "unverified" }],
  ["the SSH server survived a partial stop", {
    success: false,
    code: "partially_stopped",
    requested: [4243],
    stopped: [4243],
    surviving: [4242],
    sshAppServer: "busy",
    sshAppServerPid: 4242,
  }],
] satisfies [string, Partial<CodexRestartResponse>][])("refreshes staleness after local stops when %s", async (_scenario, outcome) => {
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify(restartBody(outcome)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  await clickAndAnswer(host.querySelector('[data-testid="head"]') as HTMLButtonElement, "accept");
  expect(reloads).toBe(1);
  expect(reports[0]?.tone).toBe("warn");
});

test("a restart from the BANNER button refreshes staleness through the same path", async () => {
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify(restartBody()), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });

  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  const button = host.querySelector(".codex-stale-banner button") as HTMLButtonElement;
  await clickAndAnswer(button, "accept");

  expect(reloads).toBe(1);
});

test("nothing_running also counts as settled", async () => {
  // The race where the target exits on its own between classification and
  // signalling. Refreshing on "stopped" alone would leave the banner up.
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify(restartBody({
      code: "nothing_running",
      requested: [],
      stopped: [],
    })), { status: 200, headers: { "content-type": "application/json" } }),
  });

  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await clickAndAnswer(head, "accept");

  expect(reloads).toBe(1);
});

test("an unresolved outcome does not clear the banner", async () => {
  // partially_stopped means a target is still holding the old catalog, so the
  // banner must stay and the state must not be re-read as if it were settled.
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify(restartBody({
      success: false,
      code: "partially_stopped",
      stopped: [],
      surviving: [4242],
    })), { status: 200, headers: { "content-type": "application/json" } }),
  });

  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await clickAndAnswer(head, "accept");

  expect(reloads).toBe(0);
  expect(host.querySelector(".codex-stale-banner")).not.toBeNull();
});

test("a dismissed consent dialog sends no request and does not refresh", async () => {
  let fetches = 0;
  let reloads = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      fetches += 1;
      return new Response("{}", { status: 200 });
    },
  });

  render(<Harness initialState="stale" onReload={() => { reloads += 1; }} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await clickAndAnswer(head, "dismiss");

  expect(fetches).toBe(0);
  expect(reloads).toBe(0);
  expect(reports).toEqual([]);
});

test("both controls disable while one restart is pending", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      await gate;
      return new Response(JSON.stringify(restartBody()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  render(<Harness initialState="stale" onReload={() => {}} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  const bannerButton = host.querySelector(".codex-stale-banner button") as HTMLButtonElement;

  await act(async () => { head.click(); });
  await act(async () => { acceptActionDialog(dialogDocument()); await Promise.resolve(); });
  // One controller drives both, so the banner's button is disabled too — the two
  // controls on this page can never disagree about whether a restart is running.
  expect(head.disabled).toBe(true);
  expect(bannerButton.disabled).toBe(true);

  await act(async () => { release!(); await gate; });
});

test("unmounting during a pending restart does not throw", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      await gate;
      return new Response(JSON.stringify(restartBody()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  render(<Harness initialState="stale" onReload={() => {}} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await act(async () => { head.click(); });
  await act(async () => { acceptActionDialog(dialogDocument()); await Promise.resolve(); });

  act(() => root!.unmount());
  root = null;
  // The request outlives the page; settling it must not touch unmounted state.
  await act(async () => { release!(); await gate; });
});

test("a timeout is localized, not left as the transport's English default", async () => {
  // The hook once dropped formatTimeout when it was rewritten, which silently
  // reverted this string to the helper's hardcoded English.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => { throw new DOMException("timed out", "TimeoutError"); },
  });

  render(<Harness initialState="stale" onReload={() => {}} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await clickAndAnswer(head, "accept");

  // The English catalog entry, not the transport fallback sentence.
  expect(reports).toHaveLength(1);
  expect(reports[0].message).toContain("It may still be stopping app-servers");
  expect(reports[0].tone).toBe("err");
});

test("unmounting while the consent is open withdraws it and sends nothing", async () => {
  /*
   * The consent is asynchronous now, so the surface can disappear while the question is on
   * screen. Answering it afterwards would send a stop against the closure's captured base —
   * a target the user is no longer looking at.
   */
  let fetches = 0;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => { fetches += 1; return new Response("{}", { status: 200 }); },
  });

  render(<Harness initialState="stale" onReload={() => {}} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await act(async () => { head.click(); });
  expect(actionDialogOpen(dialogDocument())).toBe(true);

  act(() => root!.unmount());
  root = null;
  await act(async () => { await Promise.resolve(); });

  expect(actionDialogOpen(dialogDocument())).toBe(false);
  expect(fetches).toBe(0);
  expect(reports).toEqual([]);
});

test("a settled restart does not call back after unmount", async () => {
  // The callback usually starts a refresh fetch; firing it from a page the user
  // already left is work nobody reads.
  let settled = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => {
      await gate;
      return new Response(JSON.stringify(restartBody()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  render(<Harness initialState="stale" onReload={() => { settled += 1; }} />);
  const head = host.querySelector('[data-testid="head"]') as HTMLButtonElement;
  await act(async () => { head.click(); });
  await act(async () => { acceptActionDialog(dialogDocument()); await Promise.resolve(); });

  act(() => root!.unmount());
  root = null;
  await act(async () => { release!(); await gate; });

  expect(settled).toBe(0);
});

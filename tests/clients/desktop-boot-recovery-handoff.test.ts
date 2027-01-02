import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "../../gui/node_modules/happy-dom";
import { repoPath } from "../helpers/repo-root";

const DESKTOP_INDEX_HTML = readFileSync(repoPath("desktop/ui/index.html"), "utf8");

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

interface DesktopProgress {
  phase: string;
  label: string;
  detail?: string | null;
  completed?: string[];
  failedPhase?: string | null;
  dashboard?: string | null;
  diagnostic?: string | null;
  canRetry?: boolean;
  consent?: {
    endpoint?: string;
    port: number;
    home: string;
    owner: string;
    versionNote?: string | null;
  } | null;
}

interface DesktopBootHarness {
  window: Window;
  clock: FakeClock;
  emitPhase: (progress: DesktopProgress) => void;
  navigations: () => string[];
  cleanup: () => void;
}

function extractBodyAndScript(html: string): { body: string; script: string } {
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!bodyMatch || !scriptMatch) throw new Error("desktop/ui/index.html missing body or inline script");
  return {
    body: bodyMatch[1]!.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ""),
    script: scriptMatch[1]!,
  };
}

async function mountDesktopBootstrap(options: {
  snapshot?: DesktopProgress;
  slowMs?: number;
  hostHidden?: boolean;
} = {}): Promise<DesktopBootHarness> {
  const win = new Window({ url: "http://tauri.localhost/index.html" });
  const clock = createFakeClock();
  if (options.hostHidden) {
    (win as unknown as { __OPENCODEX_HOST_VISIBLE__?: boolean }).__OPENCODEX_HOST_VISIBLE__ = false;
  }
  const navigationCalls: string[] = [];
  win.location.assign = ((url: string) => { navigationCalls.push("assign:" + url); }) as typeof win.location.assign;
  win.location.replace = ((url: string) => { navigationCalls.push("replace:" + url); }) as typeof win.location.replace;

  let phaseListener: ((event: { payload: DesktopProgress }) => void) | null = null;
  const phases = [
    { id: "step-a", label: "Step A", terminal: false },
    { id: "step-b", label: "Step B", terminal: false },
    { id: "ready", label: "Ready", terminal: true },
    { id: "failed", label: "Failed", terminal: true },
  ];
  const initialSnapshot: DesktopProgress = options.snapshot ?? {
    phase: "step-a",
    label: "Starting OpenCodex…",
    detail: "http://127.0.0.1:10100 with a configuration home of /tmp/home",
    completed: [],
    canRetry: false,
  };

  (win as unknown as { __OCX_DESKTOP_SLOW_MS__?: number }).__OCX_DESKTOP_SLOW_MS__ = options.slowMs ?? 8000;
  (win as unknown as { __TAURI__?: unknown }).__TAURI__ = {
    core: {
      invoke: async (command: string) => {
        if (command === "startup_phases") return phases;
        if (command === "startup_snapshot") return initialSnapshot;
        if (command === "retry_startup") return null;
        return null;
      },
    },
    event: {
      listen: async (name: string, callback: (event: { payload: DesktopProgress }) => void) => {
        if (name === "startup-phase") phaseListener = callback;
        return () => {};
      },
    },
  };

  const { body, script } = extractBodyAndScript(DESKTOP_INDEX_HTML);
  win.document.body.innerHTML = body;
  const fn = new Function("window", "document", "navigator", "setTimeout", "clearTimeout", script);
  fn(win, win.document, win.navigator, clock.schedule, clock.cancel);
  await flushMicrotasks();

  return {
    window: win,
    clock,
    emitPhase: (progress) => { phaseListener?.({ payload: progress }); },
    navigations: () => [...navigationCalls],
    cleanup: () => { win.close(); },
  };
}

describe("desktop/ui/index.html /recovery handoff (P12-12)", () => {
  const active: DesktopBootHarness[] = [];
  const track = (harness: DesktopBootHarness) => {
    active.push(harness);
    return harness;
  };

  afterEach(() => {
    for (const harness of active.splice(0)) harness.cleanup();
  });

  test("failure with a resolved loopback endpoint exposes a direct /recovery link opening in default browser", async () => {
    const harness = track(await mountDesktopBootstrap());
    harness.emitPhase({
      phase: "failed",
      label: "OpenCodex could not start its runtime",
      detail: "the runtime did not report healthy",
      failedPhase: "step-b",
      completed: ["step-a"],
      canRetry: true,
      diagnostic: "OpenCodex desktop 2.100.0\nendpoint: http://127.0.0.1:10420\nreason: exited 1",
    });

    const failure = harness.window.document.querySelector("#failure") as HTMLElement;
    expect(failure.hidden).toBe(false);
    const link = harness.window.document.querySelector("#openRecovery") as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.hidden).toBe(false);
    expect(link!.getAttribute("href")).toBe("http://127.0.0.1:10420/recovery");
    expect(link!.getAttribute("target")).toBe("_blank");
    expect(link!.getAttribute("rel")).toContain("noreferrer");
    expect(harness.navigations()).toEqual([]);
  });

  test("failure without a resolved loopback endpoint hides dead link and shows CLI recovery hint", async () => {
    const harness = track(await mountDesktopBootstrap({
      snapshot: {
        phase: "failed",
        label: "OpenCodex could not start its runtime",
        detail: "resolution failed",
        failedPhase: "step-a",
        completed: [],
        canRetry: true,
        diagnostic: "OpenCodex desktop 2.100.0\nendpoint: not resolved\nreason: missing binary",
      },
    }));

    const link = harness.window.document.querySelector("#openRecovery") as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.hidden).toBe(true);
    const hint = harness.window.document.querySelector("#recoveryHint") as HTMLElement | null;
    expect(hint).not.toBeNull();
    expect(hint!.hidden).toBe(false);
    expect(hint!.textContent).toContain("ocx doctor");
  });

  test("slow startup displays a non-intrusive /recovery link without auto-redirecting, and hides on ready", async () => {
    const harness = track(await mountDesktopBootstrap({ slowMs: 8000 }));
    await harness.clock.advance(7999);
    const slow = harness.window.document.querySelector("#slowRecovery") as HTMLElement | null;
    expect(slow).not.toBeNull();
    expect(slow!.hidden).toBe(true);

    await harness.clock.advance(1);
    expect(harness.navigations()).toEqual([]);
    expect(slow!.hidden).toBe(false);
    const slowLink = harness.window.document.querySelector("#slowRecoveryLink") as HTMLAnchorElement | null;
    expect(slowLink?.getAttribute("href")).toBe("http://127.0.0.1:10100/recovery");
    expect(slowLink?.getAttribute("target")).toBe("_blank");

    harness.emitPhase({
      phase: "ready",
      label: "Ready",
      completed: ["step-a", "step-b"],
      dashboard: "http://127.0.0.1:10100/#/usage",
    });
    expect(slow!.hidden).toBe(true);
  });

  test("rejects non-loopback URLs and ignores unrelated loopback URLs in runtime output when endpoint is unresolved", async () => {
    const harness = track(await mountDesktopBootstrap({
      snapshot: {
        phase: "failed",
        label: "OpenCodex could not start its runtime",
        detail: "upstream http://127.0.0.1:11434 or https://evil.example:10100 failed",
        failedPhase: "step-a",
        completed: [],
        canRetry: true,
        diagnostic: "OpenCodex desktop 2.100.0\nendpoint: not resolved\nruntime output:\n  ollama listening on http://127.0.0.1:11434",
      },
    }));

    const link = harness.window.document.querySelector("#openRecovery") as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.hidden).toBe(true);
  });

  test("prefers explicit diagnostic endpoint line over unrelated loopback URLs in runtime output", async () => {
    const harness = track(await mountDesktopBootstrap({
      snapshot: {
        phase: "failed",
        label: "OpenCodex could not start its runtime",
        detail: "failed to reach http://127.0.0.1:11434",
        failedPhase: "step-b",
        completed: ["step-a"],
        canRetry: true,
        diagnostic: "OpenCodex desktop 2.100.0\nendpoint: http://127.0.0.1:10420\nruntime output:\n  connected to http://127.0.0.1:11434",
      },
    }));

    const link = harness.window.document.querySelector("#openRecovery") as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.hidden).toBe(false);
    expect(link!.getAttribute("href")).toBe("http://127.0.0.1:10420/recovery");
  });

  test("pauses slow-startup recovery notice while host window is hidden", async () => {
    const harness = track(await mountDesktopBootstrap({ slowMs: 8000, hostHidden: true }));
    await harness.clock.advance(20000);
    const slow = harness.window.document.querySelector("#slowRecovery") as HTMLElement;
    expect(slow.hidden).toBe(true);
    expect(harness.navigations()).toEqual([]);

    const CustomEventCtor = (harness.window as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent;
    harness.window.dispatchEvent(new CustomEventCtor("opencodex:host-visibility", { detail: true }));
    await harness.clock.advance(8000);
    expect(slow.hidden).toBe(false);
    expect(harness.window.document.querySelector("#slowRecoveryLink")?.getAttribute("href")).toBe("http://127.0.0.1:10100/recovery");
  });
});

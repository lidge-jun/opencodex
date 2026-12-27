import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act, useLayoutEffect } from "react";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { useDashboardData } from "../src/pages/use-dashboard-data";
import { DashboardCodexSection } from "../src/pages/dashboard-overview-sections";

// Resolve the same classic-over-shared imports as the production classic bundle.
const classicRoot = join(import.meta.dir, "../classic/src");
const sharedRoot = join(import.meta.dir, "../src");
Bun.plugin({
  name: "classic-replay-setting-overlay",
  setup(build) {
    build.onLoad({ filter: /gui[\\/]classic[\\/]src[\\/].*\.tsx$/ }, ({ path }) => {
      const contents = readFileSync(path, "utf8").replace(/(from\s+["'])(\.[^"']+)(["'])/g, (_match, prefix: string, specifier: string, quote: string) => {
        const shared = join(sharedRoot, path.slice(classicRoot.length + 1), "..", specifier);
        for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = shared + suffix;
          const classic = join(classicRoot, candidate.slice(sharedRoot.length + 1));
          if (existsSync(classic)) return prefix + classic.replaceAll("\\", "/") + quote;
          if (existsSync(candidate)) return prefix + candidate.replaceAll("\\", "/") + quote;
        }
        throw new Error("Cannot resolve classic fixture import");
      });
      return { contents, loader: "tsx" };
    });
  },
});
const { DashboardSidecarPanels } = await import("../classic/src/pages/dashboard-overview-sections");

const GLOBAL_KEYS = ["window", "document", "navigator", "sessionStorage", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
type Dashboard = ReturnType<typeof useDashboardData>;
type SettingsPatch = { replayRefusalRetryable: boolean };

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("dashboard settings did not settle");
    await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
  }
}

async function withDashboard(
  onPut: (patch: SettingsPatch) => Promise<Response>,
  run: (view: { data: () => Dashboard; control: () => HTMLButtonElement; puts: SettingsPatch[]; posts: string[] }) => Promise<void>,
  getSettings: () => Response | Promise<Response> = () => Response.json({ codexAutoStart: true, replayRefusalRetryable: false }),
  surface: "current" | "classic" = "current",
) {
  const previous = new Map(GLOBAL_KEYS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const win = new Window({ url: "http://localhost/" });
  const puts: SettingsPatch[] = [];
  const posts: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === "POST") posts.push(path);
    if (path.endsWith("/api/settings")) {
      if (init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as SettingsPatch;
        puts.push(patch);
        return onPut(patch);
      }
      return getSettings();
    }
    if (path.endsWith("/api/system/health")) return Response.json({ status: "ok", version: "fixture", uptime: 1 });
    if (path.endsWith("/api/providers") || path.endsWith("/api/models")) return Response.json([]);
    if (path.endsWith("/api/v2")) return Response.json({ multiAgentMode: "default" });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  for (const [key, value] of Object.entries({
    window: win, document: win.document, navigator: win.navigator,
    sessionStorage: win.sessionStorage, localStorage: win.localStorage,
    fetch: fetchImpl, IS_REACT_ACT_ENVIRONMENT: true,
  })) Object.defineProperty(globalThis, key, { configurable: true, value });
  clearClientResourceStoresForTests();
  const { createRoot } = await import("react-dom/client");
  const host = win.document.createElement("div");
  win.document.body.append(host);
  const root = createRoot(host);
  let data: Dashboard;
  function Probe() {
    const current = useDashboardData("/settings-fixture");
    useLayoutEffect(() => { data = current; });
    return surface === "classic" ? <DashboardSidecarPanels d={current} /> : <DashboardCodexSection d={current} />;
  }
  try {
    await act(async () => root.render(<LanguageProvider><Probe /></LanguageProvider>));
    await waitFor(() => data?.settings !== null);
    await run({
      data: () => data,
      control: () => {
        const button = host.querySelector<HTMLButtonElement>('[aria-label="Retry ambiguous connection failures"]');
        if (!button) throw new Error("retry setting control is missing");
        return button;
      },
      puts, posts,
    });
  } finally {
    await act(async () => root.unmount());
    clearClientResourceStoresForTests();
    win.close();
    for (const key of GLOBAL_KEYS) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test.each(["current", "classic"] as const)("the %s dashboard saves only the retry flag, holds the control while pending, and toggles it back without sync", async surface => {
  // The classic edition is frozen, so its Switch still reports a pressed button.
  const state = surface === "classic" ? "aria-pressed" : "aria-checked";
  let release: (() => void) | undefined;
  let first = true;
  await withDashboard(async patch => {
    if (first) {
      first = false;
      await new Promise<void>(resolve => { release = resolve; });
    }
    return Response.json({ codexAutoStart: true, ...patch });
  }, async view => {
    expect(view.control().getAttribute(state)).toBe("false");
    await act(async () => { view.control().click(); });
    expect(view.puts).toEqual([{ replayRefusalRetryable: true }]);
    expect(view.control().disabled).toBe(true);
    await act(async () => { release!(); });
    await waitFor(() => !view.data().settingsSaving);
    expect(view.control().getAttribute(state)).toBe("true");
    await act(async () => { view.control().click(); });
    await waitFor(() => !view.data().settingsSaving);
    expect(view.control().getAttribute(state)).toBe("false");
    expect(view.puts).toEqual([{ replayRefusalRetryable: true }, { replayRefusalRetryable: false }]);
    expect(view.posts).toEqual([]);
  }, undefined, surface);
});

test("a failed retry-setting save restores the visible committed value", async () => {
  await withDashboard(async () => Response.json({ error: "fixture write failed" }, { status: 503 }), async view => {
    await act(async () => { view.control().click(); });
    await waitFor(() => !view.data().settingsSaving);
    expect(view.control().getAttribute("aria-checked")).toBe("false");
    expect(view.control().disabled).toBe(false);
    expect(view.data().error).toBe(true);
    expect(view.puts).toEqual([{ replayRefusalRetryable: true }]);
    expect(view.posts).toEqual([]);
  });
});

test("a failed retry-setting save reconciles the published value and keeps the error visible", async () => {
  let published = false;
  await withDashboard(async patch => {
    published = patch.replayRefusalRetryable;
    return Response.json({ error: "fixture bookkeeping failed after publish" }, { status: 503 });
  }, async view => {
    await act(async () => { view.control().click(); });
    await waitFor(() => !view.data().settingsSaving);
    expect(view.control().getAttribute("aria-checked")).toBe("true");
    expect(view.control().disabled).toBe(false);
    expect(view.data().error).toBe(true);
    expect(view.puts).toEqual([{ replayRefusalRetryable: true }]);
    expect(view.posts).toEqual([]);
  }, () => Response.json({ codexAutoStart: true, replayRefusalRetryable: published }));
});

/**
 * OpenAI (Codex login) quota reads as what is left (#10204): 0% used is "100% left" on a full bar,
 * 90% used is "10% left" on a one-tenth bar in the warning color. Other providers keep the consumed
 * share, and no display mode moves a warning.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act, type ReactElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { createServer, type ViteDevServer } from "vite";
import CodexAccountPool from "../src/components/CodexAccountPool";
import QuotaBars from "../src/components/QuotaBars";
import { AccountQuotaTable } from "../src/components/provider-workspace/AccountQuotaTable";
import { QuotaBarRow } from "../src/components/quota/QuotaBarRow";
import { UnifiedQuotaCard } from "../src/components/quota/UnifiedQuotaCard";
import type { CodexAccountEntry, CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, interpolate, type TFn } from "../src/i18n/shared";
import {
  formatQuotaSharePercent,
  quotaDisplayModeForProvider,
  unifiedBarWidthPercent,
} from "../src/quota/unified-model";

const HOUR = 3_600_000;
const en = DICTS.en;
const t: TFn = (key, vars) => interpolate(en[key], vars);
const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let win: Window;
let root: Root | null = null;
let vite: ViteDevServer | null = null;

afterAll(async () => { await vite?.close(); });

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previous;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    fetch: { configurable: true, value: async () => Response.json({ accounts: [], activeCodexAccountId: null, autoSwitchThreshold: 80 }) },
  });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  for (const key of globals) {
    const descriptor = previous[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
  await win.happyDOM?.close?.();
});

async function mount(node: ReactElement, Provider: (props: { children: ReactNode }) => ReactNode = LanguageProvider): Promise<HTMLElement> {
  const host = win.document.createElement("div");
  win.document.body.appendChild(host as never);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host as never);
    root.render(<Provider>{node}</Provider>);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  return host as unknown as HTMLElement;
}

const scaleOf = (fill: Element | null) => Number((fill as HTMLElement).style.getPropertyValue("--bar-scale"));

/** The meter rows of the compact layout, without the credits row. */
function compactRows(host: Element) {
  return [...host.querySelectorAll(".quota-row:not(.quota-row--codex-credits)")].map(row => ({
    text: row.querySelector(".quota-val")!.textContent,
    scale: scaleOf(row.querySelector(".bar-fill")),
    warn: row.querySelector(".bar-fill")!.classList.contains("bar-warn"),
    reset: row.querySelector(".quota-reset-time")!.textContent !== "",
  }));
}

describe("remaining share model", () => {
  test("only OpenAI (Codex login) selects the remaining display", () => {
    expect(quotaDisplayModeForProvider("openai")).toBe("remaining");
    for (const provider of ["openai-apikey", "anthropic", "kimi", ""]) expect(quotaDisplayModeForProvider(provider)).toBe("used");
  });

  test("the fill equals the label, starts full and ends empty", () => {
    const read = (used: number) => [formatQuotaSharePercent(used, { mode: "remaining" }), unifiedBarWidthPercent(used, "remaining")];
    expect(read(0)).toEqual([100, 100]);
    expect(read(1.6)).toEqual([99, 99]);
    expect(read(89.6)).toEqual([11, 11]);
    expect(read(90)).toEqual([10, 10]);
    expect(read(99.5)).toEqual([0, 0]);
    expect(read(100)).toEqual([0, 0]);
    // A sliver stays visible, and a missing reading never fills the bar.
    expect(read(99)).toEqual([1, 4]);
    expect(read(Number.NaN)).toEqual([null, 0]);
  });

  test("every locale has its own remaining label", () => {
    for (const [locale, dict] of Object.entries(DICTS)) {
      expect(dict["quota.remainingPercent"]).toContain("{pct}");
      expect(dict["quota.remainingPercent"]).not.toBe(dict["quota.usedPercent"]);
      if (locale !== "en") expect(dict["quota.remainingPercent"]).not.toBe(en["quota.remainingPercent"]);
    }
  });
});

describe("Codex account rows", () => {
  const base = { isMain: false, paused: false, priority: 0, autoSwitchThresholdOverride: null, hasCredential: true };
  const accounts = (): CodexAccountEntry[] => {
    const now = Date.now();
    const quota = (fiveHourPercent: number, weeklyPercent: number) => ({
      fiveHourPercent, fiveHourResetAt: now + 5 * HOUR, weeklyPercent, weeklyResetAt: now + 90 * HOUR, updatedAt: now,
    });
    return [
      { ...base, id: "main", email: "main@example.test", isMain: true, quota: quota(0, 90) },
      { ...base, id: "pool-1", email: "pool@example.test", logLabel: "pabc123", quota: quota(100, 50) },
      // Auto-switch off for this account: a nearly empty bar still has to warn.
      { ...base, id: "pool-2", email: "off@example.test", logLabel: "pabc124", autoSwitchThresholdOverride: 0, quota: quota(89, 90) },
    ];
  };
  const controller = (): CodexAccountPoolController => ({
    accounts: accounts(), activeId: null, loadState: "ready", switchingId: null, pauseUpdatingId: null,
    priorityUpdatingId: null, autoSwitchUpdatingId: null, creditsAfterLimitUpdatingId: null, pausingExhausted: false,
    activeNeedsReauth: false, activePinnedId: null,
    load: async () => true,
    switchAccount: async () => ({ ok: true, activeId: null }),
    setAccountPaused: async () => ({ ok: true }),
    setAccountPriority: async () => ({ ok: true }),
    setAccountAutoSwitchThreshold: async () => ({ ok: true }),
    setAccountCreditsAfterLimit: async () => ({ ok: true }),
    setAllCreditsAfterLimit: async () => ({ ok: true }),
    pauseExhaustedAccounts: async () => ({ ok: true, pausedCount: 0 }),
    saveAlias: async () => ({ ok: true }),
    removeAccount: async () => ({ ok: true }),
    syncAfterAccountAdded: async () => ({ ok: true }),
    pauseRefresh: () => ({ __brand: "codex-pool-pause" }) as never,
    resumeRefresh: () => {},
    subscribeLoadObserver: () => () => {},
    readLastThreshold: () => 80,
  });

  const expected = [
    { text: "100% left", scale: 1, warn: false, reset: true },
    { text: "10% left", scale: 0.1, warn: true, reset: true },
    { text: `0% left · ${en["quota.limitReached"]}`, scale: 0, warn: true, reset: true },
    { text: "50% left", scale: 0.5, warn: false, reset: true },
    { text: "11% left", scale: 0.11, warn: false, reset: true },
    { text: "10% left", scale: 0.1, warn: true, reset: true },
  ];

  test("the dashboard shows what is left for the main and pool accounts", async () => {
    const host = await mount(<CodexAccountPool apiBase="" controller={controller()} />);
    expect(compactRows(host)).toEqual(expected);
    expect(host.textContent).not.toContain("90%");
  });

  test("the classic dashboard shows the same", async () => {
    // Vite applies the classic overlay to every transitive import, as the build does.
    const gui = join(import.meta.dir, "..");
    vite = await createServer({ configFile: join(gui, "vite.classic.config.ts"), server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
    const { default: ClassicPool } = await vite.ssrLoadModule(join(gui, "classic/src/components/CodexAccountPool.tsx"));
    const { LanguageProvider: Provider } = await vite.ssrLoadModule(join(gui, "src/i18n/provider.tsx"));
    const host = await mount(<ClassicPool apiBase="" controller={controller()} />, Provider);
    expect(host.querySelector(".acc-row")).toBeNull();
    expect(compactRows(host)).toEqual(expected);
  }, 60_000);
});

describe("shared quota components", () => {
  const quota = { fiveHourPercent: 0, weeklyPercent: 90, updatedAt: Date.now() };

  test("QuotaBars keeps the consumed share unless the caller selects remaining", async () => {
    const host = await mount(<>
      <div id="used"><QuotaBars quota={quota} threshold={80} t={t} /></div>
      <div id="stacked"><QuotaBars quota={quota} threshold={80} t={t} layout="stacked" displayMode="remaining" /></div>
    </>);
    expect(compactRows(host.querySelector("#used")!).map(({ text, scale, warn }) => [text, scale, warn])).toEqual([
      ["0%", 0, false],
      ["90%", 0.9, true],
    ]);
    const stacked = [...host.querySelectorAll("#stacked .quota-stacked-row")];
    expect(stacked.map(row => row.querySelector(".quota-stacked-used")!.textContent)).toEqual(["100% left", "10% left"]);
    expect(stacked.map(row => scaleOf(row.querySelector(".bar-fill")))).toEqual([1, 0.1]);
    expect(stacked[1]!.querySelector(".bar-fill")!.classList.contains("bar-warn")).toBe(true);
  });

  test("an account without a reading shows no share at all", async () => {
    const host = await mount(<QuotaBars quota={{ updatedAt: Date.now() }} threshold={80} t={t} displayMode="remaining" />);
    expect(host.textContent).not.toContain("left");
  });

  test("AccountQuotaTable passes the mode to its bars", async () => {
    const host = await mount(<AccountQuotaTable displayMode="remaining" accounts={[
      { id: "a", label: "a@example.test", plan: "plus", active: true, paused: false, quota },
    ]} />);
    expect([...host.querySelectorAll(".aqt-bar-value")].map(node => node.textContent)).toEqual(["100% left", "10% left"]);
    const fills = [...host.querySelectorAll(".aqt-bar .bar-fill")];
    expect(fills.map(scaleOf)).toEqual([1, 0.1]);
    expect(fills.map(fill => fill.classList.contains("bar-warn"))).toEqual([false, true]);
    expect([...host.querySelectorAll('[role="progressbar"]')].map(bar => bar.getAttribute("aria-valuetext"))).toEqual(["100% left", "10% left"]);
  });

  test("UnifiedQuotaCard and QuotaBarRow color the short remaining bar by consumption", async () => {
    const window = (id: string, usedPercent: number) => ({ id, kind: "weekly" as const, label: id, usedPercent });
    const host = await mount(<>
      <UnifiedQuotaCard displayMode="remaining" provider={{
        provider: "openai", label: "OpenAI", adapter: "openai-responses", observed: false, accounts: [], passiveKeyLimits: [],
        windows: [window("fresh", 0), window("low", 90)],
      }} />
      <QuotaBarRow displayMode="remaining" window={window("empty", 100)} />
    </>);
    const rows = [...host.querySelectorAll(".uq-row")];
    expect(rows.map(row => row.getAttribute("data-quota-tier"))).toEqual(["normal", "critical", "exhausted"]);
    expect(rows.map(row => Number((row.querySelector(".uq-fill") as HTMLElement).style.getPropertyValue("--uq-bar-scale")))).toEqual([1, 0.1, 0]);
    expect(rows.map(row => row.querySelector(".uq-row-value")!.textContent)).toEqual(["100% left", "10% left", "Limit reached"]);
    expect(rows[1]!.querySelector(".uq-fill--critical")).not.toBeNull();
  });
});

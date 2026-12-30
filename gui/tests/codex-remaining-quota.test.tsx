import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, type ReactElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import CodexAccountPool from "../src/components/CodexAccountPool";
import QuotaBars from "../src/components/QuotaBars";
import { AccountQuotaTable } from "../src/components/provider-workspace/AccountQuotaTable";
import { QuotaBarRow } from "../src/components/quota/QuotaBarRow";
import { UnifiedQuotaCard } from "../src/components/quota/UnifiedQuotaCard";
import type { CodexAccountEntry, CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, interpolate, type TFn } from "../src/i18n/translation-context";
import { remainingPercentFromUsed } from "../src/quota/unified-model";

const HOUR = 3_600_000;
const en = DICTS.en;
const t: TFn = (key, vars) => interpolate(en[key], vars);
let dom: DomHarness;
let win: Window;
let root: Root | null = null;
beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"] });
  win = dom.window;
  dom.setFetch((async () => Response.json({ accounts: [], activeCodexAccountId: null, autoSwitchThreshold: 80 })) as typeof fetch);
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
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
    warn: !row.querySelector(".bar-fill")!.classList.contains("uq-fill--normal"),
    reset: row.querySelector(".quota-reset-time")!.textContent !== "",
  }));
}

describe("remaining share model", () => {
  test("provider meters show the exact remaining share and raw tier", async () => {
    const cases = [
      ["openai", 0, 100, "normal"], ["anthropic", 28.5, 72, "normal"],
      ["gemini", 69.6, 31, "normal"], ["google-antigravity", 70, 30, "warn"],
      ["grok", 89.9, 11, "warn"], ["kiro", 90, 10, "critical"],
      ["zhipu", 99.49, 1, "critical"], ["minimax", 99.5, 0, "exhausted"],
      ["copilot", 100, 0, "exhausted"], ["custom-acp", undefined, null, "unknown"],
    ] as const;
    const host = await mount(<>{cases.map(([provider, usedPercent]) => (
      <UnifiedQuotaCard key={provider} provider={{
        provider, label: provider, adapter: provider, observed: false, accounts: [], passiveKeyLimits: [],
        windows: [{ id: "week", label: "Weekly", kind: "weekly", usedPercent }],
      }} />
    ))}</>);
    const rows = [...host.querySelectorAll(".uq-row")];
    expect(rows.map(row => {
      const bar = row.querySelector('[role="progressbar"]');
      const fill = row.querySelector<HTMLElement>(".uq-fill");
      return [
        row.closest(".uq-card")?.getAttribute("data-unified-quota-provider"),
        row.getAttribute("data-quota-tier"),
        row.querySelector(".uq-row-value")?.textContent,
        bar?.getAttribute("aria-valuetext"), bar?.getAttribute("aria-valuenow"),
        fill?.style.getPropertyValue("--uq-bar-scale"),
      ];
    })).toEqual(cases.map(([provider, , left, tier]) => left === null
      ? [provider, tier, "Quota unknown", undefined, undefined, undefined]
      : [provider, tier, `${left}% left`, `${left}% left`, String(left), String(left / 100)]));
    expect(host.textContent).not.toContain("% used");
  });

  test("unmeasured shares stay absent and invalid extremes clamp", () => {
    expect([undefined, NaN, Infinity, -1, 0, 1.6, 89.6, 99, 99.5, 101].map(remainingPercentFromUsed))
      .toEqual([null, null, null, 100, 100, 99, 11, 1, 0, 0]);
  });

  test("every locale has its own remaining label", () => {
    expect(Object.keys(DICTS)).toHaveLength(12);
    expect(t("quota.remainingPercent", { pct: 42 })).toBe("42% left");
    expect(interpolate(DICTS.ko["quota.remainingPercent"], { pct: 58 })).toBe("58% 남음");
    for (const [locale, dict] of Object.entries(DICTS)) {
      expect(dict["quota.remainingPercent"]).toContain("{pct}");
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
    { text: "11% left", scale: 0.11, warn: true, reset: true },
    { text: "10% left", scale: 0.1, warn: true, reset: true },
  ];

  test("the dashboard shows what is left for the main and pool accounts", async () => {
    const host = await mount(<CodexAccountPool apiBase="" controller={controller()} />);
    expect(compactRows(host)).toEqual(expected);
  });

});

describe("shared quota components", () => {
  const quota = { fiveHourPercent: 0, weeklyPercent: 90, updatedAt: Date.now() };

  test("compact and stacked quota meters agree", async () => {
    const host = await mount(<>
      <div id="compact"><QuotaBars quota={quota} t={t} /></div>
      <div id="stacked"><QuotaBars quota={quota} t={t} layout="stacked" /></div>
    </>);
    expect(compactRows(host.querySelector("#compact")!).map(({ text, scale, warn }) => [text, scale, warn])).toEqual([
      ["100% left", 1, false],
      ["10% left", 0.1, true],
    ]);
    const stacked = [...host.querySelectorAll("#stacked .quota-stacked-row")];
    expect(stacked.map(row => row.querySelector(".quota-stacked-used")!.textContent)).toEqual(["100% left", "10% left"]);
    expect(stacked.map(row => scaleOf(row.querySelector(".bar-fill")))).toEqual([1, 0.1]);
    expect(stacked[1]!.querySelector(".bar-fill")!.classList.contains("uq-fill--critical")).toBe(true);
  });

  test("an account without a reading shows no share at all", async () => {
    const host = await mount(<QuotaBars quota={{ updatedAt: Date.now() }} t={t} />);
    expect(host.textContent).not.toContain("left");
  });

  test("AccountQuotaTable exposes the same remaining share through ARIA", async () => {
    const host = await mount(<AccountQuotaTable accounts={[
      { id: "a", label: "a@example.test", plan: "plus", active: true, paused: false, quota },
    ]} />);
    expect([...host.querySelectorAll(".aqt-bar-value")].map(node => node.textContent)).toEqual(["100% left", "10% left"]);
    const fills = [...host.querySelectorAll(".aqt-bar .bar-fill")];
    expect(fills.map(scaleOf)).toEqual([1, 0.1]);
    expect(fills.map(fill => fill.classList.contains("uq-fill--critical"))).toEqual([false, true]);
    expect([...host.querySelectorAll('[role="progressbar"]')].map(bar => bar.getAttribute("aria-valuetext"))).toEqual(["100% left", "10% left"]);
  });

  test("UnifiedQuotaCard and QuotaBarRow color the short remaining bar by consumption", async () => {
    const window = (id: string, usedPercent: number) => ({ id, kind: "weekly" as const, label: id, usedPercent });
    const host = await mount(<>
      <UnifiedQuotaCard provider={{
        provider: "openai", label: "OpenAI", adapter: "openai-responses", observed: false, accounts: [], passiveKeyLimits: [],
        windows: [window("fresh", 0), window("low", 90)],
      }} />
      <QuotaBarRow window={window("empty", 100)} />
    </>);
    const rows = [...host.querySelectorAll(".uq-row")];
    expect(rows.map(row => row.getAttribute("data-quota-tier"))).toEqual(["normal", "critical", "exhausted"]);
    expect(rows.map(row => Number((row.querySelector(".uq-fill") as HTMLElement).style.getPropertyValue("--uq-bar-scale")))).toEqual([1, 0.1, 0]);
    expect(rows.map(row => row.querySelector(".uq-row-value")!.textContent)).toEqual(["100% left", "10% left", "0% left"]);
    expect(rows[1]!.querySelector(".uq-fill--critical")).not.toBeNull();
  });
});

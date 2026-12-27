import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import {
  classifyQuotaTier,
  formatCompactCountdown,
  formatCountdownHms,
  formatQuotaSharePercent,
  normalizeResetEpochMs,
  parseUnifiedQuotaSnapshot,
  remainingPercentFromUsed,
  UNIFIED_QUOTA_SCHEMA,
  type UnifiedProviderQuotaView,
} from "../src/quota/unified-model";
import {
  resetSharedQuotaClocksForTests,
  resolveQuotaPollIntervalMs,
  useUnifiedQuotaSnapshot,
} from "../src/quota/use-quota-clock";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { writeQuotaLiveRefreshPref } from "../src/quota-live-refresh-pref";
import { UnifiedQuotaCard } from "../src/components/quota/UnifiedQuotaCard";
import { QuotaBarRow } from "../src/components/quota/QuotaBarRow";
import { QuotaStatusPill } from "../src/components/quota/QuotaStatusPill";
import { QuotaRefreshControl } from "../src/components/quota/QuotaRefreshControl";
import { ResetTicketBadge } from "../src/components/quota/ResetTicketBadge";

const globals = ["document", "window", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let root: Root | undefined;

beforeEach(() => {
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, writable: true, value: testWindow.document },
    window: { configurable: true, writable: true, value: testWindow },
    navigator: { configurable: true, writable: true, value: testWindow.navigator },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  resetSharedQuotaClocksForTests();
  await testWindow.happyDOM.close();
  for (const key of globals) {
    const desc = previousGlobals[key];
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function mount(node: React.ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider>{node}</LanguageProvider>);
  });
  return host;
}

describe("unified quota model & polling cadence", () => {
  test("3-tier severity, rounding, and remaining/used symmetry stay consistent", () => {
    expect(classifyQuotaTier(undefined)).toBe("unknown");
    expect(classifyQuotaTier(0)).toBe("normal");
    expect(classifyQuotaTier(69.9)).toBe("normal");
    expect(classifyQuotaTier(70)).toBe("warn");
    expect(classifyQuotaTier(89.9)).toBe("warn");
    expect(classifyQuotaTier(90)).toBe("critical");
    expect(classifyQuotaTier(99.4)).toBe("critical");
    expect(classifyQuotaTier(99.5)).toBe("exhausted");

    // Used + remaining always sum cleanly to 100%.
    for (const sample of [0, 12.4, 33.6, 70, 99.4, 100]) {
      const used = formatQuotaSharePercent(sample, { mode: "used" })!;
      const rem = formatQuotaSharePercent(sample, { mode: "remaining" })!;
      expect(used + rem).toBe(100);
    }
    expect(remainingPercentFromUsed(35)).toBe(65);
  });

  test("timestamp normalization and countdown formatters handle seconds, ms, and elapsed resets", () => {
    const base = Date.parse("2026-11-01T12:00:00Z");
    expect(normalizeResetEpochMs(Math.floor(base / 1000))).toBe(base);
    expect(normalizeResetEpochMs(base)).toBe(base);
    expect(normalizeResetEpochMs(-5)).toBeNull();
    expect(formatCountdownHms(base + 3661_000, base)).toBe("01:01:01");
    expect(formatCountdownHms(base - 1000, base)).toBe("00:00:00");
    expect(formatCompactCountdown(base + 90 * 60_000, base)).toBe("1h 30m");
    expect(formatCompactCountdown(base - 1000, base)).toBe("");
  });

  test("resolveQuotaPollIntervalMs honors QuotaLiveRefreshSetting enabled toggle, interval, and safety floor", () => {
    expect(resolveQuotaPollIntervalMs({ enabled: false, intervalSeconds: 15 })).toBeUndefined();
    expect(resolveQuotaPollIntervalMs({ enabled: true, intervalSeconds: 15 })).toBe(15_000);
    expect(resolveQuotaPollIntervalMs({ enabled: true, intervalSeconds: 15 }, { floorSeconds: 60 })).toBe(60_000);
    expect(resolveQuotaPollIntervalMs({ enabled: true, intervalSeconds: 120 }, { floorSeconds: 60 })).toBe(120_000);
  });

  test("parseUnifiedQuotaSnapshot validates schema and rejects malformed envelopes", () => {
    expect(parseUnifiedQuotaSnapshot(null)).toBeNull();
    expect(parseUnifiedQuotaSnapshot({ schema: "wrong", generatedAt: 1, providers: [] })).toBeNull();
    const parsed = parseUnifiedQuotaSnapshot({
      schema: UNIFIED_QUOTA_SCHEMA,
      generatedAt: 1_700_000_000_000,
      providers: [{
        provider: "xai",
        label: "xAI",
        adapter: "openai-responses",
        observed: false,
        windows: [{ id: "w1", kind: "weekly", label: "Weekly", usedPercent: 45 }],
        accounts: [],
        passiveKeyLimits: [],
      }],
      passiveKeyLimits: [],
    });
    expect(parsed?.providers[0]?.windows[0]?.remainingPercent).toBe(55);
  });
});

describe("shared unified quota UI component family", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");

  test("QuotaStatusPill renders localized variants", async () => {
    const host = await mount(
      <div>
        <QuotaStatusPill status="normal" />
        <QuotaStatusPill status="warn" />
        <QuotaStatusPill status="critical" />
        <QuotaStatusPill status="exhausted" />
      </div>,
    );
    expect(host.textContent).toContain("Healthy");
    expect(host.textContent).toContain("High usage");
    expect(host.textContent).toContain("Near limit");
    expect(host.textContent).toContain("Limit reached");
  });

  test("QuotaBarRow renders both used and remaining modes with accessible progressbar", async () => {
    const host = await mount(
      <div>
        <QuotaBarRow
          window={{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 72, resetAt: now + 3_600_000 }}
          now={now}
          displayMode="used"
        />
        <QuotaBarRow
          window={{ id: "wk", kind: "weekly", label: "Weekly", usedPercent: 72, resetAt: now + 86_400_000 }}
          now={now}
          displayMode="remaining"
        />
      </div>,
    );
    expect(host.textContent).toContain("72% used");
    expect(host.textContent).toContain("28% left");
    const bars = host.querySelectorAll('[role="progressbar"]');
    expect(bars).toHaveLength(2);
    expect(bars[0]?.getAttribute("aria-valuenow")).toBe("72");
    expect(bars[1]?.getAttribute("aria-valuenow")).toBe("28");
  });

  test("QuotaRefreshControl reflects QuotaLiveRefreshSetting and settles refresh outcome", async () => {
    writeQuotaLiveRefreshPref({ enabled: true, intervalSeconds: 25 });
    let called = 0;
    const host = await mount(
      <QuotaRefreshControl
        updatedAt={now}
        onRefresh={async () => {
          called += 1;
          return true;
        }}
      />,
    );
    expect(host.textContent).toContain("Live · every 25s");
    const btn = host.querySelector("button") as unknown as HTMLButtonElement;
    await act(async () => { btn.click(); });
    expect(called).toBe(1);
    expect(host.textContent).toContain("Quota checked");

    await act(async () => {
      writeQuotaLiveRefreshPref({ enabled: false, intervalSeconds: 25 });
    });
    expect(host.textContent).toContain("Auto-refresh off");
  });

  test("ResetTicketBadge handles loading, spendable, and error states with custom dataAttributes", async () => {
    let clicks = 0;
    const host = await mount(
      <div>
        <ResetTicketBadge status="loading" />
        <ResetTicketBadge
          status="ready"
          count={2}
          spendable
          dataAttributes={{ "data-anthropic-grant-badge": "2" }}
          onClick={() => { clicks += 1; }}
        />
        <ResetTicketBadge status="error" />
      </div>,
    );
    const btn = host.querySelector('[data-anthropic-grant-badge="2"]') as unknown as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.className).toContain("badge-amber");
    await act(async () => { btn.click(); });
    expect(clicks).toBe(1);
    expect(host.querySelector('[data-reset-ticket-badge="error"]')).not.toBeNull();
  });

  test("UnifiedQuotaCard renders all provider-specific typed extension slots cleanly", async () => {
    const agProvider: UnifiedProviderQuotaView = {
      provider: "google-antigravity",
      label: "Antigravity",
      adapter: "google-antigravity",
      observed: false,
      updatedAt: now,
      windows: [
        { id: "gem", kind: "model_family", label: "Gemini", usedPercent: 20, group: "gemini" },
        { id: "cla", kind: "model_family", label: "Claude / GPT", usedPercent: 92, group: "claude_gpt" },
      ],
      accounts: [],
      passiveKeyLimits: [],
      extensions: {
        antigravityGroups: [
          { id: "gemini", label: "Gemini", windows: [{ id: "gem", kind: "model_family", label: "Gemini", usedPercent: 20 }] },
          { id: "claude_gpt", label: "Claude / GPT", windows: [{ id: "cla", kind: "model_family", label: "Claude / GPT", usedPercent: 92 }] },
        ],
        claudeExtraUsage: "enabled",
        codexWindows: {
          fiveHour: { id: "5h", kind: "five_hour", label: "5h", usedPercent: 10 },
          weekly: { id: "wk", kind: "weekly", label: "Weekly", usedPercent: 40 },
        },
        openaiPrepaidBalance: { used: 10, limit: 50, remaining: 40, percent: 20 },
        grokCredits: { used: 5, limit: 25, remaining: 20, percent: 20 },
        museMsp: { observedAt: now, resetAt: now + 3661_000, source: "meta-muse:rate-limit-observation" },
      },
    };
    const host = await mount(<UnifiedQuotaCard provider={agProvider} now={now} />);
    expect(host.querySelector('[data-antigravity-group="gemini"]')).not.toBeNull();
    expect(host.querySelector('[data-antigravity-group="claude_gpt"]')).not.toBeNull();
    expect(host.querySelector('[data-quota-ext="claude-extra-usage"]')?.textContent).toContain("Enabled");
    expect(host.querySelector('[data-quota-ext="codex-windows"]')).not.toBeNull();
    expect(host.querySelector('[data-quota-ext="openai-prepaid"]')?.textContent).toContain("40.00");
    expect(host.querySelector('[data-quota-ext="grok-credits"]')?.textContent).toContain("20.00");
    expect(host.querySelector('[data-quota-ext="muse-msp"]')?.textContent).toContain("01:01:01");
  });

  test("useUnifiedQuotaSnapshot scopes forcedData by provider key and aborts superseded refreshes", async () => {
    clearClientResourceStoresForTests();
    const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    let abortedCount = 0;
    let resolveSlowRefresh: ((res: Response) => void) | null = null;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("provider=xai") && url.includes("refresh=1")) {
          return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              abortedCount += 1;
              reject(new DOMException("Aborted", "AbortError"));
            });
            resolveSlowRefresh = resolve;
          });
        }
        const provider = url.includes("provider=openai") ? "openai" : "xai";
        return Promise.resolve(Response.json({
          schema: UNIFIED_QUOTA_SCHEMA,
          generatedAt: now,
          providers: [{
            provider,
            label: provider,
            adapter: "openai-responses",
            observed: false,
            windows: [],
            accounts: [],
            passiveKeyLimits: [],
          }],
          passiveKeyLimits: [],
        }));
      },
    });

    let latestRefresh: (() => Promise<boolean>) | undefined;
    function Probe({ provider }: { provider: string }) {
      const snap = useUnifiedQuotaSnapshot("", { provider });
      latestRefresh = snap.refresh;
      return <div data-probe-provider={snap.data?.providers[0]?.provider ?? "none"} />;
    }

    try {
      const host = document.createElement("div");
      document.body.append(host);
      await act(async () => {
        root = createRoot(host);
        root.render(<LanguageProvider><Probe provider="xai" /></LanguageProvider>);
      });
      expect(host.querySelector("[data-probe-provider]")?.getAttribute("data-probe-provider")).toBe("xai");

      // Start a slow forced refresh on xai, then switch to openai before it settles.
      const pending = latestRefresh!();
      await act(async () => {
        root!.render(<LanguageProvider><Probe provider="openai" /></LanguageProvider>);
      });
      expect(abortedCount).toBe(1);
      expect(await pending).toBe(false);
      // Even if a late resolver ran, openai never sees xai's forced snapshot.
      void resolveSlowRefresh;
      expect(host.querySelector("[data-probe-provider]")?.getAttribute("data-probe-provider")).toBe("openai");
    } finally {
      clearClientResourceStoresForTests();
      if (prevFetch) Object.defineProperty(globalThis, "fetch", prevFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    }
  });
});

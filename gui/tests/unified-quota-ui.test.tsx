import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import {
  classifyQuotaTier,
  formatCompactCountdown,
  formatCountdownHms,
  normalizeResetEpochMs,
  parseUnifiedQuotaSnapshot,
  peakWindowUsedPercent,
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
import { UnifiedProviderQuotasSection } from "../src/components/quota/UnifiedProviderQuotasSection";
import { QuotaBarRow } from "../src/components/quota/QuotaBarRow";
import { QuotaStatusPill } from "../src/components/quota/QuotaStatusPill";
import { QuotaRefreshControl } from "../src/components/quota/QuotaRefreshControl";
import { ResetTicketBadge } from "../src/components/quota/ResetTicketBadge";

let dom: DomHarness;
let root: Root | undefined;

beforeEach(() => { dom = installDom({ navigatorLanguage: "en-US", omit: ["localStorage"] }); });

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      root = undefined;
      resetSharedQuotaClocksForTests();
    } finally {
      await dom.teardown();
    }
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
  test("displayed remaining capacity stays aligned with raw severity", () => {
    expect(classifyQuotaTier(undefined)).toBe("unknown");
    expect(classifyQuotaTier(0)).toBe("normal");
    expect(classifyQuotaTier(69.9)).toBe("normal");
    expect(classifyQuotaTier(70)).toBe("warn");
    expect(classifyQuotaTier(89.9)).toBe("warn");
    expect(classifyQuotaTier(90)).toBe("critical");
    expect(classifyQuotaTier(99.4)).toBe("critical");
    expect(classifyQuotaTier(99.5)).toBe("exhausted");

    const pools = [{ id: "m", kind: "monthly", label: "Monthly", usedPercent: 12 }, { id: "b", kind: "custom", label: "Bonus credits", usedPercent: 99.99 }] as const;
    expect(peakWindowUsedPercent(pools)).toBe(12);
    expect(peakWindowUsedPercent([pools[1]])).toBe(99.99);
    expect([0, 12.4, 33.6, 69.6, 70, 89.9, 90, 99.4, 99.5, 100].map(remainingPercentFromUsed))
      .toEqual([100, 88, 67, 31, 30, 11, 10, 1, 0, 0]);
  });

  test("timestamp normalization and locale-aware countdown formatters handle seconds, ms, and elapsed resets", () => {
    const base = Date.parse("2026-11-01T12:00:00Z");
    expect(normalizeResetEpochMs(Math.floor(base / 1000))).toBe(base);
    expect(normalizeResetEpochMs(base)).toBe(base);
    expect(normalizeResetEpochMs(-5)).toBeNull();
    expect(formatCountdownHms(base + 3661_000, base)).toBe("01:01:01");
    expect(formatCountdownHms(base - 1000, base)).toBe("00:00:00");
    expect(formatCompactCountdown(base + 90 * 60_000, base, "en")).toMatch(/1\s*hr.*30\s*min/i);
    expect(formatCompactCountdown(base + 90 * 60_000, base, "ko")).toContain("시간");
    expect(formatCompactCountdown(base - 1000, base, "en")).toBe("");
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

  const model = { id: "opus", label: "Opus", kind: "model_family", scope: "model", usedPercent: 100 } as const;
  const weekly = { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 20 } as const;

  for (const provider of ["claude-cli", "generic"]) {
    test(`${provider} keeps a full model row separate from provider and account usage`, async () => {
      const windows = [weekly, model];
      const parsed = parseUnifiedQuotaSnapshot({
        schema: UNIFIED_QUOTA_SCHEMA, generatedAt: now,
        providers: [{ provider, adapter: provider, label: provider, windows,
          accounts: [{ accountId: "one", label: "One", windows }] }],
      })!.providers[0]!;
      for (const readings of [parsed.windows, parsed.accounts[0]!.windows]) {
        expect(readings[1]?.scope).toBe("model");
        expect(readings[1]?.modelId).toBeUndefined();
        expect(peakWindowUsedPercent(readings)).toBe(20);
      }
      const host = await mount(<UnifiedQuotaCard provider={parsed} now={now} />);
      expect(host.querySelector(".uq-card-head [data-quota-status]")?.getAttribute("data-quota-status")).toBe("normal");
      const full = host.querySelector('[data-quota-tier="exhausted"]')!;
      expect(full.textContent).toContain("Model");
      expect(full.textContent).toContain("Opus");
      expect(full.textContent).toContain("0% left");
      expect(full.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("0");
    });
  }

  test("model-only cards show their limits without implying a shared measurement", async () => {
    const exact = { id: "exact", kind: "custom", label: "Exact", modelId: "exact", usedPercent: 100 } as const;
    const base = { label: "Test", adapter: "test", accounts: [], passiveKeyLimits: [] };
    expect(peakWindowUsedPercent([model])).toBeUndefined();
    expect(peakWindowUsedPercent([exact])).toBeUndefined();
    const host = await mount(<>
      <UnifiedQuotaCard provider={{ ...base, provider: "a", observed: false, windows: [model] }} now={now} />
      <UnifiedQuotaCard provider={{ ...base, provider: "b", observed: true, windows: [exact] }} now={now} />
    </>);
    expect([...host.querySelectorAll("[data-quota-status]")].map(el => el.getAttribute("data-quota-status")))
      .toEqual(["unknown", "observed"]);
    expect(host.querySelectorAll('[data-quota-tier="exhausted"]')).toHaveLength(2);
  });

  test("a shared full reading still exhausts the card and grouped diagnostics render once", async () => {
    const exact = { ...model, id: "exact", modelId: "exact", label: "Exact" };
    const base = { label: "Test", adapter: "test", accounts: [], passiveKeyLimits: [], observed: false };
    const host = await mount(<>
      {[99.5, 100].map(usedPercent => <UnifiedQuotaCard key={usedPercent} now={now}
        provider={{ ...base, provider: String(usedPercent), windows: [model, { ...weekly, usedPercent }] }} />)}
      <UnifiedQuotaCard now={now} provider={{ ...base, provider: "google-antigravity", windows: [weekly, model, exact],
        extensions: { antigravityGroups: [{ id: "gemini", label: "Gemini", windows: [weekly, model] }] } }} />
    </>);
    expect([...host.querySelectorAll("[data-quota-status]")].map(el => el.getAttribute("data-quota-status")))
      .toEqual(["exhausted", "exhausted", "normal"]);
    const grouped = host.querySelector('[data-unified-quota-provider="google-antigravity"]')!;
    expect(grouped.querySelectorAll('[role="progressbar"]')).toHaveLength(3);
    expect(grouped.textContent).toContain("Exact");
  });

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

  test("QuotaBarRow keeps card and table progress bars aligned with remaining labels", async () => {
    const host = await mount(
      <div>
        <QuotaBarRow
          window={{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 72, resetAt: now + 3_600_000 }}
          now={now}
        />
        <QuotaBarRow
          window={{ id: "wk", kind: "weekly", label: "Weekly", usedPercent: 72, resetAt: now + 86_400_000 }}
          now={now}
        />
        <QuotaBarRow
          variant="table"
          window={{ id: "tbl-rem", kind: "five_hour", label: "5h", usedPercent: 20, resetAt: now + 3_600_000 }}
          now={now}
        />
        <QuotaBarRow
          variant="table"
          window={{ id: "tbl-exh", kind: "weekly", label: "Weekly", usedPercent: 100, resetAt: now + 86_400_000 }}
          now={now}
        />
      </div>,
    );
    expect(host.textContent).not.toContain("% used");
    expect(host.textContent).toContain("28% left");
    const bars = host.querySelectorAll('[role="progressbar"]');
    expect(bars).toHaveLength(4);
    expect(bars[0]?.getAttribute("aria-valuenow")).toBe("28");
    expect(bars[1]?.getAttribute("aria-valuenow")).toBe("28");
    expect(bars[2]?.getAttribute("aria-valuenow")).toBe("80");
    expect((bars[2]?.querySelector(".bar-fill") as unknown as HTMLElement | null)?.style.getPropertyValue("--bar-scale")).toBe("0.8");
    expect(bars[3]?.getAttribute("aria-valuenow")).toBe("0");
    expect((bars[3]?.querySelector(".bar-fill") as unknown as HTMLElement | null)?.style.getPropertyValue("--bar-scale")).toBe("0");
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
    // Live status region is permanently mounted before any click so screen readers announce updates.
    expect(host.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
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
    const errBadge = host.querySelector('[data-reset-ticket-badge="error"]');
    expect(errBadge).not.toBeNull();
    expect(errBadge?.getAttribute("role")).toBe("img");
    expect(errBadge?.querySelector(".sr-only")?.textContent).toContain("Could not load reset tickets");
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
        openaiPrepaidBalance: {
          provider: "openai-apikey", status: "available", currency: "USD", remaining: 40, updatedAt: now,
          billingUrl: "https://platform.openai.com/settings/organization/billing/overview",
        },
        grokCredits: { used: 5, limit: 25, remaining: 20, percent: 20 },
        museMsp: { observedAt: now, resetAt: now + 3661_000, source: "meta-muse:rate-limit-observation" },
      },
    };
    const host = await mount(<UnifiedQuotaCard provider={agProvider} now={now} />);
    expect(host.querySelector('[data-antigravity-group="gemini"]')).not.toBeNull();
    expect(host.querySelector('[data-antigravity-group="claude_gpt"]')).not.toBeNull();
    expect(host.querySelector('[data-quota-ext="claude-extra-usage"]')?.textContent).toContain("Enabled");
    // Without slots.codex, no empty orphan codex-windows section is rendered.
    expect(host.querySelector('[data-quota-ext="codex-windows"]')).toBeNull();
    expect(host.querySelector('[data-quota-ext="openai-prepaid"]')?.textContent).toContain("40.00");
    expect(host.querySelector('[data-quota-ext="grok-credits"]')?.textContent).toContain("20.00");
    expect(host.querySelector('[data-quota-ext="muse-msp"]')?.textContent).toContain("01:01:01");

    // When slots.codex is provided, the codex-windows extension section renders with its content.
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <UnifiedQuotaCard provider={agProvider} now={now} slots={{ codex: <span data-codex-slot>Codex extra</span> }} />
        </LanguageProvider>,
      );
    });
    expect(host.querySelector('[data-quota-ext="codex-windows"] [data-codex-slot]')?.textContent).toBe("Codex extra");
  });

  test("UnifiedProviderQuotasSection renders non-excluded providers from /api/unified-quotas", async () => {
    clearClientResourceStoresForTests();
    const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: async () => Response.json({
        schema: UNIFIED_QUOTA_SCHEMA,
        generatedAt: now,
        providers: [
          {
            provider: "openai",
            label: "OpenAI",
            adapter: "openai-responses",
            observed: false,
            windows: [{ id: "wk", kind: "weekly", label: "Weekly", usedPercent: 30 }],
            accounts: [],
            passiveKeyLimits: [],
          },
          {
            provider: "anthropic",
            label: "Anthropic",
            adapter: "anthropic",
            observed: false,
            windows: [{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 45 }],
            accounts: [
              { accountId: "a", label: "o1", maskedLabel: "w***k@example.com", active: true, windows: [{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 80 }] },
              { accountId: "b", label: "Personal", paused: true, windows: [{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 10 }] },
              { accountId: "c", label: "Unread", quotaUnavailable: true, quotaFailure: "rate_limited", windows: [{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 5 }] },
            ],
            passiveKeyLimits: [],
          },
          {
            provider: "claude-cli",
            label: "Claude CLI",
            adapter: "claude-cli",
            observed: false,
            windows: [{ id: "5h", kind: "five_hour", label: "5h", usedPercent: 45 }],
            accounts: [],
            passiveKeyLimits: [],
          },
          {
            provider: "kiro",
            label: "Kiro",
            adapter: "kiro",
            observed: false,
            windows: [],
            accounts: [{ accountId: "k", label: "Never read", quotaUnavailable: true, windows: [] }],
            passiveKeyLimits: [],
          },
        ],
        passiveKeyLimits: [],
      }),
    });
    try {
      const host = await mount(<UnifiedProviderQuotasSection apiBase="" excludeProviders={["openai"]} />);
      expect(host.querySelector('[data-unified-quota-provider="kiro"] li')?.textContent).toContain("Rate-limit data temporarily unavailable");
      expect(host.querySelector('[data-unified-quota-provider="openai"]')).toBeNull();
      expect(host.querySelector('[data-unified-quota-provider="anthropic"]')).not.toBeNull();
      expect(host.textContent).toContain("Other provider limits");
      expect(host.textContent).toContain("55% left");
      const [first, second, unread] = [...host.querySelectorAll('[data-unified-quota-provider="anthropic"] li')].map(row => row.textContent);
      for (const text of ["w***k@example.com", "Active", "20% left"]) expect(first).toContain(text);
      for (const text of ["Personal", "Paused", "90% left"]) expect(second).toContain(text);
      for (const text of ["No reading", "rate-limited the quota check", "95% left"]) expect(unread).toContain(text);
      expect(unread).not.toContain("Healthy");
      expect([...host.querySelectorAll('a')].map(link => link.getAttribute("href"))).toEqual(["#providers?provider=anthropic&tab=accounts", "#providers?provider=kiro&tab=accounts"]);
    } finally {
      clearClientResourceStoresForTests();
      if (prevFetch) Object.defineProperty(globalThis, "fetch", prevFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    }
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

    let pending: Promise<boolean> | undefined;
    function Probe({ provider }: { provider: string }) {
      const snap = useUnifiedQuotaSnapshot("", { provider });
      return (
        <div data-probe-provider={snap.data?.providers[0]?.provider ?? "none"}>
          <button type="button" data-probe-refresh onClick={() => { pending = snap.refresh(); }} />
        </div>
      );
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
      const btn = host.querySelector("[data-probe-refresh]") as unknown as HTMLButtonElement;
      btn.click();
      expect(pending).toBeDefined();
      await act(async () => {
        root!.render(<LanguageProvider><Probe provider="openai" /></LanguageProvider>);
      });
      expect(abortedCount).toBe(1);
      expect(await pending!).toBe(false);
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

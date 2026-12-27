/** OpenAI API prepaid balance on the provider cards (#10201). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { OPENAI_BILLING_OVERVIEW_URL, type OpenAiPrepaidBalance } from "../../src/providers/quota-unified/openai-prepaid-balance";
import ProviderCurrentQuota from "../src/components/provider-workspace/ProviderCurrentQuota";
import ProviderWorkspaceShell from "../src/components/provider-workspace/ProviderWorkspaceShell";
import { UnifiedQuotaCard } from "../src/components/quota/UnifiedQuotaCard";
import { openAiBalanceCopy } from "../src/i18n/openai-balance-copy";
import { LanguageProvider } from "../src/i18n/provider";
import { LOCALES } from "../src/i18n/shared";
import {
  freshQuotaReportsFromResponse,
  withOpenAiPrepaidBalance,
} from "../src/provider-workspace/report";
import { formatUsdBalance, parseUnifiedQuotaSnapshot, UNIFIED_QUOTA_SCHEMA, type UnifiedProviderQuotaView } from "../src/quota/unified-model";
import { readSessionListCache } from "../src/session-list-cache";

const NOW = Date.now();
const base = { provider: "openai-apikey", billingUrl: OPENAI_BILLING_OVERVIEW_URL } as const;
const available: OpenAiPrepaidBalance = { ...base, status: "available", currency: "USD", remaining: 12.34, updatedAt: NOW - 125_000 };
const unavailable: OpenAiPrepaidBalance = { ...base, status: "unavailable", reason: "no_balance_source" };

const render = (node: ReactNode) => renderToStaticMarkup(<LanguageProvider>{node}</LanguageProvider>);
const text = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const link = (markup: string) => markup.match(/<a [^>]*>/)?.[0] ?? "";

function card(balance: OpenAiPrepaidBalance): UnifiedProviderQuotaView {
  return { provider: "openai-apikey", label: "OpenAI API", adapter: "openai-responses", authMode: "key", observed: false,
    windows: [], accounts: [], passiveKeyLimits: [], extensions: { openaiPrepaidBalance: balance } };
}
const views: Array<[string, (balance: OpenAiPrepaidBalance) => ReactNode]> = [
  ["UnifiedQuotaCard", balance => <UnifiedQuotaCard provider={card(balance)} now={NOW} />],
  ["ProviderCurrentQuota", balance => <ProviderCurrentQuota report={{ openaiPrepaidBalance: balance }} />],
];

describe.each(views)("%s", (_name, view) => {
  test("shows amount, organization, read time and the billing link when available", () => {
    const markup = render(view({ ...available, organizationId: "org-shared", organizationKeyCount: 2 }));
    const content = text(markup);
    expect(content).toContain("OpenAI API");
    expect(content).toMatch(/(^|\s)\$12\.34 remaining/);
    expect(content).toMatch(/Updated 2\s?m(in)? ago/);
    expect(content).toContain("Organization org-shared, one balance shared by 2 keys");
    expect(content).toContain("View billing");
    expect(link(markup)).toContain(`href="${OPENAI_BILLING_OVERVIEW_URL}"`);
  });

  test("states unavailability with a reason and a safe external link, never an amount", () => {
    const markup = render(view(unavailable));
    const content = text(markup);
    expect(markup).toContain('data-balance-status="unavailable"');
    expect(content).toContain("Balance unavailable");
    expect(content).toContain("OpenAI does not provide the prepaid balance through its API.");
    expect(content).toContain("View balance in OpenAI Billing");
    expect(content).not.toMatch(/\$|0\.00|remaining/);
    expect(link(markup)).toContain(`href="${OPENAI_BILLING_OVERVIEW_URL}"`);
    expect(link(markup)).toContain('target="_blank"');
    expect(link(markup)).toContain('rel="noopener noreferrer"');
  });

  test("a reader that reported nothing is not described as a missing API", () => {
    const content = text(render(view({ ...unavailable, reason: "not_reported" })));
    expect(content).toContain("No balance was reported for this API key.");
    expect(content).not.toContain("does not provide");
  });

  test("a verified zero stays distinct from an unavailable balance", () => {
    const content = text(render(view({ ...available, remaining: 0 })));
    expect(content).toMatch(/\$0\.00 remaining/);
    expect(content).not.toContain("Balance unavailable");
  });
});

test("a balance on any other provider row is dropped by both readers", () => {
  const row = (provider: string) => ({ provider, label: provider, adapter: "openai-responses", observed: false, windows: [], accounts: [],
    passiveKeyLimits: [], extensions: { openaiPrepaidBalance: available } });
  const parsed = parseUnifiedQuotaSnapshot({ schema: UNIFIED_QUOTA_SCHEMA, generatedAt: NOW, passiveKeyLimits: [],
    providers: ["openai", "xai", "openai-apikey"].map(row) })!;
  expect(parsed.providers.filter(item => item.extensions?.openaiPrepaidBalance).map(item => item.provider)).toEqual(["openai-apikey"]);

  const reports = withOpenAiPrepaidBalance(freshQuotaReportsFromResponse([
    { provider: "xai", updatedAt: NOW, quota: { weeklyPercent: 10 } },
    { provider: "openai", updatedAt: NOW, quota: { weeklyPercent: 20 } },
  ]), available);
  expect(Object.keys(reports).filter(name => reports[name]!.openaiPrepaidBalance)).toEqual(["openai-apikey"]);
  expect(render(<ProviderCurrentQuota report={reports.openai} />)).not.toContain("openai-prepaid");
  expect(withOpenAiPrepaidBalance({}, { ...available, provider: "openai" })).toEqual({});
});

test("the shared US dollar format of other providers is unchanged", () => {
  expect(formatUsdBalance(20, "en")).toBe("US$20.00");
});

describe("provider workspace", () => {
  const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT", "fetch"] as const;
  let previous: Map<string, PropertyDescriptor | undefined>;
  let win: Window;
  let host: HTMLElement;
  let root: Root;
  let quotas: () => Promise<Response>;

  beforeEach(async () => {
    previous = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    win = new Window({ url: "http://localhost/" });
    const values: Record<(typeof globals)[number], unknown> = {
      document: win.document, window: win, navigator: win.navigator, localStorage: win.localStorage,
      sessionStorage: win.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true,
      fetch: async (input: RequestInfo | URL) => String(input).includes("/api/provider-quotas") ? await quotas() : Response.json({}),
    };
    for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
    host = document.createElement("div");
    document.body.append(host);
    root = (await import("react-dom/client")).createRoot(host);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    await win.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  async function mount(selectedName: string, quotaRefreshEpoch = 0): Promise<void> {
    await act(async () => {
      root.render(<LanguageProvider><ProviderWorkspaceShell
        providers={{
          "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", hasApiKey: true },
          xai: { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.x.ai/v1", hasApiKey: true },
        } as never}
        apiBase="" defaultProvider="openai-apikey" selectedName={selectedName} onSelect={() => {}} onAddProvider={() => {}}
        quotaRefreshEpoch={quotaRefreshEpoch}
        detail={(_item, data) => <ProviderCurrentQuota report={data.quotaReport} />}
      /></LanguageProvider>);
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  }
  const balance = () => host.querySelector('[data-quota-ext="openai-prepaid"]')?.textContent ?? "";

  test("the API response reaches the OpenAI API card, stays off other providers, and is not cached", async () => {
    quotas = async () => Response.json({ reports: [], openaiPrepaidBalance: { ...available, updatedAt: NOW - 45 * 60_000, organizationId: "org-shared" } });
    await mount("openai-apikey");
    expect(balance()).toContain("$12.34 remaining");
    expect(balance()).toMatch(/Updated 45\s?m(in)? ago/);
    expect(balance()).toContain("org-shared");
    expect(readSessionListCache("ocx.providers.quotas.v1:")).toEqual({});
    await mount("xai");
    expect(balance()).toBe("");
  });

  test.each([
    ["a network error", async () => { throw new TypeError("offline"); }],
    ["an HTTP error", async () => Response.json({ error: "fixture" }, { status: 500 })],
  ] as Array<[string, () => Promise<Response>]>)("%s clears the balance instead of keeping an old organization, and keeps the quota row", async (_label, failure) => {
    quotas = async () => Response.json({
      reports: [{ provider: "openai-apikey", updatedAt: Date.now(), quota: { weeklyPercent: 41, updatedAt: Date.now() } }],
      openaiPrepaidBalance: { ...unavailable, organizationId: "org-old" },
    });
    await mount("openai-apikey");
    expect(balance()).toContain("org-old");
    quotas = failure;
    await mount("openai-apikey", 1);
    expect(balance()).toBe("");
    expect(host.textContent).toContain("41% used");
  });
});

test("balance copy is translated in every locale with matching placeholders", () => {
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  const en = openAiBalanceCopy("en");
  for (const { code } of LOCALES) {
    const copy = openAiBalanceCopy(code);
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(placeholders(copy[key]), `${code}.${key}`).toEqual(placeholders(en[key]));
      if (code !== "en") expect(copy[key], `${code}.${key}`).not.toBe(en[key]);
    }
  }
});

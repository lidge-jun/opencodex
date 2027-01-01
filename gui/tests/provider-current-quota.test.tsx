import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../src/i18n/provider";
import { accountQuotaFromReport, currentAccountQuotaReport, type ProviderQuotaReportView } from "../src/provider-workspace/report";
import ProviderAccountQuota from "../src/components/provider-workspace/ProviderAccountQuota";
import ProviderCurrentQuota from "../src/components/provider-workspace/ProviderCurrentQuota";
import ProviderOverview from "../src/components/provider-workspace/ProviderOverview";
import ProviderUsage from "../src/components/provider-workspace/ProviderUsage";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const item: WorkspaceItem = { name: "openai", adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" };
const observedAt = Date.UTC(2026, 8, 5);
function poolReport(current: unknown = { weeklyPercent: 70, updatedAt: observedAt }): ProviderQuotaReportView {
  return {
    quota: { weeklyPercent: 20, updatedAt: observedAt + 60000 }, updatedAt: observedAt + 60000,
    aggregation: { kind: "capacity-weighted-v1", scope: "routable-known", presentation: "aggregate",
      excludedAccounts: 0, unknownPlanAccounts: 0, incomplete: false,
      currentAccount: { plan: "pro", quota: current },
    },
  };
}
const render = (node: ReactNode) => renderToStaticMarkup(<LanguageProvider>{node}</LanguageProvider>);

test("Mistral budget windows display unknown without a false zero", () => {
  const report = { quota: { updatedAt: observedAt, unknownBudgetWindows: [
    { label: "API budget (EDU)", resetAt: Date.UTC(2026, 11, 1) },
    { label: "Vibe budget (EDU)", resetAt: Date.UTC(2026, 11, 1) },
  ] } };
  const markup = render(<ProviderCurrentQuota report={report} />);
  expect(markup).toContain("API budget (EDU)");
  expect(markup).toContain("Vibe budget (EDU)");
  expect(markup).toContain("Quota unknown");
  expect(markup).not.toContain("100% left");
});

test("Mistral measured budgets use the existing quota renderer", () => {
  const report = { quota: { updatedAt: observedAt, customWindows: [
    { label: "API budget", displayLabel: "API budget (EUR 2.50 of EUR 20.00 used; EDU)", percent: 12.5, resetAt: Date.UTC(2026, 11, 1) },
    { label: "Vibe budget", displayLabel: "Vibe budget (EUR 0.20 of EUR 10.00 used; EDU)", percent: 2, resetAt: Date.UTC(2026, 11, 1) },
  ] } };
  const markup = render(<ProviderCurrentQuota report={report} />);
  expect(markup).toContain("API budget (EUR 2.50 of EUR 20.00 used; EDU)");
  expect(markup).toContain("Vibe budget (EUR 0.20 of EUR 10.00 used; EDU)");
  expect(markup).toContain("88% left");
  expect(markup).toContain("98% left");
});

test("current quota projection uses the account measurement and timestamp, never the aggregate", () => {
  const projected = currentAccountQuotaReport(poolReport());
  expect(accountQuotaFromReport(projected)?.weeklyPercent).toBe(70);
  expect(projected?.updatedAt).toBe(observedAt);
  expect(projected?.aggregation).toBeUndefined();
  const markup = render(<ProviderCurrentQuota report={poolReport()} />);
  expect(markup).toContain("Current account usage");
  expect(markup).toContain("30% left");
  expect(markup).not.toContain("80% left");
  expect(markup).not.toContain("Configured-weight pool estimate");
});

test("missing or malformed pool current data stays unknown instead of falling back to total capacity", () => {
  for (const report of [poolReport(null), { quota: { weeklyPercent: 20 }, aggregation: { unexpected: true } }]) {
    expect(accountQuotaFromReport(currentAccountQuotaReport(report))).toBeNull();
    const markup = render(<ProviderCurrentQuota report={report} />);
    expect(markup).toContain("No quota data for this provider.");
    expect(markup).not.toContain("80% left");
  }
});

test("Overview and Usage place the same current-account section after usage statistics", () => {
  const overview = render(<ProviderOverview item={item} usageTotals={{ requests: 12, totalTokens: 100 }} quotaReport={poolReport()} />);
  const usage = render(<ProviderUsage item={item} usageTotals={{ requests: 12, totalTokens: 100 }} quotaReport={poolReport()} />);
  for (const markup of [overview, usage]) {
    expect(markup).toContain("Current account usage");
    expect(markup).toContain("30% left");
    expect(markup).not.toContain("80% left");
  }
  expect(overview.indexOf('pws-overview-sidebar')).toBeLessThan(overview.indexOf('aria-label="Current account usage"'));
  expect(usage.indexOf('pws-usage-metrics')).toBeLessThan(usage.indexOf('aria-label="Current account usage"'));
});

test("an unobserved active passive row cannot inherit the previous account report", () => {
  const markup = render(<ProviderCurrentQuota
    report={{ observed: true, quota: { weeklyPercent: 75, updatedAt: observedAt } }}
    reading={{ quotaMode: "passive" }}
  />);
  expect(markup).toContain('data-quota-state="unobserved"');
  expect(markup).toContain("No usage observation yet.");
  expect(markup).not.toContain("25% left");
});

test("known current-account state overrides stale provider quota", () => {
  const report = { quota: { weeklyPercent: 75, updatedAt: observedAt } };
  for (const quotaMode of ["probe", "unsupported"] as const) {
    const markup = render(<ProviderCurrentQuota report={report} reading={{ quotaMode }} />);
    expect(markup).not.toContain("25% left");
  }
});

test("all-account and current sections preserve zero and credit-only readings", () => {
  const quota = { creditsUsd: { used: 12.5, limit: 50, remaining: 37.5, percent: 25 }, updatedAt: observedAt };
  const views = [
    <ProviderAccountQuota quotaMode="probe" quota={quota} />,
    <ProviderCurrentQuota reading={{ quotaMode: "probe", quota }} />,
    <ProviderOverview item={item} currentQuotaReading={{ quotaMode: "probe", quota }} />,
    <ProviderUsage item={item} currentQuotaReading={{ quotaMode: "probe", quota }} />,
  ];
  for (const view of views) expect(render(view)).toContain("US$37.50");
  const zero = render(<ProviderAccountQuota quotaMode="probe" quota={{ weeklyPercent: 0, updatedAt: observedAt }} />);
  expect(zero).toContain("100% left");
  expect(zero).toContain('data-quota-state="ready"');
});

test("unsupported, passive unobserved, explicit loading and failed last-good are distinct", () => {
  const quota = { weeklyPercent: 12, updatedAt: observedAt };
  const unsupported = render(<ProviderCurrentQuota reading={{ quotaMode: "unsupported", quota }} onRefreshQuota={async () => true} />);
  expect(unsupported).toContain("Quota lookup is not supported for this account.");
  expect(unsupported).not.toContain("88% left");
  expect(unsupported).not.toContain("Refresh quotas");
  expect(render(<ProviderAccountQuota quotaMode="passive" quotaPending />)).toContain('data-quota-state="unobserved"');
  expect(render(<ProviderAccountQuota quotaMode="probe" quotaPending />)).toContain('data-quota-state="pending"');
  const failed = render(<ProviderAccountQuota quotaMode="probe" quota={quota} quotaUnavailable />);
  expect(failed).toContain('data-quota-state="unavailable"');
  expect(failed).toContain("88% left");
  expect(failed).toContain("Quota updated");
});


test("safe account failure categories reach both current and all-account quota views", () => {
  const quota = { weeklyPercent: 12, updatedAt: observedAt };
  const reading = { quotaMode: "probe" as const, quota, quotaUnavailable: true, quotaFailure: "dns_failed" as const };
  for (const view of [<ProviderAccountQuota {...reading} />, <ProviderCurrentQuota reading={reading} />]) {
    const markup = render(view);
    expect(markup).toContain("The quota hostname could not be resolved.");
    expect(markup).toContain("88% left");
  }
  const unknown = render(<ProviderAccountQuota {...reading} quotaFailure={"private-error" as never} />);
  expect(unknown).not.toContain("private-error");
  expect(unknown).not.toContain("hostname");
  const recovered = render(<ProviderAccountQuota {...reading} quotaUnavailable={false} />);
  expect(recovered).not.toContain("hostname");
});

test("Kiro credit counts accompany the pooled percentage and the separate bonus bar", () => {
  const quota = { monthlyPercent: 25, updatedAt: observedAt, customWindows: [{ label: "Bonus credits", percent: 0 }],
    kiroCreditPools: { total: { used: 125.25, limit: 501 }, bonus: { used: 0, limit: 300 } } };
  const markup = render(<ProviderCurrentQuota report={{ quota }} />);
  expect(markup).toContain("75% left");
  expect(markup).toContain("125.25 / 501 Credits");
  expect(markup).toContain("0 / 300 Credits");
  expect(markup.match(/class="kiro-credit-pair"/g)).toHaveLength(2);
});

test("legacy or malformed credit data leaves the percentage alone", () => {
  for (const kiroCreditPools of [undefined, { total: { used: NaN, limit: 500 } }, { total: { used: 5, limit: 0 } }]) {
    const quota = { monthlyPercent: 45, updatedAt: observedAt, kiroCreditPools };
    const markup = render(<ProviderCurrentQuota report={{ quota }} />);
    expect(markup).toContain("55% left");
    expect(markup).not.toContain("kiro-credit-pair");
  }
});

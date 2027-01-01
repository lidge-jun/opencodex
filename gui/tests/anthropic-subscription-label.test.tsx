import CatalogAccountRow from "../src/components/provider-catalog/CatalogAccountRow";
import { buildAccountLoginStatus, buildAddModalAccountRows } from "../src/pages/provider-account-rows";
import type { ProvidersConfig } from "../src/pages/provider-auth";
import { en } from "../src/i18n/en";
import type { TFn } from "../src/i18n/translation-context";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { installDom } from "./helpers/dom-harness";
import { LanguageProvider } from "../src/i18n/provider";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import ProviderCurrentQuota from "../src/components/provider-workspace/ProviderCurrentQuota";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import type { OAuthAccountRow, AccountQuotaReading, ProviderAuthHandlers } from "../src/components/provider-workspace/types";

const handlers = { onLogin() {}, onLogout() {}, onSwitchAccount() {}, onReauth() {}, onRemoveAccount() {}, onEditAlias() {} } as unknown as ProviderAuthHandlers;

for (const provider of ["anthropic", "anthropic2"]) {
  for (const [plan, label] of [["pro", "Pro 1x"], ["max_5x", "Max 5x"], ["claude_max_20x", "Ultra"],
    ["ultra", "Ultra"], ["claude_future_42x", "claude_future_42x"], ["default_claude_ai", en["acctTable.unknownPlan"]]] as const) {
    test(`${provider} account shows ${label} and keeps identity out of rendered text`, async () => {
      const item = { name: provider, adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth",
        ...(provider === "anthropic2" ? { anthropicOAuthInstance: "anthropic2" } : {}) } as WorkspaceItem;
      const quota = { weeklyPercent: 37, updatedAt: Date.now(),
        ...(plan === "pro" ? { fiveHourPercent: 18 } : {}),
        ...(plan === "max_5x" ? { displayWindows: [{ label: "5h", percent: 18 },
          { label: "Fable", scope: "model" as const, percent: 71, weeklyAllowancePercent: 50 }] } : {}) };
      const accounts: OAuthAccountRow[] = [{ id: "synthetic-private-account", email: "private@example.test", active: true,
        plan, quotaMode: "probe", quota }];
      const dom = installDom({ lang: "en", fetch: (async () => Response.json({})) as typeof fetch });
      try {
        const { container } = await dom.mount(<LanguageProvider><ProviderAuthPanel item={item} apiBase=""
          authHandlers={handlers} accounts={accounts} oauth={{ loggedIn: true }} /></LanguageProvider>);
        const table = container.querySelector("table")!;
        expect(table.textContent).toContain(label);
        expect(table.textContent).not.toContain("default_claude_ai");
        expect(table.textContent).not.toContain("private@example.test");
        expect(table.textContent).not.toContain("synthetic-private-account");
        const bars = [...table.querySelectorAll('[role="progressbar"]')];
        expect(bars.map(bar => [bar.getAttribute("aria-label"), bar.getAttribute("aria-valuetext")])).toEqual([
          ...(["pro", "max_5x"].includes(plan) ? [[en["quota.fiveHourLimit"], "82% left"]] : []),
          [en["quota.weeklyLimit"], "63% left"],
          ...(plan === "max_5x" ? [["Fable", "29% left"]] : []),
        ]);
        expect(bars.every(bar => bar.closest("td") === bars[0]!.closest("td"))).toBe(true);
        expect(table.textContent?.includes(en["quota.notInEffect"])).toBe(plan === "max_5x");
      } finally { await dom.teardown(); }
    });
  }
}

test("current quota shows subscription even when the usage read is unavailable", () => {
  const reading = { planLabel: "Ultra", quotaMode: "probe", quotaUnavailable: true, quotaFailure: "rate_limited" } as AccountQuotaReading;
  const markup = renderToStaticMarkup(<LanguageProvider><ProviderCurrentQuota reading={reading} /></LanguageProvider>);
  expect(markup).toContain(">Ultra</span>");
  expect(markup).toContain("data-quota-state=\"unavailable\"");
});

test("same-account rows show distinct organization names as literal text and omit missing names", async () => {
  const item = { name: "anthropic", adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" } as WorkspaceItem;
  const shared = { accountLabel: "s***d@example.test", email: "shared@example.test" };
  const accounts: OAuthAccountRow[] = [
    { ...shared, id: "slot-a", active: true, organizationName: "Synthetic Team" },
    { ...shared, id: "slot-b", active: false, organizationName: "<strong>Research & Design</strong>" },
    { ...shared, id: "slot-c", active: false },
  ];
  const win = new Window();
  try {
    win.document.body.innerHTML = renderToStaticMarkup(
      <LanguageProvider><ProviderAuthPanel item={item} apiBase="" authHandlers={handlers} accounts={accounts} oauth={{ loggedIn: true }} /></LanguageProvider>,
    );
    const rows = [...win.document.querySelectorAll(".aqt-row")];
    expect(rows.map(row => row.querySelector(".aqt-account-label")?.textContent)).toEqual(accounts.map(() => shared.accountLabel));
    expect(rows.map(row => row.querySelector(".aqt-account-organization")?.textContent)).toEqual([
      "Synthetic Team", "<strong>Research & Design</strong>", undefined,
    ]);
    expect(rows[1]?.querySelector("strong")).toBeNull();
    expect(rows[2]?.querySelector(".aqt-account-organization")).toBeNull();
  } finally { await win.happyDOM.close(); }
});

for (const [provider, adapter, marked, privateIdentity] of [
  ["anthropic", "anthropic", false, true], ["anthropic2", "anthropic", true, true],
  ["anthropic2", "openai-chat", false, false], ["cursor", "cursor", false, false],
] as const) {
  test(`catalog account status keeps ${provider}/${adapter} identity policy`, () => {
    const config = { port: 0, defaultProvider: provider, providers: { [provider]: {
      adapter, baseUrl: "https://example.test", authMode: "oauth", ...(marked ? { anthropicOAuthInstance: "anthropic2" } : {}),
    } } } as ProvidersConfig;
    const source = { [provider]: { loggedIn: true, email: "catalog-private@example.test" } };
    const status = buildAccountLoginStatus(config, source);
    const t = ((key: keyof typeof en) => en[key]) as TFn;
    const row = buildAddModalAccountRows(config, [provider], t)[0]!;
    const markup = renderToStaticMarkup(<LanguageProvider><CatalogAccountRow row={row} status={status[provider]} busyProvider={null} loginHint={null} /></LanguageProvider>);
    expect(markup.includes("catalog-private@example.test")).toBe(!privateIdentity);
    expect(source[provider]!.email).toBe("catalog-private@example.test");
    if (privateIdentity) expect(markup).toContain(en["modal.accountLoggedIn"]);
  });
}

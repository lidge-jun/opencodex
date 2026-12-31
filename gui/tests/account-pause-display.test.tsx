import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { Window } from "happy-dom";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import { CodexAccountPoolCards } from "../src/components/codex-account-pool-cards";
import type { ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import type { OAuthAccount } from "../src/hooks/useProviderAccountPools";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import { I18nContext, DICTS, interpolate, LOCALES, type Locale, type TFn } from "../src/i18n/translation-context";
import { formatAccountPauseTooltip } from "../src/account-pause-display";
import { ACCOUNT_PAUSE_REASONS } from "../../src/types/account-auto-pause";

const details = { reason: "subscription_expired", pausedAt: Date.UTC(2026, 0, 15, 13, 42) };
const translator = (locale: Locale): TFn => (key, vars) => interpolate(DICTS[locale][key], vars);
const handlers = {
  onLogin() {}, onLogout() {}, onReauth() {}, onSwitchAccount() {}, onPauseAccount() {},
  onRemoveAccount() {}, onAddApiKey: async () => true, onSwitchApiKey() {}, onRemoveApiKey() {}, onEditAlias() {},
} satisfies ProviderAuthHandlers;

function render(node: ReactNode, locale: Locale) {
  const win = new Window();
  win.document.body.innerHTML = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale, setLocale() {}, t: translator(locale) }}>{node}</I18nContext.Provider>,
  );
  return win;
}

test.each(LOCALES)("all pause reasons and partial-success copy exist in $code", ({ code }) => {
  const t = translator(code);
  for (const reason of ACCOUNT_PAUSE_REASONS) {
    const text = formatAccountPauseTooltip(t, code, { ...details, reason });
    expect(text).toContain(new Date(details.pausedAt).toLocaleString(code));
    expect(text).not.toContain(reason);
    expect(text).not.toStartWith(`${t("codexAuth.paused")} ·`);
  }
  expect(DICTS[code]["prov.keyResumedSwitchFailed"].length).toBeGreaterThan(20);
});

test.each(["fr", "ko"] as const)("provider OAuth and key tooltips use the app locale %s", locale => {
  const t = translator(locale);
  const expected = `${t("accountPause.reason.subscriptionExpired")} · ${new Date(details.pausedAt).toLocaleString(locale)}`;
  for (const authMode of ["oauth", "key"] as const) {
    const item = { name: "fixture", authMode, adapter: "openai", hasApiKey: authMode === "key" } as WorkspaceItem;
    const win = render(<ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: true }} authHandlers={handlers}
      accounts={[{ id: "account-fixture", alias: "Reserve account", active: false, paused: true, pauseDetails: details }]}
      keys={[{ id: "key-fixture", label: "Reserve key", masked: "****", active: false, disabled: true, pauseDetails: details }]} />, locale);
    try {
      // OAuth accounts render in the quota table (pause tooltip on the account button); key rows keep the badge.
      const tooltipHost = authMode === "oauth" ? ".aqt-account-main[title]" : ".badge-muted[title]";
      expect(win.document.querySelector(tooltipHost)?.getAttribute("title")).toBe(expected);
      if (authMode === "key") {
        expect(win.document.querySelector(".pwi-auth-row-main")?.getAttribute("aria-label"))
          .toBe(`${t("pws.resumeAndActivateKey")} — Reserve key`);
      }
    } finally { void win.happyDOM.close(); }
  }
});

const appealHref = "https://forms.gle/appeal-fixture";

test("the banned quota row shows only the display fields from the OAuth pause response", () => {
  const account = {
    id: "banned-account-fixture",
    alias: "Banned account fixture",
    active: false,
    paused: true,
    pauseDetails: { ...details, reason: "account_permission_denied" },
    pauseEvidence: {
      message: "This service has been disabled in this account for violation of Terms of Service.",
      statusCode: 403,
      appealUrl: appealHref,
      appealText: "Request a review",
    },
  } satisfies OAuthAccount;
  const item = { name: "google-antigravity", authMode: "oauth", adapter: "google" } as WorkspaceItem;
  const win = render(<ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: true }} authHandlers={handlers}
    accounts={[account]} />, "en");

  try {
    const row = win.document.querySelector('[data-testid="account-quota-table"] tbody')!;
    const notice = row.querySelector("details")!;
    notice.open = true;
    expect(Array.from(notice.children, child => child.textContent)).toEqual([
      DICTS.en["acctTable.bannedRow"] + DICTS.en["acctTable.bannedReason"],
      account.pauseEvidence.message,
      new Date(account.pauseDetails.pausedAt).toLocaleString() + " · HTTP 403",
    ]);
    const link = row.querySelector("a");
    expect(link?.textContent).toBe(account.pauseEvidence.appealText);
    expect(link?.getAttribute("href")).toBe(appealHref);
    expect(row.textContent).not.toContain(account.id);
    expect(row.textContent).not.toContain(account.pauseDetails.reason);
    expect(row.textContent).not.toContain(appealHref);
  } finally { void win.happyDOM.close(); }
});

function renderAppeal(locale: Locale, appealText?: string, paused = true, appealUrl = appealHref) {
  const item = { name: "google-antigravity", authMode: "oauth", adapter: "google" } as WorkspaceItem;
  return render(<ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: true }} authHandlers={handlers}
    accounts={[{ id: "account-fixture", alias: "Appeal fixture", active: false, paused, pauseDetails: details,
      pauseEvidence: { statusCode: 403, appealUrl, appealText } }]} />, locale);
}

test.each(LOCALES)("paused OAuth details show the translated appeal action in $code", ({ code }) => {
  const win = renderAppeal(code, "<b>Invalid vendor label</b>");
  try {
    const link = win.document.querySelector(`.aqt-detail a[href="${appealHref}"]`);
    expect(link?.textContent).toBe(DICTS[code]["accountPause.submitAppeal"]);
    expect(link?.textContent?.trim()).toBeTruthy();
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.closest("button")).toBeNull();
  } finally { void win.happyDOM.close(); }
});

test("paused OAuth details use a plain vendor label and omit links on resumed rows or unsafe URLs", () => {
  for (const [paused, url, expected] of [
    [true, appealHref, "Request a review"],
    [false, appealHref, undefined],
    [true, "javascript:void(0)", undefined],
  ] as const) {
    const win = renderAppeal("en", "Request a review", paused, url);
    try {
      expect(win.document.querySelector(".aqt-detail a")?.textContent).toBe(expected);
    } finally { void win.happyDOM.close(); }
  }
});

test("API-key pool rows render dedicated Pause and Resume buttons when onPauseApiKey is supplied", () => {
  const locale = "en";
  const t = translator(locale);
  const item = { name: "google-vertex", authMode: "key", adapter: "google", hasApiKey: true } as WorkspaceItem;
  const win = render(<ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: false }}
    authHandlers={{ ...handlers, onPauseApiKey() {} }}
    keys={[
      { id: "k1", label: "Primary Vertex", masked: "AIza****1111", active: true, disabled: false },
      { id: "k2", label: "Backup Vertex", masked: "AIza****2222", active: false, disabled: true, pauseDetails: details },
    ]} />, locale);
  try {
    const buttons = Array.from(win.document.querySelectorAll("button")).map(btn => btn.getAttribute("aria-label")).filter(Boolean);
    expect(buttons).toContain(`${t("codexAuth.pause")} — Primary Vertex`);
    expect(buttons).toContain(`${t("codexAuth.resume")} — Backup Vertex`);
    expect(buttons).toContain(`${t("pws.resumeAndActivateKey")} — Backup Vertex`);
    expect(win.document.body.textContent).toContain(t("pws.accountPausedHint"));
  } finally { void win.happyDOM.close(); }
});

test("API-key pool rows display switching badge and disable buttons when switchingAccountId matches", () => {
  const locale = "en";
  const t = translator(locale);
  const item = { name: "google-vertex", authMode: "key", adapter: "google", hasApiKey: true } as WorkspaceItem;
  const win = render(<ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: false }}
    authHandlers={{ ...handlers, onPauseApiKey() {} }}
    switchingAccountId="k2"
    keys={[
      { id: "k1", label: "Primary Vertex", masked: "AIza****1111", active: true, disabled: false },
      { id: "k2", label: "Backup Vertex", masked: "AIza****2222", active: false, disabled: true, pauseDetails: details },
    ]} />, locale);
  try {
    expect(win.document.body.textContent).toContain(t("pws.accountSwitching"));
    const buttons = Array.from(win.document.querySelectorAll(".pwi-auth-row button"));
    expect(buttons.every(btn => btn.hasAttribute("disabled"))).toBe(true);
  } finally { void win.happyDOM.close(); }
});

test("Codex tooltip shares the translated reason and app locale date", () => {
  const locale = "fr";
  const t = translator(locale);
  const noop = () => {};
  const win = render(<CodexAccountPoolCards
    pool={[{ id: "fixture", email: "fixture@example.test", isMain: false, paused: true, pauseDetails: details,
      priority: 0, autoSwitchThresholdOverride: null, hasCredential: true, quota: null }]}
    activeId={null} accountModeState={null} switchActionLabel="Switch" threshold={0}
    onOpenReset={noop} onSwitch={noop} onTogglePause={noop} pauseUpdatingId={null} pauseBusy={false}
    onPriorityChange={noop} priorityUpdatingId={null} onAutoSwitchThresholdChange={async () => true}
    autoSwitchDisabled={false} switchingId={null} onUnpin={noop} onReauth={noop} onEditAlias={noop} onRemove={noop}
  />, locale);
  try {
    expect(win.document.querySelector(".badge-muted[title]")?.getAttribute("title"))
      .toBe(`${t("accountPause.reason.subscriptionExpired")} · ${new Date(details.pausedAt).toLocaleString(locale)}`);
  } finally { void win.happyDOM.close(); }
});

test("unknown display reasons use a translated pause label", () => {
  expect(formatAccountPauseTooltip(translator("ko"), "ko", { reason: "future_reason", pausedAt: NaN }))
    .toBe(DICTS.ko["codexAuth.paused"]);
});

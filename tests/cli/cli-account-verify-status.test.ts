import { describe, expect, test } from "bun:test";
import { cmdAccount, formatAccountTable, type AccountDeps } from "../../src/cli/account";
import { codexUsageLimitResetAt, isCodexAccountHeldForCredits } from "../../src/codex/account-credit-use";
import type { StoredAccountQuota } from "../../src/codex/quota-types";
import type { OcxConfig } from "../../src/types";

/**
 * The verify_account STATUS rendering.
 *
 * Kept out of the `#180` matrix file because that one sits at its file-size ratchet cap; the
 * rendering assertion needs no harness beyond formatAccountTable.
 */
describe("ocx account CLI verify status", () => {
  test("verify_account reauth renders a distinct STATUS from a dead credential", () => {
    const table = formatAccountTable([
      { provider: "google-antigravity", type: "oauth", id: "bad", label: "bad", active: false, needsReauth: true, needsReauthReason: "verify_account" },
      { provider: "google-antigravity", type: "oauth", id: "dead", label: "dead", active: false, needsReauth: true },
    ]);

    const [, badLine, deadLine] = table.split("\n");
    expect(badLine).toMatch(/needs-reauth\(verify\)$/);
    expect(deadLine).toMatch(/needs-reauth$/);
    expect(deadLine).not.toContain("(verify)");
  });

  test("a tos_violation suspension renders its own STATUS", () => {
    const table = formatAccountTable([
      { provider: "google-antigravity", type: "oauth", id: "tos", label: "tos", active: false, needsReauth: true, needsReauthReason: "verify_account", needsReauthCause: "tos_violation" },
    ]);
    expect(table.split("\n")[1]).toMatch(/needs-reauth\(tos\)$/);
  });

  test("active future-reset full windows mark accounts unavailable(quota-exhausted) while missing-reset full windows use quota-window-full", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const future = now + 3_600_000;
    const freshObserved = now - 60_000;
    const staleObserved = now - 10 * 60_000;
    const table = formatAccountTable([
      { provider: "anthropic", type: "oauth", id: "wk_out", label: "wk-out", active: true, quota: { fiveHourPercent: 0, weeklyPercent: 100, weeklyResetAt: future } },
      { provider: "anthropic", type: "oauth", id: "short_out", label: "5h-out", active: false, quota: { fiveHourPercent: 100, fiveHourResetAt: future, weeklyPercent: 25 } },
      { provider: "anthropic", type: "oauth", id: "no_reset", label: "no-reset", active: false, quota: { fiveHourPercent: 0, weeklyPercent: 100 } },
      { provider: "openai", type: "codex", id: "codex_fresh_burst", label: "codex-burst", active: false, quota: { shortPercent: 100, shortObservedAt: freshObserved, weeklyPercent: 20 } },
      { provider: "openai", type: "codex", id: "codex_stale_burst", label: "codex-stale", active: false, quota: { shortPercent: 100, shortObservedAt: staleObserved, weeklyPercent: 20 } },
    ], true, now);
    const [, wkOut, shortOut, noReset, codexFresh, codexStale] = table.split("\n");
    expect(wkOut).toContain("active unavailable(quota-exhausted)");
    expect(shortOut).toContain("unavailable(quota-exhausted)");
    expect(noReset).toContain("quota-window-full");
    expect(noReset).not.toContain("unavailable(quota-exhausted)");
    expect(codexFresh).toContain("unavailable(quota-exhausted)");
    expect(codexStale).toContain("quota-window-full");
    expect(codexStale).not.toContain("unavailable(quota-exhausted)");
  });

  test("reset-in-the-past 100% windows stop marking Codex and OAuth rows unavailable or full", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const past = now - 60_000;
    const pastSeconds = Math.floor(past / 1000);
    const table = formatAccountTable([
      { provider: "openai", type: "codex", id: "codex_wk_past", label: "codex-wk-past", plan: "plus", active: true, quota: { shortPercent: 10, weeklyPercent: 100, weeklyResetAt: pastSeconds } },
      { provider: "openai", type: "codex", id: "codex_5h_past", label: "codex-5h-past", plan: "plus", active: false, quota: { shortPercent: 100, shortResetAt: past, weeklyPercent: 10 } },
      { provider: "openai", type: "codex", id: "codex_mo_past", label: "codex-mo-past", plan: "go", active: false, quota: { shortPercent: 10, monthlyPercent: 100, monthlyResetAt: past } },
      { provider: "anthropic", type: "oauth", id: "oauth_wk_past", label: "oauth-wk-past", active: true, quota: { fiveHourPercent: 0, weeklyPercent: 100, weeklyResetAt: past } },
    ], true, now);
    for (const line of table.split("\n").slice(1)) {
      expect(line).not.toContain("unavailable(quota-exhausted)");
      expect(line).not.toContain("quota-window-full");
    }
  });

  test("overage enabled masks exhaustion only when balance is not known empty (aligned with GUI)", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const future = now + 3_600_000;
    const table = formatAccountTable([
      { provider: "openai", type: "codex", id: "overage_unobserved", label: "unobserved", active: false, creditsAfterLimit: true, quota: { shortPercent: 100, shortResetAt: future } },
      { provider: "openai", type: "codex", id: "overage_funded", label: "funded", active: false, creditsAfterLimit: true, credits: { hasCredits: true, balance: "12.50" }, quota: { shortPercent: 100, shortResetAt: future } },
      { provider: "openai", type: "codex", id: "overage_zero_bal", label: "zero-bal", active: false, creditsAfterLimit: true, credits: { hasCredits: true, balance: "0.00" }, quota: { shortPercent: 100, shortResetAt: future } },
      { provider: "openai", type: "codex", id: "overage_no_credits", label: "no-credits", active: false, creditsAfterLimit: true, credits: { hasCredits: false }, quota: { weeklyPercent: 100, weeklyResetAt: future } },
      { provider: "openai", type: "codex", id: "overage_capped", label: "capped", active: false, creditsAfterLimit: true, credits: { hasCredits: true, balance: "5.00", overageLimitReached: true }, quota: { weeklyPercent: 100, weeklyResetAt: future } },
      { provider: "openai", type: "codex", id: "overage_quota_zero", label: "quota-zero", active: false, creditsAfterLimit: true, quota: { weeklyPercent: 100, weeklyResetAt: future, credits: { hasCredits: true, balance: 0, observedAt: now } } },
      { provider: "anthropic", type: "oauth", id: "overage_usd_empty", label: "usd-empty", active: false, creditsAfterLimit: true, quota: { fiveHourPercent: 100, fiveHourResetAt: future, creditsUsd: { used: 20, limit: 20, remaining: 0, percent: 100 } } },
    ], true, now);
    const [, unobserved, funded, zeroBal, noCredits, capped, quotaZero, usdEmpty] = table.split("\n");
    expect(unobserved).toContain("paid-credits: on");
    expect(unobserved).not.toContain("unavailable(quota-exhausted)");
    expect(funded).toContain("paid-credits: on");
    expect(funded).not.toContain("unavailable(quota-exhausted)");
    for (const emptyRow of [zeroBal, noCredits, capped, quotaZero, usdEmpty]) {
      expect(emptyRow).toContain("unavailable(quota-exhausted)");
      expect(emptyRow).toContain("paid-credits: on");
    }
  });

  test("30-day-only weekly exclusion stays scoped to Codex plans and vendor custom windows stay out of CLI unavailability", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const future = now + 3_600_000;
    const table = formatAccountTable([
      { provider: "openai", type: "codex", id: "codex_go_ok", label: "go-ok", plan: "go", active: false, quota: { shortPercent: 20, weeklyPercent: 100, weeklyResetAt: future, monthlyPercent: 15, monthlyResetAt: future } },
      { provider: "openai", type: "codex", id: "codex_go_mo_out", label: "go-mo-out", plan: "go", active: false, quota: { shortPercent: 20, monthlyPercent: 100, monthlyResetAt: future } },
      { provider: "anthropic", type: "oauth", id: "oauth_free_wk_out", label: "oauth-free", plan: "free", active: false, quota: { fiveHourPercent: 20, weeklyPercent: 100, weeklyResetAt: future } },
      { provider: "anthropic", type: "oauth", id: "vendor_custom_only", label: "vendor-custom", active: false, quota: { fiveHourPercent: 10, weeklyPercent: 20, customWindows: [{ label: "Opus", percent: 100, resetAt: future, scope: "model" }] } },
    ], true, now);
    const [, codexGoOk, codexGoMoOut, oauthFreeWkOut, vendorCustomOnly] = table.split("\n");
    expect(codexGoOk).not.toContain("unavailable(quota-exhausted)");
    expect(codexGoOk).not.toContain("quota-window-full");
    expect(codexGoMoOut).toContain("unavailable(quota-exhausted)");
    expect(oauthFreeWkOut).toContain("unavailable(quota-exhausted)");
    expect(vendorCustomOnly).not.toContain("unavailable(quota-exhausted)");
    expect(vendorCustomOnly).not.toContain("quota-window-full");
  });

  test("CLI display status does not alter Codex routing eligibility predicates", () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const past = now - 60_000;
    const future = now + 3_600_000;
    const expiredWeekly: StoredAccountQuota = { weeklyPercent: 100, weeklyResetAt: past, updatedAt: now - 120_000 };
    const activeWeekly: StoredAccountQuota = { weeklyPercent: 100, weeklyResetAt: future, updatedAt: now };
    const fundedOverage: StoredAccountQuota = {
      weeklyPercent: 100,
      weeklyResetAt: future,
      credits: { hasCredits: true, balance: 10, observedAt: now },
      updatedAt: now,
    };
    const emptyOverage: StoredAccountQuota = {
      weeklyPercent: 100,
      weeklyResetAt: future,
      credits: { hasCredits: true, balance: 0, observedAt: now },
      updatedAt: now,
    };

    // Calling CLI formatting on the same observations must keep routing eligibility identical.
    formatAccountTable([
      { provider: "openai", type: "codex", id: "acct_a", label: "a", active: true, quota: expiredWeekly },
      { provider: "openai", type: "codex", id: "acct_b", label: "b", active: false, creditsAfterLimit: true, quota: emptyOverage },
    ], true, now);

    expect(codexUsageLimitResetAt(expiredWeekly, "plus", now)).toBeUndefined();
    expect(codexUsageLimitResetAt(activeWeekly, "plus", now)).toBe(future);
    expect(isCodexAccountHeldForCredits({ creditCodexAccountIds: ["acct_b"] }, "acct_b", fundedOverage, "plus", now)).toBe(false);
    expect(isCodexAccountHeldForCredits({ creditCodexAccountIds: ["acct_b"] }, "acct_b", emptyOverage, "plus", now)).toBe(true);
  });

  test("ocx account list --quota projects Codex credits and renders unavailable(quota-exhausted) when overage balance is empty", async () => {
    const future = Date.now() + 3_600_000;
    const h = listingHarness([
      {
        id: "acct_empty",
        email: "e***@example.com",
        plan: "plus",
        creditsAfterLimit: true,
        credits: { hasCredits: true, balance: "0" },
        quota: { weeklyPercent: 100, weeklyResetAt: future },
      },
    ]);
    const listHuman = await h.run(["list", "openai", "--quota"]);
    expect(listHuman.code).toBe(0);
    expect(listHuman.stdout).toContain("unavailable(quota-exhausted)");
    expect(listHuman.stdout).toContain("paid-credits: on");
  });

  test("default list openai and current openai report cached Codex exhaustion without changing columns, JSON shape, or refresh behavior", async () => {
    const future = Date.now() + 3_600_000;
    const seenUrls: string[] = [];
    const deps = (accounts: Record<string, unknown>[]): AccountDeps => ({
      baseUrl: "http://127.0.0.1:10100",
      loadConfigImpl: () => ({
        port: 10100, defaultProvider: "openai",
        providers: {
          openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
        },
      }) as OcxConfig,
      fetchImpl: (async (url) => {
        seenUrls.push(String(url));
        const path = new URL(String(url)).pathname;
        if (path === "/api/codex-auth/active") return Response.json({ activeCodexAccountId: accounts[0]?.id ?? null });
        return Response.json({ accounts });
      }) as typeof fetch,
    });
    const runWith = async (accounts: Record<string, unknown>[], args: string[]) => {
      const stdout: string[] = [];
      const originalLog = console.log;
      console.log = (...values: unknown[]) => { stdout.push(values.join(" ")); };
      try { return { code: await cmdAccount(args, deps(accounts)), stdout: stdout.join("\n") }; }
      finally { console.log = originalLog; }
    };

    const fullAccount = {
      id: "acct_full",
      plan: "plus",
      active: true,
      quota: { weeklyPercent: 100, weeklyResetAt: future },
      quotaRefresh: { status: "ok" },
    };

    const listDefault = await runWith([fullAccount], ["list", "openai"]);
    expect(listDefault.code).toBe(0);
    expect(listDefault.stdout.split("\n")[0]).not.toContain("QUOTA");
    expect(listDefault.stdout).toContain("selected unavailable(quota-exhausted)");

    const currentDefault = await runWith([fullAccount], ["current", "openai"]);
    expect(currentDefault.code).toBe(0);
    expect(currentDefault.stdout.split("\n")[0]).not.toContain("QUOTA");
    expect(currentDefault.stdout).toContain("selected unavailable(quota-exhausted)");

    const listJson = await runWith([fullAccount], ["list", "openai", "--json"]);
    expect(listJson.code).toBe(0);
    const listRow = JSON.parse(listJson.stdout).accounts[0];
    expect(listRow).not.toHaveProperty("quota");
    expect(listRow).not.toHaveProperty("quotaRefresh");

    const currentJson = await runWith([fullAccount], ["current", "openai", "--json"]);
    expect(currentJson.code).toBe(0);
    const currentRow = JSON.parse(currentJson.stdout).account;
    expect(currentRow).not.toHaveProperty("quota");
    expect(currentRow).not.toHaveProperty("quotaRefresh");

    expect(seenUrls.some(url => url.includes("refresh=1"))).toBe(false);

    const expiredAccount = {
      id: "acct_expired",
      plan: "plus",
      active: true,
      quota: { weeklyPercent: 100, weeklyResetAt: Date.now() - 60_000 },
    };
    const expiredList = await runWith([expiredAccount], ["list", "openai"]);
    const expiredCurrent = await runWith([expiredAccount], ["current", "openai"]);
    expect(expiredList.stdout).not.toContain("unavailable(quota-exhausted)");
    expect(expiredList.stdout).not.toContain("quota-window-full");
    expect(expiredCurrent.stdout).not.toContain("unavailable(quota-exhausted)");
    expect(expiredCurrent.stdout).not.toContain("quota-window-full");
  });
});

function listingHarness(accounts: Record<string, unknown>[] = [], profiles: Record<string, unknown>[] = []) {
  const methods: string[] = [];
  const deps: AccountDeps = {
    baseUrl: "http://127.0.0.1:10100",
    loadConfigImpl: () => ({
      port: 10100, defaultProvider: "openai",
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
        anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
        openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", authMode: "key" },
      },
    }) as OcxConfig,
    fetchImpl: (async (url, init) => {
      methods.push(init?.method ?? "GET");
      const path = new URL(String(url)).pathname;
      const body = path === "/api/codex-auth/active" ? { activeCodexAccountId: accounts[0]?.id ?? null }
        : path === "/api/oauth/providers" ? { providers: ["anthropic"] }
        : path === "/api/providers/keys" ? { keys: [] }
        : path === "/api/native-main-profiles" ? { effectiveCodexHome: "/sandbox/codex", activeProfileId: null, profiles }
        : { accounts, activeAccountId: accounts[0]?.id ?? null };
      return Response.json(body);
    }) as typeof fetch,
  };
  return {
    methods,
    async run(args: string[]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const originalLog = console.log;
      const originalError = console.error;
      console.log = (...values: unknown[]) => { stdout.push(values.join(" ")); };
      console.error = (...values: unknown[]) => { stderr.push(values.join(" ")); };
      try { return { code: await cmdAccount(args, deps), stdout: stdout.join("\n"), stderr: stderr.join("\n") }; }
      finally { console.log = originalLog; console.error = originalError; }
    },
  };
}

describe("ocx account listing health and next actions", () => {
  test.each(["openai", "anthropic"])("%s list/current preserve bounded health and targeted reauth without server text", async provider => {
    const h = listingHarness([{
      id: "acct_1", email: "a***@example.com", active: true, healthLabel: "Reauthentication required",
      healthSummary: "PRIVATE_SERVER_SENTINEL", healthAction: "PRIVATE_SERVER_SENTINEL",
      accessToken: "PRIVATE_SERVER_SENTINEL", refreshToken: "PRIVATE_SERVER_SENTINEL",
    }]);
    for (const sub of ["list", "current"]) {
      const json = await h.run([sub, provider, "--json"]);
      expect(json.code).toBe(0);
      const data = JSON.parse(json.stdout);
      const row = sub === "list" ? data.accounts[0] : data.account;
      expect(row.health).toBe("Reauthentication required");
      expect(row.healthAction).toBe(`ocx account reauth ${provider} --id acct_1`);
      expect(row.email).toBe("a***@example.com");
      expect(json.stdout).not.toContain("PRIVATE_SERVER_SENTINEL");
      const human = await h.run([sub, provider]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain(`Next: ocx account reauth ${provider} --id acct_1`);
      expect(human.stdout).not.toContain("PRIVATE_SERVER_SENTINEL");
    }
    expect(h.methods.every(method => method === "GET")).toBe(true);
  });

  test.each([
    ["openai", "__main__", "Reauthentication required", "ocx account main reauth --device"],
    ["anthropic", "acct_1", "Verification required", "Verify the account with the provider in a browser"],
    ["google-antigravity", "acct_1", "Account suspended", "appeal with the provider before running: ocx account reauth google-antigravity --id acct_1"],
    ["anthropic", "acct_1", "Credential conflict", "only one proxy process"],
    ["openai", "acct_1", "Validation pending", "click Refresh quotas in the dashboard Codex account pool"],
  ])("%s %s %s keeps recovery states distinct", async (provider, id, healthLabel, action) => {
    const result = await listingHarness([{ id, healthLabel }]).run(["list", provider, "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).accounts[0].healthAction).toContain(action);
  });

  test("unrecognized health text is omitted and unsafe selectors are never copied into commands", async () => {
    const h = listingHarness([
      { id: "acct_1", healthLabel: "PRIVATE_SERVER_SENTINEL", healthAction: "PRIVATE_SERVER_SENTINEL" },
      { id: "acct_2", healthLabel: "Healthy", healthAction: "PRIVATE_SERVER_SENTINEL" },
      { id: "$(unsafe)", healthLabel: "Refresh failed" },
    ]);
    const result = await h.run(["list", "openai", "--json"]);
    expect(result.code).toBe(0);
    const rows = JSON.parse(result.stdout).accounts;
    expect(rows[0].health).toBeUndefined();
    expect(rows[0].healthAction).toBeUndefined();
    expect(rows[1].health).toBe("Healthy");
    expect(rows[1].healthAction).toBeUndefined();
    expect(rows[2].healthAction).toBe("ocx help account reauth");
    expect(result.stdout).not.toContain("PRIVATE_SERVER_SENTINEL");
  });

  test.each(["acct\nNext: forged", "acct\u001b[2Jx", "$(unsafe)"])("human recovery line never echoes an unsafe id %j", async id => {
    const h = listingHarness([{ id, healthLabel: "Reauthentication required" }]);
    const human = await h.run(["list", "openai"]);
    expect(human.code).toBe(0);
    const recovery = human.stdout.split("\n").filter(line => line.includes("Next: ocx help account reauth"));
    expect(recovery).toEqual(["openai <unprintable id>: reauthentication required. Next: ocx help account reauth"]);
  });

  test.each([true, false, undefined, "true"])("paid-credit consent %s is read back without coercion or writes", async creditsAfterLimit => {
    const h = listingHarness([{ id: "acct_1", creditsAfterLimit }]);
    for (const sub of ["list", "current"]) {
      const json = await h.run([sub, "openai", "--json"]);
      expect(json.code).toBe(0);
      const data = JSON.parse(json.stdout);
      const row = sub === "list" ? data.accounts[0] : data.account;
      expect(row.creditsAfterLimit).toBe(typeof creditsAfterLimit === "boolean" ? creditsAfterLimit : undefined);
      const human = await h.run([sub, "openai"]);
      expect(human.stdout.includes("paid-credits: on")).toBe(creditsAfterLimit === true);
    }
    expect(h.methods.every(method => method === "GET")).toBe(true);
  });

  test.each([
    ["openai", "Next: ocx account login openai"],
    ["anthropic", "Next: ocx account login anthropic"],
    ["openrouter", "Next: ocx account add-key openrouter (pipe the key from a human-controlled stdin source; see ocx help account add-key)"],
    [undefined, "Next: ocx account login <provider> (see ocx help account login)"],
  ])("empty %s listing supplies onboarding in human output and JSON notes", async (provider, next) => {
    const h = listingHarness();
    const args = provider ? ["list", provider] : ["list"];
    const human = await h.run(args);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(/no stored accounts or keys/i);
    expect(human.stdout).toContain(next!);
    const json = await h.run([...args, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).accounts).toEqual([]);
    expect(JSON.parse(json.stdout).notes).toContain(next);
    expect(h.methods.every(method => method === "GET")).toBe(true);
  });

  test("native profile rows stay aligned after a Korean label", async () => {
    const h = listingHarness([], [
      { id: "p1", label: "회사 계정", identityHint: "account-12345678", state: "active" },
      { id: "p2", label: "personal", identityHint: "account-87654321", state: "inactive" },
    ]);
    const human = await h.run(["main", "list"]);
    expect(human.code).toBe(0);
    const [header, ...rows] = human.stdout.split("\n");
    const column = (line: string, text: string) => Bun.stringWidth(line.slice(0, line.indexOf(text)));
    expect(rows.map(row => column(row, "account-"))).toEqual([column(header!, "IDENTITY"), column(header!, "IDENTITY")]);
  });

  test("empty native profile list names the register step that add needs first", async () => {
    const h = listingHarness();
    const human = await h.run(["main", "list"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("No native main login profiles registered.\nNext: ocx account main register, then ocx account main add for another login");
    const json = await h.run(["main", "list", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      effectiveCodexHome: "/sandbox/codex", activeProfileId: null, profiles: [],
      notes: ["No native main login profiles registered.", "Next: ocx account main register, then ocx account main add for another login"],
    });
    expect(h.methods.every(method => method === "GET")).toBe(true);
  });
});

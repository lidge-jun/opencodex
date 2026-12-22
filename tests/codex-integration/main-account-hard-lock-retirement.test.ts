import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import {
  applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, getAccountQuota, getMainPolicyQuota, hasCurrentMainShortWindowAbsence,
  parseMainPolicyUsageQuota, parseUsageQuota, setAccountQuotaFromParsed, type WhamUsageResponse,
} from "../../src/codex/quota";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const account = "retirement-main-fixture";
const weekly = { used_percent: 0, limit_window_seconds: 604_800 };
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-main-retirement-"));
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  clearMainAccountInfoCache();
  observeMainQuotaIdentity(account);
  const writer = captureMainQuotaWriter(account)!;
  const old = Date.now() - 19 * 24 * 60 * 60_000;
  const current = Date.now();
  writeFileSync(join(home, "codex-quota-cache.json"), JSON.stringify({ version: 1, quotas: {
    [MAIN]: { shortPercent: 100, shortObservedAt: current, shortResetAt: current / 1000 + 3_600,
      shortWindowSeconds: 18_000, weeklyPercent: 0, updatedAt: current },
  },
    mainPolicyQuota: { identityKey: writer.identityKey, quota: {
      shortPercent: 100, shortObservedAt: old, shortResetAt: current / 1000 + 3_600,
      shortWindowSeconds: 18_000, weeklyPercent: 0, updatedAt: old,
    } },
  }));
  expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
});

afterEach(() => {
  clearAccountQuota();
  clearMainAccountInfoCache();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

/** Exercise the production display/policy projections with one captured live identity writer. */
function publish(data: WhamUsageResponse): void {
  setAccountQuotaFromParsed(MAIN, parseUsageQuota(data), undefined,
    captureMainQuotaWriter(account), parseMainPolicyUsageQuota(data));
}

describe("authoritative main 5h window retirement (#6244)", () => {
  for (const primaryAbsent of [false, true]) {
    test.each([0, 35, 98, 100])(`allowed two-window snapshot retires short usage in both caches (primary absent=${primaryAbsent}, weekly=%s)`, percent => {
      setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortWindowSeconds: 18_000,
        shortResetAt: Date.now() / 1000 + 3_600 }, undefined, captureMainQuotaWriter(account));
      const measured = { ...weekly, used_percent: percent };
      publish({ rate_limit: { allowed: true,
        primary_window: primaryAbsent ? null : measured,
        secondary_window: primaryAbsent ? measured : null,
      } });
      for (const quota of [getAccountQuota(MAIN), getMainPolicyQuota()]) {
        expect(quota?.weeklyPercent).toBe(percent);
        for (const field of ["shortPercent", "shortObservedAt", "shortResetAt", "shortWindowSeconds"] as const) {
          expect(quota?.[field]).toBeUndefined();
        }
      }
      // The display snapshot may carry the parsed flag, but this direct test publication
      // did not provide WHAM provenance and therefore cannot establish an exemption.
      expect(getAccountQuota(MAIN)?.shortWindowAbsent).toBe(true);
      expect(getMainPolicyQuota()).not.toHaveProperty("shortWindowAbsent");
      expect(hasCurrentMainShortWindowAbsence()).toBe(false);
      expect(getMainAccountHardLockStatus({}).state).toBe(percent < 98 ? "ready" : "blocked");
    });
  }

  test.each([0, 35, 97.99, 98, 100])("explicit absent primary retires old 5h while weekly %s still governs", percent => {
    publish({ rate_limit: {
      primary_window: null, secondary_window: { ...weekly, used_percent: percent }, tertiary_window: null,
    } });
    const policy = getMainPolicyQuota();
    expect(policy?.weeklyPercent).toBe(percent);
    for (const field of ["shortPercent", "shortObservedAt", "shortResetAt", "shortWindowSeconds"] as const) {
      expect(policy?.[field]).toBeUndefined();
    }
    expect(policy).not.toHaveProperty("shortWindowAbsent");
    expect(getMainAccountHardLockStatus({}).state).toBe(percent < 98 ? "ready" : "blocked");
  });

  test.each<WhamUsageResponse>([
    { rate_limit: { allowed: false, primary_window: weekly, secondary_window: null } },
    { rate_limit: { allowed: "true", primary_window: weekly, secondary_window: null } },
    { rate_limit: { allowed: true, primary_window: weekly } },
    { rate_limit: { allowed: true, secondary_window: weekly } },
    { rate_limit: { allowed: true, primary_window: {}, secondary_window: weekly } },
    { rate_limit: { allowed: true, primary_window: weekly, secondary_window: {} } },
    { rate_limit: { allowed: true, primary_window: weekly, secondary_window: null,
      tertiary_window: { limit_window_seconds: 2_592_000 } } },
    { rate_limit: { allowed: true, primary_window: weekly, secondary_window: null,
      tertiary_window: { used_percent: 0, limit_window_seconds: 18_000 } } },
    { rate_limit: { allowed: true, primary_window: { ...weekly, used_percent: 101 }, secondary_window: null } },
    { rate_limit: { secondary_window: weekly, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: weekly } },
    { rate_limit: { primary_window: null, secondary_window: {}, tertiary_window: null } },
    { rate_limit: { primary_window: {}, secondary_window: weekly, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: { used_percent: 0 }, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: { ...weekly, used_percent: 101 }, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: { ...weekly, used_percent: -1 }, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: { ...weekly, used_percent: NaN }, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: weekly, tertiary_window: { limit_window_seconds: 2_592_000 } } },
    { rate_limit: { primary_window: null, secondary_window: weekly,
      tertiary_window: { used_percent: 0, limit_window_seconds: 18_000 } } },
    { rate_limit: { primary_window: { limit_window_seconds: 18_000 }, secondary_window: weekly, tertiary_window: null } },
    { rate_limit: { primary_window: null, secondary_window: null, tertiary_window: null },
      rate_limit_reset_credits: { available_count: 2 } },
    { rate_limit_reset_credits: { available_count: 2 } },
  ])("partial or unreadable observation cannot retire 19-day blocking evidence: %j", data => {
    const before = getMainPolicyQuota()!;
    expect(parseMainPolicyUsageQuota(data)?.shortWindowAbsent).toBeUndefined();
    publish(data);
    expect(getMainPolicyQuota()).toMatchObject({
      shortPercent: 100, shortObservedAt: before.shortObservedAt,
      shortResetAt: before.shortResetAt, shortWindowSeconds: 18_000,
    });
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });

  test.each([101, -1, NaN])("malformed weekly usage %s retains the future-reset rotation tuple and old policy", used_percent => {
    const rotationBefore = getAccountQuota(MAIN)!;
    const policyBefore = getMainPolicyQuota()!;
    expect(rotationBefore.shortResetAt).toBeGreaterThan(Date.now() / 1000);
    const data = { rate_limit: { allowed: true, primary_window: { ...weekly, used_percent },
      secondary_window: null } };
    expect(parseMainPolicyUsageQuota(data)).toBeNull();
    publish(data);
    expect(getMainPolicyQuota()).toEqual(policyBefore);
    expect(getAccountQuota(MAIN)).toMatchObject({
      shortPercent: 100, shortObservedAt: rotationBefore.shortObservedAt,
      shortResetAt: rotationBefore.shortResetAt, shortWindowSeconds: 18_000,
    });
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });

  test.each(["go", "free"])("%s tertiary-only monthly usage cannot prove governing recovery", plan_type => {
    const data = { plan_type, rate_limit: { primary_window: null, secondary_window: null,
      tertiary_window: { used_percent: 0, limit_window_seconds: 2_592_000 } } };
    expect(parseMainPolicyUsageQuota(data)?.shortWindowAbsent).toBeUndefined();
    publish(data);
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });

  test("weekly headers retain old evidence while an elapsed reset requests a recheck", () => {
    const before = getMainPolicyQuota()!;
    applyAccountQuotaFromUpstreamHeaders(MAIN, new Headers({
      "x-codex-secondary-used-percent": "0", "x-codex-secondary-window-minutes": "10080",
    }), undefined, captureMainQuotaWriter(account));
    expect(getMainPolicyQuota()?.shortObservedAt).toBe(before.shortObservedAt);
    expect(getMainAccountHardLockStatus({}, Date.now() + 30 * 24 * 60 * 60_000)).toMatchObject({ state: "unknown", recheck: true, windows: [{ kind: "short", state: "reset-passed", percent: 100 }, { kind: "long", state: "ready", percent: 0 }] });
  });

  test.each([false, true])("a stale identity writer cannot publish authoritative absence (tertiary null=%j)", tertiaryNull => {
    const staleWriter = captureMainQuotaWriter(account)!;
    const rotationBefore = getAccountQuota(MAIN)!;
    const policyBefore = getMainPolicyQuota()!;
    expect(rotationBefore.shortResetAt).toBeGreaterThan(Date.now() / 1000);
    clearMainAccountInfoCache();
    observeMainQuotaIdentity(account);
    const data = { rate_limit: { allowed: true, primary_window: null, secondary_window: weekly,
      ...(tertiaryNull ? { tertiary_window: null } : {}) } };
    setAccountQuotaFromParsed(MAIN, parseUsageQuota(data), undefined, staleWriter, parseMainPolicyUsageQuota(data));
    expect(getMainPolicyQuota()?.shortPercent).toBe(100);
    expect(getMainPolicyQuota()).toEqual(policyBefore);
    expect(getAccountQuota(MAIN)).toEqual(rotationBefore);
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });

  test.each(["business", "enterprise"])("%s spend control retires carried short usage", planType => {
    setAccountQuotaFromParsed(MAIN, { shortPercent: 99, shortWindowSeconds: 18_000 }, undefined, captureMainQuotaWriter(account));
    publish({ plan_type: planType, spend_control: { reached: false, individual_limit: {
      source: "group_based_spend_controls", used_percent: 20, reset_at: Date.now() / 1000 + 3600,
    } } });
    expect(getMainPolicyQuota()?.shortPercent).toBeUndefined();
    expect(getMainAccountHardLockStatus({}).state).toBe("ready");
  });

  test.each([{ source: "other", used_percent: 20 }, { source: "group_based_spend_controls" }])(
    "unusable business spend control preserves short usage: %j", individual_limit => {
      publish({ plan_type: "business", spend_control: { reached: false, individual_limit } });
      expect(getMainPolicyQuota()?.shortPercent).toBe(100);
      expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
    });

  test("stale writer cannot retire business short usage", () => {
    const writer = captureMainQuotaWriter(account)!;
    const before = getMainPolicyQuota();
    clearMainAccountInfoCache();
    observeMainQuotaIdentity(account);
    const data = { plan_type: "business", spend_control: { reached: false, individual_limit: {
      source: "group_based_spend_controls", used_percent: 20, reset_at: Date.now() / 1000 + 3600,
    } } };
    setAccountQuotaFromParsed(MAIN, parseUsageQuota(data), undefined, writer, parseMainPolicyUsageQuota(data));
    expect(getMainPolicyQuota()).toEqual(before);
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });

  test("fresh lower short usage releases and the next blocking reading rearms", () => {
    publish({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18_000 } } });
    expect(getMainAccountHardLockStatus({}).state).toBe("ready");
    publish({ rate_limit: { primary_window: { used_percent: 98, limit_window_seconds: 18_000 } } });
    expect(getMainAccountHardLockStatus({}).state).toBe("blocked");
  });
});

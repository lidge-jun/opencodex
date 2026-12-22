import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import {
  activeMainHardLockOverrides, addMainHardLockOverrides, buildMainHardLockOverrides, mainHardLockOverrideApplies,
  resetMainHardLockOverridesForTests, resumeMainHardLockOverrides,
} from "../../src/codex/main-account-hard-lock-override";
import { captureMainQuotaWriter, clearMainAccountInfoCache, getObservedMainQuotaIdentityKey, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import {
  applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, mainPolicyResetEvidenceFromWham, observeMainPolicyResetEvidence,
  setAccountQuotaFromParsed, type StoredAccountQuota,
} from "../../src/codex/quota";
import { handleMainHardLockUnlockRequest } from "../../src/server/management/main-hard-lock-unlock-route";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
let home: string;
let previousHome: string | undefined;
let now: number;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-main-unlock-"));
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainHardLockOverridesForTests();
  observeMainQuotaIdentity("unlock-account-a");
  // Usage payloads carry whole-second resets; keep the fixture clock on a second boundary.
  now = Math.floor(Date.now() / 1000) * 1000;
});

afterEach(() => {
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainHardLockOverridesForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function writer(account = "unlock-account-a") {
  const captured = captureMainQuotaWriter(account);
  if (!captured) throw new Error("fixture identity was not observed");
  return captured;
}

function observe(quota: Omit<StoredAccountQuota, "updatedAt">): void {
  setAccountQuotaFromParsed("__main__", quota, undefined, writer());
}

function identity(): string {
  const key = getObservedMainQuotaIdentityKey();
  if (!key) throw new Error("no identity");
  return key;
}

function unlockWeekly(resetAt: number | undefined): void {
  const built = buildMainHardLockOverrides(["long"], [{ kind: "long", period: "weekly", resetAt, observed: true }], identity(), now);
  if (!built.ok) throw new Error(built.error);
  addMainHardLockOverrides(built.entries);
}

const whamWeekly = (resetAt: number, usedPercent?: number) => ({
  rate_limit: { allowed: true, primary_window: { limit_window_seconds: 604_800, reset_at: Math.floor(resetAt / 1000),
    ...(usedPercent !== undefined ? { used_percent: usedPercent } : {}) }, secondary_window: null },
});

describe("per-window unlock store", () => {
  test("a known-reset unlock admits its window until that reset, and only for that reading", () => {
    const reset = now + 48 * HOUR;
    observe({ weeklyPercent: 99, weeklyResetAt: reset });
    expect(getMainAccountHardLockStatus({}, now).state).toBe("blocked");
    unlockWeekly(reset);
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("ready");
    expect(status.windows[0]).toMatchObject({ state: "unlocked", unlockedBy: "override" });
    expect(mainHardLockOverrideApplies("long", identity(), reset + 1000, now)).toBe(false);
    expect(mainHardLockOverrideApplies("long", identity(), reset, reset)).toBe(false);
  });

  test("seconds and milliseconds name the same reset instant", () => {
    const reset = Math.floor((now + 48 * HOUR) / 1000) * 1000;
    unlockWeekly(reset / 1000);
    expect(mainHardLockOverrideApplies("long", identity(), reset, now)).toBe(true);
  });

  test("any different observed reset ends the unlock for good: R0 -> R1 -> R0", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(r0 + 1000)), writer());
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(false);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(r0)), writer());
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(false);
  });

  test("an early reset redeemed elsewhere, seen as a reset-only reading, ends the unlock", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(now + 7 * DAY)), writer());
    expect(activeMainHardLockOverrides(identity(), { long: r0 }, now)).toEqual([]);
  });

  test("a reading without a reset suspends the unlock; the same reset resumes it", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now)).toBe(false);
    expect(activeMainHardLockOverrides(identity(), {}, now)).toEqual([{ window: "long", resetAt: r0, expiresAt: r0, suspended: true }]);
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(true);
  });

  test("a different main login ends the unlock for good: A -> B -> A", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    const a = identity();
    observeMainQuotaIdentity("unlock-account-b");
    observeMainQuotaIdentity("unlock-account-a");
    expect(getObservedMainQuotaIdentityKey()).toBe(a);
    expect(mainHardLockOverrideApplies("long", a, r0, now)).toBe(false);
  });

  test("an unknown-reset unlock pins the first reset of its window and ends at it", () => {
    unlockWeekly(undefined);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now)).toBe(true);
    const r1 = now + 30 * HOUR;
    // A reset-only observation (no used_percent) still pins.
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(r1)), writer());
    expect(mainHardLockOverrideApplies("long", identity(), r1, now)).toBe(true);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now)).toBe(false);
    expect(mainHardLockOverrideApplies("long", identity(), r1, r1)).toBe(false);
  });

  test("an unknown-reset unlock never carries into the next window instance", () => {
    unlockWeekly(undefined);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(now + 7 * DAY + HOUR)), writer());
    expect(activeMainHardLockOverrides(identity(), {}, now)).toEqual([]);
  });

  test("an unknown-reset unlock expires at one minimum window length", () => {
    unlockWeekly(undefined);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now + 7 * DAY - 1)).toBe(true);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now + 7 * DAY)).toBe(false);
  });

  test("a reset from a window without a declared duration ends unknown unlocks and differing known ones, entry by entry", () => {
    const shortReset = now + 2 * HOUR;
    const shortBuilt = buildMainHardLockOverrides(["short"], [{ kind: "short", period: "short", resetAt: shortReset, observed: true }], identity(), now);
    if (!shortBuilt.ok) throw new Error(shortBuilt.error);
    addMainHardLockOverrides(shortBuilt.entries);
    unlockWeekly(undefined);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham({
      rate_limit: { allowed: true, primary_window: { reset_at: Math.floor(shortReset / 1000) }, secondary_window: null },
    }), writer());
    expect(mainHardLockOverrideApplies("short", identity(), shortReset, now)).toBe(true);
    expect(mainHardLockOverrideApplies("long", identity(), undefined, now)).toBe(false);
  });

  test("weekly-only and monthly-primary reset-only payloads are attributed by declared duration", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    // Weekly-only account, reset solely in the primary window, no usage value.
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(r0)), writer());
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(true);
    resetMainHardLockOverridesForTests();
    const monthlyReset = now + 10 * DAY;
    const built = buildMainHardLockOverrides(["long"], [{ kind: "long", period: "monthly", resetAt: monthlyReset, observed: true }], identity(), now);
    if (!built.ok) throw new Error(built.error);
    addMainHardLockOverrides(built.entries);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham({
      rate_limit: { allowed: true, primary_window: { limit_window_seconds: 2_592_000, reset_at: Math.floor((monthlyReset + DAY) / 1000) }, secondary_window: null },
    }), writer());
    expect(mainHardLockOverrideApplies("long", identity(), monthlyReset, now)).toBe(false);
  });

  test("a Business group spend-limit reset is governing monthly evidence", () => {
    const monthlyReset = now + 10 * DAY;
    const built = buildMainHardLockOverrides(["long"], [{ kind: "long", period: "monthly", resetAt: monthlyReset, observed: true }], identity(), now);
    if (!built.ok) throw new Error(built.error);
    addMainHardLockOverrides(built.entries);
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham({
      plan_type: "business",
      spend_control: { reached: false, individual_limit: { source: "group_based_spend_controls", reset_at: Math.floor((monthlyReset + DAY) / 1000) } },
    }), writer());
    expect(mainHardLockOverrideApplies("long", identity(), monthlyReset, now)).toBe(false);
  });

  test("response headers carry reset evidence even without usage values", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    applyAccountQuotaFromUpstreamHeaders("__main__", new Headers({
      "x-codex-primary-reset-at": String(Math.floor((r0 + 2 * HOUR) / 1000)),
      "x-codex-primary-window-minutes": "10080",
    }), undefined, writer());
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(false);
  });

  test("a stale writer's observation changes nothing", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    // A writer from an older identity generation fails the fence.
    const stale = { ...writer(), identityGeneration: -1 };
    observeMainPolicyResetEvidence(mainPolicyResetEvidenceFromWham(whamWeekly(r0 + DAY)), stale);
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(true);
  });

  test("clearing the main login ends its unlock even when the same account signs in again", () => {
    const r0 = now + 48 * HOUR;
    unlockWeekly(r0);
    clearMainAccountInfoCache();
    observeMainQuotaIdentity("unlock-account-a");
    expect(mainHardLockOverrideApplies("long", identity(), r0, now)).toBe(false);
  });

  test("a restart forgets every unlock and protection resumes", () => {
    const reset = now + 48 * HOUR;
    observe({ weeklyPercent: 99, weeklyResetAt: reset });
    unlockWeekly(reset);
    resetMainHardLockOverridesForTests();
    expect(getMainAccountHardLockStatus({}, now).state).toBe("blocked");
  });

  test("resume ends one window's unlock", () => {
    unlockWeekly(now + 48 * HOUR);
    resumeMainHardLockOverrides(["long"]);
    expect(activeMainHardLockOverrides(identity(), {}, now)).toEqual([]);
  });
});

describe("settings unlock route", () => {
  const config = {} as OcxConfig;

  test("unlock and resume must be sent alone", async () => {
    const mixed = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long", fastRows: true }, config);
    expect(mixed.status).toBe(400);
    const both = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long", codexMainAccountHardLockResume: "long" }, config);
    expect(both.status).toBe(400);
    const bad = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "weekly" }, config);
    expect(bad.status).toBe(400);
  });

  test("a known reset unlocks without a read and the settings view reports it", async () => {
    const reset = now + 48 * HOUR;
    observe({ weeklyPercent: 99, weeklyResetAt: reset });
    let reads = 0;
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long" }, config, undefined, async () => { reads += 1; });
    expect(response.status).toBe(200);
    expect(reads).toBe(0);
    const body = await response.json() as { mainAccountHardLock: { state: string }; mainAccountHardLockOverrides: unknown[] };
    expect(body.mainAccountHardLock.state).toBe("ready");
    expect(body.mainAccountHardLockOverrides).toEqual([{ window: "long", resetAt: reset, expiresAt: reset }]);
  });

  test("an unknown reset is read once; a reading that learns it binds the unlock to it", async () => {
    observe({ weeklyPercent: 99 });
    const reset = now + 48 * HOUR;
    let reads = 0;
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long" }, config, undefined, async () => {
      reads += 1;
      observe({ weeklyPercent: 99, weeklyResetAt: reset });
    });
    expect(response.status).toBe(200);
    expect(reads).toBe(1);
    const body = await response.json() as { mainAccountHardLockOverrides: { resetAt?: number }[] };
    expect(body.mainAccountHardLockOverrides[0]?.resetAt).toBe(reset);
  });

  test("a main login change during the read is refused and nothing is unlocked", async () => {
    observe({ weeklyPercent: 99 });
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long" }, config, undefined, async () => {
      observeMainQuotaIdentity("unlock-account-b");
    });
    expect(response.status).toBe(409);
    expect(activeMainHardLockOverrides(getObservedMainQuotaIdentityKey(), {}, now)).toEqual([]);
  });

  test("a known reset that changes during the read is refused", async () => {
    observe({ shortPercent: 99, weeklyPercent: 99, weeklyResetAt: now + 48 * HOUR });
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "both" }, config, undefined, async () => {
      observe({ shortPercent: 99, shortResetAt: now + HOUR, weeklyPercent: 99, weeklyResetAt: now + 50 * HOUR });
    });
    expect(response.status).toBe(409);
  });

  test("without a main identity or a reading the unlock is refused", async () => {
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "short" }, config, undefined, async () => {});
    expect(response.status).toBe(409);
  });

  test("resume answers with protection restored", async () => {
    const reset = now + 48 * HOUR;
    observe({ weeklyPercent: 99, weeklyResetAt: reset });
    await handleMainHardLockUnlockRequest({ codexMainAccountHardLockUnlock: "long" }, config, undefined, async () => {});
    const response = await handleMainHardLockUnlockRequest({ codexMainAccountHardLockResume: "both" }, config);
    const body = await response.json() as { mainAccountHardLock: { state: string } };
    expect(body.mainAccountHardLock.state).toBe("blocked");
  });
});


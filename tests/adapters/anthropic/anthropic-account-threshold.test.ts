import { rotateAnthropicAccountOn429 } from "../../helpers/anthropic-shared-quota";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPoolRotationState } from "../../../src/codex/pool-rotation";
import { subscribeAccountSelections } from "../../../src/lib/account-selection-events";
import { effectiveAnthropicAccountThreshold, parseAnthropicAccountThreshold } from "../../../src/oauth/anthropic-account-threshold";
import { bindAnthropicSessionAffinity, clearAnthropicAccountPoolState, promoteAnthropicActiveAccount,
  resetAnthropicRoutingForManualSelection, resolveAnthropicAccountForSession,} from "../../../src/oauth/anthropic-routing";
import { captureOAuthAccountSelection, getAccountCredential, getAccountSet, removeAccount, replaceProviderAccountSet,
  saveAccountCredential, saveCredential, setAccountPaused, setActiveAccount, setAnthropicAccountThreshold } from "../../../src/oauth/store";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import type { OcxConfig, OcxAccountPoolQuotaWindow, OcxAccountPoolRotationStrategy } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { handleAnthropicAccountThreshold } from "../../../src/server/management/anthropic-account-threshold";
import { handleOauthAccountRoutes } from "../../../src/server/management/oauth-account-routes";
import type { ManagementContext } from "../../../src/server/management/context";

const oldHome = process.env.OPENCODEX_HOME;
let home: string;
let ids: [string, string, string];
function config(strategy: OcxAccountPoolRotationStrategy = "quota", quotaWindow: OcxAccountPoolQuotaWindow = "five-hour", enabled = true): OcxConfig {
  return { port: 0, defaultProvider: "anthropic", providers: {
    anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
  }, anthropicAccountPool: { enabled, strategy, quotaWindow, autoSwitchThreshold: 80 } };
}
function quota(id: string, percent: number, resetAt = Date.now() + 3600_000) {
  setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: percent, weeklyPercent: percent,
    fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now() });
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-threshold-")); process.env.OPENCODEX_HOME = home;
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache();
  for (let i = 0; i < 3; i++) await saveCredential("anthropic", { access: `synthetic-${i}`, refresh: `synthetic-refresh-${i}`,
    expires: Date.now() + 3600_000, accountId: `threshold-${i}` });
  ids = getAccountSet("anthropic")!.accounts.map(row => row.id).sort() as typeof ids;
  await setActiveAccount("anthropic", ids[0]);
  const pick = resolveAnthropicAccountForSession("setup", config());
  await promoteAnthropicActiveAccount(pick.accountId!, captureOAuthAccountSelection("anthropic"), { config: config(), reason: pick.reason });
});
afterEach(() => {
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache();
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  removeTreeWithRetry(home);
});

test("inheritance, null reset, zero and strict integer range", async () => {
  for (const invalid of [undefined, null, "80", true, [], {}, -1, 101, 2.5, NaN, Infinity]) expect(parseAnthropicAccountThreshold(invalid)).toBeNull();
  for (const valid of [0, 1, 80, 100]) expect(parseAnthropicAccountThreshold(valid)).toBe(valid);
  const cfg = config();
  expect(effectiveAnthropicAccountThreshold({ ...cfg, anthropicAccountPool: {} })).toBe(80);
  await setAnthropicAccountThreshold(ids[0], 0);
  expect(effectiveAnthropicAccountThreshold(cfg, getAccountSet("anthropic")!.accounts.find(row => row.id === ids[0]))).toBe(0);
  await setAnthropicAccountThreshold(ids[0], null); cfg.anthropicAccountPool!.autoSwitchThreshold = 63;
  expect(effectiveAnthropicAccountThreshold(cfg, getAccountSet("anthropic")!.accounts.find(row => row.id === ids[0]))).toBe(63);
  expect(await setAnthropicAccountThreshold("missing", 50)).toBe(false);
});

for (const strategy of ["quota", "fill-first"] as const) for (const window of ["five-hour", "weekly", "max-utilization"] as const) {
  test(`${strategy}/${window}: source and successor use their own thresholds`, async () => {
    const [a, b, c] = ids; const cfg = config(strategy, window);
    quota(a, 60); quota(b, 30); quota(c, 70);
    await setAnthropicAccountThreshold(a, 50); await setAnthropicAccountThreshold(b, 20); await setAnthropicAccountThreshold(c, 90);
    expect(resolveAnthropicAccountForSession("new", cfg).accountId).toBe(c);
    await setAnthropicAccountThreshold(a, 0);
    expect(resolveAnthropicAccountForSession("new", cfg).accountId).toBe(a);
    await setAnthropicAccountThreshold(a, 100); quota(a, 99);
    expect(resolveAnthropicAccountForSession("new", cfg).accountId).toBe(a);
    quota(a, 100);
    expect(resolveAnthropicAccountForSession("new", cfg).accountId).toBe(c);
  });
  test(`${strategy}/${window}: unknown and reset-expired source does not force switching`, async () => {
    await setAnthropicAccountThreshold(ids[0], 1); quota(ids[1], 0); quota(ids[2], 0);
    expect(resolveAnthropicAccountForSession("unknown", config(strategy, window)).accountId).toBe(ids[0]);
    quota(ids[0], 100, Date.now() - 1000);
    expect(resolveAnthropicAccountForSession("expired", config(strategy, window)).accountId).toBe(ids[0]);
  });
}

for (const window of ["five-hour", "weekly", "max-utilization"] as const) {
  test(`round-robin/${window} prefers accounts under their effective threshold and falls back when all are drained (#10208)`, async () => {
    const [a, b, c] = ids;
    const cfg = config("round-robin", window);
    cfg.anthropicAccountPool!.autoSwitchThreshold = 95;
    const admit = async (sessionKey: string) => {
      const expected = captureOAuthAccountSelection("anthropic");
      const pick = resolveAnthropicAccountForSession(sessionKey, cfg);
      expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
        config: cfg, sessionKey, reason: pick.reason,
      })).not.toBeNull();
      return pick;
    };

    // Account `a` is over threshold while `b` and `c` have headroom: rotate only across `b` and `c`.
    quota(a, 96); quota(b, 10); quota(c, 10);
    const underPicks = [];
    for (let i = 0; i < 6; i++) underPicks.push((await admit(`under-${window}-${i}`)).accountId);
    expect(underPicks).not.toContain(a);
    expect(underPicks.filter(id => id === b)).toHaveLength(3);
    expect(underPicks.filter(id => id === c)).toHaveLength(3);

    // Exactly at threshold (95 >= 95) is also skipped while another account has headroom.
    quota(a, 95);
    expect(resolveAnthropicAccountForSession(`at-edge-${window}`, cfg).accountId).not.toBe(a);

    // Per-account override above usage (99) or 0 brings `a` back into rotation.
    await setAnthropicAccountThreshold(a, 99);
    const overridePicks = [];
    for (let i = 0; i < 3; i++) overridePicks.push((await admit(`override-${window}-${i}`)).accountId);
    expect(overridePicks).toContain(a);
    await setAnthropicAccountThreshold(a, null);

    // Every account over threshold: falls back to full rotation across all eligible accounts.
    for (const id of ids) { quota(id, 99); await setAnthropicAccountThreshold(id, 1); }
    const allDrainedPicks = [];
    for (let i = 0; i < 3; i++) allDrainedPicks.push((await admit(`drained-${window}-${i}`)).accountId);
    expect(new Set(allDrainedPicks)).toEqual(new Set(ids));
  });
}

async function admitRoundRobin(sessionKey: string, cfg: OcxConfig, model?: string) {
  const expected = captureOAuthAccountSelection("anthropic");
  const pick = resolveAnthropicAccountForSession(sessionKey, cfg, Date.now(), null, model);
  expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
    config: cfg, sessionKey, model, reason: pick.reason,
  })).not.toBeNull();
  return pick;
}

test("round-robin headroom honors max-utilization, zero threshold, unknown usage, bound affinity, and weekly 5h exhaustion (#10208)", async () => {
  const [a, b, c] = ids;

  // Issue #10208 exact scenario: max-utilization with weekly >= 95% skips `a` for new sessions,
  // while a session already bound to `a` stays on `a` past the threshold.
  const maxCfg = config("round-robin", "max-utilization");
  maxCfg.anthropicAccountPool!.autoSwitchThreshold = 95;
  maxCfg.anthropicAccountPool!.stickyLimit = 1;
  bindAnthropicSessionAffinity("existing-on-a", a);
  setCachedProviderAccountQuotaForTests("anthropic", a, { fiveHourPercent: 20, weeklyPercent: 96, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 20, weeklyPercent: 40, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 20, weeklyPercent: 40, updatedAt: Date.now() });
  expect(resolveAnthropicAccountForSession("existing-on-a", maxCfg)).toMatchObject({ accountId: a, reason: "affinity" });
  for (let i = 0; i < 6; i++) {
    expect((await admitRoundRobin(`max-new-${i}`, maxCfg)).accountId).not.toBe(a);
  }

  // Global threshold 0 disables threshold filtering and rotates across all three accounts.
  const zeroCfg = config("round-robin", "max-utilization");
  zeroCfg.anthropicAccountPool!.autoSwitchThreshold = 0;
  const zeroPicks = [];
  for (let i = 0; i < 3; i++) zeroPicks.push((await admitRoundRobin(`zero-${i}`, zeroCfg)).accountId);
  expect(new Set(zeroPicks)).toEqual(new Set(ids));

  // Unknown usage counts as headroom (unprimed b/c still exclude over-threshold a).
  clearAccountQuotaCache();
  setCachedProviderAccountQuotaForTests("anthropic", a, { fiveHourPercent: 95, weeklyPercent: 95, updatedAt: Date.now() });
  for (let i = 0; i < 4; i++) {
    expect((await admitRoundRobin(`unknown-${i}`, maxCfg)).accountId).not.toBe(a);
  }

  // Weekly mode skips a 5h-exhausted account for new placements while another account has headroom,
  // and even when every remaining account is above weekly threshold it prefers non-5h-exhausted accounts.
  const weeklyCfg = config("round-robin", "weekly");
  weeklyCfg.anthropicAccountPool!.autoSwitchThreshold = 80;
  setCachedProviderAccountQuotaForTests("anthropic", a, { fiveHourPercent: 100, weeklyPercent: 10, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 20, weeklyPercent: 20, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 20, weeklyPercent: 20, updatedAt: Date.now() });
  for (let i = 0; i < 4; i++) {
    expect((await admitRoundRobin(`weekly-5h-${i}`, weeklyCfg)).accountId).not.toBe(a);
  }
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 20, weeklyPercent: 90, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 20, weeklyPercent: 90, updatedAt: Date.now() });
  const weeklyFallbackPicks = [];
  for (let i = 0; i < 4; i++) weeklyFallbackPicks.push((await admitRoundRobin(`weekly-5h-fallback-${i}`, weeklyCfg)).accountId);
  expect(weeklyFallbackPicks).not.toContain(a);
  expect(new Set(weeklyFallbackPicks)).toEqual(new Set([b, c]));
});

test("round-robin headroom releases a sticky account crossing threshold, lets it rejoin, and keeps manual choice one-shot (#10208)", async () => {
  const [a, b, c] = ids;
  const storeOrder = getAccountSet("anthropic")!.accounts.map(row => row.id);
  const [firstOrder] = storeOrder as [string, string, string];
  const stickyCfg = config("round-robin", "five-hour");
  stickyCfg.anthropicAccountPool!.stickyLimit = 3;
  quota(a, 10); quota(b, 10); quota(c, 10);
  const firstSticky = (await admitRoundRobin("sticky-1", stickyCfg)).accountId!;
  expect(firstSticky).toBe(firstOrder);
  quota(firstSticky, 90);
  const secondSticky = (await admitRoundRobin("sticky-2", stickyCfg)).accountId!;
  expect(secondSticky).not.toBe(firstSticky);
  expect((await admitRoundRobin("sticky-3", stickyCfg)).accountId).toBe(secondSticky);
  quota(firstSticky, 10);
  const rejoined = [];
  for (let i = 0; i < 12; i++) rejoined.push((await admitRoundRobin(`rejoin-${i}`, stickyCfg)).accountId);
  expect(new Set(rejoined)).toEqual(new Set(ids));

  // Manual selection wins its one-shot dispatch even when over threshold and stickyLimit > 1,
  // then headroom preference resumes immediately without holding the over-threshold account.
  quota(a, 96); quota(b, 10); quota(c, 10);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  expect(resolveAnthropicAccountForSession("manual-over", stickyCfg)).toMatchObject({ accountId: a, reason: "manual" });
  expect((await admitRoundRobin("manual-over", stickyCfg)).accountId).toBe(a);
  for (let i = 0; i < 4; i++) {
    expect((await admitRoundRobin(`post-manual-${i}`, stickyCfg)).accountId).not.toBe(a);
  }
});

test("round-robin headroom respects strict model routes, reset-near-weighted fixed cutoffs, and plain failover ring order (#10208)", async () => {
  const [a, b, c] = ids;
  const storeOrder = getAccountSet("anthropic")!.accounts.map(row => row.id);
  const [firstOrder, secondOrder] = storeOrder as [string, string, string];

  // Strict model route keeps its declared accounts under round-robin: skips a hot routed
  // sibling when another routed account has headroom, and stays inside the route when all
  // routed accounts are over threshold (never escaping to a cooler outsider).
  const routeDecision = { position: 1, accounts: [a, b], fallback: false };
  const routeCfg = config("round-robin", "five-hour");
  quota(a, 95); quota(b, 10); quota(c, 5);
  for (let i = 0; i < 4; i++) {
    expect(resolveAnthropicAccountForSession(`route-under-${i}`, routeCfg, Date.now(), routeDecision).accountId).toBe(b);
  }
  quota(b, 95);
  const routeAllOver = [];
  for (let i = 0; i < 4; i++) {
    const expected = captureOAuthAccountSelection("anthropic");
    const pick = resolveAnthropicAccountForSession(`route-over-${i}`, routeCfg, Date.now(), routeDecision);
    expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
      config: routeCfg, sessionKey: `route-over-${i}`, reason: pick.reason, routeDecision,
    })).not.toBeNull();
    routeAllOver.push(pick.accountId);
  }
  expect(routeAllOver).not.toContain(c);
  expect(new Set(routeAllOver)).toEqual(new Set([a, b]));

  // reset-near-weighted keeps its own fixed cutoffs and does not apply autoSwitchThreshold.
  clearPoolRotationState();
  const now = Date.now();
  const rnwCfg = config("reset-near-weighted", "max-utilization");
  rnwCfg.anthropicAccountPool!.autoSwitchThreshold = 20;
  setCachedProviderAccountQuotaForTests("anthropic", a, { fiveHourPercent: 30, weeklyPercent: 30, weeklyResetAt: now + 60_000, updatedAt: now });
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 10, weeklyPercent: 10, updatedAt: now });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 10, weeklyPercent: 10, updatedAt: now });
  expect(resolveAnthropicAccountForSession("rnw-fixed", rnwCfg, now).accountId).toBe(a);

  // Failover alternate keeps plain ring order (leaving a failing account is not a placement).
  clearPoolRotationState();
  const rrCfg = config("round-robin", "five-hour");
  quota(firstOrder, 10); quota(secondOrder, 95); quota(storeOrder[2]!, 10);
  expect(rotateAnthropicAccountOn429(rrCfg, firstOrder, "60")).toBe(secondOrder);
});

test("round-robin headroom skips an account above threshold on the requested model family while leaving other models eligible (#10208)", async () => {
  const [a, b, c] = ids;
  const cfg = config("round-robin", "weekly");
  cfg.anthropicAccountPool!.autoSwitchThreshold = 80;
  const resetAt = Date.now() + 3600_000;
  setCachedProviderAccountQuotaForTests("anthropic", a, {
    fiveHourPercent: 10, weeklyPercent: 10, fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now(),
    customWindows: [{ label: "Fable", scope: "model", percent: 90, resetAt, weeklyAllowancePercent: 50 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 10, weeklyPercent: 10, fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 10, weeklyPercent: 10, fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now() });

  for (let i = 0; i < 4; i++) {
    const expected = captureOAuthAccountSelection("anthropic");
    const pick = resolveAnthropicAccountForSession(`fable-rr-${i}`, cfg, Date.now(), null, "claude-fable-5-2");
    expect(pick.accountId).not.toBe(a);
    expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
      config: cfg, sessionKey: `fable-rr-${i}`, model: "claude-fable-5-2", reason: pick.reason,
    })).not.toBeNull();
  }
  // Sonnet is unaffected by a's Fable window, so `a` participates in Sonnet round-robin.
  const sonnetPicks = [];
  for (let i = 0; i < 3; i++) {
    const expected = captureOAuthAccountSelection("anthropic");
    const pick = resolveAnthropicAccountForSession(`sonnet-rr-${i}`, cfg, Date.now(), null, "claude-sonnet-4-5");
    sonnetPicks.push(pick.accountId);
    expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
      config: cfg, sessionKey: `sonnet-rr-${i}`, model: "claude-sonnet-4-5", reason: pick.reason,
    })).not.toBeNull();
  }
  expect(sonnetPicks).toContain(a);
});

test("round-robin headroom skips a hot sibling inside the top priority tier without descending a tier (#10208)", async () => {
  const { setAnthropicAccountPriorityForInstance } = await import("../../../src/oauth/store");
  const [a, b, c] = ids;
  const cfg = config("round-robin", "five-hour");
  await setAnthropicAccountPriorityForInstance("anthropic", a, 10);
  await setAnthropicAccountPriorityForInstance("anthropic", b, 10);
  await setAnthropicAccountPriorityForInstance("anthropic", c, 0);
  quota(a, 95); quota(b, 10); quota(c, 10);
  for (let i = 0; i < 4; i++) {
    const expected = captureOAuthAccountSelection("anthropic");
    const pick = resolveAnthropicAccountForSession(`tier-rr-${i}`, cfg);
    expect(pick.accountId).toBe(b);
    expect(await promoteAnthropicActiveAccount(pick.accountId!, expected, {
      config: cfg, sessionKey: `tier-rr-${i}`, reason: pick.reason,
    })).not.toBeNull();
  }
});

test("manual, affinity and identity-less strategy priorities remain unchanged", async () => {
  const [a, b] = ids; quota(a, 70); quota(b, 10); await setAnthropicAccountThreshold(a, 20);
  bindAnthropicSessionAffinity("bound", a);
  expect(resolveAnthropicAccountForSession("bound", config()).reason).toBe("affinity");
  for (const strategy of ["round-robin", "fill-first"] as const) expect(resolveAnthropicAccountForSession(null, config(strategy)).accountId).toBe(a);
  await setActiveAccount("anthropic", a); resetAnthropicRoutingForManualSelection(a);
  expect(resolveAnthropicAccountForSession("new", config())).toMatchObject({ accountId: a, reason: "manual" });
});

test.each(["active", "non-active"] as const)("%s threshold edits preserve the pending manual dispatch", async target => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);

  await setAnthropicAccountThreshold(target === "active" ? a : b, target === "active" ? 20 : 50);
  const first = resolveAnthropicAccountForSession("manual-after-policy", config());
  expect(first).toMatchObject({ accountId: a, reason: "manual" });
  expect(await promoteAnthropicActiveAccount(a, captureOAuthAccountSelection("anthropic"), {
    config: config(), sessionKey: "manual-after-policy", reason: first.reason,
  })).not.toBeNull();

  // The operator's one-shot intent is now consumed; the edited quota policy owns
  // the next unbound session and moves traffic to the lower-usage account.
  expect(resolveAnthropicAccountForSession("policy-after-manual", config())).toMatchObject({ accountId: b, reason: "lowest-usage" });
});

test("policy ownership is visible before the generic selection event", async () => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  const observed: ReturnType<typeof resolveAnthropicAccountForSession>[] = [];
  const unsubscribe = subscribeAccountSelections(event => {
    if (event.provider === "anthropic" && event.kind === "oauth") {
      observed.push(resolveAnthropicAccountForSession("inside-selection-event", config()));
    }
  });
  try {
    await setAnthropicAccountThreshold(b, 50);
  } finally {
    unsubscribe();
  }
  expect(observed).toEqual([expect.objectContaining({ accountId: a, reason: "manual" })]);
  expect(resolveAnthropicAccountForSession("after-selection-event", config())).toMatchObject({ accountId: a, reason: "manual" });
});

test.each(["aba", "same-id"] as const)("ordinary %s revisions cannot be adopted by a later policy event", async transition => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  if (transition === "aba") await setActiveAccount("anthropic", b);
  await setActiveAccount("anthropic", a);
  await setAnthropicAccountThreshold(b, 50);
  expect(resolveAnthropicAccountForSession(`after-${transition}`, config())).toMatchObject({ accountId: b, reason: "lowest-usage" });
});

test("a consumed manual choice stays consumed across successive policy edits", async () => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  const manual = resolveAnthropicAccountForSession("consume-before-policy", config());
  expect(manual).toMatchObject({ accountId: a, reason: "manual" });
  expect(await promoteAnthropicActiveAccount(a, captureOAuthAccountSelection("anthropic"), {
    config: config(), sessionKey: "consume-before-policy", reason: manual.reason,
  })).not.toBeNull();
  await setAnthropicAccountThreshold(b, 50);
  await setAnthropicAccountThreshold(c, 60);
  expect(resolveAnthropicAccountForSession("after-consumed-policy", config())).toMatchObject({ accountId: b, reason: "lowest-usage" });
});

test("a rejected policy persistence neither advances selection nor consumes manual intent", async () => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  const before = captureOAuthAccountSelection("anthropic");
  await expect(setAnthropicAccountThreshold(b, 50, {
    assertBeforePersist: () => { throw new Error("synthetic threshold persist refusal"); },
  })).rejects.toThrow("synthetic threshold persist refusal");
  expect(captureOAuthAccountSelection("anthropic")).toEqual(before);
  expect(resolveAnthropicAccountForSession("after-rejected-policy", config())).toMatchObject({ accountId: a, reason: "manual" });
});

test("successive policy revisions preserve the current manual choice exactly once", async () => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 10); quota(c, 70);
  await setActiveAccount("anthropic", a);
  resetAnthropicRoutingForManualSelection(a);
  await setAnthropicAccountThreshold(b, 50);
  await setAnthropicAccountThreshold(c, 60);
  const manual = resolveAnthropicAccountForSession("after-two-policies", config());
  expect(manual).toMatchObject({ accountId: a, reason: "manual" });
  expect(await promoteAnthropicActiveAccount(a, captureOAuthAccountSelection("anthropic"), {
    config: config(), sessionKey: "after-two-policies", reason: manual.reason,
  })).not.toBeNull();
  expect(resolveAnthropicAccountForSession("after-two-policies-consumed", config())).toMatchObject({ accountId: b, reason: "lowest-usage" });
});

test("all-drained fallback remains available; zero candidate stays usable", async () => {
  const [a, b, c] = ids; quota(a, 90); quota(b, 20); quota(c, 50);
  for (const id of ids) await setAnthropicAccountThreshold(id, 10);
  expect(resolveAnthropicAccountForSession("new", config()).accountId).toBe(b);
  await setAnthropicAccountThreshold(c, 0);
  expect(resolveAnthropicAccountForSession("new", config()).accountId).toBe(c);
});

test("unknown successors do not displace the legacy measured fallback without a known under-threshold candidate", async () => {
  quota(ids[0], 90); quota(ids[1], 95);
  expect(resolveAnthropicAccountForSession("unknown-successor", config()).accountId).toBe(ids[0]);
});

test("zero remains available even with a measured exhausted five-hour window under weekly routing", async () => {
  quota(ids[0], 90); quota(ids[1], 100); quota(ids[2], 95);
  await setAnthropicAccountThreshold(ids[1], 0);
  for (const strategy of ["quota", "fill-first"] as const) expect(resolveAnthropicAccountForSession("new", config(strategy, "weekly")).accountId).toBe(ids[1]);
});

test("strict routes stay closed even when drained; fallback widens only empty eligibility", async () => {
  const [a, b, c] = ids; for (const id of ids) { quota(id, 90); await setAnthropicAccountThreshold(id, 10); }
  quota(c, 0);
  const route = { position: 1, accounts: [b, a], fallback: true };
  expect(resolveAnthropicAccountForSession("new", config(), Date.now(), route).accountId).toBe(b);
  await setAccountPaused("anthropic", a, true); await setAccountPaused("anthropic", b, true);
  expect(resolveAnthropicAccountForSession("new", config(), Date.now(), { ...route, fallback: false }).accountId).toBeNull();
  expect(resolveAnthropicAccountForSession("new", config(), Date.now(), route).accountId).toBe(c);
});

test("pool-off proactive and reactive recovery ignore stored per-account thresholds", async () => {
  const [a, b, c] = ids; quota(a, 90); quota(b, 20); quota(c, 50);
  await setAnthropicAccountThreshold(a, 1); await setAnthropicAccountThreshold(b, 1); await setAnthropicAccountThreshold(c, 0);
  expect(resolveAnthropicAccountForSession("new", config("fill-first", "five-hour", false)).accountId).toBe(a);
  expect(rotateAnthropicAccountOn429(config("fill-first", "five-hour", false), a, "60")).toBe(b);
});

test("pool-on fill-first 429 successors use candidate thresholds without escaping route", async () => {
  const [a, b, c] = ids; quota(b, 40); quota(c, 70);
  await setAnthropicAccountThreshold(b, 30); await setAnthropicAccountThreshold(c, 80);
  expect(rotateAnthropicAccountOn429(config("fill-first"), a, "60", null, Date.now(), null,
    { position: 1, accounts: [a, b, c], fallback: false })).toBe(c);
});

test("threshold generation rejects a pre-wait proposal, including non-active candidate edits", async () => {
  const captured = captureOAuthAccountSelection("anthropic");
  await setAnthropicAccountThreshold(ids[1], 25);
  expect(await promoteAnthropicActiveAccount(ids[1], captured, { config: config() })).toBeNull();
  expect(getAccountSet("anthropic")!.activeAccountId).toBe(ids[0]);
});

test("idempotence and ABA generations; queued deletion cannot recreate an account", async () => {
  const a = ids[0];
  await setAnthropicAccountThreshold(a, 0);
  const before = captureOAuthAccountSelection("anthropic");
  await setAnthropicAccountThreshold(a, 0);
  expect(captureOAuthAccountSelection("anthropic")).toEqual(before);
  await setAnthropicAccountThreshold(a, null); await setAnthropicAccountThreshold(a, 0);
  expect(captureOAuthAccountSelection("anthropic")?.revision).not.toBe(before?.revision);
  expect(await promoteAnthropicActiveAccount(a, before, { config: config() })).toBeNull();
  const result = await Promise.all([setAnthropicAccountThreshold(a, 30), removeAccount("anthropic", a), setAnthropicAccountThreshold(a, 90)]);
  expect(result).toEqual([true, true, false]);
  expect(getAccountSet("anthropic")!.accounts.some(row => row.id === a)).toBe(false);
});

test("refresh, pause, replacement and fresh-process reads retain threshold; deletion cleans it", async () => {
  const a = ids[0]; const credential = getAccountCredential("anthropic", a)!;
  await Promise.all([setAnthropicAccountThreshold(a, 0), saveAccountCredential("anthropic", a, { ...credential, access: "synthetic-rotated" }), setAccountPaused("anthropic", a, true)]);
  let account = getAccountSet("anthropic")!.accounts.find(row => row.id === a)!;
  expect(account).toMatchObject({ autoSwitchThresholdOverride: 0, paused: true, credential: { access: "synthetic-rotated" } });
  await replaceProviderAccountSet("anthropic", getAccountSet("anthropic"));
  if (process.platform !== "win32") expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600);
  const child = Bun.spawnSync([process.execPath, "-e", `import { getAccountSet } from './src/oauth/store.ts'; console.log(getAccountSet('anthropic').accounts.find(a => a.id === ${JSON.stringify(a)}).autoSwitchThresholdOverride);`], { cwd: process.cwd(), env: process.env });
  expect(child.exitCode).toBe(0); expect(child.stdout.toString().trim()).toBe("0");
  await removeAccount("anthropic", a);
  expect(await setAnthropicAccountThreshold(a, 60)).toBe(false);
  expect(getAccountSet("anthropic")!.accounts.some(row => row.id === a)).toBe(false);
});

test("invalid persisted metadata normalizes to inherited without migrating other account state", async () => {
  const path = join(home, "auth.json"); const store = JSON.parse(readFileSync(path, "utf8"));
  store.anthropic.accounts[0].autoSwitchThresholdOverride = "0";
  writeFileSync(path, JSON.stringify(store));
  expect(getAccountSet("anthropic")!.accounts[0]!.autoSwitchThresholdOverride).toBeUndefined();
});

test("API validates provider, account, integer, missing and null; reads durable policy", async () => {
  const put = (body: unknown, cfg = config()) => handleAnthropicAccountThreshold(new Request("http://localhost/api/oauth/accounts/auto-switch", {
    method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  }), cfg);
  for (const threshold of [undefined, "50", -1, 101, 0.5, true, {}, []]) expect((await put({ provider: "anthropic", accountId: ids[0], threshold })).status).toBe(400);
  for (const threshold of [0, 100, null]) {
    const response = await put({ provider: "anthropic", accountId: ids[0], threshold });
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ autoSwitchThresholdOverride: threshold, effectiveAutoSwitchThreshold: threshold ?? 80 });
  }
  expect((await put({ provider: "kiro", accountId: ids[0], threshold: 30 })).status).toBe(400);
  expect((await put({ provider: "anthropic", accountId: "missing", threshold: 30 })).status).toBe(404);
  const cfg = config(); cfg.providers.anthropic!.authMode = "api-key";
  expect((await put({ provider: "anthropic", accountId: ids[0], threshold: 30 }, cfg)).status).toBe(400);
  const fallback = config(); delete fallback.providers.anthropic;
  expect((await put({ provider: "anthropic", accountId: ids[0], threshold: 30 }, fallback)).status).toBe(200);
});

test("concurrent API writes each report its commit without assuming queue order", async () => {
  const put = (threshold: number) => handleAnthropicAccountThreshold(new Request("http://localhost/api/oauth/accounts/auto-switch", {
    method: "PUT", body: JSON.stringify({ provider: "anthropic", accountId: ids[0], threshold }),
    headers: { "content-type": "application/json" },
  }), config());
  const [first, second] = await Promise.all([put(30), put(70)]);
  expect(await first.json()).toMatchObject({ autoSwitchThresholdOverride: 30, effectiveAutoSwitchThreshold: 30 });
  expect(await second.json()).toMatchObject({ autoSwitchThresholdOverride: 70, effectiveAutoSwitchThreshold: 70 });
  expect([30, 70]).toContain(getAccountSet("anthropic")!.accounts.find(row => row.id === ids[0])?.autoSwitchThresholdOverride);
});

test("management dispatcher exposes the saved override/default/effective DTO without credentials", async () => {
  const cfg = config();
  const call = (req: Request) => handleOauthAccountRoutes({ req, url: new URL(req.url), config: cfg, deps: {} } as ManagementContext);
  const put = new Request("http://localhost/api/oauth/accounts/auto-switch", { method: "PUT", body: JSON.stringify({ provider: "anthropic", accountId: ids[0], threshold: 0 }) });
  expect((await call(put))?.status).toBe(200);
  cfg.anthropicAccountPool!.autoSwitchThreshold = 60;
  const response = await call(new Request("http://localhost/api/oauth/accounts?provider=anthropic"));
  const dto = await response!.json();
  expect(dto.accounts.find((row: { id: string }) => row.id === ids[0])).toMatchObject({ autoSwitchThresholdOverride: 0, effectiveAutoSwitchThreshold: 0, autoSwitchThreshold: 60 });
  expect(dto.accounts.find((row: { id: string }) => row.id === ids[1])).toMatchObject({ autoSwitchThresholdOverride: null, effectiveAutoSwitchThreshold: 60, autoSwitchThreshold: 60 });
  expect(JSON.stringify(dto)).not.toContain("synthetic");
});

const FABLE = "claude-fable-5-2";
function fableQuota(id: string, weekly: number, fable: number, resetAt = Date.now() + 3600_000) {
  setCachedProviderAccountQuotaForTests("anthropic", id, { weeklyPercent: weekly, weeklyResetAt: resetAt, updatedAt: Date.now(),
    customWindows: [{ label: "Fable", scope: "model", percent: fable, resetAt, weeklyAllowancePercent: 50 }] });
}
test("Fable ranks accounts on weekly headroom while thresholds read the Fable meter itself", async () => {
  const [a, b, c] = ids;
  const ranked = config("quota", "weekly"); ranked.anthropicAccountPool!.autoSwitchThreshold = 40;
  // Fable headroom in weekly points: a min(50*0.4, 90) = 20, b min(50, 30) = 30, c min(50, 10) = 10.
  fableQuota(a, 10, 60); fableQuota(b, 70, 0); fableQuota(c, 90, 0);
  expect(resolveAnthropicAccountForSession("fable-rank", ranked, Date.now(), null, FABLE).accountId).toBe(b);
  // A fresh seat ranks at 50 on the weekly scale, but must not trip a 40% fill-first threshold.
  for (const id of ids) fableQuota(id, 0, 0);
  const fill = config("fill-first", "weekly"); fill.anthropicAccountPool!.autoSwitchThreshold = 40;
  const active = getAccountSet("anthropic")!.activeAccountId!;
  for (const session of ["fable-fresh-1", "fable-fresh-2"]) {
    expect(resolveAnthropicAccountForSession(session, fill, Date.now(), null, FABLE).accountId).toBe(active);
  }
});


test("five-hour ranking keeps five-hour order for fresh Fable seats", async () => {
  const [a, b, c] = ids; const resetAt = Date.now() + 3600_000;
  const seat = (id: string, fiveHour: number) => setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: fiveHour,
    weeklyPercent: 0, fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now(),
    customWindows: [{ label: "Fable", scope: "model", percent: 0, resetAt, weeklyAllowancePercent: 50 }] });
  seat(a, 95); seat(b, 49); seat(c, 1);
  const cfg = config("quota", "five-hour");
  await setActiveAccount("anthropic", a);
  expect(resolveAnthropicAccountForSession("fable-5h", cfg, Date.now(), null, FABLE).accountId).toBe(c);
});


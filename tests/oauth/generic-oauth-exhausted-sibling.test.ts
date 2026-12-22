/**
 * #9304: reactive rotation must not move a refused request onto a sibling whose measured
 * allowance is spent. The limit goes back to the client instead, while a sibling whose window
 * has rolled over, or whose spent reading nobody renewed, stays usable.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAccountQuotaExhausted, isAccountSpentForRotation } from "../../src/oauth/account-quota-rank";
import {
  clearGenericFailoverHealth,
  hasEligibleGenericOAuthFailoverTarget,
  noteGenericPoolSelection,
  preferredInitialAccount,
  rotateGenericOAuthAccountOn429,
} from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import type { ProviderQuota } from "../../src/providers/quota-types";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-exhausted-sibling-"));
  process.env.OPENCODEX_HOME = home;
  clearGenericFailoverHealth();
  clearPoolRotationState();
});

afterEach(() => {
  clearGenericFailoverHealth();
  clearPoolRotationState();
  clearAccountQuotaCache("xai");
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

const XAI = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" } as unknown as OcxProviderConfig;
const HOUR = 3_600_000;
type Strategy = "quota" | "round-robin" | "fill-first" | "reset-first";
const STRATEGIES: Strategy[] = ["quota", "round-robin", "fill-first", "reset-first"];

function config(strategy: Strategy = "quota", enabled?: boolean): OcxConfig {
  return {
    providers: { xai: { ...XAI, oauthAccountFailover: {
      ...(enabled === undefined ? {} : { enabled }), strategy, autoSwitchThreshold: 80,
    } } },
    pool: { kernel: true },
  } as unknown as OcxConfig;
}

async function seed(count: number): Promise<string[]> {
  for (let i = 0; i < count; i++) {
    await saveCredential("xai", {
      access: `access-${i}`, refresh: `refresh-${i}`, expires: Date.now() + HOUR, accountId: `uuid-${i}`,
    } as never, { addAccount: true });
  }
  return getAccountSet("xai")!.accounts.map(account => account.id);
}

function quota(id: string, row: Omit<ProviderQuota, "updatedAt"> & { updatedAt?: number }): void {
  setCachedProviderAccountQuotaForTests("xai", id, { updatedAt: Date.now(), ...row });
}

const spentUntilTomorrow = { weeklyPercent: 100, weeklyResetAt: Date.now() + 24 * HOUR };

describe("#9304 rotation leaves a spent sibling out", () => {
  test("the reported case: the only sibling is at 100% until its reset, so the limit is returned", async () => {
    const [full, serving] = await seed(2);
    await setActiveAccount("xai", serving!);
    quota(full!, spentUntilTomorrow);
    quota(serving!, { weeklyPercent: 40 });
    for (const strategy of STRATEGIES) {
      clearGenericFailoverHealth();
      clearPoolRotationState();
      expect(rotateGenericOAuthAccountOn429(config(strategy), "xai", serving!, null)).toBeNull();
    }
    expect(hasEligibleGenericOAuthFailoverTarget("xai", serving!)).toBe(false);
  });

  test("every sibling spent, including one reported in a custom window in seconds, returns null", async () => {
    const [a, b, c] = await seed(3);
    quota(a!, spentUntilTomorrow);
    quota(c!, { customWindows: [{ label: "Monthly", percent: 100, resetAt: Math.floor((Date.now() + 48 * HOUR) / 1000) }] });
    for (const strategy of STRATEGIES) {
      clearGenericFailoverHealth();
      clearPoolRotationState();
      expect(rotateGenericOAuthAccountOn429(config(strategy), "xai", b!, null)).toBeNull();
    }
  });

  test("with one spent and one healthy sibling, every strategy picks the healthy one", async () => {
    const [a, b, c] = await seed(3);
    for (const [spent, healthy] of [[a!, c!], [c!, a!]] as const) {
      clearAccountQuotaCache("xai");
      quota(spent, spentUntilTomorrow);
      quota(healthy, { weeklyPercent: 60 });
      for (const strategy of STRATEGIES) {
        clearGenericFailoverHealth();
        clearPoolRotationState();
        expect(rotateGenericOAuthAccountOn429(config(strategy), "xai", b!, null)).toBe(healthy);
      }
    }
  });

  test("a window whose reset has passed no longer counts as spent", async () => {
    const [full, serving] = await seed(2);
    quota(full!, { weeklyPercent: 100, weeklyResetAt: Date.now() - 60_000 });
    expect(isAccountQuotaExhausted("xai", full!)).toBe(false);
    expect(isAccountSpentForRotation("xai", full!)).toBe(false);
    expect(hasEligibleGenericOAuthFailoverTarget("xai", serving!)).toBe(true);
    for (const strategy of STRATEGIES) {
      clearGenericFailoverHealth();
      clearPoolRotationState();
      expect(rotateGenericOAuthAccountOn429(config(strategy), "xai", serving!, null)).toBe(full!);
    }
  });

  test("a spent reading with no reset time excludes only while it is fresh", async () => {
    const [full, serving] = await seed(2);
    quota(full!, { weeklyPercent: 100 });
    expect(rotateGenericOAuthAccountOn429(config(), "xai", serving!, null)).toBeNull();
    clearGenericFailoverHealth();
    quota(full!, { weeklyPercent: 100, updatedAt: Date.now() - 2 * HOUR });
    expect(isAccountSpentForRotation("xai", full!)).toBe(false);
    expect(rotateGenericOAuthAccountOn429(config(), "xai", serving!, null)).toBe(full!);
  });

  test("a sibling with no measurement at all is still a rotation target", async () => {
    const [unmeasured, serving] = await seed(2);
    quota(serving!, { weeklyPercent: 100, weeklyResetAt: Date.now() + HOUR });
    expect(rotateGenericOAuthAccountOn429(config(), "xai", serving!, null)).toBe(unmeasured!);
  });
});

describe("#9304 first-attempt strategies prefer an unspent account", () => {
  test("round-robin and fill-first do not propose a spent sibling while a healthy one exists", async () => {
    const [a, b, c] = await seed(3);
    await setActiveAccount("xai", b!);
    quota(b!, { weeklyPercent: 90 });
    for (const [spent, healthy] of [[a!, c!], [c!, a!]] as const) {
      clearAccountQuotaCache("xai");
      quota(b!, { weeklyPercent: 90 });
      quota(spent, spentUntilTomorrow);
      quota(healthy, { weeklyPercent: 10 });
      clearPoolRotationState();
      expect(preferredInitialAccount(config("fill-first", true), "xai")).toBe(healthy);
      for (let turn = 0; turn < 3; turn++) {
        expect(preferredInitialAccount(config("round-robin", true), "xai")).not.toBe(spent);
      }
    }
  });

  test("committed round-robin turns keep rotating across the unspent accounts around a spent one", async () => {
    const ids = await seed(4);
    const spent = ids[1]!;
    quota(spent, spentUntilTomorrow);
    for (const id of ids) if (id !== spent) quota(id, { weeklyPercent: 10 });
    const cfg = { ...config("round-robin", true), providers: { xai: { ...XAI,
      oauthAccountFailover: { enabled: true, strategy: "round-robin", stickyLimit: 1 } } } } as unknown as OcxConfig;
    const served: string[] = [];
    let active = ids[0]!;
    await setActiveAccount("xai", active);
    for (let turn = 0; turn < 6; turn++) {
      const chosen = preferredInitialAccount(cfg, "xai", Date.now(), null, active) ?? active;
      noteGenericPoolSelection(cfg, "xai", chosen);
      served.push(chosen);
      active = chosen;
    }
    expect(served).not.toContain(spent);
    expect(new Set(served).size).toBe(3);
  });
});

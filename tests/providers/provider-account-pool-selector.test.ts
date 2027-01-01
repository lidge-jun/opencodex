/** The account selector against the shared parity cases. */
import { describe, expect, test } from "bun:test";
import parity from "../fixtures/acp-parity/account-pool-cases.json";
import {
  ACCOUNT_POOL_STRATEGIES, DEFAULT_ACCOUNT_POOL_STRATEGY, MAX_POOL_ACCOUNTS_PER_REQUEST, isAccountPoolStrategy,
  poolAccountFromQuota, quotaCooldownUntil, selectPoolAccount, type AccountPoolStrategy, type PoolAccount, type PoolRequest,
} from "../../src/providers/account-pool/selector";
import type { UnifiedAccountQuota } from "../../src/providers/quota-unified/types";

describe("account pool selector", () => {
  test.each(parity.selections.map(item => [item.name, item] as const))("%s", (_name, item) => {
    expect(selectPoolAccount(item.request as PoolRequest) as unknown).toEqual(item.expected);
  });
  test.each(parity.cooldowns.map(item => [item.name, item] as const))("cooldown from %s", (_name, item) => {
    expect(quotaCooldownUntil(item.now, item.resetAt)).toBe(item.expected);
  });
  test.each(parity.readings.map(item => [item.name, item] as const))("reading: %s", (_name, item) => {
    expect(poolAccountFromQuota("a", item.quota as UnifiedAccountQuota | undefined, item.group, item.now, item.cooldownUntil) as unknown).toEqual(item.expected);
  });

  test("the default keeps the prompt cache, and only known names are strategies", () => {
    expect(DEFAULT_ACCOUNT_POOL_STRATEGY).toBe("sticky-cache");
    expect(ACCOUNT_POOL_STRATEGIES.every(isAccountPoolStrategy)).toBe(true);
    for (const value of ["sticky", "", null, undefined, 1]) expect(isAccountPoolStrategy(value)).toBe(false);
  });

  test("retrying every refusal always ends, on any strategy and any pool size", () => {
    for (const strategy of ACCOUNT_POOL_STRATEGIES) {
      for (let size = 0; size <= 12; size++) {
        const accounts: PoolAccount[] = Array.from({ length: size }, (_, index) => ({ id: `a${index}` }));
        const tried: string[] = [];
        for (let round = 0; round < 50; round++) {
          const choice = selectPoolAccount({ strategy: strategy as AccountPoolStrategy, accounts, now: 1, current: "a0", tried });
          if (!choice.ok) break;
          expect(tried).not.toContain(choice.id);
          tried.push(choice.id);
        }
        expect(tried.length).toBe(strategy === "pinned" ? Math.min(size, 1) : Math.min(size, MAX_POOL_ACCOUNTS_PER_REQUEST));
      }
    }
  });
});

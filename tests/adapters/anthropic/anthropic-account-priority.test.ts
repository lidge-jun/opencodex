import { rotateAnthropicAccountOn429 } from "../../helpers/anthropic-shared-quota";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPoolRotationState } from "../../../src/codex/pool-rotation";
import { bindAnthropicSessionAffinity, clearAnthropicAccountPoolState, promoteAnthropicActiveAccount,
  resetAnthropicRoutingForManualSelection, resolveAnthropicAccountForSession } from "../../../src/oauth/anthropic-routing";
import { captureOAuthAccountSelection, getAccountSet, saveCredential, setActiveAccount,
  setAnthropicAccountPriorityForInstance, setAnthropicAccountThreshold } from "../../../src/oauth/store";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import type { OcxConfig, OcxAccountPoolRotationStrategy } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { handleAnthropicAccountPriority } from "../../../src/server/management/anthropic-account-priority";

const oldHome = process.env.OPENCODEX_HOME;
let home: string;
let ids: [string, string, string];
function config(strategy: OcxAccountPoolRotationStrategy = "quota", enabled = true): OcxConfig {
  return { port: 0, defaultProvider: "anthropic", providers: {
    anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
  }, anthropicAccountPool: { enabled, strategy, quotaWindow: "five-hour", autoSwitchThreshold: 80 } };
}
function quota(id: string, percent: number) {
  const resetAt = Date.now() + 3600_000;
  setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: percent, weeklyPercent: percent,
    fiveHourResetAt: resetAt, weeklyResetAt: resetAt, updatedAt: Date.now() });
}
const setPriority = (id: string, priority: number | null) => setAnthropicAccountPriorityForInstance("anthropic", id, priority);
const pick = (session: string | null, cfg = config()) => resolveAnthropicAccountForSession(session, cfg);
function put(body: unknown, cfg = config()) {
  return handleAnthropicAccountPriority(new Request("http://localhost/api/oauth/accounts/priority", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), cfg);
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-priority-")); process.env.OPENCODEX_HOME = home;
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache();
  for (let i = 0; i < 3; i++) await saveCredential("anthropic", { access: `synthetic-${i}`, refresh: `synthetic-refresh-${i}`,
    expires: Date.now() + 3600_000, accountId: `priority-${i}` });
  ids = getAccountSet("anthropic")!.accounts.map(row => row.id).sort() as typeof ids;
  await setActiveAccount("anthropic", ids[0]);
  const first = pick("setup");
  await promoteAnthropicActiveAccount(first.accountId!, captureOAuthAccountSelection("anthropic"), { config: config(), reason: first.reason });
});
afterEach(() => {
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache();
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  removeTreeWithRetry(home);
});

test("the default order is stored as absence and an unordered pool routes as before", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 5);
  const before = pick("new");
  expect(await setPriority(b, 0)).toBe(true);
  expect(readFileSync(join(home, "auth.json"), "utf8")).not.toContain("\"priority\"");
  expect(pick("new")).toEqual(before);
  await setPriority(b, 2);
  expect(getAccountSet("anthropic")!.accounts.find(row => row.id === b)!.priority).toBe(2);
  await setPriority(b, null);
  expect(getAccountSet("anthropic")!.accounts.find(row => row.id === b)!.priority).toBeUndefined();
  expect(await setPriority("missing", 1)).toBe(false);
  await expect(setPriority(b, 101)).rejects.toThrow();
});

for (const strategy of ["quota", "fill-first", "round-robin"] as const) {
  test(`${strategy}: a new session goes to the earliest tier that has headroom`, async () => {
    const [a, b, c] = ids; const cfg = config(strategy);
    quota(a, 10); quota(b, 40); quota(c, 20);
    await setPriority(b, 2);
    // The active account `a` is healthy and least used, but `b` is ordered first.
    expect(pick("new", cfg).accountId).toBe(b);
    expect(pick(null, cfg).accountId).toBe(b);
    // A drained top tier falls through to the next one instead of holding the pool on it.
    quota(b, 95);
    expect([a, c]).toContain(pick("new", cfg).accountId!);
    await setPriority(c, -1);
    expect(pick("new", cfg).accountId).toBe(a);
  });
}

test("quota: usage still decides inside one tier", async () => {
  const [a, b, c] = ids;
  quota(a, 10); quota(b, 60); quota(c, 30);
  await setPriority(b, 1); await setPriority(c, 1);
  expect(pick("new")).toMatchObject({ accountId: c, reason: "lowest-usage" });
});

test("every tier drained keeps the unordered behaviour", async () => {
  const [a, b, c] = ids;
  quota(a, 90); quota(b, 99); quota(c, 95);
  await setPriority(b, 2);
  expect(pick("new").accountId).toBe(a);
});

test("a bound session and a manual choice outrank the order", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  bindAnthropicSessionAffinity("bound", a);
  await setPriority(b, 2);
  expect(pick("bound")).toMatchObject({ accountId: a, reason: "affinity" });
  await setActiveAccount("anthropic", a); resetAnthropicRoutingForManualSelection(a);
  expect(pick("fresh")).toMatchObject({ accountId: a, reason: "manual" });
});

test("a disabled pool ignores the order", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  await setPriority(b, 2);
  expect(pick("new", config("quota", false))).toMatchObject({ accountId: a, reason: "pool-disabled" });
});

test("a disabled pool also ignores the order during 429 recovery", async () => {
  const [a, b, c] = ids; quota(a, 90); quota(b, 20); quota(c, 50);
  const off = config("quota", false);
  const unordered = rotateAnthropicAccountOn429(off, a, "60");
  expect(unordered).toBe(b);
  await setActiveAccount("anthropic", a);
  clearAnthropicAccountPoolState();
  // `c` is ordered first, but pool-off recovery keeps the plain lowest-usage pick.
  await setPriority(c, 10);
  expect(rotateAnthropicAccountOn429(off, a, "60")).toBe(b);
});

test("a strict model route keeps its declared account order", async () => {
  const [a, b, c] = ids; quota(a, 10); quota(b, 10); quota(c, 10);
  await setPriority(c, 2);
  const decision = { position: 1, accounts: [b, c], fallback: false };
  expect(resolveAnthropicAccountForSession("routed", config("fill-first"), Date.now(), decision).accountId).toBe(b);
});

test("PUT /api/oauth/accounts/priority validates and persists", async () => {
  const [a] = ids;
  const ok = await put({ provider: "anthropic", accountId: a, priority: -2 });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true, provider: "anthropic", accountId: a, priority: -2 });
  expect(getAccountSet("anthropic")!.accounts.find(row => row.id === a)!.priority).toBe(-2);
  expect(await (await put({ provider: "anthropic", accountId: a, priority: null })).json()).toMatchObject({ priority: 0 });
  expect(getAccountSet("anthropic")!.accounts.find(row => row.id === a)!.priority).toBeUndefined();
  for (const priority of [undefined, "1", 1.5, 101, -101, true]) {
    expect((await put({ provider: "anthropic", accountId: a, priority })).status).toBe(400);
  }
  expect((await put({ provider: "openai", accountId: a, priority: 1 })).status).toBe(400);
  expect((await put({ provider: "anthropic", priority: 1 })).status).toBe(400);
  expect((await put({ provider: "anthropic", accountId: "missing", priority: 1 })).status).toBe(404);
  expect((await put([])).status).toBe(400);
});

test("priority before routing initialization selects the top tier", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  clearAnthropicAccountPoolState();
  await setPriority(b, 2);
  expect(pick("first").accountId).toBe(b);
});

test("priority survives fresh routing state without inventing a manual choice", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  await setPriority(b, 2);
  clearAnthropicAccountPoolState();
  expect(pick("after-restart").accountId).toBe(b);
});

test("manual selection survives fresh routing state after a priority write", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  await setPriority(b, 2);
  await setActiveAccount("anthropic", a);
  clearAnthropicAccountPoolState();
  expect(pick("manual-after-restart")).toMatchObject({ accountId: a, reason: "manual" });
});

test("a pending manual choice survives a later priority write and a restart", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  await setActiveAccount("anthropic", a);
  await setPriority(b, 2);
  clearAnthropicAccountPoolState();
  expect(pick("manual-then-priority")).toMatchObject({ accountId: a, reason: "manual" });
});

test("a threshold write after a priority write does not revive a manual choice", async () => {
  const [a, b] = ids; quota(a, 10); quota(b, 10);
  await setPriority(b, 2);
  expect(await setAnthropicAccountThreshold(a, 70)).toBe(true);
  clearAnthropicAccountPoolState();
  expect(pick("priority-then-threshold").accountId).toBe(b);
});

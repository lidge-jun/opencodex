/** `/api/antigravity-acp/accounts` returns each account's quota without holding the list for a slow CLI. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parity from "../fixtures/acp-parity/agy-usage-cases.json";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { chooseAgyAccount, clearAgyPoolStateForTests, noteAgyQuotaRefusal } from "../../src/adapters/agy-acp/pool";
import { clearAgyUsageCacheForTests, type AgyUsageDeps } from "../../src/adapters/agy-acp/usage";
import type { UnifiedAccountQuota } from "../../src/providers/quota-unified/types";
import { handleAgyAccounts } from "../../src/server/management/agy-account-routes";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let profiles = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-agy-quota-route-"));
  process.env.OPENCODEX_HOME = home;
  profiles = join(home, "profiles");
  mkdirSync(join(profiles, "work", "antigravity-cli"), { recursive: true });
  for (const dir of [profiles, join(profiles, "work")]) chmodSync(dir, 0o700);
  writeFileSync(join(profiles, "work", "antigravity-cli", "antigravity-oauth-token"), "fixture", { mode: 0o600 });
  clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); clearAgyPoolStateForTests();
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); clearAgyPoolStateForTests();
  removeTreeWithRetry(home);
});

const signedOut = { code: 1, stdout: "", stderr: "Error: Please sign in to view account usage." };
const signedIn = { code: 0, stdout: JSON.stringify(parity.cases[0]!.stdout), stderr: "" };

function client(usage: (args: string[]) => Promise<typeof signedIn>, provider: Record<string, unknown> = {}, openTerminal: (name: string) => Promise<void> = async () => {}) {
  const launched: string[][] = [];
  const deps: AgyUsageDeps = {
    binary: process.execPath,
    run: async (_binary, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "1.6.4", stderr: "" };
      if (args[0] === "help") return { code: 0, stdout: "", stderr: "  usage  Show account quota usage" };
      launched.push(args);
      return usage(args);
    },
  };
  const call = async (query = "", wait?: number, body?: unknown) => {
    const url = new URL(`http://localhost:10100/api/antigravity-acp/accounts${query}`);
    const req = new Request(url, body ? { method: "POST", body: JSON.stringify(body) } : {});
    const ctx = { req, url, principal: "gui-session", trustedLoopbackIngress: true, config: { port: 10100, providers: { other: { adapter: "openai-chat" }, "antigravity-acp": { adapter: "agy-acp", ...provider }, second: { adapter: "agy-acp", quotaPolling: false, accountPoolStrategy: "pinned" } } } };
    const response = await handleAgyAccounts(ctx as unknown as Parameters<typeof handleAgyAccounts>[0], openTerminal, profiles, { deps, wait });
    return { status: response.status, body: await response.json() as { pending?: string; error?: string; names: string[]; accounts: Array<{ name: string; quota: UnifiedAccountQuota; checking?: boolean; cooldownUntil?: number }> } };
  };
  return { call, launched };
}

test.skipIf(process.platform === "win32")("every account carries its own quota, cached until a refresh", async () => {
  const { call, launched } = client(async args => args[0] === "--gemini_dir" ? signedOut : signedIn);
  const first = await call();
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ provider: "antigravity-acp", strategy: "sticky-cache", current: ["default"] });
  expect(first.body.accounts.map(row => [row.name, row.quota.status, row.quota.provider])).toEqual([
    ["default", "ok", "antigravity-acp"], ["work", "needs_login", "antigravity-acp"],
  ]);
  expect(first.body.accounts[0]!.quota.groups as unknown).toEqual(parity.cases[0]!.expected.groups);
  await call();
  expect(launched).toHaveLength(2);
  await call("?refresh=1");
  expect(launched).toHaveLength(4);
  // Selecting an account answers from what is known.
  expect((await call("", undefined, { action: "use", name: "work" })).body.accounts[0]!.quota.status).toBe("ok");
  expect(launched).toHaveLength(4);
});

test.skipIf(process.platform === "win32")("a slow CLI does not hold the list, and its answer is there on the next read", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { call } = client(async () => { await gate; return signedIn; });
  const waiting = await call("", 5);
  expect(waiting.body.names).toEqual(["default", "work"]);
  expect(waiting.body.accounts.map(row => [row.quota.detail, row.checking])).toEqual([["checking", true], ["checking", true]]);
  release();
  expect((await call("", 5_000)).body.accounts.map(row => [row.quota.status, row.checking])).toEqual([["ok", undefined], ["ok", undefined]]);
});

test.skipIf(process.platform === "win32")("an account deleted while a refresh waits does not come back with it", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { call } = client(async () => { await gate; return signedIn; });
  const refresh = call("?refresh=1");
  expect((await call("", undefined, { action: "remove", name: "work" })).body.names).toEqual(["default"]);
  release();
  expect((await refresh).body).toMatchObject({ names: ["default"], accounts: [{ name: "default", quota: { accountId: "default", status: "ok" } }] });
});

test.skipIf(process.platform === "win32")("a cooldown and the account in use are reported", async () => {
  const { call } = client(async () => signedIn, { quotaPolling: false });
  noteAgyQuotaRefusal({ provider: { quotaPolling: false }, profiles }, "default", "gemini-4-argon");
  expect(chooseAgyAccount({ provider: { quotaPolling: false }, profiles }, { model: "gemini-4-argon" })).toEqual({ ok: true, id: "work" });
  const { body } = await call();
  expect(body.accounts.map(row => typeof row.cooldownUntil)).toEqual(["number", "undefined"]);
  expect(body).toMatchObject({ current: ["work", "default"] });
});

test.skipIf(process.platform === "win32")("a named provider row answers with its own strategy and polling setting", async () => {
  const { call, launched } = client(async () => signedIn);
  const second = await call("?provider=second");
  expect(second.body).toMatchObject({ provider: "second", strategy: "pinned" });
  expect(second.body.accounts.map(row => [row.quota.provider, row.quota.detail])).toEqual([["second", "polling_off"], ["second", "polling_off"]]);
  expect(launched).toHaveLength(0);
  expect((await call("?provider=second", undefined, { action: "use", name: "work" })).body).toMatchObject({ provider: "second", selected: "work" });
  expect((await call()).body).toMatchObject({ provider: "antigravity-acp", strategy: "sticky-cache" });
  for (const name of ["other", "missing", ""]) expect((await call("?provider=" + name)).status).toBe(404);
});

test.skipIf(process.platform === "win32")("polling off reads only on refresh", async () => {
  const { call, launched } = client(async () => signedIn, { quotaPolling: false });
  expect((await call()).body.accounts.map(row => row.quota.detail)).toEqual(["polling_off", "polling_off"]);
  expect(launched).toHaveLength(0);
  expect((await call("?refresh=1")).body.accounts.map(row => row.quota.status)).toEqual(["ok", "ok"]);
});

test.skipIf(process.platform !== "darwin")("an account added without a nickname gets the next free name and signs in at once", async () => {
  mkdirSync(join(profiles, "account-3")); // Signed out: not listed, but its name is taken.
  const opened: string[] = [];
  let fail = false;
  const { call } = client(async () => signedIn, {}, async name => { opened.push(name); if (fail) throw new Error("no terminal"); });
  const add = async (body: Record<string, unknown> = {}) => { const { status, body: answer } = await call("", undefined, { action: "add", ...body }); return [status, answer.pending ?? answer.error]; };
  expect(await add()).toEqual([202, "account-2"]);
  // The first sign-in is still open, so a second one cannot claim the same name.
  expect(await add({ name: "" })).toEqual([202, "account-4"]);
  fail = true;
  expect(await add()).toEqual([503, "terminal_unavailable"]);
  fail = false;
  expect(await add()).toEqual([202, "account-5"]);
  expect(opened).toEqual(["account-2", "account-4", "account-5", "account-5"]);
  expect(await add({ name: "home" })).toEqual([202, "home"]);
  for (const name of ["Bad Name", 7, null]) expect(await add({ name })).toEqual([400, "invalid_request"]);
  for (const action of ["use", "remove"]) expect((await call("", undefined, { action })).status).toBeGreaterThanOrEqual(400);
});

test.skipIf(process.platform === "win32")("GET /api/antigravity-acp/accounts projects login --status email through privacy.maskEmails and exposes planLabel", async () => {
  const deps: AgyUsageDeps = {
    binary: process.execPath,
    run: async (_binary, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "1.6.4", stderr: "" };
      if (args[0] === "help") return { code: 0, stdout: "", stderr: "  login  Sign in\n  usage  Show account quota usage" };
      if (args.includes("login")) {
        return args[0] === "--gemini_dir"
          ? { code: 0, stdout: "Signed in as work@example.com (Google OAuth).\n", stderr: "" }
          : { code: 0, stdout: "Signed in as owner@example.com (Google AI Pro).\n", stderr: "" };
      }
      return signedIn;
    },
  };
  const callWithPrivacy = async (maskEmails?: boolean) => {
    const url = new URL("http://localhost:10100/api/antigravity-acp/accounts");
    const req = new Request(url);
    const ctx = {
      req,
      url,
      principal: "gui-session",
      trustedLoopbackIngress: true,
      config: {
        port: 10100,
        ...(maskEmails !== undefined ? { privacy: { maskEmails } } : {}),
        providers: { "antigravity-acp": { adapter: "agy-acp" } },
      },
    };
    const response = await handleAgyAccounts(ctx as unknown as Parameters<typeof handleAgyAccounts>[0], async () => {}, profiles, { deps });
    return await response.json() as { accounts: Array<{ name: string; quota: UnifiedAccountQuota }> };
  };

  // Default (fail-closed): emails are masked; Google OAuth is omitted from planLabel.
  const masked = await callWithPrivacy();
  expect(masked.accounts.map(a => [a.name, a.quota.accountLabel, a.quota.planLabel])).toEqual([
    ["default", "o***r@example.com", "Google AI Pro"],
    ["work", "w***k@example.com", undefined],
  ]);

  // With privacy.maskEmails === false: unmasked emails project immediately from the cached reading.
  const unmasked = await callWithPrivacy(false);
  expect(unmasked.accounts.map(a => [a.name, a.quota.accountLabel, a.quota.planLabel])).toEqual([
    ["default", "owner@example.com", "Google AI Pro"],
    ["work", "work@example.com", undefined],
  ]);
});

test.skipIf(process.platform === "win32")("GET /api/antigravity-acp/accounts omits planLabel containing @ so privacy.maskEmails never leaks raw email", async () => {
  const deps: AgyUsageDeps = {
    binary: process.execPath,
    run: async (_binary, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "1.6.4", stderr: "" };
      if (args[0] === "help") return { code: 0, stdout: "", stderr: "  login  Sign in\n  usage  Show account quota usage" };
      if (args.includes("login")) {
        return { code: 0, stdout: "Signed in as leak@example.com (leak@example.com).\n", stderr: "" };
      }
      return signedIn;
    },
  };
  const url = new URL("http://localhost:10100/api/antigravity-acp/accounts");
  const req = new Request(url);
  const ctx = {
    req,
    url,
    principal: "gui-session",
    trustedLoopbackIngress: true,
    config: {
      port: 10100,
      privacy: { maskEmails: true },
      providers: { "antigravity-acp": { adapter: "agy-acp" } },
    },
  };
  const response = await handleAgyAccounts(ctx as unknown as Parameters<typeof handleAgyAccounts>[0], async () => {}, profiles, { deps });
  const body = await response.json() as { accounts: Array<{ name: string; quota: UnifiedAccountQuota }> };
  expect(JSON.stringify(body)).not.toContain("leak@example.com");
  expect(body.accounts[0]?.quota.accountLabel).toBe("l***k@example.com");
  expect(body.accounts[0]?.quota.planLabel).toBeUndefined();
});

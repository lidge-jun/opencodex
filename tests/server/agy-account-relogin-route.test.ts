/** The re-login actions of `/api/antigravity-acp/accounts`. No Terminal opens and no real agy runs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parity from "../fixtures/acp-parity/agy-usage-cases.json";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { clearAgyPoolStateForTests, noteAgyQuotaRefusal } from "../../src/adapters/agy-acp/pool";
import { selectProfile } from "../../src/adapters/agy-acp/profiles";
import { activeRelogin, reloginProfile } from "../../src/adapters/agy-acp/relogin";
import { clearAgyUsageCacheForTests, type AgyUsageDeps } from "../../src/adapters/agy-acp/usage";
import type { UnifiedAccountQuota } from "../../src/providers/quota-unified/types";
import { handleAgyAccounts, loginTerminalArgv } from "../../src/server/management/agy-account-routes";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Row = { name: string; quota: UnifiedAccountQuota; checking?: boolean; cooldownUntil?: number; relogin?: string };
type Answer = { status: number; body: { error?: string; names: string[]; selected: string; current?: string[]; accounts: Row[] } };
type Request_ = { method?: string; body?: unknown; query?: string; principal?: string; provider?: Record<string, unknown>; maskEmails?: boolean; wait?: number };

const previousHome = process.env.OPENCODEX_HOME;
const usageReply = { code: 0, stdout: JSON.stringify(parity.cases[0]!.stdout), stderr: "" };
let home = "", profiles = "";
/** Email and plan that agy login --status prints, by the content of the credential file. */
let identities: Record<string, string> = {};
let opened: Array<{ name: string; ticket: string }> = [];
let terminalFails = false;
/** A Terminal that has not answered yet. */
let opening: Promise<void> | undefined;
/** The CLI answers no usage command before this settles. */
let cliReady: Promise<void> = Promise.resolve();

const tokenFile = (dir: string) => join(dir, "antigravity-cli", "antigravity-oauth-token");
const signIn = (dir: string, token: string) => {
  mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
  writeFileSync(tokenFile(dir), token, { mode: 0o600 });
};
const clearAll = () => { clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); clearAgyPoolStateForTests(); };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-agy-relogin-route-"));
  process.env.OPENCODEX_HOME = home;
  profiles = join(home, "profiles");
  for (const name of ["home", "work"]) signIn(join(profiles, name), "old");
  for (const dir of [profiles, join(profiles, "home"), join(profiles, "work")]) chmodSync(dir, 0o700);
  identities = { new: "Signed in as fresh@example.com (Google AI Pro)." };
  opened = []; terminalFails = false; opening = undefined; cliReady = Promise.resolve();
  clearAll();
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  clearAll();
  await removeTreeWithRetry(home);
});

/** An old credential is signed out, a new one is not. */
const deps: AgyUsageDeps = {
  binary: process.execPath,
  run: async (_binary, args) => {
    if (args[0] === "--version") return { code: 0, stdout: "1.6.4", stderr: "" };
    if (args[0] === "help") return { code: 0, stdout: "", stderr: "  login  Sign in\n  usage  Show account quota usage" };
    await cliReady;
    const at = args.indexOf("--gemini_dir");
    const token = at < 0 ? "default" : readFileSync(tokenFile(args[at + 1]!), "utf8");
    if (token === "old") return { code: 1, stdout: "", stderr: "Error: Please sign in to view account usage." };
    return args.includes("login") ? { code: 0, stdout: (identities[token] ?? "Signed in as host@example.com.") + "\n", stderr: "" } : usageReply;
  },
};

async function call({ method, body, query = "", principal = "gui-session", provider = {}, maskEmails, wait }: Request_ = {}): Promise<Answer> {
  const url = new URL("http://localhost:10100/api/antigravity-acp/accounts" + query);
  const req = new Request(url, body ? { method: method ?? "POST", body: JSON.stringify(body) } : {});
  const config = { port: 10100, ...(maskEmails === undefined ? {} : { privacy: { maskEmails } }), providers: { "antigravity-acp": { adapter: "agy-acp", ...provider } } };
  const response = await handleAgyAccounts({ req, url, principal, trustedLoopbackIngress: true, config } as unknown as Parameters<typeof handleAgyAccounts>[0],
    async (name, ticket) => { opened.push({ name, ticket: ticket! }); await opening; if (terminalFails) throw new Error("no terminal"); }, profiles, { deps, wait, platform: "darwin" });
  return { status: response.status, body: await response.json() as Answer["body"] };
}
const relogin = (name: unknown, more: Request_ = {}) => call({ body: { action: "relogin", name }, ...more });
const row = (answer: Answer, name: string) => answer.body.accounts.find(account => account.name === name)!;
/** What the Terminal does with its reservation. */
const finish = (at = opened.length - 1, token = "new") => reloginProfile(opened[at]!.name, async dir => { if (dir) signIn(dir, token); }, { config: home, root: profiles, reserved: opened[at]!.ticket });

describe.skipIf(process.platform === "win32")("one-click re-login", () => {
  test("a signed-out account signs in again under the same label, and its new email, plan and quota follow", async () => {
    selectProfile("work", home, profiles);
    noteAgyQuotaRefusal({ provider: {}, profiles }, "work", "gemini-4-argon");
    const before = await call();
    expect(row(before, "work")).toMatchObject({ quota: { status: "needs_login" }, cooldownUntil: expect.any(Number) });
    const started = await relogin("work");
    expect([started.status, row(started, "work").relogin, row(started, "home").relogin]).toEqual([202, "running", undefined]);
    expect(opened).toEqual([{ name: "work", ticket: expect.any(String) }]);
    expect(row(await call(), "work").relogin).toBe("running");
    await finish();
    const after = await call();
    expect([after.body.names, after.body.selected, after.body.current]).toEqual([before.body.names, "work", ["work"]]);
    const renewed = row(after, "work");
    expect(renewed.quota).toMatchObject({ status: "ok", accountLabel: "f***h@example.com", planLabel: "Google AI Pro" });
    expect([renewed.relogin, renewed.cooldownUntil]).toEqual([undefined, undefined]);
    expect(row(after, "home").quota.status).toBe("needs_login");
  });

  test("the reading after a re-login masks the email in both labels", async () => {
    identities = { new: "Signed in as fresh@example.com (fresh@example.com)." };
    await relogin("work");
    await finish();
    const masked = await call();
    expect(JSON.stringify(masked.body)).not.toContain("fresh@example.com");
    expect([row(masked, "work").quota.accountLabel, row(masked, "work").quota.planLabel]).toEqual(["f***h@example.com", undefined]);
    expect(row(await call({ maskEmails: false }), "work").quota.accountLabel).toBe("fresh@example.com");
  });

  test("the new login is read once even with automatic checks off", async () => {
    const provider = { quotaPolling: false };
    expect(row(await call({ provider }), "work").quota.detail).toBe("polling_off");
    await relogin("work", { provider });
    await finish();
    // Another action may be the first to notice. It must not wait for the CLI, and the reading must still arrive.
    let answer!: () => void;
    cliReady = new Promise<void>(resolve => { answer = resolve; });
    expect(row(await call({ provider, body: { action: "use", name: "home" } }), "work")).toMatchObject({ checking: true });
    answer();
    const after = await call({ provider });
    expect(row(after, "work").quota.status).toBe("ok");
    expect(row(after, "home").quota.detail).toBe("polling_off");
  });

  test("a sign-in from the command line is read once too", async () => {
    const provider = { quotaPolling: false };
    expect(row(await call({ provider }), "work").quota.detail).toBe("polling_off");
    await reloginProfile("work", async dir => signIn(dir!, "new"), { config: home, root: profiles });
    expect(row(await call({ provider }), "work").quota).toMatchObject({ status: "ok", accountLabel: "f***h@example.com" });
    expect(row(await call({ provider }), "home").quota.detail).toBe("polling_off");
  });

  test("a Terminal that fails late does not hide how the next sign-in ended", async () => {
    let settle!: () => void;
    opening = new Promise<void>(resolve => { settle = resolve; });
    const first = relogin("work");
    while (!opened.length) await Bun.sleep(1);
    await call({ body: { action: "cancel_relogin", name: "work" } });
    opening = undefined;
    expect((await relogin("work")).status).toBe(202);
    terminalFails = true;
    settle();
    expect((await first).status).toBe(503);
    expect(row(await call(), "work").relogin).toBe("running");
    await expect(reloginProfile("work", async () => { throw new Error("closed"); }, { config: home, root: profiles, reserved: opened[1]!.ticket })).rejects.toThrow("closed");
    expect(row(await call(), "work").relogin).toBe("failed");
  });

  test("a failed default sign-in invalidates the login without reporting success", async () => {
    await relogin("default");
    await expect(reloginProfile("default", async () => { throw new Error("closed"); },
      { config: home, root: profiles, reserved: opened[0]!.ticket })).rejects.toThrow("closed");
    expect(row(await call(), "default").relogin).toBe("failed");
    expect(row(await call(), "default").relogin).toBe("failed");
    await relogin("default");
    await finish();
    expect(row(await call(), "default").relogin).toBeUndefined();
  });

  test("Terminal explicitly inherits the proxy default storage choice even when unset", () => {
    const previous = process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
    try {
      delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
      expect(loginTerminalArgv("agy", "default", "ticket")).toContain("OPENCODEX_AGY_DEFAULT_FILE_STORAGE=0");
      process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1";
      expect(loginTerminalArgv("agy", "default", "ticket")).toContain("OPENCODEX_AGY_DEFAULT_FILE_STORAGE=1");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
      else process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = previous;
    }
  });

  test("the default login can sign in again too", async () => {
    expect(row(await call(), "default").quota.accountLabel).toBe("h***t@example.com");
    expect(row(await relogin("default"), "default").relogin).toBe("running");
    await finish();
    identities.default = "Signed in as other@example.com.";
    const after = row(await call(), "default");
    expect([after.quota.accountLabel, after.relogin]).toEqual(["o***r@example.com", undefined]);
  });

  test("a second click is refused, while other labels, cancelling and deleting still answer", async () => {
    const answers = await Promise.all([relogin("work"), relogin("work"), relogin("home")]);
    expect(answers.map(answer => answer.status).sort()).toEqual([202, 202, 409]);
    expect(opened.map(entry => entry.name).sort()).toEqual(["home", "work"]);
    expect(await relogin("work")).toMatchObject({ status: 409, body: { error: "relogin_running" } });
    const cancelled = await call({ body: { action: "cancel_relogin", name: "work" } });
    expect([cancelled.status, row(cancelled, "work").relogin, row(cancelled, "home").relogin]).toEqual([200, undefined, "running"]);
    await expect(finish(opened.findIndex(entry => entry.name === "work"))).rejects.toThrow("cancelled or replaced");
    expect((await relogin("work")).status).toBe(202);
    const removed = await call({ body: { action: "remove", name: "work" } });
    expect(removed.body.names).toEqual(["default", "home"]);
    await expect(finish()).rejects.toThrow();
    expect((await call()).body.names).toEqual(["default", "home"]);
  });

  test("a click survives a short config lock, and a cancel that cannot be done is not reported as done", async () => {
    await call({ body: { action: "use", name: "home" } });
    const hold = () => {
      const lock = new Database(join(home, "config-mutation.sqlite"));
      lock.exec("BEGIN IMMEDIATE");
      return () => { lock.exec("ROLLBACK"); lock.close(); };
    };
    setTimeout(hold(), 150);
    expect((await relogin("work")).status).toBe(202);
    const release = hold();
    try { await expect(call({ body: { action: "cancel_relogin", name: "work" } })).rejects.toThrow("Config mutation already in progress"); }
    finally { release(); }
    expect(row(await call(), "work").relogin).toBe("running");
    setTimeout(hold(), 150);
    expect(row(await call({ body: { action: "cancel_relogin", name: "work" } }), "work").relogin).toBeUndefined();
  }, 20_000);

  test("a sign-in that was closed is reported until the next one", async () => {
    await relogin("work");
    await expect(reloginProfile("work", async () => { throw new Error("closed"); }, { config: home, root: profiles, reserved: opened[0]!.ticket })).rejects.toThrow("closed");
    expect(row(await call(), "work")).toMatchObject({ relogin: "failed", quota: { status: "needs_login" } });
    expect(row(await call(), "work").relogin).toBe("failed");
    expect(row(await relogin("work"), "work").relogin).toBe("running");
    await finish();
    expect(row(await call(), "work").relogin).toBeUndefined();
  });

  test("a Terminal that cannot open leaves nothing behind", async () => {
    terminalFails = true;
    expect(await relogin("work")).toMatchObject({ status: 503, body: { error: "terminal_unavailable" } });
    expect(activeRelogin("work", profiles)).toBeUndefined();
    expect(row(await call(), "work").relogin).toBeUndefined();
    terminalFails = false;
    expect((await relogin("work")).status).toBe(202);
  });
});

test.skipIf(process.platform === "win32")("re-login checks the label and the caller before anything opens", async () => {
  for (const name of ["", "..", "../work", "work/..", "a\\b", "Work", 7]) {
    for (const action of ["relogin", "cancel_relogin"]) expect((await call({ body: { action, name } })).status).toBe(400);
  }
  expect(await relogin("missing")).toMatchObject({ status: 404, body: { error: "unknown_profile" } });
  expect(await relogin("work", { principal: "admin-token" })).toMatchObject({ status: 403, body: { error: "terminal_unavailable" } });
  expect(opened).toEqual([]);
});

test.skipIf(process.platform === "win32")("an account whose credential the CLI removed stays listed as signed out", async () => {
  rmSync(tokenFile(join(profiles, "work")));
  for (const answer of [await call(), await call({ query: "?refresh=1" }), await call({ body: { action: "use", name: "home" } })]) {
    expect(answer.body.names).toEqual(["default", "home", "work"]);
    expect(row(answer, "work").quota.status).toBe("needs_login");
  }
  expect((await call({ body: { action: "use", name: "work" } })).status).toBe(404);
  expect((await call({ body: { action: "remove", name: "work" } })).body.names).toEqual(["default", "home"]);
});

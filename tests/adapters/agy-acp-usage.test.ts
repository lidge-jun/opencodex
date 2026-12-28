/** Account quota from the official Antigravity CLI. Every CLI here is a script or a stub; no real agy runs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parity from "../fixtures/acp-parity/agy-usage-cases.json";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { AgyAcpTreeCleanupError } from "../../src/adapters/agy-acp/process";
import {
  agyLoginStatusArgs, agyQuotaFamily, agyUsageArgs, classifyAgyUsage, clearAgyUsageCacheForTests,
  parseAgyLoginStatus, peekAgyAccountQuota, probeAgyUsage,
  readAgyAccountQuota, runAgyCommand, type AgyQuotaRequest, type AgyUsageDeps,
} from "../../src/adapters/agy-acp/usage";

const reply = JSON.stringify(parity.cases[0]!.stdout);
const HELP = "Available subcommands:\n  update          Update CLI\n  usage           Show account quota usage\n";
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ocx-agy-usage-")); clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); });

describe("parity cases", () => {
  test.each(parity.cases.map(item => [item.name, item] as const))("%s", (_name, item) => {
    const stdout = typeof item.stdout === "string" ? item.stdout : JSON.stringify(item.stdout);
    expect(classifyAgyUsage({ code: item.code, stdout, stderr: item.stderr }) as unknown).toEqual(item.expected);
  });
  test("each model spends from its family's group", () => {
    for (const [model, family] of parity.modelFamilies) expect(agyQuotaFamily(model!) as string).toBe(family!);
  });
  test("account flags use underscores and come before the subcommand", () => {
    for (const item of parity.arguments) expect(agyUsageArgs(item.profileDir, item.subcommand)).toEqual(item.args);
  });
});

/** A signed-in named account, as agy leaves it on disk. */
function namedAccount(name: string): string {
  const root = join(dir, "profiles");
  mkdirSync(join(root, name, "antigravity-cli"), { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700); chmodSync(join(root, name), 0o700);
  writeFileSync(join(root, name, "antigravity-cli", "antigravity-oauth-token"), "fixture", { mode: 0o600 });
  return root;
}
function stub(answer: (args: string[], env: Record<string, string>) => { code?: number; stdout?: string; stderr?: string } | undefined, version = "1.6.4", help = HELP) {
  const calls: Array<{ args: string[]; env: Record<string, string>; cwd: string }> = [];
  const deps: AgyUsageDeps = {
    binary: process.execPath, profiles: join(dir, "profiles"),
    run: async (_binary, args, options) => {
      if (args[0] === "--version") return { code: 0, stdout: version, stderr: "" };
      if (args[0] === "help") return { code: 0, stdout: "", stderr: help };
      calls.push({ args, env: options.env, cwd: options.cwd });
      const result = answer(args, options.env);
      return result && { code: result.code ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
  };
  return { deps, calls };
}
const probe = (name: string, deps: AgyUsageDeps) => probeAgyUsage(name, {}, join(dir, "home"), deps);

describe("probe", () => {
  test("the default account uses the CLI's own login storage and a scoped environment", async () => {
    const { deps, calls } = stub(() => ({ stdout: reply }));
    expect((await probe("default", { ...deps, hostEnv: { SECRET_TEST: "secret" } })).status).toBe("ok");
    expect(calls.map(call => call.args)).toEqual([["usage", "--json"]]);
    expect(calls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(calls[0]!.env.SECRET_TEST).toBeUndefined();
    expect(existsSync(calls[0]!.cwd)).toBe(false);
  });

  test("explicit default file storage reaches the CLI quota probe", async () => {
    const { deps, calls } = stub(() => ({ stdout: reply }));
    const hostEnv = { OPENCODEX_AGY_DEFAULT_FILE_STORAGE: "1" };
    expect((await probe("default", { ...deps, hostEnv })).status).toBe("ok");
    expect(calls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
  });

  test("a leftover default token file never forces file storage, which would hide a keychain login", async () => {
    mkdirSync(join(dir, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "fixture");
    const { deps, calls } = stub((_args, env) => env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
      ? { code: 1, stderr: "Error: Please sign in to view account usage." } : { stdout: reply });
    expect((await probe("default", { ...deps, hostEnv: { HOME: dir } })).status).toBe("ok");
    expect(calls.map(call => call.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE)).toEqual([undefined]);
  });

  test.skipIf(process.platform === "win32")("a named account is addressed by directory with file token storage", async () => {
    const root = namedAccount("work");
    const { deps, calls } = stub(() => ({ code: 1, stderr: "Error: Please sign in to view account usage." }));
    expect(await probe("work", deps)).toEqual({ status: "needs_login" });
    expect(calls.map(call => call.args)).toEqual([["--gemini_dir", join(root, "work"), "--app_data_dir", "antigravity-cli", "usage", "--json"]]);
    expect(calls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
  });

  test("a CLI without the usage subcommand gets the slash command, and a model turn is refused", async () => {
    const spent = JSON.stringify({ ...JSON.parse(reply), num_turns: 1 });
    const { deps, calls } = stub(() => ({ stdout: spent }), "1.5.20", "Available subcommands:\n  update          Update CLI and usage data\n");
    expect(await probe("default", deps)).toEqual({ status: "error", detail: "invalid_output" });
    expect(calls.map(call => call.args)).toEqual([["-p", "/usage", "--output-format", "json", "--print-timeout", "25s"]]);
  });

  test("an outdated, unreadable or missing CLI never receives a usage command", async () => {
    const outdated = stub(() => ({ stdout: reply }), "1.5.19");
    expect(await probe("default", outdated.deps)).toEqual({ status: "unavailable", detail: "cli_outdated" });
    clearAgyVersionCacheForTests();
    const unreadable = stub(() => ({ stdout: reply }), "unknown");
    expect(await probe("default", unreadable.deps)).toEqual({ status: "error", detail: "probe_failed" });
    expect([...outdated.calls, ...unreadable.calls]).toEqual([]);
    expect(await probe("default", { binary: join(dir, "missing") })).toEqual({ status: "unavailable", detail: "cli_missing" });
  });

  test("an unconfirmed tree cleanup keeps the probe workspace", async () => {
    for (const [error, kept] of [[new AgyAcpTreeCleanupError("linux"), true], [new Error("other"), false]] as const) {
      let cwd = "";
      const { deps } = stub(() => undefined);
      const run = deps.run!;
      const result = await probe("default", { ...deps, run: async (binary, args, options) => {
        if (args[0] !== "usage") return run(binary, args, options);
        cwd = options.cwd;
        throw error;
      } });
      expect(result).toEqual({ status: "error", detail: "probe_failed" });
      expect(existsSync(cwd)).toBe(kept);
      if (kept) rmSync(cwd, { recursive: true, force: true });
    }
  });
});

const fakeChild = () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, stdin: Object.assign(new EventEmitter(), { end() {} }), stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  return child;
};

describe("child process", () => {
  test("a natural Windows exit keeps the answer without an unconfirmable tree reap", async () => {
    const run = async (platform: NodeJS.Platform) => {
      let reaped = 0;
      const child = fakeChild();
      const spawn = () => { queueMicrotask(() => { child.stdout.emit("data", Buffer.from("{}")); child.stderr.emit("data", Buffer.from("note")); child.emit("close", 0); }); return child as never; };
      const output = await runAgyCommand("agy", [], { cwd: dir, env: {}, timeout: 1000 }, { spawn, platform, reap: async () => { reaped++; throw new Error("tree unconfirmed"); } }).catch(() => "threw");
      return { output, reaped };
    };
    expect(await run("win32")).toEqual({ output: { code: 0, stdout: "{}", stderr: "note" }, reaped: 0 });
    expect(await run("linux")).toEqual({ output: "threw", reaped: 1 });
  });

  test("a child still running at the deadline is reaped on Windows too", async () => {
    let reaped = 0;
    expect(await runAgyCommand("agy", [], { cwd: dir, env: {}, timeout: 5 }, { spawn: () => fakeChild() as never, platform: "win32", reap: async () => { reaped++; } })).toBeUndefined();
    expect(reaped).toBe(1);
  });

  test.skipIf(process.platform === "win32")("a timeout stops the real process", async () => {
    const bin = join(dir, "agy"), pidfile = join(dir, "pid");
    writeFileSync(bin, `#!${process.execPath}\nif (process.argv[2] === "--version") console.log("1.6.4"); else if (process.argv[2] === "help") console.error(${JSON.stringify(HELP)}); else { require("node:fs").writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); setInterval(() => {}, 1000); }\n`);
    chmodSync(bin, 0o755);
    // The two offline checks start real processes too, so a loaded machine needs more than a moment.
    expect(await probe("default", { binary: bin, budgetMs: 6_000 })).toEqual({ status: "error", detail: "probe_failed" });
    const pid = Number(readFileSync(pidfile, "utf8"));
    // Bun can report the exit a moment before its own waitpid collects the child.
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const deadline = Date.now() + 2_000;
    while (alive() && Date.now() < deadline) await Bun.sleep(10);
    expect(alive()).toBe(false);
  }, 15_000);
});

describe("cache", () => {
  const request = (deps: AgyUsageDeps, provider: AgyQuotaRequest["provider"] = {}): AgyQuotaRequest =>
    ({ providerName: "antigravity-acp", account: "default", provider, configDir: join(dir, "home"), deps });

  test("a reading is reused for a minute, a refresh reads again, and parallel requests share one probe", async () => {
    const { deps, calls } = stub(() => ({ stdout: reply }));
    const [first, second] = await Promise.all([readAgyAccountQuota(request(deps)), readAgyAccountQuota(request(deps), true)]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ provider: "antigravity-acp", accountId: "default", source: "agy-cli", status: "ok", stale: false });
    await readAgyAccountQuota(request(deps));
    expect(calls).toHaveLength(1);
    await readAgyAccountQuota(request(deps), true);
    expect(calls).toHaveLength(2);
    expect(peekAgyAccountQuota(request(deps), first.updatedAt! + 61_000)).toMatchObject({ stale: true });
  });

  test("another network route is another probe, and one login is never probed twice at once", async () => {
    let active = 0, peak = 0;
    const { deps, calls } = stub(() => ({ stdout: reply }));
    const run = deps.run!;
    const slow: AgyUsageDeps = { ...deps, run: async (...args) => {
      peak = Math.max(peak, ++active);
      await Bun.sleep(5);
      try { return await run(...args); } finally { active--; }
    } };
    const route = (port: number) => readAgyAccountQuota(request(slow, { proxy: `http://127.0.0.1:${port}` }));
    const readings = await Promise.all([route(9), route(9), route(10)]);
    expect(readings.map(reading => reading.status)).toEqual(["ok", "ok", "ok"]);
    expect(calls).toHaveLength(2);
    expect(peak).toBe(1);
  });

  test("with polling off only a refresh reads", async () => {
    const { deps, calls } = stub(() => ({ stdout: reply }));
    const quiet = request(deps, { quotaPolling: false });
    expect(await readAgyAccountQuota(quiet)).toMatchObject({ status: "unavailable", detail: "polling_off", updatedAt: null, groups: [] });
    expect(calls).toHaveLength(0);
    expect((await readAgyAccountQuota(quiet, true)).status).toBe("ok");
    expect((await readAgyAccountQuota(quiet)).status).toBe("ok");
    expect(calls).toHaveLength(1);
  });

  test("a failed attempt keeps the last reading as stale, and a sign-out clears it", async () => {
    let answer: { code: number; stdout?: string; stderr?: string } = { code: 0, stdout: reply };
    const { deps } = stub(() => answer);
    const good = await readAgyAccountQuota(request(deps));
    answer = { code: 2, stderr: "network" };
    expect(await readAgyAccountQuota(request(deps), true)).toEqual({ ...good, checkedAt: expect.any(Number), stale: true });
    answer = { code: 1, stderr: "Error: Please sign in to view account usage." };
    expect(await readAgyAccountQuota(request(deps), true)).toMatchObject({ status: "needs_login", groups: [], updatedAt: null, stale: false });
  });

  test("a named account that is not signed in reports it without a probe", async () => {
    const { deps, calls } = stub(() => ({ stdout: reply }));
    expect(await readAgyAccountQuota({ ...request(deps), account: "work" })).toMatchObject({ accountId: "work", status: "needs_login" });
    expect(calls).toHaveLength(0);
  });
});

describe("login --status email and plan display (D18)", () => {
  const HELP_WITH_LOGIN = "Available subcommands:\n  login           Sign in to your account\n  usage           Show account quota usage\n";
  const request = (deps: AgyUsageDeps, maskEmails?: boolean): AgyQuotaRequest => ({
    providerName: "antigravity-acp",
    account: "default",
    provider: {},
    ...(maskEmails !== undefined ? { maskEmails } : {}),
    configDir: join(dir, "home"),
    deps,
  });

  test("parseAgyLoginStatus extracts email and plan (including nested parentheses), omits Google OAuth and any plan containing @, and handles Pay-as-you-go", () => {
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as user@example.com (Google AI Pro).\n", stderr: "" }))
      .toEqual({ email: "user@example.com", planLabel: "Google AI Pro" });
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as user@example.com (Google AI Pro (Trial)).\n", stderr: "" }))
      .toEqual({ email: "user@example.com", planLabel: "Google AI Pro (Trial)" });
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as user@example.com (Google OAuth).\n", stderr: "" }))
      .toEqual({ email: "user@example.com" });
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as user@example.com (user@example.com).\n", stderr: "" }))
      .toEqual({ email: "user@example.com" });
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as user@example.com (Team team@example.com).\n", stderr: "" }))
      .toEqual({ email: "user@example.com" });
    expect(parseAgyLoginStatus({ code: 0, stdout: "Signed in as Pay-as-you-go.\n", stderr: "" }))
      .toEqual({ planLabel: "Pay-as-you-go" });
    expect(parseAgyLoginStatus({ code: 1, stdout: "Not signed in.\n", stderr: "" })).toBeUndefined();
    expect(parseAgyLoginStatus({ code: 0, stdout: "Unexpected text\n", stderr: "" })).toBeUndefined();
  });

  test("agyLoginStatusArgs builds default and named-profile underscore flags", () => {
    expect(agyLoginStatusArgs(undefined)).toEqual(["login", "--status"]);
    expect(agyLoginStatusArgs("/profiles/work")).toEqual([
      "--gemini_dir", "/profiles/work", "--app_data_dir", "antigravity-cli", "login", "--status",
    ]);
  });

  test("probeAgyUsage attaches email and plan when help lists login, and projects maskEmails live from cache", async () => {
    const { deps, calls } = stub(
      args => args.includes("login")
        ? { stdout: "Signed in as alice@example.com (Google AI Pro).\n" }
        : { stdout: reply },
      "1.6.4",
      HELP_WITH_LOGIN,
    );
    const masked = await readAgyAccountQuota(request(deps));
    expect(masked.accountLabel).toBe("a***e@example.com");
    expect(masked.planLabel).toBe("Google AI Pro");
    expect(calls.map(c => c.args)).toEqual([["usage", "--json"], ["login", "--status"]]);

    // Switching privacy.maskEmails to false immediately reveals the unmasked email without re-probing.
    const unmasked = await readAgyAccountQuota(request(deps, false));
    expect(unmasked.accountLabel).toBe("alice@example.com");
    expect(unmasked.planLabel).toBe("Google AI Pro");
    expect(calls).toHaveLength(2);
    expect(peekAgyAccountQuota(request(deps, true))?.accountLabel).toBe("a***e@example.com");
    expect(peekAgyAccountQuota(request(deps, false))?.accountLabel).toBe("alice@example.com");
  });

  test("login --status is gated on CLI >= 1.5.28 while usage still works on 1.5.20..1.5.27", async () => {
    const older = stub(
      args => args.includes("login")
        ? { stdout: "Signed in as oldcli@example.com (Google AI Pro).\n" }
        : { stdout: reply },
      "1.5.27",
      HELP_WITH_LOGIN,
    );
    const below = await readAgyAccountQuota(request(older.deps, false));
    expect(below.status).toBe("ok");
    expect(below.accountLabel).toBeUndefined();
    expect(below.planLabel).toBeUndefined();
    expect(older.calls.map(c => c.args)).toEqual([["usage", "--json"]]);

    clearAgyUsageCacheForTests();
    clearAgyVersionCacheForTests();

    const exact = stub(
      args => args.includes("login")
        ? { stdout: "Signed in as ready@example.com (Google AI Pro).\n" }
        : { stdout: reply },
      "1.5.28",
      HELP_WITH_LOGIN,
    );
    const atGate = await readAgyAccountQuota(request(exact.deps, false));
    expect(atGate.status).toBe("ok");
    expect(atGate.accountLabel).toBe("ready@example.com");
    expect(atGate.planLabel).toBe("Google AI Pro");
    expect(exact.calls.map(c => c.args)).toEqual([["usage", "--json"], ["login", "--status"]]);
  });

  test("privacy.maskEmails never leaks a raw email echoed inside the planLabel parentheses", async () => {
    const { deps } = stub(
      args => args.includes("login")
        ? { stdout: "Signed in as user@example.com (user@example.com).\n" }
        : { stdout: reply },
      "1.6.4",
      HELP_WITH_LOGIN,
    );
    const masked = await readAgyAccountQuota(request(deps, true));
    expect(masked.accountLabel).toBe("u***r@example.com");
    expect(masked.planLabel).toBeUndefined();
  });

  test("a failing login --status probe never downgrades a valid quota reading and does not carry stale email/plan across refresh", async () => {
    let failLogin = false;
    const { deps } = stub(
      args => args.includes("login")
        ? (failLogin ? { code: 1, stderr: "timeout" } : { stdout: "Signed in as persist@example.com (Google AI Pro).\n" })
        : { stdout: reply },
      "1.6.4",
      HELP_WITH_LOGIN,
    );
    const first = await readAgyAccountQuota(request(deps, false));
    expect(first.status).toBe("ok");
    expect(first.accountLabel).toBe("persist@example.com");
    expect(first.planLabel).toBe("Google AI Pro");

    failLogin = true;
    const refreshed = await readAgyAccountQuota(request(deps, false), true);
    expect(refreshed.status).toBe("ok");
    expect(refreshed.accountLabel).toBeUndefined();
    expect(refreshed.planLabel).toBeUndefined();
  });

  test("an explicit Not signed in login --status clears previously retained email/plan", async () => {
    let statusResp: { code: number; stdout: string; stderr: string } = {
      code: 0,
      stdout: "Signed in as old@example.com (Google AI Pro).\n",
      stderr: "",
    };
    const { deps } = stub(
      args => args.includes("login") ? statusResp : { stdout: reply },
      "1.6.4",
      HELP_WITH_LOGIN,
    );
    const first = await readAgyAccountQuota(request(deps, false));
    expect(first.accountLabel).toBe("old@example.com");
    expect(first.planLabel).toBe("Google AI Pro");

    statusResp = { code: 1, stdout: "Not signed in.\n", stderr: "" };
    const next = await readAgyAccountQuota(request(deps, false), true);
    expect(next.status).toBe("ok");
    expect(next.accountLabel).toBeUndefined();
    expect(next.planLabel).toBeUndefined();
  });

  test("stale retention keeps email/plan on transient error and clears them on sign-out", async () => {
    let usageResp: { code: number; stdout?: string; stderr?: string } = { code: 0, stdout: reply };
    const { deps } = stub(
      args => args.includes("login")
        ? { stdout: "Signed in as dev@example.com (Google AI Pro).\n" }
        : usageResp,
      "1.6.4",
      HELP_WITH_LOGIN,
    );
    const initial = await readAgyAccountQuota(request(deps, false));
    expect(initial.accountLabel).toBe("dev@example.com");
    expect(initial.planLabel).toBe("Google AI Pro");

    usageResp = { code: 2, stderr: "network" };
    const stale = await readAgyAccountQuota(request(deps, false), true);
    expect(stale.stale).toBe(true);
    expect(stale.accountLabel).toBe("dev@example.com");
    expect(stale.planLabel).toBe("Google AI Pro");

    usageResp = { code: 1, stderr: "Error: Please sign in to view account usage." };
    const signedOut = await readAgyAccountQuota(request(deps, false), true);
    expect(signedOut.status).toBe("needs_login");
    expect(signedOut.accountLabel).toBeUndefined();
    expect(signedOut.planLabel).toBeUndefined();
  });
});

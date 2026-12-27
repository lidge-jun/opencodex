import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cmdAccount } from "../../src/cli/account";
import { reserveRelogin } from "../../src/adapters/agy-acp/relogin";
import { cmdAgyStatus } from "../../src/cli/account-agy-status";
import { LINK_HOME_BASE, type AccountDeps } from "../../src/cli/account-api";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
let stdout: ReturnType<typeof spyOn>, stderr: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-account-state-");
  stdout = spyOn(console, "log").mockImplementation(() => {});
  stderr = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { stdout.mockRestore(); stderr.mockRestore(); home.remove(); });
const printed = () => stdout.mock.calls.map(call => String(call[0])).join("\n");
const errors = () => stderr.mock.calls.map(call => String(call[0])).join("\n");

function runtime(reply: (key: string, body: unknown) => { status?: number; json: unknown }) {
  const calls: Array<{ key: string; body?: unknown }> = [];
  const deps: AccountDeps = {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: (async (input, init) => {
      const url = new URL(String(input));
      const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
      const body = init?.body ? JSON.parse(String(init.body)) as unknown : undefined;
      calls.push({ key, ...(body === undefined ? {} : { body }) });
      const { status = 200, json } = reply(key, body);
      return Response.json(json, { status });
    }) as typeof fetch,
  };
  return { calls, deps };
}

describe("ocx account quota", () => {
  const snapshot = { schema: "ocx.unified-quotas/1", generatedAt: 1_800_000_000_000, providers: [], passiveKeyLimits: [] };
  test("defaults to passive and refresh filters the unified output by provider", async () => {
    const f = runtime(key => ({ json: key === "GET /api/providers" ? [{ name: "anthropic" }] : snapshot }));
    expect(await cmdAccount(["quota"], f.deps)).toBe(0);
    expect(printed()).toContain("No quota readings");
    stdout.mockClear();
    expect(await cmdAccount(["quota", "anthropic", "--refresh", "--json"], f.deps)).toBe(0);
    expect(f.calls.map(c => c.key)).toEqual(["GET /api/unified-quotas", "GET /api/providers", "GET /api/unified-quotas?provider=anthropic&refresh=1"]);
    expect(JSON.parse(printed())).toEqual(snapshot);
  });
  test.each([true, false])("unknown provider never requests a quota report (refresh=%s)", async refresh => {
    const f = runtime(() => ({ json: [{ name: "openai" }] }));
    expect(await cmdAccount(["quota", "typo", ...(refresh ? ["--refresh"] : []), "--json"], f.deps)).toBe(2);
    expect(f.calls).toEqual([{ key: "GET /api/providers" }]);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, reason: "invalid_arguments" });
    stdout.mockClear();
    expect(await cmdAccount(["quota", "openai", "--refresh", "--json"], runtime(() => ({ json: [{}] })).deps)).toBe(1);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, reason: "unconfirmed" });
  });

  test("invalid disabled flags anywhere in the provider roster stop refresh", async () => {
    for (const disabled of ["false", 0, null, {}, []]) {
      for (const name of ["openai", "other"]) {
        stdout.mockClear();
        const roster = [{ name, disabled }, ...(name === "openai" ? [] : [{ name: "openai" }])];
        const f = runtime(key => ({ json: key === "GET /api/providers" ? roster : snapshot }));
        expect(await cmdAccount(["quota", "openai", "--refresh", "--json"], f.deps)).toBe(1);
        expect(f.calls).toEqual([{ key: "GET /api/providers" }]);
        expect(JSON.parse(printed())).toMatchObject({ ok: false, reason: "unconfirmed" });
      }
    }
    for (const disabled of [false, true, undefined]) {
      stdout.mockClear();
      const f = runtime(key => ({ json: key === "GET /api/providers" ? [{ name: "openai", disabled }] : snapshot }));
      expect(await cmdAccount(["quota", "openai", "--refresh", "--json"], f.deps)).toBe(disabled ? 2 : 0);
      expect(f.calls).toHaveLength(disabled ? 1 : 2);
    }
  });

  test("rejects an unrelated or malformed snapshot", async () => {
    for (const json of [{}, { ...snapshot, providers: [{ provider: "other" }] }]) {
      stdout.mockClear();
      expect(await cmdAccount(["quota", "openai", "--json"], runtime(key => ({ json: key === "GET /api/providers" ? [{ name: "openai" }] : json })).deps)).toBe(1);
      expect(JSON.parse(printed())).toMatchObject({ ok: false, status: null });
    }
  });
});

test("account diagnostics uses the OAuth owner and validates provider identity", async () => {
  const report = { provider: "xai", activeAccountId: null, accounts: [], models: null };
  const f = runtime(() => ({ json: { ...report, token: "PRIVATE" } }));
  expect(await cmdAccount(["diagnostics", "xai"], f.deps)).toBe(0);
  expect(printed()).toContain("No stored account for xai");
  stdout.mockClear();
  expect(await cmdAccount(["diagnostics", "xai", "--json"], f.deps)).toBe(0);
  expect(JSON.parse(printed())).toEqual(report);
  expect(f.calls.map(c => c.key)).toEqual(Array(2).fill("GET /api/oauth/accounts/diagnostics?provider=xai"));
  expect(await cmdAccount(["diagnostics", "kiro"], f.deps)).toBe(1);
});

describe("ocx account failover", () => {
  const proxy = (start: number, apply = true) => {
    let value = start;
    return runtime((key, body) => {
      if (key.startsWith("PUT")) { if (apply) value = (body as { upstreamFailoverThreshold: number }).upstreamFailoverThreshold; }
      return { json: { provider: "openai", kind: "codex", supported: [], enabled: null, enabledEffective: true,
        strategy: "quota", stickyLimit: 1, autoSwitchThreshold: 80, quotaWindow: null, maxConcurrentPerAccount: null, routes: null,
        upstreamFailoverThreshold: value } };
    });
  };

  test("a write is confirmed by reading the running value back", async () => {
    const f = proxy(3);
    expect(await cmdAccount(["failover", "openai", "5", "--json"], f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "GET /api/pool/settings?provider=openai" }, { key: "PUT /api/pool/settings", body: { provider: "openai", upstreamFailoverThreshold: 5 } }, { key: "GET /api/pool/settings?provider=openai" }]);
    expect(JSON.parse(printed())).toEqual({ ok: true, provider: "openai", upstreamFailoverThreshold: 5, enabled: true });
  });

  test("a read sends no write, and 0 reads as off", async () => {
    const f = proxy(0);
    expect(await cmdAccount(["failover", "openai"], f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "GET /api/pool/settings?provider=openai" }]);
    expect(printed()).toBe("openai: failover after transient failures is off");
  });

  test("a value the proxy did not take is a failure", async () => {
    expect(await cmdAccount(["failover", "openai", "5"], proxy(3, false).deps)).toBe(1);
    expect(errors()).toContain("did not return a usable outcome");
    expect(printed()).toBe("");
  });
});

describe("ocx account agy status and list", () => {
  const report = {
    names: ["default", "account-2", "account-3"], selected: "default", provider: "antigravity-acp", strategy: "sticky-cache", current: ["account-2"],
    accounts: [
      { name: "default", cooldownUntil: 1_800_000_000_000, quota: { status: "ok", stale: true, accountLabel: "p***n@example.test", planLabel: "Google AI Pro", groups: [
        { id: "gemini", name: "Gemini", buckets: [{ id: "g", window: "5h", remainingFraction: 0, resetAt: 1_800_000_000_000 }, { id: "w", window: "weekly", remainingFraction: 0.615 }] }] } },
      { name: "account-2", relogin: "running", quota: { status: "needs_login", planLabel: "Pay-as-you-go", groups: [] } },
      { name: "account-3", relogin: "failed", checking: true, quota: { status: "unavailable", detail: "checking", groups: [] } },
    ],
  };

  test.each([["agy"], ["agy", "status"], ["agy", "list"]])("%s %s shows strategy, use, cooldown and quota", async (...args) => {
    const f = runtime(() => ({ json: report }));
    expect(await cmdAccount(args.filter(Boolean), f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "GET /api/antigravity-acp/accounts" }]);
    expect(printed()).toContain("antigravity-acp: strategy sticky-cache, in use account-2");
    expect(printed()).toMatch(/^default +p\*\*\*n@example\.test \(Google AI Pro\) +selected, cooldown until 2027-01-15T08:00:00\.000Z +Gemini: 5h 0% left \(resets 2027-01-15T08:00:00\.000Z\), weekly 62% left \[old reading\]$/m);
    expect(printed()).toMatch(/^account-2 +Pay-as-you-go +in-use, signing in +sign-in needed$/m);
    expect(printed()).toMatch(/^account-3 +- +sign-in not finished +checking$/m);
  });

  test("options reach the route and --json is the report", async () => {
    const f = runtime(() => ({ json: report }));
    expect(await cmdAccount(["agy", "status", "--provider", "agy work", "--refresh", "--json"], f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "GET /api/antigravity-acp/accounts?provider=agy+work&refresh=1" }]);
    expect(JSON.parse(printed())).toEqual(report);
  });

  test.each([[403, "local_only", 1, "machine that runs the proxy"], [404, "unknown_provider", 4, "no Antigravity CLI provider"], [400, "posix_required", 1, "macOS or Linux"]] as const)(
    "refusal %i %s is explained", async (status, error, code, text) => {
      expect(await cmdAccount(["agy", "status"], runtime(() => ({ status, json: { error } })).deps)).toBe(code);
      expect(errors()).toContain(text);
    });

  test("without a proxy, list prints local names and says what is missing, while status fails", async () => {
    // Port 1 keeps discovery away from a proxy that happens to run on the developer's machine.
    writeFileSync(home.path("config.json"), JSON.stringify({ port: 1, defaultProvider: "openai", providers: {} }));
    const local = () => ({ names: ["default", "account-2", "account-3"], selected: "account-2", signedOut: ["account-2", "account-3"] });
    const network = spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("Network denied"); });
    try {
      expect(await cmdAgyStatus([], {}, () => 2, local)).toBe(0);
      expect(printed()).toBe("default\naccount-2 (selected) (signed out)\naccount-3 (signed out)");
      expect(errors()).toContain("No proxy is running");
      stdout.mockClear();
      expect(await cmdAgyStatus(["--json"], {}, () => 2, local)).toBe(0);
      expect(JSON.parse(printed())).toEqual({ source: "local", ...local() });
      expect(await cmdAgyStatus([], {}, () => 2)).toBe(1);
      expect(await cmdAgyStatus(["--refresh"], {}, () => 2, local)).toBe(1);
    } finally { network.mockRestore(); }
  });

  test("a listener that does not serve the route leaves list its local names and fails status", async () => {
    const local = () => ({ names: ["default"], selected: "default", signedOut: [] });
    const client = () => runtime(() => ({ status: 404, json: { error: "not_found", method: "GET", path: "/api/antigravity-acp/accounts" } })).deps;
    expect(await cmdAgyStatus([], client(), () => 2, local)).toBe(0);
    expect(printed()).toBe("default (selected)");
    expect(errors()).toContain("does not serve Antigravity CLI accounts");
    expect(await cmdAgyStatus([], client(), () => 2)).toBe(1);
    const remote = () => runtime(() => ({ status: 403, json: { error: "local_only" } })).deps;
    stdout.mockClear();
    expect(await cmdAgyStatus([], remote(), () => 2, local)).toBe(0);
    expect(printed()).toBe("default (selected)");
    expect(await cmdAgyStatus([], remote(), () => 2)).toBe(1);
    const link = { baseUrl: LINK_HOME_BASE, fetchImpl: (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch };
    expect(await cmdAgyStatus([], link, () => 2, local)).toBe(0);
    expect(errors()).toContain("over Remote Link");
  });

  test.skipIf(process.platform === "win32")("a taken label exits 5, a missing one 4, and an interrupted removal is finished", async () => {
    const profiles = join(home.root, ".gemini", "opencodex-acp-profiles");
    const token = join(profiles, "work", "antigravity-cli");
    mkdirSync(token, { recursive: true, mode: 0o700 });
    for (const dir of [profiles, join(profiles, "work"), token]) chmodSync(dir, 0o700);
    writeFileSync(join(token, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    mkdirSync(join(profiles, ".removing-old"), { mode: 0o700 });
    const account = JSON.stringify(pathToFileURL(repoPath("src", "cli", "account.ts")).href);
    const run = async (...args: string[]) => {
      const script = `import {cmdAccount} from ${account}; process.exitCode = await cmdAccount(["agy", ...${JSON.stringify(args)}]);`;
      const child = Bun.spawn([process.execPath, "--eval", script], { cwd: home.root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { ...process.env, HOME: home.root, OPENCODEX_HOME: home.configDir } });
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return { out, code };
    };
    writeFileSync(home.path("config.json"), JSON.stringify({ port: 1, defaultProvider: "openai", providers: {} }));
    mkdirSync(join(profiles, "unfinished"), { mode: 0o700 });
    for (const dir of ["signed-out", "signed-out/antigravity-cli"]) mkdirSync(join(profiles, dir), { mode: 0o700 });
    expect((await run("add", "work")).code).toBe(5);
    expect((await run("add", "unfinished")).code).toBe(5);
    expect((await run("add", "signed-out")).code).toBe(5);
    expect(await run("list")).toEqual({ out: "default (selected)\nsigned-out (signed out)\nwork\n", code: 0 });
    // Only a signed-in account can be selected. Signing in again and removal need one that exists.
    expect((await run("use", "signed-out")).code).toBe(4);
    for (const action of ["use", "login", "remove"]) expect((await run(action, "gone")).code).toBe(4);
    // An existing account gets as far as the terminal check.
    expect((await run("login", "signed-out")).code).toBe(1);
    expect(await reserveRelogin("work", home.configDir, profiles)).toBeString();
    expect((await run("login", "work")).code).toBe(5);
    expect((await run("remove", "signed-out")).code).toBe(0);
    expect(await run("remove", "old")).toEqual({ out: "Removed old from Antigravity ACP accounts.\n", code: 0 });
    expect(existsSync(join(profiles, ".removing-old"))).toBe(false);
    // A killed sign-in whose account directory is gone may have left a credential behind its ticket.
    const ticket = "11111111-1111-4111-8111-111111111111";
    mkdirSync(join(profiles, ".login-" + ticket), { mode: 0o700 });
    writeFileSync(join(profiles, ".relogin-old"), JSON.stringify({ id: ticket }), { mode: 0o600 });
    expect((await run("remove", "old")).code).toBe(0);
    expect(existsSync(join(profiles, ".login-" + ticket))).toBe(false);
    expect((await run("remove", "old")).code).toBe(4);
    expect((await run("remove", "work")).code).toBe(0);
  }, SPAWN_BUDGET_MS);
});

describe("ocx account main without a label", () => {
  const profile = (label: string) => ({ id: "11111111-1111-4111-8111-111111111111", label, identityHint: "account-12345678", state: "active", email: "p***n@example.test" });

  test.each([[[]], [[""]], [["  "]]])("register %j sends no label and prints the one the proxy chose", async operand => {
    const f = runtime(() => ({ json: { effectiveCodexHome: "/codex", profile: profile("account-1") } }));
    expect(await cmdAccount(["main", "register", ...operand], f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "POST /api/native-main-profiles/register", body: {} }]);
    expect(printed()).toBe("Registered 'account-1' (p***n@example.test) for /codex.");
  });

  test("add starts the login at once and sends no label", async () => {
    const f = runtime(key => key.endsWith("/finish") ? { json: { effectiveCodexHome: "/codex", profile: profile("account-2") } }
      : { json: { stageId: "s", writerToken: "w", stagingCodexHome: home.root, leaseExpiresAt: Date.now() + 3_600_000, heartbeatIntervalMs: 60_000 } });
    let logins = 0;
    expect(await cmdAccount(["main", "add"], { ...f.deps, runCodexLoginImpl: async () => { logins++; return 0; } })).toBe(0);
    expect(logins).toBe(1);
    expect(f.calls.find(call => call.key.endsWith("/finish"))?.body).toEqual({ stageId: "s", writerToken: "w" });
    expect(printed()).toBe("Added encrypted native profile 'account-2' (p***n@example.test) for /codex.");
  });

  test("a failed login exits 1 whatever code the Codex CLI used", async () => {
    const f = runtime(() => ({ json: { stageId: "s", writerToken: "w", stagingCodexHome: home.root, leaseExpiresAt: Date.now() + 3_600_000, heartbeatIntervalMs: 60_000 } }));
    for (const code of [2, 4, 5]) {
      expect(await cmdAccount(["main", "add"], { ...f.deps, runCodexLoginImpl: async () => code })).toBe(1);
      expect(errors()).toContain(`(exit ${code})`);
    }
  });

  test("list shows the address, and a dash when the proxy has none", async () => {
    const { email: _email, ...hidden } = profile("work");
    const f = runtime(() => ({ json: { effectiveCodexHome: "/codex", activeProfileId: null, profiles: [profile("account-1"), hidden] } }));
    expect(await cmdAccount(["main", "list"], f.deps)).toBe(0);
    expect(printed()).toMatch(/^ +LABEL +EMAIL +PROFILE ID +IDENTITY$/m);
    expect(printed()).toMatch(/account-1 +p\*\*\*n@example\.test +11111111/);
    expect(printed()).toMatch(/work +- +11111111/);
  });
});

describe("ocx account low-quota-events", () => {
  const event = { accountId: "__main__", timestamp: 1_800_000_000_000, window: "weekly", percentUsed: 96.5,
    resetAt: null, status: "delivered", delivery: "notice" };
  test("reads newest events once and projects only the public event fields", async () => {
    const f = runtime(() => ({ json: { events: [{ ...event, token: "private" }], debug: "private" } }));
    expect(await cmdAccount(["low-quota-events", "--json"], f.deps)).toBe(0);
    expect(f.calls).toEqual([{ key: "GET /api/codex-auth/low-quota-events" }]);
    expect(JSON.parse(printed())).toEqual({ events: [event] });
    stdout.mockClear();
    expect(await cmdAccount(["low-quota-events", "--limit=101"], f.deps)).toBe(0);
    expect(f.calls[1]?.key).toBe("GET /api/codex-auth/low-quota-events?limit=101");
    expect(printed()).toMatch(/main +weekly +96.5% +- +notice +delivered/);
    expect(printed()).toContain("2027-01-15T08:00:00.000Z");
  });

  test("zero requests an empty ledger and malformed or over-limit events fail closed", async () => {
    const f = runtime(() => ({ json: { events: [] } }));
    expect(await cmdAccount(["low-quota-events", "--limit", "0"], f.deps)).toBe(0);
    expect(f.calls[0]?.key).toEndWith("?limit=0");
    expect(printed()).toContain("no low-quota events");
    stdout.mockClear();
    for (const events of [null, [event, event], [{ ...event, status: "private" }], [{ ...event, percentUsed: 101 }],
      [{ ...event, timestamp: 1e20 }], [{ ...event, accountId: "private\x1b[0m" }]]) {
      stdout.mockClear();
      expect(await cmdAccount(["low-quota-events", "--limit", "1", "--json"], runtime(() => ({ json: { events } })).deps)).toBe(1);
    }
    expect(JSON.parse(printed())).toMatchObject({ ok: false, status: null });
    expect(printed() + errors()).not.toContain("private");
  });

  test.each([[404, 4], [409, 5], [500, 1]])("HTTP %i exits %i without echoing diagnostics", async (status, exit) => {
    const f = runtime(() => ({ status, json: { error: "private" } }));
    expect(await cmdAccount(["low-quota-events", "--json"], f.deps)).toBe(exit);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, status, reason: expect.any(String), error: expect.any(String), hint: expect.any(String) });
    expect(printed() + errors()).not.toContain("private");
  });
});

describe("account list circuit state", () => {
  test.each(["openai", "anthropic", "deepseek"])("%s shows each row independently with no extra reads", async provider => {
    const accounts = ["open", "half-open", "closed", "private", undefined].map((circuitState, i) =>
      ({ id: "row-" + i, circuitState, quotaMode: "unsupported", active: i === 2, paused: i === 4 }));
    const f = runtime(() => ({ json: { accounts, keys: accounts, activeId: null, circuitState: "closed" } }));
    f.deps.loadConfigImpl = () => ({ providers: { deepseek: { authMode: "key" } } }) as never;
    for (const opts of [[], ["--quota"]]) {
      stdout.mockClear();
      expect(await cmdAccount(["list", provider, ...opts, "--json"], f.deps)).toBe(0);
      expect(JSON.parse(printed()).accounts.map((row: { circuitState?: string }) => row.circuitState))
        .toEqual(["open", "half-open", "closed", undefined, undefined]);
      expect(printed()).not.toContain("private");
    }
    stdout.mockClear();
    expect(await cmdAccount(["list", provider], f.deps)).toBe(0);
    expect(printed()).toContain("CIRCUIT");
    expect(printed()).toMatch(/row-1.*half-open/);
    expect(printed()).toMatch(/row-3.*-$/m);
    expect(f.calls).toHaveLength(provider === "openai" ? 6 : 3);
  });
});

test.each([[404, 4], [409, 5], [500, 1]])("account runtime HTTP %i exits %i with one safe error per command", async (status, exit) => {
  for (const args of [["list", "openai"], ["quota"], ["diagnostics", "xai"], ["failover", "openai"],
    ["pool", "openai"], ["auto-switch", "openai", "off"], ["auto-switch", "anthropic", "status", "--account", "a"]]) {
    stdout.mockClear();
    const f = runtime(() => ({ status, json: { error: "private" } }));
    expect(await cmdAccount([...args, "--json"], f.deps)).toBe(exit);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, status, reason: expect.any(String), error: expect.any(String), hint: expect.any(String) });
    expect(printed() + errors()).not.toContain("private");
  }
});

test.each(["openai", "anthropic", "deepseek"])("account list refuses malformed %s rows in one JSON result", async provider => {
  for (const rows of [[null], [{ id: 7 }], [{ id: "" }], null]) {
    stdout.mockClear();
    const f = runtime(() => ({ json: { accounts: rows, keys: rows } }));
    f.deps.loadConfigImpl = () => ({ providers: { deepseek: { authMode: "key" } } }) as never;
    expect(await cmdAccount(["list", provider, "--json"], f.deps)).toBe(1);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, status: null, reason: "unconfirmed" });
    expect(errors()).toBe("");
  }
});

test.each(["diagnostics", "auto-switch", "pool"])("%s classifies only unknown provider refusals as usage errors", async command => {
  const args = [command, "no-such-provider", ...(command === "auto-switch" ? ["on"] : [])];
  const error = command === "diagnostics" ? "unknown oauth provider"
    : "pool settings are only available for the codex, anthropic, generic OAuth and api-key pools";
  for (const json of [true, false]) {
    stdout.mockClear(); stderr.mockClear();
    const f = runtime(() => ({ status: 400, json: { error } }));
    expect(await cmdAccount([...args, ...(json ? ["--json"] : [])], f.deps)).toBe(2);
    expect(f.calls.map(call => call.key.split(" ")[0])).toEqual(["GET"]);
    if (json) {
      expect(JSON.parse(printed())).toMatchObject({ ok: false, status: 400, reason: "invalid_arguments" });
      expect(errors()).toBe("");
    } else expect(errors()).toContain("provider");
  }
  stdout.mockClear();
  expect(await cmdAccount([...args, "--json"], runtime(() => ({ status: 400, json: { error: "unrelated" } })).deps)).toBe(1);
  expect(JSON.parse(printed())).toMatchObject({ ok: false, status: 400, reason: "management_request_failed" });
});

test("account list rejects incomplete provider discovery before claiming an empty roster", async () => {
  for (const json of [null, {}, { providers: {} }, { providers: ["xai", null] }, { providers: [""] }, { providers: [42] }]) {
    for (const args of [["list"], ["list", "--json"]]) {
      stdout.mockClear(); stderr.mockClear();
      const f = runtime(key => ({ json: key === "GET /api/oauth/providers" ? json : { accounts: [] } }));
      f.deps.loadConfigImpl = () => ({ providers: {} }) as never;
      expect(await cmdAccount(args, f.deps)).toBe(1);
      expect(f.calls).toEqual([{ key: "GET /api/oauth/providers" }]);
      if (args.includes("--json")) {
        expect(JSON.parse(printed())).toMatchObject({ ok: false, reason: "unconfirmed", status: null });
        expect(errors()).toBe("");
      } else {
        expect(errors()).toContain("provider");
        expect(printed()).toBe("");
      }
    }
  }
});

describe("account list pool circuit projection", () => {
  const pool = { provider: "xai", kind: "generic", circuitState: "half-open",
    accountCircuitStates: { a: "open", b: "closed", hidden: "open" }, token: "PRIVATE" };
  const accounts = [{ id: "a" }, { id: "b", active: false }, { id: "paused", paused: true, circuitState: "open" }];
  test("opts in on roster GETs only and keeps the aggregate separate from visible account states", async () => {
    const calls: Array<[string, string | null]> = [];
    const deps: AccountDeps = { baseUrl: "http://127.0.0.1:1", loadConfigImpl: () => ({ providers: {} }) as never,
      fetchImpl: (async (input, init) => {
        const req = new Request(input, init);
        calls.push([new URL(req.url).pathname, req.headers.get("x-opencodex-pool-circuits")]);
        return Response.json({ accounts, pool, activeAccountId: "b" });
      }) as typeof fetch };
    expect(await cmdAccount(["list", "xai", "--json"], deps)).toBe(0);
    const result = JSON.parse(printed());
    expect(result.pools).toEqual([{ provider: "xai", kind: "generic", circuitState: "half-open", accountCircuitStates: { a: "open", b: "closed" } }]);
    expect(result.accounts.map((row: { circuitState?: string }) => row.circuitState)).toEqual(["open", "closed", "open"]);
    expect(printed()).not.toContain("hidden");
    expect(printed()).not.toContain("PRIVATE");
    stdout.mockClear();
    expect(await cmdAccount(["list", "xai", "--quota"], deps)).toBe(0);
    expect(printed()).toContain("xai: pool circuit half-open");
    expect(printed()).toMatch(/\ba\b.*open/);
    stdout.mockClear();
    expect(await cmdAccount(["current", "xai", "--json"], deps)).toBe(0);
    expect(calls).toEqual([["/api/oauth/accounts", "1"], ["/api/oauth/accounts", "1"], ["/api/oauth/accounts", null]]);
    expect(JSON.parse(printed())).not.toHaveProperty("pools");
  });

  test("drops invalid identity, state or map and never infers a row from an aggregate", async () => {
    for (const bad of [undefined, null, { ...pool, kind: "codex" }, { ...pool, provider: "other" },
      { ...pool, circuitState: "PRIVATE" }, { ...pool, accountCircuitStates: [] }, { ...pool, accountCircuitStates: { a: "PRIVATE" } }]) {
      stdout.mockClear();
      const f = runtime(() => ({ json: { accounts, pool: bad } }));
      expect(await cmdAccount(["list", "xai", "--json"], f.deps)).toBe(0);
      expect(JSON.parse(printed())).not.toHaveProperty("pools");
      expect(JSON.parse(printed()).accounts[0]).not.toHaveProperty("circuitState");
      expect(printed()).not.toContain("PRIVATE");
    }
  });

  test("fan-out keeps identical ids in separate pools without additional requests", async () => {
    const f = runtime(key => {
      if (key.endsWith("/api/oauth/providers")) return { json: { providers: ["xai"] } };
      if (key.endsWith("/active")) return { json: { activeCodexAccountId: null } };
      return { json: { accounts: [{ id: "a" }], pool: key.includes("codex-auth")
        ? { provider: "openai", kind: "codex", circuitState: "closed", accountCircuitStates: { a: "closed" } } : pool } };
    });
    f.deps.loadConfigImpl = () => ({ providers: { openai: { adapter: "codex" } } }) as never;
    expect(await cmdAccount(["list", "--json"], f.deps)).toBe(0);
    const result = JSON.parse(printed());
    expect(result.pools.map((p: typeof pool) => p.provider)).toEqual(["openai", "xai"]);
    expect(result.accounts.map((row: { circuitState: string }) => row.circuitState)).toEqual(["closed", "open"]);
    expect(f.calls).toHaveLength(4);
  });
});

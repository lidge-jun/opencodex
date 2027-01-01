import { describe, expect, test } from "bun:test";
import { cmdClearCooldown, cmdPause, cmdPauseExhausted, cmdRoutes } from "../../src/cli/account-extended";
import type { AccountDeps } from "../../src/cli/account-api";

interface Captured {
  method: string;
  path: string;
  body: unknown;
}

function deps(
  respond: (captured: Captured) => { status?: number; json: unknown },
  calls: Captured[],
): AccountDeps {
  return {
    baseUrl: "http://127.0.0.1:10100",
    loadConfigImpl: () => ({ providers: { openai: { adapter: "codex" } } }) as never,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const captured: Captured = {
        method: init?.method ?? "GET",
        path: new URL(String(url)).pathname,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      calls.push(captured);
      if (captured.method === "GET" && captured.path === "/api/codex-auth/accounts") {
        // Pool verbs resolve their account argument against the list before writing.
        return new Response(JSON.stringify({ accounts: KNOWN_ACCOUNTS.map(id => ({ id })) }), { status: 200 });
      }
      if (captured.method === "GET" && captured.path === "/api/oauth/accounts") {
        return new Response(JSON.stringify({ accounts: [{ id: "acct_1", alias: "gem-pro" }] }), { status: 200 });
      }
      const { status = 200, json } = respond(captured);
      return new Response(JSON.stringify(json), { status });
    }) as unknown as typeof fetch,
  };
}

// Ids the mocked pool list answers with; "nope" stays listed so the 404 test still reaches the server.
const KNOWN_ACCOUNTS = ["acct_1", "acct_2", "nope"];

function capture(): { lines: string[]; errors: string[]; restore: () => void } {
  const lines: string[] = [];
  const errors: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  return { lines, errors, restore: () => { console.log = log; console.error = err; } };
}

describe("ocx account reset-affinity", () => {
  test.each(["anthropic", "anthropic2"])("%s requires no roster or local config", async provider => {
    const { cmdAccount } = await import("../../src/cli/account");
    const calls: Captured[] = [];
    const out = capture();
    const d = deps(() => ({ json: { ok: true, provider, affinityResetConfirmed: true } }), calls);
    d.loadConfigImpl = () => { throw new Error("must not require a roster or local configuration"); };
    try {
      expect(await cmdAccount(["reset-affinity", provider, "--json"], d)).toBe(0);
      expect(calls).toEqual([{ path: "/api/oauth/accounts/affinity-reset", method: "PUT", body: { provider } }]);
      expect(JSON.parse(out.lines.join(""))).toEqual({ ok: true, provider, affinityResetConfirmed: true });
    } finally { out.restore(); }
  });

  test.each([
    [503, { code: "affinity_reset_not_persisted", retryable: true }, "affinity_reset_not_persisted", true],
    [503, { ok: true, provider: "anthropic", affinityResetConfirmed: true }, "affinity_reset_failed", false],
    [200, { ok: true }, "affinity_reset_unconfirmed", false],
    [200, null, "affinity_reset_unconfirmed", false],
    [200, { ok: true, provider: "anthropic2", affinityResetConfirmed: true }, "affinity_reset_unconfirmed", false],
    [200, { ok: true, provider: "anthropic", affinityResetConfirmed: false }, "affinity_reset_unconfirmed", false],
  ] as const)("HTTP %s without matching durable confirmation fails (%#)", async (status, json, code, retryable) => {
    const { cmdAccount } = await import("../../src/cli/account");
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdAccount(["reset-affinity", "anthropic", "--json"], deps(() => ({ status, json }), calls))).toBe(1);
      expect(calls).toHaveLength(1);
      expect(JSON.parse(out.lines.join(""))).toEqual({ ok: false, code, retryable });
    } finally { out.restore(); }
  });

  test.each([[], ["openai"], ["anthropic", "account-id"], ["anthropic", "--unknown"]].map(args => ({ args })))("rejects invalid arguments before dispatch (%#)", async ({ args }) => {
    const { cmdAccount } = await import("../../src/cli/account");
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdAccount(["reset-affinity", ...args, "--json"], deps(() => ({ json: {} }), calls))).toBe(2);
      expect(calls).toHaveLength(0);
      expect(JSON.parse(out.lines.join(""))).toMatchObject({ ok: false, code: "invalid_arguments" });
    } finally { out.restore(); }
  });
});

describe("ocx account pause / resume", () => {
  test("Anthropic ambiguous aliases fail without a write; exact ids still win", async () => {
    const out = capture();
    const writes: unknown[] = [];
    const d: AccountDeps = {
      baseUrl: "http://127.0.0.1:10100",
      loadConfigImpl: () => ({ providers: { anthropic: { adapter: "anthropic", authMode: "oauth" } } }) as never,
      fetchImpl: (async (_url, init) => {
        if (init?.method === "PUT") { writes.push(JSON.parse(String(init.body))); return Response.json({ ok: true }); }
        return Response.json({ accounts: [{ id: "a", alias: "reserve" }, { id: "b", alias: "reserve" }] });
      }) as typeof fetch,
    };
    try {
      expect(await cmdPause(["anthropic", "reserve"], d, true)).toBe(2);
      expect(writes).toEqual([]);
      expect(await cmdPause(["anthropic", "a"], d, true)).toBe(0);
      expect(writes).toEqual([{ provider: "anthropic", accountId: "a", paused: true }]);
    } finally { out.restore(); }
  });

  test.each([true, false])("Anthropic pause=%s resolves a unique alias and preserves the JSON contract", async paused => {
    const calls: Captured[] = [];
    const out = capture();
    const d = deps(() => ({ json: { ok: true, activeAccountId: "acct_2" } }), calls);
    d.loadConfigImpl = () => ({ providers: { anthropic: { adapter: "anthropic", authMode: "oauth" } } }) as never;
    try {
      expect(await cmdPause(["anthropic", "GEM-PRO", "--json"], d, paused)).toBe(0);
      expect(calls.find(call => call.method === "PUT")?.body).toEqual({ provider: "anthropic", accountId: "acct_1", paused });
      expect(JSON.parse(out.lines.join("\n"))).toEqual({ ok: true, provider: "anthropic", id: "acct_1", paused, activeAccountId: "acct_2" });
    } finally { out.restore(); }
  });

  test("generic OAuth pause resolves aliases and uses the OAuth account route", async () => {
    const calls: Captured[] = [];
    const out = capture();
    const base = deps(() => ({ json: { ok: true } }), calls);
    const genericDeps: AccountDeps = {
      ...base,
      loadConfigImpl: () => ({ providers: { "google-antigravity": { adapter: "google", baseUrl: "https://cloudcode-pa.googleapis.com", authMode: "oauth" } } }) as never,
    };
    let code: number;
    try {
      code = await cmdPause(["google-antigravity", "gem-pro"], genericDeps, true);
    } finally { out.restore(); }
    expect(code).toBe(0);
    const write = calls.find(call => call.path === "/api/oauth/accounts/pause");
    expect(write?.method).toBe("PUT");
    expect(write?.body).toEqual({ provider: "google-antigravity", accountId: "acct_1", paused: true });
  });

  test("generic OAuth resume reports when it changes the active account", async () => {
    const calls: Captured[] = [];
    const out = capture();
    const base = deps(() => ({ json: { ok: true, activeAccountChanged: true, activeAccountId: "acct_2" } }), calls);
    const genericDeps: AccountDeps = {
      ...base,
      loadConfigImpl: () => ({ providers: { "google-antigravity": { adapter: "google", baseUrl: "https://cloudcode-pa.googleapis.com", authMode: "oauth" } } }) as never,
    };
    try {
      await cmdPause(["google-antigravity", "acct_1"], genericDeps, false);
    } finally { out.restore(); }
    expect(out.errors.join("\n")).toContain("Active account changed to acct_2.");
  });

  test("pause PUTs the shared route with paused true", async () => {
    const calls: Captured[] = [];
    const out = capture();
    let code: number;
    try {
      code = await cmdPause(["openai", "acct_1"], deps(() => ({ json: { ok: true } }), calls), true);
    } finally { out.restore(); }
    expect(code).toBe(0);
    const write = calls.find(call => call.path === "/api/codex-auth/accounts/pause");
    // PUT, not POST: the issue text says POST and the server implements PUT.
    expect(write?.method).toBe("PUT");
    expect(write?.body).toEqual({ id: "acct_1", paused: true });
    expect(out.lines.join("\n")).toContain("paused");
  });

  test("resume uses the SAME route with paused false", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      await cmdPause(["openai", "acct_1"], deps(() => ({ json: { ok: true } }), calls), false);
    } finally { out.restore(); }
    const write = calls.find(call => call.path === "/api/codex-auth/accounts/pause");
    expect(write?.body).toEqual({ id: "acct_1", paused: false });
    expect(out.lines.join("\n")).toContain("resumed");
  });

  test("main resolves to the main account id", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      await cmdPause(["openai", "main"], deps(() => ({ json: { ok: true } }), calls), true);
    } finally { out.restore(); }
    expect((calls[0]?.body as { id: string }).id).not.toBe("main");
  });

  test("pausing warns about unbinding and fallback selection", async () => {
    // Both are server-side effects of this route, not consequences an operator would infer
    // from the word "pause".
    const out = capture();
    try {
      await cmdPause(["openai", "acct_1"], deps(() => ({ json: { ok: true } }), []), true);
    } finally { out.restore(); }
    expect(out.errors.join("\n")).toContain("unbound");
  });

  test("resuming does not print the pause side-effect warning", async () => {
    const out = capture();
    try {
      await cmdPause(["openai", "acct_1"], deps(() => ({ json: { ok: true } }), []), false);
    } finally { out.restore(); }
    expect(out.errors.join("\n")).not.toContain("unbound");
  });

  test("a 404 surfaces the server's reason and a non-zero code", async () => {
    const out = capture();
    let code: number;
    try {
      code = await cmdPause(["openai", "nope"], deps(() => ({ status: 404, json: { error: "Account not found" } }), []), true);
    } finally { out.restore(); }
    expect(code).not.toBe(0);
    expect(out.errors.join("\n")).toContain("Account not found");
  });
});

describe("ocx account clear-cooldown", () => {
  test("Codex keeps its dedicated route and body", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdClearCooldown(["openai", "acct_1"], deps(() => ({ json: { ok: true, cleared: true } }), calls))).toBe(0);
    } finally { out.restore(); }
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/api/codex-auth/accounts/clear-cooldown",
      body: { id: "acct_1" },
    });
  });

  test("Anthropic resolves an alias and posts to the OAuth cooldown owner", async () => {
    const calls: Captured[] = [];
    const out = capture();
    const anthropicDeps: AccountDeps = {
      baseUrl: "http://127.0.0.1:10100",
      loadConfigImpl: () => ({ providers: { anthropic: {} } }) as never,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const call: Captured = {
          method: init?.method ?? "GET",
          path: parsed.pathname + parsed.search,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        calls.push(call);
        const json = call.method === "GET"
          ? { accounts: [{ id: "anthropic_1", alias: "work" }] }
          : { ok: true, cleared: true };
        return Response.json(json);
      }) as typeof fetch,
    };
    try {
      expect(await cmdClearCooldown(["anthropic", "work"], anthropicDeps)).toBe(0);
    } finally { out.restore(); }
    expect(calls).toEqual([
      { method: "GET", path: "/api/oauth/accounts?provider=anthropic", body: undefined },
      {
        method: "POST",
        path: "/api/oauth/accounts/clear-cooldown",
        body: { provider: "anthropic", accountId: "anthropic_1" },
      },
    ]);
    expect(out.lines.join("\n")).toContain("anthropic: cooldown lifted for work");
  });

  test("unrelated OAuth providers are rejected before any management request", async () => {
    const calls: Captured[] = [];
    const out = capture();
    let code: number;
    try {
      code = await cmdClearCooldown(["google-antigravity", "acct_1"], {
        baseUrl: "http://127.0.0.1:10100",
        loadConfigImpl: () => ({ providers: { "google-antigravity": { authMode: "oauth" } } }) as never,
        fetchImpl: (async () => { calls.push({ method: "GET", path: "unexpected", body: undefined }); return Response.json({}); }) as typeof fetch,
      });
    } finally { out.restore(); }
    expect(code).toBe(2);
    expect(calls).toHaveLength(0);
    expect(out.errors.join("\n")).toContain("no operator-clearable account cooldown");
  });
});

describe("ocx account pause-exhausted", () => {
  test("reports which accounts were paused", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      await cmdPauseExhausted(["openai"], deps(() => ({
        json: { ok: true, pausedAccountIds: ["acct_1", "acct_2"], checkedAccountCount: 3, failedAccountCount: 0 },
      }), calls));
    } finally { out.restore(); }
    expect(calls[0]?.method).toBe("PUT");
    expect(out.lines.join("\n")).toContain("acct_1");
  });

  test("a partial quota-refresh failure is reported, not swallowed", async () => {
    // Accounts whose quota refresh failed were never evaluated. Silence would read as
    // "none were exhausted", which is a different and wrong conclusion.
    const out = capture();
    try {
      const code = await cmdPauseExhausted(["openai"], deps(() => ({
        json: { ok: true, pausedAccountIds: [], checkedAccountCount: 1, failedAccountCount: 2 },
      }), []));
      expect(code).toBe(1);
    } finally { out.restore(); }
    expect(out.errors.join("\n")).toContain("2 account(s)");
  });

  test("a partial failure is not ok:true under --json", async () => {
    const out = capture();
    try {
      const code = await cmdPauseExhausted(["openai", "--json"], deps(() => ({
        json: { ok: true, pausedAccountIds: ["acct_1"], checkedAccountCount: 2, failedAccountCount: 1 },
      }), []));
      expect(code).toBe(1);
    } finally { out.restore(); }
    const payload = JSON.parse(out.lines.join("\n")) as { ok: boolean; complete: boolean; failedAccountCount: number };
    expect(payload.ok).toBe(false);
    expect(payload.complete).toBe(false);
    expect(payload.failedAccountCount).toBe(1);
  });

  test("no exhausted accounts says so instead of printing an empty list", async () => {
    const out = capture();
    try {
      await cmdPauseExhausted(["openai"], deps(() => ({
        json: { ok: true, pausedAccountIds: [], checkedAccountCount: 2, failedAccountCount: 0 },
      }), []));
    } finally { out.restore(); }
    expect(out.lines.join("\n")).toContain("no exhausted accounts");
  });
});

describe("generic OAuth pool-settings contract (#695)", () => {
  const { cmdAutoSwitch } = require("../../src/cli/account-extended") as typeof import("../../src/cli/account-extended");
  function genericDeps(
    respond: (captured: Captured) => { status?: number; json: unknown },
    calls: Captured[],
  ): AccountDeps {
    return {
      baseUrl: "http://127.0.0.1:10100",
      loadConfigImpl: () => { throw new Error("pool selection must be live"); },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const captured: Captured = {
          method: init?.method ?? "GET",
          path: parsed.pathname + parsed.search,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        calls.push(captured);
        const { status = 200, json } = respond(captured);
        const dto = { provider: "google-antigravity", kind: "generic", supported: ["autoSwitchThreshold"],
          enabled: null, enabledEffective: false, strategy: null, stickyLimit: null, autoSwitchThreshold: null,
          maxConcurrentPerAccount: null, quotaWindow: null, routes: null };
        return Response.json(json && typeof json === "object" && !Array.isArray(json) ? { ...dto, ...json } : json, { status });
      }) as unknown as typeof fetch,
    };
  }

  async function genericStatus(json: Record<string, unknown>, asJson = false): Promise<string> {
    const out = capture();
    try {
      const args = ["google-antigravity", "status"];
      if (asJson) args.push("--json");
      expect(await cmdAutoSwitch(args, genericDeps(() => ({ json }), []))).toBe(0);
    } finally { out.restore(); }
    return out.lines.join("\n");
  }

  test("auto-switch on a generic provider writes autoSwitchThreshold through the pool route", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdAutoSwitch(["google-antigravity", "threshold", "90"], genericDeps(() => ({ json: { ok: true, autoSwitchThreshold: 90, enabled: true, inert: true } }), calls))).toBe(0);
    } finally { out.restore(); }
    expect(calls.map(c => c.method)).toEqual(["GET", "PUT", "GET"]);
    expect(calls[1]).toMatchObject({ method: "PUT", path: "/api/pool/settings", body: { provider: "google-antigravity", autoSwitchThreshold: 90 } });
    expect(out.lines.join("\n")).toContain("stored threshold 90%");
    expect(out.lines.join("\n")).toContain("inactive");
    expect(out.lines.join("\n")).not.toContain("auto-switch: on");
  });

  test("generic status preserves configured pool state without claiming an inert threshold is active", async () => {
    for (const poolEnabled of [true, false, null]) {
      const calls: Captured[] = [];
      const out = capture();
      try {
        expect(await cmdAutoSwitch(["google-antigravity", "status", "--json"], genericDeps(() => ({
          json: { kind: "generic", enabled: poolEnabled, autoSwitchThreshold: 90, inert: true },
        }), calls))).toBe(0);
      } finally { out.restore(); }
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: "GET", path: "/api/pool/settings?provider=google-antigravity" });
      expect(JSON.parse(out.lines.join("\n"))).toEqual({
        provider: "google-antigravity", autoSwitchThreshold: 90, enabled: false, poolEnabled, inert: true,
      });
    }
  });

  test("generic writes refuse a threshold the server did not confirm", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdAutoSwitch(["google-antigravity", "on", "--json"], genericDeps(() => ({
        json: { enabled: null, autoSwitchThreshold: null, inert: true },
      }), calls))).toBe(1);
    } finally { out.restore(); }
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual({ provider: "google-antigravity", autoSwitchThreshold: 80 });
    expect(JSON.parse(out.lines.join("\n"))).toMatchObject({ ok: false, reason: "unconfirmed" });
  });

  test("generic missing or malformed capability stays unknown rather than enabled", async () => {
    expect(await genericStatus({ enabledEffective: true, strategy: "fill-first", autoSwitchThreshold: 90 })).toBe(
      "auto-switch: unavailable (stored threshold 90%; threshold support is unknown)");
    for (const json of [null, [], { enabled: "true", autoSwitchThreshold: "90", inert: "false" },
      { enabled: true, autoSwitchThreshold: 90 }, { enabled: true, autoSwitchThreshold: 101, inert: false }]) {
      const out = capture();
      const absent = !!json && "autoSwitchThreshold" in json && json.autoSwitchThreshold === 90;
      try {
        expect(await cmdAutoSwitch(["google-antigravity", "status", "--json"], genericDeps(() => ({ json }), []))).toBe(absent ? 0 : 1);
      } finally { out.restore(); }
      expect(JSON.parse(out.lines.join("\n"))).toMatchObject(absent ? { enabled: false, inert: null } : { ok: false });
    }
  });

  test("a generic pool that reports inert false is live, not unknown", async () => {
    const saved = { enabled: true, autoSwitchThreshold: 90, inert: false };
    expect(JSON.parse(await genericStatus(saved, true))).toEqual({
      provider: "google-antigravity", autoSwitchThreshold: 90, enabled: true, poolEnabled: true, inert: false,
    });

    const inherited = { ...saved, enabled: null, enabledEffective: true, strategy: "fill-first" };
    for (const strategy of ["quota", "round-robin", null]) {
      expect(await genericStatus({ ...inherited, strategy })).toBe(
        "auto-switch: off (stored threshold 90%; requires the fill-first strategy)");
    }
    expect(await genericStatus({ ...inherited, enabledEffective: false })).toBe(
      "auto-switch: off (stored threshold 90%; proactive switching is off)");
    expect(await genericStatus(inherited)).toBe(
      "auto-switch: configured (stored threshold 90%; fill-first strategy)");
    expect(JSON.parse(await genericStatus({ ...inherited, enabledEffective: false }, true))).toEqual({
      provider: "google-antigravity", autoSwitchThreshold: 90, enabled: true, poolEnabled: null, inert: false,
    });
  });

  test("a live generic pool with no stored threshold reports off, not on", async () => {
    const unset = { enabled: true, inert: false, enabledEffective: true, strategy: "fill-first" };
    expect(JSON.parse(await genericStatus(unset, true))).toEqual({
      provider: "google-antigravity", autoSwitchThreshold: null, enabled: false, poolEnabled: true, inert: false,
    });
    expect(await genericStatus(unset)).toBe(
      "auto-switch: configured (stored threshold unset; fill-first defaults to 80%)");
    expect(await genericStatus({ ...unset, strategy: "quota" })).toBe(
      "auto-switch: off (stored threshold unset; requires the fill-first strategy)");
  });

  test("a live generic pool reports a zero threshold as off", async () => {
    const zero = { enabled: true, autoSwitchThreshold: 0, inert: false };
    expect(JSON.parse(await genericStatus(zero, true))).toEqual({
      provider: "google-antigravity", autoSwitchThreshold: 0, enabled: false, poolEnabled: true, inert: false,
    });

    for (const settings of [zero, { ...zero, enabledEffective: true, strategy: "fill-first" }]) {
      expect(await genericStatus(settings)).toBe(
        "auto-switch: off (stored threshold 0%; usage-based switching disabled)");
    }
  });

  test("a generic write with a null receipt is unconfirmed", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdAutoSwitch(["google-antigravity", "off", "--json"], genericDeps(c => ({ json: c.method === "GET" ? {} : null }), calls))).toBe(1);
    } finally { out.restore(); }
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual({ provider: "google-antigravity", autoSwitchThreshold: 0 });
    expect(JSON.parse(out.lines.join("\n"))).toMatchObject({ ok: false, reason: "unconfirmed" });
  });

  test("an inert zero threshold remains distinct from an unset threshold", async () => {
    for (const autoSwitchThreshold of [0, null]) {
      const out = capture();
      try {
        expect(await cmdAutoSwitch(["google-antigravity", "status", "--json"], genericDeps(() => ({
          json: { enabled: true, autoSwitchThreshold, inert: true },
        }), []))).toBe(0);
      } finally { out.restore(); }
      expect(JSON.parse(out.lines.join("\n"))).toMatchObject({ autoSwitchThreshold, enabled: false, inert: true });
    }
  });

});

describe("ocx account routes anthropic", () => {
  test("reads, writes and clears through unified settings", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ocx-route-cli-"));
    const file = join(dir, "routes.json");
    const routes = [{ name: "sonnet", match: "claude-*", accounts: ["id"] }];
    writeFileSync(file, JSON.stringify(routes));
    const calls: Captured[] = [];
    const out = capture();
    try {
      const d = deps(() => ({ json: { provider: "anthropic", routes } }), calls);
      expect(await cmdRoutes(["anthropic"], d)).toBe(0);
      expect(await cmdRoutes(["anthropic", "--file", file], d)).toBe(0);
      expect(await cmdRoutes(["anthropic", "--clear"], d)).toBe(0);
      expect(calls.map(c => c.method)).toEqual(["GET", "PUT", "PUT"]);
      expect(calls[1]?.body).toEqual({ provider: "anthropic", routes });
      expect(calls[2]?.body).toEqual({ provider: "anthropic", routes: null });
      writeFileSync(file, "not-json");
      expect(await cmdRoutes(["anthropic", "--file", file], d)).toBe(2);
      expect(calls).toHaveLength(3);
      // PowerShell 5.1 and Notepad save "UTF-8" with a byte-order mark.
      writeFileSync(file, `\uFEFF${JSON.stringify(routes)}`);
      expect(await cmdRoutes(["anthropic", "--file", file], d)).toBe(0);
      expect(calls[3]?.body).toEqual({ provider: "anthropic", routes });
    } finally { out.restore(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ocx account resume --if-healthy (#8398)", () => {
  const genericConfig = () => ({ providers: { "google-antigravity": { adapter: "google", baseUrl: "https://cloudcode-pa.googleapis.com", authMode: "oauth" } } }) as never;
  test("asks the server for a health-gated resume on the Codex pool and an OAuth pool", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdPause(["openai", "acct_1", "--if-healthy"], deps(() => ({ json: { ok: true } }), calls), false)).toBe(0);
      expect(await cmdPause(["google-antigravity", "acct_1", "--if-healthy"], { ...deps(() => ({ json: { ok: true } }), calls), loadConfigImpl: genericConfig }, false)).toBe(0);
    } finally { out.restore(); }
    expect(calls.find(call => call.path === "/api/codex-auth/accounts/pause")?.body).toEqual({ id: "acct_1", paused: false, ifHealthy: true });
    expect(calls.find(call => call.path === "/api/oauth/accounts/pause")?.body).toEqual({ provider: "google-antigravity", accountId: "acct_1", paused: false, ifHealthy: true });
  });

  test("a refused resume names the reason and exits non-zero, also as JSON", async () => {
    const calls: Captured[] = [];
    const refused = () => ({ status: 409, json: { error: "account was not resumed: usage_read_failed", code: "resume_refused", reason: "usage_read_failed" } });
    const out = capture();
    let text: number; let json: number;
    try {
      text = await cmdPause(["openai", "acct_1", "--if-healthy"], deps(refused, calls), false);
      json = await cmdPause(["openai", "acct_1", "--if-healthy", "--json"], deps(refused, calls), false);
    } finally { out.restore(); }
    expect(text).toBe(3);
    expect(json).toBe(3);
    expect(out.lines.join("\n")).toContain("acct_1 not resumed: usage_read_failed");
    expect(JSON.parse(out.lines.at(-1)!)).toEqual({ ok: false, provider: "openai", id: "acct_1", resumed: false, reason: "usage_read_failed" });
  });

  test("is refused locally for a pause and for an API-key pool", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await cmdPause(["openai", "acct_1", "--if-healthy"], deps(() => ({ json: { ok: true } }), calls), true)).not.toBe(0);
      expect(await cmdPause(["deepseek", "key_1", "--if-healthy"], { ...deps(() => ({ json: { ok: true } }), calls),
        loadConfigImpl: () => ({ providers: { deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", authMode: "key", apiKey: "sk-test" } } }) as never }, false)).not.toBe(0);
    } finally { out.restore(); }
    expect(calls.filter(call => call.method === "PUT")).toEqual([]);
  });
});

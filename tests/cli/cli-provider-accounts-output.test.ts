/** Arguments, refusals and output of the provider account commands, with a stand-in for the proxy. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cmdAccount } from "../../src/cli/account";
import { cmdGrokAcpAccounts } from "../../src/cli/account-acp-profiles";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { commandWithEnv } from "../../src/lib/env-command";
import { repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let home: TempHome;
let stdout: ReturnType<typeof spyOn>, stderr: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-provider-accounts-output-");
  stdout = spyOn(console, "log").mockImplementation(() => {});
  stderr = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { stdout.mockRestore(); stderr.mockRestore(); home.remove(); });
const printed = () => stdout.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
const errors = () => stderr.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");

type Reply = { status?: number; json: unknown };
function proxy(reply: (key: string, call: number) => Reply = () => ({ json: {} })) {
  const calls: Array<{ key: string; body?: unknown }> = [];
  const deps = {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
      calls.push({ key, ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
      const { status = 200, json } = reply(key, calls.length);
      return Response.json(json, { status });
    }) as typeof fetch,
  };
  return { calls, deps };
}

describe("refused before any request", () => {
  const long = (length: number) => "x".repeat(length);
  test.each<[string[], RegExp]>([
    [["codex-app-server", "add"], /name is required/],
    [["codex-app-server", "add", "Work"], /lowercase account name/],
    [["codex-app-server", "add", "default"], /"default" cannot be used here/],
    [["codex-app-server", "use", "default"], /"default" cannot be used here/],
    [["codex-app-server", "use", "a", "b"], /does not rotate or fail over/],
    [["codex-app-server", "add", "a", "--label", long(101)], /at most 100 characters/],
    [["codex-app-server", "label", "a"], /label is required/],
    [["codex-app-server", "label", "a", " "], /label is required/],
    [["codex-app-server", "remove", "a"], /Add --yes/],
    [["codex-app-server", "failover"], /Unknown action: failover/],
    [["grok-acp", "remove", "default", "--yes"], /"default" cannot be used here/],
    [["grok-acp", "list", "extra"], /Unexpected argument/],
    [["grok-acp", "quota", "--nope"], /Unexpected argument/],
    [["grok-legacy-oauth", "login", "--id", "a", "--add-account", "on", "--no-wait"], /does not apply/],
    [["grok-legacy-oauth", "login", "--add-account", "maybe"], /must be on or off/],
    [["grok-legacy-oauth", "status", "--flow", " "], /requires a value/],
    [["claude-cli", "add", "../x"], /lowercase account name/],
    [["claude-cli", "add", "--label", long(65)], /at most 64 characters/],
    [["claude-cli", "label", "a", long(65)], /at most 64 characters/],
    [["claude-cli", "settings", "--strategy", "random"], /--strategy must be one of: sticky-cache/],
    [["claude-cli", "settings", "--delegation-mode", "closed"], /--delegation-mode must be one of: open/],
    [["claude-cli", "settings", "--auto-quota-probe", "maybe"], /must be on or off/],
    [["vibe-acp", "add", "name"], /Unexpected argument/],
    [["vibe-acp", "add", "--label", long(65)], /at most 64 characters/],
    [["vibe-acp", "settings", "--pinned-profile", "Bad Name"], /--pinned-profile takes an account name/],
    [["vibe-acp", "settings", "--strategy", "random"], /--strategy must be one of/],
    [["vibe-acp", "clear-cooldown"], /name is required/],
  ])("%j", async (args, message) => {
    const { calls, deps } = proxy();
    expect(await cmdAccount([...args], deps)).toBe(2);
    expect(errors()).toMatch(message);
    expect(errors()).toContain(`ocx account ${args[0]}`);
    expect(await cmdAccount([...args, "--json"], deps)).toBe(2);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, code: "invalid_arguments", usage: expect.stringContaining(`ocx account ${args[0]}`) });
    expect(calls).toEqual([]);
  });

  test("the ocx process exits with the command's code", async () => {
    const proc = Bun.spawn([process.execPath, "run", repoPath("src", "cli", "index.ts"), "account", "claude-cli", "remove", "work", "--json"], {
      env: { ...process.env, OPENCODEX_HOME: home.configDir }, stdout: "pipe", stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ ok: false, code: "invalid_arguments" });
  }, SPAWN_BUDGET_MS);
});

describe("what the proxy refuses", () => {
  test.each<[string, number, unknown, number, string, RegExp]>([
    ["local_only", 403, { error: "local_only" }, 1, "local_only", /standalone proxy listening on 127\.0\.0\.1/],
    ["ChatGPT rotation", 403, { error: "server prose", code: "codex_app_server_siwc_rotation_blocked" }, 1, "codex_app_server_siwc_rotation_blocked", /does not rotate or fail over/],
    ["unknown account", 404, { error: "unknown_profile" }, 4, "unknown_profile", /No account has that name/],
    ["taken name", 409, { error: "profile_exists" }, 5, "profile_exists", /already exists/],
    ["busy account", 409, { error: "profile_in_use", message: "server prose" }, 5, "profile_in_use", /Try again shortly/],
    ["partial removal", 500, { error: "profile_remove_failed" }, 1, "profile_remove_failed", /not removed completely/],
    ["an unknown code", 500, { error: "server prose" }, 1, "management_request_failed", /Error: server prose/],
  ])("%s", async (_name, status, json, exit, code, message) => {
    const { deps } = proxy(() => ({ status, json }));
    expect(await cmdAccount(["codex-app-server", "use", "work"], deps)).toBe(exit);
    expect(errors()).toMatch(message);
    stdout.mockClear();
    expect(await cmdAccount(["codex-app-server", "use", "work", "--json"], deps)).toBe(exit);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, code, status });
    expect(printed()).not.toContain("server prose");
  });

  test("a lost answer is reported as unconfirmed", async () => {
    const deps = { baseUrl: "http://127.0.0.1:1", fetchImpl: (async () => { throw new Error("connection reset"); }) as unknown as typeof fetch };
    expect(await cmdAccount(["vibe-acp", "add", "--json"], deps)).toBe(1);
    expect(JSON.parse(printed())).toMatchObject({ ok: false, code: "unconfirmed", status: null });
    expect(await cmdAccount(["vibe-acp", "add"], deps)).toBe(1);
    expect(errors()).toContain("Management API is unreachable: connection reset");
  });

  test.each([[["codex-app-server"]], [["grok-acp"]], [["claude-cli"]], [["vibe-acp"]], [["vibe-acp", "settings"]], [["claude-cli", "add"]], [["claude-cli", "refresh-quota"]], [["grok-legacy-oauth", "login", "--no-wait"]]])(
    "%j does not accept an answer of another shape", async args => {
      expect(await cmdAccount(args, proxy().deps)).toBe(1);
      expect(printed()).toBe("");
      expect(errors()).toMatch(/^Error: The proxy /);
    });

  test("no proxy and a connected client are refused without a request", async () => {
    const attempt = async (live: unknown) => {
      stdout.mockClear();
      const { calls, deps } = proxy();
      const local: RuntimeApiDeps = { fetchImpl: deps.fetchImpl, findLiveProxy: (async () => live) as RuntimeApiDeps["findLiveProxy"] };
      expect(await cmdGrokAcpAccounts(["add", "work", "--json"], local)).toBe(1);
      expect(calls).toEqual([]);
      return (JSON.parse(printed()) as { code: string }).code;
    };
    expect(await attempt(null)).toBe("proxy_not_running");
    expect(await attempt({ role: "client", hostname: "127.0.0.1", port: 1 })).toBe("client_role_management_unavailable");
  });
});

describe("requests and output", () => {
  test("text from the proxy cannot control the terminal, and JSON keeps it unchanged", async () => {
    const label = "Team\u001b[2J\nwork";
    const answer = { profiles: [{ name: "work", label, authKind: "siwc", email: null, planType: null }], selected: null, siwcRotationBlocked: true };
    const { deps } = proxy(() => ({ json: answer }));
    expect(await cmdAccount(["codex-app-server"], deps)).toBe(0);
    expect(printed()).toContain("no account selected");
    expect(printed()).toContain("Team\\x1b[2J\\x0awork");
    stdout.mockClear();
    expect(await cmdAccount(["codex-app-server", "--json"], deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual(answer);
  });

  test("codex-app-server use always asks for a manual selection", async () => {
    const { calls, deps } = proxy();
    expect(await cmdAccount(["codex-app-server", "use", "work"], deps)).toBe(0);
    expect(calls).toEqual([{ key: "POST /api/codex-app-server/accounts", body: { action: "use", name: "work", selectionMode: "manual", triggeredBy: "user_selected" } }]);
  });

  test("a removal of a name the proxy does not list sends no removal", async () => {
    for (const [provider, list] of [["codex-app-server", "profiles"], ["grok-acp", "profiles"], ["claude-cli", "accounts"], ["vibe-acp", "accounts"]] as const) {
      const { calls, deps } = proxy(() => ({ json: { [list]: [{ name: "other" }] } }));
      expect(await cmdAccount([provider, "remove", "work", "--yes"], deps)).toBe(4);
      expect(calls).toEqual([{ key: `GET /api/${provider}/accounts` }]);
    }
  });

  test("grok-legacy-oauth passes its account and window choices", async () => {
    const { calls, deps } = proxy(() => ({ json: { flowId: "f1", verificationUri: "https://auth.x.ai/activate", userCode: "ABCD" } }));
    expect(await cmdAccount(["grok-legacy-oauth", "login", "--no-wait", "--json"], deps)).toBe(0);
    expect(await cmdAccount(["grok-legacy-oauth", "login", "--no-wait", "--json", "--add-account", "off"], deps)).toBe(0);
    expect(await cmdAccount(["grok-legacy-oauth", "login", "--no-wait", "--json", "--id", "a1"], deps)).toBe(0);
    expect(await cmdAccount(["grok-legacy-oauth", "quota", "--id", "a1", "--no-monthly-fallback"], deps)).toBe(0);
    expect(calls.map(call => call.body ?? call.key)).toEqual([{ addAccount: true }, { addAccount: false }, { accountId: "a1" },
      "GET /api/grok-legacy-oauth/quota?accountId=a1&allowMonthlyFallback=false"]);
  });

  test("sign-in commands quote the directory for the person's shell", () => {
    expect(commandWithEnv("CODEX_HOME", "/tmp/it's here", "codex login", "linux")).toBe("CODEX_HOME='/tmp/it'\\''s here' codex login");
    expect(commandWithEnv("GROK_HOME", "C:\\Users\\O'Neil", "grok login", "win32")).toBe("$env:GROK_HOME = 'C:\\Users\\O''Neil'; grok login");
  });
});

describe("waiting for the grok-legacy-oauth sign-in", () => {
  let clock = 1_800_000_000_000;
  let spies: Array<ReturnType<typeof spyOn>>;
  beforeEach(() => {
    clock = 1_800_000_000_000;
    spies = [spyOn(Date, "now").mockImplementation(() => clock), spyOn(Bun, "sleep").mockImplementation((async (ms: number) => { clock += ms; }) as typeof Bun.sleep)];
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); });
  const start: Reply = { json: { flowId: "f1", verificationUri: "https://auth.x.ai/activate", userCode: "ABCD", expiresAt: null } };
  const cancel = { key: "POST /api/grok-legacy-oauth/login", body: { action: "cancel", flowId: "f1" } };
  const unconfirmed = "Error: The sign-in timed out and the proxy did not confirm that it was cancelled, so it may have completed. Check: ocx account grok-legacy-oauth status --flow f1";

  test("a sign-in that stays pending ends after 31 minutes and is cancelled", async () => {
    const { calls, deps } = proxy((key, call) => call === 1 ? start : { json: key.startsWith("POST") ? { ok: true, cancelled: true } : { flowId: "f1", status: "pending" } });
    const began = clock;
    expect(await cmdAccount(["grok-legacy-oauth", "login"], deps)).toBe(1);
    expect(errors()).toBe("Error: The sign-in timed out and is no longer running.");
    expect(clock - began).toBe(31 * 60_000);
    expect(calls.at(-1)).toEqual(cancel);
  });

  // The flow settles between the last read and the cancellation, so the proxy has nothing to cancel.
  test.each<[string, unknown, number, string]>([
    ["completed", { flowId: "f1", status: "complete" }, 0, ""],
    ["failed", { flowId: "f1", status: "error", error: "Access denied" }, 1, "Error: The sign-in failed: Access denied"],
    ["is gone", { status: "idle" }, 1, unconfirmed],
    ["belongs to another flow", { flowId: "f2", status: "complete" }, 1, unconfirmed],
  ])("a timeout does not claim a cancellation when the sign-in %s", async (_name, settled, code, message) => {
    let cancelled = false;
    const { calls, deps } = proxy((key, call) => {
      if (call === 1) return start;
      if (key.startsWith("POST")) { cancelled = true; return { json: { ok: true, cancelled: false } }; }
      return { json: cancelled ? settled : { flowId: "f1", status: "pending" } };
    });
    expect(await cmdAccount(["grok-legacy-oauth", "login"], deps)).toBe(code);
    expect(errors()).toBe(message);
    expect(calls.at(-2)).toEqual(cancel);
    expect(calls.at(-1)!.key).toBe("GET /api/grok-legacy-oauth/login?flowId=f1");
    expect(printed().includes("Signed in to xAI Grok (Legacy OAuth).")).toBe(code === 0);
  });

  test.each([[[]], [["--id", "b"]]])("a finished sign-in does not name the active account %j", async flags => {
    // The proxy answers the active account's address, whichever account the sign-in was for.
    const accounts = [{ id: "a", email: "a***e@example.test", active: true }, { id: "b", email: "b***b@example.test", active: false }];
    const { deps } = proxy((_key, call) => call === 1 ? start : { json: { flowId: "f1", status: "complete", email: "a***e@example.test", accounts } });
    expect(await cmdAccount(["grok-legacy-oauth", "login", ...flags], deps)).toBe(0);
    expect(printed()).toContain("Signed in to xAI Grok (Legacy OAuth).");
    expect(printed()).not.toContain("a***e");
  });

  test("a sign-in for an account that was removed meanwhile is not a success", async () => {
    const { deps } = proxy((_key, call) => call === 1 ? start : { json: { flowId: "f1", status: "complete", accounts: [{ id: "a", active: true }] } });
    expect(await cmdAccount(["grok-legacy-oauth", "login", "--id", "person@example.test"], deps)).toBe(1);
    expect(errors()).toBe("Error: The proxy no longer has this account, so the sign-in is not saved.");
    expect(printed()).not.toContain("Signed in");
  });

  test("a proxy that stops answering cannot hold the command past the same limit", async () => {
    // Every request after the first runs into its own limit. A request without one would never settle.
    let limits = 0;
    spies.push(spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      if (++limits === 1) return new AbortController().signal;
      clock += ms;
      return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    }));
    const { calls, deps } = proxy(() => start);
    const answer = deps.fetchImpl;
    deps.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const first = calls.length === 0;
      const response = await answer(input, init);
      if (first) return response;
      if (!init?.signal) throw new Error("a request without a limit");
      throw init.signal.reason;
    }) as typeof fetch;
    const began = clock;
    expect(await cmdAccount(["grok-legacy-oauth", "login"], deps)).toBe(1);
    expect(errors()).toBe(unconfirmed);
    expect(clock - began).toBeLessThanOrEqual(31 * 60_000 + 10_000);
    expect(calls.at(-1)).toEqual(cancel);
  });

  test.each([[], ["--no-wait"], ["--no-wait", "--json"]])("a start request without an answer ends and says the outcome is unknown %#", async (...flags: string[]) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    const limit = AbortSignal.timeout.bind(AbortSignal);
    spies.push(spyOn(AbortSignal, "timeout").mockImplementation(() => limit(50)));
    try {
      expect(await cmdAccount(["grok-legacy-oauth", "login", ...flags], { baseUrl: server.url.origin })).toBe(1);
    } finally { await server.stop(true); }
    expect(`${errors()}${printed()}`).toContain("The proxy did not answer in time, so a sign-in may have started. Check: ocx account grok-legacy-oauth status");
  });

  test("status answers that stall on the wire do not end the wait", async () => {
    let reads = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      if (request.method === "POST") return Response.json(start.json);
      reads++;
      if (reads === 1) return new Promise<Response>(() => {});
      if (reads === 2) return new Response(new ReadableStream({ start(body) { body.enqueue(new TextEncoder().encode("{")); } }));
      return Response.json({ flowId: "f1", status: "complete" });
    } });
    const limit = AbortSignal.timeout.bind(AbortSignal);
    spies.push(spyOn(AbortSignal, "timeout").mockImplementation(() => limit(200)));
    try {
      expect(await cmdAccount(["grok-legacy-oauth", "login"], { baseUrl: server.url.origin })).toBe(0);
    } finally { await server.stop(true); }
    expect(reads).toBe(3);
    expect(printed()).toContain("Signed in to xAI Grok (Legacy OAuth).");
  });

  test.each<[unknown, RegExp]>([
    [{ flowId: "f1", status: "error", error: "Login cancelled" }, /The sign-in failed: Login cancelled/],
    [{ status: "idle", loggedIn: true }, /no longer has this sign-in/],
    [{ flowId: "f2", status: "complete" }, /no longer has this sign-in/],
  ])("%j is a failure", async (state, message) => {
    const { calls, deps } = proxy((_key, call) => call === 1 ? start : { json: state });
    expect(await cmdAccount(["grok-legacy-oauth", "login"], deps)).toBe(1);
    expect(errors()).toMatch(message);
    expect(calls).toHaveLength(2);
  });
});

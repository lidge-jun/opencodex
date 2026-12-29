/**
 * Every management route of the providers that keep their accounts on the proxy host is driven by its
 * own command, end to end: the real CLI handler, a real proxy, and the real profile stores.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cmdAccount } from "../../src/cli/account";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { runningProxyUpdateHeaders } from "../../src/oauth/login-cli";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const PREFIXES = ["/api/codex-app-server/", "/api/grok-acp/", "/api/grok-legacy-oauth/", "/api/claude-cli/", "/api/vibe-acp/"];
const routesOf = (prefix: string): string[] =>
  MANAGEMENT_ROUTES.filter(route => route.path.startsWith(prefix)).map(route => `${route.method} ${route.path}`).sort();

test("all 18 provider account routes are declared by a command and none is exempt", () => {
  const rows = MANAGEMENT_ROUTES.filter(route => PREFIXES.some(prefix => route.path.startsWith(prefix)));
  expect(rows).toHaveLength(18);
  expect(rows.filter(route => route.exempt)).toEqual([]);
  const declared = new Set(CAPABILITIES.flatMap(cap => cap.routes.map(route => `${route.method} ${route.path}`)));
  expect(rows.map(route => `${route.method} ${route.path}`).filter(key => !declared.has(key))).toEqual([]);
});

// The fake CLIs are shell launchers. tests/cli/cli-provider-accounts-output.test.ts covers the commands on Windows.
describe.skipIf(process.platform === "win32")("provider account commands against a real proxy", () => {
  let root = "", baseUrl = "";
  let child: Bun.Subprocess | undefined;
  let env: Record<string, string> = {};
  const savedHome = process.env.OPENCODEX_HOME;
  let sent: string[] = [];
  /** Each route whose answer a successful command printed, with the output mode. */
  let shown = new Set<string>();

  /** Run one command in this process and record what it sends. */
  async function ocx(...args: string[]): Promise<{ code: number; out: string; err: string; sent: string[] }> {
    const from = sent.length;
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await cmdAccount(args, {
        baseUrl,
        fetchImpl: ((input, init) => {
          sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
          return fetch(input, init);
        }) as typeof fetch,
      });
      if (code === 0) shown.add(`${sent.at(-1)} ${args.includes("--json") ? "json" : "text"}`);
      const text = (spy: typeof log) => spy.mock.calls.map(call => String(call[0])).join("\n");
      return { code, out: text(log), err: text(error), sent: sent.slice(from) };
    } finally { log.mockRestore(); error.mockRestore(); }
  }
  async function ok(...args: string[]): Promise<string> {
    const result = await ocx(...args);
    expect({ args, code: result.code, err: result.err }).toEqual({ args, code: 0, err: "" });
    return result.out;
  }
  const json = async (...args: string[]): Promise<any> => JSON.parse(await ok(...args, "--json"));
  /** A refusal: its exit code, its JSON code, and how many requests it sent. */
  async function refused(...args: string[]): Promise<[number, string, number]> {
    const result = await ocx(...args, "--json");
    const body = JSON.parse(result.out) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    return [result.code, body.code, result.sent.length];
  }
  async function direct(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${path}`, { method, headers: runningProxyUpdateHeaders(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }
  const secret = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-provider-accounts-")));
    for (const dir of ["home", "ocx", "codex", "claude", "bin", "tmp"]) mkdirSync(join(root, dir), { mode: 0o700 });
    const launcher = (name: string, script: string) => {
      const file = join(root, "bin", name);
      writeFileSync(file, script);
      chmodSync(file, 0o755);
      return file;
    };
    writeFileSync(join(root, "bin", "app-server.ts"), `
      import { createInterface } from "node:readline";
      createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        const result = method === "initialize" ? { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "linux" }
          : method === "account/read" ? { account: { type: "chatgpt", email: "person@example.test", planType: "pro" }, requiresOpenaiAuth: true }
          : method === "account/rateLimits/read" ? { rateLimits: { limitId: "codex", primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1800500000 } } } : undefined;
        if (result) console.log(JSON.stringify({ id, result }));
      });
    `);
    const codexBin = launcher("codex", `#!/bin/sh\nexec '${process.execPath}' '${join(root, "bin", "app-server.ts")}'\n`);
    const grokBin = launcher("grok", `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'grok 1.0.116 (d45bc0d81417) [stable]'; exit 0; fi
echo '{"config":{"creditUsagePercent":37,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":"2027-01-15T08:00:00Z"}}}'
`);
    env = {
      PATH: process.env.PATH ?? "", HOME: join(root, "home"), OPENCODEX_HOME: join(root, "ocx"), CODEX_HOME: join(root, "codex"),
      CLAUDE_CONFIG_DIR: join(root, "claude"), TMPDIR: join(root, "tmp"), PROVIDER_ACCOUNTS_ROOT: root,
      OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_TELEMETRY: "0", OCX_DISABLE_UPDATE_CHECK: "1",
      OPENCODEX_CODEX_APP_SERVER_BIN: codexBin, OPENCODEX_GROK_ACP_BIN: grokBin,
    };
    child = Bun.spawn([process.execPath, "run", helperPath("provider-accounts-child.ts"), "serve"], {
      env, cwd: root, stdout: Bun.file(join(root, "server.log")), stderr: Bun.file(join(root, "server.err")),
    });
    const deadline = Date.now() + SPAWN_BUDGET_MS - 5_000;
    while (!existsSync(join(root, "ready")) || !readFileSync(join(root, "ready"), "utf8")) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`The proxy did not start:\n${readFileSync(join(root, "server.err"), "utf8")}`);
      await Bun.sleep(25);
    }
    baseUrl = `http://127.0.0.1:${readFileSync(join(root, "ready"), "utf8")}`;
    process.env.OPENCODEX_HOME = join(root, "ocx");
  }, SPAWN_BUDGET_MS);
  afterAll(async () => {
    child?.kill("SIGKILL");
    await child?.exited;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
    if (root) removeTreeWithRetry(root);
  });
  beforeEach(() => { sent = []; shown = new Set(); });
  /** Every route of the provider was sent, and its answer printed both for a person and as JSON. */
  function expectEveryRoute(prefix: string): void {
    expect([...new Set(sent)].sort()).toEqual(routesOf(prefix));
    expect([...shown].sort()).toEqual(routesOf(prefix).flatMap(route => [`${route} json`, `${route} text`]));
  }

  test("codex-app-server: profiles, optional labels, quota and no automatic rotation", async () => {
    const dir = (name: string) => join(root, "ocx", "codex-app-server-profiles", name);
    expect(await ok("codex-app-server")).toContain("No accounts yet. Add one with: ocx account codex-app-server add <name>");
    expect(await ok("codex-app-server", "add", "work", "--label", "Team A")).toContain(`Sign in on the proxy host with: CODEX_HOME='${dir("work")}' codex login`);
    // The label is optional.
    const added = await json("codex-app-server", "add", "spare");
    expect(added.created).toEqual({ name: "spare", signInCommand: `CODEX_HOME='${dir("spare")}' codex login` });
    expect(added.profiles.map((row: any) => [row.name, row.label])).toEqual([["spare", null], ["work", "Team A"]]);
    expect(await refused("codex-app-server", "add", "work")).toEqual([5, "profile_exists", 1]);
    for (const name of ["work", "spare"]) secret(join(dir(name), "auth.json"), { auth_mode: "chatgpt", tokens: { access_token: "access-secret", refresh_token: "refresh-secret" } });

    expect(await ok("codex-app-server", "use", "work")).toBe("Selected work for new Codex (App Server) turns.");
    expect(await json("codex-app-server", "list")).toEqual((await direct("GET", "/api/codex-app-server/accounts")).body);
    const listed = await ok("codex-app-server", "list");
    expect(listed).toMatch(/^work +Team A +ChatGPT +- +- +selected$/m);
    expect(listed).toContain("There is no automatic rotation or failover.");

    // A second candidate is refused before any request, and the proxy refuses rotation from any other caller.
    expect(await refused("codex-app-server", "use", "work", "spare")).toEqual([2, "invalid_arguments", 0]);
    expect((await ocx("codex-app-server", "use", "work", "spare")).err).toContain("does not rotate or fail over between ChatGPT sign-ins");
    expect(await refused("codex-app-server", "rotate")).toEqual([2, "invalid_arguments", 0]);
    for (const body of [{ action: "rotate" }, { action: "use", name: "spare", selectionMode: "round_robin" }, { action: "use", name: "spare", candidateProfiles: ["work", "spare"] }]) {
      expect(await direct("POST", "/api/codex-app-server/accounts", body)).toMatchObject({ status: 403, body: { code: "codex_app_server_siwc_rotation_blocked" } });
    }
    expect((await json("codex-app-server")).selected).toBe("work");

    const quota = await ok("codex-app-server", "quota");
    expect(quota).toContain("work: ok");
    expect(quota).toContain("5h 42% used (resets 2027-01-15T08:00:00.000Z), weekly 18% used");
    expect(quota).not.toContain("person@example.test");
    expect(await json("codex-app-server", "quota", "spare")).toMatchObject({ profile: "spare", status: "ok", planType: "pro", fiveHour: { usedPercent: 42 } });
    expect(await refused("codex-app-server", "quota", "nobody")).toEqual([4, "unknown_profile", 1]);

    expect(await ok("codex-app-server", "label", "work", "-")).toBe("Cleared the label of work.");
    expect((await json("codex-app-server", "label", "spare", "Second")).profiles.map((row: any) => row.label)).toEqual(["Second", null]);
    expect(await refused("codex-app-server", "remove", "spare")).toEqual([2, "invalid_arguments", 0]);
    expect(await ok("codex-app-server", "remove", "spare", "--yes")).toBe("Removed spare from Codex (App Server).");
    expect(existsSync(dir("spare"))).toBe(false);
    // An unknown name is read once and never sent for removal.
    expect(await refused("codex-app-server", "remove", "spare", "--yes")).toEqual([4, "account_not_found", 1]);
    expectEveryRoute("/api/codex-app-server/");
  }, SPAWN_BUDGET_MS);

  test("grok-acp: isolated GROK_HOME accounts, optional labels, migration note and quota", async () => {
    const dir = join(root, "home", ".grok", "opencodex-acp-profiles", "work");
    expect(await ok("grok-acp")).toContain("cursor-acp is deprecated. Move Grok Build rows to grok-acp and Cursor sign-ins to cursor.");
    expect(await ok("grok-acp", "add", "work")).toContain(`Sign in on the proxy host with: GROK_HOME='${dir}' grok login`);
    expect(await refused("grok-acp", "use", "work")).toEqual([5, "profile_signed_out", 1]);
    secret(join(dir, "auth.json"), { key: "grok-secret" });
    expect(await ok("grok-acp", "use", "work")).toBe("Selected work for new Grok Build (ACP) turns.");
    expect(await ok("grok-acp", "label", "work", "Team B")).toBe("Labeled work: Team B");
    expect((await json("grok-acp", "label", "default", "Mine")).profiles.map((row: any) => row.label)).toEqual(["Mine", "Team B"]);
    expect(await json("grok-acp", "list")).toEqual((await direct("GET", "/api/grok-acp/accounts")).body);
    expect(await ok("grok-acp", "list")).toMatch(/^work +Team B +selected, signed in$/m);
    const quota = await ok("grok-acp", "quota");
    expect(quota).toContain("work (Team B): ok");
    expect(quota).toContain("37% used (resets 2027-01-15T08:00:00.000Z)");
    expect(await json("grok-acp", "quota", "default")).toMatchObject({ profile: "default", label: "Mine", status: "ok" });
    expect(await refused("grok-acp", "quota", "nobody")).toEqual([4, "unknown_profile", 1]);
    expect(await ok("grok-acp", "use", "default")).toContain("Selected default");
    expect((await json("grok-acp", "remove", "work", "--yes")).profiles.map((row: any) => row.name)).toEqual(["default"]);
    expect(existsSync(dir)).toBe(false);
    expectEveryRoute("/api/grok-acp/");
  }, SPAWN_BUDGET_MS);

  test("grok-legacy-oauth: device sign-in, cancel, credits and Legacy Privacy Mode", async () => {
    expect(await ok("grok-legacy-oauth")).toBe("xAI Grok (Legacy OAuth): not signed in");
    expect(await json("grok-legacy-oauth", "quota")).toMatchObject({ status: "needs_login" });
    expect(await refused("grok-legacy-oauth", "login")).toEqual([2, "invalid_arguments", 0]);
    const start = await json("grok-legacy-oauth", "login", "--no-wait");
    expect(start).toMatchObject({ verificationUri: "https://auth.x.ai/activate", userCode: "ABCD-EFGH" });
    expect(await ok("grok-legacy-oauth", "status", "--flow", start.flowId)).toContain("Code: ABCD-EFGH");
    expect(await ok("grok-legacy-oauth", "cancel", "--flow", start.flowId)).toBe("The xAI Grok (Legacy OAuth) sign-in is no longer running.");
    expect(await json("grok-legacy-oauth", "status", "--flow", start.flowId)).toMatchObject({ status: "error", loggedIn: false });
    // The proxy also answers `cancelled` when it only clears a sign-in that had already ended in an error.
    expect(await ok("grok-legacy-oauth", "cancel", "--flow", start.flowId)).toBe("The xAI Grok (Legacy OAuth) sign-in is no longer running.");
    expect(await ok("grok-legacy-oauth", "cancel", "--flow", start.flowId)).toBe("No matching sign-in was running.");
    expect(await json("grok-legacy-oauth", "cancel", "--flow", "unknown")).toMatchObject({ cancelled: false });

    // The waiting form prints the handoff before it polls, so it runs with a real stdout.
    writeFileSync(join(root, "approved"), "");
    const wait = async (...flags: string[]): Promise<string> => {
      const proc = Bun.spawn([process.execPath, "run", helperPath("provider-accounts-child.ts"), "cli", baseUrl, JSON.stringify(["grok-legacy-oauth", "login", ...flags])], {
        env, cwd: root, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      return out;
    };
    const out = await wait();
    expect(out.indexOf("Device code: ABCD-EFGH")).toBeGreaterThan(-1);
    expect(out.indexOf("Signed in to xAI Grok (Legacy OAuth)")).toBeGreaterThan(out.indexOf("Device code: ABCD-EFGH"));
    expect(out).not.toMatch(/device-secret|refresh-secret|person@example\.test/);

    const signedIn = await json("grok-legacy-oauth", "status");
    expect(signedIn).toMatchObject({ loggedIn: true, accounts: [{ active: true, paused: false }] });
    const id = signedIn.accounts[0].id as string;
    expect(await ok("grok-legacy-oauth", "quota", "--id", id)).toContain("quota: weekly 37% used (resets 2027-01-15T08:00:00.000Z)");
    writeFileSync(join(root, "monthly-only"), "");
    expect(await json("grok-legacy-oauth", "quota")).toMatchObject({ status: "ok", source: "billing_monthly" });
    expect(await json("grok-legacy-oauth", "quota", "--no-monthly-fallback")).toMatchObject({ status: "error", failureCode: "response_unusable" });
    rmSync(join(root, "monthly-only"));
    writeFileSync(join(root, "legacy-privacy"), "");
    expect(await json("grok-legacy-oauth", "quota")).toMatchObject({ status: "not_eligible", terminal: true });
    const blocked = await ok("grok-legacy-oauth", "quota");
    expect(blocked).toContain("xAI Grok (Legacy OAuth): account not eligible");
    expect(blocked).toMatch(/privacy/i);
    rmSync(join(root, "legacy-privacy"));
    expect((await ocx("grok-legacy-oauth", "login", "--id", "nobody", "--no-wait")).code).toBe(4);

    // Signing in again to the first account leaves the second one active and does not name it.
    writeFileSync(join(root, "second-user"), "");
    await wait();
    rmSync(join(root, "second-user"));
    const again = await wait("--id", id);
    expect(again).toContain("Signed in to xAI Grok (Legacy OAuth).");
    expect(again).not.toMatch(/@example\.test/);
    const both = (await json("grok-legacy-oauth", "status")).accounts as Array<{ id: string; email: string; active: boolean }>;
    expect(both.map(row => [row.id === id, row.email, row.active])).toEqual([[true, "p***n@example.test", false], [false, "s***d@example.test", true]]);
    expectEveryRoute("/api/grok-legacy-oauth/");
  }, SPAWN_BUDGET_MS);

  test("claude-cli: accounts, labels, quota refresh, pool settings and removal", async () => {
    const dir = join(root, "ocx", "claude-cli-profiles", "account-2");
    const added = await ok("claude-cli", "add");
    expect(added).toContain("Added account-2 to Claude Code (SDK).");
    expect(added).toContain(`CLAUDE_CONFIG_DIR='${dir}' claude`);
    secret(join(dir, ".credentials.json"), { claudeAiOauth: { accessToken: "claude-secret", refreshToken: "claude-refresh", expiresAt: Date.now() + 3_600_000, subscriptionType: "max", scopes: ["user:inference"] } });
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "uuid-1", emailAddress: "alice@example.test", organizationName: "alice@example.test's Organization" } }), { mode: 0o600 });
    expect(await ok("claude-cli", "refresh-quota", "account-2")).toMatch(/^account-2 +ok .*5h 25% used .*weekly 60% used/m);
    // The address is masked wherever the proxy repeats it, so also in JSON.
    const refreshed = await json("claude-cli", "refresh-quota", "account-2");
    expect(refreshed.probed[0].identity).toMatchObject({ email: "a***e@example.test", organizationName: "a***e@example.test's Organization" });
    expect(refreshed.accounts[1].displayLabel).toStartWith("a***e@example.test (a***e@example.test's Organization");
    for (const text of [JSON.stringify(refreshed), await ok("claude-cli", "list"), await ok("claude-cli", "list", "--json")]) expect(text).not.toContain("alice@");
    expect((await json("claude-cli", "refresh-quota")).probed.map((row: any) => row.profileName)).toEqual(["default", "account-2"]);
    expect(await refused("claude-cli", "refresh-quota", "nobody")).toEqual([4, "unknown_profile", 1]);
    expect(await json("claude-cli", "add", "spare", "--label", "Second")).toMatchObject({ created: { name: "spare", label: "Second" } });
    expect(await refused("claude-cli", "add", "spare")).toEqual([5, "profile_exists", 1]);

    expect(await ok("claude-cli", "label", "account-2", "Work")).toBe("Labeled account-2: Work");
    expect(await refused("claude-cli", "label", "nobody", "Work")).toEqual([4, "account_not_found", 1]);
    expect(await ok("claude-cli", "use", "account-2")).toBe("Selected account-2 for Claude Code (SDK).");
    expect(await ok("claude-cli", "list")).toMatch(/^account-2 +Work .*selected, ok .*5h 25% used/m);
    expect(await json("claude-cli")).toEqual((await direct("GET", "/api/claude-cli/accounts")).body);

    expect(await ok("claude-cli", "settings")).toBe("strategy: sticky-cache\ndelegation: open\nautomatic quota checks: on");
    expect(await ok("claude-cli", "settings", "--strategy", "pinned", "--delegation-mode", "local-interactive-only", "--auto-quota-probe", "off"))
      .toBe("strategy: pinned\ndelegation: local interactive turns only\nautomatic quota checks: off");
    expect(await refused("claude-cli", "remove", "account-2", "--yes")).toEqual([5, "profile_pinned", 2]);
    expect(await json("claude-cli", "settings", "--strategy", "round-robin")).toMatchObject({ strategy: "round-robin", delegationMode: "local-interactive-only" });
    expect(await ok("claude-cli", "remove", "account-2", "--yes")).toBe("Removed account-2 from Claude Code (SDK).");
    expect(existsSync(dir)).toBe(false);
    expect((await json("claude-cli", "remove", "spare", "--yes")).accounts.map((row: any) => row.name)).toEqual(["default"]);
    expectEveryRoute("/api/claude-cli/");
  }, SPAWN_BUDGET_MS);

  test("vibe-acp: accounts, optional labels, pinning, delegation and cooldown", async () => {
    const dir = (name: string) => join(root, "home", ".vibe", "opencodex-acp-profiles", name);
    expect(await ok("vibe-acp", "add")).toContain(`Sign in on the proxy host with: VIBE_HOME='${dir("account-2")}' VIBE_TOKEN_STORE=file`);
    expect((await json("vibe-acp", "add", "--label", "Team C")).created).toMatchObject({ name: "team-c", displayLabel: "Team C", autoAssigned: false });
    expect(await ok("vibe-acp", "use", "team-c")).toBe("Selected team-c for Mistral Vibe (ACP).");
    expect(await ok("vibe-acp", "label", "account-2", "Spare")).toBe("Labeled account-2: Spare");
    expect(await json("vibe-acp")).toEqual((await direct("GET", "/api/vibe-acp/accounts")).body);
    const listed = await ok("vibe-acp", "list");
    expect(listed).toMatch(/^team-c +Team C +selected, signed out +closed$/m);
    expect(listed).toContain("Sign in to account-2 on the proxy host with: VIBE_HOME=");
    expect(await ok("vibe-acp", "clear-cooldown", "default")).toBe("default had no cooldown.");
    expect(await refused("vibe-acp", "clear-cooldown", "nobody")).toEqual([4, "unknown_profile", 1]);

    expect(await json("vibe-acp", "settings")).toEqual((await direct("GET", "/api/vibe-acp/settings")).body);
    expect(await ok("vibe-acp", "settings")).toBe("strategy: sticky-cache\npinned account: -\ndelegation: open\npool circuit: closed");
    expect(await ok("vibe-acp", "settings", "--strategy", "pinned", "--pinned-profile", "team-c", "--restrict-to-local-interactive", "on"))
      .toBe("strategy: pinned\npinned account: team-c\ndelegation: local interactive turns only\npool circuit: closed");
    expect(await refused("vibe-acp", "use", "account-2")).toEqual([5, "profile_pinned", 1]);
    expect(await refused("vibe-acp", "settings", "--pinned-profile", "nobody")).toEqual([4, "unknown_profile", 1]);
    expect((await json("vibe-acp", "settings", "--strategy", "least-used", "--pinned-profile", "-")).settings).toEqual({ restrictToLocalInteractive: true, poolStrategy: "least-used" });
    expect(await ok("vibe-acp", "remove", "team-c", "--yes")).toBe("Removed team-c from Mistral Vibe (ACP).");
    expect(existsSync(dir("team-c"))).toBe(false);
    expectEveryRoute("/api/vibe-acp/");
  }, SPAWN_BUDGET_MS);
});

/** `ocx colab accounts` and `ocx colab use`, and what the other account commands do for Google Colab. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { handleInspectCommand } from "../../src/cli/inspect";
import { cmdAccount } from "../../src/cli/account";
import { handleAccountAuthCommand } from "../../src/cli/account-auth";
import { handleColabCommand } from "../../src/cli/colab";
import type { ColabAccountDeps } from "../../src/cli/colab-accounts";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { importColabClient, removeColabClient, readColabState } from "../../src/colab/state";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { OAUTH_PROVIDERS, removeOAuthAccount } from "../../src/oauth";
import { loginOnlyReservations } from "../../src/oauth/store-login-only";
import { mutateStore, reserveLoginOnlyRemoval, withLoginOnlyAdmission } from "../../src/oauth/store";
import { LoginChangedDuringRemovalError, getAccountSet, listAccounts, saveAccountCredential, setAccountAlias, setActiveAccount } from "../../src/oauth/store";
import { managementPrincipal, requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import { handleManagementAPI } from "../../src/server/management-api";
import { clientFile, ColabFixture, MARKER } from "../helpers/google-colab-fixture";
import { ManagementRequest } from "../helpers/management-auth";

const ID = "google-colab";
let google: ColabFixture;
let ids: string[];

/** A person at a terminal, and no proxy. */
const person: ColabAccountDeps = { findLiveProxy: async () => null, agentDriven: () => false };

async function capture(command: () => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...parts) => { out.push(parts.join(" ")); });
  const error = spyOn(console, "error").mockImplementation((...parts) => { err.push(parts.join(" ")); });
  try {
    const code = await command();
    const result = { code, out: out.join("\n"), err: err.join("\n") };
    expect(result.out + result.err).not.toContain(MARKER);
    return result;
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const colab = (args: string[], deps: ColabAccountDeps = {}) => capture(() => handleColabCommand(args, { ...person, ...deps }));
const inUse = () => ids.indexOf(getAccountSet(ID)!.activeAccountId) + 1;

function switchingProxy() {
  const local = google.localRecord();
  const auth: ManagementAuthState = { available: true, source: "environment", token: "fixture-operator", sessions: new Map(), pairingGrants: new Map() };
  const config = { port: local.port, defaultProvider: "openai", providers: {} };
  let mode = "normal";
  const roles: string[] = [];
  const requests: string[] = [];
  const deps = {
    agentDriven: () => false,
    findLiveProxy: async () => ({ source: "runtime" as const, pid: local.pid, port: local.port }),
    fetchImpl: (async (url: string, init: RequestInit) => {
      const headers = mode === "unsigned" ? new Headers() : new Headers(init.headers);
      headers.set("x-opencodex-api-key", auth.token);
      const body = mode === "changed" ? JSON.stringify({ provider: ID, accountId: ids[0] }) : init.body;
      const req = new ManagementRequest(url, { ...init, body, headers });
      expect(requireManagementAuth(req, auth, config, local)).toBeNull();
      const principal = managementPrincipal(req, auth, config, local)!;
      roles.push(principal);
      requests.push(`${req.method} ${new URL(url).pathname}`);
      return await handleManagementAPI(req, new URL(url), config, {}, principal);
    }) as unknown as typeof fetch,
  };
  return { deps, requests, roles, changeMode: (value: string) => { mode = value; } };
}

/** The routes of a running proxy, without a port. */
function proxy() {
  const requests: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const request = new ManagementRequest(url, init);
    requests.push(`${request.method} ${new URL(url).pathname}`);
    // This stand-in supplies the user controls. The tests below also exercise
    // the real management gate with and without the body-bound CLI proof.
    const operator = new URL(url).pathname === "/api/oauth/accounts/active" || new URL(url).pathname === "/api/oauth/accounts" || url.includes("/logout?provider=");
    return await handleManagementAPI(request, new URL(url), { port: 10100, defaultProvider: "openai", providers: {} }, {}, operator ? "gui-session" : "admin-token");
  }) as unknown as typeof fetch;
  return { requests, deps: { baseUrl: "http://127.0.0.1:1", fetchImpl, agentDriven: () => false } };
}

beforeEach(async () => {
  google = new ColabFixture();
  importColabClient(clientFile());
  await google.signInAs("one");
  await google.signInAs("two");
  ids = listAccounts(ID).map(account => account.id);
  await setAccountAlias(ID, ids[1]!, "lab");
});
afterEach(async () => { await google.dispose(); });

describe("ocx colab accounts", () => {
  test("both diagnostics commands guard saved accounts before requesting the roster", async () => {
    const { deps, requests } = proxy();
    const agent = { ...deps, agentDriven: () => true };
    for (const provider of [ID, ID.toUpperCase()]) {
      for (const flags of [[], ["--json"]]) {
        for (const result of [
          await capture(() => cmdAccount(["diagnostics", provider, ...flags], agent)),
          await capture(() => handleInspectCommand(["accounts", "--provider", provider, ...flags], agent)),
        ]) {
          expect(result).toMatchObject({ code: 1, out: "", err: expect.stringContaining("agent_consent_required") });
          for (const id of ids) expect(result.err).not.toContain(id);
        }
      }
    }
    expect(requests).toEqual([]);
    const user = await capture(() => cmdAccount(["diagnostics", ID, "--json"], deps));
    expect(user.code).toBe(0);
    expect(JSON.parse(user.out).accounts.map((row: { id: string }) => row.id)).toEqual(ids);
  });

  test("missing and ambiguous Colab selectors use the account exit and JSON contracts", async () => {
    const { deps, requests } = proxy();
    for (const [name, code, reason] of [["99", 4, "account_not_found"], ["example.com", 2, "invalid_arguments"]] as const) {
      for (const args of [["remove", ID, name, "--yes"], ["alias", ID, name, "new"]]) {
        const result = await capture(() => cmdAccount([...args, "--json"], deps));
        expect(result).toMatchObject({ code, err: "" });
        expect(JSON.parse(result.out)).toMatchObject({ ok: false, code: reason, reason });
        expect(await capture(() => cmdAccount(args, deps))).toMatchObject({ code, out: "", err: expect.stringContaining("Error:") });
      }
    }
    expect(requests.filter(r => !r.startsWith("GET "))).toEqual([]);
    expect(listAccounts(ID).map(row => row.id)).toEqual(ids);
  });

  test("an agent cannot list saved accounts through either command or an ambiguous match", async () => {
    const { deps, requests } = proxy();
    const agent = { ...deps, agentDriven: () => true };
    for (const flags of [[], ["--json"]]) {
      for (const result of [
        await colab(["accounts", ...flags], agent),
        await capture(() => cmdAccount(["list", ID, ...flags], agent)),
      ]) {
        expect(result).toMatchObject({ code: 1, out: "", err: expect.stringContaining("agent_consent_required") });
        expect(result.err).not.toMatch(/example\.com|\blab\b/);
      }
    }
    expect(requests).toEqual([]);
    for (const args of [["remove", ID, "example.com", "--yes"], ["alias", ID, "example.com", "new"]]) {
      const result = await capture(() => cmdAccount(args, agent));
      expect(result.err).toContain(args[0] === "remove" ? "agent_consent_required" : "Several saved accounts match");
      expect(result.err).not.toMatch(/example\.com|\blab\b/);
    }
    expect(listAccounts(ID).map(row => row.id)).toEqual(ids);
  });

  test("agent list fan-out skips Colab without suppressing other providers", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/api/oauth/providers") return Response.json({ providers: [ID, "anthropic"] });
      if (pathname === "/api/oauth/accounts") seen.push(searchParams.get("provider")!);
      return Response.json({ accounts: [] });
    }) as unknown as typeof fetch;
    for (const flags of [[], ["--json"]]) {
      seen.length = 0;
      const result = await capture(() => cmdAccount(["list", "--all", ...flags], {
        baseUrl: "http://127.0.0.1:1", agentDriven: () => true, fetchImpl,
      }));
      expect(result.code).toBe(0);
      expect(seen).toContain("anthropic");
      expect(seen).not.toContain(ID);
      expect(result.out).not.toContain(ID);
    }
  });

  test("numbers the saved accounts, masks them and marks the one in use", async () => {
    await saveAccountCredential(ID, ids[0]!, { ...listAccounts(ID)[0]!.credential, plan: "pro_plus" });
    const { code, out } = await colab(["accounts"]);
    expect(code).toBe(0);
    const [one, two, ...rest] = out.split("\n");
    expect(one).toMatch(/^ {2}1 {2}p\*+e@example\.com\s+Pro\+, in use$/);
    expect(two).toMatch(/^ {2}2 {2}lab \(p\*+o@example\.com\)$/);
    expect(rest).toEqual(["Switch with: ocx colab use <number, alias or part of the address>", "Save another account with: ocx login google-colab"]);
    const { accounts } = JSON.parse((await colab(["accounts", "--json"])).out) as { accounts: unknown[] };
    expect(accounts).toEqual([
      { number: 1, id: ids[0], alias: null, email: expect.stringContaining("*"), plan: "pro_plus", inUse: true, signInAgain: false },
      { number: 2, id: ids[1], alias: "lab", email: expect.stringContaining("*"), plan: null, inUse: false, signInAgain: false },
    ]);
    expect(google.calls.every(call => call.url === "https://oauth2.googleapis.com/token")).toBe(true);
  });
});

describe("ocx colab use", () => {
  test.each([["the number", "2"], ["the alias", "LAB"], ["a part of the address", "son.two@"], ["the ID", ""]])("switches by %s", async (_name, text) => {
    const result = await colab(["use", text || ids[1]!]);
    expect(result).toMatchObject({ code: 0, out: expect.stringMatching(/^Google Colab now uses lab \(p\*+o@example\.com\)\.$/), err: "" });
    expect(inUse()).toBe(2);
    expect((await colab(["use", text || ids[1]!])).out).toStartWith("Google Colab already uses lab");
  });

  test("changes nothing when the text is unclear, matches nobody or is no account", async () => {
    const unclear = await colab(["use", "example.com"]);
    expect(unclear).toMatchObject({ code: 5, out: "" });
    for (const part of ["Several saved accounts match, so nothing was changed.", "  1  p", "  2  lab"]) expect(unclear.err).toContain(part);
    for (const text of ["3", "0", "person.nobody"]) {
      const none = await colab(["use", text]);
      expect(none).toMatchObject({ code: 4, out: "", err: expect.stringContaining("ocx colab accounts") });
      expect(none.err).not.toContain("nobody");
    }
    for (const args of [["use", "--account"], ["use", " "], ["use", "1", "2"], ["accounts", "1"]]) expect((await colab(args)).code).toBe(2);
    expect(inUse()).toBe(1);
  });

  test("without a text shows the list and asks for the number, also with two accounts", async () => {
    const questions: string[] = [];
    const answer = (text: string) => ({ ask: async (question: string) => { questions.push(question); return text; } });
    const nothing = await colab(["use"], answer(""));
    expect(nothing).toMatchObject({ code: 0, out: expect.stringContaining("  2  lab") });
    expect(nothing.out).toEndWith("Nothing was changed.");
    expect(inUse()).toBe(1);
    expect((await colab(["use"], answer(" 2 "))).out).toContain("Google Colab now uses lab");
    expect(inUse()).toBe(2);
    expect(questions).toHaveLength(2);
    // Nobody can answer here, so the usage says how to name an account.
    expect(await colab(["use", "--json"], answer("1"))).toMatchObject({ code: 2, err: expect.stringContaining("ocx colab accounts") });
    expect(questions).toHaveLength(2);
  });

  test("is refused to an agent, which is pointed to the user", async () => {
    for (const command of [
      () => handleColabCommand(["use", "2"], { ...person, agentDriven: () => true }),
      () => cmdAccount(["use", ID, "2"], { agentDriven: () => true }),
      () => cmdAccount(["remove", ID, "1", "--yes"], { agentDriven: () => true, baseUrl: "http://127.0.0.1:1" }),
      () => handleLogoutCommand([ID], { ...person, agentDriven: () => true }),
    ]) {
      const refused = await capture(command);
      expect(refused).toMatchObject({ code: 1, out: "" });
      expect(refused.err).toContain("agent_consent_required");
      expect(refused.err).toContain("The user can run this in a terminal of their own: ocx ");
    }
    expect(inUse()).toBe(1);
    expect(listAccounts(ID)).toHaveLength(2);
  });

  test("both human CLI selectors bind the chosen account, and a rejected proof never switches locally", async () => {
    const { deps, roles, changeMode } = switchingProxy();
    for (const action of ["unsigned", "changed"]) {
      changeMode(action);
      expect((await colab(["use", "2"], deps)).code).not.toBe(0);
      expect(inUse()).toBe(1);
    }
    changeMode("normal");
    expect((await colab(["use", "2"], deps)).code).toBe(0);
    expect(inUse()).toBe(2);
    expect((await capture(() => cmdAccount(["use", ID, "1"], deps))).code).toBe(0);
    expect(inUse()).toBe(1);
    expect(roles).toEqual(["admin-token", ...Array(3).fill("local-account-switch-capability")]);
    expect((await capture(() => handleLogoutCommand([ID, "--live"], deps))).code).toBe(0);
    expect(roles.at(-1)).toBe("local-colab-operator");
    expect(inUse()).toBe(2);
  });

  test("goes through a running proxy, and around one that does not know Google Colab", async () => {
    const { requests, deps } = switchingProxy();
    expect((await colab(["use", "2"], deps)).out).toContain("Google Colab now uses lab");
    expect(requests).toEqual(["PUT /api/oauth/accounts/active"]);
    const old = (async () => Response.json({ error: "unknown oauth provider" }, { status: 400 })) as unknown as typeof fetch;
    expect((await colab(["use", "1"], { ...deps, fetchImpl: old })).code).toBe(0);
    expect(inUse()).toBe(1);
  });

  test("says when the sign-in of the chosen account has expired", async () => {
    const { credential } = listAccounts(ID)[1]!;
    await saveAccountCredential(ID, ids[1]!, { ...credential, expires: 1 });
    google.token = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const result = await colab(["use", "2"]);
    expect(result).toMatchObject({ code: 0, out: expect.stringContaining("Its sign-in has expired. Sign in to this account again with: ocx login google-colab") });
    expect((await colab(["accounts"])).out).toContain("in use, sign-in expired");
  });

  test.each(["local", "proxy"])("%s uses the account active at commit when selection changes during a prompt", async mode => {
    const { requests, deps } = mode === "proxy" ? switchingProxy() : proxy();
    writeFileSync(colabLedgerPath(), JSON.stringify({ version: 1, runtimes: [{
      id: "ocx-000000000002", account: ids[1], owner: { pid: process.pid }, hardware: { variant: "CPU", accelerator: null, highMemory: false }, idleMinutes: 20, createdAt: Date.now(), confirmed: true,
    }] }));
    const pick = (answer: string) => colab(["use"], {
      ...(mode === "proxy" ? deps : {}),
      ask: async () => {
        expect(inUse()).toBe(1);
        expect(await setActiveAccount(ID, ids[1]!)).toBe(true);
        return answer;
      },
    });
    const switched = await pick("1");
    expect(switched.out).toContain("Google Colab now uses");
    expect(switched.out).toContain("ocx-000000000002. Stop one now");
    expect(inUse()).toBe(1);
    const same = await pick("2");
    expect(same.out).toContain("Google Colab already uses lab");
    expect(same.out).not.toContain("Still running");
    expect(inUse()).toBe(2);
    expect(requests).toHaveLength(mode === "proxy" ? 2 : 0);
  });

  test("a legacy proxy without a previous selection reports an unknown change without replay", async () => {
    const { deps, requests } = proxy();
    const send = deps.fetchImpl;
    deps.fetchImpl = (async (url: string, init?: RequestInit) => {
      const response = await send(url, init);
      expect(response.status).toBe(200);
      return Response.json({ ok: true, activeAccountId: getAccountSet(ID)!.activeAccountId });
    }) as unknown as typeof fetch;
    const first = await colab(["use", "2"], deps);
    expect(first.out).toStartWith("Google Colab uses lab");
    expect(requests).toHaveLength(1);
    const next = await colab(["use", "1", "--json"], deps);
    expect(JSON.parse(next.out)).toMatchObject({ changed: null, activeId: ids[0] });
    expect(requests).toHaveLength(2);
  });

  test("names the runtimes that stay in the account before", async () => {
    writeFileSync(colabLedgerPath(), JSON.stringify({ version: 1, runtimes: [{
      id: "ocx-000000000001", account: ids[0], owner: { pid: process.pid }, hardware: { variant: "CPU", accelerator: null, highMemory: false }, idleMinutes: 20, createdAt: Date.now(), confirmed: true,
    }] }));
    expect((await colab(["use", "2"])).out).toContain("ocx-000000000001. Stop one now with: ocx colab stop <runtime>");
  });
});

describe("the account commands", () => {
  const account = (args: string[], deps = proxy().deps) => capture(() => cmdAccount(args, deps));

  test("account removal pins one discovery for both reads and the operator request", async () => {
    const local = google.localRecord("::1");
    const auth: ManagementAuthState = { available: true, source: "environment", token: "fixture-operator", sessions: new Map(), pairingGrants: new Map() };
    const config = { port: local.port, defaultProvider: "openai", providers: {} };
    let discoveries = 0;
    const urls: string[] = [];
    const roles: string[] = [];
    const deps = {
      agentDriven: () => false,
      findLiveProxy: async () => ({ source: "runtime" as const, pid: local.pid, hostname: "::1", port: local.port + discoveries++ }),
      fetchImpl: (async (url: string, init: RequestInit) => {
        urls.push(new URL(url).origin);
        const headers = new Headers(init.headers);
        headers.set("x-opencodex-api-key", auth.token);
        const req = new ManagementRequest(url, { ...init, headers });
        expect(requireManagementAuth(req, auth, config, local)).toBeNull();
        const principal = managementPrincipal(req, auth, config, local)!;
        roles.push(principal);
        return await handleManagementAPI(req, new URL(url), config, {}, principal);
      }) as unknown as typeof fetch,
    };
    const result = await capture(() => cmdAccount(["remove", ID, "lab", "--yes", "--json"], deps));
    expect(result.code).toBe(0);
    expect(discoveries).toBe(1);
    expect(roles).toEqual(Array(3).fill("local-colab-operator"));
    expect(urls).toEqual(Array(3).fill(`http://[::1]:${local.port}`));
    expect(listAccounts(ID).map(row => row.id)).toEqual([ids[0]!]);
  });

  test("the list and current account use one-use operator reads", async () => {
    const { deps, roles } = switchingProxy();
    expect((await account(["list", ID, "--quota"], deps)).code).toBe(0);
    expect((await account(["current", ID], deps)).code).toBe(0);
    expect(roles.slice(-2)).toEqual(["local-colab-operator", "local-colab-operator"]);
    const agent = await account(["current", ID, "--json"], { ...deps, agentDriven: () => true });
    expect(agent.code).not.toBe(0);
    for (const id of ids) expect(agent.out + agent.err).not.toContain(id);
  });

  test("a stale timestamp cannot displace the live registration writer", async () => {
    let entered = false;
    await withLoginOnlyAdmission(ID, async () => {
      const old = Date.now() + 90_000;
      await expect(mutateStore(() => { entered = true; }, [], {
        lock: { waitTimeoutMs: 0, now: () => old },
      })).rejects.toMatchObject({ code: "OAUTH_FILE_LOCK_UNAVAILABLE" });
    });
    expect(entered).toBe(false);
    await withLoginOnlyAdmission(ID, async () => { entered = true; });
    expect(entered).toBe(true);
  });

  test.each([false, true])("a cleanup reservation excludes both admission and the other mode (guarded %s)", async guarded => {
    const held = await reserveLoginOnlyRemoval(ID, ids[1]!, guarded);
    expect(held).not.toBeNull();
    let starts = 0;
    try {
      await expect(withLoginOnlyAdmission(ID, async () => { starts++; })).rejects.toMatchObject({ code: "oauth_mutation_busy" });
      await expect(reserveLoginOnlyRemoval(ID, ids[1]!, !guarded)).rejects.toMatchObject({ code: "oauth_mutation_busy" });
      expect(starts).toBe(0);
    } finally { held!.release(); }
    await withLoginOnlyAdmission(ID, async () => { starts++; });
    expect(starts).toBe(1);
  });

  test("losing the writer before handoff returns no reservation and leaves no lock", async () => {
    let checks = 0, released = 0;
    const losing = loginOnlyReservations({
      getAccountSet,
      lockWriter: async () => ({ ownerId: "fixture", isMine: () => ++checks === 1, release: () => { released++; } }),
      busy: () => new Error("writer changed"),
    });
    await expect(losing.reserveLoginOnlyRemoval(ID, ids[1]!)).rejects.toThrow("writer changed");
    expect(released).toBe(1);
    const held = await reserveLoginOnlyRemoval(ID, ids[1]!);
    expect(held).not.toBeNull();
    held!.release();
  });

  test("the guarded reservation prevents a competing switch until removal commits", async () => {
    const def = OAUTH_PROVIDERS[ID]!;
    if (!def.loginOnly || !def.endSignIn) throw new Error("missing Colab cleanup");
    const original = def.endSignIn;
    let refused = false;
    def.endSignIn = async (id, commit) => {
      try { await setActiveAccount(ID, id); }
      catch (error) { refused = (error as { code?: string }).code === "oauth_mutation_busy"; }
      return { value: await commit() };
    };
    try {
      const result = await removeOAuthAccount(ID, ids[1]!, true);
      expect(refused).toBe(true);
      expect(result.removed).toBe(true);
      expect(inUse()).toBe(1);
      expect(listAccounts(ID).map(row => row.id)).toEqual([ids[0]!]);
    } finally { def.endSignIn = original; }
  });

  test("failed cleanup releases the reservation and preserves the saved account", async () => {
    const def = OAUTH_PROVIDERS[ID]!;
    if (!def.loginOnly || !def.endSignIn) throw new Error("missing Colab cleanup");
    const original = def.endSignIn;
    def.endSignIn = async () => { throw new Error("cleanup failed"); };
    try {
      await expect(removeOAuthAccount(ID, ids[1]!, true)).rejects.toThrow("cleanup failed");
    } finally { def.endSignIn = original; }
    expect(listAccounts(ID).map(row => row.id)).toEqual(ids);
    expect(await setActiveAccount(ID, ids[1]!)).toBe(true);
  });

  test("an agent cannot remove a saved account even with confirmation", async () => {
    const { deps, requests } = proxy();
    for (const name of ["lab", "1"]) {
      const result = await account(["remove", ID, name, "--yes"], { ...deps, agentDriven: () => true });
      expect(result).toMatchObject({ code: 1, out: "", err: expect.stringContaining("agent_consent_required") });
      expect(result.err).not.toContain(ids[1]!);
    }
    expect(requests).toEqual([]);
    expect(listAccounts(ID).map(row => row.id)).toEqual(ids);
  });

  test.each([true, false])("inactive removal by number requires a user (agent %s)", async agent => {
    const { deps, requests } = proxy();
    const result = await account(["remove", ID, "2", "--yes", "--json"], { ...deps, agentDriven: () => agent });
    if (agent) {
      expect(result.code).toBe(1);
      expect(JSON.parse(result.err).error).toContain("agent_consent_required");
      expect(result.out + result.err).not.toContain(ids[1]!);
      expect(requests).toEqual([]);
      expect(listAccounts(ID).map(row => row.id)).toEqual(ids);
      return;
    }
    expect(result.code).toBe(0);
    const receipt = JSON.parse(result.out);
    expect(receipt).toMatchObject({ ok: true, provider: ID, id: ids[1], removedActive: false, promotedActiveId: ids[0] });
    expect(requests.filter(request => request.startsWith("DELETE "))).toHaveLength(1);
    expect(listAccounts(ID).map(row => row.id)).toEqual([ids[0]!]);
  });

  test("an agent can rename an inactive Colab account by number without learning its ID", async () => {
    const { deps, requests } = proxy();
    const agent = { ...deps, agentDriven: () => true };
    const result = await account(["alias", ID, "2", "new", "--json"], agent);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ ok: true, provider: ID, alias: "new" });
    expect(result.out + result.err).not.toContain(ids[1]!);
    expect(requests).toEqual(["PUT /api/oauth/accounts/alias"]);
    expect(listAccounts(ID).find(row => row.id === ids[1])?.alias).toBe("new");
    expect(inUse()).toBe(1);

    const active = await account(["alias", ID, "1", "home", "--json"], agent);
    expect(JSON.parse(active.out)).toMatchObject({ ok: true, id: ids[0], alias: "home" });
    const human = await account(["alias", ID, "new", "-", "--json"], deps);
    expect(JSON.parse(human.out)).toMatchObject({ ok: true, id: ids[1], alias: null });
  });

  test("list, use, alias and remove work with the same names", async () => {
    const list = await account(["list", ID]);
    expect(list.code).toBe(0);
    expect(list.out).toContain("lab");
    expect(list.out).not.toContain("person.one");
    expect(await capture(() => cmdAccount(["use", ID, "lab"], switchingProxy().deps))).toMatchObject({ code: 0, out: expect.stringContaining("Google Colab now uses lab") });
    expect((await account(["alias", ID, "1", "home"])).code).toBe(0);
    expect(listAccounts(ID).map(row => row.alias)).toEqual(["home", "lab"]);
    expect((await account(["alias", ID, "example.com", "both"])).err).toContain("Several saved accounts match");
    const removed = await account(["remove", ID, "lab", "--yes"]);
    expect(removed).toMatchObject({ code: 0, out: expect.stringContaining("active account is now home") });
    expect(listAccounts(ID).map(row => row.id)).toEqual([ids[0]!]);
  });
});

describe("signing in through a running proxy", () => {
  /** `ocx account login` against a proxy that reports these states one after the other. */
  async function login(agent: boolean, json: boolean, ...states: Record<string, unknown>[]) {
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const target = new URL(url);
      if (target.pathname === "/api/oauth/login") return Response.json({ url: "https://accounts.example.test/auth", flowId: "a+1" });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(target.searchParams.get("flowId")).toBe("a+1");
      return Response.json({ flowId: "a+1", ...states.shift() });
    }) as unknown as typeof fetch;
    try {
      const deps = { baseUrl: "http://127.0.0.1:1", fetchImpl, agentDriven: () => agent };
      return await capture(() => handleAccountAuthCommand("login", [ID, ...(json ? ["--json"] : [])], deps));
    } finally { sleep.mockRestore(); }
  }

  test("--no-wait keeps the login handoff without model commands in either format", async () => {
    const handoff = { url: "https://accounts.example.test/auth", flowId: "flow" };
    const fetchImpl = (async () => Response.json(handoff)) as unknown as typeof fetch;
    const start = (...args: string[]) => capture(() => handleAccountAuthCommand("login", [ID, "--no-wait", ...args], {
      baseUrl: "http://127.0.0.1:1", fetchImpl,
    }));
    const plain = await start();
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("ocx colab status");
    expect(plain.out + plain.err).not.toContain("ocx models");
    expect(JSON.parse((await start("--json")).out)).toEqual(handoff);
  });

  test("waits for the new sign-in, not for the one that is there, and leaves that in use", async () => {
    const result = await login(false, false, { loggedIn: true, done: false }, { loggedIn: false, done: true });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Logged in to google-colab. Check it with: ocx colab status");
    expect(result.out).toMatch(/Google Colab uses p\*+e@example\.com\. Signing in does not change that\./);
    expect(result.out).toEndWith("Switch with: ocx colab use <number>");
    expect(result.out).not.toContain("ocx models");
  });

  test("a completed sign-in only shows the saved accounts to a person", async () => {
    const plain = await login(true, false, { done: true });
    expect(plain.out).toContain("Logged in to google-colab. Check it with: ocx colab status");
    expect(plain.out).not.toMatch(/example\.com|\blab\b|Switch with/);
    expect(JSON.parse((await login(true, true, { done: true })).out)).toEqual({ ok: true });
    expect(JSON.parse((await login(false, true, { done: true })).out).accounts).toHaveLength(2);
  });

  test("a missing or replaced flow never reports another Colab sign-in", async () => {
    for (const state of [{ flowId: "b", done: true }, { status: "idle", done: true }, { flowId: null, done: true }]) {
      const result = await login(false, false, state);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("sign-in is unavailable");
      expect(result.out).not.toContain("Logged in");
    }
    let requests = 0;
    const fetchImpl = (async () => {
      requests++;
      return Response.json({ url: "https://accounts.example.test/auth", done: true });
    }) as unknown as typeof fetch;
    const run = () => handleAccountAuthCommand("login", [ID], { baseUrl: "http://127.0.0.1:1", fetchImpl });
    expect((await capture(run)).err).toContain("did not identify");
    expect(requests).toBe(1);
  });

  test("the sign-in poll rejects a successful response after the overall deadline", async () => {
    let elapsed = 0;
    const now = spyOn(performance, "now").mockImplementation(() => elapsed);
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    try {
      const fetchImpl = (async (url: string, init: RequestInit) => {
        if (new URL(url).pathname.endsWith("/login")) return Response.json({ flowId: "a", url: "https://accounts.example.test/auth" });
        expect(init.signal).toBeInstanceOf(AbortSignal);
        elapsed = 940_001;
        return Response.json({ flowId: "a", done: true });
      }) as unknown as typeof fetch;
      const result = await capture(() => handleAccountAuthCommand("login", [ID], { baseUrl: "http://127.0.0.1:1", fetchImpl }));
      expect(result.code).not.toBe(0);
      expect(result.out).not.toContain("Logged in");
      expect(elapsed).toBe(940_001);
    } finally { now.mockRestore(); sleep.mockRestore(); }
  });

  test("shows why it ended", async () => {
    const reason = "The time for the Google Colab sign-in ran out, so nothing was saved. Start again with: ocx login google-colab";
    expect(await login(false, false, { done: false }, { done: true, error: reason })).toMatchObject({ code: 1, err: `Error: ${reason}` });
  });
});

describe("signing out", () => {
  test.each(["proxy", "live"])("%s refuses agent logout before contacting the proxy even for one login", async mode => {
    expect((await removeOAuthAccount(ID, ids[1]!)).removed).toBe(true);
    const { requests, deps } = proxy();
    const result = await capture(() => handleLogoutCommand([ID, ...(mode === "live" ? ["--live"] : [])], { ...deps, agentDriven: () => true }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("agent_consent_required");
    expect(requests).toEqual([]);
    expect(listAccounts(ID)).toHaveLength(1);
    expect(getAccountSet(ID)?.activeAccountId).toBe(ids[0]);
  });

  test("local agent logout cannot remove the only login, but the user can", async () => {
    await removeOAuthAccount(ID, ids[1]!);
    const result = await capture(() => handleLogoutCommand([ID], { ...person, agentDriven: () => true }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("agent_consent_required");
    expect(listAccounts(ID)).toHaveLength(1);
    expect((await capture(() => handleLogoutCommand([ID], person))).code).toBe(0);
    expect(listAccounts(ID)).toHaveLength(0);
  });

  test.each(["local", "proxy", "live", "remove"])("%s reports conflict cleanup counts without exposing the response body", async mode => {
    const def = OAUTH_PROVIDERS[ID]!;
    if (!def.loginOnly || !def.endSignIn) throw new Error("missing Colab cleanup");
    const original = def.endSignIn;
    let calls = 0;
    def.endSignIn = async () => {
      calls++;
      const conflict = new LoginChangedDuringRemovalError();
      conflict.noteCleanup(2, 1, false);
      conflict.message += " private-fixture-marker";
      throw conflict;
    };
    try {
      const { deps } = proxy();
      const result = await capture(() => mode === "remove"
        ? cmdAccount(["remove", ID, "lab", "--yes", "--json"], deps)
        : handleLogoutCommand([ID, ...(mode === "live" ? ["--live"] : []), "--json"], mode === "local" ? person : deps));
      expect(result.code).toBe(mode === "local" ? 1 : 5);
      expect(result.err).toContain("Confirmed stopped: 2. Unconfirmed: 1.");
      expect(result.err).toContain("ledger could not be verified");
      expect(result.err).toContain("Manage sessions");
      expect(result.err).not.toContain("private-fixture-marker");
      expect(calls).toBe(1);
      expect(listAccounts(ID)).toHaveLength(2);
    } finally { def.endSignIn = original; }
  });

  test.each(["local", "proxy", "live", "remove", "remove without read-back", "remove by number", "remove by number without read-back", "plain"])("%s: unconfirmed cleanup reports a committed removal exactly once", async mode => {
    const def = OAUTH_PROVIDERS[ID]!;
    if (!def.loginOnly || !def.endSignIn) throw new Error("missing Colab cleanup");
    const original = def.endSignIn;
    const warning = "Check the remaining runtime in Google Colab.";
    const calls: string[] = [];
    def.endSignIn = async (id, commit) => {
      calls.push(id);
      return { value: await commit(), warning, cleanupIncomplete: true as const };
    };
    try {
      const { requests, deps } = proxy();
      const remove = mode.startsWith("remove");
      const selector = mode.startsWith("remove by number") ? "2" : "lab";
      if (mode.endsWith("without read-back")) {
        const fetch = deps.fetchImpl;
        deps.fetchImpl = (async (url: string, init?: RequestInit) => calls.length
          ? Response.json({ error: "read-back unavailable" }, { status: 500 })
          : fetch(url, init)) as unknown as typeof fetch;
      }
      const result = await capture(() => remove
        ? cmdAccount(["remove", ID, selector, "--yes", "--json"], deps)
        : handleLogoutCommand([ID, ...(mode === "live" ? ["--live"] : []), ...(mode === "plain" ? [] : ["--json"])], mode === "local" ? person : deps));
      expect(result.code).toBe(6);
      if (mode === "plain") {
        expect(result.out).toContain("Logged out of google-colab");
        expect(result.out).toContain(warning);
      } else {
        expect(JSON.parse(result.out)).toMatchObject({
          removed: true, cleanupIncomplete: true, warning,
          ...(mode.endsWith("without read-back") ? { verificationFailed: true } : {}),
        });
      }
      if (remove) expect(JSON.parse(result.out).id).toBe(ids[1]);
      expect(calls).toEqual([ids[remove ? 1 : 0]!]);
      expect(requests.filter(request => /^(POST|DELETE) /.test(request))).toHaveLength(mode === "local" ? 0 : 1);
      expect(listAccounts(ID).map(row => row.id)).toEqual([ids[remove ? 0 : 1]!]);
    } finally { def.endSignIn = original; }
  });

  test("names the account that takes over, and the client stays bound until the last one is gone", async () => {
    const refusal = (change: () => unknown): string => { try { change(); return ""; } catch (error) { return (error as Error).message; } };
    expect(refusal(removeColabClient)).toContain("ocx logout google-colab");
    expect(await capture(() => handleLogoutCommand([ID], person))).toMatchObject({ code: 0, out: "Logged out of google-colab.\nAnother saved account is in use now: lab" });
    expect(inUse()).toBe(2);
    expect(readColabState().agentAccess).toBe(false);
    expect(refusal(() => importColabClient(clientFile({ client_secret: "ANOTHER-FAKE-SECRET-MARKER" })))).toContain("ocx logout google-colab");
    expect((await capture(() => handleLogoutCommand([ID], person))).out).toBe("Logged out of google-colab.");
    expect(removeColabClient()).toBe(true);
  });
});

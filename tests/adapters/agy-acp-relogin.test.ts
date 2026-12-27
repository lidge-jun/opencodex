/** Signing in again to an existing Antigravity label (src/adapters/agy-acp/relogin.ts). No real agy runs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearKeptSessionsForTests, createAgyAcpAdapter } from "../../src/adapters/agy-acp/adapter";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import {
  agyPoolStatus, chooseAgyAccount, clearAgyPoolStateForTests, noteAgyQuotaRefusal, noteAgySignedOut, type AgyPoolContext,
} from "../../src/adapters/agy-acp/pool";
import type { AgyAcpChild } from "../../src/adapters/agy-acp/process";
import {
  agyAccountAuthority, loginRevision, nextProfileName, profileNames, registeredProfileNames, removeProfile, reloginTicketFile, selectedName, selectProfile,
} from "../../src/adapters/agy-acp/profiles";
import { activeRelogin, cancelRelogin, RELOGIN_TICKET_ENV, reloginProfile, reserveRelogin } from "../../src/adapters/agy-acp/relogin";
import { clearAgyUsageCacheForTests } from "../../src/adapters/agy-acp/usage";
import { ownerScope } from "../../src/lib/process-holder.mjs";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { FakeChild, parsed, provider, script, type Frame } from "../fixtures/agy-acp/harness";
import { repoPath } from "../helpers/repo-root";

let dir = "", config = "", root = "";
const tokenFile = (home: string) => join(home, "antigravity-cli", "antigravity-oauth-token");
const signIn = (home: string, token: string) => {
  mkdirSync(join(home, "antigravity-cli"), { recursive: true });
  writeFileSync(tokenFile(home), token, { mode: 0o600 });
};
function account(name: string): void {
  signIn(join(root, name), "old");
  writeFileSync(join(root, name, "antigravity-cli", "conversations.db"), "history");
  chmodSync(join(root, name), 0o700);
}
const clearAll = () => { clearAgyPoolStateForTests(); clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests(); clearKeptSessionsForTests(); };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocx-agy-relogin-"));
  config = join(dir, "home"); root = join(dir, "profiles");
  mkdirSync(root, { mode: 0o700 });
  account("personal"); account("work");
  clearAll();
});
afterEach(() => { clearAll(); rmSync(dir, { recursive: true, force: true }); });

const authority = (name: string) => agyAccountAuthority(name, config, root);
const leftovers = () => readdirSync(root).filter(name => name.startsWith(".login-") || name.startsWith(".relogin-"));

describe.skipIf(process.platform === "win32")("re-login of an existing agy label", () => {
  test("a named label takes the new credential and keeps its data, selection and order", async () => {
    selectProfile("work", config, root);
    const before = authority("work"), others = authority("personal"), directory = statSync(join(root, "work")).ino;
    await reloginProfile("work", async home => {
      // The old login still serves while the new one is open.
      expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("old");
      expect(home).not.toBe(join(root, "work"));
      signIn(home!, "new");
    }, { config, root });
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("new");
    expect(readFileSync(join(root, "work", "antigravity-cli", "conversations.db"), "utf8")).toBe("history");
    expect(statSync(join(root, "work")).ino).toBe(directory);
    expect([selectedName(config), profileNames(root)]).toEqual(["work", ["personal", "work"]]);
    expect(authority("work")).not.toBe(before);
    expect(authority("personal")).toBe(others);
    expect(leftovers()).toEqual([]);
  });

  test("a sign-in that is not finished changes nothing", async () => {
    const before = authority("work");
    await expect(reloginProfile("work", async () => { throw new Error("closed"); }, { config, root })).rejects.toThrow("closed");
    await expect(reloginProfile("work", async () => {}, { config, root })).rejects.toThrow("did not finish");
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), authority("work"), leftovers()]).toEqual(["old", before, []]);
  });

  test("the default login has no private directory and only gets a new identity", async () => {
    const before = authority("default");
    await expect(reloginProfile("default", async () => { throw new Error("closed"); }, { config, root })).rejects.toThrow("closed");
    expect(authority("default")).toBe(before);
    const homes: unknown[] = [];
    await reloginProfile("default", async home => { homes.push(home); }, { config, root });
    expect(homes).toEqual([undefined]);
    const once = authority("default");
    expect(once).not.toBe(before);
    await reloginProfile("default", async () => {}, { config, root });
    expect(authority("default")).not.toBe(once);
    expect(registeredProfileNames(root)).toEqual(["personal", "work"]);
  });

  test("a label admits one sign-in at a time and other labels stay free", async () => {
    let finish!: () => void;
    const open = new Promise<void>(resolve => { finish = resolve; });
    const first = reloginProfile("work", async home => { await open; signIn(home!, "first"); }, { config, root });
    await Bun.sleep(0);
    expect(activeRelogin("work", root)).toBeString();
    await expect(reloginProfile("work", async home => signIn(home!, "second"), { config, root })).rejects.toThrow("already open");
    expect(reserveRelogin("work", config, root)).toBeUndefined();
    await reloginProfile("personal", async home => signIn(home!, "other"), { config, root });
    finish();
    await first;
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), readFileSync(tokenFile(join(root, "personal")), "utf8")]).toEqual(["first", "other"]);
  });

  test("a reservation admits only the Terminal it was made for, and expires", async () => {
    const id = reserveRelogin("work", config, root)!;
    expect(activeRelogin("work", root)).toBe(id);
    expect(activeRelogin("work", root, Date.now() + 61_000)).toBeUndefined();
    await expect(reloginProfile("work", async () => {}, { config, root })).rejects.toThrow("already open");
    await expect(reloginProfile("work", async () => {}, { config, root, reserved: "another" })).rejects.toThrow("cancelled or replaced");
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root, reserved: id });
    expect(activeRelogin("work", root)).toBeUndefined();
    // A cancelled reservation cannot be used by a Terminal that opens late.
    const late = reserveRelogin("work", config, root)!;
    cancelRelogin("work", config, root);
    await expect(reloginProfile("work", async home => signIn(home!, "late"), { config, root, reserved: late })).rejects.toThrow("cancelled or replaced");
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("new");
  });

  test("a sign-in whose process is gone does not hold the label", () => {
    const gone = Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString().trim();
    writeFileSync(reloginTicketFile("work", root), JSON.stringify({ id: "dead", holder: { pid: Number(gone), ownerScope: ownerScope() } }), { mode: 0o600 });
    expect(activeRelogin("work", root)).toBeUndefined();
    expect(reserveRelogin("work", config, root)).toBeString();
    writeFileSync(reloginTicketFile("work", root), "not json");
    expect(activeRelogin("work", root)).toBeUndefined();
  });

  test("cancelling aborts the open sign-in and discards what it produced", async () => {
    const before = authority("work");
    const run = reloginProfile("work", async (home, signal) => {
      cancelRelogin("work", config, root);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signIn(home!, "late");
    }, { config, root, cancelPollMs: 5 });
    await expect(run).rejects.toThrow("cancelled");
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), authority("work"), leftovers()]).toEqual(["old", before, []]);
  });

  test("deleting the account while its sign-in is open does not bring it back", async () => {
    await expect(reloginProfile("work", async home => {
      signIn(home!, "new");
      removeProfile("work", config, root);
    }, { config, root })).rejects.toThrow();
    expect([profileNames(root), existsSync(join(root, "work")), leftovers()]).toEqual([["personal"], false, []]);
  });

  test("only the default login and existing labels are accepted", async () => {
    for (const name of ["", ".", "..", "../work", "work/../personal", "a\\b", "Work", "missing", ".login-x"]) {
      expect(() => reserveRelogin(name, config, root)).toThrow("Unknown Antigravity account");
      await expect(reloginProfile(name, async () => {}, { config, root })).rejects.toThrow("Unknown Antigravity account");
    }
    chmodSync(root, 0o755);
    expect(() => reserveRelogin("work", config, root)).toThrow("must be private");
    expect(leftovers()).toEqual([]);
  });

  test("a label whose credential the CLI removed is still an account and can sign in again or be deleted", async () => {
    selectProfile("work", config, root);
    for (const name of ["personal", "work"]) rmSync(tokenFile(join(root, name)));
    expect([profileNames(root), registeredProfileNames(root), authority("work")]).toEqual([[], ["personal", "work"], undefined]);
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root });
    expect([profileNames(root), selectedName(config)]).toEqual([["work"], "work"]);
    removeProfile("personal", config, root);
    expect(registeredProfileNames(root)).toEqual(["work"]);
    expect(nextProfileName(root)).toBe("account-2");
  });

  test("the pool drops the cooldown and the signed-out mark of the old login", async () => {
    const context: AgyPoolContext = { provider: { quotaPolling: false }, configDir: config, profiles: root };
    selectProfile("work", config, root);
    const choose = () => chooseAgyAccount(context, { model: "gemini-4-argon" });
    expect(choose()).toEqual({ ok: true, id: "work" });
    noteAgySignedOut(context, "work", "gemini-4-argon");
    noteAgyQuotaRefusal(context, "work", "gemini-4-argon");
    expect(choose()).toEqual({ ok: true, id: "default" });
    expect(agyPoolStatus(context).cooldowns).toEqual({ work: expect.any(Number) });
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root });
    expect(agyPoolStatus(context).cooldowns).toEqual({});
    expect(chooseAgyAccount(context, { model: "gemini-4-argon", tried: ["default", "personal"] })).toEqual({ ok: true, id: "work" });
  });

  test("a kept CLI process does not serve the next turn with the login it started with", async () => {
    const spawned: Frame[][] = [];
    const adapter = createAgyAcpAdapter({ ...provider, accountPoolStrategy: "pinned" }, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-relogin", tmp: "/tmp/ocx-agy-relogin/.tmp", remove: async () => {} }),
      reap: async () => {},
      pool: { profiles: root, configDir: config },
      spawn: () => {
        const sent: Frame[] = [], child = new FakeChild();
        spawned.push(sent);
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });
    selectProfile("work", config, root);
    const messages: ReturnType<typeof parsed>["context"]["messages"] = [];
    const turn = async (content: string) => {
      messages.push({ role: "user", content });
      const request = parsed();
      request.context.messages = [...messages];
      await runWithRequestPeer({ local: true }, () => adapter.runTurn!(request, { headers: new Headers(), translatorBudget: undefined as never }, () => {}));
      messages.push({ role: "assistant", content: [{ type: "text", text: "hello" }] });
    };
    await turn("one");
    await turn("two");
    expect(spawned).toHaveLength(1);
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root });
    await turn("three");
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.map(frame => frame.method)).not.toContain("session/resume");
  });

  test("ocx account agy login signs in through the official CLI in a terminal", async () => {
    const home = join(dir, "user"), agy = join(dir, "agy"), log = join(dir, "agy.log");
    const accounts = join(home, ".gemini", "opencodex-acp-profiles");
    mkdirSync(accounts, { recursive: true, mode: 0o700 });
    signIn(join(accounts, "work"), "old");
    chmodSync(join(accounts, "work"), 0o700);
    writeFileSync(agy, [
      "#!/bin/sh", 'if [ "$1" = "--version" ]; then echo 1.6.4; exit 0; fi',
      'echo "$* force=$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" >> "' + log + '"',
      'echo "code:"', "read answer", 'if [ "$answer" != ok ]; then exit 1; fi',
      'if [ "$3" = "--gemini-dir" ]; then umask 077; mkdir -p "$4/antigravity-cli"; echo new > "$4/antigravity-cli/antigravity-oauth-token"; fi', "",
    ].join("\n"), { mode: 0o755 });
    const login = async (name: string, reply: (send: (text: string) => void, signal: (name: "SIGHUP") => void) => void, ticket?: string) => {
      let output = "", asked = false;
      const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "account", "agy", "login", name], {
        env: { ...process.env, HOME: home, OPENCODEX_HOME: config, OPENCODEX_AGY_BIN: agy, ...(ticket ? { [RELOGIN_TICKET_ENV]: ticket } : {}) },
        terminal: { cols: 120, rows: 30, data(terminal, bytes) {
          output += new TextDecoder().decode(bytes);
          if (!asked && output.includes("code:")) { asked = true; reply(text => terminal.write(text), name => child.kill(name)); }
        } },
      });
      const code = await child.exited;
      return { code, output };
    };
    expect(await login("work", send => send("ok\n"))).toMatchObject({ code: 0, output: expect.stringContaining("Signed in to work again.") });
    expect(readFileSync(tokenFile(join(accounts, "work")), "utf8").trim()).toBe("new");
    const revision = loginRevision("work", accounts);
    expect((await login("work", send => send("\n"))).code).not.toBe(0);
    // Closing the Terminal window.
    expect((await login("work", (_send, signal) => signal("SIGHUP"))).code).not.toBe(0);
    // The dashboard cancels by dropping the ticket, which stops the CLI that is still asking.
    const ticket = reserveRelogin("work", config, accounts)!;
    expect(await login("work", () => cancelRelogin("work", config, accounts), ticket)).toMatchObject({ output: expect.stringContaining("The sign-in was cancelled.") });
    expect(loginRevision("work", accounts)).toBe(revision);
    expect((await login("default", send => send("ok\n"))).code).toBe(0);
    expect(loginRevision("default", accounts)).toBeString();
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls[0]).toMatch(/^acp --login --gemini-dir \S*\.login-\S+ --app-data-dir antigravity-cli force=true$/);
    expect(calls.at(-1)).toBe("acp --login force=");
    expect(readdirSync(accounts).sort()).toEqual([".default-login", "work"]);
  }, 60_000);
});

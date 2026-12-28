/** Signing in again to an existing Antigravity label (src/adapters/agy-acp/relogin.ts). No real agy runs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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
  agyAccountAuthority, loginMarkerFile, loginRevision, nextProfileName, pendingLoginMarker, profileNames, registeredProfileNames, removeProfile, selectedName, selectProfile,
} from "../../src/adapters/agy-acp/profiles";
import { activeRelogin, cancelRelogin, clearDeadRelogin, RELOGIN_TICKET_ENV, reloginProfile, reserveRelogin } from "../../src/adapters/agy-acp/relogin";
import { readTicket } from "../../src/adapters/agy-acp/relogin-ticket";
import { clearAgyUsageCacheForTests } from "../../src/adapters/agy-acp/usage";
import { signInAgy } from "../../src/cli/account-agy";
import { ownerScope, selfHolderIdentity, UNPROVABLE_OWNER_SCOPE } from "../../src/lib/process-holder.mjs";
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
const ticketFile = (name: string) => join(root, ".relogin-" + name);
const leftovers = () => readdirSync(root).filter(name => name.startsWith(".login-") || name.startsWith(".relogin-"));

const DEAD = "00000000-0000-4000-8000-000000000000";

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
    const afterFailure = authority("default");
    expect(afterFailure).toBeDefined();
    expect(afterFailure).not.toBe(before);
    const homes: unknown[] = [];
    await reloginProfile("default", async home => { homes.push(home); }, { config, root });
    expect(homes).toEqual([undefined]);
    const once = authority("default");
    expect(once).not.toBe(afterFailure);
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
    expect(await reserveRelogin("work", config, root)).toBeUndefined();
    await reloginProfile("personal", async home => signIn(home!, "other"), { config, root });
    finish();
    await first;
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), readFileSync(tokenFile(join(root, "personal")), "utf8")]).toEqual(["first", "other"]);
  });

  test("a reservation admits only the Terminal it was made for, and expires", async () => {
    const id = (await reserveRelogin("work", config, root))!;
    expect(activeRelogin("work", root)).toBe(id);
    expect(activeRelogin("work", root, Date.now() + 61_000)).toBeUndefined();
    await expect(reloginProfile("work", async () => {}, { config, root })).rejects.toThrow("already open");
    await expect(reloginProfile("work", async () => {}, { config, root, reserved: "another" })).rejects.toThrow("cancelled or replaced");
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root, reserved: id });
    expect(activeRelogin("work", root)).toBeUndefined();
    // A cancelled reservation cannot be used by a Terminal that opens late.
    const late = (await reserveRelogin("work", config, root))!;
    await cancelRelogin("work", config, root);
    await expect(reloginProfile("work", async home => signIn(home!, "late"), { config, root, reserved: late })).rejects.toThrow("cancelled or replaced");
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("new");
  });

  test("a sign-in whose process is gone does not hold the label", async () => {
    const gone = Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString().trim();
    writeFileSync(ticketFile("work"), JSON.stringify({ id: DEAD, holder: { pid: Number(gone), ownerScope: ownerScope() } }), { mode: 0o600 });
    expect(activeRelogin("work", root)).toBeUndefined();
    // The number belongs to another process now.
    writeFileSync(ticketFile("work"), JSON.stringify({ id: DEAD, holder: { pid: process.pid, ...selfHolderIdentity(), startTime: process.platform === "darwin" ? "darwin:1:1" : "linux:00000000-0000-0000-0000-000000000000:1" } }), { mode: 0o600 });
    expect(activeRelogin("work", root)).toBeUndefined();
    // A renamed host cannot be inspected, so its sign-in holds the label for an hour only.
    writeFileSync(ticketFile("work"), JSON.stringify({ id: DEAD, startedAt: Date.now(), holder: { pid: Number(gone), ownerScope: { host: "other" } } }), { mode: 0o600 });
    expect([activeRelogin("work", root), activeRelogin("work", root, Date.now() + 61 * 60_000)]).toEqual([DEAD, undefined]);
    writeFileSync(ticketFile("work"), JSON.stringify({ id: DEAD, startedAt: Date.now(), holder: { pid: process.pid, ownerScope: { host: "other" } } }), { mode: 0o600 });
    expect([activeRelogin("work", root), activeRelogin("work", root, Date.now() + 61 * 60_000)]).toEqual([DEAD, undefined]);
    rmSync(ticketFile("work"));
    expect(await reserveRelogin("work", config, root)).toBeString();
    writeFileSync(ticketFile("work"), "not json");
    expect(activeRelogin("work", root)).toBeUndefined();
  });

  test("cancelling aborts the open sign-in and discards what it produced", async () => {
    const before = authority("work");
    const run = reloginProfile("work", async (home, signal) => {
      await cancelRelogin("work", config, root);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      mkdirSync(home!, { recursive: true, mode: 0o700 });
      signIn(home!, "late");
    }, { config, root, cancelPollMs: 5 });
    await expect(run).rejects.toThrow("cancelled");
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), authority("work"), leftovers()]).toEqual(["old", before, []]);
  });

  test("a cancel that breaks the sign-in before it is noticed is still reported as a cancel", async () => {
    await expect(reloginProfile("work", async home => {
      await cancelRelogin("work", config, root);
      readdirSync(home!);
    }, { config, root, cancelPollMs: 60_000 })).rejects.toThrow("The sign-in was cancelled.");
  });

  test("deleting the account while its sign-in is open does not bring it back", async () => {
    await expect(reloginProfile("work", async home => {
      signIn(home!, "new");
      removeProfile("work", config, root);
    }, { config, root })).rejects.toThrow();
    expect([profileNames(root), existsSync(join(root, "work")), leftovers()]).toEqual([["personal"], false, []]);
  });

  test("an account deleted and added again during a sign-in keeps its new login", async () => {
    await expect(reloginProfile("work", async home => {
      signIn(home!, "stale");
      removeProfile("work", config, root);
      account("work");
    }, { config, root, cancelPollMs: 60_000 })).rejects.toThrow();
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("old");
  });

  test("the credential of a killed sign-in is removed by whoever looks next", async () => {
    const gone = Number(Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString());
    const killed = () => {
      writeFileSync(ticketFile("work"), JSON.stringify({ id: DEAD, holder: { pid: gone, ownerScope: ownerScope() } }), { mode: 0o600 });
      signIn(join(root, ".login-" + DEAD), "abandoned");
    };
    killed();
    clearDeadRelogin("work", config, root);
    expect(leftovers()).toEqual([]);
    killed();
    await reloginProfile("work", async home => signIn(home!, "new"), { config, root });
    expect(leftovers()).toEqual([]);
    killed();
    removeProfile("work", config, root);
    expect(leftovers()).toEqual([]);
    // Only an id this code made names a directory to remove.
    writeFileSync(ticketFile("personal"), JSON.stringify({ id: "x/../personal", holder: { pid: gone, ownerScope: ownerScope() } }), { mode: 0o600 });
    await cancelRelogin("personal", config, root);
    expect(registeredProfileNames(root)).toEqual(["personal"]);
  });

  test("a running sign-in is not cleared, and a short config lock does not lose a finished one", async () => {
    await reloginProfile("work", async home => {
      clearDeadRelogin("work", config, root);
      expect(leftovers()).toHaveLength(2);
      signIn(home!, "new");
      const lock = new Database(join(config, "config-mutation.sqlite"));
      lock.exec("BEGIN IMMEDIATE");
      setTimeout(() => { lock.exec("ROLLBACK"); lock.close(); }, 150);
    }, { config, root });
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("new");
  });

  test("a new identity that cannot be written leaves the old login in place", async () => {
    const before = authority("work");
    await expect(reloginProfile("work", async home => {
      signIn(home!, "new");
      chmodSync(join(root, "work"), 0o500);
    }, { config, root })).rejects.toThrow();
    chmodSync(join(root, "work"), 0o700);
    expect([readFileSync(tokenFile(join(root, "work")), "utf8"), authority("work")]).toEqual(["old", before]);
  });

  test("the default writer cannot touch storage when registration fails", async () => {
    const binary = join(dir, "agy"), marker = join(dir, "executed");
    writeFileSync(binary, '#!/bin/sh\n: > "$MARKER"\n', { mode: 0o700 });
    const login = signInAgy({ binary, env: { MARKER: marker } }, undefined, new AbortController().signal, async () => {
      await Bun.sleep(150);
      throw new Error("registration failed");
    });
    await expect(login).rejects.toThrow("registration failed");
    expect(existsSync(marker)).toBe(false);
  });

  test("a wrapper killed before registration releases the ticket without launching the default CLI", async () => {
    const binary = join(dir, "agy"), marker = join(dir, "executed"), waiting = join(dir, "waiting");
    writeFileSync(binary, '#!/bin/sh\n: > "$MARKER"\n', { mode: 0o700 });
    const wrapper = Bun.spawnSync([process.execPath, "-e", `
      import { writeFileSync } from "node:fs";
      import { signInAgy } from "./src/cli/account-agy";
      import { reloginProfile } from "./src/adapters/agy-acp/relogin";
      const { BINARY, MARKER, WAITING, CONFIG, ROOT } = process.env;
      await reloginProfile("default", (dir, signal) =>
        signInAgy({ binary: BINARY, env: { MARKER } }, dir, signal, async pid => {
          writeFileSync(WAITING, String(pid));
          process.kill(process.pid, "SIGKILL");
        }), { config: CONFIG, root: ROOT });
    `], {
      cwd: repoPath(), timeout: 10_000, stdout: "ignore", stderr: "ignore",
      env: { ...process.env, BINARY: binary, MARKER: marker, WAITING: waiting, CONFIG: config, ROOT: root },
    });
    expect(wrapper.signalCode).toBe("SIGKILL");
    expect(readTicket("default", root)?.writer).toBe("starting");
    const pid = Number(readFileSync(waiting, "utf8"));
    expect(pid).toBeGreaterThan(1);
    const deadline = Date.now() + 5_000;
    for (;;) {
      try { process.kill(pid, 0); }
      catch (error) { expect((error as NodeJS.ErrnoException).code).toBe("ESRCH"); break; }
      if (Date.now() >= deadline) throw new Error("Unregistered child did not exit");
      await Bun.sleep(20);
    }
    expect(existsSync(marker)).toBe(false);
    expect(authority("default")).toBeUndefined();
    await reloginProfile("default", async () => {}, { config, root });
    expect(authority("default")).toBeDefined();
  }, 20_000);

  test("a starting ticket protects a live wrapper and recovers after death or an unknown holder timeout", async () => {
    const now = Date.now(), later = now + 61 * 60_000;
    const save = (holder: object) => writeFileSync(ticketFile("default"), JSON.stringify({
      id: DEAD, startedAt: now, holder, writer: "starting",
    }), { mode: 0o600 });
    save({ pid: process.pid, ...selfHolderIdentity() });
    await cancelRelogin("default", config, root);
    expect(activeRelogin("default", root, later)).toBe(DEAD);
    expect(await reserveRelogin("default", config, root)).toBeUndefined();
    save({ pid: process.pid, ownerScope: { host: "other" } });
    expect(activeRelogin("default", root, now)).toBe(DEAD);
    expect(activeRelogin("default", root, later)).toBeUndefined();
    const gone = Number(Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString());
    save({ pid: gone, ownerScope: ownerScope() });
    expect(activeRelogin("default", root)).toBeUndefined();
    await cancelRelogin("default", config, root);
    expect(readTicket("default", root)).toBeUndefined();
    save({ pid: gone, ownerScope: ownerScope() });
    expect(await reserveRelogin("default", config, root)).toBeString();
  });

  test("an unverifiable registered default writer expires after one hour without reviving the pending login", async () => {
    const hour = 60 * 60_000;
    const startedAt = Date.now() - hour;
    const gone = Number(Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString());
    const unknown = { pid: gone, ownerScope: UNPROVABLE_OWNER_SCOPE };
    writeFileSync(pendingLoginMarker("default", root), "", { mode: 0o600 });
    writeFileSync(ticketFile("default"), JSON.stringify({
      id: DEAD, startedAt, holder: unknown, writer: unknown, cancelled: true,
    }), { mode: 0o600 });
    expect(activeRelogin("default", root, startedAt + hour - 1)).toBe(DEAD);
    expect(activeRelogin("default", root, startedAt + hour)).toBeUndefined();
    const reserved = await reserveRelogin("default", config, root);
    expect(reserved).toBeString();
    expect(authority("default")).toBeUndefined();
    await reloginProfile("default", async () => {}, { config, root, reserved });
    expect(authority("default")).toBeDefined();
  });

  test("a verified live wrapper or registered default writer still protects the label past one hour", async () => {
    const startedAt = Date.now() - 61 * 60_000;
    const live = { pid: process.pid, ...selfHolderIdentity() };
    const unknown = { pid: process.pid, ownerScope: UNPROVABLE_OWNER_SCOPE };
    const gone = { pid: Number(Bun.spawnSync(["/bin/sh", "-c", "echo $$"]).stdout.toString()), ownerScope: ownerScope() };
    const save = (holder: object, writer: object) => writeFileSync(ticketFile("default"), JSON.stringify({
      id: DEAD, startedAt, holder, writer,
    }), { mode: 0o600 });
    for (const [holder, writer] of [[gone, live], [live, unknown]] as const) {
      save(holder, writer);
      await cancelRelogin("default", config, root);
      expect(activeRelogin("default", root)).toBe(DEAD);
      expect(await reserveRelogin("default", config, root)).toBeUndefined();
    }
    save(gone, unknown);
    await cancelRelogin("default", config, root);
    expect(readTicket("default", root)).toBeUndefined();
  });

  test("a cancelled default writer holds the label until its CLI exits", async () => {
    const before = authority("default");
    const observed: unknown[] = [];
    const run = reloginProfile("default", async (_, signal) => {
      await cancelRelogin("default", config, root);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      // Simulate a CLI still finishing a live write during its termination grace.
      observed.push(await reserveRelogin("default", config, root));
      observed.push(await reloginProfile("default", async () => {}, { config, root }).then(() => "started", error => error.name));
      observed.push(authority("default"));
    }, { config, root, cancelPollMs: 5 });
    await expect(run).rejects.toThrow("cancelled");
    expect(observed).toEqual([undefined, "ReloginOpenError", undefined]);
    expect(activeRelogin("default", root)).toBeUndefined();
    const invalidated = authority("default");
    expect(invalidated).toBeDefined();
    expect(invalidated).not.toBe(before);
    await reloginProfile("default", async () => {}, { config, root });
    expect(authority("default")).not.toBe(invalidated);
  });

  test("a default CLI failure after changing live storage cannot revive the prior cooldown", async () => {
    const context: AgyPoolContext = { provider: { quotaPolling: false }, configDir: config, profiles: root };
    const before = authority("default");
    noteAgyQuotaRefusal(context, "default", "gemini-4-argon");
    expect(agyPoolStatus(context).cooldowns.default).toBeNumber();
    await expect(reloginProfile("default", async () => {
      // The CLI reports failure and provides no guarantee it left its storage unchanged.
      throw new Error("interrupted");
    }, { config, root })).rejects.toThrow("interrupted");
    expect(authority("default")).not.toBe(before);
    expect(agyPoolStatus(context).cooldowns.default).toBeUndefined();
  });

  test("default sign-in suspends the old authority before the CLI can change live storage", async () => {
    const before = authority("default");
    expect(before).toBeDefined();
    await reloginProfile("default", async () => {
      expect(authority("default")).toBeUndefined();
    }, { config, root });
    expect(authority("default")).toBeDefined();
    expect(authority("default")).not.toBe(before);
  });

  test("a failed marker rename after credential replacement cannot keep old account state", async () => {
    const context: AgyPoolContext = { provider: { quotaPolling: false }, configDir: config, profiles: root };
    const marker = loginMarkerFile("work", root);
    // A directory at the final path allows staging, but refuses the publication rename.
    mkdirSync(marker);
    const before = authority("work");
    expect(before).toBeDefined();
    noteAgyQuotaRefusal(context, "work", "gemini-4-argon");
    expect(agyPoolStatus(context).cooldowns.work).toBeNumber();
    await expect(reloginProfile("work", async home => signIn(home!, "new"), { config, root })).rejects.toThrow();
    expect(readFileSync(tokenFile(join(root, "work")), "utf8")).toBe("new");
    expect(authority("work")).toBeUndefined();
    expect(agyAccountAuthority("work", config, root, "prompt")).toBeUndefined();
    expect(agyPoolStatus(context).cooldowns.work).toBeUndefined();
    rmSync(marker, { recursive: true });
    await reloginProfile("work", async home => signIn(home!, "next"), { config, root });
    expect(authority("work")).toBeDefined();
    expect(authority("work")).not.toBe(before);
    expect(agyPoolStatus(context).cooldowns.work).toBeUndefined();
  });

  test("only the default login and existing labels are accepted", async () => {
    for (const name of ["", ".", "..", "../work", "work/../personal", "a\\b", "Work", "missing", ".login-x"]) {
      await expect(reserveRelogin(name, config, root)).rejects.toThrow("Unknown Antigravity account");
      await expect(reloginProfile(name, async () => {}, { config, root })).rejects.toThrow("Unknown Antigravity account");
    }
    chmodSync(root, 0o755);
    await expect(reserveRelogin("work", config, root)).rejects.toThrow("must be private");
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

  test("a late answer from the old login does not end a cooldown of the new one", async () => {
    selectProfile("work", config, root);
    const context: AgyPoolContext = { provider: { quotaPolling: false }, configDir: config, profiles: root };
    const adapter = createAgyAcpAdapter({ ...provider, quotaPolling: false }, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-relogin", tmp: "/tmp/ocx-agy-relogin/.tmp", remove: async () => {} }),
      reap: async () => {},
      pool: { profiles: root, configDir: config },
      spawn: () => {
        const child = new FakeChild();
        script((frame, api) => {
          if (frame.method !== "session/prompt") return;
          void reloginProfile("work", async home => signIn(home!, "new"), { config, root }).then(() => {
            noteAgyQuotaRefusal(context, "work", parsed().modelId);
            api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
            api.reply(frame.id, { stopReason: "end_turn" });
          });
          return true;
        })(child, []);
        return child as unknown as AgyAcpChild;
      },
    });
    await runWithRequestPeer({ local: true }, () => adapter.runTurn!(parsed(), { headers: new Headers(), translatorBudget: undefined as never }, () => {}));
    expect(agyPoolStatus(context).cooldowns).toEqual({ work: expect.any(Number) });
  });

  test.each([
    ["sign-in", (id: unknown): Frame[] => [{ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }]],
    ["quota", (id: unknown): Frame[] => [
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits.\n" } } } },
      { jsonrpc: "2.0", id, result: { stopReason: "end_turn" } },
    ]],
  ])("a late %s refusal of the old login says nothing about the new one", async (_kind, refuse) => {
    selectProfile("work", config, root);
    let refused = false;
    const adapter = createAgyAcpAdapter({ ...provider, quotaPolling: false }, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-relogin", tmp: "/tmp/ocx-agy-relogin/.tmp", remove: async () => {} }),
      reap: async () => {},
      pool: { profiles: root, configDir: config },
      spawn: () => {
        const child = new FakeChild();
        script((frame, api) => {
          if (frame.method !== "session/prompt" || refused) return;
          refused = true;
          void reloginProfile("work", async home => signIn(home!, "new"), { config, root }).then(() => api.batch(refuse(frame.id)));
          return true;
        })(child, []);
        return child as unknown as AgyAcpChild;
      },
    });
    const request = parsed();
    await runWithRequestPeer({ local: true }, () => adapter.runTurn!(request, { headers: new Headers(), translatorBudget: undefined as never }, () => {}));
    expect(refused).toBe(true);
    const context: AgyPoolContext = { provider: { quotaPolling: false }, configDir: config, profiles: root };
    expect(agyPoolStatus(context).cooldowns).toEqual({});
    expect(chooseAgyAccount(context, { model: request.modelId, tried: ["default", "personal"] })).toEqual({ ok: true, id: "work" });
  });

  test("a default CLI still writing after its wrapper dies keeps the login fenced", async () => {
    const home = join(dir, "orphan-home"), agy = join(dir, "agy");
    const accounts = join(home, ".gemini", "opencodex-acp-profiles");
    const ready = join(home, "ready"), release = join(home, "release");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(agy, [
      "#!/bin/sh", "trap '' HUP TERM", 'echo $$ > "$HOME/ready"', "n=0",
      'while [ ! -e "$HOME/release" ] && [ "$n" -lt 300 ]; do sleep 0.05; n=$((n+1)); done', "",
    ].join("\n"), { mode: 0o700 });
    const wrapper = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "account", "agy", "login", "default"], {
      env: { ...process.env, HOME: home, OPENCODEX_HOME: config, OPENCODEX_AGY_BIN: agy },
      terminal: { cols: 120, rows: 30, data() {} },
    });
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!done() && Date.now() < deadline) await Bun.sleep(20);
      expect(done()).toBe(true);
    };
    let writer = 0;
    const exited = () => {
      try { process.kill(writer, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    };
    try {
      await until(() => existsSync(ready) && Number(readFileSync(ready, "utf8")) > 1);
      writer = Number(readFileSync(ready, "utf8"));
      await until(() => {
        const recorded = readTicket("default", accounts)?.writer;
        return typeof recorded === "object" && recorded.pid === writer;
      });
      await cancelRelogin("default", config, accounts);
      wrapper.kill("SIGKILL");
      await wrapper.exited;
      expect(exited()).toBe(false);
      clearDeadRelogin("default", config, accounts);
      expect(await reserveRelogin("default", config, accounts)).toBeUndefined();
      expect(agyAccountAuthority("default", config, accounts)).toBeUndefined();
    } finally {
      writeFileSync(release, "");
      if (wrapper.exitCode === null && !wrapper.signalCode) wrapper.kill("SIGKILL");
      await wrapper.exited;
      if (writer > 1) await until(exited);
      wrapper.terminal?.close();
    }
    await reloginProfile("default", async () => {}, { config, root: accounts });
    expect(agyAccountAuthority("default", config, accounts)).toBeDefined();
  }, 30_000);

  test("ocx account agy login signs in through the official CLI in a terminal", async () => {
    const home = join(dir, "user"), agy = join(dir, "agy"), log = join(dir, "agy.log"), version = join(dir, "version"), stubborn = join(dir, "stubborn");
    writeFileSync(version, "1.6.4\n");
    const accounts = join(home, ".gemini", "opencodex-acp-profiles");
    mkdirSync(accounts, { recursive: true, mode: 0o700 });
    signIn(join(accounts, "work"), "old");
    chmodSync(join(accounts, "work"), 0o700);
    writeFileSync(agy, [
      "#!/bin/sh", 'if [ "$1" = "--version" ]; then cat "' + version + '"; exit 0; fi',
      'echo "$* force=$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" >> "' + log + '"',
      '[ -f "' + stubborn + '" ] && trap "" TERM', 'echo "code:"', "read answer", 'if [ "$answer" != ok ]; then exit 1; fi',
      'if [ "$3" = "--gemini-dir" ]; then umask 077; mkdir -p "$4/antigravity-cli"; echo new > "$4/antigravity-cli/antigravity-oauth-token"; fi', "",
    ].join("\n"), { mode: 0o755 });
    const login = async (name: string, reply: (send: (text: string) => void, signal: (name: "SIGHUP") => void) => void, ticket?: string, files = false) => {
      let output = "", asked = false;
      const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "account", "agy", "login", name], {
        env: { ...process.env, HOME: home, OPENCODEX_HOME: config, OPENCODEX_AGY_BIN: agy, ...(files ? { OPENCODEX_AGY_DEFAULT_FILE_STORAGE: "1" } : {}), ...(ticket ? { [RELOGIN_TICKET_ENV]: ticket } : {}) },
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
    let revision = loginRevision("work", accounts);
    expect((await login("work", send => send("\n"))).code).not.toBe(0);
    // Closing the Terminal window.
    expect((await login("work", (_send, signal) => signal("SIGHUP"))).code).not.toBe(0);
    // Closing it right after the sign-in, while the last step still waits for the config lock.
    expect((await login("work", (send, signal) => {
      const lock = new Database(join(config, "config-mutation.sqlite"));
      lock.exec("BEGIN IMMEDIATE");
      send("ok\n");
      setTimeout(() => signal("SIGHUP"), 700);
      setTimeout(() => { lock.exec("ROLLBACK"); lock.close(); }, 1_200);
    })).code).toBe(0);
    revision = loginRevision("work", accounts);
    // A CLI that ignores the request to stop.
    writeFileSync(stubborn, "");
    expect((await login("work", (_send, signal) => signal("SIGHUP"))).code).not.toBe(0);
    rmSync(stubborn);
    // The dashboard cancels by dropping the ticket, which stops the CLI that is still asking.
    const ticket = (await reserveRelogin("work", config, accounts))!;
    expect(await login("work", () => { void cancelRelogin("work", config, accounts); }, ticket)).toMatchObject({ output: expect.stringContaining("The sign-in was cancelled.") });
    expect(loginRevision("work", accounts)).toBe(revision);
    expect((await login("default", send => send("ok\n"))).code).toBe(0);
    expect(loginRevision("default", accounts)).toBeString();
    expect((await login("default", send => send("ok\n"), undefined, true)).code).toBe(0);
    // Only named accounts need agy 1.5.18.
    writeFileSync(version, "1.5.10\n");
    expect((await login("default", send => send("ok\n"))).code).toBe(0);
    const refused = (await reserveRelogin("work", config, accounts))!;
    expect(await login("work", send => send("ok\n"), refused)).toMatchObject({ output: expect.stringContaining("require agy 1.5.18") });
    expect(activeRelogin("work", accounts)).toBeUndefined();
    expect(await login("../work", send => send("ok\n"))).toMatchObject({ code: 2, output: expect.stringContaining("Use a lowercase account label") });
    expect(await login("gone", send => send("ok\n"))).toMatchObject({ code: 4, output: expect.stringContaining("Unknown Antigravity account") });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls[0]).toMatch(/^acp --login --gemini-dir \S*\.login-\S+ --app-data-dir antigravity-cli force=true$/);
    expect(calls.at(-2)).toBe("acp --login force=true");
    expect(calls.at(-1)).toBe("acp --login force=");
    expect(readdirSync(accounts).sort()).toEqual([".default-login", "work"]);
  }, 60_000);
});

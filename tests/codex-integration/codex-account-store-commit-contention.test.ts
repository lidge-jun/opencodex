import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { acquireHomeLease } from "../../src/runtime/home-lease";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { registerDecisionQuotaSink, type DecisionQuotaSink } from "../../src/lib/decision-quota-sink";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { loadConfig, saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { reconcileCodexPlansFromTokens, resetJwtPlanNotesForTests } from "../../src/codex/plan-from-token";
import { resetRefreshGrantStateForTests } from "../../src/codex/refresh-grant-state";
import {
  CodexCredentialGenerationConflictError,
  CodexCredentialRefreshBusyError,
  CodexCredentialRefreshLockTimeoutError,
  forceRefreshCodexPoolToken,
  getValidCodexToken,
  isForcedCodexRefreshRunning,
  readCodexAccountRecord,
  registerCodexRefreshGenerationHandoff,
  saveCodexAccountCredential,
  type ForcedRefreshOutcome,
} from "../../src/codex/account-store";
import {
  claimQuotaRecovery,
  quotaRecoveryRecordForTests,
  reconcileQuotaRecovery,
  resetQuotaRecoveryForTests,
  settleQuotaRecovery,
  sweepExpiredQuotaRecovery,
} from "../../src/codex/quota-401-recovery";
import { QUOTA_RECOVERY_LEASE_MS } from "../../src/codex/quota-recovery-timing";
import { CREDENTIAL_SAVE_WAIT_MS, CREDENTIAL_SEND_TIMEOUT_MS, credentialWaits, setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { listCredentialRecords } from "../../src/oauth/credential-protocol/wal";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";

/**
 * A refresh spends a single-use refresh token before it can store the successor. If another
 * process holds the config mutation lock at that moment, the successor waits in its recovery record:
 * giving up on the first busy answer would leave the store holding a token upstream already retired.
 */

let home = "";
let releases: (() => void)[] = [];
const previousHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const HOUR = 3_600_000;

/** Hold a SQLite lock file on an independent connection, as another process would. */
function hold(file: string, begin: string): () => void {
  const db = new Database(join(home, file), { create: true });
  db.exec(`PRAGMA busy_timeout = 0; ${begin}`);
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    db.exec("ROLLBACK");
    db.close();
  };
  releases.push(release);
  return release;
}
const holdConfigLock = () => hold("config-mutation.sqlite", "BEGIN IMMEDIATE");

type Shape = { access?: string; grant?: string; workspace?: string; expiresAt?: number };
function credential(id: string, shape: Shape = {}) {
  return {
    accessToken: shape.access ?? `${id}-access-1`,
    refreshToken: shape.grant ?? `${id}-grant-1`,
    expiresAt: shape.expiresAt ?? 0,
    chatgptAccountId: shape.workspace ?? `${id}-workspace`,
  };
}

function storedRefreshToken(id: string): string | undefined {
  const raw = JSON.parse(readFileSync(join(home, "codex-accounts.json"), "utf8"));
  return raw[id]?.credential?.refreshToken;
}

/** A token endpoint that honours each refresh token once, as upstream does. */
function singleUseTokenEndpoint(onExchange: (call: number) => unknown = () => {}, accessToken?: string) {
  const spent = new Set<string>();
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { refresh_token: grant } = JSON.parse(String(init?.body)) as { refresh_token: string };
    sent.push(grant);
    if (spent.has(grant)) return Response.json({ error: { code: "refresh_token_reused" } }, { status: 401 });
    spent.add(grant);
    await onExchange(sent.length);
    const id = grant.replace(/-grant-\d+$/, "");
    const next = Number(/\d+$/.exec(grant)![0]) + 1;
    return Response.json({
      access_token: accessToken ?? `${id}-access-${next}`,
      refresh_token: `${id}-grant-${next}`,
      expires_in: 3600,
    });
  }) as typeof fetch;
  return sent;
}

/** Let a save that cannot finish become a background save after milliseconds. */
function shortenWaits(callerWaitMs = credentialWaits().callerWaitMs): void {
  setCredentialWaitsForTests({ callerWaitMs, saveWaitMs: 60 });
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + watchdogMs(5_000);
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition was not reached");
    await Bun.sleep(2);
  }
}

const failure = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);

beforeEach(() => {
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  home = mkdtempSync(join(tmpdir(), "ocx-codex-commit-contention-"));
  process.env.OPENCODEX_HOME = home;
  bindStoredCodexPoolRoutingForTests();
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  globalThis.fetch = originalFetch;
  setSystemTime();
  setCredentialWaitsForTests(null);
  resetRefreshGrantStateForTests();
  resetOptionalShutdownHooksForTests();
  resetQuotaRecoveryForTests();
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (home) await removeTreeAfterBackgroundWork(home);
  home = "";
});

describe("rotated Codex credential under config lock contention", () => {
  test("a refused post-exchange fence keeps the successor and never resends the spent grant", async () => {
    const lease = acquireHomeLease({ role: "server" });
    const exec = Database.prototype.exec;
    let unavailable = false;
    const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (unavailable && sql.endsWith("; BEGIN")) throw Object.assign(new Error("open failed"), { code: "SQLITE_CANTOPEN" });
      return exec.call(this, sql, ...args);
    });
    try {
      saveCodexAccountCredential("fenced", credential("fenced"));
      const sent = singleUseTokenEndpoint(() => { unavailable = true; });
      shortenWaits();
      // The successor is in its recovery record, so callers can use it while the store refuses the write.
      const renewed = { accessToken: "fenced-access-2", generation: 2 };
      expect(await getValidCodexToken("fenced")).toMatchObject(renewed);
      expect(storedRefreshToken("fenced")).toBe("fenced-grant-1");
      expect(await getValidCodexToken("fenced", { signal: AbortSignal.timeout(500) })).toMatchObject(renewed);
      unavailable = false;
      await waitUntil(() => storedRefreshToken("fenced") === "fenced-grant-2");
      const result = await getValidCodexToken("fenced", { signal: AbortSignal.timeout(2_000) });
      expect(result).toMatchObject({ accessToken: "fenced-access-2", generation: 2 });
      expect(storedRefreshToken("fenced")).toBe("fenced-grant-2");
      expect(sent).toEqual(["fenced-grant-1"]);
    } finally {
      fault.mockRestore();
      lease.release();
    }
  });

  for (const takeover of [false, true]) {
    test(`a forced refresh whose save is refused keeps its successor for repair or takeover (takeover=${takeover})`, async () => {
      const lease = acquireHomeLease({ role: "server" });
      const path = join(home, "config-mutation.sqlite");
      const outcomes: ForcedRefreshOutcome[] = [];
      try {
        saveCodexAccountCredential("guarded", credential("guarded", { expiresAt: Date.now() + HOUR }));
        const sent = singleUseTokenEndpoint(() => {
          renameSync(path, path + ".saved");
          mkdirSync(path);
        });
        shortenWaits();
        const refreshed = await forceRefreshCodexPoolToken("guarded", {
          rejectedGeneration: 1,
          rejectedAccessToken: "guarded-access-1",
          onSettled: outcome => { outcomes.push(outcome); },
        });
        expect(refreshed).toMatchObject({ accessToken: "guarded-access-2", rotated: true });
        expect(outcomes).toMatchObject([{ kind: "resolved", generation: 2, rotated: true }]);
        expect(storedRefreshToken("guarded")).toBe("guarded-grant-1");
        rmSync(path, { recursive: true });
        renameSync(path + ".saved", path);
        if (takeover) {
          const db = new Database(path);
          try { db.exec("UPDATE home_writer_epoch SET value = value + 1"); } finally { db.close(); }
        }
        // The new owner of the home finishes the save from the record. This process no longer writes there.
        if (takeover) await Bun.sleep(300);
        else await waitUntil(() => storedRefreshToken("guarded") === "guarded-grant-2" && listCredentialRecords().length === 0);
        expect(listCredentialRecords()).toMatchObject(takeover ? [{ record: { state: "rotated", next: { refresh: "guarded-grant-2" } } }] : []);
        expect(storedRefreshToken("guarded")).toBe(takeover ? "guarded-grant-1" : "guarded-grant-2");
        expect(sent).toEqual(["guarded-grant-1"]);
      } finally { lease.release(); }
    });
  }

  test("Codex rechecks the writer fence between grant lock admission and exchange", async () => {
    const lease = acquireHomeLease({ role: "server" });
    const exec = Database.prototype.exec;
    const sent = singleUseTokenEndpoint();
    saveCodexAccountCredential("preflight", credential("preflight"));
    let refused = false;
    const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (!refused && sql.endsWith("; BEGIN") && readdirSync(home).some(name => name.startsWith("codex-refresh-") && name.endsWith(".lock"))) {
        refused = true;
        throw Object.assign(new Error("open failed"), { code: "SQLITE_CANTOPEN" });
      }
      return exec.call(this, sql, ...args);
    });
    try {
      const error = await failure(getValidCodexToken("preflight"));
      expect(refused).toBe(true);
      expect(sent).toEqual([]);
      expect(error).toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
      expect(storedRefreshToken("preflight")).toBe("preflight-grant-1");
    } finally { fault.mockRestore(); lease.release(); }
  });

  test("refresh admission still waits for actual writer-fence contention", async () => {
    const lease = acquireHomeLease({ role: "server" });
    saveCodexAccountCredential("busy-fence", credential("busy-fence"));
    const sent = singleUseTokenEndpoint();
    const exec = Database.prototype.exec;
    let busy = true;
    const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (busy && sql.endsWith("; BEGIN")) {
        busy = false;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return exec.call(this, sql, ...args);
    });
    try {
      expect(await getValidCodexToken("busy-fence")).toMatchObject({ generation: 2 });
      expect(busy).toBe(false);
      expect(sent).toEqual(["busy-fence-grant-1"]);
    } finally {
      fault.mockRestore();
      lease.release();
    }
  });

  for (const code of ["HOME_LEASE_UNAVAILABLE", "HOME_LEASE_STALE_EPOCH"]) {
    test(`refresh admission surfaces ${code} without waiting for contention`, async () => {
      const lease = acquireHomeLease({ role: "server" });
      const path = join(home, "config-mutation.sqlite");
      try {
        saveCodexAccountCredential("admission", credential("admission"));
        const sent = singleUseTokenEndpoint();
        if (code === "HOME_LEASE_UNAVAILABLE") {
          rmSync(path);
          mkdirSync(path);
        } else {
          const db = new Database(path);
          try { db.exec("UPDATE home_writer_epoch SET value = value + 1"); } finally { db.close(); }
        }
        const error = await failure(getValidCodexToken("admission", { signal: AbortSignal.timeout(500) }));
        expect(error).toMatchObject({ code });
        expect(sent).toEqual([]);
        expect(storedRefreshToken("admission")).toBe("admission-grant-1");
      } finally { lease.release(); }
    });
  }

  test("a rotated refresh token is stored once the busy lock is released", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    const sent = singleUseTokenEndpoint(() => { setTimeout(holdConfigLock(), 150); });
    const outcome = await getValidCodexToken("solo").then(
      token => token.accessToken,
      (error: Error) => error.name,
    );
    expect({ outcome, stored: storedRefreshToken("solo"), sent }).toEqual({
      outcome: "solo-access-2",
      stored: "solo-grant-2",
      sent: ["solo-grant-1"],
    });
    expect(readCodexAccountRecord("solo")).toMatchObject({ generation: 2 });
  });

  test("one caller waits longer than the send and the save together", () => {
    expect(credentialWaits().callerWaitMs).toBeGreaterThan(CREDENTIAL_SEND_TIMEOUT_MS + CREDENTIAL_SAVE_WAIT_MS);
  });

  test("a lock held by another process does not cost the rotated token", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    const ready = join(home, "holder-ready");
    const done = join(home, "holder-release");
    const source = `
      import { existsSync, writeFileSync } from "node:fs";
      import { withConfigMutationLockSync } from ${JSON.stringify(pathToFileURL(repoPath("src/config.ts")).href)};
      withConfigMutationLockSync(() => {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        while (!existsSync(${JSON.stringify(done)})) Bun.sleepSync(5);
      });`;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const sent = singleUseTokenEndpoint(async () => {
      child = Bun.spawn([process.execPath, "-e", source], {
        cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: home }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      await waitUntil(() => existsSync(ready));
      setTimeout(() => writeFileSync(done, "release"), 100);
    });
    try {
      expect((await getValidCodexToken("solo")).accessToken).toBe("solo-access-2");
      expect(storedRefreshToken("solo")).toBe("solo-grant-2");
      expect(sent).toEqual(["solo-grant-1"]);
    } finally {
      writeFileSync(done, "release");
      await child?.exited;
    }
  }, watchdogMs(15_000));

  test("accounts refreshing behind one held lock all keep their successors", async () => {
    saveCodexAccountCredential("one", credential("one"));
    saveCodexAccountCredential("two", credential("two"));
    let release: (() => void) | undefined;
    const sent = singleUseTokenEndpoint(async () => {
      // Both tokens are spent before the lock is taken, so both successors exist only in their records.
      await waitUntil(() => sent.length === 2);
      release ??= holdConfigLock();
    });
    const one = getValidCodexToken("one");
    const two = getValidCodexToken("two");
    await waitUntil(() => listCredentialRecords().filter(read => read.kind === "record" && read.record.state === "rotated").length === 2);
    expect(["one", "two"].map(storedRefreshToken)).toEqual(["one-grant-1", "two-grant-1"]);
    release!();
    // An unrelated writer gets in before either retry; each commit must reload the store after it.
    saveCodexAccountCredential("bystander", credential("bystander", { expiresAt: Date.now() + HOUR }));
    await Promise.all([one, two]);
    expect(["one", "two", "bystander"].map(storedRefreshToken)).toEqual(["one-grant-2", "two-grant-2", "bystander-grant-1"]);
    expect([...sent].sort()).toEqual(["one-grant-1", "two-grant-1"]);
  });

  test("a login that lands during the wait is not overwritten", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    let release = () => {};
    const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
    const refresh = failure(getValidCodexToken("solo"));
    await waitUntil(() => sent.length === 1);
    await Bun.sleep(40);
    release();
    saveCodexAccountCredential("solo", credential("solo", { grant: "login-grant-1", expiresAt: Date.now() + HOUR }));
    expect(await refresh).toBeInstanceOf(CodexCredentialGenerationConflictError);
    expect(storedRefreshToken("solo")).toBe("login-grant-1");
  });

  test("callers get the new token while its save waits, the spent token is never resent, and the save lands", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      // This process shows the account as it will be stored, so work tied to the new generation stays valid.
      expect(await getValidCodexToken("solo")).toMatchObject({ accessToken: "solo-access-2", generation: 2 });
      expect(storedRefreshToken("solo")).toBe("solo-grant-1");

      // Older than the eviction threshold: replacing this flight would leave the save unowned.
      setSystemTime(new Date(Date.now() + 10 * 60_000));
      expect((await getValidCodexToken("solo")).accessToken).toBe("solo-access-2");
      setSystemTime();
      expect(sent).toEqual(["solo-grant-1"]);

      release();
      await waitUntil(() => storedRefreshToken("solo") === "solo-grant-2");
      expect(await getValidCodexToken("solo")).toMatchObject({ accessToken: "solo-access-2", generation: 2 });
      expect(sent).toEqual(["solo-grant-1"]);

      const output = warn.mock.calls.flat().map(String);
      expect(output.filter(line => line.includes("waiting to be saved"))).toHaveLength(1);
      expect(output.join("\n")).not.toMatch(/solo-(grant|access)-/);
    } finally {
      warn.mockRestore();
    }
  });

  test("a login during a waiting save wins over the credential in memory", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      await getValidCodexToken("solo");
      release();
      saveCodexAccountCredential("solo", credential("solo", { access: "login-access", grant: "login-grant-1", expiresAt: Date.now() + HOUR }));
      expect((await getValidCodexToken("solo")).accessToken).toBe("login-access");
      await waitUntil(() => listCredentialRecords().length === 0);
      expect(storedRefreshToken("solo")).toBe("login-grant-1");
    } finally {
      warn.mockRestore();
    }
  });

  test("a caller that comes after minutes, right before the save counts as late, gets the result as well", async () => {
    setCredentialWaitsForTests({ saveWaitMs: 1_000 });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let clock: { mockRestore(): void } | undefined;
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      const first = getValidCodexToken("solo");
      await waitUntil(() => sent.length === 1);
      await Bun.sleep(100);
      const later = Date.now() + 121_000;
      clock = spyOn(Date, "now").mockReturnValue(later);
      const soon = () => Promise.race([getValidCodexToken("solo").then(result => result.accessToken, (error: unknown) => error), Bun.sleep(3_000).then(() => "blocked")]);
      const second = soon();
      expect([(await first).accessToken, await second, await soon(), sent.length]).toEqual(["solo-access-2", "solo-access-2", "solo-access-2", 1]);
      // An expired result helps nobody, and only the save can bring one that can be renewed.
      clock.mockRestore();
      clock = spyOn(Date, "now").mockReturnValue(later + 2 * HOUR);
      expect(await soon()).toBeInstanceOf(CodexCredentialRefreshLockTimeoutError);
      clock.mockRestore();
      release();
      await waitUntil(() => storedRefreshToken("solo") === "solo-grant-2");
    } finally { clock?.mockRestore(); warn.mockRestore(); }
  });

  test("a joined caller leaves no unhandled failure when the owner is replaced before the save", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", listen);
    try {
      saveCodexAccountCredential("owner", credential("owner", { grant: "solo-grant-1", workspace: "w" }));
      saveCodexAccountCredential("alias", credential("alias", { grant: "solo-grant-1", workspace: "w" }));
      let release = () => {};
      singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      expect((await getValidCodexToken("owner")).accessToken).toBe("solo-access-2");
      expect((await getValidCodexToken("alias")).accessToken).toBe("solo-access-2");
      const path = join(home, "codex-accounts.json"), file = JSON.parse(readFileSync(path, "utf8"));
      file.owner = { ...file.owner, generation: file.owner.generation + 1, credential: credential("owner", { grant: "login-grant-1", workspace: "w" }) };
      writeFileSync(path, JSON.stringify(file));
      release();
      await waitUntil(() => storedRefreshToken("alias") === "solo-grant-2");
      await Bun.sleep(50);
      expect([unhandled, storedRefreshToken("owner")]).toEqual([[], "login-grant-1"]);
    } finally { process.off("unhandledRejection", listen); warn.mockRestore(); }
  });

  test("a cancelled caller stops waiting while the commit lands", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    let release = () => {};
    const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
    const caller = new AbortController();
    const refresh = failure(getValidCodexToken("solo", { signal: caller.signal }));
    await waitUntil(() => sent.length === 1);
    caller.abort(new Error("client left"));
    expect(await refresh).toMatchObject({ message: "client left" });
    expect(storedRefreshToken("solo")).toBe("solo-grant-1");
    release();
    await waitUntil(() => storedRefreshToken("solo") === "solo-grant-2");
  });

  test("a conflict after every caller has left is handled and frees the grant", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const record = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", record);
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      const sent = singleUseTokenEndpoint(call => { if (call === 1) release = holdConfigLock(); });
      expect((await getValidCodexToken("solo")).accessToken).toBe("solo-access-2");
      release();
      saveCodexAccountCredential("solo", credential("solo", { grant: "login-grant-1" }));
      await waitUntil(() => listCredentialRecords().length === 0);
      await Bun.sleep(30);
      expect(unhandled).toEqual([]);
      expect((await getValidCodexToken("solo")).accessToken).toBe("login-access-2");
      expect(sent).toEqual(["solo-grant-1", "login-grant-1"]);
    } finally {
      process.off("unhandledRejection", record);
      warn.mockRestore();
    }
  });

  test("a busy publication fence is retried without blocking the event loop", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 5);
    singleUseTokenEndpoint(() => {
      ticks = 0;
      setTimeout(hold("local-credential-publication.sqlite", "BEGIN EXCLUSIVE"), 150);
    });
    try {
      expect((await getValidCodexToken("solo")).accessToken).toBe("solo-access-2");
      expect(storedRefreshToken("solo")).toBe("solo-grant-2");
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(ticker);
    }
  });

  test("a failed COMMIT after the credential was written is not reported as a failed refresh", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    singleUseTokenEndpoint(() => {
      // A fresh database makes this commit write a page, so a reader that never leaves blocks COMMIT.
      rmSync(join(home, "config-mutation.sqlite"));
      hold("config-mutation.sqlite", "CREATE TABLE reader (id INTEGER); BEGIN; SELECT * FROM reader");
    });
    expect(await getValidCodexToken("solo")).toMatchObject({ accessToken: "solo-access-2", generation: 2 });
    expect(storedRefreshToken("solo")).toBe("solo-grant-2");
  }, watchdogMs(15_000));
});

describe("accounts joined to a contended refresh", () => {
  const shared = { grant: "shared-grant-1", workspace: "shared-workspace" };

  /** The owner opens the flight; `alias` holds the same grant with a different old bearer. */
  function ownerAndAlias(aliasShape: Shape = {}): void {
    saveCodexAccountCredential("owner", credential("owner", shared));
    saveCodexAccountCredential("alias", credential("alias", { ...shared, ...aliasShape }));
  }

  test("a joined account is stored in the same commit even when its caller gave up first", async () => {
    ownerAndAlias();
    let release = () => {};
    const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
    const owner = getValidCodexToken("owner");
    const caller = new AbortController();
    const alias = failure(getValidCodexToken("alias", { signal: caller.signal }));
    await waitUntil(() => sent.length === 1);
    caller.abort(new Error("client left"));
    await alias;
    release();
    await owner;
    expect(["owner", "alias"].map(storedRefreshToken)).toEqual(["shared-grant-2", "shared-grant-2"]);
    expect((await getValidCodexToken("alias")).accessToken).toBe("shared-access-2");
    expect(sent).toEqual(["shared-grant-1"]);
  });

  test("two callers for one joined account share a single generation", async () => {
    ownerAndAlias();
    const sent = singleUseTokenEndpoint(() => { setTimeout(holdConfigLock(), 80); });
    const [, first, second] = await Promise.all(["owner", "alias", "alias"].map(id => getValidCodexToken(id)));
    expect(first).toEqual(second!);
    expect(first).toMatchObject({ accessToken: "shared-access-2", generation: 2 });
    expect(sent).toEqual(["shared-grant-1"]);
  });

  test("a joined account leaves the spent grant even when its rejected bearer comes back", async () => {
    ownerAndAlias({ access: "unchanged-access" });
    const sent = singleUseTokenEndpoint(() => { setTimeout(holdConfigLock(), 80); }, "unchanged-access");
    const owner = getValidCodexToken("owner");
    const alias = await forceRefreshCodexPoolToken("alias", { rejectedGeneration: 1, rejectedAccessToken: "unchanged-access" });
    await owner;
    expect(alias).toMatchObject({ rotated: false, generation: 2, provenance: "joined-lineage" });
    expect(storedRefreshToken("alias")).toBe("shared-grant-2");
    expect(sent).toEqual(["shared-grant-1"]);
  });

  test("a WHAM plan survives a refresh that rotated only the grant", async () => {
    const jwt = (plan: string) => ["{}", JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: plan } })]
      .map(part => Buffer.from(part).toString("base64url")).join(".") + ".sig";
    resetJwtPlanNotesForTests();
    saveConfig({
      port: 10199, providers: {}, defaultProvider: "openai",
      codexAccounts: ["owner", "alias"].map(id => ({
        id, email: `${id}@example.test`, plan: "pro", planSource: "wham" as const, planCredentialGeneration: 1, isMain: false,
      })),
    });
    // The alias already holds the bearer upstream returns; the owner really receives a new one.
    ownerAndAlias({ access: jwt("plus") });
    singleUseTokenEndpoint(() => { setTimeout(holdConfigLock(), 40); }, jwt("plus"));
    await Promise.all([getValidCodexToken("owner"), getValidCodexToken("alias")]);
    const plans = () => loadConfig().codexAccounts!.map(({ plan, planSource, planCredentialGeneration }) =>
      [plan, planSource, planCredentialGeneration]);
    expect(plans()).toEqual([["plus", "jwt", 2], ["pro", "wham", 1]]);
    // The same holds for the account that runs the refresh itself.
    await forceRefreshCodexPoolToken("alias", { rejectedGeneration: 2, rejectedAccessToken: jwt("plus") });
    expect(plans()[1]).toEqual(["pro", "wham", 1]);
    expect(readCodexAccountRecord("alias")).toMatchObject({ generation: 3, accessTokenGeneration: 1 });
    // What startup does after a restart: no in-memory notes, only the stored provenance.
    resetJwtPlanNotesForTests();
    reconcileCodexPlansFromTokens();
    expect(plans()[1]).toEqual(["pro", "wham", 1]);
    // A token that really is new may write the plan again.
    singleUseTokenEndpoint(() => {}, jwt("team"));
    await forceRefreshCodexPoolToken("alias", { rejectedGeneration: 3, rejectedAccessToken: jwt("plus") });
    expect(plans()[1]).toEqual(["team", "jwt", 4]);
    expect(readCodexAccountRecord("alias")!.accessTokenGeneration).toBeUndefined();
  });

  test("a second forced caller for one account sees the owner's commit, not a conflict", async () => {
    saveCodexAccountCredential("solo", credential("solo", { expiresAt: Date.now() + HOUR }));
    // Upstream may accept the refresh yet return the same bearer and no new refresh token.
    globalThis.fetch = (async () => {
      await Bun.sleep(20);
      return Response.json({ access_token: "solo-access-1", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const rejected = { rejectedGeneration: 1, rejectedAccessToken: "solo-access-1" };
    const results = await Promise.all([1, 2].map(() => forceRefreshCodexPoolToken("solo", rejected)));
    expect(results.map(({ rotated, generation, provenance }) => [rotated, generation, provenance]))
      .toEqual([[false, 2, "self-refresh"], [false, 2, "joined-lineage"]]);
  });

  test("one caller deadline covers a second refresh", async () => {
    setCredentialWaitsForTests({ callerWaitMs: 1_500 });
    saveCodexAccountCredential("owner", credential("owner", shared));
    saveCodexAccountCredential("alias", credential("alias", { ...shared, workspace: "other-workspace" }));
    // The grant does not rotate, so the other workspace has to run its own refresh afterwards.
    globalThis.fetch = (async () => {
      await Bun.sleep(1_000);
      return Response.json({ access_token: "same-grant-access", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const owner = getValidCodexToken("owner");
    expect(await failure(getValidCodexToken("alias"))).toBeInstanceOf(CodexCredentialRefreshLockTimeoutError);
    await owner;
    // The abandoned second refresh still finishes; let it, so it cannot reach the next test.
    await runOptionalShutdownHooks({ deadlineMs: Date.now() + watchdogMs(5_000) });
    expect(readCodexAccountRecord("alias")).toMatchObject({ generation: 2 });
  });

  test("an account that asks after a late save landed already has the new credential", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let late: Promise<unknown> | undefined;
    // Handoffs run between the store write and the end of the flight.
    const unregister = registerCodexRefreshGenerationHandoff(id => { if (id === "owner") late = getValidCodexToken("alias"); });
    try {
      ownerAndAlias();
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      expect((await getValidCodexToken("owner")).accessToken).toBe("shared-access-2");
      expect((await getValidCodexToken("alias")).accessToken).toBe("shared-access-2");
      await waitUntil(() => late !== undefined);
      expect(await late).toMatchObject({ accessToken: "shared-access-2" });
      release();
      await waitUntil(() => storedRefreshToken("alias") === "shared-grant-2");
      expect(sent).toEqual(["shared-grant-1"]);
    } finally {
      unregister();
      warn.mockRestore();
    }
  });

  test("a caller that still finds the refresh is always served by it", async () => {
    // Join at every step between the store write and the end of the refresh.
    for (let step = 0; step < 40; step += 1) {
      const grant = `step${step}-grant-1`;
      saveCodexAccountCredential("owner", credential("owner", { ...shared, grant }));
      saveCodexAccountCredential("alias", credential("alias", { ...shared, grant }));
      const sent = singleUseTokenEndpoint();
      let alias: Promise<unknown> | undefined;
      const unregister = registerCodexRefreshGenerationHandoff(id => {
        if (id !== "owner" || alias) return;
        alias = (async () => {
          for (let tick = 0; tick < step; tick += 1) await null;
          return await getValidCodexToken("alias");
        })();
        alias.catch(() => {});
      });
      await getValidCodexToken("owner");
      unregister();
      expect({ step, error: await failure(alias!), sent }).toEqual({ step, error: undefined, sent: [grant] });
      expect(storedRefreshToken("alias")).toBe(`step${step}-grant-2`);
    }
  });

  test("copying a sibling's fresh credential waits out a busy fence without blocking", async () => {
    saveCodexAccountCredential("fresh", credential("fresh", { ...shared, expiresAt: Date.now() + HOUR }));
    saveCodexAccountCredential("stale", credential("stale", shared));
    const sent = singleUseTokenEndpoint();
    // The holder lives on this thread, so a blocking wait could never see it leave.
    setTimeout(hold("local-credential-publication.sqlite", "BEGIN EXCLUSIVE"), 120);
    expect(await getValidCodexToken("stale")).toMatchObject({ accessToken: "fresh-access-1", generation: 2 });
    expect(sent).toEqual([]);
  });

  test("an account that asks in the same turn as a late save is served", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let late: Promise<unknown> | undefined;
    // Queued during the store write itself, so it runs before the flight resumes from its commit.
    const detach = registerDecisionQuotaSink({
      codexStoreLoaded: store => {
        if (late || store.owner?.credential?.refreshToken !== "shared-grant-2") return;
        late = Promise.resolve().then(() => getValidCodexToken("alias"));
      },
    } as DecisionQuotaSink);
    try {
      ownerAndAlias();
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      expect((await getValidCodexToken("owner")).accessToken).toBe("shared-access-2");
      expect((await getValidCodexToken("alias")).accessToken).toBe("shared-access-2");
      release();
      await waitUntil(() => late !== undefined);
      expect(await late).toMatchObject({ accessToken: "shared-access-2" });
      expect(sent).toEqual(["shared-grant-1"]);
    } finally {
      detach();
      warn.mockRestore();
    }
  });

  test("a joined record replaced during the wait is not overwritten", async () => {
    ownerAndAlias();
    let release = () => {};
    const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
    const owner = getValidCodexToken("owner");
    const alias = failure(getValidCodexToken("alias"));
    await waitUntil(() => sent.length === 1);
    await Bun.sleep(40);
    release();
    saveCodexAccountCredential("alias", credential("alias", { ...shared, grant: "login-grant-1", access: "replacement", expiresAt: Date.now() + HOUR }));
    await owner;
    expect(await alias).toBeUndefined();
    expect(readCodexAccountRecord("alias")).toMatchObject({ generation: 2, credential: { accessToken: "replacement" } });
  });
});

describe("work that outlives a contended refresh", () => {
  test("a quota claim is settled with the generation that a late save will store", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo", { expiresAt: Date.now() + HOUR }));
      let release = () => {};
      singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      const claim = claimQuotaRecovery("solo", 1);
      if (!claim.granted) throw new Error("expected the first claim");
      const outcomes: ForcedRefreshOutcome[] = [];
      const forced = await failure(forceRefreshCodexPoolToken("solo", {
        rejectedGeneration: 1,
        rejectedAccessToken: "solo-access-1",
        onSettled: outcome => {
          outcomes.push(outcome);
          if (outcome.kind === "resolved") settleQuotaRecovery("solo", claim.claimId, outcome);
        },
      }));
      expect(forced).toBeUndefined();
      expect(outcomes).toMatchObject([{ kind: "resolved", generation: 2, rotated: true }]);
      expect(isForcedCodexRefreshRunning("solo")).toBe(false);
      expect(storedRefreshToken("solo")).toBe("solo-grant-1");
      expect(quotaRecoveryRecordForTests("solo")).toEqual({ state: "spent", lineage: 2 });
      release();
      await waitUntil(() => storedRefreshToken("solo") === "solo-grant-2");
      expect(readCodexAccountRecord("solo")).toMatchObject({ generation: 2 });
      expect(quotaRecoveryRecordForTests("solo")).toEqual({ state: "spent", lineage: 2 });
    } finally {
      warn.mockRestore();
    }
  });

  test("a claim taken while a save is late sends nothing and gets the new token", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo", { expiresAt: Date.now() + HOUR }));
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      const rejected = { rejectedGeneration: 1, rejectedAccessToken: "solo-access-1" };
      await failure(forceRefreshCodexPoolToken("solo", rejected));
      const claim = claimQuotaRecovery("solo", 1);
      if (!claim.granted) throw new Error("expected a claim");
      const outcomes: ForcedRefreshOutcome[] = [];
      await failure(forceRefreshCodexPoolToken("solo", {
        ...rejected,
        onSettled: outcome => {
          outcomes.push(outcome);
          if (outcome.kind === "resolved") settleQuotaRecovery("solo", claim.claimId, outcome);
        },
      }));
      expect(outcomes).toMatchObject([{ kind: "resolved", generation: 2, rotated: true, provenance: "external-replacement" }]);
      release();
      await waitUntil(() => storedRefreshToken("solo") === "solo-grant-2");
      expect(sent).toEqual(["solo-grant-1"]);
    } finally {
      warn.mockRestore();
    }
  });

  test("shutdown waits for a commit that lands inside its deadline", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    const sent = singleUseTokenEndpoint(() => { setTimeout(holdConfigLock(), 100); });
    const refresh = getValidCodexToken("solo");
    await waitUntil(() => sent.length === 1);
    expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + watchdogMs(5_000) })).toBe(true);
    expect(storedRefreshToken("solo")).toBe("solo-grant-2");
    await refresh;
  }, watchdogMs(15_000));

  test("shutdown wakes a late save instead of waiting out its slow retry", async () => {
    shortenWaits();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      await getValidCodexToken("solo");
      // By now the pauses are at their maximum of a second.
      await Bun.sleep(1_500);
      // Freed only after the wake-up attempt, so the retry after that one must be quick as well.
      setTimeout(release, 100);
      const started = performance.now();
      expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + 5_000 })).toBe(true);
      expect(performance.now() - started).toBeLessThan(700);
      expect(storedRefreshToken("solo")).toBe("solo-grant-2");
    } finally {
      warn.mockRestore();
    }
  });

  test("shutdown reports a commit its deadline cut off", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCodexAccountCredential("solo", credential("solo"));
      let release = () => {};
      const sent = singleUseTokenEndpoint(() => { release = holdConfigLock(); });
      const refresh = getValidCodexToken("solo");
      await waitUntil(() => sent.length === 1);
      expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + 50 })).toBe(false);
      release();
      await refresh;
    } finally {
      warn.mockRestore();
    }
  });

  test("a refresh that starts after the shutdown sweep keeps its token unspent", async () => {
    saveCodexAccountCredential("solo", credential("solo"));
    const sent = singleUseTokenEndpoint();
    await runOptionalShutdownHooks();
    expect(await failure(getValidCodexToken("solo"))).toBeInstanceOf(CodexCredentialRefreshBusyError);
    expect(sent).toEqual([]);
    expect(storedRefreshToken("solo")).toBe("solo-grant-1");
  });
});

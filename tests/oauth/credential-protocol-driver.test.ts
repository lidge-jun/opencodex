import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exchangeCredential, whileOwnerRefreshes, type CredentialExchangeRequest, type CredentialRow, type CredentialStores,
} from "../../src/oauth/credential-protocol";
import { CredentialForeignResultError, CredentialNotSentError, OAuthTokenEndpointError } from "../../src/oauth/credential-protocol/exchange";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { acquireCredentialLease, CredentialLeaseBusyError } from "../../src/oauth/credential-protocol/lease";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { recoverCredentialRecords } from "../../src/oauth/credential-protocol/recovery";
import { credentialGrantSuccessor, isCredentialGrantRetired, retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord, credentialRecordDirectory, readCredentialRecord, type CredentialRecordNext } from "../../src/oauth/credential-protocol/wal";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const savedHome = process.env.OPENCODEX_HOME;
let tmp = "";
beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-driver-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  mkdirSync(tmp, { recursive: true });
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  removeTreeWithRetry(tmp);
});

const policy = credentialProviderPolicy("kimi");
const grantOf = (token: string) => credentialGrant(policy.issuer, token);
const OLD = grantOf("rt-a"), NEW = grantOf("rt-b");
const fresh = (extra: Partial<CredentialRecordNext> = {}): CredentialRecordNext =>
  ({ refresh: "rt-b", access: "at-b", expires: 9_000, partial: false, ...extra });

/** Rows in memory. Every store write is atomic, checks what it replaces and can be told to fail. */
class MemoryStores implements CredentialStores {
  readonly list: CredentialRow[] = [];
  readonly log: string[] = [];
  failSave: ((store: string) => boolean) | undefined;
  failMark = false;
  add(account: string, extra: Partial<CredentialRow> = {}): CredentialRow {
    const row: CredentialRow = { store: "auth", provider: "kimi", account, loginId: "l-" + account, generation: "g1",
      grant: "", refresh: "rt-a", access: "at-a", expires: 1, ...extra };
    row.grant = grantOf(row.refresh);
    this.list.push(row);
    return row;
  }
  get(account: string): CredentialRow | undefined { return this.list.find(row => row.account === account); }
  set(account: string, change: Partial<CredentialRow>): void {
    const row = this.get(account)!;
    Object.assign(row, change);
    row.grant = grantOf(row.refresh);
  }
  rows(): CredentialRow[] { return this.list.map(row => ({ ...row })); }
  async save(store: CredentialRow["store"], updates: { row: CredentialRow; next: CredentialRecordNext }[]): Promise<void> {
    this.log.push("save " + store);
    if (this.failSave?.(store)) throw Object.assign(new Error("store busy"), { code: "BUSY" });
    for (const { row, next } of updates) {
      const current = this.list.find(entry => entry.store === store && entry.account === row.account);
      if (!current || current.loginId !== row.loginId || current.generation !== row.generation) continue;
      Object.assign(current, { refresh: next.refresh, access: next.access, expires: next.expires, needsReauth: false,
        generation: typeof current.generation === "number" ? current.generation + 1 : current.generation + "+", grant: grantOf(next.refresh) });
    }
  }
  async mark(row: CredentialRow): Promise<boolean> {
    const current = this.get(row.account);
    if (this.failMark || !current || current.generation !== row.generation) return false;
    current.needsReauth = true;
    this.log.push("mark " + row.account);
    return true;
  }
}

function request(stores: MemoryStores, send: CredentialExchangeRequest["send"], extra: Partial<CredentialExchangeRequest> = {}): CredentialExchangeRequest {
  return { policy, refreshToken: "rt-a", stores, select: rows => rows.filter(row => row.grant === OLD), send, ...extra };
}
const failure = (pending: Promise<unknown>) => pending.then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as Error);
const recordState = () => { const read = readCredentialRecord(OLD); return read.kind === "record" ? read.record.state : read.kind; };

describe("one exchange", () => {
  test("the record is on disk before the request and gone after the save", async () => {
    const stores = new MemoryStores();
    stores.add("a"); stores.add("b"); stores.add("c1", { store: "codex", generation: 17, loginId: undefined });
    let during = "";
    const result = await exchangeCredential(request(stores, async () => { during = recordState(); return fresh(); }));
    expect(during).toBe("dispatched");
    expect(result).toMatchObject({ kind: "exchanged", credential: { refresh: "rt-b", access: "at-b" } });
    if (result.kind === "exchanged") await result.durable;
    expect(stores.rows().map(row => row.refresh)).toEqual(["rt-b", "rt-b", "rt-b"]);
    expect(stores.log).toEqual(["save auth", "save codex"]);
    expect(recordState()).toBe("absent");
    expect(credentialGrantSuccessor(OLD)).toBe(NEW);
    (await acquireCredentialLease(OLD, { waitMs: 0 })).release();
  });
  test("a new token is on disk before a follow-up request, and survives its failure", async () => {
    const stores = new MemoryStores(); stores.add("a");
    let during = "";
    const error = await failure(exchangeCredential(request(stores, async attempt => {
      await attempt.rotated(fresh({ access: "", expires: 0, partial: true }));
      during = recordState();
      throw new OAuthTokenEndpointError(503, undefined, "second call failed");
    })));
    expect(during).toBe("rotated");
    expect(error.message).toBe("second call failed");
    expect(stores.get("a")).toMatchObject({ refresh: "rt-b", access: "", expires: 0 });
    expect(recordState()).toBe("absent");
  });
  test("a client that leaves before the send stops it, afterwards it does not", async () => {
    const stores = new MemoryStores(); stores.add("a");
    const early = new AbortController(); early.abort(new Error("left"));
    let sends = 0;
    expect((await failure(exchangeCredential(request(stores, async () => { sends += 1; return fresh(); }, { signal: early.signal })))).message).toBe("left");
    expect([sends, recordState()]).toEqual([0, "absent"]);
    const late = new AbortController();
    await exchangeCredential(request(stores, async attempt => { late.abort(new Error("left")); expect(attempt.signal.aborted).toBe(false); return fresh(); }, { signal: late.signal }));
    expect(stores.get("a")!.refresh).toBe("rt-b");
  });
  test("nothing is sent when the record cannot be written", async () => {
    const stores = new MemoryStores(); stores.add("a");
    // A link in place of the record directory is refused, on every platform and for every user.
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(process.env.OPENCODEX_HOME!);
    symlinkSync(elsewhere, credentialRecordDirectory(), process.platform === "win32" ? "junction" : "dir");
    let sends = 0;
    expect((await failure(exchangeCredential(request(stores, async () => { sends += 1; return fresh(); })))).message).toContain("not a private directory");
    expect([sends, readdirSync(elsewhere).length, stores.get("a")!.refresh]).toEqual([0, 0, "rt-a"]);
  });
  test("two callers send once, the second finds the changed row", async () => {
    const stores = new MemoryStores(); stores.add("a");
    let sends = 0;
    const send = async () => { sends += 1; await Bun.sleep(40); return fresh(); };
    const results = await Promise.all([exchangeCredential(request(stores, send)), exchangeCredential(request(stores, send))]);
    expect(sends).toBe(1);
    expect(results.map(result => result.kind).sort()).toEqual(["changed", "exchanged"]);
  });
});

describe("failed exchanges", () => {
  const attempt = async (error: Error, extra: Partial<CredentialExchangeRequest> = {}, prepare?: (stores: MemoryStores) => void) => {
    const stores = new MemoryStores(); stores.add("a");
    prepare?.(stores);
    await failure(exchangeCredential(request(stores, async () => { throw error; }, extra)));
    return stores;
  };
  test("a proven unsent request and a 429 leave the token usable", async () => {
    for (const error of [new CredentialNotSentError("dns"), new OAuthTokenEndpointError(429, undefined, "slow")]) {
      const stores = await attempt(error);
      expect([recordState(), isCredentialGrantRetired(OLD), stores.get("a")!.needsReauth]).toEqual(["absent", false, undefined]);
    }
  });
  test("a terminal refusal marks the account and retires the token", async () => {
    const stores = await attempt(new OAuthTokenEndpointError(400, "invalid_grant", "dead"));
    expect([recordState(), isCredentialGrantRetired(OLD), stores.get("a")!.needsReauth]).toEqual(["absent", true, true]);
  });
  test("a mark that did not take effect keeps the record", async () => {
    await attempt(new OAuthTokenEndpointError(400, "invalid_grant", "dead"), {}, stores => { stores.failMark = true; });
    expect(recordState()).not.toBe("absent");
  });
  test("the token of an answer for another account is kept, and nobody gets it", async () => {
    // Put together here, because the inspection of an error quotes its source line.
    const token = ["rt", "foreign"].join("-");
    const foreign = new CredentialForeignResultError(token);
    expect(Bun.inspect(foreign) + JSON.stringify(foreign) + Object.getOwnPropertyNames(foreign).map(name => String((foreign as unknown as Record<string, unknown>)[name])).join()).not.toContain(token);
    const stores = await attempt(foreign);
    expect(stores.get("a")!.needsReauth).toBe(true);
    for (let round = 0; round < 2; round += 1) {
      expect(readCredentialRecord(OLD)).toMatchObject({ record: { state: "unknown", next: { refresh: "rt-foreign", access: "" } } });
      expect(await exchangeCredential(request(stores, async () => fresh()))).toEqual({ kind: "held" });
      expect(stores.get("a")!.refresh).toBe("rt-a");
    }
    stores.set("a", { refresh: "rt-login", generation: "g9", loginId: "l-new" });
    await recoverCredentialRecords(stores);
    expect([recordState(), stores.get("a")!.refresh]).toEqual(["absent", "rt-login"]);
  });
  test("an answer that no store can take ends the exchange and keeps its new token", async () => {
    for (const broken of [{ access: undefined }, { access: "" }, { expires: Number.NaN }]) {
      const stores = new MemoryStores(); stores.add("a");
      const error = await failure(exchangeCredential(request(stores, async attempt => {
        await attempt.rotated(fresh({ access: "", expires: 0, partial: true }));
        return fresh(broken as Partial<CredentialRecordNext>);
      })));
      expect(error.message).toContain("without a usable access token");
      expect([stores.get("a")!.refresh, stores.get("a")!.access, recordState()]).toEqual(["rt-b", "", "absent"]);
      removeTreeWithRetry(process.env.OPENCODEX_HOME!);
    }
  });
  test("an answer that names no new token proves nothing until it is complete, so a crash leaves the token blocked", async () => {
    const stores = new MemoryStores(); stores.add("a");
    let atCrash: ReturnType<typeof readCredentialRecord> | undefined;
    await failure(exchangeCredential(request(stores, async attempt => {
      await attempt.rotated(fresh({ refresh: "rt-a", access: "", expires: 0, partial: true }));
      atCrash = readCredentialRecord(OLD);
      // Even a refusal of the second request says nothing about the token any more.
      throw new OAuthTokenEndpointError(401, "invalid_request", "second call refused");
    })));
    expect(atCrash).toMatchObject({ kind: "record", record: { state: "dispatched", next: null } });
    expect(recordState()).toBe("unknown");
    // The same as a killed process: only what was on disk is left.
    removeTreeWithRetry(process.env.OPENCODEX_HOME!);
    if (atCrash?.kind === "record") createCredentialRecord(atCrash.record);
    await recoverCredentialRecords(stores);
    let sends = 0;
    expect(await exchangeCredential(request(stores, async () => { sends += 1; return fresh(); }))).toEqual({ kind: "held" });
    expect([sends, stores.get("a")!.access]).toEqual([0, "at-a"]);
  });
  test("a record about the login is finished before the lock files are taken", async () => {
    const stores = new MemoryStores(); const row = stores.add("a");
    createCredentialRecord({ v: 1, state: "dispatched", attempt: "cli", engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: grantOf("rt-cli"), startedAt: 1, next: null,
      targets: [{ store: row.store, provider: row.provider, account: row.account, loginId: row.loginId, baseGen: row.generation, heldGrant: OLD }] });
    let retiredBefore: boolean | undefined;
    Object.assign(stores, { lockLegacy: async () => { retiredBefore = isCredentialGrantRetired(OLD); return { prepare: async () => {}, beforeSend() {}, release: async () => {} }; } });
    expect(await exchangeCredential(request(stores, async () => fresh()))).toEqual({ kind: "held" });
    expect(retiredBefore).toBe(true);
  });
  test("a caller with a fallback defers the mark, never the retirement", async () => {
    const stores = await attempt(new OAuthTokenEndpointError(400, "invalid_grant", "dead"), { deferMark: true });
    expect([recordState(), isCredentialGrantRetired(OLD), stores.get("a")!.needsReauth]).toEqual(["absent", true, undefined]);
  });
  test("an uncertain answer blocks every later send", async () => {
    const stores = await attempt(new OAuthTokenEndpointError(502, undefined, "gateway"));
    expect([recordState(), stores.get("a")!.needsReauth]).toEqual(["dispatched", undefined]);
    let sends = 0;
    expect(await exchangeCredential(request(stores, async () => { sends += 1; return fresh(); }))).toEqual({ kind: "held" });
    expect([sends, recordState()]).toEqual([0, "unknown"]);
  });
  test("a retired token is held without a record", async () => {
    const stores = new MemoryStores(); stores.add("a");
    retireCredentialGrant(OLD, null);
    let sends = 0;
    expect(await exchangeCredential(request(stores, async () => { sends += 1; return fresh(); }))).toEqual({ kind: "held" });
    expect(sends).toBe(0);
  });
});

describe("saving", () => {
  test("a blocked save answers from memory, keeps the lease and finishes later", async () => {
    const stores = new MemoryStores(); stores.add("a");
    let blocked = true;
    stores.failSave = () => blocked;
    const result = await exchangeCredential(request(stores, async () => fresh(), { saveWaitMs: 60 }));
    expect(result).toMatchObject({ kind: "exchanged", credential: { access: "at-b" } });
    expect([recordState(), stores.get("a")!.refresh]).toEqual(["rotated", "rt-a"]);
    await expect(acquireCredentialLease(OLD, { waitMs: 0 })).rejects.toMatchObject({ retryable: true });
    blocked = false;
    if (result.kind === "exchanged") await result.durable;
    expect([recordState(), stores.get("a")!.refresh]).toEqual(["absent", "rt-b"]);
    (await acquireCredentialLease(OLD, { waitMs: 0 })).release();
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a record that cannot be deleted costs neither the login nor another request", async () => {
    const stores = new MemoryStores(); stores.add("a");
    let sent = 0;
    const directory = credentialRecordDirectory();
    const save = stores.save.bind(stores);
    stores.save = async (store, updates) => { await save(store, updates); chmodSync(directory, 0o500); };
    const result = await exchangeCredential(request(stores, async () => { sent += 1; return fresh(); }, { saveWaitMs: 50 }));
    expect(result).toMatchObject({ kind: "exchanged", stored: false });
    expect(stores.get("a")!.refresh).toBe("rt-b");
    expect(recordState()).toBe("rotated");
    chmodSync(directory, 0o700);
    if (result.kind === "exchanged") await result.durable;
    expect(recordState()).toBe("absent");
    expect(sent).toBe(1);
  });
  test.each(["rt-b", "rt-a"])("an answer that no account may have yet counts as saved only once its record has all of it (%s)", async refresh => {
    const stores = new MemoryStores(); stores.add("a");
    const directory = credentialRecordDirectory();
    const result = await exchangeCredential(request(stores, async attempt => {
      await attempt.rotated(fresh({ refresh, access: "", expires: 0, partial: true, unverified: true }));
      renameSync(directory, directory + ".away");
      writeFileSync(directory, "");
      return fresh({ refresh, unverified: true, expires: Date.now() + 60_000 });
    }, { saveWaitMs: 60 }));
    expect(result).toMatchObject({ kind: "exchanged", stored: false });
    await expect(acquireCredentialLease(OLD, { waitMs: 0 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    unlinkSync(directory);
    renameSync(directory + ".away", directory);
    if (result.kind === "exchanged") await result.durable;
    expect(readCredentialRecord(OLD)).toMatchObject({ record: { state: "rotated", next: { refresh, access: "at-b", partial: false, unverified: true } } });
    // A token that the provider kept is still valid. Only its record holds it back.
    expect([stores.get("a")!.access, isCredentialGrantRetired(OLD)]).toEqual(["at-a", refresh === "rt-b"]);
  });
  test("a new token that only this process has is kept while a login cannot be read, until its record is written", async () => {
    const stores = new MemoryStores() as MemoryStores & { hides(): boolean };
    const row = stores.add("a"), directory = credentialRecordDirectory();
    stores.hides = () => stores.list.length === 0;
    const result = await exchangeCredential(request(stores, async () => {
      stores.list.length = 0;
      renameSync(directory, directory + ".away");
      writeFileSync(directory, "");
      return fresh();
    }, { saveWaitMs: 60 }));
    expect(result).toMatchObject({ kind: "exchanged", stored: false });
    await expect(acquireCredentialLease(OLD, { waitMs: 0 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    unlinkSync(directory);
    renameSync(directory + ".away", directory);
    if (result.kind === "exchanged") await result.durable;
    expect(readCredentialRecord(OLD)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b", access: "at-b" } } });
    stores.list.push(row);
    await recoverCredentialRecords(stores);
    expect([recordState(), stores.get("a")!.refresh]).toEqual(["absent", "rt-b"]);
  });
  test("logout and a new login during the request win", async () => {
    const stores = new MemoryStores(); stores.add("out"); stores.add("again");
    await exchangeCredential(request(stores, async () => {
      stores.list.splice(0, 1);
      stores.set("again", { loginId: "l-new", refresh: "rt-login", generation: "g9" });
      return fresh();
    }));
    expect(stores.rows()).toMatchObject([{ account: "again", refresh: "rt-login" }]);
    expect(recordState()).toBe("absent");
  });
  test("a new login that brought the used token back gets its successor and stays that login", async () => {
    const stores = new MemoryStores(); stores.add("a", { identity: "org-1" });
    await exchangeCredential(request(stores, async () => { stores.set("a", { loginId: "l-new", generation: "g9" }); return fresh(); }));
    expect(stores.get("a")).toMatchObject({ refresh: "rt-b", loginId: "l-new" });
    expect([recordState(), isCredentialGrantRetired(OLD)]).toEqual(["absent", true]);
  });
  test("another account that replaced the login with the same token gets nothing, and the new token stays recorded", async () => {
    for (const identity of ["org-2", undefined]) {
      const stores = new MemoryStores(); stores.add("a", { identity: "org-1" });
      await exchangeCredential(request(stores, async () => {
        stores.set("a", { loginId: "l-new", generation: "g9", identity });
        // Its identity proves nothing about the account of the token either.
        stores.add("late", { identity: "org-2" });
        return fresh();
      }));
      expect(stores.rows().map(row => row.refresh)).toEqual(["rt-a", "rt-a"]);
      expect(readCredentialRecord(OLD)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
      expect(isCredentialGrantRetired(OLD)).toBe(true);
      removeTreeWithRetry(process.env.OPENCODEX_HOME!);
    }
  });
  test("a logout and a new login of the same account with the same token do not lose the new one", async () => {
    const stores = new MemoryStores(); stores.add("a", { identity: "org-1" });
    await exchangeCredential(request(stores, async () => { stores.list.length = 0; stores.add("again", { identity: "org-1" }); return fresh(); }));
    expect(stores.rows()).toMatchObject([{ account: "again", refresh: "rt-b" }]);
    expect(recordState()).toBe("absent");
  });
  test("the only copy of a new token stays while an unproven login holds the old one", async () => {
    const stores = new MemoryStores(); stores.add("a", { identity: "org-1" });
    let sent = 0;
    const run = () => exchangeCredential(request(stores, async () => { sent += 1; stores.list.length = 0; stores.add("other", { identity: "org-2" }); return fresh(); }));
    await run();
    expect(stores.get("other")!.refresh).toBe("rt-a");
    expect(readCredentialRecord(OLD)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
    expect([(await run()).kind, sent]).toEqual(["held", 1]);
    stores.set("other", { refresh: "rt-login", generation: "g9" });
    await recoverCredentialRecords(stores);
    expect([recordState(), stores.get("other")!.refresh]).toEqual(["absent", "rt-login"]);
  });
  test("an account that was paused, removed or replaced while the record was written is not refreshed", async () => {
    for (const change of [(stores: MemoryStores) => { stores.list.length = 0; }, (stores: MemoryStores) => stores.set("a", { refresh: "rt-login", generation: "g9" })]) {
      const stores = new MemoryStores(); stores.add("a");
      let sent = 0;
      Object.assign(stores, { rowsAfterWrites: async () => { change(stores); return stores.rows(); } });
      expect([(await exchangeCredential(request(stores, async () => { sent += 1; return fresh(); }))).kind, sent, recordState()]).toEqual(["changed", 0, "absent"]);
    }
    const stores = new MemoryStores(); stores.add("a");
    let paused = false, sent = 0;
    Object.assign(stores, { rowsAfterWrites: async () => { paused = true; return stores.rows(); } });
    expect((await failure(exchangeCredential(request(stores, async () => { sent += 1; return fresh(); },
      { select: rows => { if (paused) throw new Error("paused"); return rows; } })))).message).toBe("paused");
    expect([sent, recordState()]).toEqual([0, "absent"]);
  });
  test("a provider that keeps its token retires nothing", async () => {
    const stores = new MemoryStores(); stores.add("a");
    await exchangeCredential(request(stores, async () => fresh({ refresh: "rt-a" })));
    expect(stores.get("a")).toMatchObject({ refresh: "rt-a", access: "at-b" });
    expect([recordState(), isCredentialGrantRetired(OLD)]).toEqual(["absent", false]);
  });
});

describe("recovery at startup", () => {
  const seed = (state: "dispatched" | "rotated", stores: MemoryStores, next: CredentialRecordNext | null = state === "rotated" ? fresh() : null) =>
    createCredentialRecord({ v: 1, state, attempt: "dead", engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: OLD, startedAt: 1, next,
      targets: stores.rows().map(({ store, provider, account, loginId, generation }) => ({ store, provider, account, ...(loginId ? { loginId } : {}), baseGen: generation })) });

  test("a finished exchange reaches the targets that miss it", async () => {
    const stores = new MemoryStores(); stores.add("a"); stores.add("c1", { store: "codex", generation: 17, loginId: undefined });
    seed("rotated", stores);
    stores.set("a", { refresh: "rt-b", access: "at-b", generation: "g2" });
    await recoverCredentialRecords(stores);
    expect(stores.rows().map(row => row.refresh)).toEqual(["rt-b", "rt-b"]);
    expect(stores.log).toEqual(["save codex"]);
    expect(recordState()).toBe("absent");
  });
  test("a partial result is saved without an access token", async () => {
    const stores = new MemoryStores(); stores.add("a");
    seed("rotated", stores, fresh({ access: "", expires: 0, partial: true }));
    await recoverCredentialRecords(stores);
    expect(stores.get("a")).toMatchObject({ refresh: "rt-b", access: "", expires: 0 });
  });
  test("an account that was logged out is not recreated", async () => {
    const stores = new MemoryStores(); stores.add("a");
    seed("rotated", stores);
    stores.list.length = 0;
    await recoverCredentialRecords(stores);
    expect([stores.list.length, recordState()]).toEqual([0, "absent"]);
  });
  test("an unknown outcome stays blocked until a new login replaces the token", async () => {
    const stores = new MemoryStores(); stores.add("a");
    seed("dispatched", stores);
    await recoverCredentialRecords(stores);
    expect([recordState(), stores.log.length]).toEqual(["unknown", 0]);
    stores.set("a", { loginId: "l-new", refresh: "rt-login", generation: "g9" });
    await recoverCredentialRecords(stores);
    expect([recordState(), isCredentialGrantRetired(OLD)]).toEqual(["absent", true]);
  });
  test("a result that was itself used up is never saved", async () => {
    const stores = new MemoryStores(); stores.add("a"); stores.add("b");
    seed("rotated", stores);
    stores.set("a", { refresh: "rt-c", generation: "g5" });
    retireCredentialGrant(NEW, grantOf("rt-c"));
    await recoverCredentialRecords(stores);
    expect(stores.get("b")!.refresh).toBe("rt-a");
    expect(recordState()).toBe("unknown");
  });
  test("an unsaved older exchange is finished before its result is spent", async () => {
    const stores = new MemoryStores(); stores.add("a"); stores.add("b");
    seed("rotated", stores);
    stores.set("a", { refresh: "rt-b", access: "at-b", generation: "g2" });
    let seen = "";
    await exchangeCredential(request(stores, async () => { seen = stores.get("b")!.refresh; return fresh({ refresh: "rt-c", access: "at-c" }); },
      { refreshToken: "rt-b", select: rows => rows.filter(row => row.grant === NEW) }));
    expect(seen).toBe("rt-b");
    expect(stores.rows().map(row => row.refresh)).toEqual(["rt-c", "rt-c"]);
  });
});

describe("an older exchange that is not finished", () => {
  test("its result is not spent while a login still waits for it", async () => {
    const stores = new MemoryStores(); stores.add("a"); stores.add("b");
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: OLD, startedAt: 1,
      targets: stores.rows().map(row => ({ store: row.store, provider: row.provider, account: row.account, loginId: row.loginId, baseGen: row.generation })), next: fresh() });
    stores.set("a", { refresh: "rt-b", access: "at-b", generation: "g2" });
    const locked: CredentialStores = Object.assign(Object.create(stores) as MemoryStores, { writable: (row: CredentialRow) => row.account !== "b" });
    let sent = 0;
    const next = (rows: CredentialStores) => exchangeCredential({ policy, refreshToken: "rt-b", stores: rows, select: found => found.filter(row => row.grant === NEW),
      send: async () => { sent += 1; return fresh({ refresh: "rt-c", access: "at-c" }); } });
    expect(await failure(next(locked))).toBeInstanceOf(CredentialLeaseBusyError);
    expect(sent).toBe(0);
    expect(recordState()).toBe("rotated");
    await next(stores);
    expect(sent).toBe(1);
    expect(stores.rows().map(row => row.refresh)).toEqual(["rt-c", "rt-c"]);
  });
});

describe("a refresh by the owner of the login", () => {
  const owned = () => {
    const stores = new MemoryStores();
    stores.add("own", { store: "native", identity: "org-1" });
    stores.add("twin", { store: "codex", generation: 1, identity: "org-1" });
    stores.add("other", { identity: "org-2" });
    return stores;
  };
  const ask = (stores: MemoryStores, work: (assertCurrent: () => void) => Promise<string>, extra = {}) => whileOwnerRefreshes({ policy, refreshToken: "rt-a", stores,
    owner: rows => rows.find(row => row.store === "native"), ...extra }, work);
  const rotate = (stores: MemoryStores) => stores.set("own", { refresh: "rt-b", access: "at-b", expires: 9_000, generation: "g2" });

  test("is recorded before the owner is asked, and reaches every row of the same account", async () => {
    const stores = owned();
    let during = "";
    expect(await ask(stores, async () => { during = recordState(); rotate(stores); return "ok"; })).toEqual({ kind: "done", value: "ok" });
    expect(during).toBe("dispatched");
    expect(stores.get("twin")).toMatchObject({ refresh: "rt-b", access: "at-b" });
    expect(stores.get("other")!.refresh).toBe("rt-a");
    expect(isCredentialGrantRetired(OLD)).toBe(true);
  });
  test("is not made for a login that replaced the recorded one, before or after the owner started", async () => {
    const replace = (stores: MemoryStores) => stores.set("own", { refresh: "rt-x", access: "", generation: "g9" });
    const early = owned();
    let asked = 0;
    Object.assign(early, { rowsAfterWrites: async () => { replace(early); return early.rows(); } });
    expect([await ask(early, async () => { asked += 1; return "ok"; }), asked, recordState()]).toEqual([{ kind: "changed" }, 0, "absent"]);
    const late = owned();
    expect(await ask(late, async (assertCurrent?: () => void) => { replace(late); assertCurrent!(); asked += 1; return "ok"; })).toEqual({ kind: "changed" });
    expect([asked, late.get("own")!.refresh, late.get("twin")!.refresh]).toEqual([0, "rt-x", "rt-a"]);
    // Another login came and went while the owner started, so the owner can have read that one.
    const back = owned();
    let writes = 0;
    Object.assign(back, { ownerStamp: () => String(writes) });
    expect(await ask(back, async (assertCurrent?: () => void) => { writes += 2; assertCurrent!(); asked += 1; return "ok"; })).toEqual({ kind: "changed" });
    expect([asked, recordState()]).toEqual([0, "absent"]);
    expect([recordState(), isCredentialGrantRetired(grantOf("rt-x"))]).toEqual(["absent", false]);
  });
  test("with an unknown outcome is never asked for again", async () => {
    const stores = owned();
    let asked = 0;
    const lost = async (): Promise<string> => { asked += 1; throw new DOMException("timed out", "TimeoutError"); };
    await failure(ask(stores, lost));
    expect(recordState()).toBe("dispatched");
    expect(await ask(stores, lost)).toEqual({ kind: "held" });
    expect(asked).toBe(1);
  });
  test("that ends after the caller lost its answer still reaches the other rows", async () => {
    const stores = owned();
    await failure(ask(stores, async () => { throw new Error("timed out"); }));
    rotate(stores);
    await recoverCredentialRecords(stores);
    expect(stores.rows().map(row => row.refresh)).toEqual(["rt-b", "rt-b", "rt-a"]);
    // The row of the other account still holds the used token, so the record or the list keeps blocking it.
    expect(isCredentialGrantRetired(OLD)).toBe(true);
  });
  test("that rotates and then fails is adopted", async () => {
    const stores = owned();
    expect(await ask(stores, async () => { rotate(stores); throw new Error("timed out"); })).toEqual({ kind: "changed" });
    expect(stores.get("twin")!.refresh).toBe("rt-b");
  });
  test("an old login in the answer proves nothing, a new access token in the store does", async () => {
    const stores = owned();
    await ask(stores, async () => "cached");
    expect(await ask(stores, async () => "again")).toEqual({ kind: "held" });
    const kept = owned();
    kept.list.forEach(row => { row.refresh = "rt-k"; row.grant = grantOf("rt-k"); row.generation = row.store === "codex" ? 7 : "k1"; });
    const again = () => ask(kept, async () => { kept.set("own", { access: "at-" + Math.random(), generation: "k" + Math.random() }); return "ok"; }, { refreshToken: "rt-k" });
    expect([(await again()).kind, (await again()).kind]).toEqual(["done", "done"]);
    // The pool twin of the same account gets the new access token too, and the account of somebody else does not.
    expect([kept.get("twin")!.access, kept.get("other")!.access]).toEqual([kept.get("own")!.access, "at-a"]);
    expect(isCredentialGrantRetired(grantOf("rt-k"))).toBe(false);
  });
  test("a login of another account during the refresh reaches nobody", async () => {
    const stores = owned();
    await ask(stores, async () => { stores.set("own", { refresh: "rt-x", access: "at-x", generation: "g2", identity: "org-9" }); return "ok"; });
    expect(stores.get("twin")!.refresh).toBe("rt-a");
    expect(await ask(stores, async () => "never", { owner: (rows: CredentialRow[]) => rows.find(row => row.store === "codex") })).toEqual({ kind: "held" });
  });
  test("keeps the locks until a late save reached every row, also without a record", async () => {
    for (const block of ["store", "record"]) {
      const stores = owned();
      let free = false;
      Object.assign(stores, { lockLegacy: async () => ({ prepare: async () => {}, beforeSend() {}, release: async () => { free = true; } }) });
      const directory = credentialRecordDirectory();
      if (block === "record" && (process.platform === "win32" || process.getuid?.() === 0)) continue;
      stores.failSave = store => store === "codex";
      const answer = await ask(stores, async () => { rotate(stores); if (block === "record") chmodSync(directory, 0o500); return "ok"; }, { saveWaitMs: 30 });
      expect(answer).toEqual({ kind: "done", value: "ok" });
      expect([free, stores.get("twin")!.refresh]).toEqual([false, "rt-a"]);
      await Bun.sleep(100);
      expect(free).toBe(false);
      chmodSync(directory, 0o700);
      stores.failSave = undefined;
      for (const until = Date.now() + 5_000; !free && Date.now() < until;) await Bun.sleep(10);
      expect([free, stores.get("twin")!.refresh]).toEqual([true, "rt-b"]);
      removeTreeWithRetry(process.env.OPENCODEX_HOME!);
    }
  });
  test("that never started leaves the token usable", async () => {
    const stores = owned();
    await failure(ask(stores, async () => { throw new CredentialNotSentError("no codex"); }));
    expect(recordState()).toBe("absent");
    expect((await ask(stores, async () => { rotate(stores); return "ok"; })).kind).toBe("done");
  });
});

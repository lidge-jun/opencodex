import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { acquireCredentialLease, CredentialLeaseBusyError, credentialLeasePath } from "../../src/oauth/credential-protocol/lease";
import {
  credentialGrantSuccessor, CredentialRetiredListError, credentialRetiredListPath, isCredentialGrantRetired, retireCredentialGrant,
} from "../../src/oauth/credential-protocol/retired";
import {
  createCredentialRecord, credentialRecordPath, deleteCredentialRecord, listCredentialRecords, readCredentialRecord,
  replaceCredentialRecord, type CredentialRecord,
} from "../../src/oauth/credential-protocol/wal";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const savedHome = process.env.OPENCODEX_HOME;
let tmp = "";

beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-files-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  mkdirSync(tmp, { recursive: true });
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  await removeTreeAfterBackgroundWork(tmp);
});

const ISSUER = "https://auth.example";
const GRANT = credentialGrant(ISSUER, "rt-a");
const NEXT = credentialGrant(ISSUER, "rt-b");
const record = (extra: Partial<CredentialRecord> = {}): CredentialRecord => ({
  v: 1, state: "dispatched", attempt: "attempt-1", engine: "ts", epoch: 0, issuer: ISSUER, baseGrant: GRANT, startedAt: 1,
  targets: [{ store: "auth", provider: "xai", account: "acct-1", loginId: "l1", baseGen: "a".repeat(64) }], next: null, ...extra,
});
const mode = (path: string) => statSync(path).mode & 0o777;

describe("grant hash", () => {
  test("follows the published formula", () => {
    expect(GRANT).toBe(createHash("sha256").update("ocx-grant-v1\0https://auth.example\0rt-a").digest("hex"));
  });
  test("differs by issuer and refuses empty parts", () => {
    expect(credentialGrant("https://other.example", "rt-a")).not.toBe(GRANT);
    expect(() => credentialGrant(ISSUER, "")).toThrow();
    expect(() => credentialGrant("", "rt-a")).toThrow();
  });
});

describe("credential record", () => {
  test("a dispatched record survives a reread and is private", () => {
    createCredentialRecord(record());
    expect(readCredentialRecord(GRANT)).toEqual({ kind: "record", record: record() });
    if (process.platform !== "win32") {
      expect(mode(credentialRecordPath(GRANT))).toBe(0o600);
      expect(mode(join(process.env.OPENCODEX_HOME!, "credential-wal"))).toBe(0o700);
    }
  });
  test("a second attempt never replaces an existing record", () => {
    createCredentialRecord(record());
    expect(() => createCredentialRecord(record({ attempt: "attempt-2" }))).toThrow();
    expect(readCredentialRecord(GRANT)).toMatchObject({ record: { attempt: "attempt-1" } });
  });
  test("the same attempt moves to rotated and leaves no temporary file", () => {
    createCredentialRecord(record());
    const next = { refresh: "rt-b", access: "at-b", expires: 5, partial: false, extra: { apiBaseUrl: "https://x" } };
    replaceCredentialRecord(record({ state: "rotated", next }));
    expect(readCredentialRecord(GRANT)).toEqual({ kind: "record", record: record({ state: "rotated", next }) });
    expect(readdirSync(join(process.env.OPENCODEX_HOME!, "credential-wal"))).toEqual([GRANT + ".json"]);
  });
  test("another attempt cannot replace the record", () => {
    createCredentialRecord(record());
    expect(() => replaceCredentialRecord(record({ attempt: "attempt-2", state: "unknown" }))).toThrow();
  });
  test("unknown fields and integer generations are accepted", () => {
    createCredentialRecord(record());
    const later = { ...record(), later: true, targets: [{ store: "codex", provider: "chatgpt", account: "c1", baseGen: 17 }] };
    writeFileSync(credentialRecordPath(GRANT), JSON.stringify(later));
    expect(readCredentialRecord(GRANT)).toMatchObject({ kind: "record", record: { targets: [{ baseGen: 17 }] } });
  });
  for (const [name, bytes, reason] of [
    ["a newer version", JSON.stringify({ ...record(), v: 2 }), "newer-version"],
    ["broken JSON", "{", "unreadable"],
    ["a rotated record without a token", JSON.stringify({ ...record(), state: "rotated" }), "unreadable"],
    ["a record of another grant", JSON.stringify({ ...record(), baseGrant: NEXT }), "unreadable"],
  ] as const) {
    test(name + " blocks the grant and keeps the file", () => {
      createCredentialRecord(record());
      writeFileSync(credentialRecordPath(GRANT), bytes);
      expect(readCredentialRecord(GRANT)).toEqual({ kind: "blocked", grant: GRANT, reason });
      expect(listCredentialRecords()).toEqual([{ kind: "blocked", grant: GRANT, reason }]);
      expect(() => createCredentialRecord(record())).toThrow();
      expect(readFileSync(credentialRecordPath(GRANT), "utf8")).toBe(bytes);
    });
  }
  test("deleting is repeatable and an empty home lists nothing", () => {
    expect(listCredentialRecords()).toEqual([]);
    expect(readCredentialRecord(GRANT)).toEqual({ kind: "absent" });
    createCredentialRecord(record());
    deleteCredentialRecord(GRANT);
    deleteCredentialRecord(GRANT);
    expect(readCredentialRecord(GRANT)).toEqual({ kind: "absent" });
  });
});

describe("credential lease", () => {
  test("a second holder times out with a retryable error and can take it after release", async () => {
    const first = await acquireCredentialLease(GRANT);
    const refused = await acquireCredentialLease(GRANT, { waitMs: 60 }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(CredentialLeaseBusyError);
    expect(refused).toMatchObject({ retryable: true });
    first.release();
    first.release();
    (await acquireCredentialLease(GRANT, { waitMs: 0 })).release();
    if (process.platform !== "win32") expect(mode(credentialLeasePath(GRANT))).toBe(0o600);
  });
  test("different grants do not block each other", async () => {
    const first = await acquireCredentialLease(GRANT);
    (await acquireCredentialLease(NEXT, { waitMs: 0 })).release();
    first.release();
  });
  test("an aborted caller stops waiting", async () => {
    const first = await acquireCredentialLease(GRANT);
    const abort = new AbortController();
    const waiting = acquireCredentialLease(GRANT, { signal: abort.signal }).then(() => undefined, (error: unknown) => error);
    abort.abort(new Error("client left"));
    expect(await waiting).toMatchObject({ message: "client left" });
    first.release();
  });
  test("the system releases the lease of a killed process", async () => {
    const source = 'import { acquireCredentialLease } from "./src/oauth/credential-protocol/lease.ts";'
      + ' await acquireCredentialLease(process.env.GRANT!); console.log("held"); setInterval(() => {}, 1000);';
    const child = Bun.spawn([process.execPath, "-e", source], { cwd: repoRoot(), env: { ...process.env, GRANT }, stdout: "pipe", stderr: "inherit" });
    try {
      const { value } = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain("held");
      await expect(acquireCredentialLease(GRANT, { waitMs: 50 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    (await acquireCredentialLease(GRANT, { waitMs: 5_000 })).release();
  }, SPAWN_BUDGET_MS);
});

describe("retired grants", () => {
  test("a grant stays retired, keeps its first successor and holds no token", () => {
    expect(isCredentialGrantRetired(GRANT)).toBe(false);
    expect(existsSync(credentialRetiredListPath())).toBe(false);
    retireCredentialGrant(GRANT, NEXT);
    retireCredentialGrant(GRANT, null);
    expect(isCredentialGrantRetired(GRANT)).toBe(true);
    expect(credentialGrantSuccessor(GRANT)).toBe(NEXT);
    expect(readFileSync(credentialRetiredListPath()).includes("rt-a")).toBe(false);
    if (process.platform !== "win32") expect(mode(credentialRetiredListPath())).toBe(0o600);
  });
  test("a refused grant can learn its successor later", () => {
    retireCredentialGrant(GRANT, null);
    expect(credentialGrantSuccessor(GRANT)).toBeNull();
    retireCredentialGrant(GRANT, NEXT);
    expect(credentialGrantSuccessor(GRANT)).toBe(NEXT);
  });
  test("successors are followed to the current grant and a loop ends", () => {
    const last = credentialGrant(ISSUER, "rt-c");
    retireCredentialGrant(GRANT, NEXT);
    retireCredentialGrant(NEXT, last);
    expect(credentialGrantSuccessor(GRANT)).toBe(last);
    retireCredentialGrant(last, GRANT);
    expect(credentialGrantSuccessor(GRANT)).toBeNull();
  });
  test("an unreadable list is an error, never an empty answer", () => {
    retireCredentialGrant(GRANT, NEXT);
    writeFileSync(credentialRetiredListPath(), "not a database, only text that is long enough to be read as a header");
    expect(() => isCredentialGrantRetired(GRANT)).toThrow(CredentialRetiredListError);
    expect(() => retireCredentialGrant(NEXT, null)).toThrow(CredentialRetiredListError);
  });
});

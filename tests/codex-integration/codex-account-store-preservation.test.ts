import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as config from "../../src/config";
import * as atomic from "../../src/config/atomic-write";
import {
  commitExchangedCodexCredentials, loadCodexAccountRecordSnapshot, markCodexAccountValidated,
  readCodexAccountRecord, saveCodexAccountCredential, saveCodexAccountCredentialIfGeneration, tombstoneCodexAccount,
} from "../../src/codex/account-store";
import { markCodexBearerTerminal, noteCodexBearerAccepted, noteCodexBearerRejected, resetRefreshGrantStateForTests } from "../../src/codex/refresh-grant-state";
import { persistNewCodexAccount } from "../../src/codex/auth-api/login-flow";
import { persistCodexAccountSelection } from "../../src/codex/auth-api/account-selection";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { poolConfig } from "../helpers/team-token-lifecycle";

let home: TempHome;
const path = () => home.path("codex-accounts.json");
const disk = () => JSON.parse(readFileSync(path(), "utf8"));
const backups = () => readdirSync(home.root).filter(name => name.startsWith("codex-accounts.json.invalid-"));
const token = { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: 2_000_000_000_000, chatgptAccountId: "fixture" };
const opaque = { generation: 9, credential: { future: [null, true] } };
const row = (id: string) => ({ generation: 1, credential: { ...token, tokenExtra: id + "-private" }, rowExtra: [id, null] });
beforeEach(() => { home = createTempHome("codex-store-roundtrip-"); });
afterEach(async () => { resetRefreshGrantStateForTests(); await home.removeAfterBackgroundWork(); });

test("pool refresh, active switch, validation and logout keep extensions scoped to each alias", () => {
  const sections = { future: opaque, bundle: { order: ["a", "b"] }, providers: { later: [1, null] }, ["__proto__"]: "kept" };
  writeFileSync(path(), JSON.stringify({ ...sections, a: row("a"), b: row("b") }));
  expect(Object.keys(loadCodexAccountRecordSnapshot())).toEqual(["a", "b"]);
  const fresh = { ...token, accessToken: "fresh", refreshToken: "rotated" };
  const { chatgptAccountId: _workspace, ...issued } = fresh;
  expect(commitExchangedCodexCredentials(["a", "b"].map(id => ({ id, expectedGeneration: 1, ...issued }))).map(update => update.id)).toEqual(["a", "b"]);
  expect([disk().a.generation, disk().b.generation]).toEqual([2, 2]);
  const check = () => {
    const raw = disk();
    for (const [key, value] of Object.entries(sections)) expect(raw[key]).toEqual(value);
    expect(raw.b.credential.tokenExtra).toBe("b-private");
    expect(raw.b.rowExtra).toEqual(["b", null]);
    expect(raw.b.credential.refreshToken).toBe("rotated");
  };
  check();
  expect(disk().a.credential.tokenExtra).toBe("a-private");
  const settings = { ...poolConfig(["a", "b"]), port: 18087 };
  expect(persistCodexAccountSelection(settings, "b").status).toBe(200);
  expect(settings.activeCodexAccountId).toBe("b");
  check();
  markCodexAccountValidated("b", 42, 2);
  expect(disk().b.lastCodexValidatedAt).toBe(42);
  check();
  expect(saveCodexAccountCredentialIfGeneration("a", 2, { ...fresh, accessToken: "gone-access", refreshToken: "gone-grant" })).toBe(true);
  expect(disk().a.credential.tokenExtra).toBe("a-private");
  tombstoneCodexAccount("a");
  expect(disk().a).toEqual({ generation: 4, deletedAt: expect.any(Number) });
  expect(readFileSync(path(), "utf8")).not.toMatch(/a-private|gone-access|gone-grant/);
  check();
});

test("pool legacy token extensions survive CAS and cannot leak into another account", () => {
  writeFileSync(path(), JSON.stringify({ a: { ...token, future: "private-a" }, b: row("b") }));
  expect(saveCodexAccountCredentialIfGeneration("b", 1, readCodexAccountRecord("a")!.credential!)).toBe(true);
  expect(disk().b.credential.future).toBeUndefined();
  expect(saveCodexAccountCredentialIfGeneration("a", 0, token)).toBe(true);
  expect(disk().a.credential.future).toBe("private-a");
});

test("pool failure evidence retries with disk extensions and is acknowledged only on success", async () => {
  const original = { a: row("a"), future: opaque };
  writeFileSync(path(), JSON.stringify(original));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const write = spyOn(config, "atomicWriteFile").mockImplementation(() => { throw new Error("fixture write failure"); });
  try {
    markCodexBearerTerminal("a", 1, "token_invalidated");
    await Bun.sleep(20);
    expect(write).toHaveBeenCalled();
    expect(disk()).toEqual(original);
    expect(readCodexAccountRecord("a")?.lastCodexValidationTerminal).toBe(true);
  } finally { write.mockRestore(); errors.mockRestore(); }
  // A successful write while the original file is missing proves nothing about a.
  unlinkSync(path());
  saveCodexAccountCredential("b", { ...token, accessToken: "other" });
  writeFileSync(path(), JSON.stringify(original));
  expect(readCodexAccountRecord("a")?.lastCodexValidationTerminal).toBe(true);
  saveCodexAccountCredential("b", { ...token, accessToken: "other" });
  expect(disk().a.lastCodexValidationTerminal).toBe(true);
  expect(disk().a.rowExtra).toEqual(row("a").rowExtra);
  expect(disk().future).toEqual(opaque);
  writeFileSync(path(), JSON.stringify(original));
  expect(readCodexAccountRecord("a")?.lastCodexValidationTerminal).toBeUndefined();
});

test("corrupt pool store refuses refresh, validation, removal and ordinary saves without backup", () => {
  const bytes = "{broken";
  writeFileSync(path(), bytes);
  expect(readCodexAccountRecord("a")).toBeNull();
  for (const write of [
    () => saveCodexAccountCredentialIfGeneration("a", 1, token),
    () => markCodexAccountValidated("a", 42, 1),
    () => tombstoneCodexAccount("a"),
    () => saveCodexAccountCredential("b", token),
  ]) {
    expect(write).toThrow();
    expect(readFileSync(path(), "utf8")).toBe(bytes);
    expect(backups()).toEqual([]);
  }
});

test("explicit pool login preserves corrupt bytes and needs a successful backup", () => {
  const bytes = Buffer.from([123, 34, 255, 34]);
  writeFileSync(path(), bytes);
  const login = () => saveCodexAccountCredential("a", token, { explicitLogin: true });
  const failed = spyOn(atomic, "atomicWriteFileNoFollow").mockImplementation(() => { throw new Error("fixture backup refused"); });
  try {
    expect(login).toThrow();
    expect(readFileSync(path())).toEqual(bytes);
    expect(backups()).toEqual([]);
  } finally { failed.mockRestore(); }
  const settings = { ...poolConfig([]), port: 18087 };
  const account = { id: "a", email: "a@example.test", isMain: false };
  expect(persistNewCodexAccount(settings, settings, account, { credential: token }).status).toBe("committed");
  expect(disk().a.generation).toBe(1);
  expect(disk().a.credential).toEqual(token);
  expect(backups()).toHaveLength(1);
  const backup = home.path(backups()[0]!);
  expect(readFileSync(backup)).toEqual(bytes);
  if (process.platform !== "win32") expect(statSync(backup).mode & 0o777).toBe(0o600);
});

test("pool login refuses an opaque target and unsupported parsed roots without recovery", () => {
  for (const input of ["[]", JSON.stringify({ a: opaque })]) {
    writeFileSync(path(), input);
    expect(() => saveCodexAccountCredential("a", token, { explicitLogin: true })).toThrow();
    expect(readFileSync(path(), "utf8")).toBe(input);
    expect(backups()).toEqual([]);
  }
  // Removing a named future row still retires the last on-disk generation.
  expect(tombstoneCodexAccount("a")).toBe(10);
  expect(disk().a).toEqual({ generation: 10, deletedAt: expect.any(Number) });
});

test("a pool login cannot inherit extensions from a retired ID or a different upstream account", () => {
  for (const prior of [{ ...row("a"), deletedAt: 10 }, row("a")]) {
    writeFileSync(path(), JSON.stringify({ a: prior }));
    saveCodexAccountCredential("a", { ...token, chatgptAccountId: "different" }, { explicitLogin: true });
    expect(disk().a.rowExtra).toBeUndefined();
    expect(disk().a.credential.tokenExtra).toBeUndefined();
  }
});

test("a readable pool sibling cannot acknowledge a pending verdict for an opaque account", async () => {
  const input = { a: row("a"), b: row("b") };
  writeFileSync(path(), JSON.stringify(input));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const write = spyOn(config, "atomicWriteFile").mockImplementation(() => { throw new Error("fixture write failure"); });
  try {
    markCodexBearerTerminal("a", 1, "token_invalidated");
    await Bun.sleep(20);
    expect(write).toHaveBeenCalled();
  } finally { write.mockRestore(); errors.mockRestore(); }
  writeFileSync(path(), JSON.stringify({ ...input, a: opaque }));
  markCodexAccountValidated("b", 42, 1);
  expect(disk().a).toEqual(opaque);
  writeFileSync(path(), JSON.stringify({ ...disk(), a: input.a }));
  expect(readCodexAccountRecord("a")?.lastCodexValidationTerminal).toBe(true);
  markCodexAccountValidated("b", 43, 1);
  expect(disk().a.lastCodexValidationTerminal).toBe(true);
  expect(disk().a.credential.tokenExtra).toBe("a-private");
});

test("a shared acceptance retries only the opaque alias after partial publication", async () => {
  writeFileSync(path(), JSON.stringify({ a: row("a"), b: row("b") }));
  noteCodexBearerRejected("a", 1);
  noteCodexBearerRejected("b", 1);
  const both = disk();
  expect(both.a.sameBearer401State.rejected).toBeString();
  expect(both.b.sameBearer401State.rejected).toBeString();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const write = spyOn(config, "atomicWriteFile").mockImplementation(() => { throw new Error("fixture write failure"); });
  try {
    noteCodexBearerAccepted("a", 1);
    await Bun.sleep(20);
    expect(write).toHaveBeenCalled();
  } finally { write.mockRestore(); errors.mockRestore(); }
  writeFileSync(path(), JSON.stringify({ ...both, b: opaque }));
  saveCodexAccountCredential("c", { ...token, accessToken: "other" });
  expect(disk().a.sameBearer401State).toBeUndefined();
  expect(disk().b).toEqual(opaque);
  // If the earlier acceptance were replayed on a, it would erase this evidence a second time.
  writeFileSync(path(), JSON.stringify(both));
  const view = loadCodexAccountRecordSnapshot();
  expect(view.a!.sameBearer401State?.rejected).toBe(both.a.sameBearer401State.rejected);
  expect(view.b!.sameBearer401State).toBeUndefined();
  saveCodexAccountCredential("c", { ...token, accessToken: "other" });
  expect(disk().b.sameBearer401State).toBeUndefined();
});

test("grant-only rotation retains each holder's private bearer metadata without copying claim extensions", async () => {
  const { bearerFingerprintFor } = await import("../../src/codex/refresh-grant-state");
  const state = (id: string) => ({
    bearerFingerprint: bearerFingerprintFor(token.accessToken), count: 1, rounds: ["previous"], privateState: id,
    activeClaim: {
      claimId: "21a004fa-d190-4d60-b3b0-37866989ebe6", ownerPid: process.pid, claimedAtMs: 123,
      processStartTimeMs: null, leasePath: "fixture", privateClaim: id,
    },
  });
  writeFileSync(path(), JSON.stringify({
    a: { ...row("a"), sameBearer401State: state("a") },
    b: { ...row("b"), sameBearer401State: state("b") },
  }));
  const { chatgptAccountId: _workspace, ...issued } = { ...token, refreshToken: "fresh" };
  expect(commitExchangedCodexCredentials(["a", "b"].map(id => ({ id, expectedGeneration: 1, ...issued })))).toHaveLength(2);
  for (const id of ["a", "b"]) {
    expect(disk()[id].sameBearer401State).toMatchObject(state(id));
    expect(JSON.stringify(readCodexAccountRecord(id))).not.toContain("privateClaim");
  }
  expect(saveCodexAccountCredentialIfGeneration("a", 2, { ...token, accessToken: "new" })).toBe(true);
  expect(disk().a.sameBearer401State).toBeUndefined();
});

test("a newer pool format blocks refresh, deletion and login recovery even when truncated", () => {
  for (const input of [
    JSON.stringify({ version: 2, a: row("a") }), JSON.stringify({ a: row("a"), minReader: 2 }),
    '{"version":2,"a":', '{"a":{},"minReader":2',
  ]) {
    writeFileSync(path(), input);
    expect(readCodexAccountRecord("a")).toBeNull();
    for (const write of [
      () => saveCodexAccountCredentialIfGeneration("a", 1, token),
      () => tombstoneCodexAccount("a"),
      () => saveCodexAccountCredential("b", token, { explicitLogin: true }),
    ]) expect(write).toThrow("newer OpenCodex");
    expect(readFileSync(path(), "utf8")).toBe(input);
    expect(backups()).toEqual([]);
  }
});

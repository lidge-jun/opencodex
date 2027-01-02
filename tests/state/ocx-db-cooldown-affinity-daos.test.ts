import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER } from "../../src/codex/routing/thread-affinity-store";
import {
  API_KEY_COOLDOWNS_STORE_ID,
  COMBO_COOLDOWNS_STORE_ID,
  COMBO_EXHAUSTION_ONLY_MARKER_PREFIX,
  CodexAffinityKeyMismatchError,
  ExternalSecretFileError,
  bindCodexThreadAffinity,
  clearAllApiKeyCooldowns,
  clearAllComboCooldowns,
  clearAnthropicAffinityInstance,
  clearApiKeyCooldownPrefix,
  clearApiKeyCooldownProvider,
  clearComboCooldownPrefix,
  closeCodexAffinitySessionClean,
  codexAffinityKeyPath,
  computeApiKeyCooldownGeneration,
  createVerifiedOcxDbBackup,
  decodeLegacyApiKeyCooldowns,
  decodeLegacyComboCooldowns,
  deleteComboCooldownKeys,
  deriveAnthropicLoginFence,
  deriveAnthropicSessionDigest,
  deriveCodexAffinityRowKey,
  encodeLegacyComboCooldowns,
  exportLegacyAnthropicAffinityJson,
  exportLegacyApiKeyCooldowns,
  exportLegacyComboCooldowns,
  getAnthropicAffinityBinding,
  getApiKeyCooldownCounters,
  getCodexIssuerAffinity,
  getCodexThreadAffinityRows,
  getComboCooldown,
  importLegacyAnthropicAffinityJson,
  importLegacyApiKeyCooldowns,
  importLegacyCodexAffinitySqlite,
  importLegacyComboCooldowns,
  invalidateAnthropicAffinityInstance,
  isValidCodexAffinityScope,
  listAnthropicAffinityBindings,
  listLiveApiKeyCooldowns,
  listLiveComboCooldowns,
  loadOrCreateCodexAffinityHmacKey,
  ocxDbPathForHome,
  openCodexAffinitySession,
  openOcxDb,
  pruneExpiredComboCooldowns,
  recordApiKeyCooldownHold,
  setAnthropicAffinityBinding,
  setCodexIssuerAffinity,
  touchCodexThreadAffinity,
  upsertComboCooldown,
} from "../../src/index";
import { StateStoreForwardFormatError } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function assertBytesAbsentInSqliteFamily(dbPath: string, backupPath: string, forbidden: readonly Buffer[]): void {
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, backupPath]) {
    if (!existsSync(path)) continue;
    const raw = readFileSync(path);
    for (const needle of forbidden) {
      expect(raw.includes(needle)).toBe(false);
    }
  }
}

function createLegacyCodexAffinitySqlite(
  path: string,
  secret: Buffer,
  clean: number,
  threads: Array<[string, string, string, string, number, number]>,
  issuers: Array<[string, string, string | null, number]>,
  userVersion = 1,
): void {
  const db = new Database(path);
  db.exec(
    `CREATE TABLE meta(name TEXT PRIMARY KEY, value BLOB);
     CREATE TABLE threads(row_key TEXT, scope TEXT, account_id TEXT, fence TEXT, created_at INTEGER, last_used_at INTEGER, PRIMARY KEY(row_key, scope));
     CREATE TABLE issuers(row_key TEXT PRIMARY KEY, account_id TEXT, fence TEXT, last_used_at INTEGER);
     PRAGMA user_version = ${userVersion};`,
  );
  db.query("INSERT INTO meta VALUES ('secret', ?), ('clean', ?)").run(secret, clean);
  for (const row of threads) db.query("INSERT INTO threads VALUES (?,?,?,?,?,?)").run(...row);
  for (const row of issuers) db.query("INSERT INTO issuers VALUES (?,?,?,?)").run(...row);
  db.close();
}

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-cooldown-affinity-")));
});

afterEach(() => {
  if (root) removeTreeWithRetry(root);
});

describe("ocx.db cooldown DAO and legacy codec (P10-20)", () => {
  test("stores only key-generation fingerprints, normalizes fractional Retry-After, preserves counters and extraJson, and leaks zero raw keys", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    const rawSecretKey = ["sk", "fixture", "raw-credential-value", "9876543210"].join("-");
    const generation = computeApiKeyCooldownGeneration("openai-eu", "k1", rawSecretKey);
    const now = 1_700_000_000_000;

    expect(() =>
      recordApiKeyCooldownHold(handle, {
        provider: "openai-eu",
        keyId: "k1",
        generation: rawSecretKey,
        cooldownUntil: now + 60_000,
      }),
    ).toThrow(RangeError);

    const saved = recordApiKeyCooldownHold(
      handle,
      {
        provider: "openai-eu",
        keyId: "k1",
        generation,
        cooldownUntil: now + 12_345.25,
        quotaSpentUntil: now + 15_000.9,
        extraJson: { futureHint: "v2-retry-class", __proto__: { polluted: true } as unknown },
      },
      { nowMs: now + 0.7 },
    );

    expect(saved.cooldownUntil).toBe(now + 12_346);
    expect(saved.quotaSpentUntil).toBe(now + 12_346);
    expect(saved.extraJson).toEqual({ futureHint: "v2-retry-class" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const backup = createVerifiedOcxDbBackup(handle, { fromVersion: 1, toVersion: 1, nowUnixMs: now });
    assertBytesAbsentInSqliteFamily(dbPath, backup.path, [Buffer.from(rawSecretKey, "utf8")]);

    const legacyExport = exportLegacyApiKeyCooldowns(handle, now);
    const decoded = decodeLegacyApiKeyCooldowns(legacyExport);
    expect(decoded.rows).toHaveLength(1);
    expect(decoded.rows[0]!.cooldownUntil).toBe(now + 12_346);
    expect(decoded.rows[0]!.extraJson).toEqual({ futureHint: "v2-retry-class" });

    recordApiKeyCooldownHold(
      handle,
      { provider: "openai-us", keyId: "k2", generation, cooldownUntil: now + 20_000 },
      { nowMs: now },
    );
    recordApiKeyCooldownHold(
      handle,
      { provider: "anthropic", keyId: "k3", generation, cooldownUntil: now + 20_000 },
      { nowMs: now },
    );

    expect(clearApiKeyCooldownPrefix(handle, "openai-", { nowMs: now })).toBe(2);
    expect(listLiveApiKeyCooldowns(handle, now).map(r => r.provider)).toEqual(["anthropic"]);
    const countersAfterPrefix = getApiKeyCooldownCounters(handle);
    expect(countersAfterPrefix.epochs["openai-eu"]).toBe(1);
    expect(countersAfterPrefix.epochs["openai-us"]).toBe(1);

    expect(clearApiKeyCooldownProvider(handle, "anthropic", { nowMs: now })).toBe(1);
    expect(getApiKeyCooldownCounters(handle).epochs["anthropic"]).toBe(1);

    recordApiKeyCooldownHold(
      handle,
      { provider: "valueOf", keyId: "k4", generation, cooldownUntil: now + 30_000 },
      { nowMs: now },
    );
    expect(listLiveApiKeyCooldowns(handle, now).map(r => r.provider)).toEqual(["valueOf"]);
    expect(clearAllApiKeyCooldowns(handle, { nowMs: now })).toBe(1);
    expect(getApiKeyCooldownCounters(handle).allEpoch).toBe(1);
    expect(listLiveApiKeyCooldowns(handle, now)).toEqual([]);

    expect(() =>
      importLegacyApiKeyCooldowns(handle, JSON.stringify({ version: 9, rows: [], epochs: {}, allEpoch: 0 })),
    ).toThrow(StateStoreForwardFormatError);

    handle.close();
  });

  test("collapses combo exhaustion-only companion rows in ocx.db and reconstructs them losslessly in legacy codec", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    const now = 1_700_000_000_000;

    const legacyRaw = JSON.stringify({
      "combo-a\0openai\0gpt-5": {
        cooldownUntil: now + 5_000.2,
        status: 429,
        quotaExhausted: true,
        vendorNote: "preserve-me",
      },
      [`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}combo-a\0openai\0gpt-5`]: {
        cooldownUntil: now + 5_000.2,
      },
      "combo-a\0openai\0gpt-4o": {
        cooldownUntil: now + 5_000.2,
        quotaExhausted: true,
      },
      [`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}combo-a\0openai\0gpt-4o`]: {
        cooldownUntil: now + 5_000.8,
      },
      [`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}orphan`]: {
        cooldownUntil: now + 9_000,
      },
    });

    const decoded = decodeLegacyComboCooldowns(legacyRaw);
    expect(decoded).toHaveLength(2);
    const matched = decoded.find(r => r.key === "combo-a\0openai\0gpt-5")!;
    const mismatchedFractional = decoded.find(r => r.key === "combo-a\0openai\0gpt-4o")!;
    expect(matched.exhaustionOnly).toBe(true);
    expect(matched.cooldownUntil).toBe(now + 5_001);
    expect(matched.extraJson).toEqual({ vendorNote: "preserve-me" });
    expect(mismatchedFractional.exhaustionOnly).toBeUndefined();

    expect(importLegacyComboCooldowns(handle, legacyRaw, { nowMs: now })).toBe(2);
    const storedKeys = handle.db
      .query<{ doc_key: string }, [string]>("SELECT doc_key FROM state_doc WHERE store_id = ?1")
      .all(COMBO_COOLDOWNS_STORE_ID)
      .map(r => r.doc_key);
    expect(storedKeys.every(k => !k.includes(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX))).toBe(true);

    expect(() =>
      upsertComboCooldown(handle, {
        key: `${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}bad`,
        cooldownUntil: now + 1000,
      }),
    ).toThrow(RangeError);

    const exported = JSON.parse(exportLegacyComboCooldowns(handle, now)) as Record<string, Record<string, unknown>>;
    expect(exported["combo-a\0openai\0gpt-5"]).toMatchObject({
      cooldownUntil: now + 5_001,
      status: 429,
      quotaExhausted: true,
      exhaustionOnly: true,
      vendorNote: "preserve-me",
    });
    expect(exported[`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}combo-a\0openai\0gpt-5`]).toEqual({
      cooldownUntil: now + 5_001,
    });
    expect(exported[`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}combo-a\0openai\0gpt-4o`]).toBeUndefined();

    const encodedSingle = JSON.parse(encodeLegacyComboCooldowns([matched])) as Record<string, unknown>;
    expect(encodedSingle[`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}combo-a\0openai\0gpt-5`]).toEqual({
      cooldownUntil: now + 5_001,
    });
    upsertComboCooldown(handle, { key: "combo-b\0x", cooldownUntil: now + 100.4 }, { nowMs: now });
    expect(getComboCooldown(handle, "combo-b\0x", now)?.cooldownUntil).toBe(now + 101);
    expect(pruneExpiredComboCooldowns(handle, now + 200)).toBe(1);
    expect(clearComboCooldownPrefix(handle, "combo-a\0")).toBe(2);
    expect(listLiveComboCooldowns(handle, now)).toEqual([]);

    upsertComboCooldown(handle, { key: "combo-c\0y", cooldownUntil: now + 10_000 }, { nowMs: now });
    expect(deleteComboCooldownKeys(handle, ["combo-c\0y"])).toBe(1);
    upsertComboCooldown(handle, { key: "combo-d\0z", cooldownUntil: now + 10_000 }, { nowMs: now });
    expect(clearAllComboCooldowns(handle)).toBe(1);
    handle.close();
  });

  test("store_state defaults to legacy phase for api-key-cooldowns and combo-cooldowns", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(root) });
    const count = handle.db
      .query<{ cnt: number }, [string, string]>(
        "SELECT COUNT(*) AS cnt FROM store_state WHERE store_id IN (?1, ?2) AND phase != 'legacy'",
      )
      .get(API_KEY_COOLDOWNS_STORE_ID, COMBO_COOLDOWNS_STORE_ID)?.cnt;
    expect(count).toBe(0);
    handle.close();
  });
});

describe("ocx.db Codex & Anthropic affinity DAOs (P10-21 & P10-22)", () => {
  test("isolates HMAC key in 0600 external file with zero key bytes in ocx.db/WAL/backups (Trap T9) and discards dirty crash state (Trap T10)", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    const now = 1_700_000_000_000;

    const session1 = openCodexAffinitySession(handle, root, { nowMs: now });
    expect(session1.discardedDirty).toBe(false);
    const keyFile = codexAffinityKeyPath(root);
    expect(existsSync(keyFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }

    const rowKey = deriveCodexAffinityRowKey(session1.hmacKey, "conversation", "codex", "thread-alpha");
    const issuerKey = deriveCodexAffinityRowKey(session1.hmacKey, "issuer", "codex", "thread-alpha");
    expect(isValidCodexAffinityScope("shared")).toBe(true);
    expect(isValidCodexAffinityScope(`model-detour:shared:${"x".repeat(513)}`)).toBe(false);

    expect(
      bindCodexThreadAffinity(
        handle,
        { rowKey, scope: "shared", accountId: "__main__", fence: "f1", createdAtMs: now, lastUsedAtMs: now },
        { nowMs: now },
      ),
    ).toBe(false);
    expect(
      bindCodexThreadAffinity(
        handle,
        { rowKey, scope: "shared", accountId: "acct-1", fence: "fence-1", createdAtMs: now - 10.9, lastUsedAtMs: now - 5.9 },
        { nowMs: now },
      ),
    ).toBe(true);
    expect(touchCodexThreadAffinity(handle, rowKey, "shared", "acct-1", "fence-1", now - 1.2, { nowMs: now })).toBe(true);
    expect(touchCodexThreadAffinity(handle, rowKey, "shared", "acct-1", "wrong-fence", now, { nowMs: now })).toBe(false);

    setCodexIssuerAffinity(
      handle,
      { rowKey: issuerKey, accountId: "acct-1", fence: null, lastUsedAtMs: now },
      { nowMs: now },
    );
    const nullFenceIssuer = getCodexIssuerAffinity(handle, issuerKey, () => "fence-1", now);
    expect(nullFenceIssuer?.issuer).toBe(CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER);
    expect(nullFenceIssuer?.storedAccountId).toBe("acct-1");

    const backup = createVerifiedOcxDbBackup(handle, { fromVersion: 1, toVersion: 1, nowUnixMs: now });
    assertBytesAbsentInSqliteFamily(dbPath, backup.path, [
      session1.hmacKey,
      Buffer.from(session1.hmacKey.toString("hex"), "utf8"),
      Buffer.from("thread-alpha", "utf8"),
    ]);

    closeCodexAffinitySessionClean(handle, { nowMs: now + 100 });
    const session2 = openCodexAffinitySession(handle, root, { nowMs: now + 200 });
    expect(session2.discardedDirty).toBe(false);
    expect(getCodexThreadAffinityRows(handle, rowKey, now + 200)).toHaveLength(1);
    expect(getCodexIssuerAffinity(handle, issuerKey, () => "fence-1", now + 200)).not.toBeNull();

    // Simulate crash: close handle WITHOUT closeCodexAffinitySessionClean (Trap T10).
    handle.close();
    const reopened = openOcxDb({ path: dbPath });
    const sessionAfterCrash = openCodexAffinitySession(reopened, root, { nowMs: now + 300 });
    expect(sessionAfterCrash.discardedDirty).toBe(true);
    expect(getCodexThreadAffinityRows(reopened, rowKey, now + 300)).toEqual([]);
    expect(getCodexIssuerAffinity(reopened, issuerKey, () => "fence-1", now + 300)).toBeNull();
    reopened.close();
  });

  test("refuses unsafe external key files and legacy SQLite imports with mismatched HMAC keys or dirty state", () => {
    const now = 1_700_000_000_000;
    if (process.platform !== "win32") {
      const badPermsHome = join(root, "bad-perms");
      const handlePerms = openOcxDb({ path: ocxDbPathForHome(badPermsHome) });
      loadOrCreateCodexAffinityHmacKey(badPermsHome);
      chmodSync(codexAffinityKeyPath(badPermsHome), 0o644);
      expect(() => loadOrCreateCodexAffinityHmacKey(badPermsHome)).toThrow(ExternalSecretFileError);
      handlePerms.close();

      const symlinkHome = join(root, "symlink-home");
      const handleSym = openOcxDb({ path: ocxDbPathForHome(symlinkHome) });
      const decoy = join(root, "decoy.key");
      writeFileSync(decoy, randomBytes(32), { mode: 0o600 });
      symlinkSync(decoy, codexAffinityKeyPath(symlinkHome));
      expect(() => loadOrCreateCodexAffinityHmacKey(symlinkHome)).toThrow(ExternalSecretFileError);
      handleSym.close();
    }

    const importHome = join(root, "import-home");
    const dbPath = ocxDbPathForHome(importHome);
    const handle = openOcxDb({ path: dbPath });
    const existingKey = loadOrCreateCodexAffinityHmacKey(importHome);
    const otherSecret = randomBytes(32);
    const mismatchSqlite = join(root, "legacy-mismatch.sqlite");
    const rkOther = deriveCodexAffinityRowKey(otherSecret, "conversation", "codex", "t1");
    createLegacyCodexAffinitySqlite(mismatchSqlite, otherSecret, 1, [[rkOther, "shared", "acct-1", "f1", now, now]], []);

    expect(() => importLegacyCodexAffinitySqlite(handle, importHome, mismatchSqlite, { nowMs: now })).toThrow(
      CodexAffinityKeyMismatchError,
    );
    expect(getCodexThreadAffinityRows(handle, rkOther, now)).toEqual([]);

    const dirtySqlite = join(root, "legacy-dirty.sqlite");
    const rkExisting = deriveCodexAffinityRowKey(existingKey, "conversation", "codex", "t2");
    createLegacyCodexAffinitySqlite(dirtySqlite, existingKey, 0, [[rkExisting, "shared", "acct-1", "f1", now, now]], []);
    const dirtyRes = importLegacyCodexAffinitySqlite(handle, importHome, dirtySqlite, { nowMs: now });
    expect(dirtyRes.discardedDirty).toBe(true);
    expect(dirtyRes.importedThreads).toBe(0);

    const adoptHome = join(root, "adopt-home");
    const adoptDbPath = ocxDbPathForHome(adoptHome);
    const adoptHandle = openOcxDb({ path: adoptDbPath });
    const cleanSqlite = join(root, "legacy-clean.sqlite");
    createLegacyCodexAffinitySqlite(cleanSqlite, otherSecret, 1, [[rkOther, "shared", "acct-1", "f1", now, now]], []);
    const adoptRes = importLegacyCodexAffinitySqlite(adoptHandle, adoptHome, cleanSqlite, {
      adoptLegacyKeyIfMissing: true,
      nowMs: now,
    });
    expect(adoptRes.adoptedExternalKey).toBe(true);
    expect(adoptRes.importedThreads).toBe(1);
    const adoptBackup = createVerifiedOcxDbBackup(adoptHandle, { fromVersion: 1, toVersion: 1, nowUnixMs: now });
    assertBytesAbsentInSqliteFamily(adoptDbPath, adoptBackup.path, [
      otherSecret,
      Buffer.from(otherSecret.toString("hex"), "utf8"),
    ]);

    const futureSqlite = join(root, "legacy-future.sqlite");
    createLegacyCodexAffinitySqlite(futureSqlite, existingKey, 1, [], [], 9);
    expect(() => importLegacyCodexAffinitySqlite(handle, importHome, futureSqlite, { nowMs: now })).toThrow(
      StateStoreForwardFormatError,
    );

    // Regression (Trap T10): dirty crashed ocx.db rows must never be laundered into clean = 1 by legacy import.
    const launderHome = join(root, "launder-home");
    const launderHandle = openOcxDb({ path: ocxDbPathForHome(launderHome) });
    const crashedSession = openCodexAffinitySession(launderHandle, launderHome, { nowMs: now });
    const rkDirty = deriveCodexAffinityRowKey(crashedSession.hmacKey, "conversation", "codex", "dirty-thread");
    const rkClean = deriveCodexAffinityRowKey(crashedSession.hmacKey, "conversation", "codex", "clean-thread");
    bindCodexThreadAffinity(
      launderHandle,
      { rowKey: rkDirty, scope: "shared", accountId: "acct-dirty", fence: "f-dirty", createdAtMs: now, lastUsedAtMs: now },
      { nowMs: now },
    );
    const cleanPeerSqlite = join(root, "legacy-clean-peer.sqlite");
    createLegacyCodexAffinitySqlite(
      cleanPeerSqlite,
      crashedSession.hmacKey,
      1,
      [[rkClean, "shared", "acct-clean", "f-clean", now, now]],
      [],
    );
    const importAfterDirty = importLegacyCodexAffinitySqlite(launderHandle, launderHome, cleanPeerSqlite, { nowMs: now });
    expect(importAfterDirty.importedThreads).toBe(1);
    const postImportSession = openCodexAffinitySession(launderHandle, launderHome, { nowMs: now + 10 });
    expect(postImportSession.discardedDirty).toBe(false);
    expect(getCodexThreadAffinityRows(launderHandle, rkDirty, now + 10)).toEqual([]);
    expect(getCodexThreadAffinityRows(launderHandle, rkClean, now + 10)).toHaveLength(1);
    launderHandle.close();

    adoptHandle.close();
    handle.close();
  });

  test("isolates Anthropic OAuth instances and rejects stale login-generation rows (P10-22)", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(root) });
    const now = 1_700_000_000_000;
    const digestA = deriveAnthropicSessionDigest("oauth-work", "session-1");
    const digestB = deriveAnthropicSessionDigest("oauth-personal", "session-1");
    const fenceV1 = deriveAnthropicLoginFence("login-v1");
    const fenceV2 = deriveAnthropicLoginFence("login-v2");

    expect(
      setAnthropicAffinityBinding(
        handle,
        "oauth-work",
        { sessionDigest: digestA, accountId: "acct-a", loginFence: "not-hex", lastUsedAtMs: now },
        { nowMs: now },
      ),
    ).toBe(false);

    expect(
      setAnthropicAffinityBinding(
        handle,
        "oauth-work",
        { sessionDigest: digestA, accountId: "acct-a", loginFence: fenceV1, lastUsedAtMs: now - 10 },
        { nowMs: now },
      ),
    ).toBe(true);
    expect(
      setAnthropicAffinityBinding(
        handle,
        "oauth-personal",
        { sessionDigest: digestB, accountId: "acct-b", loginFence: fenceV1, lastUsedAtMs: now - 5 },
        { nowMs: now },
      ),
    ).toBe(true);

    const fencesWorkV1 = new Map([["acct-a", fenceV1]]);
    const fencesPersonalV1 = new Map([["acct-b", fenceV1]]);
    expect(getAnthropicAffinityBinding(handle, "oauth-work", digestA, fencesWorkV1, now)?.accountId).toBe("acct-a");
    expect(getAnthropicAffinityBinding(handle, "oauth-personal", digestA, fencesPersonalV1, now)).toBeNull();

    const fencesWorkV2 = new Map([["acct-a", fenceV2]]);
    expect(getAnthropicAffinityBinding(handle, "oauth-work", digestA, fencesWorkV2, now)).toBeNull();
    expect(getAnthropicAffinityBinding(handle, "oauth-personal", digestB, fencesPersonalV1, now)?.accountId).toBe("acct-b");

    const exported = exportLegacyAnthropicAffinityJson(handle, "oauth-personal", now);
    expect(clearAnthropicAffinityInstance(handle, "oauth-personal")).toBe(1);
    expect(listAnthropicAffinityBindings(handle, "oauth-personal", fencesPersonalV1, now)).toEqual([]);
    expect(importLegacyAnthropicAffinityJson(handle, "oauth-personal", exported, fencesPersonalV1, { nowMs: now })).toBe(1);
    expect(invalidateAnthropicAffinityInstance(handle, "oauth-personal", new Map([["acct-b", fenceV2]]), { nowMs: now })).toBe(1);

    handle.close();
  });
});

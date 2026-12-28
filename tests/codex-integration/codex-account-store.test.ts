import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Per-test scratch home. A fixed repo-local directory meant that ONE failed teardown (Windows
 * EPERM while icacls.exe still held the dir) poisoned every later case in the file: 49 of the
 * 49 errors in run 33590540220 were before/after hooks failing on the same path.
 */
let TEST_DIR = "";
const previousHome = process.env.OPENCODEX_HOME;
let ACCOUNTS_PATH = "";

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

function installScratchHome(): void {
  // These exercises cover credential-store contention, not Windows ACL behavior. Stub BOTH
  // runners: hardenConfigDir() uses the async one, so a sync-only stub still spawned icacls.
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-codex-accounts-"));
  ACCOUNTS_PATH = join(TEST_DIR, "codex-accounts.json");
  process.env.OPENCODEX_HOME = TEST_DIR;
  bindStoredCodexPoolRoutingForTests();
}

async function removeScratchHome(): Promise<void> {
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (TEST_DIR) removeTreeWithRetry(TEST_DIR);
  TEST_DIR = "";
}

function refreshGrantFingerprint(refreshToken: string): string {
  return createHash("sha256").update(`codex-refresh-grant:${refreshToken}`).digest("hex");
}

function refreshLockPathForToken(refreshToken: string): string {
  const digest = createHash("sha256").update(refreshGrantFingerprint(refreshToken)).digest("hex").slice(0, 32);
  return join(TEST_DIR, `codex-refresh-${digest}.lock`);
}

/** Minimal unsigned JWT carrying the plan claim the store reconciles from. */
function planJwt(plan: string, accountId = "acct-plan-flight"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    chatgpt_account_id: accountId,
    chatgpt_plan_type: plan,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan },
  })).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("codex-account-store CRUD", () => {
  beforeEach(() => { installScratchHome(); });
  afterEach(async () => { await removeScratchHome(); });

  test("pending validation survives credential refresh and cannot be cleared by a stale probe", async () => {
    const store = await import("../../src/codex/account-store");
    const { codexCredentialMutationEpoch } = await import("../../src/codex/credential-mutation-epoch");
    const cred = { accessToken: "access-pending", refreshToken: "refresh-pending", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acct-pending" };
    store.saveCodexAccountCredential("pending", cred, { validationPending: true });
    const generation = store.readCodexAccountRecord("pending")!.generation;
    store.markCodexAccountValidated("pending");
    expect(store.readCodexAccountRecord("pending")?.codexValidationPending).toBe(true);
    expect(store.saveCodexAccountCredentialIfGeneration("pending", generation, { ...cred, accessToken: "refreshed-access" })).toBe(true);
    expect(store.readCodexAccountRecord("pending")?.codexValidationPending).toBe(true);
    store.markCodexAccountValidated("pending", Date.now(), generation);
    expect(store.readCodexAccountRecord("pending")?.codexValidationPending).toBe(true);
    expect(store.readCodexAccountRecord("pending")?.lastCodexValidatedAt).toBeUndefined();
    const beforeValidation = codexCredentialMutationEpoch();
    store.markCodexAccountValidated("pending", Date.now(), generation + 1);
    expect(codexCredentialMutationEpoch()).toBe(beforeValidation + 1);
    expect(store.readCodexAccountRecord("pending")?.codexValidationPending).toBeUndefined();
    expect(store.readCodexAccountRecord("pending")?.lastCodexValidationStatus).toBe("ok");
  });

  test("quota history identity survives refresh but explicit publication retires the writer", async () => {
    const store = await import("../../src/codex/account-store");
    const credential = { accessToken: "history-access", refreshToken: "history-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "history-account" };
    const generation = store.saveCodexAccountCredential("history", credential);
    const writer = store.capturePoolQuotaWriter("history", { ...credential, generation })!;
    expect(writer.historyIdentity).toMatch(/^[a-f0-9-]{36}$/);
    expect(store.isPoolQuotaWriterLive(writer)).toBe(true);
    const refreshed = { ...credential, accessToken: "history-refreshed-access", refreshToken: "history-refreshed-grant" };
    expect(store.saveCodexAccountCredentialIfGeneration("history", generation, refreshed)).toBe(true);
    expect(store.poolQuotaHistoryIdentity("history")).toBe(writer.historyIdentity);
    expect(store.isPoolQuotaWriterLive(writer)).toBe(false);
    const refreshedWriter = store.capturePoolQuotaWriter("history", { ...refreshed, generation: generation + 1 })!;
    expect(refreshedWriter.historyIdentity).toBe(writer.historyIdentity);
    expect(store.getCodexAccountCredential("history")).toEqual(refreshed);
    const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      store.saveCodexAccountCredential("history", refreshed);
      const replaced = store.poolQuotaHistoryIdentity("history");
      expect(replaced).not.toBe(writer.historyIdentity);
      store.saveCodexAccountCredential("history", refreshed);
      expect(store.poolQuotaHistoryIdentity("history")).not.toBe(replaced);
    } finally { clock.mockRestore(); }
    expect(store.isPoolQuotaWriterLive(refreshedWriter)).toBe(false);
  });

  test("quota history aliases retain distinct publication identities through refresh", async () => {
    const store = await import("../../src/codex/account-store");
    const credential = { accessToken: "alias-access", refreshToken: "alias-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "alias-account" };
    const generation = store.saveCodexAccountCredential("owner", credential);
    store.saveCodexAccountCredential("alias", credential);
    const ownerIdentity = store.poolQuotaHistoryIdentity("owner");
    const aliasIdentity = store.poolQuotaHistoryIdentity("alias");
    expect(ownerIdentity).not.toBe(aliasIdentity);
    const refreshed = { ...credential, accessToken: "alias-refreshed", refreshToken: "alias-new-refresh" };
    expect(store.commitRefreshedCodexCredentialWithAliases("owner", generation, refreshed).committed).toBe(true);
    expect(store.poolQuotaHistoryIdentity("owner")).toBe(ownerIdentity);
    expect(store.poolQuotaHistoryIdentity("alias")).toBe(aliasIdentity);
    store.removeCodexAccountCredential("alias");
    expect(store.poolQuotaHistoryIdentity("alias")).toBeUndefined();
    store.saveCodexAccountCredential("alias", refreshed);
    expect(store.poolQuotaHistoryIdentity("alias")).not.toBe(aliasIdentity);
  });

  test("legacy history identity initializes once without advancing credential generation or epoch", async () => {
    const store = await import("../../src/codex/account-store");
    const { codexCredentialMutationEpoch } = await import("../../src/codex/credential-mutation-epoch");
    const credential = { accessToken: "legacy-history-access", refreshToken: "legacy-history-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "legacy-history-account" };
    writeFileSync(ACCOUNTS_PATH, JSON.stringify({ legacy: credential }));
    const epoch = codexCredentialMutationEpoch();
    expect(store.poolQuotaHistoryIdentity("legacy")).toBeUndefined();
    expect(store.capturePoolQuotaWriter("legacy", { ...credential, generation: 1 })).toBeUndefined();
    expect(store.capturePoolQuotaWriter("legacy", { ...credential, accessToken: "wrong", generation: 0 })).toBeUndefined();
    expect(store.capturePoolQuotaWriter("legacy", { ...credential, chatgptAccountId: "wrong", generation: 0 })).toBeUndefined();
    const writer = store.capturePoolQuotaWriter("legacy", { ...credential, generation: 0 })!;
    expect(store.capturePoolQuotaWriter("legacy", { ...credential, generation: 0 })).toEqual(writer);
    expect(store.readCodexAccountRecord("legacy")?.generation).toBe(0);
    expect(codexCredentialMutationEpoch()).toBe(epoch);
    expect(store.loadCodexAccountStore()).toEqual({ legacy: credential });
    expect(JSON.stringify(writer)).not.toContain(credential.accessToken);
    expect(JSON.stringify(writer)).not.toContain(credential.refreshToken);
    expect(store.capturePoolQuotaWriter("__main__", { ...credential, generation: 0 })).toBeUndefined();
  });

  test("malformed optional history metadata cannot discard an otherwise usable credential", async () => {
    const store = await import("../../src/codex/account-store");
    const credential = { accessToken: "metadata-access", refreshToken: "metadata-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "metadata-account" };
    writeFileSync(ACCOUNTS_PATH, JSON.stringify({ metadata: { credential, generation: 3, quotaHistoryIdentity: 42 } }));
    expect(store.getCodexAccountCredential("metadata")).toEqual(credential);
    expect(store.poolQuotaHistoryIdentity("metadata")).toBeUndefined();
    expect(store.capturePoolQuotaWriter("metadata", { ...credential, generation: 3 })?.historyIdentity).toMatch(/^[a-f0-9-]{36}$/);
  });

  test("an identity-changing CAS does not retain history or propagate credentials to old aliases", async () => {
    const store = await import("../../src/codex/account-store");
    const credential = { accessToken: "old-account-access", refreshToken: "shared-old-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "old-account" };
    const generation = store.saveCodexAccountCredential("owner", credential);
    store.saveCodexAccountCredential("alias", credential);
    const identity = store.poolQuotaHistoryIdentity("owner");
    const result = store.commitRefreshedCodexCredentialWithAliases("owner", generation, { ...credential, accessToken: "new-account-access", refreshToken: "new-refresh", chatgptAccountId: "new-account" });
    expect(result).toMatchObject({ committed: true, propagatedAliases: [] });
    expect(store.poolQuotaHistoryIdentity("owner")).not.toBe(identity);
    expect(store.getCodexAccountCredential("alias")).toEqual(credential);
  });

  test("joined refresh isolates workspaces, blocks replaying rotated grants, and hands off same-workspace joins", async () => {
    const store = await import("../../src/codex/account-store");
    const now = Date.now();
    const origFetch = globalThis.fetch;
    const runJoin = async (
      otherWs: string, rotate: boolean,
      onDone: (calls: number, handoffs: [string, number, number][], ownerRes: Awaited<ReturnType<typeof store.getValidCodexToken>>, otherRes: PromiseSettledResult<Awaited<ReturnType<typeof store.getValidCodexToken>>>) => void,
    ) => {
      const rt = `shared-${otherWs}-${rotate}`;
      store.saveCodexAccountCredential("owner", { accessToken: "owner-old", refreshToken: rt, expiresAt: now - 1_000, chatgptAccountId: "acct-owner" });
      store.saveCodexAccountCredential("other", { accessToken: "other-old", refreshToken: rt, expiresAt: now - 1_000, chatgptAccountId: otherWs });
      const handoffs: [string, number, number][] = [];
      const unregister = store.registerCodexRefreshGenerationHandoff((a, f, t) => { handoffs.push([a, f, t]); });
      let entered = () => {}, calls = 0;
      const firstEntered = new Promise<void>(r => { entered = r; });
      globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) { entered(); await new Promise(r => setTimeout(r, 40)); }
        return Response.json({
          access_token: calls === 1 ? "owner-new" : "other-new",
          refresh_token: rotate ? `rotated-${calls}` : rt,
          expires_in: 3600,
        });
      }) as typeof fetch;
      try {
        const ownerP = store.getValidCodexToken("owner");
        await firstEntered;
        const otherRes = await Promise.allSettled([store.getValidCodexToken("other")]);
        onDone(calls, handoffs, await ownerP, otherRes[0]!);
      } finally { unregister(); globalThis.fetch = origFetch; }
    };
    // 1) Different workspace + rotated grant: never adopt wrong workspace or resend rotated token.
    await runJoin("acct-other", true, (calls, _h, owner, other) => {
      expect(calls).toBe(1);
      expect(owner).toMatchObject({ chatgptAccountId: "acct-owner", accessToken: "owner-new" });
      expect(other.status).toBe("rejected");
      const reason = other.status === "rejected" ? other.reason : null;
      expect(reason).toBeInstanceOf(store.TokenRefreshError);
      expect(reason).toMatchObject({ reason: "revoked", code: "refresh_token_reused" });
      expect(store.isTerminalCodexPoolRefreshFailure(reason)).toBe(true);
      expect(store.getCodexAccountCredential("other")).toMatchObject({ chatgptAccountId: "acct-other", accessToken: "other-old" });
    });
    // 2) Different workspace + non-rotated grant: joiner retries safely on its own workspace.
    await runJoin("acct-other-nr", false, (calls, handoffs, owner, other) => {
      expect(calls).toBe(2);
      expect(owner.chatgptAccountId).toBe("acct-owner");
      expect(other.status).toBe("fulfilled");
      if (other.status === "fulfilled") expect(other.value).toMatchObject({ chatgptAccountId: "acct-other-nr", accessToken: "other-new" });
      expect(store.getCodexAccountCredential("other")).toMatchObject({ chatgptAccountId: "acct-other-nr", accessToken: "other-new" });
      expect(handoffs.some(([id]) => id === "other")).toBe(true);
    });
    // 3) Same workspace + different old access token (alias propagation skipped): joined CAS dispatches exact handoff.
    const prevOtherGen = store.readCodexAccountRecord("other")!.generation;
    await runJoin("acct-owner", true, (calls, handoffs, owner, other) => {
      expect(calls).toBe(1);
      expect(owner.chatgptAccountId).toBe("acct-owner");
      expect(other.status).toBe("fulfilled");
      const joinedFrom = prevOtherGen + 1; // saveCodexAccountCredential bumped prevOtherGen -> prevOtherGen + 1
      expect(handoffs).toContainEqual(["other", joinedFrom, joinedFrom + 1]);
      expect(store.getCodexAccountCredential("other")).toMatchObject({ chatgptAccountId: "acct-owner", accessToken: "owner-new" });
    });
  });

  test("save and load credential round-trip", async () => {
    const { saveCodexAccountCredential, getCodexAccountCredential } = await import("../../src/codex/account-store");
    const cred = { accessToken: "tk_a", refreshToken: "rf_a", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acc_a" };
    saveCodexAccountCredential("work", cred);
    expect(existsSync(ACCOUNTS_PATH)).toBe(true);
    const loaded = getCodexAccountCredential("work");
    expect(loaded).toEqual(cred);
  });

  test("legacy flat credential JSON loads through the compatibility projection", async () => {
    const { getCodexAccountCredential, loadCodexAccountStore, readCodexAccountRecord } = await import("../../src/codex/account-store");
    const cred = { accessToken: "legacy_tk", refreshToken: "legacy_rf", expiresAt: Date.now() + 3600_000, chatgptAccountId: "legacy_acc" };
    writeFileSync(ACCOUNTS_PATH, JSON.stringify({ legacy: cred }, null, 2));

    expect(getCodexAccountCredential("legacy")).toEqual(cred);
    expect(loadCodexAccountStore()).toEqual({ legacy: cred });
    expect(readCodexAccountRecord("legacy")).toMatchObject({ credential: cred, generation: 0 });
  });

  test("malformed credential store is backed up before a new save overwrites it", async () => {
    const { saveCodexAccountCredential } = await import("../../src/codex/account-store");
    writeFileSync(ACCOUNTS_PATH, "{not valid json", "utf8");

    saveCodexAccountCredential("fresh", {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "new-account",
    }, { explicitLogin: true });

    const backups = readdirSync(TEST_DIR).filter(name => name.startsWith("codex-accounts.json.invalid-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(TEST_DIR, backups[0]), "utf8")).toBe("{not valid json");
  });

  test("new saves write generation wrapper records", async () => {
    const { readCodexAccountRecord, saveCodexAccountCredential } = await import("../../src/codex/account-store");
    const cred = { accessToken: "tk_a", refreshToken: "rf_a", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acc_a" };
    saveCodexAccountCredential("wrapped", cred);

    const raw = JSON.parse(readFileSync(ACCOUNTS_PATH, "utf-8")) as Record<string, unknown>;
    expect(raw.wrapped).toMatchObject({ credential: cred, generation: 1 });
    expect(readCodexAccountRecord("wrapped")).toMatchObject({ credential: cred, generation: 1 });
  });

  test("every successful credential commit and tombstone advances one shared mutation epoch", async () => {
    const {
      commitRefreshedCodexCredentialWithAliases,
      markCodexAccountValidated,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
      tombstoneCodexAccount,
    } = await import("../../src/codex/account-store");
    const { codexCredentialMutationEpoch } = await import("../../src/codex/credential-mutation-epoch");
    const first = { accessToken: "epoch-a", refreshToken: "epoch-r-a", expiresAt: Date.now() + 3600_000, chatgptAccountId: "epoch-account" };
    const second = { ...first, accessToken: "epoch-b", refreshToken: "epoch-r-b" };
    const third = { ...second, accessToken: "epoch-c", refreshToken: "epoch-r-c" };
    const start = codexCredentialMutationEpoch();

    saveCodexAccountCredential("epoch", first);
    expect(codexCredentialMutationEpoch()).toBe(start + 1);

    markCodexAccountValidated("epoch");
    expect(codexCredentialMutationEpoch()).toBe(start + 1);

    const firstGeneration = readCodexAccountRecord("epoch")!.generation;
    expect(saveCodexAccountCredentialIfGeneration("epoch", firstGeneration, second)).toBe(true);
    expect(codexCredentialMutationEpoch()).toBe(start + 2);
    expect(saveCodexAccountCredentialIfGeneration("epoch", firstGeneration, first)).toBe(false);
    expect(codexCredentialMutationEpoch()).toBe(start + 2);

    const secondGeneration = readCodexAccountRecord("epoch")!.generation;
    expect(commitRefreshedCodexCredentialWithAliases("epoch", secondGeneration, third).committed).toBe(true);
    expect(codexCredentialMutationEpoch()).toBe(start + 3);

    tombstoneCodexAccount("epoch");
    expect(codexCredentialMutationEpoch()).toBe(start + 4);
  });

  test("remove credential deletes entry", async () => {
    const { saveCodexAccountCredential, removeCodexAccountCredential, getCodexAccountCredential, listCodexAccountIds, readCodexAccountRecord } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("temp", { accessToken: "t", refreshToken: "r", expiresAt: 0, chatgptAccountId: "c" });
    removeCodexAccountCredential("temp");
    expect(getCodexAccountCredential("temp")).toBeNull();
    expect(listCodexAccountIds()).not.toContain("temp");
    expect(readCodexAccountRecord("temp")).toMatchObject({ generation: 2 });
    expect(readCodexAccountRecord("temp")?.deletedAt).toBeNumber();
  });

  test("tokenful tombstone is treated as absent", async () => {
    const { getCodexAccountCredential, listCodexAccountIds, loadCodexAccountStore } = await import("../../src/codex/account-store");
    const cred = { accessToken: "deleted_tk", refreshToken: "deleted_rf", expiresAt: Date.now() + 3600_000, chatgptAccountId: "deleted_acc" };
    writeFileSync(ACCOUNTS_PATH, JSON.stringify({
      deleted: { credential: cred, generation: 2, deletedAt: Date.now() },
    }, null, 2));

    expect(getCodexAccountCredential("deleted")).toBeNull();
    expect(loadCodexAccountStore()).toEqual({});
    expect(listCodexAccountIds()).not.toContain("deleted");
  });

  test("listCodexAccountIds returns stored ids", async () => {
    const { saveCodexAccountCredential, listCodexAccountIds } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("a", { accessToken: "1", refreshToken: "1", expiresAt: 0, chatgptAccountId: "1" });
    saveCodexAccountCredential("b", { accessToken: "2", refreshToken: "2", expiresAt: 0, chatgptAccountId: "2" });
    expect(listCodexAccountIds()).toContain("a");
    expect(listCodexAccountIds()).toContain("b");
  });

  test("getValidCodexToken returns cached token when not expired", async () => {
    const { saveCodexAccountCredential, getValidCodexToken } = await import("../../src/codex/account-store");
    const future = Date.now() + 3600_000;
    saveCodexAccountCredential("fresh", { accessToken: "valid_tk", refreshToken: "rf", expiresAt: future, chatgptAccountId: "acc_id" });
    const result = await getValidCodexToken("fresh");
    expect(result.accessToken).toBe("valid_tk");
    expect(result.chatgptAccountId).toBe("acc_id");
    expect(result.generation).toBe(1);
  });

  test("getValidCodexToken throws when account not found", async () => {
    const { getValidCodexToken } = await import("../../src/codex/account-store");
    try {
      await getValidCodexToken("nonexistent-local-alias");
      throw new Error("expected getValidCodexToken to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("credential is unavailable");
      expect((err as Error).message).not.toContain("nonexistent-local-alias");
    }
  });

  test("refresh failure errors do not expose aliases or upstream descriptions", async () => {
    const {
      getValidCodexToken,
      saveCodexAccountCredential,
      TokenRefreshError,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("sensitive-local-alias", {
      accessToken: "sensitive-access-token",
      refreshToken: "sensitive-refresh-token",
      expiresAt: 0,
      chatgptAccountId: "sensitive-account-id",
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: "invalid_grant",
      error_description: "sensitive-refresh-token was revoked for sensitive-account-id",
    }), { status: 400 })) as typeof fetch;

    try {
      await getValidCodexToken("sensitive-local-alias");
      throw new Error("expected getValidCodexToken to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(TokenRefreshError);
      const message = (err as Error).message;
      expect(message).toContain("Codex token refresh failed");
      expect(message).not.toContain("sensitive-local-alias");
      expect(message).not.toContain("sensitive-access-token");
      expect(message).not.toContain("sensitive-refresh-token");
      expect(message).not.toContain("sensitive-account-id");
      expect(message).not.toContain("invalid_grant");
      expect(message).not.toContain("revoked for");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("generation CAS accepts only the current live generation", async () => {
    const {
      getCodexAccountCredential,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    const first = { accessToken: "first", refreshToken: "first-r", expiresAt: 1, chatgptAccountId: "acc" };
    const second = { accessToken: "second", refreshToken: "second-r", expiresAt: 2, chatgptAccountId: "acc" };
    saveCodexAccountCredential("cas", first);
    const generation = readCodexAccountRecord("cas")!.generation;

    expect(saveCodexAccountCredentialIfGeneration("cas", generation, second)).toBe(true);
    expect(getCodexAccountCredential("cas")).toEqual(second);
    expect(readCodexAccountRecord("cas")!.generation).toBe(generation + 1);
    expect(saveCodexAccountCredentialIfGeneration("cas", generation, first)).toBe(false);
    expect(getCodexAccountCredential("cas")).toEqual(second);
  });

  test("validation metadata survives credential replacement and CAS refresh saves", async () => {
    const {
      markCodexAccountValidated,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    const first = { accessToken: "first", refreshToken: "first-r", expiresAt: 1, chatgptAccountId: "acc" };
    const second = { accessToken: "second", refreshToken: "second-r", expiresAt: 2, chatgptAccountId: "acc" };
    const third = { accessToken: "third", refreshToken: "third-r", expiresAt: 3, chatgptAccountId: "acc" };

    saveCodexAccountCredential("validated", first);
    markCodexAccountValidated("validated", 1234);
    saveCodexAccountCredential("validated", second);
    expect(readCodexAccountRecord("validated")).toMatchObject({
      credential: second,
      lastCodexValidatedAt: 1234,
      lastCodexValidationStatus: "ok",
    });

    const generation = readCodexAccountRecord("validated")!.generation;
    expect(saveCodexAccountCredentialIfGeneration("validated", generation, third)).toBe(true);
    expect(readCodexAccountRecord("validated")).toMatchObject({
      credential: third,
      lastCodexValidatedAt: 1234,
      lastCodexValidationStatus: "ok",
    });
  });

  test("validation failure records a redacted reason without changing the last successful validation", async () => {
    const {
      markCodexAccountValidated,
      markCodexAccountValidationFailed,
      readCodexAccountRecord,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("failed-warmup", { accessToken: "sensitive-access", refreshToken: "sensitive-refresh", expiresAt: 1, chatgptAccountId: "sensitive-account" });
    markCodexAccountValidated("failed-warmup", 1234);
    markCodexAccountValidationFailed("failed-warmup", "http_status:401");

    const record = readCodexAccountRecord("failed-warmup")!;
    expect(record.lastCodexValidatedAt).toBe(1234);
    expect(record.lastCodexValidationStatus).toBe("failed");
    expect(record.lastCodexValidationError).toBe("http_status:401");
    expect(JSON.stringify(record)).not.toContain("sensitive-access revoked");
  });

  test("a generation-fenced validation failure is declined once the credential has been replaced", async () => {
    const {
      markCodexAccountValidated,
      markCodexAccountValidationFailed,
      readCodexAccountRecord,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("fenced", { accessToken: "a1", refreshToken: "r1", expiresAt: 1, chatgptAccountId: "acc" });
    markCodexAccountValidated("fenced", 1234);
    const stale = readCodexAccountRecord("fenced")!.generation;

    // The operator re-authenticates while a probe of the previous credential is still in flight.
    saveCodexAccountCredential("fenced", { accessToken: "a2", refreshToken: "r2", expiresAt: 2, chatgptAccountId: "acc" });

    expect(markCodexAccountValidationFailed("fenced", "refresh_revoked", {
      expectedGeneration: stale,
      terminal: true,
    })).toBe(false);

    const record = readCodexAccountRecord("fenced")!;
    expect(record.lastCodexValidationStatus).toBe("ok");
    expect(record.lastCodexValidationTerminal).toBeUndefined();

    // The same verdict against the CURRENT generation is accepted.
    expect(markCodexAccountValidationFailed("fenced", "refresh_revoked", {
      expectedGeneration: record.generation,
      terminal: true,
    })).toBe(true);
    expect(readCodexAccountRecord("fenced")!.lastCodexValidationTerminal).toBe(true);
  });

  test("a terminal verdict is cleared by a completed validation and by any credential write", async () => {
    const {
      markCodexAccountValidated,
      markCodexAccountValidationFailed,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    const dead = { accessToken: "dead", refreshToken: "dead-r", expiresAt: 1, chatgptAccountId: "acc" };
    const fresh = { accessToken: "fresh", refreshToken: "fresh-r", expiresAt: 2, chatgptAccountId: "acc" };
    const rotated = { accessToken: "rotated", refreshToken: "rotated-r", expiresAt: 3, chatgptAccountId: "acc" };

    saveCodexAccountCredential("terminal", dead);
    markCodexAccountValidationFailed("terminal", "refresh_revoked", { terminal: true });
    expect(readCodexAccountRecord("terminal")!.lastCodexValidationTerminal).toBe(true);

    // A transient failure afterwards must neither clear nor re-assert the terminal marker.
    markCodexAccountValidationFailed("terminal", "http_status:500");
    expect(readCodexAccountRecord("terminal")!.lastCodexValidationTerminal).toBe(true);

    // A completed validation refutes it outright.
    markCodexAccountValidated("terminal", 4321);
    expect(readCodexAccountRecord("terminal")!.lastCodexValidationTerminal).toBeUndefined();

    // So does a re-login: the verdict belonged to the grant that was replaced.
    markCodexAccountValidationFailed("terminal", "refresh_revoked", { terminal: true });
    saveCodexAccountCredential("terminal", fresh);
    expect(readCodexAccountRecord("terminal")!.lastCodexValidationTerminal).toBeUndefined();

    // And so does a successful CAS refresh, which proves the grant is still alive.
    markCodexAccountValidationFailed("terminal", "refresh_revoked", { terminal: true });
    const generation = readCodexAccountRecord("terminal")!.generation;
    expect(saveCodexAccountCredentialIfGeneration("terminal", generation, rotated)).toBe(true);
    const record = readCodexAccountRecord("terminal")!;
    expect(record.lastCodexValidationTerminal).toBeUndefined();
    // The non-terminal half of the verdict is still preserved metadata.
    expect(record.lastCodexValidationStatus).toBe("failed");
  });

  test("successful refresh returns bumped generation and persists rotated refresh token", async () => {
    const {
      getCodexAccountCredential,
      getValidCodexToken,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      refreshGrantFingerprintForToken,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-success", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const startGeneration = readCodexAccountRecord("refresh-success")!.generation;
    const startFingerprint = readCodexAccountRecord("refresh-success")!.refreshGrantFingerprint;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      access_token: "new",
      refresh_token: "new-r",
      expires_in: 3600,
    }), { status: 200 })) as typeof fetch;

    try {
      const result = await getValidCodexToken("refresh-success");
      expect(result).toEqual({ accessToken: "new", chatgptAccountId: "acc", generation: startGeneration + 1, bearerRound: null });
      expect(getCodexAccountCredential("refresh-success")).toMatchObject({ accessToken: "new", refreshToken: "new-r" });
      expect(readCodexAccountRecord("refresh-success")!.refreshGrantFingerprint).not.toBe(startFingerprint);
      expect(readCodexAccountRecord("refresh-success")!.refreshGrantFingerprint).toBe(refreshGrantFingerprintForToken("new-r"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh with a non-finite expires_in falls back to the 3600s default", async () => {
    const {
      getCodexAccountCredential,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-bad-expiry", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const originalFetch = globalThis.fetch;
    // JSON.stringify turns NaN into null; hand-write 1e999 so JSON.parse yields Infinity,
    // the realistic corrupt shape that would previously produce expiresAt: NaN.
    globalThis.fetch = (async () => new Response(
      '{"access_token":"new","refresh_token":"new-r","expires_in":1e999}',
      { status: 200 },
    )) as typeof fetch;

    try {
      const before = Date.now();
      await getValidCodexToken("refresh-bad-expiry");
      const stored = getCodexAccountCredential("refresh-bad-expiry")!;
      expect(Number.isFinite(stored.expiresAt)).toBe(true);
      expect(stored.expiresAt).toBeGreaterThan(before);
      expect(Math.abs(stored.expiresAt - (before + 3600 * 1000))).toBeLessThan(30_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh with an overflowing expires_in falls back to the 3600s default", async () => {
    const {
      getCodexAccountCredential,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-overflow-expiry", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const originalFetch = globalThis.fetch;
    // Number.MAX_VALUE passes Number.isFinite but overflows to Infinity when
    // multiplied by 1000 — the computed expiresAt must still be guarded.
    globalThis.fetch = (async () => new Response(
      '{"access_token":"new","refresh_token":"new-r","expires_in":1.7976931348623157e308}',
      { status: 200 },
    )) as typeof fetch;

    try {
      const before = Date.now();
      await getValidCodexToken("refresh-overflow-expiry");
      const stored = getCodexAccountCredential("refresh-overflow-expiry")!;
      expect(Number.isFinite(stored.expiresAt)).toBe(true);
      expect(stored.expiresAt).toBeGreaterThan(before);
      expect(Math.abs(stored.expiresAt - (before + 3600 * 1000))).toBeLessThan(30_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh with a negative expires_in falls back to the 3600s default", async () => {
    const {
      getCodexAccountCredential,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-negative-expiry", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ access_token: "new", refresh_token: "new-r", expires_in: -1 }),
      { status: 200 },
    )) as typeof fetch;

    try {
      const before = Date.now();
      await getValidCodexToken("refresh-negative-expiry");
      const stored = getCodexAccountCredential("refresh-negative-expiry")!;
      expect(Number.isFinite(stored.expiresAt)).toBe(true);
      expect(stored.expiresAt).toBeGreaterThan(before);
      expect(Math.abs(stored.expiresAt - (before + 3600 * 1000))).toBeLessThan(30_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh waits behind file lock and reuses credential refreshed by another process", async () => {
    const {
      getValidCodexToken,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-wait", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const generation = readCodexAccountRecord("refresh-wait")!.generation;
    const lockPath = refreshLockPathForToken("old-r");
    writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: 12345 }) + "\n");
    const refreshed = { accessToken: "other-process", refreshToken: "other-r", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acc" };
    const release = setTimeout(() => {
      saveCodexAccountCredentialIfGeneration("refresh-wait", generation, refreshed);
      unlinkSync(lockPath);
    }, 20);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("fetch should not be called after another process refreshed");
    }) as typeof fetch;

    try {
      const result = await getValidCodexToken("refresh-wait");
      expect(result.accessToken).toBe("other-process");
      expect(result.chatgptAccountId).toBe("acc");
      expect(result.generation).toBe(2);
    } finally {
      clearTimeout(release);
      globalThis.fetch = originalFetch;
    }
  });

  test("stale refresh lock is reclaimed", async () => {
    const { getValidCodexToken, saveCodexAccountCredential } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-stale-lock", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    writeFileSync(refreshLockPathForToken("old-r"), JSON.stringify({ acquiredAt: Date.now() - 61_000, pid: 12345 }) + "\n");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ access_token: "new", expires_in: 3600 }), { status: 200 })) as typeof fetch;

    try {
      const result = await getValidCodexToken("refresh-stale-lock");
      expect(result.accessToken).toBe("new");
      expect(result.generation).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a refresh lock that is still being initialized is not reclaimed as stale", async () => {
    const { getValidCodexToken, saveCodexAccountCredential } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-empty-lock", { accessToken: "old", refreshToken: "empty-r", expiresAt: 0, chatgptAccountId: "acc" });
    // The owner creates the lock file and writes its metadata as two steps, so a live lock is
    // briefly unreadable. Treating that window as stale let a waiter delete a lock whose owner
    // was still inside its critical section, and both then ran the refresh.
    const lockPath = refreshLockPathForToken("empty-r");
    writeFileSync(lockPath, "");
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ access_token: "new", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    try {
      const pending = getValidCodexToken("refresh-empty-lock");
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(existsSync(lockPath)).toBe(true);
      expect(fetchCalls).toBe(0);
      unlinkSync(lockPath);
      const result = await pending;
      expect(result.accessToken).toBe("new");
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("releasing a refresh lock leaves a lock another owner recreated in place", async () => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const lockKey = "recreated-owner";
    const lockPath = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(lockKey).digest("hex").slice(0, 32)}.lock`);
    await withCodexRefreshFileLock(lockKey, new AbortController().signal, async () => {
      // A waiter reclaimed this path and a second owner took it over while we held it.
      renameSync(lockPath, `${lockPath}.reclaimed`);
      writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: 999_001 }) + "\n");
    });
    expect(existsSync(lockPath)).toBe(true);
    expect((JSON.parse(readFileSync(lockPath, "utf-8")) as { pid: number }).pid).toBe(999_001);
    unlinkSync(lockPath);
    unlinkSync(`${lockPath}.reclaimed`);
  });

  test.each([false, true])("refresh release prevents inode reuse before comparison (callback failure=%s)", async (callbackFails) => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const key = `release-inode-reuse-${callbackFails}`;
    const path = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`);
    const originalFstat = fs.fstatSync;
    const originalStat = fs.statSync;
    let fd: number | undefined;
    let owned: ReturnType<typeof fs.fstatSync> | undefined;
    let openDuringComparison = false;
    const descriptor = spyOn(fs, "fstatSync").mockImplementation((...args: Parameters<typeof fs.fstatSync>) => {
      fd = args[0];
      owned = originalFstat(...args);
      return owned;
    });
    const probe = spyOn(fs, "statSync").mockImplementation((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === path && fd !== undefined && owned) {
        try { originalFstat(fd); openDuringComparison = true; } catch { /* Descriptor closed early. */ }
        // Model an allocator reusing the unlinked owner's inode only after its last fd closes.
        // Holding that fd alive must prevent this ABA regardless of the host filesystem.
        if (!openDuringComparison) return owned;
      }
      return originalStat(...args);
    });
    const failure = new Error("original refresh failure");
    try {
      const pending = withCodexRefreshFileLock(key, new AbortController().signal, async () => {
        unlinkSync(path);
        writeFileSync(path, "successor");
        if (callbackFails) throw failure;
        return "refreshed";
      });
      if (callbackFails) await expect(pending).rejects.toBe(failure);
      else expect(await pending).toBe("refreshed");
      expect(openDuringComparison).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("successor");
      expect(fd).toBeDefined();
      expect(() => originalFstat(fd!)).toThrow();
    } finally { descriptor.mockRestore(); probe.mockRestore(); }
  });

  test("refresh release preserves the path when descriptor identity cannot be read", async () => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const lockKey = "unknown-owner";
    const lockPath = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(lockKey).digest("hex").slice(0, 32)}.lock`);
    const original = fs.fstatSync;
    let released = false;
    const probe = spyOn(fs, "fstatSync").mockImplementation((...args: Parameters<typeof fs.fstatSync>) => {
      if (released) throw new Error("identity probe unavailable");
      return original(...args);
    });
    try {
      await withCodexRefreshFileLock(lockKey, new AbortController().signal, async () => {
        renameSync(lockPath, `${lockPath}.reclaimed`);
        writeFileSync(lockPath, "replacement-owner");
        released = true;
      });
      expect(readFileSync(lockPath, "utf8")).toBe("replacement-owner");
    } finally {
      probe.mockRestore();
    }
  });

  for (const code of ["EACCES", "EIO"]) {
    for (const callbackFails of [false, true]) {
      test(`refresh release preserves the callback outcome after ${code} path probe failure (${callbackFails})`, async () => {
        const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
        const lockKey = `path-probe-${code}-${callbackFails}`;
        const lockPath = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(lockKey).digest("hex").slice(0, 32)}.lock`);
        const original = fs.statSync;
        const callbackError = new Error("refresh failed");
        let released = false;
        const probe = spyOn(fs, "statSync").mockImplementation((...args: Parameters<typeof fs.statSync>) => {
          if (released && args[0] === lockPath) throw Object.assign(new Error("path probe unavailable"), { code });
          return original(...args);
        });
        try {
          const pending = withCodexRefreshFileLock(lockKey, new AbortController().signal, async () => {
            released = true;
            if (callbackFails) throw callbackError;
            return "refreshed";
          });
          if (callbackFails) await expect(pending).rejects.toBe(callbackError);
          else expect(await pending).toBe("refreshed");
          expect(existsSync(lockPath)).toBe(true);
        } finally { probe.mockRestore(); }
      });
    }
  }

  test.each(["ENOENT", "EACCES"])("refresh release preserves confirmed-owner unlink handling for %s", async (code) => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const lockKey = `unlink-${code}`;
    const lockPath = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(lockKey).digest("hex").slice(0, 32)}.lock`);
    const original = fs.unlinkSync;
    const unlinkError = Object.assign(new Error("unlink failed"), { code });
    let attempts = 0;
    const probe = spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (path === lockPath) { attempts++; throw unlinkError; }
      return original(path);
    });
    try {
      const pending = withCodexRefreshFileLock(lockKey, new AbortController().signal, async () => "refreshed");
      if (code === "ENOENT") expect(await pending).toBe("refreshed");
      else await expect(pending).rejects.toBe(unlinkError);
      expect(attempts).toBe(1);
    } finally { probe.mockRestore(); }
  });

  test("refresh stale reclamation excludes a second SQLite writer until acquisition finishes", async () => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const key = "serialized-stale";
    const path = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`);
    writeFileSync(path, JSON.stringify({ acquiredAt: 0 }));
    const db = new Database(join(TEST_DIR, "config-mutation.sqlite"), { create: true });
    const original = fs.unlinkSync;
    let blocked = false;
    const probe = spyOn(fs, "unlinkSync").mockImplementation((candidate) => {
      if (candidate === path && !blocked) {
        try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); }
        catch (error) { blocked = (error as { code?: string }).code === "SQLITE_BUSY"; }
      }
      return original(candidate);
    });
    try {
      await withCodexRefreshFileLock(key, new AbortController().signal, async () => {
        expect(blocked).toBe(true);
        // The callback must not hold the metadata transaction across network/async work.
        db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK");
      });
      expect(existsSync(path)).toBe(false);
    } finally { probe.mockRestore(); db.close(); }
  });

  test.each([false, true])("refresh metadata failure closes its descriptor and preserves replacement=%s", async (replacement) => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const key = `metadata-write-${replacement}`;
    const path = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`);
    const original = fs.writeFileSync;
    const failure = Object.assign(new Error("metadata write failed"), { code: "EIO" });
    let descriptor: number | undefined;
    let called = false;
    const probe = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      if (typeof args[0] === "number") {
        descriptor = args[0];
        if (replacement) { renameSync(path, `${path}.reclaimed`); original(path, "successor"); }
        throw failure;
      }
      return original(...args);
    });
    try {
      await expect(withCodexRefreshFileLock(key, new AbortController().signal, async () => { called = true; })).rejects.toBe(failure);
      expect(called).toBe(false);
      expect(descriptor).toBeDefined();
      expect(() => fs.fstatSync(descriptor!)).toThrow();
      expect(existsSync(path)).toBe(replacement);
      if (replacement) expect(readFileSync(path, "utf8")).toBe("successor");
    } finally { probe.mockRestore(); }
  });

  test("refresh release keeps its result and lock when metadata coordination is busy", async () => {
    const { withCodexRefreshFileLock } = await import("../../src/codex/account-store");
    const key = "release-coordination-busy";
    const path = join(TEST_DIR, `codex-refresh-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`);
    const db = new Database(join(TEST_DIR, "config-mutation.sqlite"), { create: true });
    try {
      expect(await withCodexRefreshFileLock(key, new AbortController().signal, async () => {
        db.exec("BEGIN IMMEDIATE");
        return "refreshed";
      })).toBe("refreshed");
      expect(existsSync(path)).toBe(true);
    } finally { db.exec("ROLLBACK"); db.close(); }
  });

  test("same refresh grant joins a live flight", async () => {
    const {
      getCodexAccountCredential,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("alias-a", { accessToken: "old-a", refreshToken: "shared-r", expiresAt: 0, chatgptAccountId: "acc" });
    saveCodexAccountCredential("alias-b", { accessToken: "old-b", refreshToken: "shared-r", expiresAt: 0, chatgptAccountId: "acc" });
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Response(JSON.stringify({
        access_token: "shared-new",
        refresh_token: "shared-rotated",
        expires_in: 3600,
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const [first, second] = await Promise.all([
        getValidCodexToken("alias-a"),
        getValidCodexToken("alias-b"),
      ]);
      expect(fetchCalls).toBe(1);
      expect(first.accessToken).toBe("shared-new");
      expect(second.accessToken).toBe("shared-new");
      expect(getCodexAccountCredential("alias-a")).toMatchObject({ accessToken: "shared-new", refreshToken: "shared-rotated" });
      expect(getCodexAccountCredential("alias-b")).toMatchObject({ accessToken: "shared-new", refreshToken: "shared-rotated" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("33rd distinct refresh grant is rejected before file lock and fetch", async () => {
    const {
      CodexCredentialRefreshBusyError,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    for (let index = 0; index < 33; index++) {
      saveCodexAccountCredential(`flight-${index}`, {
        accessToken: `old-${index}`,
        refreshToken: `refresh-${index}`,
        expiresAt: 0,
        chatgptAccountId: `account-${index}`,
      });
    }
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await gate;
      return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    try {
      const admitted = Array.from({ length: 32 }, (_, index) => getValidCodexToken(`flight-${index}`));
      await Promise.resolve();
      await expect(getValidCodexToken("flight-32")).rejects.toBeInstanceOf(CodexCredentialRefreshBusyError);
      expect(fetchCalls).toBe(32);
      release();
      await Promise.all(admitted);
    } finally {
      release();
      globalThis.fetch = originalFetch;
    }
  });

  test("stale refresh flight is aborted and replaced without deleting the replacement", async () => {
    const {
      CodexCredentialRefreshStaleError,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("stale-flight", {
      accessToken: "old",
      refreshToken: "stale-refresh",
      expiresAt: 0,
      chatgptAccountId: "account",
    });
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async (_input, init) => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      return new Response(JSON.stringify({ access_token: "replacement", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    const first = getValidCodexToken("stale-flight");
    try {
      while (fetchCalls === 0) await Promise.resolve();
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now + 120_001);
      try {
        const replacement = getValidCodexToken("stale-flight");
        await expect(first).rejects.toBeInstanceOf(CodexCredentialRefreshStaleError);
        expect((await replacement).accessToken).toBe("replacement");
      } finally {
        clock.mockRestore();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("stale generation cannot overwrite replacement", async () => {
    const {
      getCodexAccountCredential,
      readCodexAccountRecord,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    const original = { accessToken: "original", refreshToken: "original-r", expiresAt: 1, chatgptAccountId: "acc" };
    const replacement = { accessToken: "replacement", refreshToken: "replacement-r", expiresAt: 2, chatgptAccountId: "acc" };
    const stale = { accessToken: "stale", refreshToken: "stale-r", expiresAt: 3, chatgptAccountId: "acc" };
    saveCodexAccountCredential("replace-race", original);
    const generation = readCodexAccountRecord("replace-race")!.generation;
    saveCodexAccountCredential("replace-race", replacement);

    expect(saveCodexAccountCredentialIfGeneration("replace-race", generation, stale)).toBe(false);
    expect(getCodexAccountCredential("replace-race")).toEqual(replacement);
  });

  test("stale generation cannot recreate after tombstone", async () => {
    const {
      getCodexAccountCredential,
      readCodexAccountRecord,
      removeCodexAccountCredential,
      saveCodexAccountCredential,
      saveCodexAccountCredentialIfGeneration,
    } = await import("../../src/codex/account-store");
    const original = { accessToken: "original", refreshToken: "original-r", expiresAt: 1, chatgptAccountId: "acc" };
    const stale = { accessToken: "stale", refreshToken: "stale-r", expiresAt: 2, chatgptAccountId: "acc" };
    saveCodexAccountCredential("delete-race", original);
    const generation = readCodexAccountRecord("delete-race")!.generation;
    removeCodexAccountCredential("delete-race");

    expect(saveCodexAccountCredentialIfGeneration("delete-race", generation, stale)).toBe(false);
    expect(getCodexAccountCredential("delete-race")).toBeNull();
    expect(readCodexAccountRecord("delete-race")?.deletedAt).toBeNumber();
  });

  test("refresh finishing after delete does not recreate credential", async () => {
    const {
      CodexCredentialGenerationConflictError,
      getCodexAccountCredential,
      getValidCodexToken,
      readCodexAccountRecord,
      removeCodexAccountCredential,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    saveCodexAccountCredential("refresh-delete", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      removeCodexAccountCredential("refresh-delete");
      return new Response(JSON.stringify({ access_token: "stale", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    try {
      await expect(getValidCodexToken("refresh-delete")).rejects.toBeInstanceOf(CodexCredentialGenerationConflictError);
      expect(getCodexAccountCredential("refresh-delete")).toBeNull();
      expect(readCodexAccountRecord("refresh-delete")?.deletedAt).toBeNumber();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh finishing after replacement does not overwrite replacement", async () => {
    const {
      CodexCredentialGenerationConflictError,
      getCodexAccountCredential,
      getValidCodexToken,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    const replacement = { accessToken: "replacement", refreshToken: "replacement-r", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acc" };
    saveCodexAccountCredential("refresh-replace", { accessToken: "old", refreshToken: "old-r", expiresAt: 0, chatgptAccountId: "acc" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      saveCodexAccountCredential("refresh-replace", replacement);
      return new Response(JSON.stringify({ access_token: "stale", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    try {
      await expect(getValidCodexToken("refresh-replace")).rejects.toBeInstanceOf(CodexCredentialGenerationConflictError);
      expect(getCodexAccountCredential("refresh-replace")).toEqual(replacement);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a forced refresh rotates a time-valid credential that upstream rejected (#2887)", async () => {
    const {
      forceRefreshCodexPoolToken,
      readCodexAccountRecord,
      saveCodexAccountCredential,
    } =
      await import("../../src/codex/account-store");
    // Far beyond the refresh skew: getValidCodexToken would return this untouched, which is
    // exactly why a 401 on it was unrecoverable.
    saveCodexAccountCredential("forced", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("forced")!.generation;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({ access_token: "rotated", refresh_token: "grant2", expires_in: 3600 });
    }) as typeof fetch;

    try {
      const result = await forceRefreshCodexPoolToken("forced", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      expect(calls).toBe(1);
      expect(result.accessToken).toBe("rotated");
      expect(result.rotated).toBe(true);
      expect(result.generation).toBe(generation + 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a forced refresh whose generation was already superseded spends no rotation (#2887)", async () => {
    const { forceRefreshCodexPoolToken, saveCodexAccountCredential, readCodexAccountRecord } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("forced-stale", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const rejectedGeneration = readCodexAccountRecord("forced-stale")!.generation;
    // An operator re-authenticated while the request was in flight.
    saveCodexAccountCredential("forced-stale", {
      accessToken: "replacement",
      refreshToken: "grant-new",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({ access_token: "should-not-happen", expires_in: 3600 });
    }) as typeof fetch;

    try {
      const result = await forceRefreshCodexPoolToken("forced-stale", {
        rejectedGeneration,
        rejectedAccessToken: "rejected",
      });
      // The replacement is handed back untouched: no token call, no generation bump.
      expect(calls).toBe(0);
      expect(result.accessToken).toBe("replacement");
      expect(result.generation).toBe(rejectedGeneration + 1);
      expect(readCodexAccountRecord("forced-stale")!.credential!.accessToken).toBe("replacement");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("concurrent forced refreshes of one rejected generation collapse to a single token call (#2887)", async () => {
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("forced-concurrent", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("forced-concurrent")!.generation;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({ access_token: "rotated", refresh_token: "grant2", expires_in: 3600 });
    }) as typeof fetch;

    try {
      const both = await Promise.allSettled([
        forceRefreshCodexPoolToken("forced-concurrent", { rejectedGeneration: generation, rejectedAccessToken: "rejected" }),
        forceRefreshCodexPoolToken("forced-concurrent", { rejectedGeneration: generation, rejectedAccessToken: "rejected" }),
      ]);
      expect(calls).toBe(1);
      // One generation increment, not two: a second bump would invalidate the affinity the
      // first caller just handed forward.
      expect(readCodexAccountRecord("forced-concurrent")!.generation).toBe(generation + 1);
      expect(both.some(r => r.status === "fulfilled" && r.value.accessToken === "rotated")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  /*
   * #2892 gap 2. Flights are shared: a later caller on the same grant joins the
   * running promise instead of opening its own. The flight's abort signal used to
   * include the INITIATING caller's signal, so one cancelled request aborted the
   * token fetch every other waiter depended on — and a joiner cannot tell that
   * apart from a real upstream failure, so a cancelled Codex tab could get a
   * healthy account marked for reauthentication on behalf of a live request.
   */
  test("cancelling the caller that opened a refresh flight does not cancel a live joiner (#2892)", async () => {
    const {
      forceRefreshCodexPoolToken,
      readCodexAccountRecord,
      registerCodexRefreshGenerationHandoff,
      saveCodexAccountCredential,
    } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("cancel-owner", {
      accessToken: "rejected",
      refreshToken: "cancel-grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("cancel-owner")!.generation;

    const originalFetch = globalThis.fetch;
    const handoffs: Array<[string, number, number]> = [];
    const unregisterHandoff = registerCodexRefreshGenerationHandoff((...handoff) => handoffs.push(handoff));
    let sawAbort = false;
    let calls = 0;
    let releaseFetch: (() => void) | undefined;
    const fetchStarted = new Promise<void>(resolve => {
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        calls += 1;
        resolve();
        await new Promise<void>(release => { releaseFetch = release; });
        // The flight must still be alive after the initiating caller gave up.
        if (init?.signal?.aborted) sawAbort = true;
        return Response.json({ access_token: "rotated", refresh_token: "cancel-grant2", expires_in: 3600 });
      }) as typeof fetch;
    });

    try {
      const owner = new AbortController();
      const ownerCall = forceRefreshCodexPoolToken("cancel-owner", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
        signal: owner.signal,
      });
      await fetchStarted;
      // A joiner arrives on the same grant while the flight is parked in fetch.
      const joinerCall = forceRefreshCodexPoolToken("cancel-owner", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      // The client that started it goes away.
      owner.abort(new Error("client disconnected"));
      await expect(ownerCall).rejects.toThrow("client disconnected");

      releaseFetch?.();
      const joined = await joinerCall;

      // The joiner gets the rotated credential, not an abort.
      expect(sawAbort).toBe(false);
      expect(joined.accessToken).toBe("rotated");
      expect(calls).toBe(1);
      expect(readCodexAccountRecord("cancel-owner")!.credential!.accessToken).toBe("rotated");
      // Completion is attached to the detached flight, not to either request's wait.
      // The cancelled owner therefore cannot strand process-local affinities at G.
      expect(handoffs).toEqual([["cancel-owner", generation, generation + 1]]);
    } finally {
      unregisterHandoff();
      globalThis.fetch = originalFetch;
    }
  });

  test("a joined flight cannot copy a sibling account's replacement credential (#2887 review)", async () => {
    // Flights are keyed by refresh GRANT and shared across every account holding it. If the
    // owner's own credential is externally replaced BEFORE it takes the file lock, the
    // grant-mismatch branch hands back that replacement. Without provenance on the result, a
    // joiner CAS-writes another account's access AND refresh tokens onto itself.
    //
    // The replacement has to land before the lock body reads the record, which is why it is
    // written from the lock-acquisition hook rather than from inside `fetch`: by fetch time
    // the grant comparison has already happened and a different branch handles the case.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    const shared = { refreshToken: "shared-grant", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acc" };
    saveCodexAccountCredential("owner", { ...shared, accessToken: "owner-rejected" });
    saveCodexAccountCredential("joiner", { ...shared, accessToken: "joiner-rejected" });
    const ownerGeneration = readCodexAccountRecord("owner")!.generation;
    const joinerGeneration = readCodexAccountRecord("joiner")!.generation;

    const originalFetch = globalThis.fetch;
    // Hold the shared grant's file lock so the owner's flight is parked BEFORE its lock body
    // reads the record. Replacing the owner's credential now means the lock body observes a
    // different grant and returns that replacement, which is the branch under test.
    const lockPath = refreshLockPathForToken("shared-grant");
    writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }) + "\n");
    globalThis.fetch = (async () => Response.json({ access_token: "unused", expires_in: 3600 })) as typeof fetch;

    try {
      const ownerFlight = forceRefreshCodexPoolToken("owner", {
        rejectedGeneration: ownerGeneration,
        rejectedAccessToken: "owner-rejected",
      }).catch(() => undefined);
      // Let the owner reach the lock wait, then re-authenticate it onto a DIFFERENT grant
      // and release the lock so its body runs against the replacement.
      await new Promise(resolve => setTimeout(resolve, 20));
      saveCodexAccountCredential("owner", {
        accessToken: "owner-secret",
        refreshToken: "owner-new-grant",
        expiresAt: Date.now() + 3600_000,
        chatgptAccountId: "acc-owner",
      });
      unlinkSync(lockPath);

      const joiner = await forceRefreshCodexPoolToken("joiner", {
        rejectedGeneration: joinerGeneration,
        rejectedAccessToken: "joiner-rejected",
      }).catch(() => undefined);
      await ownerFlight;

      // The joiner must never end up holding the owner's credential, and the owner's own
      // replacement must survive untouched.
      const joinerRecord = readCodexAccountRecord("joiner");
      expect(joinerRecord?.credential?.accessToken).not.toBe("owner-secret");
      expect(joinerRecord?.credential?.refreshToken).not.toBe("owner-new-grant");
      expect(readCodexAccountRecord("owner")!.credential!.accessToken).toBe("owner-secret");
      expect(joiner?.accessToken).not.toBe("owner-secret");
    } finally {
      globalThis.fetch = originalFetch;
      if (existsSync(lockPath)) unlinkSync(lockPath);
    }
  });

  test("a successful refresh that returns the SAME access token reports rotated=false at its real generation (#2887 review)", async () => {
    // Upstream may rotate only the refresh grant. The store commits G+1 either way, so a
    // caller that quarantines on rotated===false must fence on the RETURNED generation —
    // fencing on the one it rejected silently suppresses its own quarantine.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("same-bearer", {
      accessToken: "still-rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("same-bearer")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: "still-rejected",
      refresh_token: "grant-rotated",
      expires_in: 3600,
    })) as typeof fetch;

    try {
      const result = await forceRefreshCodexPoolToken("same-bearer", {
        rejectedGeneration: generation,
        rejectedAccessToken: "still-rejected",
      });
      expect(result.rotated).toBe(false);
      // The generation reported must be where the credential actually is, not where it was.
      expect(result.generation).toBe(readCodexAccountRecord("same-bearer")!.generation);
      expect(result.generation).toBe(generation + 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an ordinary joiner does not bump the generation a second time (#2887 review)", async () => {
    // The forced owner commits G+1 and hands its affinity forward to G+1. An ordinary
    // same-account joiner that re-writes the identical credential would move it to G+2 and
    // invalidate that handoff.
    const { forceRefreshCodexPoolToken, getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("double-bump", {
      accessToken: "rejected",
      refreshToken: "grant",
      // Expired, so the ordinary caller actually joins the flight instead of taking the
      // freshness shortcut — that shortcut is why an ordinary caller normally never sees
      // a 401-driven refresh at all.
      expiresAt: 0,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("double-bump")!.generation;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      // Same refresh grant retained, so an ordinary caller joins this very flight.
      return Response.json({ access_token: "rotated", refresh_token: "grant", expires_in: 3600 });
    }) as typeof fetch;

    try {
      const forced = forceRefreshCodexPoolToken("double-bump", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      await new Promise(resolve => setTimeout(resolve, 2));
      const ordinary = getValidCodexToken("double-bump");
      const [forcedResult, ordinaryResult] = await Promise.all([forced, ordinary]);

      expect(calls).toBe(1);
      expect(forcedResult.generation).toBe(generation + 1);
      expect(ordinaryResult.generation).toBe(generation + 1);
      expect(readCodexAccountRecord("double-bump")!.generation).toBe(generation + 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a bare invalid_grant is terminal, not transient (#2887 review)", async () => {
    // Upstream sends invalid_grant with no description. Classified "unknown" it reads as
    // transient, so a dead grant is never retired and every request repeats the refresh.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential, TokenRefreshError } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("dead-grant", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("dead-grant")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch;

    try {
      await forceRefreshCodexPoolToken("dead-grant", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      throw new Error("expected a TokenRefreshError");
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRefreshError);
      expect((error as InstanceType<typeof TokenRefreshError>).reason).toBe("revoked");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("nested error object with refresh_token_invalidated classifies as revoked", async () => {
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential, TokenRefreshError } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("invalidated-grant", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("invalidated-grant")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        {
          error: {
            message: "Your session has ended. Please log in again.",
            type: "invalid_request_error",
            param: null,
            code: "refresh_token_invalidated",
          },
        },
        { status: 401 },
      )) as typeof fetch;

    try {
      await forceRefreshCodexPoolToken("invalidated-grant", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      throw new Error("expected a TokenRefreshError");
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRefreshError);
      expect((error as InstanceType<typeof TokenRefreshError>).reason).toBe("revoked");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("nested error object with refresh_token_expired classifies as expired", async () => {
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential, TokenRefreshError } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("expired-grant", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("expired-grant")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        {
          error: {
            message: "The refresh token has expired.",
            type: "invalid_request_error",
            param: null,
            code: "refresh_token_expired",
          },
        },
        { status: 401 },
      )) as typeof fetch;

    try {
      await forceRefreshCodexPoolToken("expired-grant", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      throw new Error("expected a TokenRefreshError");
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRefreshError);
      expect((error as InstanceType<typeof TokenRefreshError>).reason).toBe("expired");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a replacement landing mid-refresh is not reported as this call's own lineage (#2887 review)", async () => {
    // `selfRefreshed` is what gates the affinity handoff. An external replacement must not
    // set it: that credential may be a different upstream identity, so inheriting the
    // rejected credential's thread bindings would silently move traffic onto it. Deriving
    // lineage from the stored record instead is tautological — the caller reads the same
    // record the check would re-read.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("external", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: 0,
      chatgptAccountId: "acc",
    });
    const rejectedGeneration = readCodexAccountRecord("external")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      // An operator re-authenticates while the token call is in flight.
      saveCodexAccountCredential("external", {
        accessToken: "external-access",
        refreshToken: "external-grant",
        expiresAt: Date.now() + 3600_000,
        chatgptAccountId: "acc",
      });
      return Response.json({ access_token: "rotated", refresh_token: "grant2", expires_in: 3600 });
    }) as typeof fetch;

    try {
      const result = await forceRefreshCodexPoolToken("external", {
        rejectedGeneration,
        rejectedAccessToken: "rejected",
      }).catch(error => error as Error);
      // Either the CAS is refused outright, or the replacement is returned without claiming
      // this call produced it. What must never happen is selfRefreshed on someone else's write.
      if (!(result instanceof Error)) {
        expect(result.selfRefreshed).toBe(false);
      }
      // The replacement survives regardless.
      expect(readCodexAccountRecord("external")!.credential!.accessToken).toBe("external-access");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a transient error merely mentioning invalid_grant stays transient (#2887 review 2)", async () => {
    // Matching the phrase anywhere in the combined code+description text would retire a
    // healthy account on an upstream blip — reintroducing the defect this path fixes.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential, TokenRefreshError } =
      await import("../../src/codex/account-store");
    saveCodexAccountCredential("blip", {
      accessToken: "rejected",
      refreshToken: "grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acc",
    });
    const generation = readCodexAccountRecord("blip")!.generation;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      error: "server_error",
      error_description: "upstream failed while validating invalid_grant handling",
    }, { status: 503 })) as typeof fetch;

    try {
      await forceRefreshCodexPoolToken("blip", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected",
      });
      throw new Error("expected a TokenRefreshError");
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRefreshError);
      expect((error as InstanceType<typeof TokenRefreshError>).reason).toBe("unknown");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a successful refresh advances an untouched dormant same-grant alias in the same write (#2892 gap 3)", async () => {
    const { getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    const expiresAt = 0;
    const shared = { refreshToken: "dormant-grant", expiresAt, chatgptAccountId: "acc" };
    // Owner drives the refresh. `dormant` is an untouched duplicate that never calls in — the
    // record the rotated grant used to skip, leaving it to send a dead grant on its next refresh.
    saveCodexAccountCredential("dormant-owner", { accessToken: "shared-old", ...shared });
    saveCodexAccountCredential("dormant-alias", { accessToken: "shared-old", ...shared });
    // Negative cases: each must be left strictly alone.
    saveCodexAccountCredential("alias-other-account", {
      accessToken: "shared-old",
      refreshToken: "dormant-grant",
      expiresAt,
      chatgptAccountId: "different-acc",
    });
    saveCodexAccountCredential("alias-moved-on", { accessToken: "already-newer", ...shared });
    saveCodexAccountCredential("alias-other-grant", {
      accessToken: "shared-old",
      refreshToken: "unrelated-grant",
      expiresAt,
      chatgptAccountId: "acc",
    });
    const aliasGeneration = readCodexAccountRecord("dormant-alias")!.generation;
    const otherAccountGeneration = readCodexAccountRecord("alias-other-account")!.generation;
    const movedOnGeneration = readCodexAccountRecord("alias-moved-on")!.generation;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: "rotated-access",
      refresh_token: "rotated-grant",
      expires_in: 3600,
    })) as typeof fetch;

    try {
      await getValidCodexToken("dormant-owner");

      const owner = readCodexAccountRecord("dormant-owner")!;
      expect(owner.credential).toMatchObject({ accessToken: "rotated-access", refreshToken: "rotated-grant" });

      // The dormant alias adopts the rotated credential WHOLE — access token, refresh token, and
      // expiry together — so its bumped generation still means "newer JWT", which is what the
      // plan-from-token fence reads it as.
      const alias = readCodexAccountRecord("dormant-alias")!;
      expect(alias.credential?.refreshToken).toBe("rotated-grant");
      expect(alias.credential?.accessToken).toBe("rotated-access");
      expect(alias.credential?.expiresAt).toBe(owner.credential!.expiresAt);
      expect(alias.credential?.chatgptAccountId).toBe("acc");
      expect(alias.generation).toBe(aliasGeneration + 1);
      expect(alias.refreshGrantFingerprint).toBe(owner.refreshGrantFingerprint);

      // A same-grant record on a DIFFERENT chatgpt account is not provably the same identity: a
      // fingerprint is sha256 of the refresh token and carries no identity claim.
      const otherAccount = readCodexAccountRecord("alias-other-account")!;
      expect(otherAccount.credential?.refreshToken).toBe("dormant-grant");
      expect(otherAccount.generation).toBe(otherAccountGeneration);

      // An alias whose access token already moved on must NOT be given a generation bump with a
      // stale JWT, and must not be handed back a possibly-rejected bearer.
      const movedOn = readCodexAccountRecord("alias-moved-on")!;
      expect(movedOn.credential?.accessToken).toBe("already-newer");
      expect(movedOn.credential?.refreshToken).toBe("dormant-grant");
      expect(movedOn.generation).toBe(movedOnGeneration);

      expect(readCodexAccountRecord("alias-other-grant")!.credential?.refreshToken).toBe("unrelated-grant");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a tombstoned same-grant record is not resurrected by grant propagation (#2892 gap 3)", async () => {
    const { getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential, tombstoneCodexAccount } =
      await import("../../src/codex/account-store");
    const shared = { accessToken: "tomb-old", refreshToken: "tomb-grant", expiresAt: 0, chatgptAccountId: "acc" };
    saveCodexAccountCredential("tomb-owner", { ...shared });
    saveCodexAccountCredential("tomb-deleted", { ...shared });
    tombstoneCodexAccount("tomb-deleted");

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: "tomb-new",
      refresh_token: "tomb-rotated",
      expires_in: 3600,
    })) as typeof fetch;
    try {
      await getValidCodexToken("tomb-owner");
      const deleted = readCodexAccountRecord("tomb-deleted")!;
      expect(deleted.deletedAt).toBeGreaterThan(0);
      expect(deleted.credential).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a TOKENFUL tombstone is not resurrected either, isolating the deletedAt guard (#2892 gap 3)", async () => {
    // The sibling test above cannot prove the `deletedAt` check is load-bearing: `tombstoneCodexAccount`
    // drops the credential, so the separate `!alias.credential` guard already skips that record and the
    // assertion passes with `deletedAt` removed. A tombstone that still CARRIES a credential is the only
    // shape that reaches the `deletedAt` check, and it is reachable — a store written by an older build,
    // or a tombstone raced by a concurrent save, produces exactly this record. `tokenful tombstone is
    // treated as absent` earlier in this file pins the same shape for the read path.
    const { getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    const shared = {
      accessToken: "tokenful-old",
      refreshToken: "tokenful-grant",
      expiresAt: 0,
      chatgptAccountId: "tokenful-acc",
    };
    saveCodexAccountCredential("tokenful-owner", { ...shared });
    const ownerGeneration = readCodexAccountRecord("tokenful-owner")!.generation;
    // Written directly: no public API produces a tombstone that retains its credential.
    writeFileSync(ACCOUNTS_PATH, JSON.stringify({
      "tokenful-owner": { credential: { ...shared }, generation: ownerGeneration },
      "tokenful-deleted": { credential: { ...shared }, generation: ownerGeneration, deletedAt: Date.now() },
    }, null, 2));

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: "tokenful-new",
      refresh_token: "tokenful-rotated",
      expires_in: 3600,
    })) as typeof fetch;
    try {
      await getValidCodexToken("tokenful-owner");
      // The owner rotated.
      expect(readCodexAccountRecord("tokenful-owner")!.credential!.refreshToken).toBe("tokenful-rotated");
      // The tombstone kept its stale grant and stayed deleted: propagation skipped it on `deletedAt`
      // alone, since its credential was present and every other eligibility field matched the owner.
      const deleted = readCodexAccountRecord("tokenful-deleted")!;
      expect(deleted.deletedAt).toBeGreaterThan(0);
      expect(deleted.credential!.refreshToken).toBe("tokenful-grant");
      expect(deleted.generation).toBe(ownerGeneration);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });


  test("a same-grant sibling on a DIFFERENT upstream identity is never adopted (#2892 review)", async () => {
    const { forceRefreshCodexPoolToken, getCodexAccountCredential, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    // Both records share one stored grant, but they claim different upstream accounts. Adoption
    // copies BOTH tokens, so treating a shared fingerprint as proof of identity would hand this
    // caller another account's credential.
    saveCodexAccountCredential("foreign-caller", {
      accessToken: "rejected-token",
      refreshToken: "foreign-grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acct-one",
    });
    saveCodexAccountCredential("foreign-sibling", {
      accessToken: "sibling-fresh",
      refreshToken: "foreign-grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acct-two",
    });
    const generation = readCodexAccountRecord("foreign-caller")!.generation;

    const originalFetch = globalThis.fetch;
    let tokenCalls = 0;
    globalThis.fetch = (async () => {
      tokenCalls += 1;
      return Response.json({ access_token: "own-new", refresh_token: "own-rotated", expires_in: 3600 });
    }) as typeof fetch;
    try {
      const result = await forceRefreshCodexPoolToken("foreign-caller", {
        rejectedGeneration: generation,
        rejectedAccessToken: "rejected-token",
      });
      // A real refresh must have run instead of adopting the foreign sibling.
      expect(tokenCalls).toBe(1);
      expect(result.accessToken).toBe("own-new");
      expect(getCodexAccountCredential("foreign-caller")?.accessToken).not.toBe("sibling-fresh");
      // The sibling is untouched: this path must not write to another identity's record.
      expect(getCodexAccountCredential("foreign-sibling")?.accessToken).toBe("sibling-fresh");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a propagated alias gets its own generation handoff from the shared flight (#5135 review)", async () => {
    // Thread-affinity entries are generation-fenced, and a dormant alias commits at its OWN
    // generation when it adopts the rotated credential. Handing off only the owner leaves the
    // alias's affinities at alias.generation - 1, where the exact-generation liveness check
    // fails them on the next request.
    const {
      getValidCodexToken,
      readCodexAccountRecord,
      registerCodexRefreshGenerationHandoff,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    const shared = { accessToken: "aff-old", refreshToken: "aff-grant", expiresAt: 0, chatgptAccountId: "acc" };
    saveCodexAccountCredential("aff-owner", { ...shared });
    saveCodexAccountCredential("aff-alias", { ...shared });
    const ownerGeneration = readCodexAccountRecord("aff-owner")!.generation;
    const aliasGeneration = readCodexAccountRecord("aff-alias")!.generation;

    const handoffs: Array<[string, number, number]> = [];
    const unregisterHandoff = registerCodexRefreshGenerationHandoff((...handoff) => handoffs.push(handoff));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: "aff-new",
      refresh_token: "aff-rotated",
      expires_in: 3600,
    })) as typeof fetch;

    try {
      await getValidCodexToken("aff-owner");

      expect(handoffs).toEqual([
        ["aff-owner", ownerGeneration, ownerGeneration + 1],
        ["aff-alias", aliasGeneration, aliasGeneration + 1],
      ]);
    } finally {
      unregisterHandoff();
      globalThis.fetch = originalFetch;
    }
  });

  test("a throwing handoff cannot fail the flight, starve other handoffs, or skip plan reconciliation (#5135 review)", async () => {
    // Handoffs run after the rotated credential is already persisted, so a listener failure
    // surfacing through the shared refreshPromise would report a refresh that never failed to
    // every surviving waiter — and would skip both the remaining listeners and the plan note.
    const {
      getValidCodexToken,
      readCodexAccountRecord,
      registerCodexRefreshGenerationHandoff,
      saveCodexAccountCredential,
    } = await import("../../src/codex/account-store");
    const { loadConfig, saveConfig } = await import("../../src/config");
    const { resetJwtPlanNotesForTests } = await import("../../src/codex/plan-from-token");
    resetJwtPlanNotesForTests();

    saveConfig({
      port: 10199,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [{ id: "fragile-flight", email: "fragile@example.test", plan: "plus", isMain: false }],
    });
    saveCodexAccountCredential("fragile-flight", {
      accessToken: planJwt("plus"),
      refreshToken: "fragile-grant",
      expiresAt: 0,
      chatgptAccountId: "acct-plan-flight",
    });
    const generation = readCodexAccountRecord("fragile-flight")!.generation;

    const handoffs: Array<[string, number, number]> = [];
    // Registered first so it runs first: the recording listener behind it must still fire.
    const unregisterThrowing = registerCodexRefreshGenerationHandoff(() => {
      throw new Error("listener exploded");
    });
    const unregisterRecording = registerCodexRefreshGenerationHandoff((...handoff) => handoffs.push(handoff));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      access_token: planJwt("pro"),
      refresh_token: "fragile-rotated",
      expires_in: 3600,
    })) as typeof fetch;

    try {
      const result = await getValidCodexToken("fragile-flight");

      expect(result.accessToken).toBe(planJwt("pro"));
      expect(readCodexAccountRecord("fragile-flight")!.credential?.refreshToken).toBe("fragile-rotated");
      expect(handoffs).toEqual([["fragile-flight", generation, generation + 1]]);
      // Plan reconciliation sits behind the handoffs in the same settlement and must still run.
      expect(loadConfig().codexAccounts?.[0]?.plan).toBe("pro");
      expect(loadConfig().codexAccounts?.[0]?.planSource).toBe("jwt");
    } finally {
      unregisterThrowing();
      unregisterRecording();
      warn.mockRestore();
      globalThis.fetch = originalFetch;
      resetJwtPlanNotesForTests();
    }
  });

});

describe("shared refresh flight plan reconciliation (#2892 gap 2 follow-up)", () => {
  beforeEach(() => { installScratchHome(); });
  afterEach(async () => { await removeScratchHome(); });

  test("an aborted owner still reconciles the refreshed plan for the shared flight", async () => {
    // The flight deliberately outlives the caller that opened it, so plan reconciliation
    // must not hang off that caller's wait: a rotated token carrying a NEW
    // chatgpt_plan_type would otherwise commit while codexAccounts[].plan stayed stale
    // for the rest of the process, skewing plan-selected quota projection.
    const { forceRefreshCodexPoolToken, readCodexAccountRecord, saveCodexAccountCredential } =
      await import("../../src/codex/account-store");
    const { loadConfig, saveConfig } = await import("../../src/config");
    const { resetJwtPlanNotesForTests } = await import("../../src/codex/plan-from-token");
    resetJwtPlanNotesForTests();

    saveConfig({
      port: 10199,
      providers: {},
      defaultProvider: "openai",
      codexAccounts: [{ id: "plan-flight", email: "flight@example.test", plan: "plus", isMain: false }],
    });
    saveCodexAccountCredential("plan-flight", {
      accessToken: planJwt("plus"),
      refreshToken: "plan-grant",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acct-plan-flight",
    });
    const generation = readCodexAccountRecord("plan-flight")!.generation;

    const originalFetch = globalThis.fetch;
    let releaseFetch: (() => void) | undefined;
    const fetchStarted = new Promise<void>(resolve => {
      globalThis.fetch = (async () => {
        resolve();
        await new Promise<void>(release => { releaseFetch = release; });
        return Response.json({
          access_token: planJwt("pro"),
          refresh_token: "plan-grant2",
          expires_in: 3600,
        });
      }) as typeof fetch;
    });

    try {
      const owner = new AbortController();
      const ownerCall = forceRefreshCodexPoolToken("plan-flight", {
        rejectedGeneration: generation,
        rejectedAccessToken: planJwt("plus"),
        signal: owner.signal,
      });
      await fetchStarted;
      owner.abort(new Error("client disconnected"));
      await expect(ownerCall).rejects.toThrow("client disconnected");

      releaseFetch?.();
      // The flight is detached from every caller now, so there is nothing to await. Poll
      // for the persisted outcome under a deadline instead of a fixed delay: a fixed
      // sleep can pass before the flight commits on a loaded worker and let teardown race
      // unfinished work, and it never proves the reconciliation actually ran.
      const deadline = Date.now() + 5_000;
      let persisted = loadConfig().codexAccounts?.[0];
      while ((persisted?.plan !== "pro" || persisted?.planSource !== "jwt") && Date.now() < deadline) {
        await Bun.sleep(10);
        persisted = loadConfig().codexAccounts?.[0];
      }

      expect(persisted?.plan).toBe("pro");
      expect(persisted?.planSource).toBe("jwt");
      expect(readCodexAccountRecord("plan-flight")!.credential!.accessToken).toBe(planJwt("pro"));
    } finally {
      globalThis.fetch = originalFetch;
      resetJwtPlanNotesForTests();
    }
  });

  test("records with EMPTY account ids are never treated as the same identity (#2892 review)", async () => {
    const { CodexCredentialUnavailableError, getValidCodexToken, readCodexAccountRecord } =
      await import("../../src/codex/account-store");
    // Grant fingerprint, access token and expiry all match, and both ids are "". Two empty strings
    // compare equal but prove nothing about which upstream account either record was meant to use,
    // so propagation must fail closed rather than write a credential into an unidentified record.
    const shared = { accessToken: "anon-old", refreshToken: "anon-grant", expiresAt: 0, chatgptAccountId: "" };
    const stored = JSON.stringify({ "anon-owner": { credential: shared, generation: 1 },
      "anon-alias": { credential: shared, generation: 2 } });
    writeFileSync(ACCOUNTS_PATH, stored);

    const originalFetch = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = (async () => { sends += 1; throw new Error("invalid identity must not refresh"); }) as typeof fetch;
    try {
      // Neither unidentified record is admitted; no refresh or propagation can start.
      for (const id of ["anon-owner", "anon-alias"]) {
        expect(readCodexAccountRecord(id)).toBeNull();
        await expect(getValidCodexToken(id)).rejects.toBeInstanceOf(CodexCredentialUnavailableError);
      }
      expect(sends).toBe(0);
      // Both credentials and generations remain byte-identical on disk.
      expect(fs.readFileSync(ACCOUNTS_PATH, "utf8")).toBe(stored);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});

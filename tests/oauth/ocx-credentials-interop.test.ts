import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  readCodexAccountRecord,
  refreshGrantFingerprintForToken,
  removeCodexAccountCredential,
  saveCodexAccountCredential,
} from "../../src/codex/account-store";
import { credentialGrant, credentialIdentity } from "../../src/oauth/credential-protocol/grant";
import { acquireCredentialLease } from "../../src/oauth/credential-protocol/lease";
import { CHATGPT_CREDENTIAL_ISSUER, credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { recoverCredentialRecords } from "../../src/oauth/credential-protocol/recovery";
import { isCredentialGrantRetired } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord, readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { credentialStores } from "../../src/oauth/credential-stores";
import { credentialGeneration, listAccounts, removeAccount, saveCredential } from "../../src/oauth/store";
import { usedTokenDigest } from "../../src/oauth/used-token-pause";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

describe.skipIf(skipped)("ocx-credentials TS <-> Rust cross-engine interop and crash recovery", () => {
  const savedHome = process.env.OPENCODEX_HOME;
  let interopBin = "";
  let tempHomes: string[] = [];

  const runRust = (payload: Record<string, unknown>): Record<string, unknown> => {
    const result = Bun.spawnSync([interopBin], {
      stdin: Buffer.from(JSON.stringify(payload) + "\n", "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const parsed = JSON.parse(result.stdout.toString().trim()) as { ok: boolean; value?: Record<string, unknown>; error?: string };
    expect(parsed.ok, parsed.error ?? "rust interop error").toBe(true);
    return parsed.value!;
  };

  const makeHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cred-interop-"));
    tempHomes.push(dir);
    process.env.OPENCODEX_HOME = dir;
    return dir;
  };

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "ocx-credentials", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "wal_interop"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 180_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    interopBin = join(root, "debug", "examples", `wal_interop${suffix}`);
  }, 180_000);

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = savedHome;
    for (const dir of tempHomes.splice(0)) {
      await removeTreeAfterBackgroundWork(dir);
    }
  });

  test("matches TS grant, identity, used-token digest, codex fingerprint, and auth credentialGeneration hashes bit-for-bit", () => {
    const issuer = credentialProviderPolicy("kimi").issuer;
    const refresh = "rt-parity-check-001";
    const access = "at-parity-check-001";
    const expires = 1_765_432_100_000;
    const account = "acct-parity-42";

    const rustSimple = runRust({ cmd: "hashes", issuer, refresh, access, expires, account });
    expect(rustSimple.grant).toBe(credentialGrant(issuer, refresh));
    expect(rustSimple.identity).toBe(credentialIdentity(issuer, account));
    expect(rustSimple.usedTokenDigest).toBe(usedTokenDigest(refresh));
    expect(rustSimple.codexFingerprint).toBe(refreshGrantFingerprintForToken(refresh));
    expect(rustSimple.authGeneration).toBe(credentialGeneration({ refresh, access, expires }));

    const workbuddy = { uid: "u1", domain: "corp.example", enterpriseId: "ent-1", refreshExpiresAt: 1_800_000_000_000 };
    const m365 = {
      cookie: "OhpAuth=tok",
      accountId: "11111111-1111-1111-1111-111111111111@22222222-2222-2222-2222-222222222222",
      roster: [{ id: "GPT_5", name: "GPT 5", input_modalities: ["text", "image"], m365_disabled: false }],
    };
    const rustComplex = runRust({
      cmd: "hashes",
      issuer,
      refresh,
      access,
      expires,
      account,
      workbuddy: { ...workbuddy, unknownExtraKey: "must-be-ignored" },
      m365: { ...m365, unknownM365Key: 123 },
      githubCopilotHost: "github.com",
    });
    expect(rustComplex.authGeneration).toBe(credentialGeneration({
      refresh,
      access,
      expires,
      workbuddy,
      m365,
      githubCopilotHost: "github.com",
    }));
  });

  test("TS writes rotated WAL and crashes before auth.json/codex-accounts.json save -> Rust recovers with 0 lost tokens and preserves unknown fields", async () => {
    const home = makeHome();
    await saveCredential("kimi", { refresh: "rt-ts-1", access: "at-ts-1", expires: 1000, accountId: "user-ts-1" });
    const kimiAcc = listAccounts("kimi")[0]!;
    // Inject unknown JSON field into auth.json to verify Rust preserves it during recovery.
    const authPath = join(home, "auth.json");
    const rawAuth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    rawAuth.futureExtension = { preserved: true };
    writeFileSync(authPath, JSON.stringify(rawAuth, null, 2) + "\n");

    const kimiIssuer = credentialProviderPolicy("kimi").issuer;
    const kimiGrant = credentialGrant(kimiIssuer, "rt-ts-1");
    createCredentialRecord({
      v: 1,
      state: "rotated",
      attempt: "11111111-1111-4111-8111-111111111111",
      engine: "ts",
      epoch: 1,
      issuer: kimiIssuer,
      baseGrant: kimiGrant,
      startedAt: Date.now(),
      targets: [{
        store: "auth",
        provider: "kimi",
        account: kimiAcc.id,
        ...(kimiAcc.loginId ? { loginId: kimiAcc.loginId } : {}),
        baseGen: credentialGeneration(kimiAcc.credential),
        identity: credentialIdentity(kimiIssuer, "user-ts-1"),
      }],
      next: { refresh: "rt-ts-2", access: "at-ts-2", expires: 2_000_000_000_000, partial: false },
    }, home);

    const codexGen = saveCodexAccountCredential("pool-ts-1", {
      accessToken: "cat-ts-1",
      refreshToken: "crt-ts-1",
      expiresAt: 1000,
      chatgptAccountId: "org-ts-1",
    });
    const codexGrant = credentialGrant(CHATGPT_CREDENTIAL_ISSUER, "crt-ts-1");
    createCredentialRecord({
      v: 1,
      state: "rotated",
      attempt: "22222222-2222-4222-8222-222222222222",
      engine: "ts",
      epoch: 1,
      issuer: CHATGPT_CREDENTIAL_ISSUER,
      baseGrant: codexGrant,
      startedAt: Date.now(),
      targets: [{
        store: "codex",
        provider: "chatgpt",
        account: "pool-ts-1",
        baseGen: codexGen,
        identity: credentialIdentity(CHATGPT_CREDENTIAL_ISSUER, "org-ts-1"),
      }],
      next: { refresh: "crt-ts-2", access: "cat-ts-2", expires: 2_500_000_000_000, partial: false },
    }, home);

    runRust({ cmd: "claim_ownership", home, engine: "rust", generation: 1 });
    const summary = runRust({ cmd: "recover_all", home, engine: "rust", generation: 1 });
    expect(summary).toEqual({ settled: 2, held: 0, blocked: 0, busy: 0 });

    const recoveredKimi = listAccounts("kimi")[0]!;
    expect(recoveredKimi.credential.refresh).toBe("rt-ts-2");
    expect(recoveredKimi.credential.access).toBe("at-ts-2");
    expect(JSON.parse(readFileSync(authPath, "utf8")).futureExtension).toEqual({ preserved: true });
    expect(readCredentialRecord(kimiGrant, home).kind).toBe("absent");
    expect(isCredentialGrantRetired(kimiGrant, home)).toBe(true);

    const recoveredCodex = readCodexAccountRecord("pool-ts-1");
    expect(recoveredCodex?.generation).toBe(codexGen + 1);
    expect(recoveredCodex?.credential?.refreshToken).toBe("crt-ts-2");
    expect(recoveredCodex?.credential?.accessToken).toBe("cat-ts-2");
    expect(readCredentialRecord(codexGrant, home).kind).toBe("absent");
    expect(isCredentialGrantRetired(codexGrant, home)).toBe(true);
  });

  test("Rust crashes at Step 5 (dispatched), Step 7 (rotated), and Step 8 (post-commit) -> TS OCP1 recovers cleanly with 0 lost tokens", async () => {
    const home = makeHome();
    runRust({ cmd: "claim_ownership", home, engine: "rust", generation: 1 });

    // 1) Rust crashes at Step 7 (rotated WAL on disk, auth.json still has old token) -> TS recovers new token.
    await saveCredential("kimi", { refresh: "rt-rust-step7-1", access: "at-1", expires: 1000, accountId: "user-r1" });
    const acc1 = listAccounts("kimi")[0]!;
    const crash7 = runRust({
      cmd: "crash_after_step",
      home,
      store: "auth",
      provider: "kimi",
      account: acc1.id,
      staleRefresh: "rt-rust-step7-1",
      step: 7,
      newRefresh: "rt-rust-step7-2",
      newAccess: "at-rust-step7-2",
      newExpires: 3_000_000_000_000,
    });
    expect(crash7.crashedAt).toBe(7);
    expect(listAccounts("kimi")[0]!.credential.refresh).toBe("rt-rust-step7-1");

    const tsRecovery = await recoverCredentialRecords(credentialStores(), home);
    expect(tsRecovery.settled).toBe(1);
    expect(tsRecovery.blocked).toBe(0);
    expect(listAccounts("kimi")[0]!.credential.refresh).toBe("rt-rust-step7-2");
    expect(listAccounts("kimi")[0]!.credential.access).toBe("at-rust-step7-2");
    expect(readCredentialRecord(String(crash7.grant), home).kind).toBe("absent");
    expect(isCredentialGrantRetired(String(crash7.grant), home)).toBe(true);

    // 2) Rust crashes at Step 5 (dispatched WAL on disk) -> TS holds/blocks token without resending.
    const crash5 = runRust({
      cmd: "crash_after_step",
      home,
      store: "auth",
      provider: "kimi",
      account: acc1.id,
      staleRefresh: "rt-rust-step7-2",
      step: 5,
    });
    expect(crash5.crashedAt).toBe(5);
    const tsRecovery5 = await recoverCredentialRecords(credentialStores(), home);
    expect(tsRecovery5.held).toBe(1);
    const read5 = readCredentialRecord(String(crash5.grant), home);
    expect(read5.kind).toBe("record");
    if (read5.kind === "record") expect(read5.record.state).toBe("unknown");

    // 3) Rust crashes at Step 8 (codex-accounts.json committed, WAL not yet deleted) -> TS deletes WAL idempotently.
    const cGen = saveCodexAccountCredential("pool-r8", {
      accessToken: "cat-r8-1",
      refreshToken: "crt-r8-1",
      expiresAt: 1000,
      chatgptAccountId: "org-r8",
    });
    const crash8 = runRust({
      cmd: "crash_after_step",
      home,
      store: "codex",
      provider: "chatgpt",
      account: "pool-r8",
      staleRefresh: "crt-r8-1",
      step: 8,
      newRefresh: "crt-r8-2",
      newAccess: "cat-r8-2",
      newExpires: 4_000_000_000_000,
    });
    expect(crash8.crashedAt).toBe(8);
    expect(readCodexAccountRecord("pool-r8")?.generation).toBe(cGen + 1);
    expect(readCodexAccountRecord("pool-r8")?.credential?.refreshToken).toBe("crt-r8-2");
    expect(readCredentialRecord(String(crash8.grant), home).kind).toBe("record");

    const tsRecovery8 = await recoverCredentialRecords(credentialStores(), home, CHATGPT_CREDENTIAL_ISSUER);
    expect(tsRecovery8.settled).toBe(1);
    expect(readCredentialRecord(String(crash8.grant), home).kind).toBe("absent");
    expect(readCodexAccountRecord("pool-r8")?.credential?.refreshToken).toBe("crt-r8-2");
  });

  test("cross-engine crash after Step 7 + TS logout -> Rust recovery never resurrects logged-out auth or codex accounts", async () => {
    const home = makeHome();
    runRust({ cmd: "claim_ownership", home, engine: "rust", generation: 1 });

    await saveCredential("kimi", { refresh: "rt-del-auth-1", access: "at-1", expires: 1000, accountId: "user-del" });
    const acc = listAccounts("kimi")[0]!;
    saveCodexAccountCredential("pool-del", {
      accessToken: "cat-del-1",
      refreshToken: "crt-del-1",
      expiresAt: 1000,
      chatgptAccountId: "org-del",
    });

    const crashAuth = runRust({
      cmd: "crash_after_step",
      home,
      store: "auth",
      provider: "kimi",
      account: acc.id,
      staleRefresh: "rt-del-auth-1",
      step: 7,
      newRefresh: "rt-del-auth-2",
      newAccess: "at-2",
      newExpires: 5_000_000_000_000,
    });
    const crashCodex = runRust({
      cmd: "crash_after_step",
      home,
      store: "codex",
      provider: "chatgpt",
      account: "pool-del",
      staleRefresh: "crt-del-1",
      step: 7,
      newRefresh: "crt-del-2",
      newAccess: "cat-2",
      newExpires: 5_000_000_000_000,
    });

    // TS logs out both accounts before recovery runs.
    await removeAccount("kimi", acc.id);
    removeCodexAccountCredential("pool-del");

    const summary = runRust({ cmd: "recover_all", home, engine: "rust", generation: 1 });
    expect(summary).toEqual({ settled: 2, held: 0, blocked: 0, busy: 0 });
    expect(listAccounts("kimi")).toHaveLength(0);
    expect(readCodexAccountRecord("pool-del")?.deletedAt).toBeDefined();
    expect(readCodexAccountRecord("pool-del")?.credential).toBeUndefined();
    expect(readCredentialRecord(String(crashAuth.grant), home).kind).toBe("absent");
    expect(readCredentialRecord(String(crashCodex.grant), home).kind).toBe("absent");
  });

  test("TS credential-lease SQLite lock blocks Rust recovery cleanly as busy without stealing", async () => {
    const home = makeHome();
    await saveCredential("kimi", { refresh: "rt-busy-1", access: "at-1", expires: 1000, accountId: "user-busy" });
    const acc = listAccounts("kimi")[0]!;
    const issuer = credentialProviderPolicy("kimi").issuer;
    const grant = credentialGrant(issuer, "rt-busy-1");
    createCredentialRecord({
      v: 1,
      state: "rotated",
      attempt: "33333333-3333-4333-8333-333333333333",
      engine: "ts",
      epoch: 1,
      issuer,
      baseGrant: grant,
      startedAt: Date.now(),
      targets: [{
        store: "auth",
        provider: "kimi",
        account: acc.id,
        ...(acc.loginId ? { loginId: acc.loginId } : {}),
        baseGen: credentialGeneration(acc.credential),
      }],
      next: { refresh: "rt-busy-2", access: "at-2", expires: 6_000_000_000_000, partial: false },
    }, home);

    runRust({ cmd: "claim_ownership", home, engine: "rust", generation: 1 });
    const lease = await acquireCredentialLease(grant, { home, waitMs: 0 });
    try {
      const busySummary = runRust({ cmd: "recover_all", home, engine: "rust", generation: 1 });
      expect(busySummary).toEqual({ settled: 0, held: 0, blocked: 0, busy: 1 });
      expect(listAccounts("kimi")[0]!.credential.refresh).toBe("rt-busy-1");
    } finally {
      lease.release();
    }

    const settledSummary = runRust({ cmd: "recover_all", home, engine: "rust", generation: 1 });
    expect(settledSummary).toEqual({ settled: 1, held: 0, blocked: 0, busy: 0 });
    expect(listAccounts("kimi")[0]!.credential.refresh).toBe("rt-busy-2");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubItemDeleteBlockedError,
  HubMissingSecretRefError,
  HubSecretLeakError,
  HubSecretsCorruptError,
  HubStoreValidationError,
  createHubItem,
  createHubItemWithSecrets,
  createVerifiedOcxDbBackup,
  deleteHubItemWithSecrets,
  gcOrphanHubSecretsForDb,
  getHubItem,
  getHubSecret,
  hubRecoveryPathForHome,
  hubSecretsPathForHome,
  isValidHubSecretRef,
  ocxDbBackupDirForHome,
  ocxDbPathForHome,
  openOcxDb,
  putHubSecret,
  readHubSecretsFile,
  resolveHubSecrets,
  syncHubRecoveryFileFromDb,
  updateHubItemWithSecrets,
  upsertHubTarget,
} from "../../src/index";
import { StateStoreForwardFormatError } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-secrets-")));
});

afterEach(() => {
  if (home) removeTreeWithRetry(home);
});

describe("hub secret isolation", () => {
  test("mints fresh immutable secret_ref per value with 0600 permissions and rejects symlinks and newer formats", () => {
    const refA = putHubSecret(home, "planted_secret_val_1", { label: "api_key", nowUnixMs: 1700000000001 });
    const refB = putHubSecret(home, "planted_secret_val_1", { label: "api_key", nowUnixMs: 1700000000002 });
    expect(isValidHubSecretRef(refA)).toBe(true);
    expect(isValidHubSecretRef(refB)).toBe(true);
    expect(refA).not.toBe(refB);
    expect(getHubSecret(home, refA)).toBe("planted_secret_val_1");
    expect(getHubSecret(home, refB)).toBe("planted_secret_val_1");

    const secretsPath = hubSecretsPathForHome(home);
    if (process.platform !== "win32") {
      expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    }

    const forwardHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-secrets-fwd-")));
    try {
      const fwdPath = hubSecretsPathForHome(forwardHome);
      const fwdBody = JSON.stringify({ version: 9, entries: {} });
      writeFileSync(fwdPath, fwdBody);
      expect(() => readHubSecretsFile(forwardHome)).toThrow(StateStoreForwardFormatError);
      expect(() => putHubSecret(forwardHome, "x")).toThrow(StateStoreForwardFormatError);
      expect(readFileSync(fwdPath, "utf8")).toBe(fwdBody);

      const minReaderBody = JSON.stringify({ version: 1, minReader: 4, entries: {} });
      writeFileSync(fwdPath, minReaderBody);
      expect(() => readHubSecretsFile(forwardHome)).toThrow(StateStoreForwardFormatError);
      expect(() => putHubSecret(forwardHome, "x")).toThrow(StateStoreForwardFormatError);
      expect(readFileSync(fwdPath, "utf8")).toBe(minReaderBody);
    } finally {
      removeTreeWithRetry(forwardHome);
    }

    const symlinkHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-secrets-sym-")));
    try {
      const target = join(symlinkHome, "outside.json");
      writeFileSync(target, JSON.stringify({ version: 1, entries: {} }));
      symlinkSync(target, hubSecretsPathForHome(symlinkHome));
      expect(() => readHubSecretsFile(symlinkHome)).toThrow(HubSecretsCorruptError);
      expect(() => putHubSecret(symlinkHome, "secret")).toThrow(HubSecretsCorruptError);
    } finally {
      removeTreeWithRetry(symlinkHome);
    }
  });

  test("enforces secret-first write order, db-first delete order, startup orphan GC, and missing-ref fail-closed", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });

    let secretExistedBeforeDbWrite = false;
    let dbMissingBeforeDbWrite = false;
    const created = createHubItemWithSecrets(handle, home, {
      id: "mcp-github",
      kind: "mcp_server",
      name: "github",
      secrets: { GITHUB_TOKEN: "ocx_fake_gh_token_0011223344556677" },
      buildSpec: refs => ({ command: "npx", envRefs: refs }),
      nowUnixMs: 1700000001000,
      onBeforeDbWrite: refs => {
        const tokenRef = refs.GITHUB_TOKEN!;
        secretExistedBeforeDbWrite = getHubSecret(home, tokenRef) === "ocx_fake_gh_token_0011223344556677";
        dbMissingBeforeDbWrite = getHubItem(handle, "mcp-github") === null;
      },
    });
    expect(secretExistedBeforeDbWrite).toBe(true);
    expect(dbMissingBeforeDbWrite).toBe(true);

    const firstRef = created.mintedRefs.GITHUB_TOKEN!;
    expect(created.item.secretRefs).toEqual([firstRef]);

    // Simulate failed DB write after secret-first write: orphan GC must clean up the unreferenced ref.
    let orphanRefFromCrash = "";
    expect(() =>
      createHubItemWithSecrets(handle, home, {
        id: "mcp-dup",
        kind: "mcp_server",
        name: "github",
        secrets: { GITHUB_TOKEN: "ocx_fake_crash_secret_aabbccddeeff" },
        buildSpec: refs => ({ command: "npx", envRefs: refs }),
        onBeforeDbWrite: refs => {
          orphanRefFromCrash = refs.GITHUB_TOKEN!;
        },
      }),
    ).toThrow();
    expect(getHubSecret(home, orphanRefFromCrash)).toBe("ocx_fake_crash_secret_aabbccddeeff");
    const gcAfterCrash = gcOrphanHubSecretsForDb(handle, home);
    expect(gcAfterCrash.removedRefs).toEqual([orphanRefFromCrash]);
    expect(gcAfterCrash.retainedCount).toBe(1);
    expect(gcAfterCrash.wroteFile).toBe(true);
    expect(() => getHubSecret(home, orphanRefFromCrash)).toThrow(HubMissingSecretRefError);

    // Rotation mints a brand-new immutable ref and deletes the old ref only after DB commit.
    const rotated = updateHubItemWithSecrets(handle, home, "mcp-github", {
      secrets: { GITHUB_TOKEN: "ocx_fake_gh_rotated_9988776655443322" },
      buildSpec: refs => ({ command: "npx", envRefs: refs }),
      nowUnixMs: 1700000002000,
    });
    const secondRef = rotated.mintedRefs.GITHUB_TOKEN!;
    expect(secondRef).not.toBe(firstRef);
    expect(rotated.deletedSecretRefs).toEqual([firstRef]);
    expect(getHubSecret(home, secondRef)).toBe("ocx_fake_gh_rotated_9988776655443322");
    expect(() => resolveHubSecrets(home, [firstRef])).toThrow(HubMissingSecretRefError);

    // Blocked delete must leave BOTH ocx.db and hub-secrets.json untouched.
    upsertHubTarget(handle, {
      itemId: "mcp-github",
      clientId: "claude-code",
      targetPath: "/tmp/claude.json",
      targetKey: "github",
      desiredEnabled: true,
      state: "applied",
      writtenSha256: "sha-applied-1",
    });
    expect(() => deleteHubItemWithSecrets(handle, home, "mcp-github")).toThrow(HubItemDeleteBlockedError);
    expect(getHubSecret(home, secondRef)).toBe("ocx_fake_gh_rotated_9988776655443322");

    // Once target is disabled and absent, delete removes ocx.db FIRST, then hub-secrets.json.
    upsertHubTarget(handle, {
      itemId: "mcp-github",
      clientId: "claude-code",
      targetPath: "/tmp/claude.json",
      targetKey: "github",
      desiredEnabled: false,
      state: "absent",
      writtenSha256: null,
    });
    let dbDeletedBeforeSecretDelete = false;
    let secretStillPresentBeforeSecretDelete = false;
    const deleted = deleteHubItemWithSecrets(handle, home, "mcp-github", {
      onBeforeSecretDelete: () => {
        dbDeletedBeforeSecretDelete = getHubItem(handle, "mcp-github") === null;
        secretStillPresentBeforeSecretDelete = getHubSecret(home, secondRef) === "ocx_fake_gh_rotated_9988776655443322";
      },
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.deletedSecretRefs).toEqual([secondRef]);
    expect(dbDeletedBeforeSecretDelete).toBe(true);
    expect(secretStillPresentBeforeSecretDelete).toBe(true);
    expect(() => getHubSecret(home, secondRef)).toThrow(HubMissingSecretRefError);

    // Startup GC is a no-op when no orphans remain.
    const noopGc = gcOrphanHubSecretsForDb(handle, home);
    expect(noopGc).toEqual({ removedRefs: [], retainedCount: 0, wroteFile: false });
    handle.close();
  });

  test("planted fake secrets never appear in ocx.db, -wal, backups, or hub-recovery.json (0 occurrences)", () => {
    const plantedSecrets = [
      "ocx_planted_secret_alpha_9f8e7d6c5b4a3210",
      "ocx_planted_secret_beta_1234567890abcdef",
      "ocx_planted_secret_gamma_fedcba0987654321",
    ];
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });

    // Plaintext leak guardrail rejects escaped multiline/quoted secrets in spec and metadata fields.
    const multilineSecret = "-----BEGIN TEST-----\nline\"with\\escapes\n-----END TEST-----";
    expect(() =>
      createHubItemWithSecrets(handle, home, {
        id: "leak-attempt",
        kind: "mcp_server",
        name: "bad",
        secrets: { API_KEY: plantedSecrets[0]! },
        buildSpec: () => ({ leaked: plantedSecrets[0]! }),
      }),
    ).toThrow(HubSecretLeakError);
    expect(() =>
      createHubItemWithSecrets(handle, home, {
        id: "leak-escaped",
        kind: "mcp_server",
        name: "bad-escaped",
        secrets: { PEM: multilineSecret },
        buildSpec: () => ({ leaked: multilineSecret }),
      }),
    ).toThrow(HubSecretLeakError);
    expect(() =>
      createHubItemWithSecrets(handle, home, {
        id: "leak-desc",
        kind: "mcp_server",
        name: "bad-desc",
        description: `contains ${plantedSecrets[0]!}`,
        secrets: { API_KEY: plantedSecrets[0]! },
        buildSpec: refs => ({ env: refs }),
      }),
    ).toThrow(HubSecretLeakError);

    const created = createHubItemWithSecrets(handle, home, {
      id: "mcp-secret-test",
      kind: "mcp_server",
      name: "linear",
      secrets: {
        PRIMARY_TOKEN: plantedSecrets[0]!,
        SECONDARY_TOKEN: plantedSecrets[1]!,
      },
      buildSpec: refs => ({
        command: "npx",
        args: ["-y", "linear-mcp"],
        env: { PRIMARY_TOKEN: refs.PRIMARY_TOKEN, SECONDARY_TOKEN: refs.SECONDARY_TOKEN },
      }),
      nowUnixMs: 1700000010000,
    });

    // Updating metadata with empty secrets:{} preserves live secrets; secrets without buildSpec fails closed.
    const metadataOnly = updateHubItemWithSecrets(handle, home, created.item.id, {
      description: "updated description",
      secrets: {},
      nowUnixMs: 1700000010200,
    });
    expect(metadataOnly.deletedSecretRefs).toEqual([]);
    expect(metadataOnly.item.secretRefs).toEqual(created.item.secretRefs);
    expect(getHubSecret(home, created.mintedRefs.PRIMARY_TOKEN!)).toBe(plantedSecrets[0]!);

    expect(() =>
      updateHubItemWithSecrets(handle, home, created.item.id, {
        secrets: { PRIMARY_TOKEN: "should-not-commit" },
      }),
    ).toThrow(HubStoreValidationError);
    expect(getHubSecret(home, created.mintedRefs.PRIMARY_TOKEN!)).toBe(plantedSecrets[0]!);

    // Cross-item secret_ref aliasing is rejected on create and update.
    expect(() =>
      createHubItem(handle, {
        id: "aliasing-item",
        kind: "mcp_server",
        name: "aliased",
        spec: { env: { TOKEN: created.mintedRefs.PRIMARY_TOKEN } },
        secretRefs: [created.mintedRefs.PRIMARY_TOKEN!],
      }),
    ).toThrow(HubStoreValidationError);
    const otherItem = createHubItem(handle, {
      id: "other-item",
      kind: "mcp_server",
      name: "other",
      spec: {},
    });
    expect(() =>
      updateHubItemWithSecrets(handle, home, otherItem.id, {
        keepSecretRefs: [created.mintedRefs.PRIMARY_TOKEN!],
      }),
    ).toThrow(HubStoreValidationError);

    updateHubItemWithSecrets(handle, home, created.item.id, {
      secrets: { PRIMARY_TOKEN: plantedSecrets[2]! },
      keepSecretRefs: [created.mintedRefs.SECONDARY_TOKEN!],
      buildSpec: refs => ({
        command: "npx",
        args: ["-y", "linear-mcp"],
        env: {
          PRIMARY_TOKEN: refs.PRIMARY_TOKEN,
          SECONDARY_TOKEN: created.mintedRefs.SECONDARY_TOKEN,
        },
      }),
      nowUnixMs: 1700000010500,
    });

    upsertHubTarget(handle, {
      itemId: created.item.id,
      clientId: "cursor",
      targetPath: "/tmp/cursor/mcp.json",
      targetKey: "linear",
      desiredEnabled: true,
      state: "applied",
      writtenSha256: "sha-cursor-linear-1",
      fenceMarker: null,
      nowUnixMs: 1700000010600,
    });

    syncHubRecoveryFileFromDb(handle, home, 1700000010700);
    createVerifiedOcxDbBackup(handle, { fromVersion: 2, toVersion: 2, nowUnixMs: 1700000010800 });

    // Scan live WAL, main DB, all DB backups, and hub-recovery.json BEFORE closing (so WAL is populated).
    const pathsToScan: string[] = [
      dbPath,
      `${dbPath}-wal`,
      hubRecoveryPathForHome(home),
    ];
    const backupDir = ocxDbBackupDirForHome(home);
    for (const file of readdirSync(backupDir)) {
      pathsToScan.push(join(backupDir, file));
    }

    for (const filePath of pathsToScan) {
      if (!existsSync(filePath)) continue;
      const bytes = readFileSync(filePath);
      for (const secret of plantedSecrets) {
        expect(bytes.includes(Buffer.from(secret, "utf8")), `${filePath} must not contain planted secret`).toBe(false);
      }
    }

    // Confirm the active secrets ARE stored in hub-secrets.json (proving the scan isn't vacuous).
    const secretsText = readFileSync(hubSecretsPathForHome(home), "utf8");
    expect(secretsText).toContain(plantedSecrets[1]!);
    expect(secretsText).toContain(plantedSecrets[2]!);
    expect(secretsText).not.toContain(plantedSecrets[0]!);

    handle.close();
  });
});

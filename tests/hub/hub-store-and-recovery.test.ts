import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_TARGET_STATES,
  HubItemDeleteBlockedError,
  HubStoreValidationError,
  canSafelyRemoveFromRecoveryEntry,
  createHubItem,
  deleteHubItem,
  deleteHubTarget,
  getHubItem,
  getHubItemByKindAndName,
  getHubTarget,
  hubRecoveryPathForHome,
  listHubItems,
  listHubTargets,
  ocxDbPathForHome,
  openOcxDb,
  readHubRecoveryFile,
  removeHubRecoveryEntry,
  syncHubRecoveryFileFromDb,
  updateHubItem,
  upsertHubRecoveryEntry,
  upsertHubTarget,
} from "../../src/index";
import { StateStoreForwardFormatError } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-store-")));
});

afterEach(() => {
  if (home) removeTreeWithRetry(home);
});

describe("hub store CRUD and delete guards", () => {
  test("supports open kind TEXT, UNIQUE(kind, name), target states, and revision tracking", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(home) });

    const item = createHubItem(handle, {
      id: "item-custom-1",
      kind: "future_extension_v9",
      name: "team-policy",
      description: "Initial policy",
      spec: { rules: ["a", "b"] },
      nowUnixMs: 1700000001000,
    });
    expect(item.revision).toBe(1);
    expect(item.kind).toBe("future_extension_v9");
    expect(getHubItemByKindAndName(handle, "future_extension_v9", "team-policy")?.id).toBe("item-custom-1");

    // Duplicate (kind, name) rejected by SQLite UNIQUE constraint.
    expect(() =>
      createHubItem(handle, {
        kind: "future_extension_v9",
        name: "team-policy",
        spec: { rules: ["c"] },
      }),
    ).toThrow();

    // Same name under a different kind succeeds.
    const sibling = createHubItem(handle, {
      id: "item-mcp-1",
      kind: "mcp_server",
      name: "team-policy",
      spec: { command: "node" },
      nowUnixMs: 1700000001100,
    });
    expect(listHubItems(handle)).toHaveLength(2);
    expect(listHubItems(handle, { kind: "mcp_server" }).map(i => i.id)).toEqual([sibling.id]);

    const updated = updateHubItem(handle, item.id, {
      spec: { rules: ["a", "b", "c"] },
      nowUnixMs: 1700000001200,
    });
    expect(updated.item.revision).toBe(2);
    expect(updated.item.contentSha256).not.toBe(item.contentSha256);

    for (const [idx, state] of HUB_TARGET_STATES.entries()) {
      const target = upsertHubTarget(handle, {
        itemId: item.id,
        clientId: `client-${idx}`,
        profileId: "work",
        targetPath: `/tmp/client-${idx}.json`,
        targetKey: "team-policy",
        desiredEnabled: false,
        state,
        writtenSha256: state === "applied" || state === "drifted" ? `sha-${idx}` : null,
        fenceMarker: state === "shadowed" ? "ocx:hub:team-policy" : null,
        shadowedByPath: state === "shadowed" ? "/tmp/AGENTS.override.md" : null,
        nowUnixMs: 1700000002000 + idx,
      });
      expect(target.state).toBe(state);
    }
    expect(listHubTargets(handle, { itemId: item.id })).toHaveLength(HUB_TARGET_STATES.length);
    expect(getHubTarget(handle, { itemId: item.id, clientId: "client-4", profileId: "work" })?.shadowedByPath).toBe(
      "/tmp/AGENTS.override.md",
    );
    expect(deleteHubTarget(handle, { itemId: item.id, clientId: "client-0", profileId: "work" })).toBe(true);
    handle.close();
  });

  test("blocks hub_item deletion when any target is enabled, applied, drifted, or recovering", () => {
    const handle = openOcxDb({ path: ocxDbPathForHome(home) });

    const blockingCases: Array<{
      label: string;
      desiredEnabled: boolean;
      state: (typeof HUB_TARGET_STATES)[number];
      writtenSha256: string | null;
    }> = [
      { label: "enabled-absent", desiredEnabled: true, state: "absent", writtenSha256: null },
      { label: "disabled-applied", desiredEnabled: false, state: "applied", writtenSha256: "sha-1" },
      { label: "disabled-drifted", desiredEnabled: false, state: "drifted", writtenSha256: "sha-1" },
      { label: "disabled-recovering", desiredEnabled: false, state: "recovering", writtenSha256: "sha-1" },
      { label: "disabled-shadowed-with-written-hash", desiredEnabled: false, state: "shadowed", writtenSha256: "sha-1" },
    ];

    for (const c of blockingCases) {
      const item = createHubItem(handle, {
        id: `item-${c.label}`,
        kind: "mcp_server",
        name: c.label,
        spec: { command: "npx" },
      });
      upsertHubTarget(handle, {
        itemId: item.id,
        clientId: "codex",
        targetPath: "/tmp/codex.toml",
        targetKey: c.label,
        desiredEnabled: c.desiredEnabled,
        state: c.state,
        writtenSha256: c.writtenSha256,
      });
      expect(() => deleteHubItem(handle, item.id), c.label).toThrow(HubItemDeleteBlockedError);
      expect(getHubItem(handle, item.id)).not.toBeNull();
    }

    // Non-blocking targets (disabled + absent/foreign/shadowed/unsupported) allow safe deletion.
    const removable = createHubItem(handle, {
      id: "item-removable",
      kind: "instructions",
      name: "cleanup-ok",
      spec: { body: "text" },
    });
    for (const state of ["absent", "foreign", "shadowed", "unsupported"] as const) {
      upsertHubTarget(handle, {
        itemId: removable.id,
        clientId: `c-${state}`,
        targetPath: `/tmp/${state}.md`,
        targetKey: "cleanup-ok",
        desiredEnabled: false,
        state,
        writtenSha256: null,
      });
    }
    const deleted = deleteHubItem(handle, removable.id);
    expect(deleted.deleted).toBe(true);
    expect(getHubItem(handle, removable.id)).toBeNull();
    expect(listHubTargets(handle, { itemId: removable.id })).toEqual([]);
    handle.close();
  });
});

describe("standalone integrations/hub-recovery.json", () => {
  test("syncs recovery metadata without secrets and works standalone after ocx.db removal", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });

    const item = createHubItem(handle, {
      id: "prompt-1",
      kind: "instructions",
      name: "repo-rules",
      spec: { body: "Follow invariants." },
    });
    upsertHubTarget(handle, {
      itemId: item.id,
      clientId: "codex",
      profileId: "default",
      targetPath: "/workspace/AGENTS.md",
      targetKey: "repo-rules",
      desiredEnabled: true,
      state: "applied",
      writtenSha256: "sha-written-abc",
      fenceMarker: "<!-- ocx:hub:prompt-1 -->",
      appliedAtMs: 1700000005000,
    });
    upsertHubTarget(handle, {
      itemId: item.id,
      clientId: "cursor",
      profileId: "default",
      targetPath: "/workspace/.cursorrules",
      targetKey: "repo-rules",
      desiredEnabled: false,
      state: "absent",
      writtenSha256: null,
    });

    const synced = syncHubRecoveryFileFromDb(handle, home, 1700000005500);
    expect(synced.entries).toHaveLength(1);
    expect(synced.entries[0]).toEqual({
      itemId: "prompt-1",
      clientId: "codex",
      profileId: "default",
      targetPath: "/workspace/AGENTS.md",
      targetKey: "repo-rules",
      writtenSha256: "sha-written-abc",
      fenceMarker: "<!-- ocx:hub:prompt-1 -->",
      state: "applied",
      recordedAtMs: 1700000005000,
    });
    handle.close();

    const recoveryPath = hubRecoveryPathForHome(home);
    if (process.platform !== "win32") {
      expect(statSync(recoveryPath).mode & 0o777).toBe(0o600);
    }

    // Delete ocx.db completely to prove recovery file works 100% standalone without SQLite.
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    const standalone = readHubRecoveryFile(home);
    expect(standalone.entries).toHaveLength(1);
    const entry = standalone.entries[0]!;
    expect(canSafelyRemoveFromRecoveryEntry(entry, "sha-written-abc")).toBe(true);
    expect(canSafelyRemoveFromRecoveryEntry(entry, "sha-user-edited")).toBe(false);
    expect(canSafelyRemoveFromRecoveryEntry(entry, null)).toBe(false);

    upsertHubRecoveryEntry(
      home,
      {
        itemId: "mcp-2",
        clientId: "claude-code",
        profileId: "default",
        targetPath: "/home/u/.claude.json",
        targetKey: "context7",
        writtenSha256: "sha-written-def",
        fenceMarker: null,
        state: "recovering",
        recordedAtMs: 1700000006000,
      },
      1700000006000,
    );
    expect(readHubRecoveryFile(home).entries).toHaveLength(2);

    removeHubRecoveryEntry(home, { itemId: "prompt-1", clientId: "codex" }, 1700000006100);
    expect(readHubRecoveryFile(home).entries.map(e => e.itemId)).toEqual(["mcp-2"]);
  });

  test("refuses newer recovery format versions and symlinks without modifying bytes", () => {
    const recoveryPath = hubRecoveryPathForHome(home);
    upsertHubRecoveryEntry(home, {
      itemId: "p1",
      clientId: "codex",
      profileId: "default",
      targetPath: "/tmp/a",
      targetKey: "k",
      writtenSha256: "sha-1",
      fenceMarker: null,
      state: "applied",
      recordedAtMs: 1,
    });
    const futureBody = JSON.stringify({ version: 5, updatedAtMs: 1, entries: [] });
    writeFileSync(recoveryPath, futureBody);
    expect(() => readHubRecoveryFile(home)).toThrow(StateStoreForwardFormatError);
    expect(() => removeHubRecoveryEntry(home, { itemId: "p1", clientId: "codex" })).toThrow(
      StateStoreForwardFormatError,
    );
    expect(readFileSync(recoveryPath, "utf8")).toBe(futureBody);

    const minReaderBody = JSON.stringify({ version: 1, minReader: 3, updatedAtMs: 1, entries: [] });
    writeFileSync(recoveryPath, minReaderBody);
    expect(() => readHubRecoveryFile(home)).toThrow(StateStoreForwardFormatError);
    expect(() => upsertHubRecoveryEntry(home, {
      itemId: "p2",
      clientId: "codex",
      profileId: "default",
      targetPath: "/tmp/b",
      targetKey: "k2",
      writtenSha256: "sha-2",
      fenceMarker: null,
      state: "applied",
      recordedAtMs: 2,
    })).toThrow(StateStoreForwardFormatError);
    expect(readFileSync(recoveryPath, "utf8")).toBe(minReaderBody);

    const symHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-rec-sym-")));
    try {
      const outside = join(symHome, "outside.json");
      writeFileSync(outside, JSON.stringify({ version: 1, updatedAtMs: 0, entries: [] }));
      const recPath = hubRecoveryPathForHome(symHome);
      const integrationsDir = join(symHome, "integrations");
      rmSync(integrationsDir, { recursive: true, force: true });
      require("node:fs").mkdirSync(integrationsDir, { recursive: true });
      symlinkSync(outside, recPath);
      expect(() => readHubRecoveryFile(symHome)).toThrow(HubStoreValidationError);

      // Symlinked integrations/ parent directory must also be refused on read and write.
      const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-rec-out-")));
      try {
        rmSync(integrationsDir, { recursive: true, force: true });
        symlinkSync(outsideDir, integrationsDir);
        expect(() => readHubRecoveryFile(symHome)).toThrow(HubStoreValidationError);
        expect(() => upsertHubRecoveryEntry(symHome, {
          itemId: "p3",
          clientId: "codex",
          profileId: "default",
          targetPath: "/tmp/c",
          targetKey: "k3",
          writtenSha256: "sha-3",
          fenceMarker: null,
          state: "applied",
          recordedAtMs: 3,
        })).toThrow(HubStoreValidationError);
      } finally {
        removeTreeWithRetry(outsideDir);
      }
    } finally {
      removeTreeWithRetry(symHome);
    }
  });
});

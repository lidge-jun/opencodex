import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADVISOR_MCP_SERVER_NAME,
  ADVISOR_SKILL_MARKER,
  mountAdvisorMcpForClient,
  syncAdvisorMcpClients,
  unmountAdvisorMcpForClient,
} from "../../src/advisor/client-mcp";
import { CODEX_ADVISOR_MARKER } from "../../src/advisor/codex-mcp-config";
import {
  migrateAdvisorRegistrationsToHub,
  readAdvisorHubStatus,
} from "../../src/advisor/hub-migration";
import * as configPaths from "../../src/config/paths";
import { handleAdvisorRoutes } from "../../src/server/management/advisor-routes";
import {
  canonicalHubJson,
  classifyHubTarget,
  createHubItem,
  getHubItemByKindAndName,
  hubRecoveryPathForHome,
  hubSecretsPathForHome,
  listHubItems,
  listHubTargets,
  ocxDbPathForHome,
  openOcxDb,
  readHubRecoveryFile,
  upsertHubTarget,
  verifyOcxDb,
} from "../../src/index";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) removeTreeWithRetry(home);
});

function createFixture(label: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `ocx-adv-hub-${label}-`)));
  homes.push(home);
  const configDir = join(home, ".opencodex");
  mkdirSync(configDir, { recursive: true });
  const options = { homeDir: home, configDir, env: {} as NodeJS.ProcessEnv, execPath: "/fixture/bun" };
  return { home, configDir, options };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function snapshotFiles(paths: readonly string[]): Map<string, Buffer> {
  return new Map(paths.map(path => [path, readFileSync(path)]));
}

function expectZeroByteDiff(snapshots: ReadonlyMap<string, Buffer>): void {
  for (const [path, before] of snapshots) {
    const after = readFileSync(path);
    expect(Buffer.compare(before, after), `expected 0-byte diff for ${path}`).toBe(0);
  }
}

function stripHubStores(configDir: string): void {
  const dbPath = ocxDbPathForHome(configDir);
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, hubRecoveryPathForHome(configDir)]) {
    rmSync(path, { force: true });
  }
}

describe("Advisor Hub migration (P11-13)", () => {
  test("one-shot migrates legacy MCP and skill ledgers into origin:system Hub records with 0-byte client diff and hooks untouched", () => {
    const { home, configDir, options } = createFixture("legacy-migrate");
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-5"\n');

    const advisorCfg: Pick<OcxConfig, "advisor"> = {
      advisor: {
        enabled: true,
        model: "expert/gpt-6-astra",
        contextSharingConsent: "v1",
        mcpClients: ["qoder", "workbuddy", "opencode", "codex"],
      },
    };
    const initialSync = syncAdvisorMcpClients(advisorCfg, options);
    expect(initialSync.errors).toEqual([]);
    expect(initialSync.mounted.sort()).toEqual(["codex", "opencode", "qoder", "workbuddy"]);

    // Simulate pre-upgrade legacy install: remove ocx.db and hub-recovery.json while keeping legacy ledgers and client files.
    stripHubStores(configDir);
    expect(existsSync(ocxDbPathForHome(configDir))).toBe(false);
    expect(readAdvisorHubStatus(configDir)).toBeNull();

    const watchedFiles = [
      join(home, ".qoder", "settings.json"),
      join(home, ".qoder", "hooks", "opencodex-advisor-notice.sh"),
      join(home, ".qoder", "skills", "opencodex-advisor", "SKILL.md"),
      join(home, ".workbuddy", "mcp.json"),
      join(home, ".workbuddy", "settings.json"),
      join(home, ".workbuddy", "hooks", "opencodex-advisor-notice.sh"),
      join(home, ".workbuddy", "skills", "opencodex-advisor", "SKILL.md"),
      join(home, ".config", "opencode", "opencode.json"),
      join(home, ".config", "opencode", "skills", "opencodex-advisor", "SKILL.md"),
      join(codexDir, "config.toml"),
      join(configDir, "advisor-mcp-entries.json"),
      join(configDir, "advisor-hook-registrations.json"),
    ];
    const beforeBytes = snapshotFiles(watchedFiles);

    const first = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700001000000 });
    expect(first.ok).toBe(true);
    expect(first.ran).toBe(true);
    expect(first.alreadyMigrated).toBe(false);
    expect(first.migratedMcpClients.sort()).toEqual(["codex", "opencode", "qoder", "workbuddy"]);
    expect(first.migratedSkillClients.sort()).toEqual(["opencode", "qoder", "workbuddy"]);
    expect(first.foreignClients).toEqual([]);
    expect(first.preservedUserItems).toEqual([]);

    // Zero-byte diff across all client files, hooks, skills, and legacy ledgers.
    expectZeroByteDiff(beforeBytes);

    const handle = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      expect(verifyOcxDb(handle).ok).toBe(true);
      const items = listHubItems(handle);
      expect(items.map(i => `${i.kind}:${i.name}`)).toEqual([
        "mcp_server:opencodex-advisor",
        "skill:opencodex-advisor",
      ]);

      const mcpItem = getHubItemByKindAndName(handle, "mcp_server", ADVISOR_MCP_SERVER_NAME)!;
      const skillItem = getHubItemByKindAndName(handle, "skill", ADVISOR_MCP_SERVER_NAME)!;
      expect(mcpItem.id).toBe("sys_opencodex_advisor_mcp");
      expect(skillItem.id).toBe("sys_opencodex_advisor_skill");
      expect(JSON.parse(mcpItem.specJson)).toMatchObject({ origin: "system", managedBy: "advisor", serverName: ADVISOR_MCP_SERVER_NAME });
      expect(JSON.parse(skillItem.specJson)).toMatchObject({ origin: "system", managedBy: "advisor", skillName: ADVISOR_MCP_SERVER_NAME });
      expect(mcpItem.secretRefs).toEqual([]);
      expect(skillItem.secretRefs).toEqual([]);

      const mcpTargets = listHubTargets(handle, { itemId: mcpItem.id });
      expect(mcpTargets).toHaveLength(4);
      for (const target of mcpTargets) {
        expect(target.state).toBe("applied");
        expect(target.desiredEnabled).toBe(true);
        expect(target.writtenSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(target.observedSha256).toBe(target.writtenSha256);
        expect(target.fenceMarker).toBe(target.clientId === "codex" ? CODEX_ADVISOR_MARKER : null);
      }

      const skillTargets = listHubTargets(handle, { itemId: skillItem.id });
      expect(skillTargets).toHaveLength(3);
      for (const target of skillTargets) {
        expect(target.state).toBe("applied");
        expect(target.desiredEnabled).toBe(true);
        expect(target.writtenSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(target.observedSha256).toBe(target.writtenSha256);
        expect(target.fenceMarker).toBe(ADVISOR_SKILL_MARKER);
      }

      // Hooks must never appear in Hub items, targets, or recovery file.
      const allTargets = listHubTargets(handle);
      expect(allTargets.some(t => t.targetPath.includes("hooks") || t.targetKey.includes("hook"))).toBe(false);
    } finally {
      handle.close();
    }

    const recovery = readHubRecoveryFile(configDir);
    expect(recovery.entries).toHaveLength(7);
    expect(recovery.entries.some(e => e.targetPath.includes("hooks"))).toBe(false);
    expect(readAdvisorHubStatus(configDir)).toEqual({
      migrated: true,
      mcpOrigin: "system",
      skillOrigin: "system",
      mcpTargets: 4,
      skillTargets: 3,
    });

    // Idempotent second run is a strict no-op with 0-byte client diff and revision unchanged.
    const second = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700002000000 });
    expect(second).toMatchObject({ ok: true, ran: false, alreadyMigrated: true });
    expectZeroByteDiff(beforeBytes);

    // Forced re-run is also idempotent without bumping item revisions or mutating client files.
    const forced = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700003000000, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.ran).toBe(true);
    expect(forced.alreadyMigrated).toBe(true);
    expectZeroByteDiff(beforeBytes);

    const handleAfter = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      expect(getHubItemByKindAndName(handleAfter, "mcp_server", ADVISOR_MCP_SERVER_NAME)?.revision).toBe(1);
      expect(getHubItemByKindAndName(handleAfter, "skill", ADVISOR_MCP_SERVER_NAME)?.revision).toBe(1);
    } finally {
      handleAfter.close();
    }
  });

  test("preserves user-owned Hub items and never hijacks identical user-registered items into origin:system", () => {
    const { configDir, options } = createFixture("preserve-user-items");
    const dbPath = ocxDbPathForHome(configDir);
    const seed = openOcxDb({ path: dbPath });
    let userMcpSpecBefore = "";
    let userSkillSpecBefore = "";
    try {
      const userMcp = createHubItem(seed, {
        id: "user_mcp_advisor",
        kind: "mcp_server",
        name: ADVISOR_MCP_SERVER_NAME,
        description: "Manually added by user",
        spec: { origin: "user", command: "/custom/bin/advisor", args: ["--mine"] },
        nowUnixMs: 1700000001000,
      });
      // Missing origin field must also be treated as user-owned (fail-closed against hijacking).
      const userSkill = createHubItem(seed, {
        id: "user_skill_advisor",
        kind: "skill",
        name: ADVISOR_MCP_SERVER_NAME,
        description: "User custom skill",
        spec: { skillName: ADVISOR_MCP_SERVER_NAME, marker: ADVISOR_SKILL_MARKER },
        nowUnixMs: 1700000001000,
      });
      userMcpSpecBefore = userMcp.specJson;
      userSkillSpecBefore = userSkill.specJson;
    } finally {
      seed.close();
    }

    const migrated = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700000005000 });
    expect(migrated.ok).toBe(true);
    expect(migrated.ran).toBe(true);
    expect(migrated.preservedUserItems.sort()).toEqual([
      "mcp_server:opencodex-advisor",
      "skill:opencodex-advisor",
    ]);

    const verify = openOcxDb({ path: dbPath, readOnly: true });
    try {
      const mcp = getHubItemByKindAndName(verify, "mcp_server", ADVISOR_MCP_SERVER_NAME)!;
      const skill = getHubItemByKindAndName(verify, "skill", ADVISOR_MCP_SERVER_NAME)!;
      expect(mcp.id).toBe("user_mcp_advisor");
      expect(mcp.revision).toBe(1);
      expect(mcp.specJson).toBe(userMcpSpecBefore);
      expect(JSON.parse(mcp.specJson).origin).toBe("user");
      expect(skill.id).toBe("user_skill_advisor");
      expect(skill.revision).toBe(1);
      expect(skill.specJson).toBe(userSkillSpecBefore);
      expect(JSON.parse(skill.specJson).origin).toBeUndefined();
      expect(listHubTargets(verify)).toEqual([]);
    } finally {
      verify.close();
    }

    expect(readAdvisorHubStatus(configDir)).toEqual({
      migrated: true,
      mcpOrigin: "user",
      skillOrigin: "user",
      mcpTargets: 0,
      skillTargets: 0,
    });

    // Steady-state mount must also respect and preserve user Hub ownership.
    expect(mountAdvisorMcpForClient("qoder", options).ok).toBe(true);
    const afterMount = openOcxDb({ path: dbPath, readOnly: true });
    try {
      expect(getHubItemByKindAndName(afterMount, "mcp_server", ADVISOR_MCP_SERVER_NAME)?.id).toBe("user_mcp_advisor");
      expect(getHubItemByKindAndName(afterMount, "skill", ADVISOR_MCP_SERVER_NAME)?.id).toBe("user_skill_advisor");
    } finally {
      afterMount.close();
    }
  });

  test("preserves user-owned Hub target under a different name and keeps unrecorded identical on-disk entries foreign", () => {
    const { home, configDir, options } = createFixture("foreign-and-user-target");

    // 1. Mount Qoder and Codex once to capture exact OpenCodex-generated bytes, then wipe ledgers and Hub DB.
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-5"\n');
    expect(mountAdvisorMcpForClient("qoder", options).ok).toBe(true);
    expect(mountAdvisorMcpForClient("workbuddy", options).ok).toBe(true);

    // Copy Qoder's byte-identical settings.json and SKILL.md, and create an operator-owned Codex entry with identical command.
    const qoderSettingsPath = join(home, ".qoder", "settings.json");
    const qoderSkillPath = join(home, ".qoder", "skills", "opencodex-advisor", "SKILL.md");
    const workbuddyMcpPath = join(home, ".workbuddy", "mcp.json");
    const codexTomlPath = join(codexDir, "config.toml");
    writeFileSync(codexTomlPath, [
      'model = "gpt-5"',
      '[mcp_servers."opencodex-advisor"]',
      'command = "/fixture/bun"',
      'args = ["run", "advisor", "mcp"]',
      "",
    ].join("\n"));

    // Wipe legacy ownership ledgers for Qoder (so its byte-identical files are unowned on disk) while keeping WorkBuddy owned.
    const mcpLedger = JSON.parse(readFileSync(join(configDir, "advisor-mcp-entries.json"), "utf8")) as Record<string, unknown>;
    delete mcpLedger.qoder;
    writeFileSync(join(configDir, "advisor-mcp-entries.json"), `${JSON.stringify(mcpLedger, null, 2)}\n`);
    const artLedger = JSON.parse(readFileSync(join(configDir, "advisor-hook-registrations.json"), "utf8")) as Record<string, unknown>;
    delete artLedger.qoder;
    writeFileSync(join(configDir, "advisor-hook-registrations.json"), `${JSON.stringify(artLedger, null, 2)}\n`);
    stripHubStores(configDir);

    // Also register a user-owned Hub item under a different name targeting WorkBuddy's mcp.json slot.
    const seed = openOcxDb({ path: ocxDbPathForHome(configDir) });
    try {
      createHubItem(seed, {
        id: "user_custom_wb",
        kind: "mcp_server",
        name: "my-personal-advisor",
        spec: { origin: "user", command: "/fixture/bun" },
        nowUnixMs: 1700000001000,
      });
      upsertHubTarget(seed, {
        itemId: "user_custom_wb",
        clientId: "workbuddy",
        targetPath: workbuddyMcpPath,
        targetKey: `mcpServers.${ADVISOR_MCP_SERVER_NAME}`,
        desiredEnabled: true,
        state: "applied",
        writtenSha256: sha256("user-wb-hash"),
        nowUnixMs: 1700000001000,
      });
    } finally {
      seed.close();
    }

    const beforeBytes = snapshotFiles([qoderSettingsPath, qoderSkillPath, workbuddyMcpPath, codexTomlPath]);
    const res = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700000009000 });
    expect(res.ok).toBe(true);
    expect(res.ran).toBe(true);
    expect(res.foreignClients.sort()).toEqual(["codex", "qoder"]);
    expect(res.preservedUserItems).toContain(`workbuddy:mcpServers.${ADVISOR_MCP_SERVER_NAME}`);
    expectZeroByteDiff(beforeBytes);

    const db = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      const sysMcpTargets = listHubTargets(db, { itemId: "sys_opencodex_advisor_mcp" });
      const qoderMcp = sysMcpTargets.find(t => t.clientId === "qoder")!;
      const codexMcp = sysMcpTargets.find(t => t.clientId === "codex")!;
      expect(qoderMcp.state).toBe("foreign");
      expect(qoderMcp.writtenSha256).toBeNull();
      expect(qoderMcp.desiredEnabled).toBe(false);
      expect(codexMcp.state).toBe("foreign");
      expect(codexMcp.writtenSha256).toBeNull();
      expect(sysMcpTargets.find(t => t.clientId === "workbuddy")).toBeUndefined();

      const sysSkillTargets = listHubTargets(db, { itemId: "sys_opencodex_advisor_skill" });
      const qoderSkill = sysSkillTargets.find(t => t.clientId === "qoder")!;
      expect(qoderSkill.state).toBe("foreign");
      expect(qoderSkill.writtenSha256).toBeNull();
      expect(qoderSkill.desiredEnabled).toBe(false);

      // Hub reconciler agrees foreign unowned targets are untouched (noop).
      const classified = classifyHubTarget({
        desired: {
          itemId: qoderMcp.itemId,
          clientId: "qoder",
          targetPath: qoderMcp.targetPath,
          targetKey: qoderMcp.targetKey,
          enabled: false,
          desiredSha256: null,
        },
        record: qoderMcp,
        observation: { supported: true, entryExists: true, observedSha256: qoderMcp.observedSha256 },
      });
      expect(classified.classifiedState).toBe("foreign");
      expect(classified.action).toBe("noop");
    } finally {
      db.close();
    }

    // Foreign entries must never enter hub-recovery.json.
    const recovery = readHubRecoveryFile(configDir);
    expect(recovery.entries.some(e => e.clientId === "qoder" || e.clientId === "codex")).toBe(false);

    // Unmounting Qoder leaves byte-identical user files completely untouched.
    expect(unmountAdvisorMcpForClient("qoder", options).ok).toBe(true);
    expectZeroByteDiff(beforeBytes);
  });

  test("classifies user-edited owned entries as drifted and migrates pending MCP/skill cleanups as recovering without hook leakage", () => {
    const { home, configDir, options } = createFixture("drifted-and-recovering");
    expect(mountAdvisorMcpForClient("qoder", options).ok).toBe(true);
    stripHubStores(configDir);

    // User edits Qoder's MCP entry and SKILL.md after OpenCodex installed them.
    const qoderSettingsPath = join(home, ".qoder", "settings.json");
    const qoderDoc = JSON.parse(readFileSync(qoderSettingsPath, "utf8")) as Record<string, unknown>;
    (qoderDoc.mcpServers as Record<string, unknown>)[ADVISOR_MCP_SERVER_NAME] = {
      transport: "stdio",
      command: "/user/edited/bun",
      args: ["custom"],
    };
    writeFileSync(qoderSettingsPath, `${JSON.stringify(qoderDoc, null, 2)}\n`);
    const qoderSkillPath = join(home, ".qoder", "skills", "opencodex-advisor", "SKILL.md");
    writeFileSync(qoderSkillPath, "# User edited advisor skill\n");

    // Queue pending cleanups: one MCP, one skill, plus one hook registration & one hook script (which MUST be ignored).
    const staleMcpPath = join(home, ".commandcode", "mcp.json");
    const staleSkillPath = join(home, ".claude", "skills", "opencodex-advisor", "SKILL.md");
    const staleEntry = JSON.stringify({ command: "/fixture/bun", args: ["advisor", "mcp"], env: {} });
    const staleSkillSha = sha256("stale skill content");
    writeFileSync(join(configDir, "advisor-pending-cleanup.json"), `${JSON.stringify([
      { kind: "mcp", clientId: "commandcode", container: "mcpServers", configPath: staleMcpPath, entry: staleEntry },
      { kind: "file", clientId: "claude", path: staleSkillPath, marker: "skill", sha256: staleSkillSha },
      { kind: "hook", clientId: "workbuddy", hookConfigPath: join(home, ".workbuddy", "settings.json"), command: "'/tmp/h.sh'" },
      { kind: "file", clientId: "workbuddy", path: join(home, ".workbuddy", "hooks", "opencodex-advisor-notice.sh"), marker: "hook", sha256: sha256("hook") },
    ], null, 2)}\n`);

    const beforeBytes = snapshotFiles([qoderSettingsPath, qoderSkillPath]);
    const migrated = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700004000000 });
    expect(migrated.ok).toBe(true);
    expectZeroByteDiff(beforeBytes);

    const db = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      const mcpTargets = listHubTargets(db, { itemId: "sys_opencodex_advisor_mcp" });
      const qoderMcp = mcpTargets.find(t => t.clientId === "qoder")!;
      expect(qoderMcp.state).toBe("drifted");
      expect(qoderMcp.writtenSha256).not.toBe(qoderMcp.observedSha256);

      const ccMcp = mcpTargets.find(t => t.clientId === "commandcode")!;
      expect(ccMcp.state).toBe("recovering");
      expect(ccMcp.desiredEnabled).toBe(false);
      expect(ccMcp.writtenSha256).toBe(sha256(canonicalHubJson(JSON.parse(staleEntry))));

      const skillTargets = listHubTargets(db, { itemId: "sys_opencodex_advisor_skill" });
      const qoderSkill = skillTargets.find(t => t.clientId === "qoder")!;
      expect(qoderSkill.state).toBe("drifted");
      expect(qoderSkill.writtenSha256).not.toBe(qoderSkill.observedSha256);

      const claudeSkill = skillTargets.find(t => t.clientId === "claude")!;
      expect(claudeSkill.state).toBe("recovering");
      expect(claudeSkill.desiredEnabled).toBe(false);
      expect(claudeSkill.writtenSha256).toBe(staleSkillSha);

      // Hook pending cleanups never leak into Hub.
      expect(listHubTargets(db).some(t => t.clientId === "workbuddy")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("maintains legacy rollback mirrors across steady-state mount, unmount, and simulated downgrade", () => {
    const { home, configDir, options } = createFixture("rollback-mirror");
    const enabledCfg: Pick<OcxConfig, "advisor"> = {
      advisor: {
        enabled: true,
        model: "expert/gpt-6-astra",
        contextSharingConsent: "v1",
        mcpClients: ["qoder"],
      },
    };
    const mounted = syncAdvisorMcpClients(enabledCfg, options);
    expect(mounted.errors).toEqual([]);
    expect(mounted.mounted).toEqual(["qoder"]);

    // Both Hub and legacy rollback mirror files are populated.
    const legacyMcp = JSON.parse(readFileSync(join(configDir, "advisor-mcp-entries.json"), "utf8")) as Record<string, unknown>;
    const legacyArt = JSON.parse(readFileSync(join(configDir, "advisor-hook-registrations.json"), "utf8")) as Record<string, Record<string, string>>;
    expect(legacyMcp.qoder).toBeDefined();
    expect(legacyArt.qoder?.hookConfigPath).toBeDefined();
    expect(legacyArt.qoder?.hookScriptPath).toBeDefined();
    expect(legacyArt.qoder?.skillPath).toBeDefined();
    expect(readHubRecoveryFile(configDir).entries).toHaveLength(2);

    // Steady-state unmount transitions Hub targets to absent and clears recovery entries + legacy mirror.
    const disabled = syncAdvisorMcpClients({ advisor: { enabled: false } }, options);
    expect(disabled.errors).toEqual([]);
    expect(disabled.unmounted).toEqual(["qoder"]);
    expect(readHubRecoveryFile(configDir).entries).toEqual([]);

    const dbAfterUnmount = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      for (const target of listHubTargets(dbAfterUnmount)) {
        expect(target.state).toBe("absent");
        expect(target.desiredEnabled).toBe(false);
        expect(target.writtenSha256).toBeNull();
      }
    } finally {
      dbAfterUnmount.close();
    }

    // Re-mount and simulate downgrade rollback (delete ocx.db + hub-recovery.json; older version uses legacy mirror files only).
    expect(syncAdvisorMcpClients(enabledCfg, options).errors).toEqual([]);
    stripHubStores(configDir);
    expect(unmountAdvisorMcpForClient("qoder", options)).toEqual({ ok: true, changed: true });

    const qoderAfterRollback = JSON.parse(readFileSync(join(home, ".qoder", "settings.json"), "utf8")) as Record<string, unknown>;
    expect((qoderAfterRollback.mcpServers as Record<string, unknown>)[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(qoderAfterRollback.hooks).toBeUndefined();
    expect(existsSync(join(home, ".qoder", "skills", "opencodex-advisor", "SKILL.md"))).toBe(false);
    expect(existsSync(join(home, ".qoder", "hooks", "opencodex-advisor-notice.sh"))).toBe(false);
  });

  test("leaks zero secrets into ocx.db or hub-recovery.json and fails closed on symlinks, corrupt ledgers, and forward-format recovery", () => {
    const { home, configDir, options } = createFixture("security-secrets");
    const sentinelMcpSecret = "sk-sentinel-advisor-secret-98765";
    const sentinelSiblingSecret = "xoxb-sentinel-sibling-11111";
    const sentinelBackupSecret = "ghp_sentinel_backup_token_54321";

    const qoderDir = join(home, ".qoder");
    mkdirSync(qoderDir, { recursive: true });
    const qoderSettingsPath = join(qoderDir, "settings.json");
    const advisorEntry = {
      transport: "stdio",
      command: "/fixture/bun",
      args: ["advisor", "mcp"],
      env: { CUSTOM_SECRET_TOKEN: sentinelMcpSecret },
    };
    writeFileSync(qoderSettingsPath, `${JSON.stringify({
      mcpServers: {
        [ADVISOR_MCP_SERVER_NAME]: advisorEntry,
        "other-server": { command: "node", env: { SLACK_TOKEN: sentinelSiblingSecret } },
      },
    }, null, 2)}\n`);
    writeFileSync(join(configDir, "advisor-mcp-entries.json"), `${JSON.stringify({
      qoder: { configPath: qoderSettingsPath, entry: JSON.stringify(advisorEntry) },
    }, null, 2)}\n`);

    const backupDir = join(configDir, "advisor-mcp-backups", "qoder");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "settings.json.bak"), JSON.stringify({ secret: sentinelBackupSecret }));

    const migrated = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700005000000 });
    expect(migrated.ok).toBe(true);
    expect(existsSync(hubSecretsPathForHome(configDir))).toBe(false);

    for (const candidate of [ocxDbPathForHome(configDir), `${ocxDbPathForHome(configDir)}-wal`, hubRecoveryPathForHome(configDir)]) {
      if (!existsSync(candidate)) continue;
      const raw = readFileSync(candidate);
      for (const secret of [sentinelMcpSecret, sentinelSiblingSecret, sentinelBackupSecret]) {
        expect(raw.includes(Buffer.from(secret, "utf8")), `${candidate} must not contain secret`).toBe(false);
      }
    }

    // Fail closed on symlinked legacy ledger without writing ocx.db or setting migration-done.
    const symFixture = createFixture("symlink-ledger");
    const outside = join(symFixture.home, "outside.json");
    writeFileSync(outside, "{}\n");
    symlinkSync(outside, join(symFixture.configDir, "advisor-mcp-entries.json"));
    const symRes = migrateAdvisorRegistrationsToHub(symFixture.options);
    expect(symRes.ok).toBe(false);
    expect(symRes.ran).toBe(false);
    expect(existsSync(ocxDbPathForHome(symFixture.configDir))).toBe(false);

    // Fail closed on corrupt legacy JSON without setting migration-done.
    const corruptFixture = createFixture("corrupt-ledger");
    writeFileSync(join(corruptFixture.configDir, "advisor-hook-registrations.json"), "{invalid json");
    const corruptRes = migrateAdvisorRegistrationsToHub(corruptFixture.options);
    expect(corruptRes.ok).toBe(false);
    expect(existsSync(ocxDbPathForHome(corruptFixture.configDir))).toBe(false);

    // Fail closed on forward-format integrations/hub-recovery.json BEFORE creating ocx.db.
    const forwardFixture = createFixture("forward-recovery");
    const recoveryPath = hubRecoveryPathForHome(forwardFixture.configDir);
    mkdirSync(join(forwardFixture.configDir, "integrations"), { recursive: true });
    const futureBody = JSON.stringify({ version: 99, updatedAtMs: 1, entries: [] });
    writeFileSync(recoveryPath, futureBody);
    const forwardRes = migrateAdvisorRegistrationsToHub(forwardFixture.options);
    expect(forwardRes.ok).toBe(false);
    expect(existsSync(ocxDbPathForHome(forwardFixture.configDir))).toBe(false);
    expect(readFileSync(recoveryPath, "utf8")).toBe(futureBody);

    // Fail closed on forward-format ocx.db (schema 99), hardlinked ledger, empty ledger path, and invalid UTF-8.
    const futureDbFixture = createFixture("forward-db");
    const futureDbPath = ocxDbPathForHome(futureDbFixture.configDir);
    const seedFuture = openOcxDb({ path: futureDbPath });
    try {
      seedFuture.db.exec("UPDATE ocx_meta SET value = '99' WHERE key = 'schema_version'; PRAGMA user_version = 99;");
    } finally {
      seedFuture.closeWithoutCheckpoint();
    }
    const dbBefore = readFileSync(futureDbPath);
    expect(migrateAdvisorRegistrationsToHub(futureDbFixture.options).ok).toBe(false);
    expect(Buffer.compare(dbBefore, readFileSync(futureDbPath))).toBe(0);
    expect(existsSync(hubRecoveryPathForHome(futureDbFixture.configDir))).toBe(false);

    const hardlinkFixture = createFixture("hardlink-ledger");
    const hlSrc = join(hardlinkFixture.home, "hl.json");
    writeFileSync(hlSrc, "{}\n");
    linkSync(hlSrc, join(hardlinkFixture.configDir, "advisor-mcp-entries.json"));
    expect(migrateAdvisorRegistrationsToHub(hardlinkFixture.options).ok).toBe(false);
    expect(existsSync(ocxDbPathForHome(hardlinkFixture.configDir))).toBe(false);

    const emptyPathFixture = createFixture("empty-path");
    writeFileSync(join(emptyPathFixture.configDir, "advisor-mcp-entries.json"), JSON.stringify({ qoder: { configPath: "  ", entry: "{}" } }));
    expect(migrateAdvisorRegistrationsToHub(emptyPathFixture.options).ok).toBe(false);

    const badUtf8Fixture = createFixture("bad-utf8");
    writeFileSync(join(badUtf8Fixture.configDir, "advisor-mcp-entries.json"), Buffer.from([0x7b, 0xff, 0x7d]));
    expect(migrateAdvisorRegistrationsToHub(badUtf8Fixture.options).ok).toBe(false);
  });

  test("rejects leaf symlinks on client configs and skills without recording symlink target paths", () => {
    const { home, configDir, options } = createFixture("leaf-symlink");
    expect(mountAdvisorMcpForClient("qoder", options).ok).toBe(true);
    stripHubStores(configDir);

    const qoderSettings = join(home, ".qoder", "settings.json");
    const qoderSkill = join(home, ".qoder", "skills", "opencodex-advisor", "SKILL.md");
    const victimJson = join(home, "victim-settings.json");
    const victimSkill = join(home, "victim-skill.md");
    const outsideScan = join(home, "outside-scan-skill.md");
    writeFileSync(victimJson, readFileSync(qoderSettings));
    writeFileSync(victimSkill, readFileSync(qoderSkill));
    writeFileSync(outsideScan, "# outside secret skill\n");
    rmSync(qoderSettings);
    rmSync(qoderSkill);
    symlinkSync(victimJson, qoderSettings);
    symlinkSync(victimSkill, qoderSkill);
    mkdirSync(join(home, ".workbuddy", "skills", "opencodex-advisor"), { recursive: true });
    symlinkSync(outsideScan, join(home, ".workbuddy", "skills", "opencodex-advisor", "SKILL.md"));

    const res = migrateAdvisorRegistrationsToHub({ ...options, nowUnixMs: 1700006000000 });
    expect(res.ok).toBe(true);
    expect(res.foreignClients).toEqual([]);

    const db = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      const targets = listHubTargets(db);
      expect(targets.some(t => t.targetPath.includes("victim") || t.targetPath.includes("outside-scan"))).toBe(false);
      for (const t of targets) {
        expect(t.state).toBe("drifted");
        expect(t.lastError).toBe("unreadable_client_config");
      }
      expect(targets.find(t => t.clientId === "workbuddy")).toBeUndefined();
    } finally {
      db.close();
    }
    const recoveryRaw = readFileSync(hubRecoveryPathForHome(configDir), "utf8");
    expect(recoveryRaw).not.toContain("victim");
    expect(recoveryRaw).not.toContain("outside-scan");
  });

  test("handles shared WORKBUDDY_CONFIG_DIR siblings, failed unmount recovering, Codex drift, and read-only GET /api/advisor/settings", async () => {
    const { home, configDir } = createFixture("shared-and-routes");
    const sharedDir = join(home, "shared-wb");
    const opts = { homeDir: home, configDir, env: { WORKBUDDY_CONFIG_DIR: sharedDir }, execPath: "/fixture/bun" };

    // 1. Mounting only workbuddy must not mark workbuddy-ai as foreign on shared WORKBUDDY_CONFIG_DIR.
    expect(mountAdvisorMcpForClient("workbuddy", opts).ok).toBe(true);
    const mig = migrateAdvisorRegistrationsToHub({ ...opts, force: true, nowUnixMs: 1700007000000 });
    expect(mig.ok).toBe(true);
    expect(mig.foreignClients).toEqual([]);

    // 2. Mounting both then unmounting workbuddy-ai transitions workbuddy-ai to absent (not foreign).
    expect(mountAdvisorMcpForClient("workbuddy-ai", opts).ok).toBe(true);
    expect(unmountAdvisorMcpForClient("workbuddy-ai", opts).ok).toBe(true);
    const db1 = openOcxDb({ path: ocxDbPathForHome(configDir), readOnly: true });
    try {
      const wbAi = listHubTargets(db1, { itemId: "sys_opencodex_advisor_mcp" }).find(t => t.clientId === "workbuddy-ai")!;
      expect(wbAi.state).toBe("absent");
      expect(wbAi.writtenSha256).toBeNull();
    } finally {
      db1.close();
    }

    // 3. User-owned Hub target on workbuddy (even via symlinked parent alias) blocks workbuddy-ai across the shared path.
    const sharedUserFix = createFixture("shared-user-owner");
    const sharedUserDir = join(sharedUserFix.home, "shared-wb");
    const sharedAliasDir = join(sharedUserFix.home, "shared-wb-alias");
    mkdirSync(sharedUserDir, { recursive: true });
    symlinkSync(sharedUserDir, sharedAliasDir, process.platform === "win32" ? "junction" : "dir");
    const sharedUserOpts = { homeDir: sharedUserFix.home, configDir: sharedUserFix.configDir, env: { WORKBUDDY_CONFIG_DIR: sharedUserDir }, execPath: "/fixture/bun" };
    expect(mountAdvisorMcpForClient("workbuddy-ai", sharedUserOpts).ok).toBe(true);
    stripHubStores(sharedUserFix.configDir);
    const seedUser = openOcxDb({ path: ocxDbPathForHome(sharedUserFix.configDir) });
    try {
      createHubItem(seedUser, { id: "user_wb_shared", kind: "mcp_server", name: "my-wb", spec: { origin: "user" } });
      upsertHubTarget(seedUser, {
        itemId: "user_wb_shared", clientId: "workbuddy", targetPath: join(sharedAliasDir, "mcp.json"),
        targetKey: `mcpServers.${ADVISOR_MCP_SERVER_NAME}`, desiredEnabled: true, state: "applied", writtenSha256: sha256("u"),
      });
    } finally {
      seedUser.close();
    }
    const crossRes = migrateAdvisorRegistrationsToHub(sharedUserOpts);
    expect(crossRes.preservedUserItems).toContain(`workbuddy-ai:mcpServers.${ADVISOR_MCP_SERVER_NAME}`);

    // 4. Failed unmount on corrupt JSON/TOML transitions Hub & recovery immediately to recovering, and Codex edit -> drifted.
    const recFix = createFixture("recovering-and-codex-drift");
    const codexDir = join(recFix.home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-5"\n');
    expect(mountAdvisorMcpForClient("qoder", recFix.options).ok).toBe(true);
    expect(mountAdvisorMcpForClient("codex", recFix.options).ok).toBe(true);
    // Edit Codex block -> drifted on forced migration.
    const codexPath = join(codexDir, "config.toml");
    writeFileSync(codexPath, readFileSync(codexPath, "utf8").replace('"/fixture/bun"', '"/user/bun"'));
    expect(migrateAdvisorRegistrationsToHub({ ...recFix.options, force: true }).ok).toBe(true);
    // Corrupt Qoder JSON and unmount -> failed cleanup must immediately record recovering.
    writeFileSync(join(recFix.home, ".qoder", "settings.json"), "{corrupt");
    expect(unmountAdvisorMcpForClient("qoder", recFix.options).ok).toBe(false);
    const db2 = openOcxDb({ path: ocxDbPathForHome(recFix.configDir), readOnly: true });
    try {
      const codexTarget = listHubTargets(db2, { itemId: "sys_opencodex_advisor_mcp" }).find(t => t.clientId === "codex")!;
      expect(codexTarget.state).toBe("drifted");
      const qoderTarget = listHubTargets(db2, { itemId: "sys_opencodex_advisor_mcp" }).find(t => t.clientId === "qoder")!;
      expect(qoderTarget.state).toBe("recovering");
      expect(qoderTarget.desiredEnabled).toBe(false);
      expect(qoderTarget.lastError).toBe("unreadable_client_config");
    } finally {
      db2.close();
    }
    expect(readHubRecoveryFile(recFix.configDir).entries.find(e => e.clientId === "qoder" && e.itemId === "sys_opencodex_advisor_mcp")?.state).toBe("recovering");

    // 5. GET /api/advisor/settings read-only hubStatus contract (creates zero files when absent; 0-byte diff when present).
    const routeFix = createFixture("route-readonly");
    const cfgDirSpy = spyOn(configPaths, "getConfigDir").mockReturnValue(routeFix.configDir);
    try {
      const mkGet = () => handleAdvisorRoutes({
        req: new Request("http://localhost/api/advisor/settings", { method: "GET" }),
        url: new URL("http://localhost/api/advisor/settings"),
        config: { port: 10100, providers: {} } as OcxConfig,
        deps: {},
      });
      const r1 = await mkGet();
      expect(r1?.status).toBe(200);
      expect(((await r1!.json()) as { hubStatus?: unknown }).hubStatus).toBeUndefined();
      expect(existsSync(ocxDbPathForHome(routeFix.configDir))).toBe(false);

      expect(migrateAdvisorRegistrationsToHub(routeFix.options).ok).toBe(true);
      const dbBefore = readFileSync(ocxDbPathForHome(routeFix.configDir));
      const r2 = await mkGet();
      expect(r2?.status).toBe(200);
      expect(((await r2!.json()) as { hubStatus?: unknown }).hubStatus).toEqual({
        migrated: true, mcpOrigin: "system", skillOrigin: "system", mcpTargets: 0, skillTargets: 0,
      });
      expect(Buffer.compare(dbBefore, readFileSync(ocxDbPathForHome(routeFix.configDir)))).toBe(0);
    } finally {
      cfgDirSpy.mockRestore();
    }
  });
});

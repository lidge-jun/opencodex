import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_OWNER_FILE,
  CONFIG_FILE_ONLY_MANIFEST,
  CONFIG_OWNERSHIP_LOCK,
  CONFIG_UNINSTALL_MANIFEST,
  configPathOwnership,
  inspectUnownedConfigState,
  readOwnedConfigIdentity,
  recordOwnedConfigPath,
  registerOwnedConfigPath,
  repairUnownedConfigState,
  removeOwnedConfigState,
  setManifestWriteHookForTests,
  setOwnerWriteHookForTests,
  type UnownedRepairExpectation,
} from "../../src/lib/config-ownership";
import { ensureQuotaPoolIdentity, quotaPoolIdentityPath, resetQuotaPoolIdentityMemoForTests, setQuotaPoolIdentityHooksForTests } from "../../src/quota-pool/identity";
import { rootIdentity } from "../../src/lib/config-ownership-removal";
import { handleConfigCommand } from "../../src/cli/config-command";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) removeTreeWithRetry(roots.pop()!);
});

function fixture(): string {
  const parent = mkdtempSync(join(tmpdir(), "ocx-unowned-repair-"));
  roots.push(parent);
  return join(parent, "home");
}

function owner(dir: string): { ownerId: string; root: string } {
  return JSON.parse(readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8"));
}

function manifest(dir: string): {
  ownerId: string;
  root: string;
  paths: string[];
  uninstallStartedAt?: number;
} {
  return JSON.parse(readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8"));
}

function fileOnlyManifest(dir: string): { version: number; ownerId: string; root: string; paths: string[] } {
  return JSON.parse(readFileSync(join(dir, CONFIG_FILE_ONLY_MANIFEST), "utf8"));
}

function inspectSnapshot(dir: string): string {
  const inspection = inspectUnownedConfigState(dir);
  if (inspection.status !== "unowned") throw new Error(`expected unowned fixture, got ${inspection.status}`);
  return inspection.snapshot;
}

/** The exact full-directory snapshot the repair command would have shown. */
function reviewed(dir: string, files: string[]): UnownedRepairExpectation {
  return { files, snapshot: inspectSnapshot(dir) };
}

describe("repairing a home that an older OpenCodex left unowned", () => {
  test("claims recognized OpenCodex files after confirmation, leaves a foreign file, and uninstall removes only the claimed names", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{\"owned\":true}\n");
    writeFileSync(join(dir, "auth.json"), "{}\n");
    writeFileSync(join(dir, "notes.txt"), "mine\n");

    const result = repairUnownedConfigState(dir, { expected: reviewed(dir, ["auth.json", "config.json"]) });
    expect(result).toEqual({
      status: "repaired",
      claimed: ["auth.json", "config.json"],
      left: ["notes.txt"],
    });

    expect(owner(dir).root).toBe(realpathSync.native(dir));
    // The v1 manifest never lists repaired regular files: an older build must not read
    // them as permission to recurse. The sidecar carries the file-only paths.
    expect(manifest(dir).paths).toEqual([]);
    expect(manifest(dir).ownerId).toBe(owner(dir).ownerId);
    expect(fileOnlyManifest(dir)).toMatchObject({ version: 1, paths: ["auth.json", "config.json"] });

    const removal = removeOwnedConfigState(dir);
    expect(removal.status).toBe("partial");
    expect(removal.residualPaths).toEqual([join(dir, "notes.txt")]);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(existsSync(join(dir, "auth.json"))).toBe(false);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine\n");
  });

  test("refuses a directory with no recognizable OpenCodex files and writes nothing", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "notes.txt"), "mine\n");

    expect(repairUnownedConfigState(dir, { expected: { files: [], snapshot: "not-from-this-home" } })).toMatchObject({
      status: "refused",
      reason: "no OpenCodex files were recognized",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine\n");
  });

  test("refuses if the directory changes after the user was shown the file list", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");

    expect(repairUnownedConfigState(dir, { expected: { files: ["auth.json"], snapshot: "stale" } })).toMatchObject({
      status: "refused",
      reason: "the config directory changed while confirming; nothing was written",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("refuses to overwrite existing ownership metadata", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    expect(repairUnownedConfigState(dir, { expected: reviewed(dir, ["config.json"]) }).status).toBe("repaired");
    const before = readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8");

    expect(repairUnownedConfigState(dir)).toMatchObject({ status: "already-owned" });
    expect(readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8")).toBe(before);
  });

  test("a second run after a repaired uninstall cleans up the remaining foreign file only after the user removes it", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, "notes.txt"), "mine\n");

    expect(repairUnownedConfigState(dir, { expected: reviewed(dir, ["config.json"]) }).status).toBe("repaired");
    expect(removeOwnedConfigState(dir)).toMatchObject({ status: "partial", residualPaths: [join(dir, "notes.txt")] });
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine\n");
  });
});
describe("the repair-unowned command", () => {
  test("prints the exact list and records only those names after a yes", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, "auth.json"), "{}\n");
    writeFileSync(join(dir, "personal.txt"), "mine\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    const lines: string[] = [];
    const questions: string[] = [];
    const exit = await runConfigUnownedRepair([], {
      configDir: dir,
      env: {},
      isTty: () => true,
      confirm: async question => { questions.push(question); return true; },
      out: line => lines.push(line),
      err: line => lines.push(line),
    });
    expect(exit).toBeUndefined();
    expect(questions.join("\n")).toContain("  auth.json\n  config.json");
    expect(questions.join("\n")).toContain("Only these files will be recorded");
    expect(questions.join("\n")).not.toContain("personal.txt");
    expect(lines.join("\n")).toContain("Repaired ownership for 2 OpenCodex files.");
    expect(lines.join("\n")).toContain("Left 1 other file in place");
    expect(readFileSync(join(dir, "personal.txt"), "utf8")).toBe("mine\n");
  });

  test("agent-driven runs cannot confirm ownership, with or without a token", async () => {
    for (const args of [[], ["--yes", "--expect-snapshot", "a".repeat(64)]]) {
      const dir = fixture();
      mkdirSync(dir);
      writeFileSync(join(dir, "config.json"), "{}\n");
      const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
      await expect(runConfigUnownedRepair(args, {
        configDir: dir,
        env: { CLAUDECODE: "1" },
        isTty: () => true,
        confirm: async () => { throw new Error("an agent must not be asked to confirm ownership"); },
      })).rejects.toThrow("Agents and CI cannot confirm");
      expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
      expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    }
  });

  test("a non-interactive run without --yes previews without writing", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    const lines: string[] = [];
    await runConfigUnownedRepair([], {
      configDir: dir,
      env: {},
      isTty: () => false,
      out: line => lines.push(line),
    });
    expect(lines.join("\n")).toContain("--expect-snapshot");
    expect(lines.join("\n")).toContain("Only these files will be recorded");
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("--yes requires a snapshot from a reviewed preview", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    await expect(runConfigUnownedRepair(["--yes", "--json"], {
      configDir: dir,
      env: {},
      isTty: () => false,
    })).rejects.toThrow("reviewed preview");
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("a reviewed preview token repairs non-interactively and prints JSON", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, "personal.txt"), "mine\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    const preview = inspectUnownedConfigState(dir);
    if (preview.status !== "unowned") throw new Error("expected unowned fixture");
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      await runConfigUnownedRepair(["--yes", "--expect-snapshot", preview.snapshot, "--json"], {
        configDir: dir,
        env: {},
        isTty: () => false,
      });
    } finally { console.log = original; }
    const payload = JSON.parse(lines.join("\n"));
    expect(payload).toMatchObject({ status: "repaired", claimed: ["config.json"], left: ["personal.txt"] });
    expect(readFileSync(join(dir, "personal.txt"), "utf8")).toBe("mine\n");
  });

  test("an unknown file appearing after the preview refuses the token without writes", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    const preview = inspectUnownedConfigState(dir);
    if (preview.status !== "unowned") throw new Error("expected unowned fixture");
    writeFileSync(join(dir, "notes.txt"), "appeared later\n");
    await expect(runConfigUnownedRepair(["--yes", "--expect-snapshot", preview.snapshot, "--json"], {
      configDir: dir,
      env: {},
      isTty: () => false,
    })).rejects.toThrow("changed while confirming");
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("an owner marker left by an interrupted repair can be completed, never replaced", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    setManifestWriteHookForTests(() => { throw new Error("simulated manifest failure"); });
    try {
      expect(repairUnownedConfigState(dir, { expected }).status).toBe("refused");
    } finally {
      setManifestWriteHookForTests(undefined);
    }
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(true);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(repairUnownedConfigState(dir, {
      expected: { files: expected.files, snapshot: inspectSnapshot(dir) },
    }).status).toBe("repaired");
    expect(manifest(dir).paths).toEqual([]);
    expect(fileOnlyManifest(dir).paths).toEqual(["config.json"]);
  });

  test("the real config command forwards --json and prints JSON", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const previous = process.env.OPENCODEX_HOME;
    const agentEnv = [
      "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CODEX_THREAD_ID",
      "CODEX_SHELL", "CODEX_CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED",
      "CURSOR_TRACE_ID", "CURSOR_SESSION_TOKEN", "CURSOR_AGENT", "AIDER_CHAT",
      "OPENCODE_BIN_PATH", "GEMINI_CLI", "REPL_ID", "CI", "GITHUB_ACTIONS",
      "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TEAMCITY_VERSION", "CODESPACES",
    ] as const;
    const savedEnv = Object.fromEntries(agentEnv.map(name => [name, process.env[name]]));
    process.env.OPENCODEX_HOME = dir;
    for (const name of agentEnv) delete process.env[name];
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      expect(await handleConfigCommand(["repair-unowned", "--json"])).toBe(0);
      const preview = JSON.parse(lines.join("\n"));
      lines.length = 0;
      expect(await handleConfigCommand(["repair-unowned", "--yes", "--expect-snapshot", preview.snapshot, "--json"])).toBe(0);
    } finally {
      console.log = original;
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      for (const name of agentEnv) {
        const value = savedEnv[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const payload = JSON.parse(lines.join("\n"));
    expect(payload).toMatchObject({ status: "repaired", claimed: ["config.json"] });
  });

  test("a manifest without an owner is refused, not taken over", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    const manifest = {
      version: 1,
      ownerId: "11111111-1111-4111-8111-111111111111",
      root: realpathSync.native(dir),
      paths: ["config.json"],
    };
    writeFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify(manifest)}\n`);

    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "ownership metadata is incomplete or invalid; it will not be replaced",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8"))).toEqual(manifest);
  });

  test("a failed manifest write does not delete a pre-existing owner marker", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const existing = {
      version: 1,
      ownerId: "11111111-1111-4111-8111-111111111111",
      root: realpathSync.native(dir),
    };
    writeFileSync(join(dir, CONFIG_OWNER_FILE), `${JSON.stringify(existing)}\n`);
    setManifestWriteHookForTests(() => { throw new Error("simulated manifest write failure"); });
    try {
      expect(repairUnownedConfigState(dir, { expected: reviewed(dir, ["config.json"]) })).toMatchObject({
        status: "refused",
        reason: "ownership metadata could not be written",
      });
    } finally {
      setManifestWriteHookForTests(undefined);
    }
    expect(JSON.parse(readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8"))).toEqual(existing);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("unknown files and directories are named as unclaimed in the confirmation", () => {
    const dir = fixture();
    mkdirSync(join(dir, "artifacts", "nested"), { recursive: true });
    writeFileSync(join(dir, "artifacts", "nested", "keep.txt"), "user file\n");
    const { unownedRepairConfirmationText } = require("../../src/lib/config-ownership-refusal");
    const text = unownedRepairConfirmationText(dir, ["config.json"]);
    expect(text).toContain("Only these files will be recorded");
    expect(text).toContain("Unknown files, directories, and links are not claimed");
  });

  test("declining the prompt writes nothing", async () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const { runConfigUnownedRepair } = await import("../../src/cli/config-unowned-repair");
    const lines: string[] = [];
    await runConfigUnownedRepair([], {
      configDir: dir,
      env: {},
      isTty: () => true,
      confirm: async () => false,
      out: line => lines.push(line),
    });
    expect(lines.join("\n")).toContain("Nothing changed");
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });
});

describe("repair edge cases", () => {
  test("old service-state lock names are recognized, and an unrecognized lock is left alone", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "service-state.json"), "{}\n");
    writeFileSync(join(dir, "service-state.json.mutation.lock"), "stale\n");
    mkdirSync(join(dir, "sync-update.mutation.lock"));
    writeFileSync(join(dir, "sync-update.mutation.lock", "v1-123-abc-def.json"), "{}\n");
    writeFileSync(join(dir, "unknown.lock"), "mine\n");

    const result = repairUnownedConfigState(dir, { expected: reviewed(dir, ["service-state.json"]) });
    expect(result).toMatchObject({ status: "repaired", claimed: ["service-state.json"] });
    expect(result.left).toEqual([
      "service-state.json.mutation.lock",
      "sync-update.mutation.lock",
      "unknown.lock",
    ]);

    const removal = removeOwnedConfigState(dir);
    expect(removal.status).toBe("partial");
    expect(removal.residualPaths.sort()).toEqual([
      join(dir, "service-state.json.mutation.lock"),
      join(dir, "sync-update.mutation.lock"),
      join(dir, "unknown.lock"),
    ].sort());
    expect(readFileSync(join(dir, "service-state.json.mutation.lock"), "utf8")).toBe("stale\n");
    expect(readFileSync(join(dir, "sync-update.mutation.lock", "v1-123-abc-def.json"), "utf8")).toBe("{}\n");
    expect(readFileSync(join(dir, "unknown.lock"), "utf8")).toBe("mine\n");
  });

  test("a quota-pool identity file is part of an old home's repair", () => {
    const dir = fixture();
    mkdirSync(dir);
    const identity = ensureQuotaPoolIdentity(dir);
    expect(identity.homeId).toMatch(/^home_[0-9a-f]{32}$/);
    // The writer correctly leaves an unowned home unowned, so this is already the
    // old-home shape: an identity file without an ownership pair.
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);

    const result = repairUnownedConfigState(dir, { expected: reviewed(dir, ["quota-pool-identity.json"]) });
    expect(result).toMatchObject({
      status: "repaired",
      claimed: ["quota-pool-identity.json"],
    });
    expect(removeOwnedConfigState(dir)).toEqual({ status: "removed", residualPaths: [] });
    expect(existsSync(join(dir, "quota-pool-identity.json"))).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  test("quota identity registration never adopts a directory or symlink at its name", () => {
    for (const kind of ["directory", "symlink"] as const) {
      const dir = fixture();
      mkdirSync(dir);
      expect(recordOwnedConfigPath(dir, join(dir, "seed"))).toBe(true);
      writeFileSync(join(dir, "config.json"), "{}\n");
      const identityPath = quotaPoolIdentityPath(dir);
      if (kind === "directory") {
        mkdirSync(join(identityPath, "nested"), { recursive: true });
        writeFileSync(join(identityPath, "nested", "keep.txt"), "mine\n");
      } else {
        const target = join(dir, "elsewhere.json");
        writeFileSync(target, "mine\n");
        symlinkSync(target, identityPath);
      }
      expect(configPathOwnership(dir, identityPath)).toBe("unlisted");
      expect(() => ensureQuotaPoolIdentity(dir)).toThrow("not a valid regular file");
      expect(configPathOwnership(dir, identityPath)).toBe("unlisted");
      expect(existsSync(join(dir, CONFIG_FILE_ONLY_MANIFEST))).toBe(false);

      const removal = removeOwnedConfigState(dir);
      expect(removal.status).toBe("partial");
      if (kind === "directory") {
        expect(readFileSync(join(identityPath, "nested", "keep.txt"), "utf8")).toBe("mine\n");
      } else {
        expect(lstatSync(identityPath).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(dir, "elsewhere.json"), "utf8")).toBe("mine\n");
      }
      expect(existsSync(join(dir, CONFIG_FILE_ONLY_MANIFEST))).toBe(false);
    }
  });

  test("a valid quota identity is registered only after a regular file exists", () => {
    const dir = fixture();
    mkdirSync(dir);
    expect(recordOwnedConfigPath(dir, join(dir, "seed"))).toBe(true);
    const identity = ensureQuotaPoolIdentity(dir);
    expect(identity.homeId).toMatch(/^home_[0-9a-f]{32}$/);
    expect(configPathOwnership(dir, quotaPoolIdentityPath(dir))).toBe("listed");
    expect(removeOwnedConfigState(dir)).toEqual({ status: "removed", residualPaths: [] });
  });

  test("quota identity registration refuses a home replaced after its ownership and type checks", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-unowned-quota-replacement-"));
    roots.push(parent);
    const dir = join(parent, "home");
    const moved = join(parent, "replaced-home");
    mkdirSync(dir);
    expect(recordOwnedConfigPath(dir, join(dir, "seed"))).toBe(true);
    const firstIdentity = ensureQuotaPoolIdentity(dir);
    expect(firstIdentity.homeId).toMatch(/^home_[0-9a-f]{32}$/);
    resetQuotaPoolIdentityMemoForTests();
    const canonical = realpathSync.native(dir);
    const staleIdentity = readOwnedConfigIdentity(canonical);
    expect(staleIdentity).not.toBeNull();
    const identityPath = join(canonical, "quota-pool-identity.json");

    // Move the original home aside, then create a successor at the same pathname so its
    // ownership metadata is valid at that location. Run the successor setup and registration
    // checks in a subprocess to avoid stale in-process ownership cache for the reused pathname.
    renameSync(dir, moved);
    mkdirSync(dir);
    const probe = Bun.spawnSync({
      cmd: ["bun", "-e", `
        import {recordOwnedConfigPath, readOwnedConfigIdentity, registerOwnedConfigPath} from ${JSON.stringify(join(process.cwd(), "src/lib/config-ownership.ts"))};
        import {ensureQuotaPoolIdentity, resetQuotaPoolIdentityMemoForTests} from ${JSON.stringify(join(process.cwd(), "src/quota-pool/identity.ts"))};
        import {realpathSync, readFileSync} from "node:fs";
        import {join} from "node:path";
        const dir = process.argv[1];
        const raw = JSON.parse(process.argv[2]);
        const staleIdentity = { rootIdentity: { dev: BigInt(raw.rootIdentity.dev), ino: BigInt(raw.rootIdentity.ino) }, ownerId: raw.ownerId };
        const firstHomeId = process.argv[3];
        if (!recordOwnedConfigPath(dir, join(dir, "seed"))) process.exit(2);
        const successorIdentity = ensureQuotaPoolIdentity(dir);
        resetQuotaPoolIdentityMemoForTests();
        const currentIdentity = readOwnedConfigIdentity(dir);
        if (!currentIdentity) process.exit(3);
        const canonical = realpathSync.native(dir);
        const identityPath = join(canonical, "quota-pool-identity.json");
        const staleResult = registerOwnedConfigPath(canonical, identityPath, staleIdentity, { fileOnly: true });
        const currentResult = registerOwnedConfigPath(canonical, identityPath, currentIdentity, { fileOnly: true });
        const content = readFileSync(identityPath, "utf8");
        console.log(JSON.stringify({
          successorHomeId: successorIdentity.homeId,
          staleResult,
          currentResult,
          hasSuccessor: content.includes(successorIdentity.homeId),
          hasFirst: content.includes(firstHomeId),
        }));
      `, dir, JSON.stringify({ rootIdentity: { dev: staleIdentity!.rootIdentity.dev.toString(), ino: staleIdentity!.rootIdentity.ino.toString() }, ownerId: staleIdentity!.ownerId }), firstIdentity.homeId],
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    expect(new TextDecoder().decode(probe.stderr)).toBe("");
    expect(probe.exitCode).toBe(0);
    const out = JSON.parse(new TextDecoder().decode(probe.stdout).trim());
    expect(out.successorHomeId).not.toBe(firstIdentity.homeId);
    expect(out.staleResult).toBe("unowned");
    expect(out.currentResult).toBe("recorded");
    expect(out.hasSuccessor).toBe(true);
    expect(out.hasFirst).toBe(false);

    // The moved-aside original home keeps its own identity.
    expect(ensureQuotaPoolIdentity(moved).homeId).toBe(firstIdentity.homeId);
  });

  test("directory names and symlinks are never claimed, so their children stay in place", () => {
    const dir = fixture();
    mkdirSync(dir);
    mkdirSync(join(dir, "artifacts", "nested"), { recursive: true });
    writeFileSync(join(dir, "artifacts", "nested", "user.txt"), "mine\n");
    symlinkSync(join(dir, "artifacts"), join(dir, "winsw"), "dir");

    const result = repairUnownedConfigState(dir, { expected: { files: [], snapshot: "not-from-this-home" } });
    expect(result).toMatchObject({
      status: "refused",
      reason: "no OpenCodex files were recognized",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(readFileSync(join(dir, "artifacts", "nested", "user.txt"), "utf8")).toBe("mine\n");
    expect(lstatSync(join(dir, "winsw")).isSymbolicLink()).toBe(true);
  });

  test("an old home with only directory state is refused instead of claiming recursively", () => {
    const dir = fixture();
    mkdirSync(dir);
    mkdirSync(join(dir, "artifacts", "nested"), { recursive: true });
    writeFileSync(join(dir, "artifacts", "nested", "user.txt"), "mine\n");

    expect(repairUnownedConfigState(dir, { expected: { files: ["artifacts"], snapshot: "not-from-this-home" } })).toMatchObject({
      status: "refused",
      reason: "no OpenCodex files were recognized",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(readFileSync(join(dir, "artifacts", "nested", "user.txt"), "utf8")).toBe("mine\n");
  });

  test("an invalid owner marker is never replaced", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    writeFileSync(join(dir, CONFIG_OWNER_FILE), "{\"version\":1}");
    const before = readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8");

    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "ownership metadata is incomplete or invalid; it will not be replaced",
    });
    expect(readFileSync(join(dir, CONFIG_OWNER_FILE), "utf8")).toBe(before);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
  });

  test("a tombstoned manifest is refused rather than completed", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    const tombstone = {
      version: 1,
      ownerId: "11111111-1111-4111-8111-111111111111",
      root: realpathSync.native(dir),
      paths: ["config.json"],
      uninstallStartedAt: 123,
    };
    writeFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify(tombstone)}\n`);

    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "an uninstall is in progress",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8"))).toEqual(tombstone);
  });

  test("a tombstone on a valid ownership pair is still an uninstall in progress", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const pair = {
      version: 1,
      ownerId: "11111111-1111-4111-8111-111111111111",
      root: realpathSync.native(dir),
    };
    const tombstone = { ...pair, paths: ["config.json"], uninstallStartedAt: 123 };
    writeFileSync(join(dir, CONFIG_OWNER_FILE), `${JSON.stringify(pair)}\n`);
    writeFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify(tombstone)}\n`);
    const expected = { files: ["config.json"], snapshot: "before-tombstone" };
    expect(inspectUnownedConfigState(dir)).toMatchObject({ status: "refused", reason: "an uninstall is in progress" });
    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "an uninstall is in progress",
    });
  });

  test("a pre-existing ownership lock is never adopted or deleted by repair and uninstall", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, CONFIG_OWNERSHIP_LOCK), "user data\n");
    const expected = { files: ["config.json"], snapshot: "with-user-lock" };

    expect(inspectUnownedConfigState(dir)).toMatchObject({ status: "refused" });
    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "a pre-existing ownership lock is present; move it aside before repairing this home",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(readFileSync(join(dir, CONFIG_OWNERSHIP_LOCK), "utf8")).toBe("user data\n");
  });

  test("a file-only repair entry is never recursively deleted if it becomes a directory", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "artifacts"), "reviewed file\n");
    const expected = reviewed(dir, ["artifacts"]);
    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "repaired",
      claimed: ["artifacts"],
    });
    // File-only paths are in the sidecar, never in the v1 manifest: an older build
    // must not interpret them as permission to recurse.
    expect(manifest(dir).paths).toEqual([]);
    expect(fileOnlyManifest(dir).paths).toEqual(["artifacts"]);

    rmSync(join(dir, "artifacts"));
    mkdirSync(join(dir, "artifacts"));
    writeFileSync(join(dir, "artifacts", "keep.txt"), "mine\n");
    const removal = removeOwnedConfigState(dir);
    expect(removal.status).toBe("partial");
    expect(removal.residualPaths).toContain(join(dir, "artifacts"));
    expect(readFileSync(join(dir, "artifacts", "keep.txt"), "utf8")).toBe("mine\n");
  });

  test("ordinary registration does not recursively claim an unclaimed directory left outside repair", () => {
    const dir = fixture();
    mkdirSync(join(dir, "artifacts"), { recursive: true });
    writeFileSync(join(dir, "config.json"), "{}\n");
    writeFileSync(join(dir, "artifacts", "keep.txt"), "user data\n");

    expect(repairUnownedConfigState(dir, { expected: reviewed(dir, ["config.json"]) })).toMatchObject({
      status: "repaired",
      claimed: ["config.json"],
      left: ["artifacts"],
    });

    // A later writer must not turn the ignored directory into recursive uninstall authority.
    expect(registerOwnedConfigPath(dir, join(dir, "artifacts"))).not.toBe("recorded");

    const removal = removeOwnedConfigState(dir);
    expect(removal.status).toBe("partial");
    expect(removal.residualPaths).toContain(join(dir, "artifacts"));
    expect(readFileSync(join(dir, "artifacts", "keep.txt"), "utf8")).toBe("user data\n");
  });

  test("multiple file-only registrations stay in the sidecar and never recurse after replacement", () => {
    const dir = fixture();
    mkdirSync(dir);
    expect(recordOwnedConfigPath(dir, join(dir, "seed"))).toBe(true);
    expect(registerOwnedConfigPath(dir, join(dir, "first.txt"), readOwnedConfigIdentity(dir)!, { fileOnly: true })).toBe("recorded");
    expect(registerOwnedConfigPath(dir, join(dir, "second.txt"), readOwnedConfigIdentity(dir)!, { fileOnly: true })).toBe("recorded");
    expect(manifest(dir).paths.filter(path => path === "first.txt" || path === "second.txt")).toEqual([]);
    const sidecar = fileOnlyManifest(dir);
    expect(sidecar.paths).toEqual(["first.txt", "second.txt"]);

    mkdirSync(join(dir, "second.txt"));
    writeFileSync(join(dir, "second.txt", "keep.txt"), "mine\n");
    const removal = removeOwnedConfigState(dir);
    expect(removal.status).toBe("partial");
    expect(removal.residualPaths).toContain(join(dir, "second.txt"));
    expect(readFileSync(join(dir, "second.txt", "keep.txt"), "utf8")).toBe("mine\n");
  });

  test("an interrupted repair with an owner and empty manifest but no sidecar can be completed", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    const owner = { version: 1, ownerId: "11111111-1111-4111-8111-111111111111", root: realpathSync.native(dir) };
    writeFileSync(join(dir, CONFIG_OWNER_FILE), `${JSON.stringify(owner)}\n`);
    writeFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify({ ...owner, paths: [] })}\n`);

    const result = repairUnownedConfigState(dir, { expected });
    expect(result).toMatchObject({ status: "repaired", claimed: ["config.json"] });
    expect(fileOnlyManifest(dir).paths).toEqual(["config.json"]);
    expect(manifest(dir).paths).toEqual([]);
  });

  test("an invalid or orphan sidecar is refused instead of treated as repairable", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    writeFileSync(join(dir, CONFIG_FILE_ONLY_MANIFEST), "{not json\n");
    expect(inspectUnownedConfigState(dir)).toMatchObject({ status: "refused" });
    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({ status: "refused" });
  });

  test("an unknown file appearing at either publication boundary refuses the stale snapshot", () => {
    for (const hook of ["owner", "manifest"] as const) {
      const dir = fixture();
      mkdirSync(dir);
      writeFileSync(join(dir, "config.json"), "{}\n");
      const expected = reviewed(dir, ["config.json"]);
      const addUnknown = () => writeFileSync(join(dir, "notes.txt"), "appeared in publication window\n");
      if (hook === "owner") setOwnerWriteHookForTests(addUnknown);
      else setManifestWriteHookForTests(addUnknown);
      try {
        expect(repairUnownedConfigState(dir, { expected }).status).toBe("refused");
      } finally {
        setOwnerWriteHookForTests(undefined);
        setManifestWriteHookForTests(undefined);
      }
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("appeared in publication window\n");
      expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
      if (hook === "owner") {
        expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
      } else {
        // The owner marker was published before the manifest boundary; it remains recoverable.
        expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(true);
      }
    }
  });

  test("a disappearing config directory returns the existing refusal shape", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    rmSync(dir, { recursive: true, force: true });
    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "the config directory does not exist",
    });
  });

  test("a whole home replaced after preview invalidates the snapshot even with identical names", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-unowned-home-replacement-"));
    roots.push(parent);
    const dir = join(parent, "home");
    const moved = join(parent, "replaced-home");
    const successor = join(parent, "successor-home");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "old\n");
    const expected = reviewed(dir, ["config.json"]);

    mkdirSync(successor);
    writeFileSync(join(successor, "config.json"), "new\n");
    renameSync(dir, moved);
    renameSync(successor, dir);

    expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
      status: "refused",
      reason: "the config directory changed while confirming; nothing was written",
    });
    expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe("new\n");
  });

  test("a tombstone written after the first concurrent check is not reported as already-owned", () => {
    const dir = fixture();
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), "{}\n");
    const expected = reviewed(dir, ["config.json"]);
    const pair = {
      version: 1,
      ownerId: "11111111-1111-4111-8111-111111111111",
      root: realpathSync.native(dir),
    };
    const tombstone = { ...pair, paths: ["config.json"], uninstallStartedAt: 123 };
    setManifestWriteHookForTests(() => {
      writeFileSync(join(dir, CONFIG_OWNER_FILE), `${JSON.stringify(pair)}\n`);
      writeFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify(tombstone)}\n`);
    });
    try {
      expect(repairUnownedConfigState(dir, { expected })).toMatchObject({
        status: "refused",
        reason: "an uninstall is in progress",
      });
    } finally {
      setManifestWriteHookForTests(undefined);
    }
  });

  test("a recognized file replaced by a link after confirmation is not claimed", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-unowned-swap-"));
    roots.push(parent);
    const dir = join(parent, "home");
    const outside = join(parent, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    writeFileSync(join(outside, "mine.txt"), "keep\n");
    writeFileSync(join(dir, "config.json"), "{}\n");

    expect(repairUnownedConfigState(dir, { expected: reviewed(dir, ["config.json"]) }).status).toBe("repaired");
    // Simulate an old home with no metadata: confirm a regular file, then swap it for a link
    // before the repair write. The full-directory snapshot must refuse it.
    rmSync(join(dir, CONFIG_OWNER_FILE));
    rmSync(join(dir, CONFIG_UNINSTALL_MANIFEST));
    rmSync(join(dir, CONFIG_FILE_ONLY_MANIFEST));
    const expected = reviewed(dir, ["config.json"]);
    rmSync(join(dir, "config.json"));
    symlinkSync(join(outside, "mine.txt"), join(dir, "config.json"));
    expect(repairUnownedConfigState(dir, { expected }).status).toBe("refused");
    expect(readFileSync(join(outside, "mine.txt"), "utf8")).toBe("keep\n");
  });
});

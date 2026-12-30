// Real PowerShell ACL checks and icacls run only on Windows x64, under private temp roots.
// Cross-account and ARM64 behavior is unverified. Parser tests run everywhere.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { dirname, join, parse, relative, isAbsolute, toNamespacedPath } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createCodexCliTestRoot } from "../helpers/codex-cli-fixture-root";
import { helperPath } from "../helpers/repo-root";
import { withWindowsJobFileAccess } from "../../src/codex/cli-update-windows-access";
import { openWindowsCliApplyAuthority, withWindowsAutostartRecord, withWindowsCliRecoveryStore,
  readWindowsJobStore, withWindowsJobStoreLock } from "../../src/codex/cli-update-job-store-windows";
import { trustWindowsTempFixtureAncestry } from "../helpers/windows-temp-ancestry";
import { admitCodexCliUpdateJob, finishCodexCliUpdateJob, readCodexCliUpdateJob, runCodexCliUpdateJob } from "../../src/codex/cli-update-job";
import { codexCliUpdateUnjoinedWorkerCount, runCodexCliUpdateApplyInWorker } from "../../src/codex/cli-update-job-worker";
import { FIXTURE_CONTROL_WORDS, FIXTURE_RELEASE } from "../helpers/cli-update-fixture-worker";
import { setWindowsOwnerAclAsyncRunnerForTests, windowsEntriesAclMatches, windowsOwnerAclDefaultRunnerForTests,
  type WindowsAclEntry } from "../../src/lib/windows-owner-acl";
import { hardenSecretDirAsync } from "../../src/lib/windows-secret-acl";
import { protectedHomeForTests } from "../../src/lib/test-home-guard";
import { TEST_TEMP_OWNER_FILE } from "../../scripts/test-temp";
import { settleIsolatedTestRoot } from "../../scripts/test";
import { windowsCanonicalPathMatches } from "../../src/codex/windows-installation-files";
import { handleCodexCliUpdateRoutes } from "../../src/server/management/codex-cli-update-routes";
import { handleCodexCliUpdateCommand } from "../../src/cli/codex-cli-update";
import type { ManagementContext } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";
import type { CodexCliApplyResult } from "../../src/codex/cli-update-apply";

const USER_SID = "S-1-5-21-9-9-9-1001";
const FOREIGN_SID = "S-1-5-21-8-8-8-2002";
const ADMIN_SID = "S-1-5-32-544";
const SYSTEM_SID = "S-1-5-18";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const FULL_CONTROL = 2032127;
// Matches READ_MASK in src/lib/windows-owner-acl.ts: generic read/execute plus
// SYNCHRONIZE, READ_CONTROL and the attribute/EA/list bits. Nothing write-side.
const READ_ONLY_MASK = (0x80000000 | 0x20000000 | 0x100000 | 0x20000 | 0x80 | 0x20 | 0x8 | 0x1) >>> 0;
const CREATE_ONLY_MASK = 0x4 | 0x2;
const WRITE_BITS = 0x100 /* FILE_WRITE_ATTRIBUTES */ | 0x2 /* FILE_WRITE_DATA */;

function aclRun(user: string, tokenOwner: string, elevated: boolean, entries: readonly { owner: string; flags?: number; aces: readonly string[] }[]): string {
  const lines = [`U|${user}|${tokenOwner}|${elevated ? "True" : "False"}`];
  entries.forEach((entry, index) => {
    lines.push(`E|${index}|${entry.owner}|${entry.flags ?? 4}|${entry.aces.length}`);
    for (const ace of entry.aces) lines.push(`A|${index}|${ace}`);
  });
  lines.push("END");
  return lines.join("\n");
}
const allow = (mask: number, sid: string, flags = 0) => `0|${flags}|${mask}|${sid}|False`;
const deny = (mask: number, sid: string) => `1|0|${mask}|${sid}|False`;
const opaqueAce = (objectType = 5) => `${objectType}|X`;
test("a Windows CLI job publication waits for status handles and precedes newer polls", async () => {
  const released = Promise.withResolvers<void>(), order: string[] = [];
  const path = "C:/fixture/jobs.json";
  const read = withWindowsJobFileAccess(path, "read", async () => {
    order.push("open"); await released.promise; order.push("closed");
  });
  await withWindowsJobFileAccess(path, "read", () => order.push("parallel"));
  const write = withWindowsJobFileAccess(path.toUpperCase(), "publish", () => order.push("published"));
  const next = withWindowsJobFileAccess(path, "read", () => order.push("fresh"));
  await withWindowsJobFileAccess("D:/second/jobs.json", "publish", () => order.push("independent"));
  expect(order).toEqual(["open", "parallel", "independent"]);
  released.resolve();
  await Promise.all([read, write, next]);
  expect(order).toEqual(["open", "parallel", "independent", "closed", "published", "fresh"]);
});

test("an unsuccessful Windows job file operation releases its readers and publishers", async () => {
  const path = "C:/fixture/other/jobs.json";
  const failure = () => { throw new Error("fixture"); };
  for (const mode of ["read", "publish"] as const) {
    await expect(withWindowsJobFileAccess(path, mode, failure)).rejects.toThrow("fixture");
    expect(await withWindowsJobFileAccess(path, "publish", () => 1)).toBe(1);
    expect(await withWindowsJobFileAccess(path, "read", () => 2)).toBe(2);
  }
});
describe("windows owner ACL mixed policies", () => {
  const userRun = (entries: readonly { owner: string; flags?: number; aces: readonly string[] }[],
    user = USER_SID, tokenOwner = USER_SID, elevated = false) => aclRun(user, tokenOwner, elevated, entries);
  const trusted = [ADMIN_SID, SYSTEM_SID, TRUSTED_INSTALLER_SID], inheritOnly = 0x1 | 0x2 | 0x8;
  const full = (owner: string) => allow(FULL_CONTROL, owner);
  const foreign = (mask: number, flags = 0) => allow(mask, FOREIGN_SID, flags);
  const row = (owner: string, ...aces: string[]) => ({ owner, aces });
  const parent = row(USER_SID, full(USER_SID));
  const entry = (policy: WindowsAclEntry["policy"], path = "C:\\fixture"): WindowsAclEntry => ({ policy, path, directory: true });
  const ancestry = entry("trusted-ancestry", "C:\\"), write = entry("write-private", "C:\\cfg");
  const matches = (target: WindowsAclEntry, acl: ReturnType<typeof row>, token = USER_SID, elevated = false) =>
    windowsEntriesAclMatches(userRun([acl], USER_SID, token, elevated), [target]);
  const nullDacl = (owner: string) => [`U|${USER_SID}|${USER_SID}|False`, `E|0|${owner}|4|-1`, "END"].join("\n");
  test("held DOS long-name comparison refuses short aliases and accepts canonical casing", () => {
    expect(windowsCanonicalPathMatches("C:\\fixture\\LONGPR~1\\ocx", "\\\\?\\C:\\fixture\\LongProfileName\\ocx")).toBe(false);
    expect(windowsCanonicalPathMatches("c:/fixture/LongProfileName/ocx", "\\\\?\\C:\\FIXTURE\\LongProfileName\\ocx")).toBe(true);
    expect(windowsCanonicalPathMatches("C:\\fixture\\LongProfileName\\ocx", "C:\\fixture\\LongProfileName\\ocx")).toBe(false);
  });
  test("a foreign read-only grantee passes write-private but an untrusted writer refuses", () => {
    const accepts = (ace: string, owner = USER_SID) => matches(write, row(owner, full(USER_SID), ace));
    expect(accepts(foreign(READ_ONLY_MASK))).toBe(true);
    for (const mask of [READ_ONLY_MASK | WRITE_BITS, CREATE_ONLY_MASK]) expect(accepts(foreign(mask))).toBe(false);
    expect(matches(write, row(SYSTEM_SID, full(SYSTEM_SID)))).toBe(true);
    const admin = row(ADMIN_SID, full(USER_SID), full(ADMIN_SID));
    expect(matches(write, admin)).toBe(true);
    expect(matches(write, admin, ADMIN_SID, true)).toBe(true);
    expect(accepts(foreign(READ_ONLY_MASK | WRITE_BITS), ADMIN_SID)).toBe(false);
  });
  test("trusted ancestry accepts kernel-owned read-sharing and admin-owned create-only ancestors", () => {
    for (const owner of trusted) expect(matches(ancestry, row(owner, foreign(READ_ONLY_MASK)))).toBe(true);
    const create = READ_ONLY_MASK | CREATE_ONLY_MASK;
    expect(matches(ancestry, row(ADMIN_SID, foreign(create)))).toBe(true);
    expect(matches(ancestry, row(USER_SID, foreign(CREATE_ONLY_MASK)))).toBe(false);
    expect(matches(ancestry, row(ADMIN_SID, foreign(create | 0x10000)))).toBe(false);
    expect(matches(ancestry, row(FOREIGN_SID, full(USER_SID)))).toBe(false);
  });
  test("write-private creation parents reject inherited child-creation grants to foreign users", () => {
    const inherited = (mask: number, flags = inheritOnly) => matches(write, row(ADMIN_SID, foreign(mask, flags)));
    expect(inherited(READ_ONLY_MASK)).toBe(true);
    for (const mask of [READ_ONLY_MASK | CREATE_ONLY_MASK, FULL_CONTROL]) expect(inherited(mask)).toBe(false);
    expect(inherited(CREATE_ONLY_MASK, 0x1 | 0x2)).toBe(false);
  });
  test("existing ancestor templates do not bypass the creation-parent policy", () => {
    const ancestor = row(TRUSTED_INSTALLER_SID, foreign(0x4), foreign(0xe0010000, inheritOnly));
    const entries = [ancestry, entry("write-private", "C:\\private")];
    expect(windowsEntriesAclMatches(userRun([ancestor, parent]), entries)).toBe(true);
    expect(windowsEntriesAclMatches(userRun([row(TRUSTED_INSTALLER_SID, foreign(0xe0010000)), parent]), entries)).toBe(false);
    const weak = row(USER_SID, ...parent.aces, foreign(FULL_CONTROL, inheritOnly));
    expect(windowsEntriesAclMatches(userRun([ancestor, weak]), entries)).toBe(false);
  });
  test("confined policies tolerate deny ACEs but refuse callback, opaque and NULL-DACL output", () => {
    const accepts = (ace: string) => matches(write, row(USER_SID, full(USER_SID), ace));
    expect(accepts(deny(FULL_CONTROL, FOREIGN_SID))).toBe(true);
    for (const ace of ["9|0|2032127|S-1-5-11|True", opaqueAce()]) expect(accepts(ace)).toBe(false);
    expect(windowsEntriesAclMatches(nullDacl(USER_SID), [write])).toBe(false);
  });
  const machine = [entry("machine-trusted-ancestry"), entry("machine-write-private")];
  test("machine policies admit only machine owners and writers", () => {
    for (const target of machine) {
      for (const owner of trusted) expect(matches(target, row(owner, ...trusted.map(full), allow(READ_ONLY_MASK, USER_SID)))).toBe(true);
      expect(matches(target, row(USER_SID, full(SYSTEM_SID)))).toBe(false);
      expect(matches(target, row(ADMIN_SID, full(USER_SID)), ADMIN_SID, true)).toBe(false);
      const system = row(SYSTEM_SID, full(SYSTEM_SID));
      expect(windowsEntriesAclMatches(userRun([system], SYSTEM_SID, SYSTEM_SID), [target])).toBe(true);
    }
  });
  test("machine ancestry rejects untrusted child creation in roots and nested directories", () => {
    const root = entry("machine-trusted-ancestry", "C:\\"), creation = entry("machine-write-private");
    const rootAcl = row(ADMIN_SID, foreign(CREATE_ONLY_MASK), foreign(FULL_CONTROL, inheritOnly));
    const parentAcl = row(SYSTEM_SID, full(SYSTEM_SID), allow(FULL_CONTROL, "S-1-3-0", inheritOnly), deny(FULL_CONTROL, FOREIGN_SID));
    const batch = (...rows: ReturnType<typeof row>[]) => windowsEntriesAclMatches(userRun(rows), [root, creation]);
    const readOnly = row(ADMIN_SID, foreign(1));
    expect(batch(rootAcl, parentAcl)).toBe(false);
    expect(batch(readOnly, parentAcl)).toBe(true);
    expect(batch(readOnly, row(SYSTEM_SID, ...parentAcl.aces, allow(FULL_CONTROL, USER_SID, inheritOnly)))).toBe(false);
    expect(matches(entry("machine-trusted-ancestry"), row(ADMIN_SID, foreign(CREATE_ONLY_MASK, 2)))).toBe(false);
    for (const target of [creation, { ...root, directory: false }]) expect(matches(target, rootAcl)).toBe(false);
    for (const ace of [allow(CREATE_ONLY_MASK, USER_SID), foreign(WRITE_BITS)]) expect(matches(root, row(ADMIN_SID, ace))).toBe(false);
  });
  test("machine policies refuse unknown policies and malformed or unsupported ACL records", () => {
    const acl = row(ADMIN_SID, full(SYSTEM_SID));
    expect(matches(entry("unknown" as WindowsAclEntry["policy"]), acl)).toBe(false);
    const badAces = [
      allow(0x100000000, FOREIGN_SID), allow(FULL_CONTROL, SYSTEM_SID, 0x100), deny(-0x80000001, FOREIGN_SID),
      allow(1, "invalid-sid"), "9|0|1|S-1-5-11|True", opaqueAce(), "2|0|1|S-1-5-11|False",
    ];
    for (const target of machine) {
      for (const ace of badAces) expect(matches(target, row(ADMIN_SID, ace))).toBe(false);
      expect(windowsEntriesAclMatches(userRun([{ ...acl, flags: 0x10004 }]), [target])).toBe(false);
      expect(windowsEntriesAclMatches(nullDacl(ADMIN_SID), [target])).toBe(false);
    }
  });
  test("a mixed batch evaluates ancestry, parent and store policies in one protocol run", () => {
    const entries = [ancestry, entry("write-private", "C:\\parent"), { path: "C:\\parent\\ocx\\codex-cli-update-jobs", directory: true }];
    const root = row(ADMIN_SID, foreign(READ_ONLY_MASK | CREATE_ONLY_MASK));
    const batch = (...extra: string[]) => userRun([root, parent, { flags: 4100, ...row(USER_SID, allow(FULL_CONTROL, USER_SID, 3), ...extra) }]);
    expect(windowsEntriesAclMatches(batch(), entries)).toBe(true);
    expect(windowsEntriesAclMatches(batch(foreign(READ_ONLY_MASK, 3)), entries)).toBe(false);
  });
});

describe("Windows CLI update job store backend", () => {
  const result: CodexCliApplyResult = { outcome: "applied", reason: "verified_target", planId: "a".repeat(32),
    installedVersion: "1.0.0", targetVersion: "1.1.0", installerExitCode: 0, leaseRetained: false,
    verificationPid: null, cleanupErrors: [] };
  const fixtures = new Set<string>(), fixtureOwners = new Map<string, number>();
  const envStack: (string | undefined)[] = [];
  let cleanupEpoch = 0;
  function holdFixture(root: string): () => void {
    fixtureOwners.set(root, (fixtureOwners.get(root) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const count = fixtureOwners.get(root)! - 1;
      if (count) fixtureOwners.set(root, count); else fixtureOwners.delete(root);
    };
  }
  function cleanupAfterEach(): void {
    cleanupEpoch += 1;
    setWindowsOwnerAclAsyncRunnerForTests(null);
    while (envStack.length) {
      const previous = envStack.pop()!;
      if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
    }
    // A timeout does not cancel a store operation or close its Worker.
    for (const root of fixtures) if (!fixtureOwners.has(root)) {
      rmSync(root, { recursive: true, force: true });
      fixtures.delete(root);
    }
  }
  afterEach(cleanupAfterEach);

  const winOnly = process.platform === "win32" && process.arch === "x64";
  const harden = (root: string) => hardenSecretDirAsync(root, { required: true });
  async function fixture(prefix: string, onCreated?: (root: string) => void) {
    const outer = createCodexCliTestRoot(prefix);
    onCreated?.(outer);
    fixtures.add(outer);
    await harden(outer);
    trustWindowsTempFixtureAncestry(outer);
    return { outer, configDir: join(outer, "ocx") };
  }
  async function withOwnedFixture(prefix: string, run: (input: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
    let release: (() => void) | undefined;
    try { await run(await fixture(prefix, root => { release = holdFixture(root); })); }
    finally { release?.(); }
  }
  const admit = (configDir: string, requestId: string, planId = result.planId) =>
    admitCodexCliUpdateJob({ requestId, planId, confirmed: true, configDir });
  const store = (configDir: string) => join(configDir, "codex-cli-update-jobs");
  const ledger = (configDir: string) => JSON.parse(readFileSync(join(store(configDir), "jobs.json"), "utf8"));
  const nativeAclBudget = 180_000, metadataBudget = 30_000;
  test.skipIf(!winOnly)("the held Desktop record protects the leaf while permitting recovery and a locked payload read",
    () => withOwnedFixture("ocx-win-desktop-", async ({ outer, configDir }) => {
      const prefix = join(outer, "npm"), state = join(configDir, "codex-shim.json");
      mkdirSync(configDir);
      mkdirSync(join(prefix, "node_modules", "@openai"), { recursive: true });
      writeFileSync(state, "{}");
      let calls = 0;
      const ok = await withWindowsAutostartRecord(configDir, async record => {
        calls++;
        expect(record.toString()).toBe("{}");
        expect(() => writeFileSync(state, "replace")).toThrow();
        expect(withWindowsCliRecoveryStore(configDir, true, io => io.names())).toHaveLength(0);
        const auth = await openWindowsCliApplyAuthority(prefix, true);
        try {
          const root = join(await auth.createStaging(), "payload"), file = join(root, "codex.cmd");
          mkdirSync(root);
          writeFileSync(file, "launcher");
          const inspect = (path: string) => auth.inspectPayload([{ path, maxBytes: 16 }]);
          const read = await inspect(file);
          expect(read.kind).toBe("observed");
          if (read.kind === "observed") expect(Buffer.from(read.files[0]!.bytes).toString()).toBe("launcher");
          expect((await inspect(root + "\\..\\old")).kind).toBe("refused");
          await expect(inspect(state)).rejects.toThrow();
          await auth.verify();
        } finally {
          try { await auth.removeStaging(); } finally { expect(await auth.release()).toBe(true); }
        }
        return true;
      });
      expect([ok, calls]).toEqual([true, 1]);
      writeFileSync(state, "x".repeat(16 * 1024 + 1));
      expect(await withWindowsAutostartRecord(configDir, async () => ++calls)).toBeUndefined();
      expect(calls).toBe(1);
    }), nativeAclBudget);
  test.skipIf(!winOnly)("Desktop record pins tolerate identical metadata rewrites but reject durable changes",
    () => withOwnedFixture("ocx-shim-pins-", async ({ configDir }) => {
      mkdirSync(configDir);
      await harden(configDir);
      const path = join(configDir, "codex-shim.json");
      writeFileSync(path, "{}");
      const read = () => withWindowsAutostartRecord(configDir, async (_bytes, binding) => binding);
      const first = await read();
      expect(first).toMatch(/^[a-f0-9]{64}$/);
      // Set and restore the same DOS attributes while the read pin denies data writes.
      const held = await withWindowsAutostartRecord(configDir, async (_bytes, binding) => {
        const before = fs.statSync(path, { bigint: true });
        try { fs.chmodSync(path, 0o444); } finally { fs.chmodSync(path, 0o666); }
        const after = fs.statSync(path, { bigint: true });
        expect(after.mtimeNs).toBe(before.mtimeNs);
        expect(after.ctimeNs).not.toBe(before.ctimeNs);
        return binding;
      });
      expect(held).toBe(first);
      expect(await read()).toBe(first);
      await expect(withWindowsAutostartRecord(configDir, async () => {
        const then = new Date("2025-01-02T03:04:05Z");
        fs.utimesSync(path, then, then);
      })).rejects.toThrow("unsafe_store");
      expect(await read()).not.toBe(first);
      writeFileSync(path + ":extra", "data");
      expect(await read()).toBeUndefined();
    }), metadataBudget);
  test("job-store fixture allocation stays inside the OS temp directory", async () => {
    let requested = "";
    const allocation = spyOn(fs, "mkdtempSync").mockImplementation(prefix => {
      requested = String(prefix); throw new Error("allocation_observed");
    });
    try { await expect(fixture("ocx-location-" )).rejects.toThrow("allocation_observed"); }
    finally { allocation.mockRestore(); }
    const child = relative(fs.realpathSync.native(tmpdir()), requested.replace(/^\\\\\?\\/, ""));
    expect(child.length).toBeGreaterThan(0);
    expect(child.startsWith("..")).toBe(false);
    expect(isAbsolute(child)).toBe(false);
  });
  test.skipIf(!winOnly)("canonical config beyond MAX_PATH publishes and reads the private ledger", async () => withOwnedFixture("ocx-long-ledger-", async ({ outer }) => {
    let parent = outer;
    while (parent.length < 270) {
      parent = join(parent, "c".repeat(Math.min(60, 270 - parent.length))); mkdirSync(parent);
      await harden(toNamespacedPath(parent));
    }
    const config = join(parent, "ocx");
    expect(config.length).toBeGreaterThan(260);
    await withWindowsJobStoreLock(config, true, async io => {
      await io.writeStore("{\"longPath\":true}");
      expect(await io.readStore()).toBe("{\"longPath\":true}");
    });
    expect(await readWindowsJobStore(config)).toBe("{\"longPath\":true}");
    expect(fs.realpathSync.native(config)).toBe(config);
  }), nativeAclBudget);
  function useHome(configDir: string): void {
    envStack.push(process.env.OPENCODEX_HOME);
    process.env.OPENCODEX_HOME = configDir;
  }
  function managementCtx(req: Request): ManagementContext {
    return { req, url: new URL(req.url),
      config: { port: 10100, providers: {} } as OcxConfig, deps: {}, version: "test",
      principal: "gui-session", trustedLoopbackIngress: true, guiSessionIssuance: "loopback",
      convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
      syncClaudeAgentDefsBestEffort: async () => {} };
  }

  function assertCleanupEpoch(expected: number): void {
    if (cleanupEpoch !== expected) throw new Error("job-store fixture outlived its test cleanup");
  }

  function* ancestors(path: string) {
    for (let dir = fs.realpathSync.native(path); ; dir = dirname(dir)) {
      if (existsSync(join(dir, TEST_TEMP_OWNER_FILE))) yield dir;
      if (dirname(dir) === dir) return;
    }
  }
  function assertOutsideTestSandboxes(candidate: string) {
    const inside = () => new Error("native temp is inside a test sandbox");
    if (!ancestors(candidate).next().done) throw inside();
    for (const ancestor of ancestors(tmpdir())) {
      const rel = relative(ancestor, candidate);
      if (!rel || (rel !== ".." && !rel.startsWith("..\\") && !isAbsolute(rel))) throw inside();
    }
  }
  function independentWindowsTemp(): string {
    const realHome = process.env.OCX_REAL_HOME?.trim() || homedir();
    const local = process.env.LOCALAPPDATA?.trim() || join(realHome, "AppData", "Local");
    if (!isAbsolute(local)) throw new Error("LOCALAPPDATA is not absolute");
    const candidate = fs.realpathSync.native(join(local, "Temp"));
    if (!fs.statSync(candidate).isDirectory()) throw new Error("native temp is not a directory");
    assertOutsideTestSandboxes(candidate);
    return candidate;
  }

  function ownedChildEnv(outer: string, nativeTemp: string): NodeJS.ProcessEnv {
    const local = join(outer, "AppData", "Local");
    const temp = join(outer, "tmp");
    const drive = parse(outer).root.slice(0, -1);
    return { ...process.env, HOME: outer, USERPROFILE: outer, LOCALAPPDATA: local, APPDATA: join(outer, "AppData", "Roaming"),
      HOMEDRIVE: drive, HOMEPATH: outer.slice(drive.length),
      TEMP: temp, TMP: temp, TMPDIR: temp, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      XDG_CONFIG_HOME: join(outer, "xdg", "config"), XDG_DATA_HOME: join(outer, "xdg", "data"), XDG_CACHE_HOME: join(outer, "xdg", "cache"),
      GIT_CONFIG_GLOBAL: join(outer, "gitconfig"), BUN_INSTALL_CACHE_DIR: join(outer, "bun-cache"),
      OPENCODEX_HOME: join(outer, "ocx"), CODEX_HOME: join(outer, "codex"), CODEX_SQLITE_HOME: join(outer, "codex"),
      OCX_OWNER_REGISTRY_DIR: join(outer, "ocx", "ocx-homes"), CLAUDE_CONFIG_DIR: join(outer, "claude"), GROK_HOME: join(outer, "grok"),
      OCX_REAL_HOME: process.env.OCX_REAL_HOME?.trim() || homedir(), OCX_TEST_HOME_GUARD: "1", OCX_TEST_OWNED_ROOT: outer,
      OCX_TEST_TEMP_PARENT: nativeTemp, OCX_TEST_PROTECTED_HOME: protectedHomeForTests() };
  }

  async function verifyFixtureHeldWhileCleanupRuns(outer: string, childEnv: NodeJS.ProcessEnv): Promise<boolean> {
    const parentHome = process.env.OPENCODEX_HOME;
    const expectedEpoch = cleanupEpoch;
    const child = Bun.spawn([process.execPath, "-e", `
      const fs = require('node:fs');
      process.stdout.write('READY\\n');
      for await (const chunk of Bun.stdin.stream()) { void chunk; }
      if (!fs.existsSync(process.env.OCX_TEST_OWNED_ROOT)) throw new Error('fixture disappeared');
      process.stdout.write('DONE\\n');
    `], { cwd: outer, env: childEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const ready = Promise.withResolvers<void>();
    const output = (async () => {
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        text += decoder.decode(chunk, { stream: true });
        if (text.includes("READY\n")) ready.resolve();
      }
      if (!text.includes("READY\n")) ready.reject(new Error("fixture child exited before readiness"));
      return text;
    })();
    void output.catch(ready.reject);
    const errors = new Response(child.stderr).text();
    let released = false;
    try {
      await ready.promise;
      assertCleanupEpoch(expectedEpoch);
      cleanupAfterEach();
      if (!existsSync(outer) || process.env.OPENCODEX_HOME !== parentHome) throw new Error("fixture cleanup changed a held root or parent home");
      const syntheticSandbox = fs.mkdtempSync(join(tmpdir(), "ocx-jobstore-wrapper-proof-"));
      if (settleIsolatedTestRoot(syntheticSandbox) !== "removed" || existsSync(syntheticSandbox) || !existsSync(outer)) {
        throw new Error("wrapper cleanup affected the independent fixture");
      }
      child.stdin.end();
      released = true;
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, output, errors]);
      if (exitCode !== 0 || !stdout.includes("DONE\n")) throw new Error(`fixture child failed: ${stderr}`);
      return true;
    } finally {
      if (!released) { try { child.stdin.end(); } catch { /* child already closed stdin */ } }
      await Promise.allSettled([child.exited, output, errors]);
    }
  }
  async function expectHttpStatus(jobId: string, body: object) {
    const status = await handleCodexCliUpdateRoutes(managementCtx(new Request("http://localhost/api/codex/cli-update/jobs/" + jobId)));
    expect(status?.status).toBe(200);
    expect(await status?.json()).toMatchObject(body);
  }
  test.skipIf(!winOnly)("private-store admission and status fence one production Worker completion", () => withOwnedFixture("ocx-winjob-worker-", async ({ outer, configDir }) => {
    useHome(configDir);
    const accepted = await admit(configDir, "win-worker-once-01");
    expect(accepted.kind).toBe("accepted");
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    let engineCalls = 0, workerStarts = 0;
    const releaseStore = holdFixture(outer);
    const pending = runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, async () => {
      engineCalls++; entered.resolve(); await gate.promise;
      return runCodexCliUpdateApplyInWorker(result.planId, {
        jobId: accepted.job.jobId, snapshot: null,
        env: { OPENCODEX_HOME: configDir, CODEX_HOME: join(outer, "codex") },
        spawnWorkerFn: url => {
          workerStarts++;
          const worker = new Worker(url, { type: "module" }), releaseWorker = holdFixture(outer);
          worker.addEventListener("close", releaseWorker, { once: true });
          return worker;
        },
      });
    }, configDir).finally(releaseStore);
    void pending.catch(() => {});
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("store callback did not start"); })]);
      expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ status: "running", ownerState: "active" });
      expect(await admit(configDir, "win-worker-once-01"))
        .toMatchObject({ kind: "duplicate", job: { jobId: accepted.job.jobId, status: "running" } });
      // A stale generation cannot publish a fabricated successful completion.
      expect(await finishCodexCliUpdateJob(accepted.job.jobId, crypto.randomUUID(), 1, result, configDir))
        .toMatchObject({ status: "running", outcome: null });
      await expectHttpStatus(accepted.job.jobId, { jobId: accepted.job.jobId, status: "running", ownerState: "active" });
      const lines: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...values: unknown[]) => lines.push(values.map(String).join(" ")));
      try {
        expect(await handleCodexCliUpdateCommand(["status", accepted.job.jobId, "--json"])).toBe(0);
        expect(JSON.parse(lines[0]!)).toMatchObject({ jobId: accepted.job.jobId, status: "running" });
      } finally { log.mockRestore(); }
    } finally { gate.resolve(); await pending.catch(() => {}); }
    expect(await pending).toMatchObject({ status: "refused", outcome: "refused", reason: "mutation_evidence_unverified", ownerState: "finished" });
    expect(engineCalls).toBe(1); expect(workerStarts).toBe(1);
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ status: "refused", ownerState: "finished" });
    expect(ledger(configDir).jobs[0].revision).toBe(2);
  }), 60_000);
  test.skipIf(!winOnly)("private-store completion preserves an unknown live Worker without replaying its engine", () => withOwnedFixture("ocx-winjob-worker-unknown-", async ({ outer, configDir }) => {
    useHome(configDir);
    const accepted = await admit(configDir, "win-worker-unknown-01");
    const control = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * FIXTURE_CONTROL_WORDS));
    const worker = new Worker(new URL("../helpers/cli-update-fixture-worker.ts", import.meta.url), { type: "module" });
    const terminate = spyOn(worker, "terminate");
    const releaseWorker = holdFixture(outer);
    let closed = false;
    const joined = new Promise<void>(resolve => worker.addEventListener("close", () => {
      closed = true; releaseWorker(); resolve();
    }, { once: true }));
    worker.postMessage({ type: "fixture-config", control: control.buffer, reply: "ambiguous", block: "after-reply" });
    const initial = codexCliUpdateUnjoinedWorkerCount();
    let engineCalls = 0, workerStarts = 0;
    const releaseStore = holdFixture(outer);
    const pending = runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, () => {
      engineCalls++;
      return runCodexCliUpdateApplyInWorker(result.planId, { jobId: accepted.job.jobId, snapshot: null,
        closeGraceMs: 10, spawnWorkerFn: () => { workerStarts++; return worker; } });
    }, configDir).finally(releaseStore);
    void pending.catch(() => {});
    try {
      expect(await pending).toMatchObject({ status: "ambiguous", reason: "job_result_unknown", ownerState: "finished",
        childState: "unknown", leaseState: "unknown", lifetimeUncertain: true });
      expect(closed).toBe(false);
      expect(terminate).not.toHaveBeenCalled();
      expect(codexCliUpdateUnjoinedWorkerCount()).toBe(initial + 1);
      expect(await admit(configDir, "win-worker-unknown-01"))
        .toMatchObject({ kind: "duplicate", job: { jobId: accepted.job.jobId, status: "ambiguous" } });
      await expectHttpStatus(accepted.job.jobId, { status: "ambiguous", childState: "unknown", leaseState: "unknown" });
      expect(engineCalls).toBe(1); expect(workerStarts).toBe(1);
    } finally {
      Atomics.store(control, FIXTURE_RELEASE, 1); Atomics.notify(control, FIXTURE_RELEASE);
      // If store admission failed before dispatch, this fixture may still be idle.
      try { worker.postMessage({ type: "fixture-close" }); } catch { /* close still must be observed */ }
      await joined; await pending.catch(() => {});
      terminate.mockRestore();
    }
    expect(codexCliUpdateUnjoinedWorkerCount()).toBe(initial);
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ status: "ambiguous", reason: "job_result_unknown" });
  }), 60_000);
  test.skipIf(!winOnly)("admission dedupes, conflicts, applies and reads back through the real private store", async () => {
    const { configDir } = await fixture("ocx-winjob-admit-");
    const accepted = await admit(configDir, "win-admit-0001");
    expect(accepted.kind).toBe("accepted");
    const replay = await admit(configDir, "win-admit-0001");
    expect(replay).toMatchObject({ kind: "duplicate", job: { jobId: accepted.job.jobId } });
    await expect(admit(configDir, "win-admit-0001", "b".repeat(32))).rejects.toThrow("idempotency_conflict");
    let runs = 0;
    const terminal = await runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, async () => { runs++; return result; }, configDir);
    expect(terminal).toMatchObject({ status: "applied", outcome: "applied", ownerState: "finished" });
    expect(runs).toBe(1);
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ status: "applied", ownerState: "finished" });
    expect(existsSync(join(configDir, "codex-cli-update-jobs", "jobs.json"))).toBe(true);
    expect(existsSync(join(configDir, "codex-cli-update-jobs", "admission.lock"))).toBe(false);
    expect(JSON.stringify(terminal)).not.toMatch(/ownerPid|generation|payloadHash|requestKey|token|path/i);
  }, nativeAclBudget);
  test.skipIf(!winOnly)("a competing begin preserves ownership while running publication is pending", () => withOwnedFixture("ocx-winjob-begin-", async ({ configDir }) => {
    const accepted = await admit(configDir, "win-begin-race-01");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let gated = false, runs = 0;
    // Synthetic ACL replies hold publication while the contender exhausts retries on real handles.
    setWindowsOwnerAclAsyncRunnerForTests(async entries => {
      if (!gated && entries.length === 1 && entries[0]!.path.endsWith(".tmp")) {
        gated = true; entered.resolve(); await release.promise;
      }
      return { success: true, timedOut: false, stdout: aclRun(USER_SID, USER_SID, false,
        entries.map(entry => ({ owner: USER_SID, flags: 4100,
          aces: [allow(FULL_CONTROL, USER_SID, entry.directory ? 3 : 0)] }))) };
    });
    const engine = async () => { runs++; return result; };
    const first = runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, engine, configDir);
    try {
      await Promise.race([entered.promise, first.then(() => { throw new Error("begin settled before barrier"); })]);
      expect(runs).toBe(0);
      await runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, engine, configDir);
      expect(runs).toBe(0);
      release.resolve();
      await first;
      setWindowsOwnerAclAsyncRunnerForTests(null);
      expect(runs).toBe(1);
      expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject(
        { status: "applied", reason: "verified_target", ownerState: "finished" });
      expect(ledger(configDir).jobs[0]).toMatchObject({ status: "applied", revision: 2 });
    } finally {
      release.resolve(); await first.catch(() => {});
      setWindowsOwnerAclAsyncRunnerForTests(null);
    }
  }), nativeAclBudget);
  async function failPublication(afterRename: boolean) {
    const { configDir } = await fixture(afterRename ? "ocx-winjob-published-" : "ocx-winjob-temp-");
    const key = afterRename ? "win-published-" : "win-temp-clean-";
    const accepted = await admit(configDir, key + "01"), dir = store(configDir), file = join(dir, "jobs.json");
    const before = readFileSync(file, "utf8");
    let staged = false, injected = 0;
    setWindowsOwnerAclAsyncRunnerForTests(async (entries, timeout) => {
      const temp = entries.some(entry => entry.path.endsWith(".tmp"));
      staged ||= temp;
      if (afterRename ? staged && entries.some(entry => entry.path.endsWith("jobs.json")) : temp) {
        injected++;
        return { success: false, timedOut: false, stdout: "" };
      }
      return windowsOwnerAclDefaultRunnerForTests(entries, timeout);
    });
    try {
      for (const suffix of afterRename ? ["02"] : ["02", "03"]) {
        await expect(admit(configDir, key + suffix)).rejects.toThrow("unsafe_store");
        if (afterRename) continue;
        expect(readFileSync(file, "utf8")).toBe(before);
        expect(readdirSync(dir).filter(name => /^\.jobs-.*\.tmp$/.test(name))).toEqual([]);
        expect(existsSync(join(dir, "admission.lock"))).toBe(false);
      }
      expect(injected).toBe(afterRename ? 1 : 2);
    } finally { setWindowsOwnerAclAsyncRunnerForTests(null); }
    if (afterRename) {
      const stored = ledger(configDir);
      expect(stored.jobs).toHaveLength(2);
      expect(stored.jobs[0].id).toBe(accepted.job.jobId);
      expect(readdirSync(dir).sort()).toEqual(["jobs.json"]);
    }
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ status: "queued" });
  }
  test.skipIf(!winOnly)("a pre-rename ACL failure removes the unpublished temp and preserves jobs.json", () => failPublication(false), nativeAclBudget);
  test.skipIf(!winOnly)("a post-rename verification failure never deletes the published jobs.json", () => failPublication(true), nativeAclBudget);
  test.skipIf(!winOnly)("a second process dedupes the admitted request key and conflicts on a different payload", async () => {
    const { outer, configDir } = await fixture("ocx-winjob-twoproc-");
    mkdirSync(configDir);
    const modulePath = new URL("../../src/codex/cli-update-job.ts", import.meta.url).href;
    const accepted = await admit(configDir, "win-two-proc-01");
    const script = `import { trustWindowsTempFixtureAncestry } from ${JSON.stringify(new URL("../helpers/windows-temp-ancestry.ts", import.meta.url).href)};
      trustWindowsTempFixtureAncestry(${JSON.stringify(outer)});
      import { admitCodexCliUpdateJob } from ${JSON.stringify(modulePath)};
      const planId = process.argv.at(-1);
      try {
        const admitted = await admitCodexCliUpdateJob({ requestId: "win-two-proc-01", planId, confirmed: true });
        console.log(JSON.stringify({ kind: admitted.kind, jobId: admitted.job.jobId }));
      } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(3); }`;
    const child = (plan: string) => spawnSync(process.execPath, ["-e", script, plan],
      { encoding: "utf8", timeout: 120_000, env: { ...process.env, OPENCODEX_HOME: configDir } });
    const duplicate = child(result.planId);
    expect(duplicate.error).toBeUndefined();
    expect(duplicate.stderr).toBe("");
    expect(duplicate.status).toBe(0);
    expect(JSON.parse(duplicate.stdout.trim())).toEqual({ kind: "duplicate", jobId: accepted.job.jobId });
    const conflict = child("d".repeat(32));
    expect(conflict.status).toBe(3);
    expect(conflict.stderr).toContain("idempotency_conflict");
  }, 300_000);
  test.skipIf(!winOnly)("an ACL verification failure refuses before the engine runs", async () => {
    const { configDir } = await fixture("ocx-winjob-aclfail-");
    const accepted = await admit(configDir, "win-acl-fail-01");
    let runs = 0;
    setWindowsOwnerAclAsyncRunnerForTests(async () => ({ success: false, timedOut: false, stdout: "" }));
    try {
      await expect(runCodexCliUpdateJob(accepted.job.jobId, accepted.generation,
        async () => { runs++; return result; }, configDir)).rejects.toThrow("unsafe_store");
      expect(runs).toBe(0);
    } finally { setWindowsOwnerAclAsyncRunnerForTests(null); }
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject(
      { status: "ambiguous", ownerState: "unknown", reason: "owner_state_unknown" });
    writeFileSync(join(configDir, "codex-cli-update-jobs", "jobs.json"), "not a ledger", "utf8");
    await expect(readCodexCliUpdateJob(accepted.job.jobId, configDir)).rejects.toThrow();
    await expect(admit(configDir, "win-acl-fail-02")).rejects.toThrow();
  }, nativeAclBudget);
  test.skipIf(!winOnly)("a transient persistence failure retries the completed revision without rerunning the engine", async () => {
    const { configDir } = await fixture("ocx-winjob-retry-");
    const accepted = await admit(configDir, "win-retry-0001");
    const nativeSync = fs.fsyncSync;
    let calls = 0, runs = 0;
    let sync: ReturnType<typeof spyOn> | undefined;
    try {
      const terminal = await runCodexCliUpdateJob(accepted.job.jobId, accepted.generation, async () => {
        // Completion syncs the lock before the ledger. Fail only the latter.
        runs++;
        sync = spyOn(fs, "fsyncSync").mockImplementation(fd => {
          if (++calls === 2) throw Object.assign(new Error("injected transient sync failure"), { code: "EBUSY" });
          return nativeSync(fd);
        });
        return result;
      }, configDir);
      expect(terminal).toMatchObject({ status: "applied", reason: "verified_target" });
    } finally { sync?.mockRestore(); }
    expect(runs).toBe(1);
    expect(calls).toBeGreaterThan(2);
    expect(await readCodexCliUpdateJob(accepted.job.jobId, configDir)).toMatchObject({ outcome: "applied" });
    expect(ledger(configDir).jobs[0].revision).toBe(2);
  }, nativeAclBudget);
  test.skipIf(!winOnly)("a restarted reader reports an unfinished owner unknown without claiming it stopped",
    () => withOwnedFixture("ocx-winjob-restart-", async ({ outer, configDir }) => {
    const accepted = await admit(configDir, "win-restart-001");
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<CodexCliApplyResult>();
    const releaseStore = holdFixture(outer);
    const pending = runCodexCliUpdateJob(accepted.job.jobId, accepted.generation,
      () => { entered.resolve(); return gate.promise; }, configDir).finally(releaseStore);
    try {
      // Engine entry proves begin committed. Surface an early settlement or a stuck begin.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const observation = await Promise.race([
        entered.promise.then(() => "entered" as const),
        pending.then(() => "settled" as const, () => "settled" as const),
        new Promise<"timeout">(resolve => { deadline = setTimeout(() => resolve("timeout"), 120_000); }),
      ]);
      if (deadline) clearTimeout(deadline);
      const observed = observation === "entered" ? await readCodexCliUpdateJob(accepted.job.jobId, configDir)
        : observation === "settled" ? await pending : null;
      expect(observed).toMatchObject({ status: "running", ownerState: "active" });
      const modulePath = new URL("../../src/codex/cli-update-job.ts", import.meta.url).href;
      const script = `import { trustWindowsTempFixtureAncestry } from ${JSON.stringify(new URL("../helpers/windows-temp-ancestry.ts", import.meta.url).href)};
        trustWindowsTempFixtureAncestry(${JSON.stringify(outer)});
        import { readCodexCliUpdateJob } from ${JSON.stringify(modulePath)};
        console.log(JSON.stringify(await readCodexCliUpdateJob(${JSON.stringify(accepted.job.jobId)})));`;
      const releaseChild = holdFixture(outer);
      try {
        const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 120_000,
          env: { ...process.env, OPENCODEX_HOME: configDir } });
        expect({ error: child.error ?? null, status: child.status, signal: child.signal,
          stdout: child.stdout?.trim() ?? null, stderr: child.stderr?.trim() ?? null })
          .toMatchObject({ error: null, status: 0 });
        expect(JSON.parse(child.stdout.trim())).toMatchObject({ status: "ambiguous", outcome: "ambiguous",
          ownerState: "unknown", lifetimeUncertain: true, reason: "owner_state_unknown" });
      } finally { releaseChild(); }
    } finally { gate.resolve(result); await pending.catch(() => undefined); }
    expect(await pending).toMatchObject({ status: "applied", ownerState: "finished" });
  }), 300_000);
  test.skipIf(!winOnly)("HTTP apply advertises retry on a leftover lock and status reads the same durable record", async () => {
    const parentHome = process.env.OPENCODEX_HOME;
    const expectedEpoch = cleanupEpoch;
    let outer = "", release: (() => void) | undefined, completed = false;
    try {
      const nativeTemp = independentWindowsTemp();
      outer = createCodexCliTestRoot("ocx-winjob-http-", nativeTemp);
      assertOutsideTestSandboxes(outer);
      fixtures.add(outer);
      release = holdFixture(outer);
      const otherSandbox = createCodexCliTestRoot("ocx-other-sandbox-", nativeTemp);
      try {
        const otherTemp = join(otherSandbox, "Temp");
        mkdirSync(otherTemp);
        writeFileSync(join(otherSandbox, TEST_TEMP_OWNER_FILE), "{}");
        expect(() => assertOutsideTestSandboxes(otherTemp)).toThrow("native temp is inside a test sandbox");
        const alias = join(outer, "other-sandbox-alias");
        fs.symlinkSync(otherTemp, alias, "junction");
        try { expect(() => assertOutsideTestSandboxes(alias)).toThrow("native temp is inside a test sandbox"); }
        finally { fs.unlinkSync(alias); }
      } finally { rmSync(otherSandbox, { recursive: true, force: true }); }
      for (const dir of ["tmp", "codex", "AppData/Local", "AppData/Roaming"]) mkdirSync(join(outer, dir), { recursive: true });
      const childEnv = ownedChildEnv(outer, nativeTemp);
      expect(await verifyFixtureHeldWhileCleanupRuns(outer, childEnv)).toBe(true);
      assertCleanupEpoch(expectedEpoch + 1);
      expect(() => assertCleanupEpoch(expectedEpoch)).toThrow(/^job-store fixture outlived its test cleanup$/);
      const child = Bun.spawn([process.execPath, helperPath("windows-jobstore-pairing-case.ts")],
        { cwd: outer, env: childEnv, stdout: "pipe", stderr: "pipe" });
      const settled = await Promise.allSettled([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const [exit, output, errors] = settled;
      if (exit.status !== "fulfilled" || output.status !== "fulfilled" || errors.status !== "fulfilled") {
        throw new Error("job-store child did not exit and drain its streams");
      }
      if (exit.value !== 0) throw new Error(`job-store child failed: ${errors.value}`);
      if (output.value.trim() !== "WINDOWS_JOBSTORE_PAIRING_CASE_PASS") throw new Error("job-store child receipt missing");
      if (cleanupEpoch === expectedEpoch + 1 && process.env.OPENCODEX_HOME !== parentHome) throw new Error("job-store child changed parent home");
      completed = true;
    } finally {
      // Failure may leave ACL subprocesses alive; retain the owned root instead of deleting it.
      if (completed && release) {
        release();
        if (fixtureOwners.has(outer)) throw new Error("fixture still has an owner");
        rmSync(outer, { recursive: true, force: true });
        fixtures.delete(outer);
      } else if (outer) {
        console.error(`[test] retained owned job-store fixture after unverified child: ${outer}`);
      }
    }
    expect(existsSync(outer)).toBe(false);
  }, nativeAclBudget);
  test.skipIf(!winOnly)("a config path that is a file refuses before any write", async () => {
    const { configDir } = await fixture("ocx-winjob-filecfg-");
    writeFileSync(configDir, "not a directory", "utf8");
    let runs = 0;
    await expect(admit(configDir, "win-file-cfg-01")).rejects.toThrow();
    await expect(runCodexCliUpdateJob("12345678-1234-1234-1234-123456789012", "12345678-1234-1234-1234-123456789012",
      async () => { runs++; return result; }, configDir)).rejects.toThrow();
    expect(runs).toBe(0);
  }, 60_000);
});

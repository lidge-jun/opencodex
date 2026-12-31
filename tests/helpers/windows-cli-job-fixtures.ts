import * as fs from "node:fs";
import { existsSync, rmSync } from "node:fs";
import { join, dirname, isAbsolute, relative, parse } from "node:path";
import { tmpdir, homedir } from "node:os";
import { protectedHomeForTests } from "../../src/lib/test-home-guard";
import { TEST_TEMP_OWNER_FILE } from "../../scripts/test-temp";
import { settleIsolatedTestRoot } from "../../scripts/test";
import { setWindowsOwnerAclAsyncRunnerForTests } from "../../src/lib/windows-owner-acl";
import { hardenSecretDirAsync } from "../../src/lib/windows-secret-acl";
import { createCodexCliTestRoot } from "./codex-cli-fixture-root";
import { trustWindowsTempFixtureAncestry } from "./windows-temp-ancestry";

export function createJobStoreFixtures() {
  const fixtures: string[] = [];
  const envStack: (string | undefined)[] = [];
  const fixtureOwners = new Map<string, number>();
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

  function cleanupFixtures(): void {
    // A timeout does not cancel an async store operation or close its Worker.
    // Keep exact roots queued until both owners have actually completed.
    for (const root of fixtures.splice(0)) {
      if (fixtureOwners.has(root)) { fixtures.push(root); continue; }
      rmSync(root, { recursive: true, force: true });
    }
  }

  function cleanupAfterEach(): void {
    cleanupEpoch += 1;
    setWindowsOwnerAclAsyncRunnerForTests(null);
    while (envStack.length) {
      const previous = envStack.pop()!;
      if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
    }
    cleanupFixtures();
  }

  // The test adapter trusts ancestry above this hardened OS-temp root only.
  // Every fixture object still runs its actual native pin and ACL policy.
  async function fixture(prefix: string, onCreated?: (root: string) => void): Promise<{ outer: string; configDir: string }> {
    const outer = createCodexCliTestRoot(prefix);
    onCreated?.(outer);
    fixtures.push(outer);
    await hardenSecretDirAsync(outer, { required: true });
    trustWindowsTempFixtureAncestry(outer);
    return { outer, configDir: join(outer, "ocx") };
  }
  async function withOwnedFixture(prefix: string,
    run: (input: { outer: string; configDir: string }) => Promise<void>): Promise<void> {
    let releaseBase: (() => void) | undefined;
    try {
      // Acquire before fixture()'s first await, including ACL hardening and admission.
      const input = await fixture(prefix, root => { releaseBase = holdFixture(root); });
      await run(input);
    } finally { releaseBase?.(); }
  }
  function useHome(configDir: string): void {
    envStack.push(process.env.OPENCODEX_HOME);
    process.env.OPENCODEX_HOME = configDir;
  }
  function assertCleanupEpoch(expected: number): void {
    if (cleanupEpoch !== expected) throw new Error("job-store fixture outlived its test cleanup");
  }

  function assertOutsideTestSandboxes(candidate: string): void {
    let candidateAncestor = fs.realpathSync.native(candidate);
    for (;;) {
      if (existsSync(join(candidateAncestor, TEST_TEMP_OWNER_FILE))) throw new Error("native temp is inside a test sandbox");
      const parent = dirname(candidateAncestor);
      if (parent === candidateAncestor) break;
      candidateAncestor = parent;
    }
    let ancestor = fs.realpathSync.native(tmpdir());
    for (;;) {
      if (existsSync(join(ancestor, TEST_TEMP_OWNER_FILE))) {
        const rel = relative(ancestor, candidate);
        if (!rel || (rel !== ".." && !rel.startsWith("..\\") && !isAbsolute(rel))) {
          throw new Error("native temp is inside a test sandbox");
        }
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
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
    let signalReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { signalReady = resolve; rejectReady = reject; });
    const output = (async () => {
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        text += decoder.decode(chunk, { stream: true });
        if (text.includes("READY\n")) signalReady();
      }
      if (!text.includes("READY\n")) rejectReady(new Error("fixture child exited before readiness"));
      return text;
    })().catch(error => {
      rejectReady(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    void output.catch(() => undefined);
    const errors = new Response(child.stderr).text();
    let released = false;
    try {
      await ready;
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

  return { fixtures, fixtureOwners, holdFixture, cleanupFixtures, cleanupAfterEach, fixture, withOwnedFixture, useHome,
    assertCleanupEpoch, assertOutsideTestSandboxes, independentWindowsTemp, ownedChildEnv, verifyFixtureHeldWhileCleanupRuns,
    get epoch() { return cleanupEpoch; } };
}
